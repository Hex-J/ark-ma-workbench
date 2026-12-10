import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, errMsg, saveFile } from './api';
import { fmtBytes, shortId } from './model';
import { Modal } from './ui';
import type { ExportArchive, FileRecord, PendingAction, SessionRecord, SessionSnapshot } from './types';

/* ---------- pending actions ---------- */

function ApprovalCard({ sessionId, a, readOnly, onDone }: { sessionId: string; a: PendingAction; readOnly: boolean; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const resolve = async (allow: boolean) => {
    setBusy(true);
    setErr(null);
    try {
      await api.resolveAction(sessionId, a.call_id, allow ? { result: 'allow' } : reason.trim() ? { result: 'deny', deny_message: reason.trim() } : { result: 'deny' });
      onDone();
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card">
      <div className="card-head">
        <span className="chip xs warn">needs approval</span>
        <span className="mono strong">{a.name}</span>
        <span className="grow" />
        <span className="mono muted xs">{shortId(a.call_id)}</span>
      </div>
      <pre className="mono code">{JSON.stringify(a.input, null, 2)}</pre>
      <input className="input" placeholder="Deny reason (optional)" value={reason} onChange={(e) => setReason(e.target.value)} disabled={readOnly || busy} />
      {err && <div className="banner bad">{err}</div>}
      <div className="card-foot">
        <button className="btn-danger" disabled={readOnly || busy} onClick={() => void resolve(false)}>
          Deny
        </button>
        <button className="btn-primary" disabled={readOnly || busy} onClick={() => void resolve(true)}>
          Allow
        </button>
      </div>
    </div>
  );
}

function CustomToolComposer({ sessionId, a, readOnly, onDone }: { sessionId: string; a: PendingAction; readOnly: boolean; onDone: () => void }) {
  const [text, setText] = useState('{\n  "ok": true\n}');
  const [isError, setIsError] = useState(false);
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const parsed = useMemo((): { ok: true; content: string } | { ok: false; msg: string } => {
    try {
      const v: unknown = JSON.parse(text);
      return { ok: true, content: typeof v === 'string' ? v : JSON.stringify(v) };
    } catch (e) {
      return { ok: false, msg: e instanceof Error ? e.message : 'Invalid JSON' };
    }
  }, [text]);
  const body = parsed.ok ? { content: parsed.content, ...(isError ? { is_error: true } : {}) } : null;
  const send = async () => {
    if (!body) return;
    setBusy(true);
    setErr(null);
    try {
      await api.resolveAction(sessionId, a.call_id, body);
      onDone();
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card">
      <div className="card-head">
        <span className="chip xs warn">custom tool</span>
        <span className="mono strong">{a.name}</span>
        <span className="grow" />
        <span className="mono muted xs">{shortId(a.call_id)}</span>
      </div>
      <div className="muted xs">Input</div>
      <pre className="mono code">{JSON.stringify(a.input, null, 2)}</pre>
      <div className="muted xs">Result (JSON — strings are sent verbatim, other values serialized)</div>
      <textarea className={`input mono editor${parsed.ok ? '' : ' invalid'}`} rows={6} value={text} onChange={(e) => setText(e.target.value)} disabled={readOnly || busy} spellCheck={false} />
      <div className={`xs ${parsed.ok ? 'ok-ink' : 'err-ink'}`}>{parsed.ok ? '✓ valid JSON' : `✕ ${parsed.msg}`}</div>
      <label className="check">
        <input type="checkbox" checked={isError} onChange={(e) => setIsError(e.target.checked)} disabled={readOnly || busy} /> is_error
      </label>
      <button className="disclosure" onClick={() => setPreview(!preview)}>
        {preview ? '▾' : '▸'} Will send
      </button>
      {preview && <pre className="mono code">{body ? JSON.stringify(body, null, 2) : '— fix JSON first —'}</pre>}
      {err && <div className="banner bad">{err}</div>}
      <div className="card-foot">
        <button className="btn-primary" disabled={readOnly || busy || !body} onClick={() => void send()}>
          Send result
        </button>
      </div>
    </div>
  );
}

/* ---------- artifacts ---------- */

function ArtifactList({ sessionId, refreshKey }: { sessionId: string; refreshKey: number }) {
  const [files, setFiles] = useState<FileRecord[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ id: string; text: string; truncated: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => {
    api
      .files(sessionId)
      .then((r) => (setFiles(r.items), setErr(null)))
      .catch((e) => setErr(errMsg(e)));
  }, [sessionId]);
  useEffect(load, [load, refreshKey]);

  const open = async (f: FileRecord) => {
    if (preview?.id === f.id) return setPreview(null);
    setBusy(f.id);
    try {
      const buf = await api.fileContent(sessionId, f.id);
      const max = 256 * 1024;
      const text = new TextDecoder('utf-8', { fatal: false }).decode(buf.slice(0, max));
      setPreview({ id: f.id, text, truncated: buf.byteLength > max });
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(null);
    }
  };
  const save = async (f: FileRecord) => {
    setBusy(f.id);
    try {
      const buf = await api.fileContent(sessionId, f.id);
      await saveFile(f.filename || f.id, buf, f.mime_type || 'application/octet-stream');
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="act-section">
      <div className="pane-bar">
        <span className="lane-title">Artifacts</span>
        <span className="muted xs num">{files?.length ?? '…'}</span>
        <span className="grow" />
        <button className="btn-ghost sm" onClick={load}>
          ↻
        </button>
      </div>
      {err && <div className="banner bad">{err}</div>}
      {files?.length === 0 && <div className="empty">No files produced in this session.</div>}
      {files?.map((f) => (
        <div key={f.id} className="artifact">
          <div className="artifact-row">
            <span className="mono strong ell">{f.filename || f.id}</span>
            <span className="muted xs num">{fmtBytes(f.bytes)}</span>
            <span className="muted xs">{f.mime_type ?? ''}</span>
            <span className="grow" />
            <button className="btn-ghost sm" disabled={busy === f.id} onClick={() => void open(f)}>
              {preview?.id === f.id ? 'Hide' : 'Preview'}
            </button>
            <button className="btn-ghost sm" disabled={busy === f.id} onClick={() => void save(f)}>
              Save
            </button>
          </div>
          {f.description && <div className="muted xs">{f.description}</div>}
          {preview?.id === f.id && (
            <div className="file-preview mono">
              {preview.text.split('\n').map((line, i) => (
                <div key={i} className="fl">
                  <span className="ln num">{i + 1}</span>
                  <span className="lt">{line || ' '}</span>
                </div>
              ))}
              {preview.truncated && <div className="muted xs">… truncated at 256 KB — use Save for the full file.</div>}
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

/* ---------- bundle export / import ---------- */

function ExportDialog({ session, onClose }: { session: SessionRecord; onClose: () => void }) {
  const [archive, setArchive] = useState<ExportArchive | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  useEffect(() => {
    api.exportSession(session.id).then(setArchive, (e) => setErr(errMsg(e)));
  }, [session.id]);
  const json = useMemo(() => (archive ? JSON.stringify(archive, null, 2) : ''), [archive]);
  const redactions = archive ? Object.entries(archive.redaction_summary ?? {}) : [];
  const totalRedacted = redactions.reduce((a, [, n]) => a + n, 0);
  const save = async () => {
    const name = `session-${session.id}.json`;
    const ok = await saveFile(name, json);
    setSaved(ok ? `Saved ${name}` : 'Save cancelled');
  };
  return (
    <Modal
      title="Export session bundle"
      onClose={onClose}
      footer={
        <>
          <span className="muted xs">{saved ?? (archive ? `${fmtBytes(json.length)} · version ${archive.version}` : '')}</span>
          <span className="grow" />
          <button className="btn-ghost" onClick={onClose}>
            Close
          </button>
          <button className="btn-primary" disabled={!archive} onClick={() => void save()}>
            Save bundle…
          </button>
        </>
      }
    >
      {err && <div className="banner bad">{err}</div>}
      {!archive && !err && <div className="empty">Preparing sanitized archive…</div>}
      {archive && (
        <>
          <p className="muted">The bundle is sanitized server-side. Review what was redacted before saving.</p>
          <table className="kv mono num">
            <tbody>
              <tr><td>events</td><td>{archive.events?.length ?? 0}</td></tr>
              <tr><td>frames</td><td>{archive.frames?.length ?? 0}</td></tr>
            </tbody>
          </table>
          <div className="lane-title">Redaction summary · {totalRedacted} total</div>
          {redactions.length === 0 ? (
            <div className="empty xs">Nothing needed redaction.</div>
          ) : (
            <table className="kv mono num">
              <tbody>
                {redactions.map(([k, n]) => (
                  <tr key={k}>
                    <td>{k}</td>
                    <td>{n}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </Modal>
  );
}

export function ActionsTab({ snap, refresh, onImported }: { snap: SessionSnapshot; refresh: () => void; onImported: (s: SessionRecord) => void }) {
  const [exporting, setExporting] = useState(false);
  const [importMsg, setImportMsg] = useState<{ ok: boolean; msg: string } | null>(null);
  const [filesKey, setFilesKey] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const ro = snap.session.read_only;
  const done = () => {
    refresh();
    setFilesKey((k) => k + 1);
  };
  const onFile = async (f: File | undefined) => {
    if (!f) return;
    try {
      const archive: unknown = JSON.parse(await f.text());
      const s = await api.importSession(archive);
      setImportMsg({ ok: true, msg: `Imported "${s.title || s.id}" (read-only).` });
      onImported(s);
    } catch (e) {
      setImportMsg({ ok: false, msg: e instanceof SyntaxError ? `Not valid JSON: ${e.message}` : errMsg(e) });
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <div className="tab-scroll actions">
      <section className="act-section">
        <div className="pane-bar">
          <span className="lane-title">Pending actions</span>
          <span className="muted xs num">{snap.pending_actions.length}</span>
        </div>
        {snap.pending_actions.length === 0 && <div className="empty">Nothing waiting on you.</div>}
        {ro && snap.pending_actions.length > 0 && <div className="banner warn">Read-only session — actions are shown for reference and cannot be resolved.</div>}
        {snap.pending_actions.map((a) =>
          a.answer_type === 'user.tool_confirmation' ? (
            <ApprovalCard key={a.call_id} sessionId={snap.session.id} a={a} readOnly={ro} onDone={done} />
          ) : (
            <CustomToolComposer key={a.call_id} sessionId={snap.session.id} a={a} readOnly={ro} onDone={done} />
          ),
        )}
      </section>

      <ArtifactList sessionId={snap.session.id} refreshKey={filesKey} />

      <section className="act-section">
        <div className="pane-bar">
          <span className="lane-title">Bundle</span>
        </div>
        <div className="bundle-row">
          <button className="btn-ghost" onClick={() => setExporting(true)}>
            Export bundle…
          </button>
          <button className="btn-ghost" onClick={() => fileRef.current?.click()}>
            Import JSON bundle…
          </button>
          <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => void onFile(e.target.files?.[0])} />
        </div>
        {importMsg && <div className={`banner ${importMsg.ok ? 'good' : 'bad'}`}>{importMsg.msg}</div>}
      </section>
      {exporting && <ExportDialog session={snap.session} onClose={() => setExporting(false)} />}
    </div>
  );
}
