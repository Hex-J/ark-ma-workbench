USES = {"agent.tool_use", "agent.custom_tool_use", "agent.mcp_tool_use"}
RESULTS = {"agent.tool_result", "user.custom_tool_result", "agent.mcp_tool_result", "user.tool_result"}


def visibility(event, uses):
    if event["type"] in RESULTS:
        event = uses.get(event.get("custom_tool_use_id") or event.get("tool_use_id"), {})
    if event.get("type") in USES:
        args = event.get("input")
        if isinstance(args, dict) and args.get("synthetic") is True:
            return "synthetic"
        if event.get("name") in {"create_goal", "update_goal"}:
            return "goal"
    return "domain"
