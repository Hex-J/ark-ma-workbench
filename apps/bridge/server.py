import argparse
import asyncio
import hmac
import json
import os
import secrets
import socket
import sysconfig
import webbrowser
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit
from uuid import uuid4

import uvicorn
from ark_ma import fold
from ark_ma.sanitize import export_bundle, sanitize
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, SecretStr

from .keys import KeyStore
from .store import Store, encode

ROOT = Path(__file__).resolve().parents[2]
DEMO = "demo-sales-reconcile-96"
FIXTURE = "sample_sales_reconcile_96.json"


class KeyInput(BaseModel):
    key: SecretStr = Field(min_length=1)
    remember: bool = False


class Message(BaseModel):
    text: str = Field(min_length=1)


class Resolution(BaseModel):
    result: Literal["allow", "deny"] | None = None
    deny_message: str | None = None
    content: str | None = None
    is_error: bool = False


class Record(BaseModel):
    seq: int
    kind: Literal["event", "frame", "snapshot_patch", "connection"]
    payload: dict


class Archive(BaseModel):
    version: Literal[1]
    session: dict
    resources: dict
    events: list[dict]
    frames: list[dict] | None = None
    records: list[Record] | None = None
    connection_bands: list[dict] = []
    redaction_summary: dict[str, int] = {}


def wire(model):
    return model.model_dump(mode="json", exclude_unset=True)


