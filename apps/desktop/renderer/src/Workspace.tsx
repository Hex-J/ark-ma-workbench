import { useEffect, useRef, useState } from 'react';
import { ApiError, api, errMsg } from './api';
import { VIS_GLYPH, fmtMs, fmtPct, fmtSec, fmtTok, shortId, textOf, type ToolView, type TurnView } from './model';
import { relatedIds, useFocus, type SessionData } from './store';
import type { AgentRecord, EnvironmentRecord, SessionSnapshot } from './types';

function ToolStep({ t, active }: { t: ToolView; active: boolean }) {
  const { select } = useFocus();
  const vis = t.s.visibility;
  const pending = !t.s.result_id;
  return (
    <button
      data-fid={t.s.call_id}
      className={`toolstep vis-${vis}${active ? ' active' : ''}${t.isError ? ' err' : ''}`}
      onClick={(e) => (e.stopPropagation(), select(t.s.call_id))}
    >
      <span className={`glyph g-${t.isError ? 'error' : vis}`}>{t.isError ? VIS_GLYPH.error : VIS_GLYPH[vis]}</span>
      <span className="tname">{t.s.name}</span>
      <span className="targ">{t.call?.input ? JSON.stringify(t.call.input).slice(0, 90) : ''}</span>
      <span className="grow" />
      <span className="num">{pending ? 'running…' : fmtMs(t.s.duration_ms)}</span>
      <span className={`tstate ${t.isError ? 'bad' : pending ? '' : 'ok'}`}>{t.isError ? '✕' : pending ? '◌' : '✓'}</span>
    </button>
  );
}

function TurnBlock({ turn, focused, related }: { turn: TurnView; focused: boolean; related: Set<string> }) {
  const { setTurn } = useFocus();
  const [harnessOpen, setHarnessOpen] = useState(false);
  const domain = turn.tools.filter((t) => t.s.visibility === 'domain');
  const goal = turn.tools.filter((t) => t.s.visibility === 'goal');
  const synth = turn.tools.filter((t) => t.s.visibility === 'synthetic');
  const harnessActive = [...goal, ...synth].some((t) => related.has(t.s.call_id));
  const sum = turn.summary;
  const errSpans = turn.spans.filter((s) => s.isError).length;
  const modelMs = turn.spans.reduce((a, s) => a + (s.s.duration_ms ?? 0), 0);
  const toolMs = turn.tools.reduce((a, t) => a + (t.s.duration_ms ?? 0), 0);
  const hit = sum ? sum.cache_hit_rate ?? (sum.input_tokens > 0 ? sum.cache_read_input_tokens / sum.input_tokens : null) : null;

  return (
    <section className={`turn${focused ? ' focused' : ''}`} data-fid={turn.id}>
      <header className="turn-head" onClick={() => setTurn(turn.id)} title="Filter Waterfall & Stream to this turn">
        <span className="turn-idx">Turn {turn.index + 1}</span>
        <span className="mono muted xs">{shortId(turn.id)}</span>
        <span className="grow" />
        {focused && <span className="chip on xs">focused</span>}
      </header>

      {turn.userText && (
        <div className="prompt" data-fid={turn.userEvent?.id}>
          {turn.userText}
        </div>
      )}

      {domain.length > 0 && (
        <div className="steps">
          {domain.map((t) => (
            <ToolStep key={t.s.call_id} t={t} active={related.has(t.s.call_id)} />
          ))}
        </div>
      )}

      {goal.length + synth.length > 0 && (
        <div className={`harness${harnessOpen || harnessActive ? ' open' : ''}`}>
          <button className="harness-toggle" onClick={() => setHarnessOpen(!harnessOpen)}>
            <span className="caret">{harnessOpen || harnessActive ? '▾' : '▸'}</span>
            <span className="glyph g-goal">{VIS_GLYPH.goal}</span> {goal.length} goal
            <span className="sep">|</span>
            <span className="hatch-swatch" /> {synth.length} synthetic harness steps
          </button>
          {(harnessOpen || harnessActive) && (
            <div className="steps">
              {[...goal, ...synth].map((t) => (
                <ToolStep key={t.s.call_id} t={t} active={related.has(t.s.call_id)} />
              ))}
            </div>
          )}
        </div>
      )}

      {turn.assistant.map((e) => (
        <div key={e.id} className={`assistant${related.has(e.id) ? ' active' : ''}`} data-fid={e.id}>
          {textOf(e.content)
            .split(/\n{2,}/)
            .map((p, i) =>
              p.startsWith('```') ? (
                <pre key={i} className="mono code">
                  {p.replace(/^```\w*\n?|```$/g, '')}
                </pre>
              ) : (
                <p key={i}>{p}</p>
              ),
            )}
        </div>
      ))}

      <footer className="turn-metrics num">
        <span>model {fmtMs(modelMs)}</span>
        <span>tools {fmtMs(toolMs)}</span>
        <span>active {fmtSec(sum?.active_seconds)}</span>
        <span>in {fmtTok(sum?.input_tokens)}</span>
        <span>cache {fmtTok(sum?.cache_read_input_tokens)}</span>
        <span>out {fmtTok(sum?.output_tokens)}</span>
        <span>hit {fmtPct(hit)}</span>
        <span>
          {turn.spans.length} spans{errSpans ? ` (${errSpans} ✕)` : ''}
        </span>
      </footer>
    </section>
  );
}

