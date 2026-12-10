import asyncio
import json

import httpx
import pytest
from ark_ma import ManagedArk
from ark_ma.sanitize import export_bundle
from bridge.keys import KeyStore
from bridge.server import DEMO, create_app
from conftest import serve_http

BASE = "http://127.0.0.1"
SID = f"/v1/sessions/{DEMO}"
SECRET = "test-only-ark-key-026d"
SIGNED = "https://123456789.tos.example/sales?X-Tos-Credential=account&X-Tos-Signature=123"


class TestKeys(KeyStore):
    __test__ = False

    def __init__(self):
        self.value = None

    def clear(self):
        self.value = None


@pytest.fixture
def app(tmp_path):
    return create_app(db_path=tmp_path / "test.db", keys=TestKeys(), token="local-test")


@pytest.fixture
async def api(app):
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url=BASE, headers={"X-Workbench-Token": "local-test"}
        ) as api,
    ):
        yield api


async def test_gate_and_static(tmp_path):
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("renderer-build")
    app = create_app(db_path=":memory:", dist=dist, keys=TestKeys(), token="token")
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=BASE) as c,
    ):
        assert (await c.get("/")).text == "renderer-build"
        assert (await c.get("/health")).json() == {"ready": True}
        assert (await c.get("/v1/status")).status_code == 401
        for headers in [{"Host": "untrusted.example"}, {"Host": "localhost:abc"}]:
            assert (await c.get("/v1/status?token=token", headers=headers)).status_code == 403
        assert (await c.get("/v1/status", headers={"Authorization": "Bearer token"})).status_code == 200
        assert (await c.get("/v1/status", headers={"X-Workbench-Token": "token"})).status_code == 200
        assert (await c.get("/v1/status?token=token")).json()["masked_key"] is None


async def test_demo_catalog_files_and_replay(api):
    assert (await api.get("/v1/sessions")).json()["items"][0]["id"] == DEMO
    for name in ["agents", "environments"]:
        assert (await api.get("/v1/" + name)).json()["items"][0]["name"]
    snap = (await api.get(SID + "/snapshot")).json()
    assert len(snap["frames"]) == 97 and snap["frames"][0]["comments"] == ["ready"]
    assert len(snap["events"]) == 96 and len(snap["spans"]) == 17 and len(snap["tools"]) == 16
    events = await api.get(SID + "/stream?after_seq=0&token=local-test")
    assert events.headers["content-type"].startswith("text/event-stream")
    rows = [json.loads(line[6:]) for line in events.text.splitlines() if line.startswith("data: ")]
    seq = [row["seq"] for row in rows]
    assert seq == sorted(set(seq)) and seq[-1] == snap["last_seq"]
    assert all(r["seq"] > seq[50] for r in rows[51:])
    tail = (await api.get(SID + f"/stream?after_seq={seq[50]}")).text
    assert len([line for line in tail.splitlines() if line.startswith("id: ")]) == len(rows) - 51
    assert (await api.get(SID + f"/stream?after_seq={seq[-1]}")).text == ""
    assert (await api.post(SID + "/messages", json={"text": "hi"})).status_code == 409
    assert (await api.post(SID + "/actions/call/resolve", json={"result": "deny"})).status_code == 409
    for item in (await api.get(SID + "/files")).json()["items"]:
        expected = "42" if item["filename"] == "final.txt" else "47"
        assert (await api.get(SID + "/files/" + item["id"] + "/content")).text == expected
    assert (await api.get(SID + "/files/foreign/content")).status_code == 404


