# Workbench 本地接口 v1

## 启动和连接

在仓库根目录运行 `uv run ark-ma-workbench`，CLI 会打开 `http://127.0.0.1:<port>/?token=<token>`。只启动服务用 `uv run python -m bridge.server`，指定端口可追加 `--port 8765`。默认由系统选端口。stdout 第一行是就绪握手。

```json
{"ready":true,"host":"127.0.0.1","port":54321,"token":"<随机令牌>"}
```

桌面端运行 `npm ci` 后执行 `npm start`。Electron 默认加载 Bridge 的根路径。设置 `VITE_DEV_SERVER_URL=http://127.0.0.1:5173` 可加载本机 Vite，Bridge 允许这个 origin 的跨域请求。生产静态文件来自 `apps/desktop/renderer/dist`。未构建时根路径返回 404，API 和 Demo 已可访问。

| 入口 | 返回值或用途 |
| --- | --- |
| `await window.arkBridge.getBootstrap()` | `{apiBase:string,token:string}`，apiBase 是不带尾斜杠的 HTTP origin |
| `await window.arkBridge.saveExportFile(filename, content)` | 两个参数均为字符串。选择路径后写入 UTF-8，返回 `{saved:true}`，取消返回 `{saved:false}` |
| 浏览器直开 | 从当前 origin 和查询参数 token 取得连接信息。可以在内存保存 token 后用 history.replaceState 清理地址栏 |

`GET /health` 公开返回 `{"ready":true}`。所有 `/v1/*` 接受 `Authorization: Bearer <token>`、`X-Workbench-Token: <token>` 或查询参数 `token`。Host 只接受 127.0.0.1 或 localhost，可带端口。HTTP 401 表示缺少有效令牌，403 表示 Host 无效。Bridge 启动令牌与方舟 API Key 分开使用。

## 资源与凭证

成功的 JSON 接口均返回 HTTP 200。以下 `object` 表示保留上游 JSON 对象及其扩展字段。

| 方法和路径 | 请求体 | 响应 |
| --- | --- | --- |
| GET /v1/status | — | `{has_key:boolean,masked_key:string\|null,demo_session_id:string}` |
| POST /v1/auth/key | `{key:string,remember?:boolean}`，remember 默认 false | 同 status。true 使用 macOS 钥匙串 |
| DELETE /v1/auth/key | — | 同 status，清除进程凭证及本应用的钥匙串项 |
| GET /v1/agents | — | `{items:object[]}` |
| POST /v1/agents | `{name:string,model:{id:string,…},system?:string,tools?:object[]}` | 创建的 agent 对象，含 id |
| GET /v1/environments | — | `{items:object[]}` |
| POST /v1/environments | `{name:string,config:object}` | 创建的 environment 对象，含 id |
| GET /v1/sessions | — | `{items:Session[]}` |
| POST /v1/sessions | `{agent:string\|object,environment_id:string,title?:string}` | 新建的 Session，开始订阅方舟事件 |
| POST /v1/sessions/import | 下文的 v1 归档对象本身 | 新的只读 Session，id 为 `import-<uuid>` |

`Session` 保留方舟元数据（含 id、可选 title、status、agent、environment_id、usage 等），并带 `mode:"demo"|"import"|"live"`、`read_only:boolean`。无 Key 时 agents 和 environments 各返回 Demo 的资源，sessions 返回本地目录。有 Key 时会翻页读取远端资源，sessions 合并本地记录。Key 初始化顺序为环境变量 `ARK_API_KEY`、本应用钥匙串项。未选择记住的新 Key 仅在当前进程有效。脱敏结果示例为 `ark-…026d`。

## 快照

`GET /v1/sessions/{id}/snapshot` 返回以下顶层字段。初次进入页面可先取快照，再用其 last_seq 订阅。Demo 的固定 id 为 `demo-sales-reconcile-96`。

| 字段 | 值 |
| --- | --- |
| session | Session |
| last_seq | 当前快照涵盖的最后一个本地记录序号，空日志为 0 |
| events | 方舟事件数组，保留原始 id、type、可选 turn_id、原始时间和类型专有字段，附加 visibility。按首次出现顺序排列，同 id 后到版本覆盖 |
| frames | RawFrame 数组，含注释帧和心跳 |
| spans | 模型请求数组，每项为 `{start_id,end_id,turn_id,is_error,duration_ms,model_usage,visibility}` |
| tools | 每项为 `{call_id,result_id,name,turn_id,visibility,duration_ms}`，call_id 是工具调用事件 id |
| turns | 每项为 `{turn_id,usage_source,input_tokens,cache_read_input_tokens,output_tokens,uncached_input_tokens,cache_hit_rate,active_seconds}` |
| pending_actions | 每项为 `{event_id,call_id,name,input,answer_type}`。event_id 为触发事件，call_id 用于 resolve 路径。answer_type 为 `user.custom_tool_result` 或 `user.tool_confirmation` |
| connection_bands | 每项为 `{state,timestamp,backfill,reason}`。状态依次为 connecting、awaiting_ready、catching_up、live，断线为 disconnected。backfill 是本次历史中新发现或已更新的事件数，记在 live 记录上。reason 在断线时为错误类型，其余为 null |

**RawFrame** 包含 `timestamp:string`（带时区）、`byte_length:integer`（脱敏前 UTF-8 字节数，含帧分隔符）、`raw:string`、`comments:string[]`、`event:string`（无 event 行为空串）、`data:string|null`（多行以换行连接）、`source:"wire"|"simulated"`。实时帧使用本地接收时刻。Demo 从事件重建 1 条 ready 和 96 条数据帧，使用归档时间，不含真实网络耗时。

