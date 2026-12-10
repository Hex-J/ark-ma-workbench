import { shortId } from './model';
import type { AgentRecord, EnvironmentRecord, SessionRecord } from './types';

function agentIdOf(s: SessionRecord): string | null {
  return typeof s.agent === 'string' ? s.agent : s.agent?.id ?? null;
}

function modelIdOf(a: AgentRecord): string {
  return typeof a.model === 'string' ? a.model : a.model?.id ?? '—';
}

export function TemplatesView(props: {
  agents: AgentRecord[];
  envs: EnvironmentRecord[];
  sessions: SessionRecord[];
  hasKey: boolean;
  onCreateAgent: () => void;
  onCreateEnv: () => void;
  onNeedKey: () => void;
  onFilterSessions: (query: string) => void;
  onUseInDraft: (pair: { agentId?: string; envId?: string }) => void;
  onBack: () => void;
}) {
  const { agents, envs, sessions, hasKey } = props;

  const sessionsForAgent = (id: string) => sessions.filter((s) => agentIdOf(s) === id).length;
  const sessionsForEnv = (id: string) => sessions.filter((s) => s.environment_id === id).length;

  return (
    <div className="templates-view">
      <header className="tpl-head">
        <div>
          <div className="tpl-title">
            <span className="glyph">◇</span> Templates Library
          </div>
          <div className="muted xs">
            Agents and Environments are reusable M × N definitions. Every new Session pairs 1 Agent with 1 Environment and launches a fresh isolated container.
          </div>
        </div>
        <span className="grow" />
        <button className="btn-ghost sm" onClick={props.onBack}>
          Back to session <span className="muted xs">Esc</span>
        </button>
      </header>

      {!hasKey && (
        <div className="banner tpl-banner">
          <span>Demo mode shows bundled templates. Add an Ark API key to create or manage live templates.</span>
          <span className="grow" />
          <button className="btn-primary sm" onClick={props.onNeedKey}>
            Add key
          </button>
        </div>
      )}

      <div className="tpl-grid">
        <section className="tpl-col">
          <div className="tpl-col-head">
            <span className="strong">Agents</span>
            <span className="chip xs num">{agents.length}</span>
            <span className="muted xs">Model · Prompt · Tools</span>
            <span className="grow" />
            <button
              className="btn-ghost sm"
              onClick={() => (hasKey ? props.onCreateAgent() : props.onNeedKey())}
              title={hasKey ? 'Create a new reusable Agent template' : 'Add API key first'}
            >
              + New Agent
            </button>
          </div>

          <div className="tpl-list">
            {agents.length === 0 ? (
              <div className="empty">No agent templates yet. Create one here or directly inside New Session.</div>
            ) : (
              agents.map((a) => {
                const count = sessionsForAgent(a.id);
                const toolCount = Array.isArray(a.tools) ? a.tools.length : 0;
                return (
                  <article key={a.id} className="tpl-card">
                    <div className="tpl-card-head">
                      <span className="glyph">◇</span>
                      <span className="strong">{a.name || shortId(a.id)}</span>
                      <span className="mono muted xs" title={a.id}>{shortId(a.id)}</span>
                      <span className="grow" />
                      <span className="chip xs mono">{modelIdOf(a)}</span>
                    </div>
                    {a.system && <p className="tpl-sys">{a.system}</p>}
                    <div className="tpl-card-meta muted xs mono">
                      <span>{toolCount > 0 ? `${toolCount} toolset${toolCount > 1 ? 's' : ''}` : 'no tools'}</span>
                    </div>
                    <div className="tpl-card-foot">
                      <button
                        className="btn-link xs num"
                        disabled={count === 0}
                        onClick={() => props.onFilterSessions(`agent:${a.name || a.id}`)}
                      >
                        {count} session{count === 1 ? '' : 's'} →
                      </button>
                      <span className="grow" />
                      <button className="btn-ghost sm" onClick={() => props.onUseInDraft({ agentId: a.id })}>
                        New session with agent →
                      </button>
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </section>

        <section className="tpl-col">
          <div className="tpl-col-head">
            <span className="strong">Environments</span>
            <span className="chip xs num">{envs.length}</span>
            <span className="muted xs">Reusable sandbox container spec</span>
            <span className="grow" />
            <button
              className="btn-ghost sm"
              onClick={() => (hasKey ? props.onCreateEnv() : props.onNeedKey())}
              title={hasKey ? 'Create a new reusable Environment template' : 'Add API key first'}
            >
              + New Environment
            </button>
          </div>

          <div className="tpl-list">
            {envs.length === 0 ? (
              <div className="empty">No environment templates yet.</div>
            ) : (
              envs.map((e) => {
                const count = sessionsForEnv(e.id);
                const envType = e.config?.type ?? 'cloud';
                const netType = e.config?.networking?.type ?? 'none';
                return (
                  <article key={e.id} className="tpl-card">
                    <div className="tpl-card-head">
                      <span className="glyph">◇</span>
                      <span className="strong">{e.name || shortId(e.id)}</span>
                      <span className="mono muted xs" title={e.id}>{shortId(e.id)}</span>
                      <span className="grow" />
                      <span className="chip xs mono">{envType}</span>
                      <span className="chip xs mono">{netType}</span>
                    </div>
                    <p className="tpl-sys muted">
                      Template: each Session launched with this Environment receives its own fresh, isolated sandbox container.
                    </p>
                    <div className="tpl-card-foot">
                      <button
                        className="btn-link xs num"
                        disabled={count === 0}
                        onClick={() => props.onFilterSessions(`env:${e.name || e.id}`)}
                      >
                        {count} session{count === 1 ? '' : 's'} →
                      </button>
                      <span className="grow" />
                      <button className="btn-ghost sm" onClick={() => props.onUseInDraft({ envId: e.id })}>
                        New session in env →
                      </button>
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
