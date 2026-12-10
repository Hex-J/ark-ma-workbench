import { useEffect, useMemo, useRef, useState } from 'react';
import { VIS_GLYPH, fmtMs, fmtPct, fmtPp, fmtSec, fmtTok, parseTs, type Derived, type SpanView, type ToolView } from './model';
import { relatedIds, useFocus } from './store';
import type { SessionSnapshot } from './types';

/* ---------- TurnSummaryStrip ---------- */

interface TurnRow {
  id: string;
  label: string;
  modelMs: number;
  toolMs: number;
  active: number | null;
  cache: number;
  uncached: number;
  out: number;
  hit: number | null;
  spans: number;
  errSpans: number;
  domain: number;
  totalTools: number;
}

function TurnSummaryStrip({ derived }: { derived: Derived }) {
  const { turnId, setTurn } = useFocus();
  const [mode, setMode] = useState<'delta' | 'sum'>('delta');
  const rows = useMemo<TurnRow[]>(() => {
    const per = derived.turns.map((t) => {
      const s = t.summary;
      const inTok = s ? s.input_tokens : t.spans.reduce((a, x) => a + x.inTok, 0);
      const cache = s ? s.cache_read_input_tokens : t.spans.reduce((a, x) => a + x.cacheRead, 0);
      const out = s ? s.output_tokens : t.spans.reduce((a, x) => a + x.outTok, 0);
      return {
        id: t.id,
        label: `T${t.index + 1}`,
        modelMs: t.spans.reduce((a, x) => a + (x.s.duration_ms ?? 0), 0),
        toolMs: t.tools.reduce((a, x) => a + (x.s.duration_ms ?? 0), 0),
        active: s?.active_seconds ?? null,
        inTok,
        cache,
        uncached: s ? s.uncached_input_tokens : Math.max(0, inTok - cache),
        out,
        hit: s?.cache_hit_rate ?? (inTok > 0 ? cache / inTok : null),
        spans: t.spans.length,
        errSpans: t.spans.filter((x) => x.isError).length,
        domain: t.tools.filter((x) => x.s.visibility === 'domain').length,
        totalTools: t.tools.length,
      };
    });
    if (mode === 'delta') return per;
    const acc = { modelMs: 0, toolMs: 0, active: 0, inTok: 0, cache: 0, uncached: 0, out: 0, spans: 0, errSpans: 0, domain: 0, totalTools: 0 };
    return per.map((r) => {
      acc.modelMs += r.modelMs;
      acc.toolMs += r.toolMs;
      acc.active += r.active ?? 0;
      acc.inTok += r.inTok;
      acc.cache += r.cache;
      acc.uncached += r.uncached;
      acc.out += r.out;
      acc.spans += r.spans;
      acc.errSpans += r.errSpans;
      acc.domain += r.domain;
      acc.totalTools += r.totalTools;
      return { ...r, ...acc, label: `Σ${r.label.slice(1)}`, hit: acc.inTok > 0 ? acc.cache / acc.inTok : null };
    });
  }, [derived, mode]);
  const maxTok = Math.max(1, ...rows.map((r) => r.cache + r.uncached + r.out));

  return (
    <div className="tstrip">
      <div className="pane-bar">
        <span className="lane-title">Turns</span>
        <div className="seg">
          <button className={mode === 'delta' ? 'on' : ''} onClick={() => setMode('delta')}>
            Δ per turn
          </button>
          <button className={mode === 'sum' ? 'on' : ''} onClick={() => setMode('sum')}>
            Σ cumulative
          </button>
        </div>
        <span className="grow" />
        <span className="legend">
          <span className="leg-item"><i className="sw sw-deep" />cache_read</span>
          <span className="leg-item"><i className="sw sw-model" />uncached</span>
          <span className="leg-item"><i className="sw sw-out" />output</span>
        </span>
      </div>
      <div className="tstrip-rows">
        {rows.map((r, i) => {
          const prevHit = i > 0 ? rows[i - 1].hit : null;
          const delta = r.hit != null && prevHit != null ? r.hit - prevHit : null;
          const total = r.cache + r.uncached + r.out;
          return (
            <button key={r.id} className={`tsrow num${turnId === r.id ? ' on' : ''}`} onClick={() => setTurn(r.id)}>
              <span className="tslabel">{r.label}</span>
              <span className="tsm" title="model / tool / active">
                {fmtMs(r.modelMs)} <span className="muted">·</span> {fmtMs(r.toolMs)} <span className="muted">·</span> {fmtSec(r.active)}
              </span>
              <span className="tokbar" title={`cache_read ${r.cache} · uncached ${r.uncached} · output ${r.out}`}>
                <span style={{ width: `${(r.cache / maxTok) * 100}%` }} className="tb-cache" />
                <span style={{ width: `${(r.uncached / maxTok) * 100}%` }} className="tb-unc" />
                <span style={{ width: `${(r.out / maxTok) * 100}%` }} className="tb-out" />
              </span>
              <span className="muted tstok">{fmtTok(total)}</span>
              <span className="t-kpi">{fmtPct(r.hit)}</span>
              <span className={`tspp ${delta != null && delta <= -0.05 ? 'warn' : 'muted'}`}>{fmtPp(delta)}</span>
              <span className="tsspan">
                {r.spans}
                {r.errSpans ? <span className="err-ink"> ({r.errSpans} ✕)</span> : null}
              </span>
              <span className="muted tsdom">
                {r.domain}/{r.totalTools} domain
              </span>
            </button>
          );
        })}
        {rows.length === 0 && <div className="empty">No turns yet.</div>}
      </div>
    </div>
  );
}

