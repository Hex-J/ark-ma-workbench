import type {
  AgentRecord,
  Boot,
  EnvironmentRecord,
  ExportArchive,
  FileRecord,
  SessionEvent,
  SessionRecord,
  SessionSnapshot,
  StatusResponse,
} from './types';

let boot: Boot = { apiBase: '', token: '', shell: 'browser' };

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Resolve apiBase + token from Electron bridge or browser URL, strip token from URL bar. */
export async function bootstrap(): Promise<Boot> {
  if (window.arkBridge) {
    const b = await window.arkBridge.getBootstrap();
    boot = { apiBase: b.apiBase.replace(/\/+$/, ''), token: b.token, shell: 'electron' };
  } else {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get('token');
    const token = fromUrl || sessionStorage.getItem('wb_token') || '';
    if (token) sessionStorage.setItem('wb_token', token);
    if (params.has('token')) {
      params.delete('token');
      const qs = params.toString();
      const cleanUrl = window.location.pathname + (qs ? `?${qs}` : '') + window.location.hash;
      window.history.replaceState({}, '', cleanUrl);
    }
    const envBase = import.meta.env.VITE_API_BASE as string | undefined;
    boot = { apiBase: (envBase || window.location.origin).replace(/\/+$/, ''), token, shell: 'browser' };
  }
  document.documentElement.dataset.shell = boot.shell;
  return boot;
}

export const getBoot = (): Boot => boot;

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const h: Record<string, string> = { ...extra };
  if (boot.token) h.Authorization = `Bearer ${boot.token}`;
  return h;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${boot.apiBase}${path}`, {
    method,
    headers: authHeaders(body !== undefined ? { 'Content-Type': 'application/json' } : undefined),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const text = await res.text();
      if (text) {
        try {
          const j = JSON.parse(text) as { error?: { message?: string } | string; detail?: string; message?: string };
          const e = j.error;
          msg = (typeof e === 'string' ? e : e?.message) || j.detail || j.message || text;
        } catch {
          msg = text.slice(0, 400);
        }
      }
    } catch {
      /* ignore body read errors */
    }
    throw new ApiError(res.status, msg);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

const enc = encodeURIComponent;

export const api = {
  status: () => request<StatusResponse>('GET', '/v1/status'),
  setKey: (key: string, remember: boolean) => request<StatusResponse>('POST', '/v1/auth/key', { key, remember }),
  deleteKey: () => request<StatusResponse>('DELETE', '/v1/auth/key'),

  agents: () => request<{ items: AgentRecord[] }>('GET', '/v1/agents'),
  createAgent: (body: { name: string; model: { id: string }; system?: string; tools?: Array<{ type: string }> }) =>
    request<AgentRecord>('POST', '/v1/agents', body),

  environments: () => request<{ items: EnvironmentRecord[] }>('GET', '/v1/environments'),
  createEnvironment: (body: { name: string; config: { type: 'cloud'; networking: { type: 'unrestricted' | 'none' } } }) =>
    request<EnvironmentRecord>('POST', '/v1/environments', body),

  sessions: () => request<{ items: SessionRecord[] }>('GET', '/v1/sessions'),
  createSession: (body: { agent: string; environment_id: string; title?: string }) =>
    request<SessionRecord>('POST', '/v1/sessions', body),
  importSession: (archive: unknown) => request<SessionRecord>('POST', '/v1/sessions/import', archive),
  snapshot: (id: string) => request<SessionSnapshot>('GET', `/v1/sessions/${enc(id)}/snapshot`),
  sendMessage: (id: string, text: string) =>
    request<{ event: SessionEvent }>('POST', `/v1/sessions/${enc(id)}/messages`, { text }),
  resolveAction: (
    id: string,
    callId: string,
    body: { result: 'allow' } | { result: 'deny'; deny_message?: string } | { content: string; is_error?: boolean },
  ) => request<unknown>('POST', `/v1/sessions/${enc(id)}/actions/${enc(callId)}/resolve`, body),
  files: (id: string) => request<{ items: FileRecord[] }>('GET', `/v1/sessions/${enc(id)}/files`),
  exportSession: (id: string) => request<ExportArchive>('GET', `/v1/sessions/${enc(id)}/export`),

  async fileContent(id: string, fileId: string): Promise<ArrayBuffer> {
    const res = await fetch(`${boot.apiBase}/v1/sessions/${enc(id)}/files/${enc(fileId)}/content`, {
      headers: authHeaders(),
    });
    if (!res.ok) throw new ApiError(res.status, `${res.status} ${res.statusText}`);
    return res.arrayBuffer();
  },

  streamUrl: (id: string, afterSeq: number) =>
    `${boot.apiBase}/v1/sessions/${enc(id)}/stream?after_seq=${afterSeq}&token=${enc(boot.token)}`,
};

/** Save via Electron bridge when present, else a browser Blob download. */
export async function saveFile(filename: string, content: string | ArrayBuffer, mime = 'application/json'): Promise<boolean> {
  if (window.arkBridge) {
    const text = typeof content === 'string' ? content : new TextDecoder().decode(content);
    const r = await window.arkBridge.saveExportFile(filename, text);
    return r.saved;
  }
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return true;
}

export function errMsg(e: unknown): string {
  if (e instanceof ApiError) return e.status === 504 ? `504 Gateway Timeout — ${e.message}` : e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}