def create_app(*, db_path=None, token=None, keys=None, factory=None, dist=None):
    if db_path is None:
        directory = Path.home() / "Library/Application Support/ark-ma-workbench"
        directory.mkdir(parents=True, exist_ok=True)
        db_path = directory / "sessions.db"
    db = Store(db_path)
    keys = keys if keys is not None else KeyStore()
    token = token or secrets.token_urlsafe(32)
    ma = None
    upstream_errors = ()
    if db.metadata(DEMO) is None:
        fixture = ROOT / "fixtures" / FIXTURE
        if not fixture.exists():
            fixture = Path(sysconfig.get_path("data")) / "share/ark-ma-workbench" / FIXTURE
        bundle = json.loads(fixture.read_text())
        db.load_archive(DEMO, bundle, "demo")

    def clean(value):
        return sanitize(value, (keys.value, token))[0]

    class Journal:
        get = staticmethod(db.get)

        @staticmethod
        def save(call_id, result):
            db.save(call_id, clean(result))

    def client():
        nonlocal ma, upstream_errors
        if not keys.value:
            raise HTTPException(409, "API key required")
        if ma is None:
            from ark_ma import ManagedArk
            from arkruntime._exceptions import ArkAPIError
            from httpx import HTTPError

            upstream_errors = (HTTPError, ArkAPIError)
            ma = (factory or ManagedArk)(keys.value, journal=Journal())
        return ma

    async def close_client():
        nonlocal ma
        if ma:
            await ma.close()
            ma = None

    @asynccontextmanager
    async def lifespan(app):
        yield
        await close_client()
        db.db.close()

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.token = token
    dev_url = os.getenv("VITE_DEV_SERVER_URL")
    if dev_url:
        origin = urlsplit(dev_url)
        if origin.scheme in {"http", "https"} and origin.hostname in {"localhost", "127.0.0.1", "::1"}:
            app.add_middleware(
                CORSMiddleware,
                allow_origins=[f"{origin.scheme}://{origin.netloc}"],
                allow_methods=["GET", "POST", "DELETE"],
                allow_headers=["Authorization", "X-Workbench-Token", "Content-Type"],
            )

    @app.middleware("http")
    async def guard(req, next_handler):
        host = req.headers.get("host", "").split(":")
        if (
            host[0] not in {"127.0.0.1", "localhost"}
            or len(host) > 2
            or (len(host) == 2 and not host[1].isdigit())
        ):
            return JSONResponse({"detail": "Invalid Host"}, 403)
        if req.url.path.startswith("/v1/") and req.method != "OPTIONS":
            bearer = req.headers.get("authorization", "").partition(" ")
            candidates = [req.headers.get("x-workbench-token"), req.query_params.get("token")]
            if bearer[0].lower() == "bearer":
                candidates.append(bearer[2])
            if not any(hmac.compare_digest(v.encode(), token.encode()) for v in candidates if v):
                return JSONResponse({"detail": "Token required"}, 401)
        try:
            response = await next_handler(req)
        except upstream_errors:
            response = JSONResponse({"detail": "Upstream request failed"}, 502)
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(RequestValidationError)
    async def invalid(req, exc):
        return JSONResponse({"detail": "Invalid request fields"}, 422)

    def metadata(sid):
        meta = db.metadata(sid)
        if not meta:
            raise HTTPException(404, "Unknown session")
        return meta

    streams = {}

    def connect(sid):
        meta = metadata(sid)
        if meta["session"]["read_only"]:
            raise HTTPException(409, "Read-only replay")
        ark = client()
        if sid not in streams:
            snapshot = db.snapshot(sid)
            session_secrets = (keys.value, token)

            def record(kind, data):
                if kind == "frame":
                    data = {**data, "source": "wire"}
                payload, counts = sanitize(data, session_secrets)
                db.append(sid, kind, payload, counts)

            streams[sid] = ark.stream(
                sid,
                events=db.wire_events(sid),
                connection_bands=snapshot["connection_bands"],
                on_record=record,
            )
        return streams[sid].start()

    @app.get("/health")
    async def health():
        return {"ready": True}

    @app.get("/v1/status")
    async def status():
        return dict(**keys.status(), demo_session_id=DEMO)

    @app.post("/v1/auth/key")
    async def set_key(body: KeyInput):
        value = body.key.get_secret_value().strip()
        if not value or not value.isascii() or not value.isprintable():
            raise HTTPException(422, "Invalid API key")
        try:
            keys.set(value, body.remember)
        except RuntimeError as exc:
            raise HTTPException(503, str(exc)) from exc
        await close_client()
        streams.clear()
        return await status()

    @app.delete("/v1/auth/key")
    async def delete_key():
        try:
            keys.clear()
        except RuntimeError as exc:
            raise HTTPException(503, str(exc)) from exc
        await close_client()
        streams.clear()
        return await status()

    def save_live(session):
        sid = session["id"]
        meta = db.metadata(sid) or {"resources": {}}
        meta["session"] = clean(dict(**session, mode="live", read_only=False))
        db.set_metadata(sid, meta)
        return meta["session"]

    async def list_remote(name):
        resource = getattr(client(), name)
        args, rows = {}, []
        while True:
            page = await resource.list(**args)
            rows.extend(wire(item) for item in page.data)
            if not page.next_page:
                return clean(rows)
            args["page"] = page.next_page

    def add_resource(name, allowed, required):
        async def listing():
            return {
                "items": await list_remote(name) if keys.value else [metadata(DEMO)["resources"][name[:-1]]]
            }

        async def create(body: dict):
            if not required <= body.keys() or body.keys() - allowed:
                raise HTTPException(422, "Invalid resource fields")
            obj = await getattr(client(), name).create(**body)
            return clean(wire(obj))

        app.add_api_route("/v1/" + name, listing, methods=["GET"])
        app.add_api_route("/v1/" + name, create, methods=["POST"])

    add_resource("agents", {"name", "model", "system", "tools"}, {"name", "model"})
    add_resource("environments", {"name", "config"}, {"name", "config"})

    @app.get("/v1/sessions")
    async def sessions():
        if keys.value:
            for session in await list_remote("sessions"):
                save_live(session)
        return {"items": db.catalog()}

    @app.post("/v1/sessions")
    async def create_session(body: dict):
        if not {"agent", "environment_id"} <= body.keys() or body.keys() - {
            "agent",
            "environment_id",
            "title",
        }:
            raise HTTPException(422, "Expected agent, environment_id and optional title")
        session = save_live(wire(await client().sessions.create(**body)))
        connect(session["id"])
        return session

    @app.post("/v1/sessions/import")
    async def import_session(body: Archive):
        bundle = export_bundle(body.model_dump(exclude_none=True), (keys.value, token))
        try:
            view = fold(bundle["events"], bundle.get("connection_bands", []))
            records = bundle.get("records")
            if records is not None:
                recorded = fold(r["payload"] for r in records if r["kind"] == "event")
                if recorded.events != view.events:
                    raise ValueError("Archive records and events disagree")
        except (TypeError, KeyError, ValueError, AttributeError) as exc:
            raise HTTPException(422, "Invalid archive events") from exc
        return db.load_archive("import-" + uuid4().hex, bundle, "import")

    @app.get("/v1/sessions/{sid}/snapshot")
    async def snapshot(sid: str):
        meta = metadata(sid)
        if not meta["session"]["read_only"] and keys.value:
            connect(sid)
        return db.snapshot(sid)

    @app.get("/v1/sessions/{sid}/stream")
    async def stream(req: Request, sid: str, after_seq: int = Query(0, ge=0)):
        last_id = req.headers.get("last-event-id", "")
        if last_id.isascii() and last_id.isdecimal():
            after_seq = max(after_seq, int(last_id))
        offline = metadata(sid)["session"]["read_only"]
        if offline and last_id and not db.records(sid, after_seq, 1):
            return Response(status_code=204)
        if not offline:
            connect(sid)

        async def records():
            cursor = after_seq
            while True:
                signal = db.signals.setdefault(sid, asyncio.Event())
                rows = db.records(sid, cursor, 128)
                for row in rows:
                    cursor = row["seq"]
                    yield f"id: {cursor}\nevent: {row['kind']}\ndata: {encode(row)}\n\n"
                if rows:
                    continue
                if offline:
                    break
                try:
                    await asyncio.wait_for(signal.wait(), 15)
                except TimeoutError:
                    yield ": heartbeat\n\n"

        return StreamingResponse(records(), media_type="text/event-stream")

    @app.post("/v1/sessions/{sid}/messages")
    async def message(sid: str, body: Message):
        try:
            event = await connect(sid).send_message(body.text)
        except TimeoutError as exc:
            raise HTTPException(504, "Delivery unconfirmed") from exc
        return {"event": clean(event)}

    @app.post("/v1/sessions/{sid}/actions/{call_id}/resolve")
    async def resolve(sid: str, call_id: str, body: Resolution):
        stream = connect(sid)
        try:
            await asyncio.wait_for(stream.live.wait(), 15)
        except TimeoutError as exc:
            raise HTTPException(504, "Session not ready") from exc
        action = next((a for a in stream.view.pending_actions if a["call_id"] == call_id), None)
        if not action:
            raise HTTPException(409, "Action no longer pending")
        if action["answer_type"] == "user.tool_confirmation":
            if not body.result:
                raise HTTPException(422, "Expected allow or deny")
            answer = dict(type=action["answer_type"], tool_use_id=call_id, result=body.result)
            if body.deny_message:
                answer["deny_message"] = body.deny_message
        elif body.content is not None:
            from ark_ma.client import custom_result

            answer = custom_result(call_id, body.content, body.is_error)
        elif action["name"] in client().handlers:
            answer = await client().execute(action)
        else:
            raise HTTPException(422, "Expected custom tool content")
        receipt = await client().sessions.events.send(sid, events=[answer])
        return {"data": clean(receipt.data)}

    async def file_rows(sid, meta):
        if meta["session"]["read_only"]:
            return meta["resources"].get("files", {}).get("data", [])
        page = await client().files.list(scope_id=sid, purpose="agent")
        return [wire(f) async for f in page]

    @app.get("/v1/sessions/{sid}/files")
    async def files(sid: str):
        meta = metadata(sid)
        rows = clean(await file_rows(sid, meta))
        if not meta["session"]["read_only"]:
            meta["resources"]["files"] = {"data": rows}
            db.set_metadata(sid, meta)
        return {"items": rows}

    @app.get("/v1/sessions/{sid}/files/{file_id}/content")
    async def file_content(sid: str, file_id: str):
        meta = metadata(sid)
        item = next((i for i in await file_rows(sid, meta) if i["id"] == file_id), None)
        if not item:
            raise HTTPException(404, "Unknown session file")
        if meta["session"]["read_only"]:
            text = meta["resources"].get("file_text", {}).get(file_id)
            if text is None:
                raise HTTPException(404, "Content unavailable in archive")
            data = text.encode()
        else:
            url = item.get("download_url")
            if not url:
                url = wire(await client().files.retrieve(file_id)).get("download_url")
            if not url or urlsplit(url).scheme != "https":
                raise HTTPException(502, "Download URL unavailable")
            response = await client().http.get(url)
            response.raise_for_status()
            data = response.content
        if keys.value:
            data = data.replace(keys.value.encode(), b"<REDACTED>")
        return Response(
            data, media_type="application/octet-stream", headers={"Content-Disposition": "attachment"}
        )

    @app.get("/v1/sessions/{sid}/export")
    async def export(sid: str):
        meta = metadata(sid)
        snap = db.snapshot(sid)
        return export_bundle(
            dict(
                version=1,
                **meta,
                events=snap["events"],
                frames=snap["frames"],
                connection_bands=snap["connection_bands"],
                records=db.records(sid),
            ),
            (keys.value, token),
        )

    dist = Path(dist) if dist else ROOT / "apps/desktop/renderer/dist"
    if dist.is_dir():
        app.mount("/", StaticFiles(directory=dist, html=True))
    return app


def serve(open_browser=False):
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=0)
    port = parser.parse_args().port
    app = create_app()
    host = "127.0.0.1"
    with socket.socket() as sock:
        sock.bind((host, port))
        sock.listen()
        port = sock.getsockname()[1]

        class Server(uvicorn.Server):
            async def startup(self, sockets=None):
                await super().startup(sockets)
                if self.started:
                    print(encode(dict(ready=True, host=host, port=port, token=app.state.token)), flush=True)
                    if open_browser:
                        await asyncio.to_thread(
                            webbrowser.open, f"http://{host}:{port}/?token={app.state.token}"
                        )

        config = uvicorn.Config(
            app, host=host, access_log=False, log_level="warning", ws="none", timeout_graceful_shutdown=2
        )
        Server(config).run(sockets=[sock])


def cli():
    serve(open_browser=True)


if __name__ == "__main__":
    serve()
