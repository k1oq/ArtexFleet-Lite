import type { AgentActivityItem, JobStreamEvent } from './types';

const TOKEN_KEY = 'artex_fleet_panel_token';

export function getPanelToken(): string {
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function setPanelToken(tok: string): void {
  if (tok) localStorage.setItem(TOKEN_KEY, tok);
  else localStorage.removeItem(TOKEN_KEY);
}

let unauthorizedHandler: (() => void) | null = null;
export function onUnauthorized(fn: () => void): void {
  unauthorizedHandler = fn;
}

export async function apiFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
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
  return data as T;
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