async def test_roundtrip_and_no_secrets_on_disk(api, tmp_path):
    status = (await api.post("/v1/auth/key", json={"key": SECRET})).json()
    assert status["masked_key"] == "ark-…026d"
    secret = {
        "Authorization": "Bearer arbitrary-other-secret",
        "url": SIGNED,
        "path": "/Users/local-person/data",
        "api": SECRET,
    }
    bundle = (await api.get(SID + "/export")).json()
    bundle["resources"]["test"] = secret
    imported = await api.post("/v1/sessions/import", json=bundle)
    assert imported.status_code == 200, imported.text
    sid = "/v1/sessions/" + imported.json()["id"]
    archive = (await api.get(sid + "/export")).json()
    for forbidden in [SECRET, "arbitrary-other-secret", "X-Tos-", "123456789", "/Users/local-person"]:
        assert forbidden not in json.dumps(archive)
        assert forbidden.encode() not in (tmp_path / "test.db").read_bytes()
    assert archive["resources"]["test"]["url"] == "<REDACTED_SIGNED_URL>"
    first = (await api.get(sid + "/snapshot")).json()
    second_id = (await api.post("/v1/sessions/import", json=archive)).json()["id"]
    second = (await api.get("/v1/sessions/" + second_id + "/snapshot")).json()
    for k in ["events", "frames", "spans", "tools", "turns", "pending_actions", "connection_bands"]:
        assert first[k] == second[k] == (await api.get(SID + "/snapshot")).json()[k]
    assert [(r["kind"], r["payload"]) for r in bundle["records"]] == [
        (r["kind"], r["payload"]) for r in archive["records"]
    ]
    assert (await api.delete("/v1/auth/key")).json()["has_key"] is False
    assert (await api.post("/v1/sessions/import", json={"version": 999})).status_code == 422


def test_sanitize_raw_fields():
    bundle = export_bundle(
        {
            "raw": "Authorization: Bearer second-secret\r\n" + SIGNED,
            "headers": {"aUtHoRiZaTiOn": "private"},
            "path": "/Users/a/work",
            "text": "Key=" + SECRET,
        },
        (SECRET,),
    )
    assert bundle["raw"] == "Authorization: <REDACTED>\r\n<REDACTED_SIGNED_URL>"
    assert bundle["redaction_summary"] == {"authorization": 2, "signed_url": 1, "home": 1, "secret": 1}


async def test_live_crud_manual_actions_messages_and_files(tmp_path, sample):
    from fastapi import FastAPI, Request
    from fastapi.responses import StreamingResponse

    remote = FastAPI()
    ready = asyncio.Event()
    queue = asyncio.Queue()
    history = [
        {"id": "ask", "type": "agent.tool_use", "name": "read"},
        {"id": "call_custom", "type": "agent.custom_tool_use", "name": "counter"},
        {
            "id": "idle",
            "type": "session.status_idle",
            "stop_reason": {"type": "requires_action", "event_ids": ["ask", "call_custom"]},
        },
    ]
    posts = []
    sess = {**sample["session"], "id": "s"}

    @remote.get("/sessions/s/events/stream")
    async def stream():
        async def frames():
            yield ": ready\n\n"
            ready.set()
            while True:
                yield "data: " + json.dumps(await queue.get()) + "\n\n"

        return StreamingResponse(frames(), media_type="text/event-stream")

    @remote.get("/sessions/s/events")
    async def events():
        return {"data": history}

    @remote.post("/sessions/s/events")
    async def send(req: Request):
        assert ready.is_set()
        (event,) = (await req.json())["events"]
        posts.append(event)
        echo = {**event, "id": "echo-" + str(len(posts))}
        history.append(echo)
        await queue.put(echo)
        return {"data": [echo]}

    @remote.get("/files")
    async def files(req: Request):
        assert req.query_params["scope_id"] == "s"
        return {
            "has_more": False,
            "data": [{**sample["resources"]["files"]["data"][0], "download_url": SIGNED}],
        }

    @remote.api_route("/{resource}", methods=["GET", "POST"])
    async def crud(resource: str, req: Request):
        obj = sess if resource == "sessions" else sample["resources"][resource[:-1]]
        if req.method == "POST":
            return {**obj, **await req.json()} if resource != "sessions" else obj
        return {"data": [obj]}

    async def download(req):
        assert "authorization" not in req.headers
        return httpx.Response(200, content=b"42")

    async with serve_http(remote) as base:

        def factory(key, journal):
            http = httpx.AsyncClient(
                trust_env=False, mounts={"https://123456789.tos.example": httpx.MockTransport(download)}
            )
            return ManagedArk(key, base_url=base, journal=journal, http_client=http)

        app = create_app(db_path=tmp_path / "live.db", keys=TestKeys(), factory=factory, token="local-test")
        async with (
            serve_http(app) as local,
            httpx.AsyncClient(
                base_url=local, trust_env=False, headers={"X-Workbench-Token": "local-test"}
            ) as c,
        ):
            await c.post("/v1/auth/key", json={"key": SECRET})
            for resource, body in [
                ("agents", {"name": "test", "model": {"id": "m"}}),
                ("environments", {"name": "test", "config": {"type": "cloud"}}),
            ]:
                assert (await c.get("/v1/" + resource)).json()["items"]
                assert (await c.post("/v1/" + resource, json=body)).json()["name"] == "test"
            assert len((await c.get("/v1/sessions")).json()["items"]) == 2
            session = (await c.post("/v1/sessions", json={"agent": "a", "environment_id": "e"})).json()
            assert session["id"] == "s" and not session["read_only"]
            root = "/v1/sessions/s/"
            for call, body in [
                ("ask", {"result": "deny", "deny_message": "no"}),
                ("call_custom", {"content": "ok"}),
            ]:
                resp = await c.post(root + "actions/" + call + "/resolve", json=body)
                assert resp.status_code == 200, resp.text
            last = (await c.get(root + "snapshot")).json()["last_seq"]
            async with c.stream("GET", root + f"stream?after_seq={last}") as live:
                msg = await c.post(root + "messages", json={"text": "sale"})
                assert msg.json()["event"]["type"] == "user.message"
                async with asyncio.timeout(3):
                    async for line in live.aiter_lines():
                        if line.startswith("data: "):
                            row = json.loads(line[6:])
                            assert row["seq"] > last
                            if row["kind"] == "event" and row["payload"]["id"] == msg.json()["event"]["id"]:
                                break
            snap = (await c.get(root + "snapshot")).json()
            assert not snap["pending_actions"] and snap["connection_bands"][-1]["state"] == "live"
            assert [e["type"] for e in posts] == [
                "user.tool_confirmation",
                "user.custom_tool_result",
                "user.message",
            ]
            (item,) = (await c.get(root + "files")).json()["items"]
            assert item["download_url"] == "<REDACTED_SIGNED_URL>"
            assert (await c.get(root + "files/" + item["id"] + "/content")).content == b"42"
            assert (await c.post(root + "actions/ask/resolve", json={"result": "allow"})).status_code == 409


