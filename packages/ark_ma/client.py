import asyncio
import inspect
import json

import httpx
from arkruntime import AsyncArk

from .stream import SessionStream


class MemoryJournal(dict):
    def save(self, call_id, result):
        self[call_id] = result


def custom_result(call_id, value, is_error=False):
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    return {
        "type": "user.custom_tool_result",
        "custom_tool_use_id": call_id,
        "content": [{"type": "text", "text": text}],
        "is_error": is_error,
    }


class ManagedArk:
    def __init__(
        self, api_key, *, base_url="https://ark.cn-beijing.volces.com/api/v3", http_client=None, journal=None
    ):
        self.http = http_client or httpx.AsyncClient()
        self.base_url = base_url.rstrip("/")
        self.sdk = AsyncArk(api_key=api_key, base_url=self.base_url, max_retries=0, http_client=self.http)
        self.agents, self.environments = self.sdk.agents, self.sdk.environments
        self.sessions, self.files = self.sdk.sessions, self.sdk.files
        self.journal = journal if journal is not None else MemoryJournal()
        self.handlers = {}
        self._dispatch_lock = asyncio.Lock()
        self._streams = {}

    def tool(self, name):
        def register(fn):
            self.handlers[name] = fn
            return fn

        return register

    async def execute(self, action):
        call_id = action["call_id"]
        async with self._dispatch_lock:
            if (cached := self.journal.get(call_id)) is not None:
                return cached
            handler = self.handlers[action["name"]]
            args = action["input"] or {}
            try:
                if inspect.iscoroutinefunction(handler):
                    value = await handler(**args)
                else:
                    value = await asyncio.to_thread(handler, **args)
                result = custom_result(call_id, value)
            except Exception as exc:
                # Handler errors are part of the tool protocol and must reach the agent.
                result = custom_result(call_id, str(exc), is_error=True)
            self.journal.save(call_id, result)
            return result

    def stream(self, session_id, **options):
        if session_id not in self._streams:
            self._streams[session_id] = SessionStream(self, session_id, **options)
        return self._streams[session_id]

    async def close(self):
        for stream in self._streams.values():
            await stream.close()
        await self.sdk.close()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        await self.close()
