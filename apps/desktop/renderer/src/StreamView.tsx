import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { JsonInspector } from './Inspector';
import { VIS_GLYPH, copyText, eventTs, fmtClock, fmtMs, isErrorEvent, parseTs, srcOf, summarizeEvent, type Derived } from './model';
import { relatedIds, useFocus } from './store';
import type { SessionEvent, SessionSnapshot } from './types';

type Mode = 'all' | 'wire' | 'domain';
type Chip = 'harness' | 'backfill' | 'errors';

interface Row {
  key: string;
  t: number | null;
  src: 'L' | 'B' | 'S';
  vis: 'domain' | 'goal' | 'synthetic' | 'error' | 'conn' | null;
  type: string;
  summary: string;
  turnId: string | null;
  eventId: string | null;
  err: boolean;
  harness: boolean;
  backfill: boolean;
  ready?: boolean;
  heartbeats?: number;
  payload: unknown;
  raw?: string;
}

const MAX_ROWS = 3000;

function eventRow(e: SessionEvent, snap: SessionSnapshot): Row {
  const t = eventTs(e);
  const err = isErrorEvent(e);
  const src = srcOf(t, snap.connection_bands);
  const vis = e.visibility ?? 'domain';
  return {
    key: `e:${e.id}`,
    t,
    src,
    vis: err ? 'error' : vis,
    type: e.type,
    summary: summarizeEvent(e),
    turnId: e.turn_id ?? null,
    eventId: e.id,
    err,
    harness: vis === 'goal' || vis === 'synthetic',
    backfill: src === 'B',
    payload: e,
  };
}

function buildRows(snap: SessionSnapshot, mode: Mode): Row[] {
  if (mode === 'wire') {
    const rows: Row[] = [];
    snap.frames.forEach((f, i) => {
      const t = parseTs(f.timestamp);
      const isReady = f.comments.some((c) => c.trim() === 'ready') || /^:\s*ready/m.test(f.raw);
      const isHeartbeat = !isReady && !f.data && (f.comments.length > 0 || f.event === 'ping' || f.event === 'heartbeat');
      const prev = rows[rows.length - 1];
      if (isHeartbeat && prev?.heartbeats) {
        prev.heartbeats += 1;
        prev.summary = `heartbeat ×${prev.heartbeats}`;
        return;
      }
      let ev: Partial<SessionEvent> | null = null;
      if (f.data) {
        try {
          ev = JSON.parse(f.data) as Partial<SessionEvent>;
        } catch {
          ev = null;
        }
      }
      const src = srcOf(t, snap.connection_bands, f.source === 'simulated');
      const vis = ev?.visibility ?? (ev ? 'domain' : null);
      const err = !!ev?.is_error || (ev?.type ?? '').endsWith('.error');
      rows.push({
        key: `f:${i}`,
        t,
        src,
        vis: err ? 'error' : isReady ? 'conn' : vis,
        type: isReady ? ': ready' : isHeartbeat ? ': heartbeat' : f.event || (f.comments[0] ? `: ${f.comments[0]}` : 'message'),
        summary: isHeartbeat ? 'heartbeat ×1' : f.raw.replace(/\n/g, ' ⏎ ').slice(0, 260),
        turnId: (ev?.turn_id as string | undefined) ?? null,
        eventId: typeof ev?.id === 'string' ? ev.id : null,
        err,
        harness: vis === 'goal' || vis === 'synthetic',
        backfill: src === 'B',
        ready: isReady,
        heartbeats: isHeartbeat ? 1 : undefined,
        payload: f,
        raw: f.raw,
      });
    });
    return rows;
  }
  const evRows = snap.events.filter((e) => mode === 'all' || (e.visibility ?? 'domain') === 'domain').map((e) => eventRow(e, snap));
  if (mode === 'domain') return evRows;
  const connRows: Row[] = snap.connection_bands.map((b, i) => ({
    key: `c:${i}`,
    t: parseTs(b.timestamp),
    src: 'L',
    vis: 'conn',
    type: `connection.${b.state}`,
    summary: `${b.state}${b.backfill ? ` · backfill ${b.backfill}` : ''}${b.reason ? ` · ${b.reason}` : ''}`,
    turnId: null,
    eventId: null,
    err: b.state === 'disconnected',
    harness: false,
    backfill: b.state === 'catching_up' || b.state === 'disconnected' || b.backfill > 0,
    payload: b,
  }));
  // stable merge by time
  const out: Row[] = [];
  let ci = 0;
  for (const r of evRows) {
    while (ci < connRows.length && r.t != null && connRows[ci].t != null && connRows[ci].t! <= r.t) out.push(connRows[ci++]);
    out.push(r);
  }
  while (ci < connRows.length) out.push(connRows[ci++]);
  return out;
}