def test_nested_wire_credentials_are_scrubbed_without_changing_unrelated_frames():
    header = {"request": {"Authorization": "Digest username=a, response=distinct-secret"}}
    event = {"id": "e", "content": [{"text": json.dumps(header)}]}
    frame = "event: trace\r\ndata: " + json.dumps(event) + "\r\n\r\n"
    result = export_bundle({"raw": frame, "header_pairs": [["Authorization", "Basic distinct-secret"]]})
    assert "distinct-secret" not in json.dumps(result)
    assert result["raw"].endswith("\r\n\r\n")
    assert export_bundle(result) == result
    plain = 'data: {"s":"Authorization is configured", "n": 3}\n\n'
    assert export_bundle({"raw": plain})["raw"] == plain


async def test_cached_tool_effect_survives_reopen(tmp_path):
    from bridge.store import Store

    calls = 0
    for _ in range(2):
        store = Store(tmp_path / "tools.db")
        try:
            async with ManagedArk("fake", journal=store) as client:

                @client.tool("append")
                def append():
                    nonlocal calls
                    calls += 1
                    return calls

                answer = await client.execute({"name": "append", "input": {}, "call_id": "call_xyz"})
                assert answer["content"] == [{"type": "text", "text": "1"}]
        finally:
            store.db.close()
    assert calls == 1


def test_keychain_opt_in_and_environment_precedence(monkeypatch):
    from subprocess import CompletedProcess

    import bridge.keys as key_module

    stored = {}
    calls = []

    def security(self, command, *args):
        calls.append(command)
        if command == "add-generic-password":
            stored["key"] = args[-1]
        if command == "delete-generic-password":
            stored.clear()
        return CompletedProcess(
            [], 0 if stored or command.startswith("delete") else 44, stored.get("key", "")
        )

    monkeypatch.setattr(key_module.sys, "platform", "darwin")
    monkeypatch.setattr(KeyStore, "security", security)
    monkeypatch.delenv("ARK_API_KEY", raising=False)
    keys = KeyStore()
    keys.set("temporary", remember=False)
    assert calls == ["find-generic-password"] and not stored
    keys.set(SECRET, remember=True)
    assert KeyStore().status() == {"has_key": True, "masked_key": "ark-…026d"}
    monkeypatch.setenv("ARK_API_KEY", "environment-first")
    assert KeyStore().value == "environment-first"
    keys.clear()
    assert not stored and keys.value is None
