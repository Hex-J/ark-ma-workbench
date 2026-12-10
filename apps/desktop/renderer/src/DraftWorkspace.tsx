import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { api, errMsg } from './api';
import { shortId } from './model';
import type { AgentRecord, EnvironmentRecord, SessionRecord } from './types';

export interface DraftSpec {
  agentId: string;
  envId: string;
  prompt: string;
  forkOfTitle?: string;
  forkOriginAgentId?: string;
  forkOriginEnvId?: string;
}

type PopKind = 'agent' | 'env';

const modelOf = (a: AgentRecord) => (typeof a.model === 'string' ? a.model : a.model?.id) || 'unknown-model';
const toolsOf = (a: AgentRecord) => a.tools?.length ?? 0;
const netOf = (e: EnvironmentRecord) => e.config?.networking?.type ?? 'none';
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function ForkIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <circle cx="4" cy="3.5" r="1.75" />
      <circle cx="12" cy="3.5" r="1.75" />
      <circle cx="8" cy="12.5" r="1.75" />
      <path d="M4 5.25v1.25a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2V5.25M8 8.5v2.25" />
    </svg>
  );
}

function Popover(props: {
  up: boolean;
  label: string;
  empty: string;
  newLabel: string;
  items: ReactNode[];
  onNew: () => void;
  onTemplates: () => void;
}) {
  return (
    <div className={'draft-pop' + (props.up ? ' up' : '')}>
      <div className="draft-pop-list" role="listbox" aria-label={props.label}>
        {props.items.length ? props.items : <div className="draft-pop-empty xs muted">{props.empty}</div>}
      </div>
      <div className="draft-pop-foot">
        <button type="button" className="draft-pop-act grow" onClick={props.onNew}>
          {`+ ${props.newLabel}\u2026`}
        </button>
        <button type="button" className="draft-pop-act" onClick={props.onTemplates}>
          Templates
        </button>
      </div>
    </div>
  );
}

