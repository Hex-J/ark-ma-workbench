# ark-ma-workbench

An enhanced Python SDK (`ark-ma`) and local Desktop Workbench with a **Live Raw SSE Stream Microscope** for Volcengine Ark **Managed Agents** (protocol-aligned with Anthropic Claude Managed Agents).

Built after auditing `arkruntime==0.28.0` and inspecting real multi-turn Managed Agent traces: while the official SDK ships CRUD resources and a basic event iterator, it drops SSE comment lines (hiding `: ready` handshake barriers and heartbeats), omits `session.usage` from its event union, and leaves gap-fill reconnection, idempotent `requires_action` tool dispatch, and per-span/per-turn cache & latency accounting to every caller.

---

## Key Capabilities

### 1. Enhanced Python SDK (`packages/ark_ma/`)
- **Raw SSE Framer (`sse.py`)**: Preserves `: ready` comments, heartbeats, multiline `data:` frames, UTF-8 wire byte counts, and local arrival timestamps alongside typed Pydantic events (`models.py`, including `session.usage` and an `UnknownSessionEvent` fallback so new server event types never crash a stream).
- **Sans-IO Pure Reducer (`reducer.py`, `classify.py`)**:
  - Upsert-by-ID semantics handling `processed_at: null -> timestamp` transitions and mixed `call_*` / `sevt-*` IDs;
  - Exact foreign-key pairing for `span.model_request_end.model_request_start_id -> start.id` and `agent.tool_result.tool_use_id -> use.id`;
  - Non-destructive classification of internal harness scaffolding (`create_goal`, `update_goal`, `input.synthetic === true`, empty confirmation spans) vs. user-facing `domain` tool calls;
  - Accurate Ark token accounting (`input_tokens` includes `cache_read_input_tokens`), computing live per-span metrics and per-turn deltas from cumulative `session.usage` snapshots.
- **Resilient Stream & Idempotent Dispatcher (`stream.py`)**:
  - `: ready`-gated `send_message()` eliminating the early-POST race window;
  - Automatic reconnect gap-fill using Ark's `page` / `next_page` + `created_at_gte` pagination merged with buffered live frames;
  - Journaled `@ma.tool(...)` & approval dispatcher guaranteeing at-most-once side-effect execution across disconnects and retries.
- **Sanitized Archive Exporter (`sanitize.py`)**: Strips API keys, `Authorization` headers, pre-signed storage URLs, and home directory paths before export; exported bundles reopen offline in the Microscope.

### 2. Local Loopback Bridge & Desktop Workbench (`apps/bridge/` + `apps/desktop/`)
- **Zero-Key Demo Out of the Box**: Preloads a sanitized 96-event, 2-turn Managed Agent trace (`17 model spans [16 ok + 1 18ms error span]`, `16 tool calls`, `88.79% -> 90.94%` KV cache hit ratio, `66.25s` active time, 2 output artifacts) so every pane is immediately inspectable without an API key.
- **Dual-Pane Linked Workspace + Microscope**:
  - **Workspace**: Agent/Environment/Session management, document-style turn view, collapsible harness disclosures, interactive `requires_action` approvals & custom-tool response composer, and artifact preview/download.
  - **Live SSE Microscope**:
    - **Waterfall & KV-Cache**: Single shared-time-axis SVG showing model spans (with bottom cache-read stripe & error hairlines), domain/goal/synthetic tool lanes (flagging cold starts `>500ms`), reconnect/backfill bands, and a KV-cache hit ratio sparkline;
    - **Raw SSE Stream**: `All | Raw Wire | Domain Only` modes, `: ready` markers, collapsed heartbeats, bottom-pinned live tail, client-side `4×` re-stream playback, and inline JSON tree inspector;
    - **Actions, Artifacts & Export**: Live redaction pre-scan table before exporting sanitized JSON bundles, plus offline bundle import.
- **Security by Default**: Loopback `127.0.0.1` only, random per-launch auth token, strict `Host` check, API keys stored in memory or optional macOS Keychain (never in SQLite, logs, or renderer), Electron `contextIsolation: true` + `sandbox: true`.

---

## Quick Start

### Prerequisites
- Python `>= 3.11` and [`uv`](https://docs.astral.sh/uv/)
- Node.js `>= 20` (for building the frontend or launching the Electron desktop app)

### 1. Build Frontend & Launch Desktop App (Electron)
```bash
# Install Python & Electron dependencies
uv sync
npm install

# Build the React/Vite renderer bundle
pnpm --dir apps/desktop/renderer install
npm run build:renderer

# Launch the native desktop window (auto-spawns local Python bridge)
npm start
```

### 2. Or Launch in Browser (Zero Electron Needed)
```bash
# Opens http://127.0.0.1:<port>/?token=<random-token> with the built-in 96-event demo
uv run ark-ma-workbench
```

To run live sessions against Volcengine Ark, either set `export ARK_API_KEY="your-key"` before launch or click **Add key** in the left rail (optionally persisted to macOS Keychain).

---

## Python SDK Usage

```python
import os
from ark_ma import ManagedArk

async def run(session_id: str) -> None:
    async with ManagedArk(os.environ["ARK_API_KEY"]) as ma:
        @ma.tool("lookup_order")
        def lookup_order(order_id: str) -> str:
            return f'{{"order_id": "{order_id}", "status": "paid"}}'

        stream = ma.stream(
            session_id,
            on_raw_frame=lambda f: print(f.source, f.byte_length, f.raw.strip()),
            on_event=lambda e: print(e.type, e.id),
        ).start()

        echo = await stream.send_message("Check order #1042 and write summary.")
        print("Echoed:", echo.id, "Turns:", stream.view.turns)
```

---

## Verification & Fault-Injection Test Suite

```bash
# 116 tests: 96-event reconciliation, all 97 frame-boundary + mid-frame disconnect
# fault-injection replays, at-most-once custom-tool execution, sanitizer roundtrip, bridge auth
uv run pytest -v

# Electron preload isolation & native save dialog checks
npm run test:desktop
```

## Architecture & Contracts
- [Local Bridge API v1 Contract](contracts/local_api.md)
- `packages/ark_ma/`: Standalone Python SDK (`sse.py`, `models.py`, `classify.py`, `reducer.py`, `stream.py`, `client.py`, `sanitize.py`)
- `apps/bridge/`: FastAPI loopback server, SQLite journal, Keychain helper
- `apps/desktop/main/`: Electron main process & sandboxed preload
- `apps/desktop/renderer/`: React + TypeScript + Vite Workbench & Live SSE Microscope UI
- `fixtures/sample_sales_reconcile_96.json`: Sanitized real 2-turn Managed Agent trace
