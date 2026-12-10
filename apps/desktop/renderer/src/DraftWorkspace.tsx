import { useEffect, useRef, useState } from 'react';
import { api, errMsg } from './api';
import { shortId } from './model';
import type { AgentRecord, EnvironmentRecord, SessionRecord } from './types';

export interface DraftSpec {
  agentId: string;
  envId: string;
  title: string;
  initialPrompt: string;
  forkOfTitle?: string;
}

export function DraftWorkspace(props: {
  draft: DraftSpec;
  agents: AgentRecord[];
  envs: EnvironmentRecord[];
  hasKey: boolean;
  onChange: (patch: Partial<DraftSpec>) => void;
  onCreateAgent: () => void;
  onCreateEnv: () => void;
  onNeedKey: () => void;
  onCreatedAndSent: (session: SessionRecord) => void;
  onCancel: () => void;
}) {
  const { draft, agents, envs, hasKey, onChange } = props;
  const [text, setText] = useState(draft.initialPrompt);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setText(draft.initialPrompt);
  }, [draft.initialPrompt]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const selectedAgent = agents.find((a) => a.id === draft.agentId);
  const selectedEnv = envs.find((e) => e.id === draft.envId);
  const agentModel = selectedAgent ? (typeof selectedAgent.model === 'string' ? selectedAgent.model : selectedAgent.model?.id ?? '') : '';
  const envNet = selectedEnv?.config?.networking?.type ?? '';

  const launch = async () => {
    const body = text.trim();
    if (!body || busy) return;
    if (!hasKey) {
      props.onNeedKey();
      return;
    }
    if (!draft.agentId || !draft.envId) {
      setErr('Select both an Agent and an Environment template first.');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const derivedTitle = draft.title.trim() || body.split('\n')[0].slice(0, 42);
      const created = await api.createSession({
        agent: draft.agentId,
        environment_id: draft.envId,
        title: derivedTitle,
      });
      // Persist last used pair for instant next-time drafts
      try {
        localStorage.setItem('wb.lastPair', JSON.stringify({ agentId: draft.agentId, envId: draft.envId }));
      } catch {
        // ignore storage restrictions
      }
      try {
        await api.sendMessage(created.id, body);
      } catch (sendErr) {
        // Session already exists; switch to it and let user inspect/retry cleanly
        props.onCreatedAndSent(created);
        setErr(`Session created (${shortId(created.id)}), but first message failed: ${errMsg(sendErr)}`);
        return;
      }
      props.onCreatedAndSent(created);
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="workspace draft-ws">
      <div className="session-strip draft-strip">
        <span className="strong">New Session</span>
        <span className="chip xs">draft</span>
        {draft.forkOfTitle && <span className="chip xs">↳ fork of {draft.forkOfTitle}</span>}
        <span className="muted xs">Session & container are created only when you send the first message</span>
        <span className="grow" />
        <button className="btn-ghost sm" onClick={props.onCancel}>
          Cancel
        </button>
      </div>

      <div className="draft-body">
        <div className="draft-card">
          <div className="draft-eq-label muted xs mono">PAIR 1 AGENT TEMPLATE × 1 ENVIRONMENT TEMPLATE → FRESH ISOLATED SESSION</div>

          <div className="pair-grid">
            <div className="pair-box">
              <div className="pair-box-head">
                <span className="mono xs muted">◇ AGENT TEMPLATE</span>
                <button
                  className="btn-link xs"
                  onClick={() => (hasKey ? props.onCreateAgent() : props.onNeedKey())}
                >
                  + New
                </button>
              </div>
              <select
                className="input"
                value={draft.agentId}
                onChange={(e) => onChange({ agentId: e.target.value })}
              >
                {agents.length === 0 && <option value="">No agents — click + New</option>}
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name || shortId(a.id)}
                  </option>
                ))}
              </select>
              <div className="pair-meta mono muted xs">
                {selectedAgent ? `${agentModel || 'default model'} · ${shortId(selectedAgent.id)}` : 'Defines model, system prompt & tools'}
              </div>
            </div>

            <div className="pair-x mono muted">×</div>

            <div className="pair-box">
              <div className="pair-box-head">
                <span className="mono xs muted">◇ ENVIRONMENT TEMPLATE</span>
                <button
                  className="btn-link xs"
                  onClick={() => (hasKey ? props.onCreateEnv() : props.onNeedKey())}
                >
                  + New
                </button>
              </div>
              <select
                className="input"
                value={draft.envId}
                onChange={(e) => onChange({ envId: e.target.value })}
              >
                {envs.length === 0 && <option value="">No environments — click + New</option>}
                {envs.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name || shortId(x.id)}
                  </option>
                ))}
              </select>
              <div className="pair-meta mono muted xs">
                {selectedEnv
                  ? `${selectedEnv.config?.type ?? 'cloud'} · net:${envNet || 'none'} · fresh container`
                  : 'Reusable sandbox spec (1 env → N sessions)'}
              </div>
            </div>
          </div>

          <div className="draft-title-row">
            <span className="mono xs muted">TITLE</span>
            <input
              className="input"
              value={draft.title}
              onChange={(e) => onChange({ title: e.target.value })}
              placeholder="Optional — defaults to first line of your message"
            />
          </div>

          {!hasKey && (
            <div className="banner warn">
              <span>Demo mode active. Add your Ark API key to launch live Managed Agent sessions.</span>
              <span className="grow" />
              <button className="btn-primary sm" onClick={props.onNeedKey}>
                Add API key
              </button>
            </div>
          )}
          {err && <div className="banner bad">{err}</div>}
        </div>
      </div>

      <div className="composer">
        <textarea
          ref={inputRef}
          value={text}
          placeholder={
            hasKey
              ? 'Write the first prompt to launch this session…  (⌘↵ to create & send)'
              : 'Draft your prompt here, then add an Ark API key to launch…'
          }
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void launch();
            }
          }}
          rows={4}
        />
        <div className="composer-bar">
          <span className="muted xs mono">
            {busy
              ? 'Creating session & waiting for : ready…'
              : `${selectedAgent?.name ?? 'no agent'} × ${selectedEnv?.name ?? 'no env'} · ⌘↵ launch`}
          </span>
          <span className="grow" />
          <button
            className="btn-primary"
            disabled={!text.trim() || busy || (hasKey && (!draft.agentId || !draft.envId))}
            onClick={() => void launch()}
          >
            {hasKey ? 'Create & Send' : 'Add key to Send'}
          </button>
        </div>
      </div>
    </div>
  );
}
