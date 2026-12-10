import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api, errMsg } from './api';
import { derive, type Derived } from './model';
import type { ConnectionBand, RawFrame, SessionEvent, SessionSnapshot, StreamEnvelope } from './types';

/* ---------- session snapshot + SSE stream ---------- */

export type StreamState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

const KINDS = ['frame', 'event', 'connection', 'snapshot_patch'] as const;

function applyEnvelopes(snap: SessionSnapshot, envs: StreamEnvelope[]): SessionSnapshot {
  let events = snap.events;
  let frames = snap.frames;
  let bands = snap.connection_bands;
  let lastSeq = snap.last_seq;
  let index: Map<string, number> | null = null;
  for (const env of envs) {
    if (env.seq <= lastSeq) continue;
    lastSeq = env.seq;
    if (env.kind === 'frame') {
      if (frames === snap.frames) frames = frames.slice();
      frames.push(env.payload as RawFrame);
    } else if (env.kind === 'event') {
      const ev = env.payload as SessionEvent;
      if (events === snap.events) events = events.slice();
      if (!index) index = new Map(events.map((e, i) => [e.id, i]));
      const at = index.get(ev.id);
      if (at != null) events[at] = { ...events[at], ...ev };
      else {
        index.set(ev.id, events.length);
        events.push(ev);
      }
    } else if (env.kind === 'connection') {
      if (bands === snap.connection_bands) bands = bands.slice();
      bands.push(env.payload as ConnectionBand);
    }
  }
  return { ...snap, events, frames, connection_bands: bands, last_seq: lastSeq };
}

export interface SessionData {
  snap: SessionSnapshot | null;
  derived: Derived | null;
  error: string | null;
  loading: boolean;
  streamState: StreamState;
  refresh: () => void;
  upsertLocal: (e: SessionEvent) => void;
}

export function useSessionData(sessionId: string | null): SessionData {
  const [snap, setSnap] = useState<SessionSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [streamState, setStreamState] = useState<StreamState>('idle');
  const refreshRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    setSnap(null);
    setError(null);
    setStreamState('idle');
    if (!sessionId) return;
    const id = sessionId;
    let cancelled = false;
    let es: EventSource | null = null;
    let retryTimer: number | undefined;
    let refreshTimer: number | undefined;
    let raf = 0;
    let attempts = 0;
    let readOnly = false;
    let lastSeq = 0;
    const queue: StreamEnvelope[] = [];
    /** envelopes newer than the last fetched snapshot — re-applied on refresh so nothing is lost */
    let recent: StreamEnvelope[] = [];

    const flush = () => {
      raf = 0;
      if (cancelled || !queue.length) return;
      const batch = queue.splice(0, queue.length);
      setSnap((prev) => (prev ? applyEnvelopes(prev, batch) : prev));
    };

    const fetchSnapshot = async () => {
      try {
        const s = await api.snapshot(id);
        if (cancelled) return;
        recent = recent.filter((e) => e.seq > s.last_seq);
        lastSeq = Math.max(lastSeq, s.last_seq);
        setSnap(applyEnvelopes(s, recent));
        setError(null);
      } catch (e) {
        if (!cancelled) setError(errMsg(e));
      }
    };
    const scheduleRefresh = () => {
      window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(fetchSnapshot, 250);
    };
    refreshRef.current = () => void fetchSnapshot();

    const onEnvelope = (env: StreamEnvelope) => {
      if (env.seq <= lastSeq) return;
      lastSeq = env.seq;
      if (env.kind === 'snapshot_patch') {
        scheduleRefresh();
        return;
      }
      recent.push(env);
      if (recent.length > 5000) recent = recent.slice(-5000);
      queue.push(env);
      if (!raf) raf = requestAnimationFrame(flush);
    };

    const connect = () => {
      if (cancelled) return;
      setStreamState(attempts ? 'reconnecting' : 'connecting');
      const src = new EventSource(api.streamUrl(id, lastSeq));
      es = src;
      for (const kind of KINDS) {
        src.addEventListener(kind, (m: MessageEvent<string>) => {
          try {
            onEnvelope(JSON.parse(m.data) as StreamEnvelope);
          } catch {
            /* malformed envelope — ignore */
          }
        });
      }
      src.onopen = () => {
        attempts = 0;
        setStreamState('open');
      };
      src.onerror = () => {
        src.close();
        if (cancelled) return;
        if (readOnly) {
          // Read-only demo/import sessions close cleanly once replayed: never loop reconnects.
          setStreamState('closed');
          scheduleRefresh();
          return;
        }
        attempts += 1;
        setStreamState('reconnecting');
        retryTimer = window.setTimeout(connect, Math.min(10_000, 400 * 2 ** attempts));
      };
    };

    setLoading(true);
    api
      .snapshot(id)
      .then((s) => {
        if (cancelled) return;
        readOnly = s.session.read_only;
        lastSeq = s.last_seq;
        setSnap(s);
        connect();
      })
      .catch((e) => !cancelled && setError(errMsg(e)))
      .finally(() => !cancelled && setLoading(false));

    return () => {
      cancelled = true;
      es?.close();
      window.clearTimeout(retryTimer);
      window.clearTimeout(refreshTimer);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [sessionId]);

  const upsertLocal = useCallback((ev: SessionEvent) => {
    setSnap((prev) => {
      if (!prev || prev.events.some((e) => e.id === ev.id)) return prev;
      return { ...prev, events: [...prev.events, ev] };
    });
  }, []);

  const refresh = useCallback(() => refreshRef.current(), []);
  const derived = useMemo(() => (snap ? derive(snap) : null), [snap]);
  return { snap, derived, error, loading, streamState, refresh, upsertLocal };
}

