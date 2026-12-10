from typing import Any

from pydantic import BaseModel, ConfigDict, Field


class SessionEvent(BaseModel):
    model_config = ConfigDict(extra="allow")
    type: str
    id: str | None = None
    processed_at: str | None = None
    created_at: str | None = None
    turn_id: str | None = None
    session_thread_id: str | None = None


class MessageEvent(SessionEvent):
    content: list[dict] = Field(default_factory=list)


class StatusEvent(SessionEvent):
    stop_reason: dict | None = None


class ToolUseEvent(SessionEvent):
    name: str
    input: Any = None
    evaluated_permission: str | None = None


class CustomToolUseEvent(ToolUseEvent):
    custom_tool_use_id: str | None = None


class ToolResultEvent(MessageEvent):
    tool_use_id: str
    is_error: bool = False


class CustomResultEvent(MessageEvent):
    custom_tool_use_id: str
    is_error: bool = False


class ConfirmationEvent(SessionEvent):
    tool_use_id: str
    result: str
    deny_message: str | None = None


class UsageEvent(SessionEvent):
    usage: dict[str, Any]


class ModelEndEvent(SessionEvent):
    model_request_start_id: str
    model_usage: dict[str, int] | None = None
    is_error: bool = False


class UnknownSessionEvent(SessionEvent):
    raw: dict


TYPES = {
    **dict.fromkeys(("agent.message", "user.message", "system.message", "agent.thinking"), MessageEvent),
    **dict.fromkeys(
        (
            "session.status_running",
            "session.status_idle",
            "session.status_terminated",
            "session.thread_status_running",
            "session.thread_status_idle",
            "session.thread_status_terminated",
        ),
        StatusEvent,
    ),
    **dict.fromkeys(("agent.tool_result", "agent.mcp_tool_result", "user.tool_result"), ToolResultEvent),
    **dict.fromkeys(("agent.tool_use", "agent.mcp_tool_use"), ToolUseEvent),
    **dict.fromkeys(
        (
            "session.error",
            "session.thread_created",
            "user.define_outcome",
            "user.interrupt",
            "agent.thread_context_compacted",
            "agent.thread_message_sent",
            "agent.thread_message_received",
            "span.model_request_start",
            "span.outcome_evaluation_start",
            "span.outcome_evaluation_ongoing",
            "span.outcome_evaluation_end",
            "event_start",
            "event_delta",
        ),
        SessionEvent,
    ),
    "session.usage": UsageEvent,
    "span.model_request_end": ModelEndEvent,
    "user.tool_confirmation": ConfirmationEvent,
    "agent.custom_tool_use": CustomToolUseEvent,
    "user.custom_tool_result": CustomResultEvent,
}


def parse_event(raw: dict) -> SessionEvent:
    if model := TYPES.get(raw["type"]):
        return model.model_validate(raw)
    return UnknownSessionEvent(type=raw["type"], raw=raw, id=raw.get("id"))


class SessionView(BaseModel):
    events: list[dict] = Field(default_factory=list)
    spans: list[dict] = Field(default_factory=list)
    tools: list[dict] = Field(default_factory=list)
    turns: list[dict] = Field(default_factory=list)
    pending_actions: list[dict] = Field(default_factory=list)
    connection_bands: list[dict] = Field(default_factory=list)
