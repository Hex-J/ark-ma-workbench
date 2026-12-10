import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActionsTab } from './ActionsPane';
import { api, errMsg } from './api';
import { DraftWorkspace, type DraftSpec } from './DraftWorkspace';
import { InspectorDrawer } from './Inspector';
import { fmtMs, phaseOf, readyLatency, shortId } from './model';
import { StreamTab } from './StreamView';
import { FocusContext, useFocusState, useSessionData, type SessionData } from './store';
import { TemplatesView } from './TemplatesView';
import type { AgentRecord, EnvironmentRecord, SessionRecord, StatusResponse } from './types';
import { Field, Modal } from './ui';
import { WaterfallTab } from './Waterfall';
import { Workspace } from './Workspace';

const DEFAULT_MODEL = 'doubao-seed-2-1-pro-260628';
const TOOLSET = 'agent_toolset_20260916';

type ThemePref = 'system' | 'light' | 'dark';

function readThemePref(): ThemePref {
  try {
    const v = localStorage.getItem('wb.theme');
    if (v === 'light' || v === 'dark' || v === 'system') return v;
  } catch {
    // ignore storage errors
  }
  return 'system';
}

function useTheme() {
  const [pref, setPref] = useState<ThemePref>(readThemePref);
  const [sysLight, setSysLight] = useState(() => window.matchMedia('(prefers-color-scheme: light)').matches);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = (e: MediaQueryListEvent) => setSysLight(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const resolved: 'light' | 'dark' = pref === 'system' ? (sysLight ? 'light' : 'dark') : pref;

  useEffect(() => {
    document.documentElement.dataset.theme = resolved;
    try {
      if (pref === 'system') localStorage.removeItem('wb.theme');
      else localStorage.setItem('wb.theme', pref);
    } catch {
      // ignore storage errors
    }
  }, [pref, resolved]);

  const cycle = () => setPref((p) => (p === 'system' ? 'light' : p === 'light' ? 'dark' : 'system'));
  return { pref, resolved, cycle };
}

function agentIdOf(s: SessionRecord): string | null {
  return typeof s.agent === 'string' ? s.agent : s.agent?.id ?? null;
}

function readLastPair(agents: AgentRecord[], envs: EnvironmentRecord[]): { agentId: string; envId: string } {
  let agentId = '';
  let envId = '';
  try {
    const raw = localStorage.getItem('wb.lastPair');
    if (raw) {
      const parsed = JSON.parse(raw) as { agentId?: string; envId?: string };
      if (parsed.agentId && agents.some((a) => a.id === parsed.agentId)) agentId = parsed.agentId;
      if (parsed.envId && envs.some((e) => e.id === parsed.envId)) envId = parsed.envId;
    }
  } catch {
    // ignore storage errors
  }
  return {
    agentId: agentId || agents[0]?.id || '',
    envId: envId || envs[0]?.id || '',
  };
}

function matchesSessionFilter(
  s: SessionRecord,
  query: string,
  agentById: Map<string, AgentRecord>,
  envById: Map<string, EnvironmentRecord>,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const aid = agentIdOf(s) ?? '';
  const aname = agentById.get(aid)?.name ?? '';
  const eid = s.environment_id ?? '';
  const ename = envById.get(eid)?.name ?? '';
  const tokens = q.split(/\s+/).filter(Boolean);
  return tokens.every((tok) => {
    if (tok.startsWith('agent:')) {
      const term = tok.slice(6);
      if (!term) return true;
      return aname.toLowerCase().includes(term) || aid.toLowerCase().includes(term);
    }
    if (tok.startsWith('env:')) {
      const term = tok.slice(4);
      if (!term) return true;
      return ename.toLowerCase().includes(term) || eid.toLowerCase().includes(term);
    }
    return (
      (s.title ?? '').toLowerCase().includes(tok) ||
      s.id.toLowerCase().includes(tok) ||
      aname.toLowerCase().includes(tok) ||
      aid.toLowerCase().includes(tok) ||
      ename.toLowerCase().includes(tok) ||
      eid.toLowerCase().includes(tok)
    );
  });
}

/* ---------- dialogs ---------- */

function useSubmit() {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, err, run };
}

