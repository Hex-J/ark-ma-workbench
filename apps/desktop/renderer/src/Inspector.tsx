import { useMemo, useState } from 'react';
import { copyText, eventTs, fmtClock, fmtMs, fmtPct, fmtTok, shortId } from './model';
import type { Derived } from './model';
import { useFocus } from './store';
import type { SessionSnapshot } from './types';

/* ---------- JsonInspector ---------- */

const ID_RE = /^[a-z]{2,8}_[A-Za-z0-9]{6,}$/;

function pathKey(path: string, key: string | number): string {
  if (typeof key === 'number') return `${path}[${key}]`;
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function Node({ k, v, path, depth, onCopy }: { k: string | number | null; v: unknown; path: string; depth: number; onCopy: (s: string, what: string) => void }) {
  const [open, setOpen] = useState(depth < 2);
  const isObj = v !== null && typeof v === 'object';
  const label =
    k === null ? null : (
      <span className="jk" title={`Copy path ${path}`} onClick={(e) => (e.stopPropagation(), onCopy(path, 'path'))}>
        {typeof k === 'number' ? k : JSON.stringify(k)}
        <span className="jp">:</span>
      </span>
    );
  if (!isObj) {
    const cls = v === null ? 'jn' : typeof v === 'string' ? 'js' : typeof v === 'number' ? 'jnum' : 'jb';
    const str = typeof v === 'string' ? JSON.stringify(v) : String(v);
    return (
      <div className="jrow" style={{ paddingLeft: depth * 12 }}>
        {label} <span className={cls}>{str.length > 600 ? str.slice(0, 600) + '…"' : str}</span>
        {typeof v === 'string' && ID_RE.test(v) && (
          <button className="jcopy" onClick={() => onCopy(v, 'id')} title="Copy id">
            copy
          </button>
        )}
      </div>
    );
  }
  const entries: Array<[string | number, unknown]> = Array.isArray(v) ? v.map((x, i) => [i, x]) : Object.entries(v as object);
  const brace = Array.isArray(v) ? ['[', ']'] : ['{', '}'];
  return (
    <div>
      <div className="jrow jtoggle" style={{ paddingLeft: depth * 12 }} onClick={() => setOpen(!open)}>
        <span className="jcaret">{open ? '▾' : '▸'}</span>
        {label} <span className="jp">{brace[0]}</span>
        {!open && (
          <span className="jp">
            {' '}
            {entries.length} {Array.isArray(v) ? 'items' : 'keys'} {brace[1]}
          </span>
        )}
      </div>
      {open && entries.map(([ck, cv]) => <Node key={String(ck)} k={ck} v={cv} path={pathKey(path, ck)} depth={depth + 1} onCopy={onCopy} />)}
      {open && (
        <div className="jrow jp" style={{ paddingLeft: depth * 12 }}>
          {brace[1]}
        </div>
      )}
    </div>
  );
}

export function JsonInspector({ value, raw }: { value: unknown; raw?: string }) {
  const [mode, setMode] = useState<'tree' | 'raw'>('tree');
  const [toast, setToast] = useState<string | null>(null);
  const pretty = useMemo(() => raw ?? JSON.stringify(value, null, 2), [value, raw]);
  const onCopy = (s: string, what: string) => {
    void copyText(s);
    setToast(`Copied ${what}: ${s.length > 48 ? s.slice(0, 48) + '…' : s}`);
    window.setTimeout(() => setToast(null), 1400);
  };
  return (
    <div className="json">
      <div className="json-bar">
        <div className="seg">
          <button className={mode === 'tree' ? 'on' : ''} onClick={() => setMode('tree')}>
            Tree
          </button>
          <button className={mode === 'raw' ? 'on' : ''} onClick={() => setMode('raw')}>
            Raw
          </button>
        </div>
        <span className="grow muted">{toast ?? (mode === 'tree' ? 'click a key to copy its JSON path' : '')}</span>
        <button className="btn-ghost sm" onClick={() => onCopy(pretty, 'JSON')}>
          Copy
        </button>
      </div>
      {mode === 'tree' ? (
        <div className="json-tree mono">
          <Node k={null} v={value} path="$" depth={0} onCopy={onCopy} />
        </div>
      ) : (
        <pre className="json-raw mono">{pretty}</pre>
      )}
    </div>
  );
}

/* ---------- InspectorDrawer ---------- */

export function InspectorDrawer({ snap, derived }: { snap: SessionSnapshot; derived: Derived }) {
  const { selId, select } = useFocus();
  const [tab, setTab] = useState<'payload' | 'frames' | 'timing'>('payload');
  const [height, setHeight] = useState(240);
  if (!selId) return null;
  const ev = derived.byId.get(selId);
  const span = derived.spans.find((s) => s.s.start_id === selId || s.s.end_id === selId);
  const tool = derived.tools.find((t) => t.s.call_id === selId || t.s.result_id === selId);
  const ids = [selId, span?.s.end_id, span?.s.start_id, tool?.s.call_id, tool?.s.result_id].filter((x): x is string => !!x);
  const frames = snap.frames.filter((f) => f.data && ids.some((id) => f.data!.includes(id)));
  const turn = ev?.turn_id ? derived.turnById.get(ev.turn_id) : undefined;
  const t = eventTs(ev);

  const startDrag = (e: React.PointerEvent) => {
    const y0 = e.clientY;
    const h0 = height;
    const move = (m: PointerEvent) => setHeight(Math.max(120, Math.min(window.innerHeight * 0.7, h0 + (y0 - m.clientY))));
    const up = () => (window.removeEventListener('pointermove', move), window.removeEventListener('pointerup', up));
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  return (
    <div className="drawer" style={{ height }}>
      <div className="drawer-grip" onPointerDown={startDrag} />
      <div className="drawer-head">
        <span className="mono strong">{ev?.type ?? (span ? 'span' : 'selection')}</span>
        <span className="mono muted">{shortId(selId)}</span>
        <div className="seg">
          {(['payload', 'frames', 'timing'] as const).map((k) => (
            <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
              {k === 'payload' ? 'Payload' : k === 'frames' ? `Raw Frames ${frames.length}` : 'Timing'}
            </button>
          ))}
        </div>
        <span className="grow" />
        <button className="btn-ghost sm" onClick={() => select(null)} title="Close (Esc)">
          ✕
        </button>
      </div>
      <div className="drawer-body">
        {tab === 'payload' && (ev ? <JsonInspector value={ev} /> : <JsonInspector value={span?.s ?? tool?.s ?? { id: selId }} />)}
        {tab === 'frames' &&
          (frames.length ? (
            frames.map((f, i) => (
              <div key={i} className="frame-block">
                <div className="mono muted xs">
                  {fmtClock(Date.parse(f.timestamp))} · {f.byte_length} B · {f.source}
                </div>
                <pre className="mono">{f.raw}</pre>
              </div>
            ))
          ) : (
            <div className="empty">No raw frames reference this id.</div>
          ))}
        {tab === 'timing' && (
          <table className="kv mono">
            <tbody>
              <tr><td>created_at</td><td>{ev?.created_at ?? '—'}</td></tr>
              <tr><td>processed_at</td><td>{ev?.processed_at ?? '—'}</td></tr>
              <tr><td>queue delay</td><td>{ev?.created_at && ev.processed_at ? fmtMs(Date.parse(ev.processed_at) - Date.parse(ev.created_at)) : '—'}</td></tr>
              <tr><td>turn</td><td>{turn ? `Turn ${turn.index + 1} · ${shortId(turn.id)}` : '—'}</td></tr>
              <tr><td>Δ from turn start</td><td>{turn?.start != null && t != null ? fmtMs(t - turn.start) : '—'}</td></tr>
              {span && (
                <>
                  <tr><td>span duration</td><td>{fmtMs(span.s.duration_ms ?? (span.end != null && span.start != null ? span.end - span.start : null))}</td></tr>
                  <tr><td>tokens in / cache / out</td><td>{fmtTok(span.inTok)} / {fmtTok(span.cacheRead)} / {fmtTok(span.outTok)}</td></tr>
                  <tr><td>cache hit</td><td>{fmtPct(span.cacheRatio)}</td></tr>
                  <tr><td>span visibility</td><td>{span.s.visibility}{span.isError ? ' · error' : ''}</td></tr>
                </>
              )}
              {tool && (
                <>
                  <tr><td>tool</td><td>{tool.s.name} · {tool.s.visibility}</td></tr>
                  <tr><td>tool duration</td><td>{fmtMs(tool.s.duration_ms)}{tool.isError ? ' · error' : ''}</td></tr>
                </>
              )}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
