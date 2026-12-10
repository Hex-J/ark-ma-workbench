import type {
  ConnectionBand,
  SessionEvent,
  SessionSnapshot,
  SpanSummary,
  ToolSummary,
  TurnSummary,
  Visibility,
} from './types';

/* ---------- formatting ---------- */

export const parseTs = (s: string | null | undefined): number | null => {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
};

export const eventTs = (e: SessionEvent | undefined): number | null =>
  e ? parseTs(e.processed_at) ?? parseTs(e.created_at) : null;

export function fmtMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m${Math.round((ms % 60_000) / 1000)}s`;
}

export function fmtSec(s: number | null | undefined): string {
  return s == null ? '—' : `${s.toFixed(1)}s`;
}

export function fmtTok(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (Math.abs(n) >= 10_000) return `${(n / 1000).toFixed(1)}k`;
  return n.toLocaleString('en-US');
}

export const fmtPct = (r: number | null | undefined, digits = 1): string =>
  r == null || !Number.isFinite(r) ? '—' : `${(r * 100).toFixed(digits)}%`;

export function fmtPp(delta: number | null): string {
  if (delta == null || !Number.isFinite(delta)) return '';
  const pp = delta * 100;
  return `${pp >= 0 ? '+' : '−'}${Math.abs(pp).toFixed(1)}pp`;
}

export function fmtClock(t: number | null): string {
  if (t == null) return '—';
  const d = new Date(t);
  const p = (n: number, l = 2) => String(n).padStart(l, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

export function fmtBytes(n: number | undefined): string {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export const shortId = (id: string | null | undefined): string => (id ? (id.length > 14 ? `…${id.slice(-8)}` : id) : '—');

export function textOf(content: SessionEvent['content']): string {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  return content
    .map((b) => (typeof b.text === 'string' ? b.text : ''))
    .filter(Boolean)
    .join('\n');
}

export const VIS_GLYPH: Record<Visibility | 'error', string> = {
  domain: '●',
  goal: '◆',
  synthetic: '▨',
  error: '✕',
};

export function summarizeEvent(e: SessionEvent): string {
  const t = textOf(e.content);
  if (e.name) {
    const inp = e.input ? JSON.stringify(e.input) : '';
    return `${e.name}${inp ? ' ' + inp : ''}`.slice(0, 220);
  }
  if (t) return t.replace(/\s+/g, ' ').slice(0, 220);
  if (e.model_usage) {
    const u = e.model_usage;
    return `in ${u.input_tokens ?? 0} · cache ${u.cache_read_input_tokens ?? 0} · out ${u.output_tokens ?? 0}`;
  }
  if (e.stop_reason?.type) return `stop: ${e.stop_reason.type}`;
  if (e.tool_use_id) return `→ ${e.tool_use_id}${e.is_error ? ' (error)' : ''}`;
  return '';
}

/* ---------- derived views ---------- */

export interface ToolView {
  s: ToolSummary;
  call?: SessionEvent;
  result?: SessionEvent;
  start: number | null;
  end: number | null;
  isError: boolean;
}

export interface SpanView {
  s: SpanSummary;
  startEv?: SessionEvent;
  endEv?: SessionEvent;
  start: number | null;
  end: number | null;
  isError: boolean;
  inTok: number;
  cacheRead: number;
  outTok: number;
  /** cache_read / total prompt tokens; null for 0-token spans (gaps, never 0%). */
  cacheRatio: number | null;
  zeroTokenError: boolean;
}

export interface TurnView {
  id: string;
  index: number;
  events: SessionEvent[];
  userText: string;
  userEvent?: SessionEvent;
  assistant: SessionEvent[];
  tools: ToolView[];
  spans: SpanView[];
  summary?: TurnSummary;
  start: number | null;
  end: number | null;
}

export interface Derived {
  byId: Map<string, SessionEvent>;
  turns: TurnView[];
  turnById: Map<string, TurnView>;
  spans: SpanView[];
  tools: ToolView[];
  t0: number | null;
  t1: number | null;
}

export function derive(snap: SessionSnapshot): Derived {
  const byId = new Map<string, SessionEvent>();
  for (const e of snap.events) byId.set(e.id, e);

  const spans: SpanView[] = snap.spans.map((s) => {
    const startEv = byId.get(s.start_id);
    const endEv = s.end_id ? byId.get(s.end_id) : undefined;
    const start = eventTs(startEv);
    let end = eventTs(endEv);
    if (end == null && start != null && s.duration_ms != null) end = start + s.duration_ms;
    const u = s.model_usage ?? endEv?.model_usage ?? {};
    const input = u.input_tokens ?? 0;
    const cacheRead = u.cache_read_input_tokens ?? 0;
    const outTok = u.output_tokens ?? 0;
    // Ark model_usage.input_tokens already includes cache_read_input_tokens.
    const inTok = Math.max(input, cacheRead);
    const isError = !!s.is_error;
    return {
      s,
      startEv,
      endEv,
      start,
      end,
      isError,
      inTok,
      cacheRead,
      outTok,
      cacheRatio: inTok > 0 ? Math.min(1, cacheRead / inTok) : null,
      zeroTokenError: isError && inTok === 0 && outTok === 0,
    };
  });

  const tools: ToolView[] = snap.tools.map((s) => {
    const call = byId.get(s.call_id);
    const result = s.result_id ? byId.get(s.result_id) : undefined;
    const start = eventTs(call);
    let end = eventTs(result);
    if (end == null && start != null && s.duration_ms != null) end = start + s.duration_ms;
    return { s, call, result, start, end, isError: !!result?.is_error };
  });

  const order: string[] = [];
  const seen = new Set<string>();
  const push = (id: string | null | undefined) => {
    if (id && !seen.has(id)) {
      seen.add(id);
      order.push(id);
    }
  };
  snap.turns.forEach((t) => push(t.turn_id));
  snap.events.forEach((e) => push(e.turn_id));

  const turnById = new Map<string, TurnView>();
  const turns: TurnView[] = order.map((id, index) => {
    const tv: TurnView = {
      id,
      index,
      events: [],
      userText: '',
      assistant: [],
      tools: [],
      spans: [],
      summary: snap.turns.find((t) => t.turn_id === id),
      start: null,
      end: null,
    };
    turnById.set(id, tv);
    return tv;
  });

  for (const e of snap.events) {
    const tv = e.turn_id ? turnById.get(e.turn_id) : undefined;
    if (!tv) continue;
    tv.events.push(e);
    const t = eventTs(e);
    if (t != null) {
      tv.start = tv.start == null ? t : Math.min(tv.start, t);
      tv.end = tv.end == null ? t : Math.max(tv.end, t);
    }
    if (e.type === 'user.message' && !tv.userEvent) {
      tv.userEvent = e;
      tv.userText = textOf(e.content);
    } else if (e.type === 'agent.message' && e.visibility !== 'synthetic') {
      tv.assistant.push(e);
    }
  }
  for (const sp of spans) if (sp.s.turn_id) turnById.get(sp.s.turn_id)?.spans.push(sp);
  for (const tl of tools) if (tl.s.turn_id) turnById.get(tl.s.turn_id)?.tools.push(tl);

  let t0: number | null = null;
  let t1: number | null = null;
  const grow = (t: number | null) => {
    if (t == null) return;
    t0 = t0 == null ? t : Math.min(t0, t);
    t1 = t1 == null ? t : Math.max(t1, t);
  };
  snap.events.forEach((e) => grow(eventTs(e)));
  spans.forEach((s) => (grow(s.start), grow(s.end)));
  tools.forEach((s) => (grow(s.start), grow(s.end)));

  return { byId, turns, turnById, spans, tools, t0, t1 };
}

/** Classify an instant as Live / Backfill (during catching_up) / Simulated. */
export function srcOf(t: number | null, bands: ConnectionBand[], simulated = false): 'L' | 'B' | 'S' {
  if (simulated) return 'S';
  if (t == null) return 'L';
  let state: ConnectionBand['state'] | null = null;
  for (const b of bands) {
    const bt = parseTs(b.timestamp);
    if (bt == null || bt > t) break;
    state = b.state;
  }
  return state === 'catching_up' ? 'B' : 'L';
}

export function isErrorEvent(e: SessionEvent): boolean {
  return !!e.is_error || e.type.endsWith('.error') || e.type === 'session.error';
}

export function phaseOf(snap: SessionSnapshot): string {
  for (let i = snap.events.length - 1; i >= 0; i--) {
    const t = snap.events[i].type;
    if (t.startsWith('session.status_')) return t.slice('session.status_'.length);
  }
  return snap.session.status ?? '—';
}

export function readyLatency(bands: ConnectionBand[]): number | null {
  const c = bands.find((b) => b.state === 'connecting');
  const l = bands.find((b) => b.state === 'live');
  const ct = parseTs(c?.timestamp);
  const lt = parseTs(l?.timestamp);
  return ct != null && lt != null ? lt - ct : null;
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}