function KeyDialog({ onClose, onStatus }: { onClose: () => void; onStatus: (s: StatusResponse) => void }) {
  const [key, setKey] = useState('');
  const [remember, setRemember] = useState(true);
  const { busy, err, run } = useSubmit();
  const submit = () => run(async () => (onStatus(await api.setKey(key.trim(), remember)), onClose()));
  return (
    <Modal
      title="Add Ark API key"
      onClose={onClose}
      footer={
        <>
          <span className="grow" />
          <button className="btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={!key.trim() || busy} onClick={() => void submit()}>Save key</button>
        </>
      }
    >
      <Field label="Ark API key" hint="Sent only to the local backend; never stored in the renderer.">
        <input
          className="input mono"
          type="password"
          autoFocus
          value={key}
          onChange={(e) => setKey(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && void submit()}
          placeholder="ark-…"
        />
      </Field>
      <label className="check">
        <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Remember on this machine
      </label>
      {err && <div className="banner bad">{err}</div>}
    </Modal>
  );
}

function AgentDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (a: AgentRecord) => void }) {
  const [name, setName] = useState('');
  const [model, setModel] = useState(DEFAULT_MODEL);
  const [system, setSystem] = useState('');
  const [toolset, setToolset] = useState(true);
  const { busy, err, run } = useSubmit();
  const submit = () =>
    run(async () => {
      const a = await api.createAgent({
        name: name.trim(),
        model: { id: model.trim() },
        ...(system.trim() ? { system: system.trim() } : {}),
        ...(toolset ? { tools: [{ type: TOOLSET }] } : {}),
      });
      onCreated(a);
      onClose();
    });
  return (
    <Modal
      title="Create agent template"
      onClose={onClose}
      footer={
        <>
          <span className="grow" />
          <button className="btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={!name.trim() || !model.trim() || busy} onClick={() => void submit()}>Create</button>
        </>
      }
    >
      <Field label="Name"><input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. sales-auditor" /></Field>
      <Field label="Model id"><input className="input mono" value={model} onChange={(e) => setModel(e.target.value)} /></Field>
      <Field label="System prompt (optional)"><textarea className="input" rows={4} value={system} onChange={(e) => setSystem(e.target.value)} /></Field>
      <label className="check">
        <input type="checkbox" checked={toolset} onChange={(e) => setToolset(e.target.checked)} /> Built-in agent toolset <span className="mono muted xs">{TOOLSET}</span>
      </label>
      {err && <div className="banner bad">{err}</div>}
    </Modal>
  );
}

function EnvDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (e: EnvironmentRecord) => void }) {
  const [name, setName] = useState('');
  const [net, setNet] = useState<'unrestricted' | 'none'>('none');
  const { busy, err, run } = useSubmit();
  const submit = () =>
    run(async () => {
      onCreated(await api.createEnvironment({ name: name.trim(), config: { type: 'cloud', networking: { type: net } } }));
      onClose();
    });
  return (
    <Modal
      title="Create environment template"
      onClose={onClose}
      footer={
        <>
          <span className="grow" />
          <button className="btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={!name.trim() || busy} onClick={() => void submit()}>Create</button>
        </>
      }
    >
      <Field label="Name"><input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. py312-isolated" /></Field>
      <Field label="Networking" hint="Reusable cloud sandbox spec — each Session gets a fresh isolated container.">
        <div className="seg">
          <button className={net === 'none' ? 'on' : ''} onClick={() => setNet('none')}>none</button>
          <button className={net === 'unrestricted' ? 'on' : ''} onClick={() => setNet('unrestricted')}>unrestricted</button>
        </div>
      </Field>
      {err && <div className="banner bad">{err}</div>}
    </Modal>
  );
}

/* ---------- left rail ---------- */

type DialogKind = 'key' | 'agent' | 'env' | null;
type ViewMode = 'session' | 'draft' | 'library';