/* ---------- linked cross-highlighting ---------- */

export interface FocusState {
  turnId: string | null;
  selId: string | null;
  flash: { id: string; n: number } | null;
  setTurn: (id: string | null) => void;
  select: (id: string | null, opts?: { flash?: boolean }) => void;
  clear: () => void;
}

export const FocusContext = createContext<FocusState>({
  turnId: null,
  selId: null,
  flash: null,
  setTurn: () => undefined,
  select: () => undefined,
  clear: () => undefined,
});

export const useFocus = () => useContext(FocusContext);

export function useFocusState(): FocusState {
  const [turnId, setTurnId] = useState<string | null>(null);
  const [selId, setSelId] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ id: string; n: number } | null>(null);
  const setTurn = useCallback((id: string | null) => setTurnId((cur) => (cur === id ? null : id)), []);
  const select = useCallback((id: string | null, opts?: { flash?: boolean }) => {
    setSelId(id);
    if (id && opts?.flash) setFlash((f) => ({ id, n: (f?.n ?? 0) + 1 }));
  }, []);
  const clear = useCallback(() => {
    setTurnId(null);
    setSelId(null);
  }, []);
  return useMemo(() => ({ turnId, selId, flash, setTurn, select, clear }), [turnId, selId, flash, setTurn, select, clear]);
}

/** Ids linked to a selection: tool call/result + the span that emitted it + the span that consumed it. */
export function relatedIds(selId: string | null, d: Derived | null): Set<string> {
  const out = new Set<string>();
  if (!selId || !d) return out;
  out.add(selId);
  const tool = d.tools.find((t) => t.s.call_id === selId || t.s.result_id === selId);
  if (tool) {
    out.add(tool.s.call_id);
    if (tool.s.result_id) out.add(tool.s.result_id);
    for (const sp of d.spans) {
      const ids = sp.endEv?.stop_reason?.event_ids ?? [];
      const emits = ids.includes(tool.s.call_id) || (sp.end != null && tool.start != null && sp.s.turn_id === tool.s.turn_id && Math.abs(sp.end - tool.start) < 50);
      if (emits) out.add(sp.s.start_id);
    }
    if (tool.end != null) {
      const consumer = d.spans
        .filter((sp) => sp.s.turn_id === tool.s.turn_id && sp.start != null && sp.start >= tool.end!)
        .sort((a, b) => a.start! - b.start!)[0];
      if (consumer) out.add(consumer.s.start_id);
    }
    return out;
  }
  const span = d.spans.find((s) => s.s.start_id === selId || s.s.end_id === selId);
  if (span) {
    out.add(span.s.start_id);
    if (span.s.end_id) out.add(span.s.end_id);
    for (const id of span.endEv?.stop_reason?.event_ids ?? []) out.add(id);
  }
  return out;
}
