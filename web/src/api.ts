import type { AgentActivityItem, JobStreamEvent } from './types';

const TOKEN_KEY = 'artex_fleet_panel_token';
const CACHE_STORAGE_PREFIX = 'artex_fleet_api_cache_v1:';
const CACHE_MAX_AGE_MS = 10 * 60 * 1000;
const CACHE_MAX_BYTES = 350_000;
const MEMORY_FRESH_TTL_MS = 2500;

interface CachedApiEntry {
  data: unknown;
  ts: number;
  freshUntil: number;
}

const memoryCache = new Map<string, CachedApiEntry>();
const inFlightGets = new Map<string, Promise<unknown>>();

function shouldPersistInSession(url: string): boolean {
  const lower = url.toLowerCase();
  if (
    lower.includes('/api/panel-auth') ||
    lower.includes('/password') ||
    lower.includes('/sso-session') ||
    lower.includes('/reveal') ||
    lower.includes('/stream') ||
    lower.includes('/export') ||
    lower.includes('/download')
  ) {
    return false;
  }
  return true;
}

function writeSessionCache(url: string, data: unknown, ts: number): void {
  if (!shouldPersistInSession(url)) return;
  try {
    const serialized = JSON.stringify({ ts, data });
    if (serialized.length > CACHE_MAX_BYTES) return;
    window.sessionStorage.setItem(CACHE_STORAGE_PREFIX + url, serialized);
  } catch {
    try {
      const keys: string[] = [];
      for (let i = 0; i < window.sessionStorage.length; i++) {
        const k = window.sessionStorage.key(i);
        if (k && k.startsWith(CACHE_STORAGE_PREFIX)) keys.push(k);
      }
      for (const k of keys.slice(0, Math.max(4, Math.ceil(keys.length / 2)))) {
        window.sessionStorage.removeItem(k);
      }
    } catch {
      // ignore
    }
  }
}

export function readApiCache<T>(url: string): T | null {
  const mem = memoryCache.get(url);
  if (mem && Date.now() - mem.ts <= CACHE_MAX_AGE_MS) {
    return mem.data as T;
  }
  if (!shouldPersistInSession(url)) return null;
  try {
    const raw = window.sessionStorage.getItem(CACHE_STORAGE_PREFIX + url);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { ts?: number; data?: unknown };
    if (!parsed || typeof parsed.ts !== 'number') return null;
    if (Date.now() - parsed.ts > CACHE_MAX_AGE_MS) {
      window.sessionStorage.removeItem(CACHE_STORAGE_PREFIX + url);
      return null;
    }
    memoryCache.set(url, { data: parsed.data, ts: parsed.ts, freshUntil: 0 });
    return parsed.data as T;
  } catch {
    return null;
  }
}

export function invalidateApiCache(prefix?: string): void {
  for (const [k, entry] of memoryCache.entries()) {
    if (!prefix || k.startsWith(prefix)) {
      entry.freshUntil = 0;
    }
  }
  if (prefix) {
    try {
      for (let i = window.sessionStorage.length - 1; i >= 0; i--) {
        const k = window.sessionStorage.key(i);
        if (k && k.startsWith(CACHE_STORAGE_PREFIX + prefix)) {
          window.sessionStorage.removeItem(k);
        }
      }
    } catch {
      // ignore
    }
  }
}

export function clearAllApiCache(): void {
  memoryCache.clear();
  inFlightGets.clear();
  try {
    for (let i = window.sessionStorage.length - 1; i >= 0; i--) {
      const k = window.sessionStorage.key(i);
      if (k && k.startsWith(CACHE_STORAGE_PREFIX)) {
        window.sessionStorage.removeItem(k);
      }
    }
  } catch {
    // ignore
  }
}