function LeftRail(props: {
  collapsed: boolean;
  onToggle: () => void;
  status: StatusResponse | null;
  sessions: SessionRecord[];
  agents: AgentRecord[];
  envs: EnvironmentRecord[];
  selected: string | null;
  viewMode: ViewMode;
  draft: DraftSpec | null;
  filter: string;
  onFilterChange: (q: string) => void;
  onSelect: (id: string) => void;
  onNewDraft: () => void;
  onFocusDraft: () => void;
  onDiscardDraft: () => void;
  onToggleLibrary: () => void;
  openDialog: (d: DialogKind) => void;
  onRemoveKey: () => void;
}) {
  const { collapsed, status, sessions, agents, envs, selected, viewMode, draft, filter, onFilterChange, onSelect, onNewDraft, onFocusDraft, onDiscardDraft, onToggleLibrary, openDialog } = props;
  const hasKey = !!status?.has_key;
  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const envById = useMemo(() => new Map(envs.map((e) => [e.id, e])), [envs]);

  const filtered = useMemo(
    () => sessions.filter((s) => matchesSessionFilter(s, filter, agentById, envById)),
    [sessions, filter, agentById, envById],
  );
  const live = filtered.filter((s) => s.mode === 'live');
  const offline = filtered.filter((s) => s.mode !== 'live');
  const totalLive = sessions.filter((s) => s.mode === 'live').length;

  const [demoManual, setDemoManual] = useState<boolean | null>(null);
  const demoOpen = filter.trim() ? true : demoManual ?? totalLive === 0;

  if (collapsed) {
    return (
      <nav className="rail collapsed">
        <button className="icon-btn" onClick={props.onToggle} title="Expand sidebar (⌘\)">☰</button>
        <button className={`icon-btn${viewMode === 'draft' ? ' on' : ''}`} onClick={onNewDraft} title="New Session (⌘N)">+</button>
        {sessions.map((s) => (
          <button
            key={s.id}
            className={`icon-btn${viewMode === 'session' && s.id === selected ? ' on' : ''}`}
            onClick={() => onSelect(s.id)}
            title={s.title || s.id}
          >
            {s.mode === 'live' ? '●' : s.mode === 'demo' ? '○' : '⤓'}
          </button>
        ))}
        <span className="grow" />
        <button
          className={`icon-btn${viewMode === 'library' ? ' on' : ''}`}
          onClick={onToggleLibrary}
          title={`Templates Library (${agents.length} agents · ${envs.length} envs) (⌘L)`}
        >
          ◇
        </button>
        <button className="icon-btn" title={hasKey ? status?.masked_key ?? '' : 'Demo mode — add key'} onClick={() => !hasKey && openDialog('key')}>
          {hasKey ? '⚿' : '◌'}
        </button>
      </nav>
    );
  }

  const renderSession = (s: SessionRecord) => {
    const aid = agentIdOf(s);
    const aName = aid ? agentById.get(aid)?.name ?? shortId(aid) : null;
    const eName = s.environment_id ? envById.get(s.environment_id)?.name ?? shortId(s.environment_id) : null;
    const pairLabel = aName && eName ? `${aName} · ${eName}` : aName || eName || shortId(s.id);
    const active = viewMode === 'session' && s.id === selected;
    return (
      <button key={s.id} className={`srow-rail${active ? ' on' : ''}`} onClick={() => onSelect(s.id)} title={`${s.title || s.id}\n${pairLabel}`}>
        <div className="srow-line1">
          <span className={`dot mode-${s.mode}`} />
          <span className="ell srow-title">{s.title || shortId(s.id)}</span>
          <span className="muted xs srow-meta">{s.mode === 'live' ? s.status ?? '' : s.mode}</span>
        </div>
        <div className="ell mono muted xs srow-pair">{pairLabel}</div>
      </button>
    );
  };

  const showDraftRow = !!draft && (viewMode === 'draft' || draft.prompt.trim().length > 0) && !filter.trim();
  const draftAgentName = draft?.agentId ? agentById.get(draft.agentId)?.name ?? shortId(draft.agentId) : null;
  const draftEnvName = draft?.envId ? envById.get(draft.envId)?.name ?? shortId(draft.envId) : null;
  const draftPairLabel = draftAgentName && draftEnvName ? `${draftAgentName} · ${draftEnvName}` : draftAgentName || draftEnvName || 'Pick pair';
  const draftTitle = draft?.prompt.trim().split('\n')[0] || (draft?.forkOfTitle ? `Fork of ${draft.forkOfTitle}` : 'New session');

  return (
    <nav className="rail">
      <div className="rail-top">
        <button className={`rail-new${viewMode === 'draft' ? ' on' : ''}`} onClick={onNewDraft} title="New Session (⌘N)">
          <span>+ New Session</span>
          <span className="grow" />
          <kbd className="kbd">⌘N</kbd>
        </button>
        <div className="rail-filter-wrap">
          <input
            className="rail-filter"
            value={filter}
            onChange={(e) => onFilterChange(e.target.value)}
            placeholder="Filter  agent:  env:"
            aria-label="Filter sessions"
          />
          {filter && (
            <button className="rail-filter-clear" onClick={() => onFilterChange('')} title="Clear filter">
              ✕
            </button>
          )}
        </div>
      </div>

      <div className="rail-scroll">
        {filter.trim() && filtered.length === 0 ? (
          <div className="rail-empty-filter">
            <div>No sessions match <span className="mono">{filter}</span></div>
            <button className="btn-link xs" onClick={() => onFilterChange('')}>Clear filter</button>
          </div>
        ) : (
          <>
            <div className="rail-head">
              <span>Live</span>
              <span className="rail-count num">{live.length}</span>
            </div>
            {showDraftRow && (
              <div className="srow-draft-wrap">
                <button
                  className={`srow-rail srow-draft${viewMode === 'draft' ? ' on' : ''}`}
                  onClick={onFocusDraft}
                  title={`Draft · ${draftPairLabel}`}
                >
                  <div className="srow-line1">
                    <span className="dot mode-demo" />
                    <span className="ell srow-title">{draftTitle}</span>
                    <span className="muted xs srow-meta">draft</span>
                  </div>
                  <div className="ell mono muted xs srow-pair">{draftPairLabel}</div>
                </button>
                <button
                  type="button"
                  className="srow-discard"
                  onClick={onDiscardDraft}
                  title="Discard draft"
                  aria-label="Discard draft"
                >
                  ×
                </button>
              </div>
            )}
            {live.length > 0 ? (
              live.map(renderSession)
            ) : !showDraftRow && !filter.trim() ? (
              <div className="rail-empty">{hasKey ? 'No live sessions yet' : 'Demo mode — add key to go live'}</div>
            ) : !showDraftRow ? (
              <div className="rail-empty">None matching</div>
            ) : null}

            <button
              className="rail-group-btn"
              onClick={() => setDemoManual(!demoOpen)}
              title={demoOpen ? 'Collapse Demo & Imported' : 'Expand Demo & Imported'}
            >
              <span className="caret">{demoOpen ? '▾' : '▸'}</span>
              <span>Demo & Imported</span>
              <span className="grow" />
              <span className="rail-count num">{offline.length}</span>
            </button>
            {demoOpen && (offline.length > 0 ? offline.map(renderSession) : <div className="rail-empty">—</div>)}
          </>
        )}
      </div>

      <div className="rail-foot">
        <button
          className={`rail-lib${viewMode === 'library' ? ' on' : ''}`}
          onClick={onToggleLibrary}
          title="Open reusable Agents & Environments Library (⌘L)"
        >
          <div className="rail-lib-top">
            <span className="glyph">◇</span>
            <span className="strong">Templates</span>
            <span className="grow" />
            <kbd className="kbd">⌘L</kbd>
          </div>
          <div className="rail-lib-sub muted xs num">
            {agents.length} {agents.length === 1 ? 'agent' : 'agents'} · {envs.length} {envs.length === 1 ? 'env' : 'envs'}
          </div>
        </button>

        <div className="conn-block">
          <div className="rail-group">Connection</div>
          {hasKey ? (
            <div className="conn-row">
              <span className="dot good" />
              <span className="mono num">{status?.masked_key}</span>
              <span className="grow" />
              <button className="btn-ghost sm" onClick={props.onRemoveKey}>Remove</button>
            </div>
          ) : (
            <div className="conn-row">
              <span className="dot" />
              <span>Demo mode</span>
              <span className="sep">|</span>
              <button className="btn-link" onClick={() => openDialog('key')}>Add key</button>
            </div>
          )}
        </div>
      </div>
    </nav>
  );
}

