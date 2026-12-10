import json
import sqlite3
from collections import Counter
from dataclasses import asdict

from ark_ma.reducer import fold
from ark_ma.sse import SSEDecoder


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


class Store:
    def __init__(self, path):
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, metadata TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS records (
                seq INTEGER PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS session_seq ON records(session_id,seq);
            CREATE TABLE IF NOT EXISTS journal (call_id TEXT PRIMARY KEY, payload TEXT NOT NULL);
        """)
        self.signals = {}

    def get(self, call_id):
        row = self.db.execute("SELECT payload FROM journal WHERE call_id=?", (call_id,)).fetchone()
        return json.loads(row[0]) if row else None

    def save(self, call_id, result):
        with self.db:
            self.db.execute("INSERT INTO journal VALUES (?,?)", (call_id, encode(result)))

    def metadata(self, sid):
        row = self.db.execute("SELECT metadata FROM sessions WHERE id=?", (sid,)).fetchone()
        return json.loads(row[0]) if row else None

    def catalog(self):
        return [json.loads(row[0])["session"] for row in self.db.execute("SELECT metadata FROM sessions")]

    def set_metadata(self, sid, meta):
        with self.db:
            self.db.execute("INSERT OR REPLACE INTO sessions VALUES (?,?)", (sid, encode(meta)))

    def insert(self, sid, kind, data):
        self.db.execute(
            "INSERT INTO records(session_id,kind,payload) VALUES (?,?,?)", (sid, kind, encode(data))
        )

    def append(self, sid, kind, data, counts=None):
        with self.db:
            self.insert(sid, kind, data)
            if counts:
                meta = self.metadata(sid)
                meta["redaction_summary"] = dict(Counter(meta.get("redaction_summary", {})) + Counter(counts))
                self.db.execute("UPDATE sessions SET metadata=? WHERE id=?", (encode(meta), sid))
            if kind == "event":
                self.insert(
                    sid,
                    "snapshot_patch",
                    {"refresh": ["events", "spans", "tools", "turns", "pending_actions"]},
                )
        if signal := self.signals.pop(sid, None):
            signal.set()

    def records(self, sid, after=0, limit=-1):
        rows = self.db.execute(
            "SELECT seq,kind,payload FROM records WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?",
            (sid, after, limit),
        )
        return [dict(seq=n, kind=k, payload=json.loads(v)) for n, k, v in rows]

    def wire_events(self, sid):
        rows = self.db.execute(
            "SELECT payload FROM records WHERE session_id=? AND kind='event' ORDER BY seq", (sid,)
        )
        return [json.loads(row[0]) for row in rows]

    def snapshot(self, sid):
        events, frames, bands = [], [], []
        last = 0
        for row in self.records(sid):
            last = row["seq"]
            group = {"frame": frames, "event": events, "connection": bands}.get(row["kind"])
            if group is not None:
                group.append(row["payload"])
        return dict(
            session=self.metadata(sid)["session"],
            last_seq=last,
            frames=frames,
            **fold(events, bands).model_dump(),
        )

    def load_archive(self, sid, bundle, mode):
        events = bundle["events"]
        session = {**bundle["session"], "id": sid, "mode": mode, "read_only": True}
        meta = dict(
            session=session,
            resources=bundle["resources"],
            redaction_summary=bundle.get("redaction_summary", {}),
        )
        with self.db:
            self.db.execute("INSERT INTO sessions VALUES (?,?)", (sid, encode(meta)))
            if "records" in bundle:
                for record in bundle["records"]:
                    self.insert(sid, record["kind"], record["payload"])
                return session
            if "frames" not in bundle:
                stamp = session.get("created_at", "")
                decoder = SSEDecoder(clock=lambda: stamp)

                def replay(raw):
                    (frame,) = decoder.feed(raw.encode())
                    self.insert(sid, "frame", dict(**asdict(frame), source="simulated"))

                replay(": ready\n\n")
                for event in events:
                    stamp = event.get("created_at", stamp)
                    replay("data: " + encode(event) + "\n\n")
                    self.insert(sid, "event", event)
            else:
                for frame in bundle["frames"]:
                    self.insert(sid, "frame", frame)
                for event in events:
                    self.insert(sid, "event", event)
            for band in bundle.get("connection_bands", []):
                self.insert(sid, "connection", band)
            self.insert(
                sid, "snapshot_patch", {"refresh": ["events", "spans", "tools", "turns", "pending_actions"]}
            )
        return session
