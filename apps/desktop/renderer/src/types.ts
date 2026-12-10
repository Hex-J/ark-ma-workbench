/* Backend Local API v1 contract — field-for-field. */

export interface ArkBridge {
  getBootstrap(): Promise<{ apiBase: string; token: string }>;
  saveExportFile(filename: string, content: string): Promise<{ saved: boolean }>;
}

declare global {
  interface Window {
    arkBridge?: ArkBridge;
  }
}

export interface StatusResponse {
  has_key: boolean;
  masked_key: string | null;
  demo_session_id: string;
}

export interface AgentRecord {
  id: string;
  name: string;
  model?: { id?: string } | string;
  system?: string;
  tools?: unknown[];
  [k: string]: unknown;
}

export interface EnvironmentRecord {
  id: string;
  name: string;
  config?: { type?: string; networking?: { type?: string } };
  [k: string]: unknown;
}

export interface SessionRecord {
  id: string;
  title?: string;
  status?: string;
  agent?: string | { id?: string };
  environment_id?: string;
  mode: 'demo' | 'import' | 'live';
  read_only: boolean;
  usage?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface RawFrame {
  timestamp: string;
  byte_length: number;
  raw: string;
  comments: string[];
  event: string;
  data: string | null;
  source: 'wire' | 'simulated';
}

export interface ModelUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export type Visibility = 'domain' | 'goal' | 'synthetic';

export interface SessionEvent {
  id: string;
  type: string;
  turn_id?: string | null;
  session_thread_id?: string | null;
  created_at?: string | null;
  processed_at?: string | null;
  visibility?: Visibility;
  name?: string;
  input?: Record<string, unknown>;
  content?: Array<{ type?: string; text?: string; [k: string]: unknown }> | string;
  tool_use_id?: string;
  is_error?: boolean;
  stop_reason?: { type?: string; event_ids?: string[]; [k: string]: unknown };
  model_request_start_id?: string;
  model_id?: string;
  model_usage?: ModelUsage;
  usage?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface SpanSummary {
  start_id: string;
  end_id: string | null;
  turn_id: string | null;
  is_error: boolean | null;
  duration_ms: number | null;
  model_usage: ModelUsage | null;
  visibility: 'domain' | 'internal_check';
}

export interface ToolSummary {
  call_id: string;
  result_id: string | null;
  name: string;
  turn_id: string | null;
  visibility: Visibility;
  duration_ms: number | null;
}

export interface TurnSummary {
  turn_id: string;
  usage_source: 'spans' | 'session.usage' | string;
  input_tokens: number;
  cache_read_input_tokens: number;
  output_tokens: number;
  uncached_input_tokens: number;
  cache_hit_rate: number | null;
  active_seconds: number | null;
}

export interface PendingAction {
  event_id: string;
  call_id: string;
  name: string;
  input: unknown;
  answer_type: 'user.custom_tool_result' | 'user.tool_confirmation';
}

export type ConnState = 'connecting' | 'awaiting_ready' | 'catching_up' | 'live' | 'disconnected';

export interface ConnectionBand {
  state: ConnState;
  timestamp: string;
  backfill: number;
  reason: string | null;
}

export interface SessionSnapshot {
  session: SessionRecord;
  last_seq: number;
  events: SessionEvent[];
  frames: RawFrame[];
  spans: SpanSummary[];
  tools: ToolSummary[];
  turns: TurnSummary[];
  pending_actions: PendingAction[];
  connection_bands: ConnectionBand[];
}

export interface StreamEnvelope {
  seq: number;
  kind: 'frame' | 'event' | 'connection' | 'snapshot_patch' | string;
  payload: unknown;
}

export interface FileRecord {
  id: string;
  filename?: string;
  bytes?: number;
  mime_type?: string;
  description?: string;
  [k: string]: unknown;
}

export interface ExportArchive {
  version: 1;
  redaction_summary: Record<string, number>;
  events?: unknown[];
  frames?: unknown[];
  [k: string]: unknown;
}

export interface Boot {
  apiBase: string;
  token: string;
  shell: 'electron' | 'browser';
}