/* ---------- microscope ---------- */

type TabKey = 'waterfall' | 'stream' | 'actions';

function Microscope({ data, expanded, onExpand, onImported }: { data: SessionData; expanded: boolean; onExpand: () => void; onImported: (s: SessionRecord) => void }) {
  const [tab, setTab] = useState<TabKey>('waterfall');
  const { snap, derived } = data;
  const pending = snap?.pending_actions.length ?? 0;
  return (
    <aside className="microscope">
      <div className="tabs">
        <button className={tab === 'waterfall' ? 'on' : ''} onClick={() => setTab('waterfall')}>Waterfall & KV</button>
        <button className={tab === 'stream' ? 'on' : ''} onClick={() => setTab('stream')}>Raw SSE</button>
        <button className={tab === 'actions' ? 'on' : ''} onClick={() => setTab('actions')}>
          Actions & Bundle {pending > 0 && <span className="badge num">{pending}</span>}
        </button>
        <span className="grow" />
        <button className="icon-btn sm" onClick={onExpand} title={expanded ? 'Restore' : 'Expand full width'}>
          {expanded ? '⤡' : '⤢'}
        </button>
      </div>
      <div className="tab-body">
        {!snap || !derived ? (
          <div className="empty">{data.error ?? 'Loading…'}</div>
        ) : tab === 'waterfall' ? (
          <WaterfallTab snap={snap} derived={derived} />
        ) : tab === 'stream' ? (
          <StreamTab snap={snap} derived={derived} />
        ) : (
          <ActionsTab snap={snap} refresh={data.refresh} onImported={onImported} />
        )}
      </div>
      {snap && derived && <InspectorDrawer snap={snap} derived={derived} />}
    </aside>
  );
}

