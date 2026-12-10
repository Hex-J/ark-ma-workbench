import asyncio
import json

import httpx
import pytest
from ark_ma import ManagedArk
from ark_ma.reducer import utc
from conftest import serve_http
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, StreamingResponse


class FakeArk:
    """The server commits a missing suffix while the subscriber is disconnected."""

    def __init__(self, events, cut, lose_receipt=False, commit_first=False, abrupt=False):
        self.app = FastAPI()
        self.events, self.cut = events, cut
        self.abrupt = abrupt
        self.lose_receipt, self.commit_first = lose_receipt, commit_first
        self.log = []
        self.connections = self.posts = 0
        self.pages = []
        self.caught_up = asyncio.Event()
        self.queue = asyncio.Queue()
        self.app.add_api_route("/sessions/s/events", self.history)
        self.app.add_api_route("/sessions/s/events", self.send, methods=["POST"])
        self.app.add_api_route("/sessions/s/events/stream", self.stream)

    async def history(self, req: Request):
        q = req.query_params
        assert q["order"] == "asc"
        self.pages.append(dict(q))
        # Freeze the history slice at request time. Live frames can overlap a page.
        rows = [
            e
            for e in self.log
            if "created_at[gte]" not in q or utc(e["created_at"]) >= utc(q["created_at[gte]"])
        ]
        offset = int(q.get("page", 0))
        page = rows[offset : offset + 13]
        more = offset + len(page) < len(rows)
        if not more:
            self.caught_up.set()
        return {"data": page, "next_page": str(offset + 13) if more else None}

    async def send(self, req: Request):
        self.posts += 1
        (answer,) = (await req.json())["events"]
        if self.posts == 1 and self.lose_receipt and not self.commit_first:
            return JSONResponse({"error": {"message": "lost receipt"}}, 503)
        echo = dict(answer, id="answer-1", created_at="2026-12-10T02:13:04Z")
        self.log.append(echo)
        await self.queue.put(echo)
        if self.posts == 1 and self.lose_receipt:
            return JSONResponse({"error": {"message": "lost receipt"}}, 503)
        return {"data": [echo]}

    async def stream(self):
        self.connections += 1
        attempt = self.connections
        self.caught_up.clear()

        def frame(e):
            return "data: " + json.dumps(e) + "\n\n"

        async def body():
            yield ": ready\r\n\r\n"
            if attempt == 1:
                await self.caught_up.wait()
                stop = len(self.events) if self.cut is None else self.cut
                for e in self.events[:stop]:
                    self.log.append(e)
                    yield frame(e)
                if self.cut is not None:
                    self.log.extend(self.events[stop:])
                    if self.abrupt:
                        yield b'data: {"id":'
                        raise ConnectionResetError("injected mid-frame reset")
                    return
            else:
                # Deliberate overlap during list pagination and an idle heartbeat.
                yield frame(self.events[-1])
                yield ": ping\n\n"
            while True:
                yield frame(await self.queue.get())

        return StreamingResponse(body(), media_type="text/event-stream")


async def replay(sample, cut, lose=False, commit=False, handler_error=False, abrupt=False):
    use = {
        "type": "agent.custom_tool_use",
        "id": "call_once",
        "name": "counter",
        "input": {"step": 1},
        "created_at": "2026-12-10T02:13:01Z",
    }
    idle = {
        "type": "session.status_idle",
        "id": "idle",
        "created_at": "2026-12-10T02:13:02Z",
        "stop_reason": {"type": "requires_action", "event_ids": ["call_once"]},
    }
    events = [*sample["events"], use, idle]
    server = FakeArk(events, cut, lose, commit, abrupt)
    calls = 0
    async with serve_http(server.app) as base:
        async with ManagedArk("fake", base_url=base, http_client=httpx.AsyncClient(trust_env=False)) as ma:

            @ma.tool("counter")
            def counter(step):
                nonlocal calls
                calls += step
                if handler_error:
                    raise ValueError("invalid sale")
                return calls

            stream = ma.stream("s", reconnect_delay=0.002).start()
            async with asyncio.timeout(5):
                while "answer-1" not in stream.events:
                    if stream.task.done():
                        await stream.task
                    await asyncio.sleep(0.002)
            view = stream.view
            assert not view.pending_actions
            assert calls == 1 and server.posts == (2 if lose and not commit else 1)
            assert view.events[-1]["is_error"] == handler_error
            if abrupt:
                assert any(b["reason"] == "RemoteProtocolError" for b in view.connection_bands)
            if cut is not None:
                assert any(b["state"] == "disconnected" for b in view.connection_bands)
                assert any(b["backfill"] > 0 for b in view.connection_bands)
                if cut:
                    assert any("created_at[gte]" in q for q in server.pages)
                if cut < 80:
                    assert any("page" in q for q in server.pages)
            return view.model_dump(exclude={"connection_bands"})


