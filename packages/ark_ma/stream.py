import asyncio
import json
from contextlib import suppress
from dataclasses import asdict
from datetime import datetime, timezone
from urllib.parse import quote

import httpx
from arkruntime._exceptions import ArkAPIError
from arkruntime.types.session.session_stream_shim import (
    ManagedAgentsUnknownSessionEvent,
)

from .models import parse_event
from .reducer import fold, utc
from .sse import SSEDecoder


class SessionStream:
    def __init__(
        self,
        ma,
        session_id,
        *,
        events=(),
        connection_bands=(),
        on_record=None,
        on_raw_frame=None,
        on_event=None,
        ready_timeout=10,
        idle_timeout=60,
        reconnect_delay=0.5,
    ):
        self.ma, self.id = ma, session_id
        self.events = {e.get("id") or i: e for i, e in enumerate(events)}
        self.bands = list(connection_bands)
        self.on_record, self.on_raw_frame, self.on_event = on_record, on_raw_frame, on_event
        self.ready_timeout, self.idle_timeout = ready_timeout, idle_timeout
        self.reconnect_delay = reconnect_delay
        self.live = asyncio.Event()
        self.changed = asyncio.Event()
        self.send_lock = asyncio.Lock()
        self.task = None
        self.state = "disconnected"

    @property
    def view(self):
        return fold(self.events.values(), self.bands)

    def emit(self, kind, payload):
        if self.on_record:
            self.on_record(kind, payload)

    def transition(self, state, backfill=0, reason=None):
        self.state = state
        band = dict(
            state=state, timestamp=datetime.now(timezone.utc).isoformat(), backfill=backfill, reason=reason
        )
        self.bands.append(band)
        self.emit("connection", band)

    def apply(self, event):
        eid = event.get("id")
        if eid is None:
            if event["type"] in {"event_start", "event_delta"}:
                if self.on_event:
                    self.on_event(parse_event(event))
                return False
            eid = len(self.events)
        if self.events.get(eid) == event:
            return False
        self.events[eid] = event
        self.emit("event", event)
        if self.on_event:
            self.on_event(parse_event(event))
        self.changed.set()
        return True

    def start(self):
        if self.task is None or self.task.done():
            self.task = asyncio.create_task(self.run())
        return self

    async def close(self):
        if self.task:
            self.task.cancel()
            with suppress(asyncio.CancelledError):
                await self.task
        self.live.clear()

    async def history(self):
        args = {"order": "asc"}
        timestamps = [e["created_at"] for e in self.events.values() if e.get("created_at")]
        if timestamps:
            # usage can arrive after thread_status_idle with an earlier created_at.
            # Re-read the current turn (and outstanding unprocessed events).
            starts = [
                e["created_at"]
                for e in self.events.values()
                if e["type"] == "session.status_running" and e.get("created_at")
            ]
            checkpoint = starts[-1] if starts else min(timestamps, key=utc)
            pending = [
                e["created_at"]
                for e in self.events.values()
                if e.get("created_at") and e.get("processed_at") is None
            ]
            args["created_at_gte"] = min([checkpoint, *pending], key=utc)
        changed = 0
        while True:
            page = await self.ma.sessions.events.list(self.id, **args)
            for item in page.events:
                raw = (
                    json.loads(item.raw_payload)
                    if isinstance(item, ManagedAgentsUnknownSessionEvent)
                    else item.model_dump(mode="json", exclude_unset=True)
                )
                changed += self.apply(raw)
            if not page.next_page:
                return changed
            args["page"] = page.next_page

    async def dispatch(self, posted):
        for action in self.view.pending_actions:
            call = action["call_id"]
            if (
                call in posted
                or action["answer_type"] != "user.custom_tool_result"
                or action["name"] not in self.ma.handlers
            ):
                continue
            result = await self.ma.execute(action)
            await self.ma.sessions.events.send(self.id, events=[result])
            posted.add(call)

    async def frames(self, response):
        decoder = SSEDecoder(self.on_raw_frame)
        chunks = response.aiter_bytes()
        while True:
            try:
                chunk = await asyncio.wait_for(anext(chunks), self.idle_timeout)
            except StopAsyncIteration:
                return
            for frame in decoder.feed(chunk):
                self.emit("frame", asdict(frame))
                yield frame

    def apply_frame(self, frame):
        if frame.data:
            event = json.loads(frame.data)
            if frame.event and "type" not in event:
                event["type"] = frame.event
            if self.apply(event):
                return event["type"]
        return None

    async def connection(self):
        url = f"{self.ma.base_url}/sessions/{quote(self.id, safe='')}/events/stream"
        headers = {**self.ma.sdk.default_headers(), "Accept": "text/event-stream"}
        async with self.ma.http.stream(
            "GET", url, headers=headers, timeout=httpx.Timeout(self.idle_timeout, connect=self.ready_timeout)
        ) as response:
            response.raise_for_status()
            self.transition("awaiting_ready")
            frames = self.frames(response)
            early = []
            async with asyncio.timeout(self.ready_timeout):
                async for frame in frames:
                    if frame.data:
                        early.append(frame)
                    if "ready" in frame.comments:
                        break
                else:
                    raise EOFError("before ready")
            self.transition("catching_up")
            queue = asyncio.Queue()

            async def receive():
                try:
                    async for frame in frames:
                        await queue.put(frame)
                finally:
                    self.live.clear()
                    queue.put_nowait(None)

            reader = asyncio.create_task(receive())
            try:
                count = await self.history()
                posted = set()
                for frame in early:
                    self.apply_frame(frame)
                while not queue.empty():
                    frame = queue.get_nowait()
                    if frame is None:
                        await reader
                        raise EOFError("during backfill")
                    self.apply_frame(frame)
                self.transition("live", backfill=count)
                self.live.set()
                await self.dispatch(posted)
                while (frame := await queue.get()) is not None:
                    if self.apply_frame(frame) in {
                        "session.status_idle",
                        "session.thread_status_idle",
                        "agent.custom_tool_use",
                    }:
                        await self.dispatch(posted)
                await reader
                raise EOFError("stream closed")
            finally:
                self.live.clear()
                reader.cancel()
                await asyncio.gather(reader, return_exceptions=True)

    async def run(self):
        while True:
            self.transition("connecting")
            try:
                await self.connection()
            except (EOFError, TimeoutError, httpx.HTTPError, ArkAPIError) as exc:
                self.transition("disconnected", reason=type(exc).__name__)
                await asyncio.sleep(self.reconnect_delay)

    async def send_message(self, text, timeout=30):
        self.start()
        content = [{"type": "text", "text": text}]
        async with self.send_lock, asyncio.timeout(timeout):
            await self.live.wait()
            previous = set(self.events)
            receipt_ids = set()
            try:
                receipt = await self.ma.sessions.events.send(
                    self.id, events=[{"type": "user.message", "content": content}]
                )
                receipt_ids.update(e["id"] for e in receipt.data if e.get("id"))
            except (ArkAPIError, httpx.TransportError) as exc:
                if getattr(exc, "status_code", 500) < 500:
                    raise
                # Delivery is ambiguous. Reconcile history, never repeat the POST.
                await self.history()
            while True:
                self.changed.clear()
                for eid, event in reversed(self.events.items()):
                    if eid in previous or event["type"] != "user.message":
                        continue
                    if eid in receipt_ids or (not receipt_ids and event.get("content") == content):
                        return event
                try:
                    await asyncio.wait_for(self.changed.wait(), min(2, timeout / 2))
                except TimeoutError:
                    await self.live.wait()
                    await self.history()