function Composer({ snap, onSent, refresh, onFork }: { snap: SessionSnapshot; onSent: SessionData['upsertLocal']; refresh: () => void; onFork: () => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [warn, setWarn] = useState<{ kind: 'timeout' | 'error'; msg: string } | null>(null);
  const ro = snap.session.read_only;

  const send = async () => {
    const body = text.trim();
    if (!body || busy || ro) return;
    setBusy(true);
    setWarn(null);
    try {
      const r = await api.sendMessage(snap.session.id, body);
      if (r?.event) onSent(r.event);
      setText('');
    } catch (e) {
      if (e instanceof ApiError && e.status === 504) {
        setWarn({
          kind: 'timeout',
          msg: 'The request timed out (504). The message may still have been accepted — check the refreshed snapshot before sending again. Not retried automatically.',
        });
        refresh();
      } else setWarn({ kind: 'error', msg: errMsg(e) });
    } finally {
      setBusy(false);
    }
  };

  if (ro) {
    return (
      <div className="composer ro">
        <span className="glyph">⊘</span>
        <span>Read-only {snap.session.mode} session — replayed from {snap.session.mode === 'demo' ? 'the bundled demo' : 'an imported bundle'}.</span>
        <span className="grow" />
        <button className="btn-ghost sm" onClick={onFork}>
          Fork to new draft →
        </button>
      </div>
    );
  }
  return (
    <div className="composer">
      {warn && (
        <div className={`banner ${warn.kind === 'timeout' ? 'warn' : 'bad'}`}>
          {warn.msg}
          {warn.kind === 'timeout' && (
            <button className="btn-ghost sm" onClick={refresh}>
              Refresh snapshot
            </button>
          )}
          <button className="btn-ghost sm" onClick={() => setWarn(null)}>
            ✕
          </button>
        </div>
      )}
      <textarea
        value={text}
        placeholder="Message the agent…  (⌘↵ to send)"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void send();
          }
        }}
        rows={3}
      />
      <div className="composer-bar">
        <span className="muted xs">{busy ? 'Sending…' : '⌘↵ send'}</span>
        <span className="grow" />
        <button className="btn-primary" disabled={!text.trim() || busy} onClick={() => void send()}>
          Send
        </button>
      </div>
    </div>
  );
}

