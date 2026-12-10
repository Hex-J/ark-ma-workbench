from datetime import datetime, timezone

from .classify import RESULTS, USES, visibility
from .models import SessionView

TOKENS = ("input_tokens", "cache_read_input_tokens", "output_tokens")


def utc(value):
    return datetime.fromisoformat(value).astimezone(timezone.utc)


def elapsed(start, end):
    if start and end:
        return round((utc(end) - utc(start)).total_seconds() * 1000, 3)
    return None


def fold(events, connection_bands=()) -> SessionView:
    """Rebuild derived state from wire events. Dict replacement preserves first position."""
    by_id = {}
    for index, event in enumerate(events):
        by_id[event.get("id") or index] = event
    uses = {k: e for k, e in by_id.items() if e["type"] in USES}
    by_reference = {e["custom_tool_use_id"]: e for e in uses.values() if e.get("custom_tool_use_id")}
    by_reference.update(uses)
    ends, results, required, answered = {}, {}, {}, set()
    starts, output, turns, current_span = [], set(), {}, {}
    last_usage, active_turn = {}, None
    view = SessionView(connection_bands=list(connection_bands))
    for e in by_id.values():
        kind, tid = e["type"], e.get("turn_id")
        view.events.append({**e, "visibility": visibility(e, by_reference)})
        if tid:
            active_turn = tid
            turn = turns.setdefault(
                tid, dict(turn_id=tid, active_seconds=None, usage_source="spans", **dict.fromkeys(TOKENS, 0))
            )
        thread = (tid, e.get("session_thread_id"))
        if kind == "span.model_request_start":
            starts.append(e)
            current_span[thread] = e["id"]
        elif kind == "span.model_request_end":
            ends[e["model_request_start_id"]] = e
            if tid and turn["usage_source"] == "spans":
                for key in TOKENS:
                    turn[key] += (e.get("model_usage") or {}).get(key, 0)
        elif kind in USES or kind == "agent.message":
            # Ark publishes tool_use immediately after its model_request_end.
            if span := current_span.get(thread):
                output.add(span)
        elif kind == "session.usage" and (tid or active_turn):
            usage = e["usage"]
            turn = turns[tid or active_turn]
            for key in (*TOKENS, "active_seconds"):
                turn[key] = round(usage.get(key, 0) - last_usage.get(key, 0), 3)
            turn["usage_source"] = "session.usage"
            last_usage = usage
        if kind in RESULTS:
            results[e.get("custom_tool_use_id") or e.get("tool_use_id")] = e
        if kind in {"user.custom_tool_result", "user.tool_confirmation"}:
            answered.add((kind, e.get("custom_tool_use_id") or e.get("tool_use_id")))
        reason = e.get("stop_reason") or {}
        if (
            kind in {"session.status_idle", "session.thread_status_idle"}
            and reason.get("type") == "requires_action"
        ):
            required.update(dict.fromkeys(reason["event_ids"]))

    for start in starts:
        end = ends.get(start["id"], {})
        internal = end and not end.get("is_error") and start["id"] not in output
        view.spans.append(
            dict(
                start_id=start["id"],
                end_id=end.get("id"),
                turn_id=start.get("turn_id"),
                is_error=end.get("is_error"),
                duration_ms=elapsed(start.get("processed_at"), end.get("processed_at")),
                model_usage=end.get("model_usage"),
                visibility="internal_check" if internal else "domain",
            )
        )
    for use in uses.values():
        call = use["id"]
        result = results.get(call, {})
        if use["type"] == "agent.custom_tool_use" and use.get("custom_tool_use_id"):
            result = results.get(use["custom_tool_use_id"], result)
        view.tools.append(
            dict(
                call_id=call,
                result_id=result.get("id"),
                name=use.get("name"),
                turn_id=use.get("turn_id"),
                visibility=visibility(use, uses),
                duration_ms=elapsed(use.get("processed_at"), result.get("processed_at")),
            )
        )
    for event_id in required:
        use = by_reference.get(event_id)
        if not use:
            continue
        custom = use["type"] == "agent.custom_tool_use"
        key = "custom_tool_use_id" if custom else "tool_use_id"
        call_id = use.get(key) or event_id
        answer_type = "user.custom_tool_result" if custom else "user.tool_confirmation"
        if (answer_type, call_id) not in answered:
            view.pending_actions.append(
                dict(
                    event_id=use["id"],
                    call_id=call_id,
                    name=use.get("name"),
                    input=use.get("input"),
                    answer_type=answer_type,
                )
            )
    for turn in turns.values():
        total, cached = turn["input_tokens"], turn["cache_read_input_tokens"]
        turn.update(
            uncached_input_tokens=max(0, total - cached), cache_hit_rate=cached / total if total else None
        )
        view.turns.append(turn)
    return view