export function getPanelToken(): string {
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function setPanelToken(tok: string): void {
  if (tok) localStorage.setItem(TOKEN_KEY, tok);
  else {
    localStorage.removeItem(TOKEN_KEY);
    clearAllApiCache();
  }
}

let unauthorizedHandler: (() => void) | null = null;
export function onUnauthorized(fn: () => void): void {
  unauthorizedHandler = fn;
}

export async function apiFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method || 'GET').toUpperCase();
  const isGet = method === 'GET';
  const bypassCache = init.cache === 'no-store' || init.cache === 'reload';

  if (isGet && !bypassCache) {
    const cached = memoryCache.get(url);
    if (cached && Date.now() < cached.freshUntil) {
      return cached.data as T;
    }
    const existing = inFlightGets.get(url);
    if (existing) {
      return existing as Promise<T>;
    }
  }

  const runFetch = async (): Promise<T> => {
    const headers = new Headers(init.headers);
    headers.set('X-Fleet-API', '1');
    const tok = getPanelToken();
    if (tok) {
      headers.set('Authorization', `Bearer ${tok}`);
    }
    if (typeof init.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const res = await fetch(url, { ...init, headers });
    if (res.status === 401) {
      clearAllApiCache();
      unauthorizedHandler?.();
    }

    const text = await res.text();
    let data: unknown = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { error: text };
      }
    }

    if (!res.ok) {
      const errMsg = (data as { error?: string })?.error || `请求失败 (${res.status})`;
      throw new Error(errMsg);
    }

    if (isGet) {
      const now = Date.now();
      memoryCache.set(url, { data, ts: now, freshUntil: now + MEMORY_FRESH_TTL_MS });
      writeSessionCache(url, data, now);
    } else {
      invalidateApiCache();
    }
    return data as T;
  };

  if (isGet && !bypassCache) {
    const p = runFetch().finally(() => {
      inFlightGets.delete(url);
    });
    inFlightGets.set(url, p);
    return p;
  }

  return runFetch();
}

export async function apiUploadRawFile<T>(url: string, file: File): Promise<T> {
  const headers = new Headers({
    'Content-Type': 'application/octet-stream',
    'X-Fleet-API': '1',
    'X-File-Name': encodeURIComponent(file.name),
    'X-File-Mime': file.type || 'application/octet-stream',
  });
  const tok = getPanelToken();
  if (tok) {
    headers.set('Authorization', `Bearer ${tok}`);
  }

  const buf = await file.arrayBuffer();
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: buf,
  });
  if (res.status === 401) {
    clearAllApiCache();
    unauthorizedHandler?.();
  }
  const text = await res.text();
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!res.ok) {
    const errMsg = (data as { error?: string })?.error || `上传失败 (${res.status})`;
    throw new Error(errMsg);
  }
  invalidateApiCache();
  return data as T;
}

export function apiUploadStreamFile<T>(
  url: string,
  file: File,
  onProgress?: (pct: number) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Fleet-API', '1');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    const tok = getPanelToken();
    if (tok) {
      xhr.setRequestHeader('Authorization', `Bearer ${tok}`);
    }
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress?.(Math.min(100, Math.round((ev.loaded * 100) / ev.total)));
      }
    };
    xhr.onload = () => {
      if (xhr.status === 401) {
        clearAllApiCache();
        unauthorizedHandler?.();
      }
      let data: unknown = {};
      if (xhr.responseText) {
        try {
          data = JSON.parse(xhr.responseText);
        } catch {
          data = { error: xhr.responseText };
        }
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error((data as { error?: string })?.error || `上传失败 (${xhr.status})`));
        return;
      }
      invalidateApiCache();
      resolve(data as T);
    };
    xhr.onerror = () => reject(new Error('网络中断，文件上传失败'));
    xhr.onabort = () => reject(new Error('文件上传已取消'));
    xhr.send(file);
  });
}

export function openNodeSessionStream(
  nodeId: string,
  taskId: string,
  since: number,
  onActivity: (act: AgentActivityItem) => void,
  onError?: () => void,
): () => void {
  const url = withTokenQuery(
    `/api/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(taskId)}/sessions/stream?since=${since}`,
  );
  const es = new EventSource(url);
  es.onmessage = (msg) => {
    try {
      const parsed = JSON.parse(msg.data) as AgentActivityItem;
      onActivity(parsed);
    } catch {
      // ignore parse errors
    }
  };
  es.onerror = () => {
    onError?.();
  };
  return () => es.close();
}

export function openJobStream(
  jobId: string,
  onEvent: (ev: JobStreamEvent) => void,
  onError?: () => void,
): () => void {
  const tok = getPanelToken();
  const qs = tok ? `?token=${encodeURIComponent(tok)}` : '';
  const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/stream${qs}`);

  es.onmessage = (msg) => {
    try {
      const parsed = JSON.parse(msg.data) as JobStreamEvent;
      onEvent(parsed);
    } catch {
      // ignore
    }
  };

  es.onerror = () => {
    onError?.();
  };

  return () => es.close();
}

export function withTokenQuery(url: string): string {
  const tok = getPanelToken();
  if (!tok) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}token=${encodeURIComponent(tok)}`;
}