@pytest.fixture(scope="module")
def uninterrupted(sample):
    return asyncio.run(replay(sample, None))


@pytest.mark.parametrize("cut", range(97))
async def test_every_real_frame_boundary(sample, uninterrupted, cut):
    assert await replay(sample, cut) == uninterrupted


@pytest.mark.parametrize("commit", [True, False])
async def test_lost_tool_receipt(sample, uninterrupted, commit):
    assert await replay(sample, 53, True, commit) == uninterrupted


async def test_handler_error_reaches_agent(sample):
    view = await replay(sample, None, handler_error=True)
    assert view["events"][-1]["content"][0]["text"] == "invalid sale"


async def test_ready_timeout_idle_watchdog_and_history_delivery():
    app = FastAPI()
    opens = posts = 0
    log = []
    release = asyncio.Event()
    waiting = asyncio.Event()

    @app.get("/sessions/s/events/stream")
    async def stream():
        nonlocal opens
        opens += 1
        attempt = opens

        async def frames():
            if attempt == 1:
                # Heartbeats keep TCP healthy but cannot satisfy the ready deadline.
                while True:
                    yield ": ping\n\n"
                    await asyncio.sleep(0.01)
            if attempt == 2:
                yield ": ready\n\n"
                await asyncio.Event().wait()  # Trigger the independent read-idle timer.
            waiting.set()
            await release.wait()
            yield ": ready\n\n"
            while True:
                yield ": ping\n\n"
                await asyncio.sleep(0.01)

        return StreamingResponse(frames(), media_type="text/event-stream")

    @app.get("/sessions/s/events")
    async def history():
        return {"data": log}

    @app.post("/sessions/s/events")
    async def send(req: Request):
        nonlocal posts
        assert release.is_set()
        posts += 1
        (event,) = (await req.json())["events"]
        log.append(dict(event, id="echo-committed", processed_at=None))
        return JSONResponse({"error": {"message": "lost ack"}}, 503)

    async with (
        serve_http(app) as base,
        ManagedArk("fake", base_url=base, http_client=httpx.AsyncClient(trust_env=False)) as ma,
    ):
        stream = ma.stream("s", ready_timeout=0.15, idle_timeout=0.07, reconnect_delay=0.002).start()
        await asyncio.wait_for(waiting.wait(), 3)
        task = asyncio.create_task(stream.send_message("exactly once"))
        await asyncio.sleep(0.02)
        assert posts == 0 and not task.done() and not stream.live.is_set()
        release.set()
        assert (await asyncio.wait_for(task, 3))["id"] == "echo-committed"
        assert posts == 1
        assert [b["state"] for b in stream.bands].count("disconnected") == 2


async def test_echo_is_required_even_with_http_receipt():
    server = FakeArk([], None)

    async def mock_send(req: Request):
        return {"data": [{"type": "user.message", "id": "receipt-only"}]}

    # Replace the write endpoint with a receipt that never appears in history or SSE.
    server.app.router.routes[:] = [
        r for r in server.app.router.routes if not (r.path == "/sessions/s/events" and "POST" in r.methods)
    ]
    server.app.add_api_route("/sessions/s/events", mock_send, methods=["POST"])
    async with (
        serve_http(server.app) as base,
        ManagedArk("fake", base_url=base, http_client=httpx.AsyncClient(trust_env=False)) as ma,
    ):
        stream = ma.stream("s").start()
        with pytest.raises(TimeoutError):
            await stream.send_message("missing", timeout=0.15)


async def test_truncated_http_body_discards_partial_frame(sample, uninterrupted):
    assert await replay(sample, 47, abrupt=True) == uninterrupted