/* ---------- shared-x waterfall ---------- */

type Lane = 'model' | 'domain' | 'goal' | 'synth';

interface Item {
  key: string;
  lane: Lane;
  id: string;
  start: number;
  end: number;
  name: string;
  turn: string | null;
  err: boolean;
  span?: SpanView;
  tool?: ToolView;
}

const LABEL_W = 54;
const LANES = { ruler: [0, 22], conn: [22, 40], model: [40, 66], domain: [66, 92], goal: [92, 112], synth: [112, 132], kv: [132, 186] } as const;
const H = 190;
const IDLE_MS = 3000;

function useWidth(ref: React.RefObject<HTMLElement>) {
  const [w, setW] = useState(600);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.floor(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

function niceStep(ms: number): number {
  const steps = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 1_800_000, 3_600_000];
  return steps.find((s) => s >= ms) ?? 3_600_000;
}

function buildItems(d: Derived): Item[] {
  const items: Item[] = [];
  for (const sp of d.spans) {
    if (sp.start == null) continue;
    items.push({ key: `s:${sp.s.start_id}`, lane: 'model', id: sp.s.start_id, start: sp.start, end: sp.end ?? sp.start, name: sp.startEv?.model_id as string ?? sp.endEv?.model_id ?? 'model', turn: sp.s.turn_id, err: sp.isError, span: sp });
  }
  for (const t of d.tools) {
    if (t.start == null) continue;
    const lane: Lane = t.s.visibility === 'domain' ? 'domain' : t.s.visibility === 'goal' ? 'goal' : 'synth';
    items.push({ key: `t:${t.s.call_id}`, lane, id: t.s.call_id, start: t.start, end: t.end ?? t.start, name: t.s.name, turn: t.s.turn_id, err: t.isError, tool: t });
  }
  return items.sort((a, b) => a.start - b.start);
}

function Chart({ snap, derived, items, timeMode }: { snap: SessionSnapshot; derived: Derived; items: Item[]; timeMode: 'active' | 'wall' }) {
  const { selId, select, turnId } = useFocus();
  const boxRef = useRef<HTMLDivElement>(null);
  const width = useWidth(boxRef);
  const [hover, setHover] = useState<{ x: number; y: number; item: Item } | null>(null);
  const related = relatedIds(selId, derived);
  const plotW = width - LABEL_W - 40;

  const geo = useMemo(() => {
    const turn = turnId ? derived.turnById.get(turnId) : undefined;
    const pts: Array<[number, number]> = items.map((i) => [i.start, i.end]);
    for (const e of turn ? turn.events : snap.events) {
      const t = parseTs(e.processed_at) ?? parseTs(e.created_at);
      if (t != null) pts.push([t, t]);
    }
    if (!pts.length) return null;
    pts.sort((a, b) => a[0] - b[0]);
    let d0 = pts[0][0];
    let d1 = Math.max(...pts.map((p) => p[1]));
    if (turn?.start != null) {
      d0 = turn.start;
      d1 = Math.max(turn.end ?? d0, ...items.map((i) => i.end));
    }
    if (d1 - d0 < 50) d1 = d0 + 50;
    // merge activity to find idle gaps
    const breaks: Array<{ start: number; end: number }> = [];
    if (timeMode === 'active') {
      let curEnd = pts[0][1];
      for (const [s, e] of pts) {
        if (s - curEnd > IDLE_MS) breaks.push({ start: curEnd, end: s });
        curEnd = Math.max(curEnd, e);
      }
    }
    const removedTotal = breaks.reduce((a, b) => a + (b.end - b.start), 0);
    const activeTotal = Math.max(50, d1 - d0 - removedTotal);
    const G = breaks.length ? Math.max(activeTotal * 0.035, 1) : 0;
    const vTotal = activeTotal + G * breaks.length;
    const toV = (t: number): number => {
      let removed = 0;
      for (const b of breaks) {
        const len = b.end - b.start;
        if (t >= b.end) {
          removed += len - G;
          continue;
        }
        if (t > b.start) return b.start - removed + ((t - b.start) / len) * G - d0;
        break;
      }
      return t - removed - d0;
    };
    const pad = vTotal * 0.015;
    const x = (t: number) => LABEL_W + ((toV(t) + pad) / (vTotal + pad * 2)) * plotW;
    // ticks within active segments
    const step = niceStep(activeTotal / Math.max(2, plotW / 90));
    const segs: Array<[number, number]> = [];
    let cur = d0;
    for (const b of breaks) {
      segs.push([cur, b.start]);
      cur = b.end;
    }
    segs.push([cur, d1]);
    const ticks: number[] = [];
    for (const [a, b] of segs) {
      for (let t = Math.ceil((a - d0) / step) * step + d0; t <= b && ticks.length < 200; t += step) ticks.push(t);
    }
    return { d0, d1, x, breaks, ticks, origin: derived.t0 ?? d0 };
  }, [items, snap.events, derived, turnId, timeMode, plotW]);

  if (!geo) return <div ref={boxRef} className="chart-box"><div className="empty">No timed activity yet.</div></div>;
  const { x, d0, d1, breaks, ticks, origin } = geo;
  const visible = items.filter((i) => i.end >= d0 && i.start <= d1 && (!turnId || i.turn === turnId));

  // connection bands → intervals
  const bands = snap.connection_bands
    .map((b, i, arr) => ({ b, s: parseTs(b.timestamp), e: parseTs(arr[i + 1]?.timestamp) ?? d1 }))
    .filter((r): r is { b: (typeof r)['b']; s: number; e: number } => r.s != null && r.e >= d0 && r.s <= d1);

  // KV sparkline over model spans (0-token / no-input spans are gaps, never 0%)
  const kvSpans = visible.filter((i) => i.lane === 'model' && i.span).sort((a, b) => a.end - b.end);
  const [ky0, ky1] = LANES.kv;
  const ky = (r: number) => ky1 - 4 - ((Math.max(0.5, Math.min(1, r)) - 0.5) / 0.5) * (ky1 - ky0 - 12);
  const kvPts = kvSpans.map((i) => ({ x: x(i.end), r: i.span!.zeroTokenError ? null : i.span!.cacheRatio, item: i }));
  let path = '';
  let penUp = true;
  let prev: number | null = null;
  const drops: Array<{ x: number; y: number; d: number }> = [];
  for (const p of kvPts) {
    if (p.r == null) {
      penUp = true;
      continue;
    }
    path += `${penUp ? 'M' : 'L'}${p.x.toFixed(1)},${ky(p.r).toFixed(1)} `;
    penUp = false;
    if (prev != null && prev - p.r >= 0.05) drops.push({ x: p.x, y: ky(p.r), d: p.r - prev });
    prev = p.r;
  }

  const isRel = (i: Item) => related.has(i.id) || (i.span?.s.end_id ? related.has(i.span.s.end_id) : false) || (i.tool?.s.result_id ? related.has(i.tool.s.result_id) : false);
  const dim = related.size > 0;
  const onEnter = (e: React.MouseEvent, item: Item) => {
    const r = boxRef.current!.getBoundingClientRect();
    setHover({ x: e.clientX - r.left, y: e.clientY - r.top, item });
  };
  const handlers = (i: Item) => ({
    onMouseEnter: (e: React.MouseEvent) => onEnter(e, i),
    onMouseMove: (e: React.MouseEvent) => onEnter(e, i),
    onMouseLeave: () => setHover(null),
    onClick: () => select(i.id, { flash: true }),
    style: { cursor: 'pointer', opacity: dim && !isRel(i) ? 0.35 : 1 },
  });
  const laneY = (l: Lane) => LANES[l];
  const xmark = (cx: number, cy: number, k: string, i: Item) => (
    <g key={k} {...handlers(i)}>
      <line x1={cx} x2={cx} y1={LANES.conn[0]} y2={H - 2} className="err-hair" />
      <path d={`M${cx - 4},${cy - 4}L${cx + 4},${cy + 4}M${cx + 4},${cy - 4}L${cx - 4},${cy + 4}`} className="err-x" />
      <rect x={cx - 6} y={cy - 7} width={12} height={14} fill="transparent" />
    </g>
  );

  return (
    <div ref={boxRef} className="chart-box">
      <svg width={width} height={H} className="wf">
        <defs>
          <pattern id="hatch-synth" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="5" height="5" fill="rgb(107 111 120 / 0.18)" />
            <line x1="0" y1="0" x2="0" y2="5" stroke="var(--synthetic)" strokeWidth="1.6" />
          </pattern>
          <pattern id="hatch-backfill" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(135)">
            <rect width="6" height="6" fill="var(--backfill)" />
            <line x1="0" y1="0" x2="0" y2="6" stroke="rgb(255 255 255 / 0.14)" strokeWidth="1" />
          </pattern>
        </defs>
        {(Object.keys(LANES) as Array<keyof typeof LANES>).map((k) => (
          <g key={k}>
            <line x1={0} x2={width} y1={LANES[k][1]} y2={LANES[k][1]} className="lane-line" />
            <text x={6} y={(LANES[k][0] + LANES[k][1]) / 2 + 3} className="lane-label">
              {k === 'synth' ? 'SYNTH' : k.toUpperCase()}
            </text>
          </g>
        ))}
        {ticks.map((t) => (
          <g key={t}>
            <line x1={x(t)} x2={x(t)} y1={16} y2={H} className="tick-line" />
            <text x={x(t) + 3} y={13} className="tick-label">
              +{((t - origin) / 1000).toFixed((t - origin) % 1000 === 0 ? 0 : 1)}s
            </text>
          </g>
        ))}
        {breaks.map((b, i) => {
          const xa = x(b.start);
          const xb = x(b.end);
          return (
            <g key={`b${i}`}>
              <rect x={xa} y={16} width={Math.max(1, xb - xa)} height={H - 16} className="idle-band" />
              <line x1={xa} x2={xa} y1={16} y2={H} className="idle-edge" />
              <line x1={xb} x2={xb} y1={16} y2={H} className="idle-edge" />
              <text x={(xa + xb) / 2} y={LANES.model[1] + 12} className="idle-label" textAnchor="middle">
                {'//'} idle {fmtSec((b.end - b.start) / 1000)}
              </text>
            </g>
          );
        })}
        {/* CONN */}
        {bands.map(({ b, s, e }, i) => {
          const xa = x(Math.max(s, d0));
          const xb = x(Math.min(e, d1));
          const [y0, y1] = LANES.conn;
          const w = Math.max(1, xb - xa);
          const prevState = i > 0 ? bands[i - 1].b.state : null;
          return (
            <g key={`c${i}`}>
              <title>{`${b.state}${b.backfill ? ` · backfill ${b.backfill}` : ''}${b.reason ? ` · ${b.reason}` : ''}`}</title>
              {b.state === 'live' && <line x1={xa} x2={xb} y1={(y0 + y1) / 2} y2={(y0 + y1) / 2} className="conn-live" />}
              {(b.state === 'connecting' || b.state === 'awaiting_ready') && <line x1={xa} x2={xb} y1={(y0 + y1) / 2} y2={(y0 + y1) / 2} className="conn-wait" />}
              {b.state === 'catching_up' && (
                <>
                  <rect x={xa} y={y0 + 3} width={w} height={y1 - y0 - 6} fill="url(#hatch-backfill)" />
                  {w > 44 && <text x={xa + 3} y={y1 - 5} className="conn-label">backfill {b.backfill}</text>}
                </>
              )}
              {b.state === 'disconnected' && (
                <>
                  <rect x={xa} y={y0 + 3} width={w} height={y1 - y0 - 6} className="conn-down" />
                  {w > 64 && <text x={xa + 3} y={y1 - 5} className="conn-label">disconnected</text>}
                </>
              )}
              {b.state === 'live' && (prevState === 'awaiting_ready' || prevState === 'catching_up' || prevState === 'connecting') && (
                <>
                  <line x1={xa} x2={xa} y1={y0 + 1} y2={H} className="ready-rule" />
                  <text x={xa > width - 50 ? xa - 3 : xa + 3} y={y0 + 9} className="conn-label" textAnchor={xa > width - 50 ? 'end' : 'start'}>: ready</text>
                </>
              )}
            </g>
          );
        })}
        {/* lanes */}
        {visible.map((i) => {
          const [y0, y1] = laneY(i.lane);
          const xa = x(i.start);
          const w = Math.max(2, x(i.end) - xa);
          const cy = (y0 + y1) / 2;
          const sel = isRel(i);
          if (i.lane === 'model') {
            const sp = i.span!;
            if (sp.zeroTokenError) return xmark(xa, cy, i.key, i);
            return (
              <g key={i.key} {...handlers(i)}>
                <rect x={xa} y={cy - 7} width={w} height={14} rx={1.5} className={`bar-model${sp.s.visibility === 'internal_check' ? ' internal' : ''}${sp.isError ? ' bar-err' : ''}${sel ? ' sel' : ''}`} />
                {sp.cacheRatio != null && <rect x={xa} y={cy + 4} width={w * sp.cacheRatio} height={3} className="bar-cache" />}
              </g>
            );
          }
          if (i.err) return xmark(xa, cy, i.key, i);
          const dur = i.end - i.start;
          if (i.lane === 'domain') {
            const cold = dur > 500;
            const warm = dur < 100;
            const fullText = `cold ${fmtMs(dur)}`;
            const shortText = fmtMs(dur);
            const hasRightClear = (need: number) =>
              xa + w + 4 + need <= width - 4 &&
              !visible.some((o) => o.lane === 'domain' && o.key !== i.key && x(o.start) > xa && x(o.start) < xa + w + 4 + need);
            const hasLeftClear = (need: number) =>
              xa - 6 - need >= LABEL_W + 2 &&
              !visible.some((o) => o.lane === 'domain' && o.key !== i.key && x(o.end) < xa && x(o.end) > xa - 6 - need);
            let label: { text: string; left: boolean } | null = null;
            if (cold) {
              if (hasRightClear(62)) label = { text: fullText, left: false };
              else if (hasLeftClear(62)) label = { text: fullText, left: true };
              else if (hasRightClear(36)) label = { text: shortText, left: false };
              else if (hasLeftClear(36)) label = { text: shortText, left: true };
            }
            return (
              <g key={i.key} {...handlers(i)}>
                {warm ? <line x1={xa} x2={xa} y1={cy - 5} y2={cy + 5} className="bar-domain-tick" /> : <rect x={xa} y={cy - 4} width={w} height={8} rx={1} className={`bar-domain${sel ? ' sel' : ''}`} />}
                <circle cx={xa} cy={cy} r={3.5} className={`dot-domain${sel ? ' sel' : ''}`} />
                {label && (
                  <text
                    x={label.left ? xa - 6 : xa + w + 4}
                    y={cy + 3}
                    className="bar-note"
                    textAnchor={label.left ? 'end' : 'start'}
                  >
                    {label.text}
                  </text>
                )}
              </g>
            );
          }
          if (i.lane === 'goal') {
            return (
              <g key={i.key} {...handlers(i)}>
                <rect x={xa} y={cy - 3} width={w} height={6} className={`bar-goal${sel ? ' sel' : ''}`} />
                <path d={`M${xa},${cy - 5}L${xa + 5},${cy}L${xa},${cy + 5}L${xa - 5},${cy}Z`} className="dia-goal" />
              </g>
            );
          }
          return (
            <g key={i.key} {...handlers(i)}>
              <rect x={xa} y={cy - 4} width={w} height={8} fill="url(#hatch-synth)" className={`bar-synth${sel ? ' sel' : ''}`} />
            </g>
          );
        })}
        {/* KV */}
        {[0.5, 0.75, 1].map((r) => (
          <g key={r}>
            <line x1={LABEL_W} x2={width} y1={ky(r)} y2={ky(r)} className="kv-grid" />
            <text x={width - 4} y={ky(r) - 2} className="tick-label" textAnchor="end">
              {r * 100}%
            </text>
          </g>
        ))}
        <path d={path} className="kv-line" />
        {kvPts.map((p) =>
          p.r == null ? (
            <text key={p.item.key} x={p.x} y={ky1 - 4} className="kv-gap" textAnchor="middle">
              ·
            </text>
          ) : (
            <circle key={p.item.key} cx={p.x} cy={ky(p.r)} r={related.has(p.item.id) ? 3.5 : 2} className="kv-dot" {...handlers(p.item)} />
          ),
        )}
        {drops
          .reduce<Array<{ x: number; y: number; d: number }>>((acc, dp) => {
            const last = acc[acc.length - 1];
            if (last && Math.abs(dp.x - last.x) < 56) {
              if (Math.abs(dp.d) > Math.abs(last.d)) acc[acc.length - 1] = dp;
            } else {
              acc.push(dp);
            }
            return acc;
          }, [])
          .map((dp, i) => (
            <text
              key={i}
              x={dp.x > width - 64 ? dp.x - 4 : dp.x + 4}
              y={Math.min(ky1 - 4, dp.y + 11)}
              className="kv-drop"
              textAnchor={dp.x > width - 64 ? 'end' : 'start'}
            >
              ▼ {fmtPp(dp.d)}
            </text>
          ))}
      </svg>
      {hover && <Tooltip x={hover.x} y={hover.y} item={hover.item} origin={origin} />}
    </div>
  );
}

function Tooltip({ x, y, item, origin }: { x: number; y: number; item: Item; origin: number }) {
  const sp = item.span;
  return (
    <div className="tooltip num" style={{ left: Math.min(x + 12, 9999), top: y + 14 }}>
      <div className="strong">
        <span className={`glyph g-${item.err ? 'error' : item.lane === 'model' ? 'model' : item.lane === 'synth' ? 'synthetic' : item.lane}`}>
          {item.err ? VIS_GLYPH.error : item.lane === 'model' ? '▬' : item.lane === 'synth' ? VIS_GLYPH.synthetic : VIS_GLYPH[item.lane]}
        </span>{' '}
        {item.name}
      </div>
      <div>start +{((item.start - origin) / 1000).toFixed(3)}s · dur {fmtMs(item.end - item.start)}</div>
      {sp && (
        <div>
          in {fmtTok(sp.inTok)} · cache {fmtTok(sp.cacheRead)} · out {fmtTok(sp.outTok)} · hit {fmtPct(sp.cacheRatio)}
        </div>
      )}
      {item.err && <div className="err-ink">error{sp?.zeroTokenError ? ' · 0 tokens' : ''}</div>}
      <div className="muted xs">click to inspect</div>
    </div>
  );
}

type SortKey = 'lane' | 'name' | 'turn' | 'start' | 'dur' | 'in' | 'cache' | 'out' | 'hit';

function WfTable({ derived, items }: { derived: Derived; items: Item[] }) {
  const { select, selId, turnId } = useFocus();
  const [sort, setSort] = useState<{ k: SortKey; dir: 1 | -1 }>({ k: 'start', dir: 1 });
  const origin = derived.t0 ?? 0;
  const rows = items
    .filter((i) => !turnId || i.turn === turnId)
    .map((i) => ({
      i,
      lane: i.lane,
      name: i.name,
      turn: i.turn ? (derived.turnById.get(i.turn)?.index ?? -1) + 1 : 0,
      start: i.start - origin,
      dur: i.end - i.start,
      in: i.span?.inTok ?? -1,
      cache: i.span?.cacheRead ?? -1,
      out: i.span?.outTok ?? -1,
      hit: i.span?.cacheRatio ?? -1,
    }))
    .sort((a, b) => {
      const va = a[sort.k];
      const vb = b[sort.k];
      return (typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb))) * sort.dir;
    });
  const th = (k: SortKey, label: string, num = true) => (
    <th className={num ? 'r' : ''} onClick={() => setSort((s) => ({ k, dir: s.k === k ? (s.dir === 1 ? -1 : 1) : 1 }))}>
      {label}
      {sort.k === k ? (sort.dir === 1 ? ' ↑' : ' ↓') : ''}
    </th>
  );
  return (
    <div className="wf-table-wrap">
      <table className="wf-table num">
        <thead>
          <tr>
            {th('lane', 'lane', false)}
            {th('name', 'name', false)}
            {th('turn', 'turn')}
            {th('start', 'start')}
            {th('dur', 'dur')}
            {th('in', 'in')}
            {th('cache', 'cache')}
            {th('out', 'out')}
            {th('hit', 'hit')}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.i.key} className={`${selId === r.i.id ? 'on' : ''}${r.i.err ? ' err' : ''}`} onClick={() => select(r.i.id, { flash: true })}>
              <td>{r.lane}</td>
              <td className="ell">{r.i.err ? '✕ ' : ''}{r.name}</td>
              <td className="r">{r.turn || '—'}</td>
              <td className="r">{(r.start / 1000).toFixed(3)}s</td>
              <td className="r">{fmtMs(r.dur)}</td>
              <td className="r">{r.in >= 0 ? fmtTok(r.in) : ''}</td>
              <td className="r">{r.cache >= 0 ? fmtTok(r.cache) : ''}</td>
              <td className="r">{r.out >= 0 ? fmtTok(r.out) : ''}</td>
              <td className="r">{r.i.span ? fmtPct(r.i.span.cacheRatio) : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function WaterfallTab({ snap, derived }: { snap: SessionSnapshot; derived: Derived }) {
  const { turnId, setTurn } = useFocus();
  const [timeMode, setTimeMode] = useState<'active' | 'wall'>('active');
  const [table, setTable] = useState(false);
  const items = useMemo(() => buildItems(derived), [derived]);
  const turn = turnId ? derived.turnById.get(turnId) : undefined;
  return (
    <div className="tab-scroll">
      <TurnSummaryStrip derived={derived} />
      <div className="pane-bar">
        <span className="lane-title">Waterfall</span>
        <div className="seg">
          <button className={timeMode === 'active' ? 'on' : ''} onClick={() => setTimeMode('active')} title="Collapse >3s idle gaps">
            Active
          </button>
          <button className={timeMode === 'wall' ? 'on' : ''} onClick={() => setTimeMode('wall')}>
            Wall
          </button>
        </div>
        {turn && (
          <button className="chip on xs" onClick={() => setTurn(null)} title="Clear turn filter">
            Turn {turn.index + 1} ✕
          </button>
        )}
        <span className="grow" />
        <button className={`btn-ghost sm${table ? ' on' : ''}`} onClick={() => setTable(!table)}>
          ▦ table
        </button>
      </div>
      {table ? <WfTable derived={derived} items={items} /> : <Chart snap={snap} derived={derived} items={items} timeMode={timeMode} />}
    </div>
  );
}