**配对与用量。** spans 的 start_id 与 end 事件的 model_request_start_id 对应，tools 的结果通过调用引用关联。未到达的 end_id、result_id、duration_ms、model_usage、is_error 可为 null。turn_id 缺失时也为 null。duration_ms 统一换算 UTC 后计算。事件和工具的 visibility 取 domain、goal、synthetic，span 取 domain 或 internal_check。model_usage 保留上游 token 字段。

turns 的 usage_source 在运行中是 spans，使用本轮所有结束 span 的 model_usage。收到累计总账后变为 session.usage，取相邻总账差值。active_seconds 在总账前为 null。cache_hit_rate 是 0 到 1 的比例，输入为 0 时为 null。input_tokens 包含 cache_read_input_tokens。Demo 两轮的输入、缓存读取、活跃秒分别为 `65087 / 57792 / 28.233` 和 `81566 / 74176 / 38.020`。

## 本地 SSE

`GET /v1/sessions/{id}/stream?after_seq=N&token=<token>` 使用 text/event-stream。after_seq 默认为 0。按升序补送所有大于游标的记录，再推送新记录。浏览器自动重连时取 after_seq 和 Last-Event-ID 的较大值。同一会话的序号严格递增，可以不连续，与方舟 id、时间戳无关。

```text
id: 194
event: snapshot_patch
data: {"seq":194,"kind":"snapshot_patch","payload":{"refresh":["events","spans","tools","turns","pending_actions"]}}

```

| EventSource 事件名 | JSON payload |
| --- | --- |
| frame | 一个 RawFrame |
| event | 一个方舟 wire 事件，按 id upsert。最终 visibility 见快照 |
| connection | 一条 connection_bands 记录 |
| snapshot_patch | `{refresh:string[]}`，列出需要从 snapshot 刷新的派生字段，可合并连续刷新 |

使用 `addEventListener(kind, …)` 读取命名事件，解析 `JSON.parse(message.data)` 得到 `{seq,kind,payload}`。本地心跳为 SSE 注释，不占 seq。只读会话补发完毕即结束。浏览器携带末尾 Last-Event-ID 再连接会收到 204。实时会话持续订阅。SDK 的远端恢复独立于此游标，按当前轮的起始时间（兼顾未处理事件）加上 `page/next_page` 补历史，然后应用已缓冲的实时帧。

## 消息、人工动作与文件

下表路径以 `/v1/sessions/{id}` 为前缀。

| 方法与后缀 | 请求体 | 响应 |
| --- | --- | --- |
| POST /messages | `{text:string}`，不能为空 | `{event:object}`，该 user.message 已在远端流或历史出现 |
| POST /actions/{call_id}/resolve | 授权用 `{"result":"allow"}` 或 `{"result":"deny","deny_message":"原因"}` | `{data:object[]}`，方舟写入回执 |
| POST /actions/{call_id}/resolve | 自定义工具用 `{content:string,is_error?:boolean}`。已注册本地 handler 时可传 `{}` 使用其执行结果 | 同上 |
| GET /files | — | `{items:object[]}`，方舟文件元数据含 id、filename、bytes、mime_type 等，可用的预签名 URL 在响应中已脱敏 |
| GET /files/{file_id}/content | — | 二进制附件，content-type 为 application/octet-stream |
| GET /export | — | 下文的脱敏 JSON 归档，传给原生保存接口前用 JSON.stringify 序列化 |

消息等待当前连接完成 ready 与补读，每次用户提交只 POST 一次。504 表示尚未观察到消息回显或会话尚未就绪。先检查快照，避免自动重发用户消息。人工动作发送后以 pending_actions 的变化更新界面。只读会话的写入、已回答的动作或缺少远端凭证返回 409。不存在的会话、文件及离线包缺少的文件正文返回 404。无效请求字段返回 422，上游请求错误返回 502，钥匙串不可用返回 503。错误响应为 `{detail:string}`。

## 离线归档

`version:1` 的归档包含 `session`、`resources`、`events`、`frames`、`connection_bands`、`records`、`redaction_summary`。resources 可含 agent、environment、files（文件项在 data 数组）及 file_text（以文件 id 为键的文本映射）。Demo 的 final.txt 和 subtotal.txt 正文取自样本中的 write 输入。实时归档包含本地记录过的文件元数据。

events 是最终事件视图。records 保存每次原始事件更新、帧和连接通知的相对顺序。导入时重新分配本地 seq 和会话 id，保留事件 id、帧时间和各项派生指标。源 fixture 只需 version、session、resources 和 events，缺少 frames 时才模拟帧。redaction_summary 按实际替换项计数，可能含 secret、authorization、signed_url、home。重复出现于不同记录的敏感内容分别计数。

## Python SDK

```python
import os
from ark_ma import ManagedArk

async def send(session_id, on_frame, on_event):
    async with ManagedArk(os.environ["ARK_API_KEY"]) as ma:
        @ma.tool("subtotal")
        def subtotal(values):
            return sum(values)

        stream = ma.stream(session_id, on_raw_frame=on_frame, on_event=on_event).start()
        echo = await stream.send_message("请核对本轮销售小计")
        return echo, stream.view
```

stream.view 可在订阅期间随时读取。on_frame 接收 RawFrame，on_event 接收 Pydantic 事件。未知类型保留在 UnknownSessionEvent.raw。SDK 默认使用内存结果日志，Bridge 使用 SQLite。工具执行结果先记入日志再发送，重连时历史仍缺结果才重发缓存值。Python 调用方也可传实现 `get(call_id)` 和 `save(call_id,result)` 的 journal。原生 CRUD 从 ma.agents、ma.environments、ma.sessions、ma.files 调用。