function StatusBar({
  data,
  viewMode,
  agentCount,
  envCount,
}: {
  data: SessionData;
  viewMode: ViewMode;
  agentCount: number;
  envCount: number;
}) {
  if (viewMode === 'library') {
    return (
      <footer className="statusbar num">
        <span>◇ Templates Library</span>
        <span>{agentCount} {agentCount === 1 ? 'agent' : 'agents'}</span>
        <span>{envCount} {envCount === 1 ? 'environment' : 'environments'}</span>
        <span className="grow" />
        <span>Esc return · ⌘N new session</span>
      </footer>
    );
  }
  if (viewMode === 'draft') {
    return (
      <footer className="statusbar num">
        <span>+ Draft Session</span>
        <span>pair 1 Agent × 1 Environment</span>
        <span className="grow" />
        <span>⌘↵ create & send · ⌘L templates</span>
      </footer>
    );
  }
  const { snap, streamState } = data;
  if (!snap) return <footer className="statusbar"><span className="muted">{data.loading ? 'Loading…' : 'No session'}</span></footer>;
  const bands = snap.connection_bands;
  const last = bands[bands.length - 1];
  const state = last?.state ?? (streamState === 'open' ? 'live' : streamState);
  const cls = state === 'live' ? 'good' : state === 'disconnected' ? 'bad' : 'warn';
  const backfills = bands.filter((b) => b.state === 'catching_up').length;
  return (
    <footer className="statusbar num">
      <span><span className={`dot ${cls}`} /> {state}</span>
      <span>stream {streamState}</span>
      <span>ready {fmtMs(readyLatency(bands))}</span>
      <span>{snap.events.length} events</span>
      <span>{snap.frames.length} frames</span>
      <span>{backfills} backfill bands</span>
      <span>seq {snap.last_seq}</span>
      <span className="grow" />
      <span>phase {phaseOf(snap)}</span>
    </footer>
  );
}

/* ---------- app ---------- */

