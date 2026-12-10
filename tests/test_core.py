from collections import Counter

from ark_ma import UnknownSessionEvent, fold, parse_event
from ark_ma.sse import SSEDecoder


def test_real_ledger(sample):
    v = fold(sample["events"])
    assert len(v.events) == 96
    assert len(v.spans) == 17 and all(s["end_id"] for s in v.spans)
    assert list(Counter(s["turn_id"] for s in v.spans).values()) == [9, 8]
    failures = [s for s in v.spans if s["is_error"]]
    assert sum(s["is_error"] is False for s in v.spans) == 16
    assert len(failures) == 1
    assert 17 < failures[0]["duration_ms"] < 19
    assert all(n == 0 for n in failures[0]["model_usage"].values())
    assert len(v.tools) == 16 and all(t["result_id"] and t["duration_ms"] >= 0 for t in v.tools)
    goals = Counter((t["name"], t["visibility"]) for t in v.tools)
    assert (
        goals["create_goal", "goal"],
        goals["update_goal", "goal"],
        goals["update_goal", "synthetic"],
    ) == (2, 2, 4)
    by_id = {e["id"]: e for e in v.events}
    for tool in v.tools:
        result, use = by_id[tool["result_id"]], by_id[tool["call_id"]]
        assert result["tool_use_id"] == use["id"]
        assert result["visibility"] == use["visibility"] == tool["visibility"]
    assert len([s for s in v.spans if s["visibility"] == "internal_check"]) == 2
    for turn, (total, cached, pct, active) in zip(
        v.turns, [(65087, 57792, "88.79%", 28.233), (81566, 74176, "90.94%", 38.020)], strict=True
    ):
        assert (
            turn["input_tokens"],
            turn["cache_read_input_tokens"],
            turn["uncached_input_tokens"],
            f"{turn['cache_hit_rate']:.2%}",
            turn["active_seconds"],
        ) == (total, cached, total - cached, pct, active)
    live = fold(e for e in sample["events"] if e["type"] != "session.usage")
    assert [(t["usage_source"], t["input_tokens"]) for t in live.turns] == [
        ("spans", 65087),
        ("spans", 81566),
    ]


def test_upsert_and_future_event(sample):
    before = {"id": "call_raw", "type": "future.work", "processed_at": None, "new": [3]}
    after = {**before, "processed_at": "2026-12-10T07:00:00Z"}
    view = fold([before, sample["events"][0], after])
    assert [e["id"] for e in view.events] == ["call_raw", sample["events"][0]["id"]]
    assert view.events[0] == {**after, "visibility": "domain"}
    typed = parse_event(before)
    assert isinstance(typed, UnknownSessionEvent) and typed.raw == before
    assert all(not isinstance(parse_event(e), UnknownSessionEvent) for e in sample["events"])


def test_pending_matches_answer_kind():
    use = {"type": "agent.custom_tool_use", "id": "sevt-a", "custom_tool_use_id": "call_a"}
    ask = {"type": "agent.tool_use", "id": "call_b"}
    idle = {
        "type": "session.status_idle",
        "id": "idle",
        "stop_reason": {"type": "requires_action", "event_ids": ["sevt-a", "call_b"]},
    }
    wrong = {"type": "user.tool_confirmation", "id": "x", "tool_use_id": "call_a"}
    correct = {"type": "user.tool_confirmation", "id": "y", "tool_use_id": "call_b"}
    result = {"type": "user.custom_tool_result", "id": "z", "custom_tool_use_id": "call_a"}
    assert [a["call_id"] for a in fold([use, ask, idle, wrong, correct]).pending_actions] == ["call_a"]
    assert fold([result, use, ask, idle, correct]).pending_actions == []


def test_every_byte_split_including_crlf_and_utf8():
    wire = ": ready\r\n: ping\nevent: foo\ndata: 甲\r\ndata: 乙\r\n\r\n".encode()
    for cut in range(len(wire) + 1):
        seen = []
        reader = SSEDecoder(seen.append, clock=lambda: "now")
        frames = reader.feed(wire[:cut]) + reader.feed(wire[cut:])
        assert frames == seen and not reader.buffer
        assert [f.comments for f in frames] == [["ready"], ["ping"], []]
        assert frames[-1].data == "甲\n乙" and frames[-1].event == "foo"
        assert sum(f.byte_length for f in frames) == len(wire)
        assert all(f.timestamp == "now" for f in frames)


def test_single_newline_ready_emits_immediately_and_double_newline_stays_clean():
    reader = SSEDecoder(clock=lambda: "now")
    ready = reader.feed(b": ready\n")
    assert len(ready) == 1 and ready[0].comments == ["ready"] and ready[0].raw == ": ready\n"
    assert reader.feed(b"\n") == []
    double_wire = ": ready\r\n\r\n: ping\n\nevent: foo\ndata: bar\n\n".encode()
    for cut in range(len(double_wire) + 1):
        dec = SSEDecoder(clock=lambda: "now")
        out = dec.feed(double_wire[:cut]) + dec.feed(double_wire[cut:])
        assert [f.comments for f in out] == [["ready"], ["ping"], []]
        assert out[-1].event == "foo" and out[-1].data == "bar"


def test_pair_by_reference_across_interleaved_requests_and_offsets():
    first = {
        "id": "call_start",
        "type": "span.model_request_start",
        "processed_at": "2026-12-10T10:00:00+08:00",
    }
    second = dict(first, id="sevt-start")
    finish = {
        "id": "end",
        "type": "span.model_request_end",
        "model_request_start_id": "call_start",
        "processed_at": "2026-12-10T02:00:00.018Z",
        "is_error": True,
    }
    v = fold([first, second, finish])
    assert [(s["end_id"], s["duration_ms"]) for s in v.spans] == [("end", 18), (None, None)]