export function Workspace({
  data,
  agents,
  envs,
  onFork,
}: {
  data: SessionData;
  agents: AgentRecord[];
  envs: EnvironmentRecord[];
  onFork: (spec: {
    agentId?: string;
    envId?: string;
    prompt?: string;
    forkOfTitle?: string;
    forkOriginAgentId?: string;
    forkOriginEnvId?: string;
  }) => void;
}) {
  const { snap, derived } = data;
  const { turnId, selId, flash } = useFocus();
  const scrollRef = useRef<HTMLDivElement>(null);
  const related = relatedIds(selId, derived);

  useEffect(() => {
    if (!flash || !scrollRef.current || !derived) return;
    const ev = derived.byId.get(flash.id);
    const tool = derived.tools.find((t) => t.s.call_id === flash.id || t.s.result_id === flash.id);
    const target = tool?.s.call_id ?? flash.id;
    const el =
      scrollRef.current.querySelector<HTMLElement>(`[data-fid="${CSS.escape(target)}"]`) ??
      (ev?.turn_id ? scrollRef.current.querySelector<HTMLElement>(`[data-fid="${CSS.escape(ev.turn_id)}"]`) : null) ??
      (() => {
        const sp = derived.spans.find((s) => s.s.start_id === flash.id);
        return sp?.s.turn_id ? scrollRef.current!.querySelector<HTMLElement>(`[data-fid="${CSS.escape(sp.s.turn_id)}"]`) : null;
      })();
    if (el) {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      el.classList.remove('flash');
      void el.offsetWidth;
      el.classList.add('flash');
    }
  }, [flash, derived]);

  if (!snap || !derived) {
    return (
      <div className="workspace">
        <div className="empty">{data.error ? `Could not load session: ${data.error}` : 'Loading session…'}</div>
      </div>
    );
  }
  const s = snap.session;
  const agentId = typeof s.agent === 'string' ? s.agent : s.agent?.id;
  const agentName = agents.find((a) => a.id === agentId)?.name ?? (agentId ? shortId(agentId) : null);
  const envName = envs.find((e) => e.id === s.environment_id)?.name ?? (s.environment_id ? shortId(s.environment_id) : null);
  const firstPrompt = derived.turns[0]?.userText ?? '';
  const triggerFork = () =>
    onFork({
      agentId: agentId ?? undefined,
      envId: s.environment_id ?? undefined,
      prompt: firstPrompt,
      forkOfTitle: s.title || shortId(s.id),
      forkOriginAgentId: agentId ?? undefined,
      forkOriginEnvId: s.environment_id ?? undefined,
    });

  return (
    <div className="workspace">
      <div className="session-strip">
        <span className="strong">{s.title || shortId(s.id)}</span>
        <span className={`chip xs mode-${s.mode}`}>{s.mode}</span>
        {s.read_only && <span className="chip xs">read-only</span>}
        <span className="mono muted xs" title={s.id}>{shortId(s.id)}</span>
        <span className="grow" />
        {(agentName || envName) && (
          <span className="pair-pill mono xs" title={`Agent: ${agentId ?? '—'}\nEnvironment: ${s.environment_id ?? '—'}`}>
            <span className="muted">◇</span> {agentName ?? '—'} <span className="muted">×</span> {envName ?? '—'}
          </span>
        )}
        <button className="btn-ghost sm" onClick={triggerFork} title="Fork a new draft session to swap Agent or Environment">
          Fork
        </button>
        {data.error && <span className="chip xs bad" title={data.error}>sync error</span>}
      </div>
      <div className="doc" ref={scrollRef}>
        {derived.turns.length === 0 && <div className="empty">No turns yet. {s.read_only ? '' : 'Send a message to start.'}</div>}
        {derived.turns.map((t) => (
          <TurnBlock key={t.id} turn={t} focused={turnId === t.id} related={related} />
        ))}
      </div>
      <Composer snap={snap} onSent={data.upsertLocal} refresh={data.refresh} onFork={triggerFork} />
    </div>
  );
}