export function App() {
  const focus = useFocusState();
  const theme = useTheme();
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [envs, setEnvs] = useState<EnvironmentRecord[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('session');
  const [prevView, setPrevView] = useState<'session' | 'draft'>('session');
  const [draft, setDraft] = useState<DraftSpec | null>(null);
  const [filter, setFilter] = useState('');
  const [bootErr, setBootErr] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(true);
  const [scopeExpanded, setScopeExpanded] = useState(false);
  const [scopeW, setScopeW] = useState(() => Math.round(Math.min(640, Math.max(380, window.innerWidth * 0.42))));
  const data = useSessionData(selected);
  const { clear } = focus;

  const loadSessions = useCallback(async () => {
    const r = await api.sessions();
    setSessions(r.items);
    return r.items;
  }, []);
  const loadCatalog = useCallback(() => {
    api.agents().then((r) => setAgents(r.items), () => setAgents([]));
    api.environments().then((r) => setEnvs(r.items), () => setEnvs([]));
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const [st, items] = await Promise.all([api.status(), loadSessions()]);
        setStatus(st);
        setSelected((cur) => cur ?? (items.some((s) => s.id === st.demo_session_id) ? st.demo_session_id : items[0]?.id ?? st.demo_session_id));
      } catch (e) {
        setBootErr(errMsg(e));
      }
    })();
    loadCatalog();
  }, [loadSessions, loadCatalog]);

  // Backfill draft selection if templates arrive right after clicking New Session
  useEffect(() => {
    if (!draft) return;
    if ((!draft.agentId && agents.length > 0) || (!draft.envId && envs.length > 0)) {
      const pair = readLastPair(agents, envs);
      setDraft((d) =>
        d
          ? {
              ...d,
              agentId: d.agentId || pair.agentId,
              envId: d.envId || pair.envId,
            }
          : d,
      );
    }
  }, [draft, agents, envs]);

  const selectSession = useCallback(
    (id: string) => {
      clear();
      setSelected(id);
      setViewMode('session');
      setDraft((d) => (d && !d.prompt.trim() && !d.forkOfTitle ? null : d));
    },
    [clear],
  );

  const discardDraft = useCallback(() => {
    setDraft(null);
    setViewMode((v) => (v === 'draft' ? 'session' : v));
  }, []);

  const startDraft = useCallback(
    (overrides?: {
      agentId?: string;
      envId?: string;
      prompt?: string;
      forkOfTitle?: string;
      forkOriginAgentId?: string;
      forkOriginEnvId?: string;
    }) => {
      if (!overrides && draft) {
        setViewMode('draft');
        setScopeExpanded(false);
        return;
      }
      const pair = readLastPair(agents, envs);
      const agentId = overrides?.agentId && agents.some((a) => a.id === overrides.agentId) ? overrides.agentId : overrides?.agentId || pair.agentId;
      const envId = overrides?.envId && envs.some((e) => e.id === overrides.envId) ? overrides.envId : overrides?.envId || pair.envId;
      setDraft({
        agentId,
        envId,
        prompt: overrides?.prompt ?? '',
        forkOfTitle: overrides?.forkOfTitle,
        forkOriginAgentId: overrides?.forkOriginAgentId,
        forkOriginEnvId: overrides?.forkOriginEnvId,
      });
      setViewMode('draft');
      setScopeExpanded(false);
    },
    [agents, envs, draft],
  );

  const toggleLibrary = useCallback(() => {
    setViewMode((cur) => {
      if (cur === 'library') return prevView;
      setPrevView(cur === 'draft' ? 'draft' : 'session');
      setScopeExpanded(false);
      return 'library';
    });
  }, [prevView]);

  const onStatus = (st: StatusResponse) => {
    setStatus(st);
    loadCatalog();
    void loadSessions();
  };

  const onImported = (s: SessionRecord) => {
    void loadSessions();
    selectSession(s.id);
  };

  const onFilterFromLibrary = (q: string) => {
    setFilter(q);
    setViewMode('session');
    if (railCollapsed) setRailCollapsed(false);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key === '\\') {
        e.preventDefault();
        setRailCollapsed((c) => !c);
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        startDraft();
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        toggleLibrary();
      } else if (mod && e.altKey && e.code === 'KeyI') {
        e.preventDefault();
        setScopeOpen((o) => !o);
      } else if (e.key === 'Escape' && !dialog) {
        if (viewMode === 'library') {
          setViewMode(prevView);
          return;
        }
        if (viewMode === 'draft') return;
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag !== 'INPUT' && tag !== 'TEXTAREA') clear();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [clear, dialog, prevView, startDraft, toggleLibrary, viewMode]);

  const startDrag = (e: React.PointerEvent) => {
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = scopeW;
    document.body.classList.add('resizing');
    const move = (m: PointerEvent) => setScopeW(Math.max(340, Math.min(window.innerWidth - 420, w0 + (x0 - m.clientX))));
    const up = () => {
      document.body.classList.remove('resizing');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const session = data.snap?.session ?? sessions.find((s) => s.id === selected);
  const showScope = viewMode === 'session' && scopeOpen;
  const gridCols = useMemo(() => {
    const rail = railCollapsed ? '48px' : '244px';
    if (!showScope || scopeExpanded) return `${rail} 1fr`;
    return `${rail} 1fr ${scopeW}px`;
  }, [railCollapsed, showScope, scopeExpanded, scopeW]);

  return (
    <FocusContext.Provider value={focus}>
      <div className="app">
        <header className="topbar">
          <div className="tl-inset" />
          <button className="icon-btn nodrag" onClick={() => setRailCollapsed((c) => !c)} title="Toggle sidebar (⌘\)">◧</button>
          <span className="brand">Workbench</span>
          <span className="crumb muted">/</span>
          {viewMode === 'library' ? (
            <span className="crumb ell">Templates Library</span>
          ) : viewMode === 'draft' ? (
            <>
              <span className="crumb ell">New Session</span>
              <span className="chip xs">draft</span>
            </>
          ) : (
            <>
              <span className="crumb ell">{session?.title || (session ? shortId(session.id) : '—')}</span>
              {session?.read_only && <span className="chip xs">read-only</span>}
            </>
          )}
          <span className="grow" />
          <button
            className="icon-btn nodrag"
            onClick={theme.cycle}
            title={`Theme: ${theme.pref === 'system' ? `System (${theme.resolved})` : theme.pref} — click to switch`}
            aria-label="Switch color theme"
          >
            {theme.pref === 'system' ? '◐' : theme.pref === 'light' ? '☀' : '☾'}
          </button>
          {viewMode === 'session' && (
            <button className={`icon-btn nodrag${scopeOpen ? ' on' : ''}`} onClick={() => setScopeOpen((o) => !o)} title="Toggle microscope (⌥⌘I)">◨</button>
          )}
        </header>

        {bootErr && (
          <div className="banner bad boot">
            Cannot reach local API: {bootErr}
            <button className="btn-ghost sm" onClick={() => window.location.reload()}>Retry</button>
          </div>
        )}

        <div className="main" style={{ gridTemplateColumns: gridCols }}>
          <LeftRail
            collapsed={railCollapsed}
            onToggle={() => setRailCollapsed((c) => !c)}
            status={status}
            sessions={sessions}
            agents={agents}
            envs={envs}
            selected={selected}
            viewMode={viewMode}
            draft={draft}
            filter={filter}
            onFilterChange={setFilter}
            onSelect={selectSession}
            onNewDraft={() => startDraft()}
            onFocusDraft={() => {
              setViewMode('draft');
              setScopeExpanded(false);
            }}
            onDiscardDraft={discardDraft}
            onToggleLibrary={toggleLibrary}
            openDialog={setDialog}
            onRemoveKey={() => void api.deleteKey().then(onStatus, (e) => setBootErr(errMsg(e)))}
          />

          <div className="center" style={showScope && scopeExpanded ? { display: 'none' } : undefined}>
            {viewMode === 'library' ? (
              <TemplatesView
                agents={agents}
                envs={envs}
                sessions={sessions}
                hasKey={!!status?.has_key}
                onCreateAgent={() => setDialog('agent')}
                onCreateEnv={() => setDialog('env')}
                onNeedKey={() => setDialog('key')}
                onFilterSessions={onFilterFromLibrary}
                onUseInDraft={(pair) => startDraft(pair)}
                onBack={() => setViewMode(prevView)}
              />
            ) : viewMode === 'draft' && draft ? (
              <DraftWorkspace
                draft={draft}
                agents={agents}
                envs={envs}
                hasKey={!!status?.has_key}
                onChange={(patch) => setDraft((d) => (d ? { ...d, ...patch } : d))}
                onCreateAgent={() => setDialog('agent')}
                onCreateEnv={() => setDialog('env')}
                onOpenTemplates={toggleLibrary}
                onNeedKey={() => setDialog('key')}
                onCreatedAndSent={(s) => {
                  setSessions((xs) => [s, ...xs.filter((x) => x.id !== s.id)]);
                  setDraft(null);
                  selectSession(s.id);
                }}
                onEscapeEmpty={discardDraft}
              />
            ) : (
              <Workspace data={data} agents={agents} envs={envs} onFork={startDraft} />
            )}
          </div>

          {showScope && (
            <div className="scope-wrap">
              {!scopeExpanded && <div className="resize-handle" onPointerDown={startDrag} title="Drag to resize" />}
              <Microscope data={data} expanded={scopeExpanded} onExpand={() => setScopeExpanded((x) => !x)} onImported={onImported} />
            </div>
          )}
        </div>

        <StatusBar data={data} viewMode={viewMode} agentCount={agents.length} envCount={envs.length} />

        {dialog === 'key' && <KeyDialog onClose={() => setDialog(null)} onStatus={onStatus} />}
        {dialog === 'agent' && (
          <AgentDialog
            onClose={() => setDialog(null)}
            onCreated={(a) => {
              setAgents((xs) => [a, ...xs]);
              setDraft((d) => (d ? { ...d, agentId: a.id } : d));
            }}
          />
        )}
        {dialog === 'env' && (
          <EnvDialog
            onClose={() => setDialog(null)}
            onCreated={(x) => {
              setEnvs((xs) => [x, ...xs]);
              setDraft((d) => (d ? { ...d, envId: x.id } : d));
            }}
          />
        )}
      </div>
    </FocusContext.Provider>
  );
}