export function StreamTab({ snap, derived }: { snap: SessionSnapshot; derived: Derived }) {
  const { turnId, setTurn, selId, select } = useFocus();
  const [mode, setMode] = useState<Mode>('all');
  const [chips, setChips] = useState<Set<Chip>>(new Set());
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [playN, setPlayN] = useState<number | null>(null);
  const [newCount, setNewCount] = useState(0);
  const [copied, setCopied] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const atBottom = useRef(true);
  const prevLen = useRef(0);

  const base = useMemo(() => buildRows(snap, mode), [snap, mode]);
  const counts = useMemo(
    () => ({
      harness: base.filter((r) => r.harness).length,
      backfill: base.filter((r) => r.backfill).length,
      errors: base.filter((r) => r.err).length,
    }),
    [base],
  );
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return base.filter(
      (r) =>
        (!chips.has('harness') || r.harness) &&
        (!chips.has('backfill') || r.backfill) &&
        (!chips.has('errors') || r.err) &&
        (!turnId || r.turnId === turnId) &&
        (!q || r.type.toLowerCase().includes(q) || r.summary.toLowerCase().includes(q) || (r.raw ?? '').toLowerCase().includes(q)),
    );
  }, [base, chips, query, turnId]);
  const shown = playN != null ? filtered.slice(0, playN) : filtered;
  const rows = shown.length > MAX_ROWS ? shown.slice(-MAX_ROWS) : shown;
  const related = relatedIds(selId, derived);
  const turnLabel = (id: string | null) => (id ? `T${(derived.turnById.get(id)?.index ?? -1) + 1}` : '');

  // client-side re-stream animation at 4×
  useEffect(() => {
    if (playN == null) return;
    if (playN >= filtered.length) {
      setPlayN(null);
      return;
    }
    const a = filtered[playN - 1]?.t;
    const b = filtered[playN]?.t;
    const delay = a != null && b != null ? Math.min(700, Math.max(16, (b - a) / 4)) : 40;
    const h = window.setTimeout(() => setPlayN((n) => (n == null ? n : n + 1)), delay);
    return () => window.clearTimeout(h);
  }, [playN, filtered]);

  // bottom-pinned auto-scroll
  useLayoutEffect(() => {
    const el = listRef.current;
    const grew = rows.length - prevLen.current;
    prevLen.current = rows.length;
    if (!el) return;
    if (atBottom.current) {
      el.scrollTop = el.scrollHeight;
      setNewCount(0);
    } else if (grew > 0) setNewCount((n) => n + grew);
  }, [rows.length]);

  // "/" focuses search
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA') {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const jump = () => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    atBottom.current = true;
    setNewCount(0);
  };
  const toggleChip = (c: Chip) =>
    setChips((s) => {
      const n = new Set(s);
      if (n.has(c)) n.delete(c);
      else n.add(c);
      return n;
    });
  const copyNdjson = async () => {
    await copyText(filtered.map((r) => JSON.stringify(r.payload)).join('\n') + '\n');
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };
  const turn = turnId ? derived.turnById.get(turnId) : undefined;

  return (
    <div className="stream">
      <div className="pane-bar wrap">
        <div className="seg">
          {(['all', 'wire', 'domain'] as const).map((m) => (
            <button key={m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>
              {m === 'all' ? 'All' : m === 'wire' ? 'Raw Wire' : 'Domain Only'}
            </button>
          ))}
        </div>
        <button className={`chip xs${chips.has('harness') ? ' on' : ''}`} onClick={() => toggleChip('harness')}>
          <span className="glyph g-goal">◆</span>Goal/Synthetic <span className="num">{counts.harness}</span>
        </button>
        <button className={`chip xs${chips.has('backfill') ? ' on' : ''}`} onClick={() => toggleChip('backfill')}>
          Backfill/Reconnect <span className="num">{counts.backfill}</span>
        </button>
        <button className={`chip xs${chips.has('errors') ? ' on' : ''}`} onClick={() => toggleChip('errors')}>
          <span className="glyph g-error">✕</span>Errors <span className="num">{counts.errors}</span>
        </button>
        {turn && (
          <button className="chip xs on" onClick={() => setTurn(null)}>
            Turn {turn.index + 1} ✕
          </button>
        )}
        <span className="grow" />
        <input ref={searchRef} className="search" placeholder="Search  /" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && (setQuery(''), (e.target as HTMLInputElement).blur())} />
        {snap.session.read_only && (
          <button className="btn-ghost sm" onClick={() => (playN == null ? (setPlayN(1), (atBottom.current = true)) : setPlayN(null))}>
            {playN == null ? '▶ Re-stream 4×' : `■ Stop ${playN}/${filtered.length}`}
          </button>
        )}
        <button className="btn-ghost sm" onClick={() => void copyNdjson()}>
          {copied ? 'Copied ✓' : 'Copy NDJSON'}
        </button>
      </div>
      <div className="srow shead num">
        <span className="c-seq">seq</span>
        <span className="c-dt">Δt</span>
        <span className="c-time">time</span>
        <span className="c-src">src</span>
        <span className="c-vis">vis</span>
        <span className="c-type">type</span>
        <span className="c-sum">summary</span>
        <span className="c-turn">turn</span>
      </div>
      <div
        className="slist"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          if (atBottom.current && newCount) setNewCount(0);
        }}
      >
        {shown.length > MAX_ROWS && <div className="empty xs">Showing last {MAX_ROWS} of {shown.length} rows — refine filters to see more.</div>}
        {rows.map((r, i) => {
          const prevT = i > 0 ? rows[i - 1].t : null;
          const dt = r.t != null && prevT != null ? r.t - prevT : null;
          const open = expanded === r.key;
          const rel = r.eventId != null && related.has(r.eventId);
          const seq = (shown.length > MAX_ROWS ? shown.length - MAX_ROWS : 0) + i + 1;
          return (
            <div key={r.key} className={`sitem${r.ready ? ' ready' : ''}`}>
              <div
                className={`srow num vis-${r.vis ?? 'none'}${r.err ? ' err' : ''}${open ? ' open' : ''}${rel ? ' rel' : ''}`}
                onClick={() => setExpanded(open ? null : r.key)}
              >
                <span className="c-seq muted">{seq}</span>
                <span className="c-dt muted">{dt == null ? '' : `${dt < 0 ? '−' : '+'}${fmtMs(Math.abs(dt))}`}</span>
                <span className="c-time">{fmtClock(r.t)}</span>
                <span className={`c-src src-${r.src}`}>{r.src}</span>
                <span className={`c-vis glyph g-${r.vis ?? 'none'}`}>{r.vis && r.vis !== 'conn' ? VIS_GLYPH[r.vis] : r.vis === 'conn' ? '┄' : ''}</span>
                <span className="c-type">{r.type}</span>
                <span className="c-sum">{r.summary}</span>
                <span className="c-turn muted">{turnLabel(r.turnId)}</span>
              </div>
              {open && (
                <div className="sexpand">
                  {r.eventId && (
                    <div className="sexpand-bar">
                      <button className="btn-ghost sm" onClick={() => select(r.eventId, { flash: true })}>
                        Inspect & locate
                      </button>
                      <button className="btn-ghost sm" onClick={() => void copyText(r.eventId!)}>
                        Copy id
                      </button>
                    </div>
                  )}
                  {mode === 'wire' && r.raw != null ? <JsonInspector value={r.payload} raw={r.raw} /> : <JsonInspector value={r.payload} />}
                </div>
              )}
            </div>
          );
        })}
        {rows.length === 0 && <div className="empty">No rows match.</div>}
      </div>
      {newCount > 0 && (
        <button className="pill" onClick={jump}>
          ↓ {newCount} new · Jump to live
        </button>
      )}
    </div>
  );
}
