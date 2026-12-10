import asyncio
import json
import socket
from contextlib import asynccontextmanager
from pathlib import Path

import pytest
import uvicorn

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="session")
def sample():
    return json.loads((ROOT / "fixtures/sample_sales_reconcile_96.json").read_text())


@asynccontextmanager
async def serve_http(app):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        sock.listen()
        server = uvicorn.Server(
            uvicorn.Config(
                app, log_level="error", access_log=False, timeout_keep_alive=5, timeout_graceful_shutdown=1
            )
        )
        task = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            async with asyncio.timeout(5):
                while not server.started:
                    await asyncio.sleep(0.005)
            yield f"http://127.0.0.1:{sock.getsockname()[1]}"
        finally:
            server.should_exit = True
            await task