export function DraftWorkspace(props: {
  draft: DraftSpec;
  agents: AgentRecord[];
  envs: EnvironmentRecord[];
  hasKey: boolean;
  onChange: (patch: Partial<DraftSpec>) => void;
  onCreateAgent: () => void;
  onCreateEnv: () => void;
  onOpenTemplates: () => void;
  onNeedKey: () => void;
  onCreatedAndSent: (session: SessionRecord) => void;
  onEscapeEmpty: () => void;
}) {
  const { draft, agents, envs, hasKey, onChange } = props;
  const [pop, setPop] = useState<{ kind: PopKind; up: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const rootRef = useRef<HTMLDivElement>(null);
  const pickersRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const agentBtn = useRef<HTMLButtonElement>(null);
  const envBtn = useRef<HTMLButtonElement>(null);

  const agent = agents.find((a) => a.id === draft.agentId);
  const env = envs.find((e) => e.id === draft.envId);
  const net = env ? netOf(env) : undefined;
  const forking = !!draft.forkOfTitle;
  const agentChanged = forking && !!draft.forkOriginAgentId && draft.agentId !== draft.forkOriginAgentId;
  const envChanged = forking && !!draft.forkOriginEnvId && draft.envId !== draft.forkOriginEnvId;
  const body = draft.prompt.trim();
  const blocker = !draft.agentId ? 'Select an agent' : !draft.envId ? 'Select an environment' : !body ? 'Describe the task' : '';
  const sendLabel = !hasKey ? 'Add key to Send' : busy ? 'Launching\u2026' : forking ? 'Fork & Send' : 'Send';

  const agentName = (id?: string) => agents.find((a) => a.id === id)?.name ?? (id ? shortId(id) : '\u2014');
  const envName = (id?: string) => envs.find((e) => e.id === id)?.name ?? (id ? shortId(id) : '\u2014');

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  useEffect(() => {
    if (!pop) return;
    const root = pickersRef.current;
    (root?.querySelector<HTMLElement>('.draft-pop-row.on') ?? root?.querySelector<HTMLElement>('.draft-pop-row'))?.focus();
    const onDown = (e: MouseEvent) => {
      if (!pickersRef.current?.contains(e.target as Node)) setPop(null);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [pop]);

  function closePop() {
    setPop(null);
    inputRef.current?.focus();
  }

  function togglePop(kind: PopKind) {
    if (pop?.kind === kind) {
      closePop();
      return;
    }
    const btn = (kind === 'agent' ? agentBtn : envBtn).current?.getBoundingClientRect();
    const box = rootRef.current?.getBoundingClientRect();
    const below = btn && box ? box.bottom - btn.bottom : Infinity;
    const above = btn && box ? btn.top - box.top : 0;
    setPop({ kind, up: below < 296 && above > below });
  }

  function pick(patch: Partial<DraftSpec>) {
    onChange(patch);
    closePop();
  }

  function popAction(fn: () => void) {
    setPop(null);
    fn();
  }

  async function launch() {
    if (busy) return;
    if (!hasKey) {
      props.onNeedKey();
      return;
    }
    if (blocker) return;
    setBusy(true);
    setErr('');
    const title = (body.split('\n').map((l) => l.trim()).find(Boolean) ?? body).slice(0, 42);
    let created: SessionRecord;
    try {
      created = await api.createSession({ agent: draft.agentId, environment_id: draft.envId, title });
    } catch (e) {
      setErr(errMsg(e));
      setBusy(false);
      return;
    }
    try {
      localStorage.setItem('wb.lastPair', JSON.stringify({ agentId: draft.agentId, envId: draft.envId }));
    } catch {
      /* storage unavailable: pairing memory is best-effort */
    }
    try {
      await api.sendMessage(created.id, body);
    } catch {
      /* session exists: open it so the user can resend from there */
    }
    setBusy(false);
    props.onCreatedAndSent(created);
  }

  function onKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.nativeEvent.isComposing) return;
    const mod = e.metaKey || e.ctrlKey;

    if (e.key === 'Escape') {
      e.stopPropagation();
      if (pop) {
        e.preventDefault();
        closePop();
      } else if (!body) {
        props.onEscapeEmpty();
      }
      return;
    }

    if (e.key === 'Enter' && mod) {
      e.preventDefault();
      void launch();
      return;
    }

    if (e.altKey && mod && (e.code === 'KeyA' || e.code === 'KeyE')) {
      e.preventDefault();
      togglePop(e.code === 'KeyA' ? 'agent' : 'env');
      return;
    }

    if (pop && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const rows = Array.from(pickersRef.current?.querySelectorAll<HTMLElement>('.draft-pop-row') ?? []);
      if (!rows.length) return;
      e.preventDefault();
      const i = rows.indexOf(document.activeElement as HTMLElement);
      const next = e.key === 'ArrowDown' ? (i + 1) % rows.length : (i <= 0 ? rows.length : i) - 1;
      rows[next].focus();
    }
  }

  return (
    <div ref={rootRef} className="workspace draft-ws" onKeyDown={onKeyDown}>
      <div className="draft-center">
        <div className="draft-head">
          {forking ? (
            <div className="draft-pill is-fork">
              <ForkIcon />
              <span className="ell">{`Forking from \u201c${draft.forkOfTitle}\u201d`}</span>
              <button
                type="button"
                className="draft-pill-x"
                aria-label="Stop forking"
                title="Start fresh instead"
                onClick={() => onChange({ forkOfTitle: undefined, forkOriginAgentId: undefined, forkOriginEnvId: undefined })}
              >
                {'\u00d7'}
              </button>
            </div>
          ) : !hasKey ? (
            <div className="draft-pill">
              <span className="draft-pill-dot" />
              <span>Demo mode</span>
              <button type="button" className="btn-link" onClick={props.onNeedKey}>
                Add API key
              </button>
            </div>
          ) : (
            <h1 className="draft-heading">What should the agent do?</h1>
          )}
        </div>

        <div className="draft-composer">
          <textarea
            ref={inputRef}
            className="draft-input"
            rows={4}
            value={draft.prompt}
            aria-label="Task prompt"
            placeholder={
              hasKey
                ? 'Describe the task\u2026  (\u2318\u21b5 to send)'
                : 'Describe the task\u2026  Demo mode \u2014 add an API key to launch it live'
            }
            onChange={(e) => onChange({ prompt: e.target.value })}
          />

          <div className="draft-toolbar">
            <div className="draft-pickers" ref={pickersRef}>
              <div className="draft-picker">
                <button
                  ref={agentBtn}
                  type="button"
                  className={'draft-chip' + (pop?.kind === 'agent' ? ' is-open' : '')}
                  aria-haspopup="listbox"
                  aria-expanded={pop?.kind === 'agent'}
                  title={'Agent (\u2325\u2318A)'}
                  onClick={() => togglePop('agent')}
                >
                  <span className="draft-chip-ico">{'\u25c7'}</span>
                  <span className="ell">{agent?.name ?? (draft.agentId ? shortId(draft.agentId) : 'Select agent')}</span>
                  {agentChanged && <span className="draft-dot" title="Changed from source" />}
                  <span className="draft-caret">{'\u25be'}</span>
                </button>
                {pop?.kind === 'agent' && (
                  <Popover
                    up={pop.up}
                    label="Agents"
                    empty="No agents yet"
                    newLabel="New Agent"
                    onNew={() => popAction(hasKey ? props.onCreateAgent : props.onNeedKey)}
                    onTemplates={() => popAction(props.onOpenTemplates)}
                    items={agents.map((a) => {
                      const on = a.id === draft.agentId;
                      return (
                        <button
                          key={a.id}
                          type="button"
                          role="option"
                          aria-selected={on}
                          className={'draft-pop-row' + (on ? ' on' : '')}
                          onClick={() => pick({ agentId: a.id })}
                        >
                          <span className="draft-pop-l1">
                            <span className="grow ell">{a.name}</span>
                            {on && <span className="draft-check">{'\u2713'}</span>}
                          </span>
                          <span className="draft-pop-l2 mono xs muted ell">
                            {`${modelOf(a)} \u00b7 ${plural(toolsOf(a), 'toolset')} \u00b7 ${shortId(a.id)}`}
                          </span>
                        </button>
                      );
                    })}
                  />
                )}
              </div>

              <span className="draft-on">on</span>

              <div className="draft-picker">
                <button
                  ref={envBtn}
                  type="button"
                  className={'draft-chip' + (net === 'unrestricted' ? ' is-warn' : '') + (pop?.kind === 'env' ? ' is-open' : '')}
                  aria-haspopup="listbox"
                  aria-expanded={pop?.kind === 'env'}
                  title={'Environment (\u2325\u2318E)'}
                  onClick={() => togglePop('env')}
                >
                  <span className="draft-chip-ico">{'\u25a3'}</span>
                  <span className="ell">{env?.name ?? (draft.envId ? shortId(draft.envId) : 'Select environment')}</span>
                  {envChanged && <span className="draft-dot" title="Changed from source" />}
                  <span className="draft-caret">{'\u25be'}</span>
                </button>
                {pop?.kind === 'env' && (
                  <Popover
                    up={pop.up}
                    label="Environments"
                    empty="No environments yet"
                    newLabel="New Environment"
                    onNew={() => popAction(hasKey ? props.onCreateEnv : props.onNeedKey)}
                    onTemplates={() => popAction(props.onOpenTemplates)}
                    items={envs.map((en) => {
                      const on = en.id === draft.envId;
                      const n = netOf(en);
                      return (
                        <button
                          key={en.id}
                          type="button"
                          role="option"
                          aria-selected={on}
                          className={'draft-pop-row' + (on ? ' on' : '')}
                          onClick={() => pick({ envId: en.id })}
                        >
                          <span className="draft-pop-l1">
                            <span className="grow ell">{en.name}</span>
                            <span className={'draft-net' + (n === 'unrestricted' ? ' is-warn' : '')}>{`net:${n}`}</span>
                            {on && <span className="draft-check">{'\u2713'}</span>}
                          </span>
                          <span className="draft-pop-l2 mono xs muted ell">
                            {`${en.config?.type ?? 'cloud'} \u00b7 ${shortId(en.id)}`}
                          </span>
                        </button>
                      );
                    })}
                  />
                )}
              </div>
            </div>

            <button
              type="button"
              className="btn-primary draft-send"
              disabled={busy || (hasKey && !!blocker)}
              title={hasKey ? blocker || undefined : 'Add an API key to launch live sessions'}
              onClick={() => void launch()}
            >
              <span>{sendLabel}</span>
              {hasKey && !busy && <span className="draft-kbd">{'\u2318\u21b5'}</span>}
            </button>
          </div>
        </div>

        <div className="draft-meta mono xs muted">
          <span>{agent ? `${modelOf(agent)} \u00b7 ${plural(toolsOf(agent), 'toolset')}` : 'no agent'}</span>
          <span className="draft-sep">{'\u00b7'}</span>
          <span className={net === 'unrestricted' ? 'draft-warn-ink' : undefined}>{net ? `net:${net}` : 'no environment'}</span>
          <span className="draft-sep">{'\u00b7'}</span>
          <span>Sending launches a fresh container</span>
        </div>

        {forking &&
          (agentChanged || envChanged ? (
            <div className="draft-diff is-changed mono xs">
              {agentChanged && (
                <span>{`\u21b3 agent was: ${agentName(draft.forkOriginAgentId)} \u2192 now: ${agentName(draft.agentId || undefined)}`}</span>
              )}
              {envChanged && (
                <span>{`\u21b3 env was: ${envName(draft.forkOriginEnvId)} \u2192 now: ${envName(draft.envId || undefined)}`}</span>
              )}
            </div>
          ) : (
            <div className="draft-diff mono xs muted">{'Same pair as source \u2014 this will run as a fresh re-run'}</div>
          ))}

        {err && (
          <div className="banner bad draft-err" role="alert">
            {err}
          </div>
        )}
      </div>
    </div>
  );
}
