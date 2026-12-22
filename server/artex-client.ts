import type { FleetDB } from './db.js';
import type { TunnelManager } from './tunnel.js';
import type {
  AssetInterceptRuleInput,
  DirectProbeResult,
  LLMTemplatePublic,
  NodePublic,
  SystemDiskGCRequest,
  SystemDiskGCResponse,
  SystemDiskResponse,
  TaskLLMRecordItem,
  TaskModelTokenStat,
} from './types.js';

export interface NormalizedArtexUrl {
  ok: true;
  url: string;
  parsed: URL;
  basePath: string;
  host: string;
  port: number;
}

export interface GuardAutoAllowStatus {
  supported: boolean;
  enabled: boolean;
  expires_at: number;
  remaining_seconds: number;
}

export interface RemoteKBEntry {
  id: number;
  code: string;
  title: string;
  component: string;
  category: string;
  polarity: 'positive' | 'context' | 'negative';
  kind: string;
  severity: string;
  tags: string[];
  cve: string;
  summary: string;
  usage: string;
  content: string;
  verified: boolean;
  hit_count: number;
  source: string;
  created_at?: string;
  updated_at?: string;
}

export interface SaveRemoteKBEntryPayload {
  code?: string;
  title: string;
  component?: string;
  category?: string;
  polarity?: 'positive' | 'context' | 'negative';
  kind?: string;
  severity?: string;
  tags?: string[];
  cve?: string;
  summary?: string;
  usage?: string;
  content?: string;
  verified?: boolean;
  source?: string;
}

export interface ArtexLicenseStatus {
  supported: boolean;
  active: boolean;
  licensee?: string;
  expires_at?: string;
  raw?: Record<string, unknown>;
}

/** Normalize direct ARTEX URLs while preserving reverse-proxy path prefixes such as /artex-gate. */
export function normalizeArtexBaseUrl(
  rawUrl: string,
): NormalizedArtexUrl | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL((rawUrl || '').trim());
  } catch {
    return {
      ok: false,
      error: 'URL 格式无效，请输入完整 http:// 或 https:// 地址',
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: '仅支持 http:// 或 https:// 协议',
    };
  }

  let basePath = (parsed.pathname || '').replace(/\/+$/, '');
  basePath = basePath
    .replace(/\/(?:function|system|dashboard|chat|login|setup|api)(?:\/.*)?$/i, '')
    .replace(/\/+$/, '');
  if (basePath === '/') {
    basePath = '';
  }

  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  return {
    ok: true,
    url: `${parsed.origin}${basePath}`,
    parsed,
    basePath,
    host: parsed.hostname,
    port,
  };
}

interface GateCookieTarget {
  origin: string;
  cookie: string;
}

const gateModeByNormalizedUrl = new Map<string, GateCookieTarget>();

function extractSingleSegmentGate(norm: NormalizedArtexUrl): GateCookieTarget | null {
  const m = /^\/([a-zA-Z0-9_-]+)$/.exec(norm.basePath || '');
  if (!m) return null;
  return {
    origin: norm.parsed.origin,
    cookie: `artex_gate=${m[1]}`,
  };
}

export async function probeDirectArtexUrl(
  rawUrl: string,
  password?: string,
): Promise<DirectProbeResult> {
  const norm = normalizeArtexBaseUrl(rawUrl);
  if (!norm.ok) {
    return {
      ok: false,
      normalized_url: '',
      host: '',
      port: 0,
      version: '',
      initialized: false,
      auth_ok: false,
      tasks_count: 0,
      error: norm.error,
    };
  }

  const normalizedUrl = norm.url;
  const host = norm.host;
  const port = norm.port;
  let apiBase = normalizedUrl;
  let gateHeaders: Record<string, string> = {};

  try {
    let hRes = await fetch(`${apiBase}/api/health`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!hRes.ok && hRes.status === 404) {
      const gate = extractSingleSegmentGate(norm);
      if (gate) {
        const fallbackRes = await fetch(`${gate.origin}/api/health`, {
          headers: { Cookie: gate.cookie },
          signal: AbortSignal.timeout(10_000),
        }).catch(() => null);
        if (fallbackRes && fallbackRes.ok) {
          hRes = fallbackRes;
          apiBase = gate.origin;
          gateHeaders = { Cookie: gate.cookie };
          gateModeByNormalizedUrl.set(normalizedUrl, gate);
        }
      }
    }
    if (!hRes.ok) {
      return {
        ok: false,
        normalized_url: normalizedUrl,
        host,
        port,
        version: '',
        initialized: false,
        auth_ok: false,
        tasks_count: 0,
        error: `/api/health 返回 HTTP ${hRes.status}`,
      };
    }
    const hJson = (await hRes.json().catch(() => ({}))) as { ok?: boolean; version?: string };
    if (!hJson.ok) {
      return {
        ok: false,
        normalized_url: normalizedUrl,
        host,
        port,
        version: '',
        initialized: false,
        auth_ok: false,
        tasks_count: 0,
        error: '/api/health 响应缺少 ok=true',
      };
    }

    let initialized = false;
    try {
      const stRes = await fetch(`${apiBase}/api/auth/status`, {
        headers: gateHeaders,
        signal: AbortSignal.timeout(8000),
      });
      if (stRes.ok) {
        const stJson = (await stRes.json().catch(() => ({}))) as { initialized?: boolean };
        initialized = Boolean(stJson.initialized);
      }
    } catch {
      // ignore optional status probe error
    }

    let version = typeof hJson.version === 'string' ? hJson.version : '';
    let authOk = false;
    let tasksCount = 0;

    if (password && password.trim() !== '') {
      const loginRes = await fetch(`${apiBase}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...gateHeaders },
        body: JSON.stringify({ username: 'ARTEX', password }),
        signal: AbortSignal.timeout(10_000),
      });
      const loginJson = (await loginRes.json().catch(() => ({}))) as {
        token?: string;
        error?: string;
      };
      if (!loginRes.ok || !loginJson.token) {
        return {
          ok: false,
          normalized_url: normalizedUrl,
          host,
          port,
          version,
          initialized,
          auth_ok: false,
          tasks_count: 0,
          error: `ARTEX 登录校验失败 (${loginRes.status}): ${loginJson.error || '请检查管理员密码'}`,
        };
      }
      authOk = true;
      initialized = true;

      const [authedHealth, tasksRes] = await Promise.allSettled([
        fetch(`${apiBase}/api/health`, {
          headers: { Authorization: `Bearer ${loginJson.token}`, ...gateHeaders },
          signal: AbortSignal.timeout(8000),
        }),
        fetch(`${apiBase}/api/tasks`, {
          headers: { Authorization: `Bearer ${loginJson.token}`, ...gateHeaders },
          signal: AbortSignal.timeout(10_000),
        }),
      ]);

      if (authedHealth.status === 'fulfilled' && authedHealth.value.ok) {
        const ah = (await authedHealth.value.json().catch(() => ({}))) as { version?: string };
        if (typeof ah.version === 'string' && ah.version) version = ah.version;
      }
      if (tasksRes.status === 'fulfilled' && tasksRes.value.ok) {
        const tj = (await tasksRes.value.json().catch(() => ({}))) as
          | unknown[]
          | { tasks?: unknown[]; items?: unknown[] };
        if (Array.isArray(tj)) {
          tasksCount = tj.length;
        } else if (Array.isArray(tj.tasks)) {
          tasksCount = tj.tasks.length;
        } else if (Array.isArray(tj.items)) {
          tasksCount = tj.items.length;
        }
      }
    }

    return {
      ok: true,
      normalized_url: normalizedUrl,
      host,
      port,
      version,
      initialized,
      auth_ok: authOk,
      tasks_count: tasksCount,
      error: '',
    };
  } catch (err) {
    return {
      ok: false,
      normalized_url: normalizedUrl,
      host,
      port,
      version: '',
      initialized: false,
      auth_ok: false,
      tasks_count: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface ArtexProfileDTO {
  id: number | string;
  name: string;
  format: string;
  base_url?: string;
  proxy?: string;
  model: string;
  is_default?: boolean;
  priority?: number;
  streaming?: boolean;
  context_window_k?: number;
  max_tokens?: number;
}

export function buildSaveLLMProfilePayload(
  template: LLMTemplatePublic & { api_key: string },
  existingId?: number | string,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    name: template.name,
    format: template.format,
    base_url: template.base_url,
    proxy: template.proxy,
    model: template.model,
    api_key: template.api_key,
    is_default: template.is_default,
    priority: template.priority,
    streaming: template.streaming,
    context_window_k: template.context_window_k,
    max_tokens: template.max_tokens,
  };
  if (existingId !== undefined && existingId !== null && String(existingId).trim() !== '') {
    const numericId = typeof existingId === 'number' ? existingId : Number(String(existingId).trim());
    if (Number.isSafeInteger(numericId) && numericId > 0) {
      payload.id = numericId;
    }
  }
  return payload;
}

export class ArtexClient {
  private readonly db: FleetDB;
  private readonly tunnels: TunnelManager;
  private readonly pendingJwt = new Map<string, Promise<string>>();
  private readonly verifiedJwtCache = new Map<string, { token: string; verifiedAt: number }>();

  constructor(db: FleetDB, tunnels: TunnelManager) {
    this.db = db;
    this.tunnels = tunnels;
  }

  async resolveBaseUrl(node: NodePublic): Promise<string> {
    if (node.access_mode === 'direct') {
      const explicit = (node.artex_url || '').trim().replace(/\/+$/, '');
      if (explicit) return explicit;
      const host = node.host.includes(':') && !node.host.startsWith('[') ? `[${node.host}]` : node.host;
      return `http://${host}:${node.artex_port}`;
    }
    try {
      const info = await this.tunnels.ensureTunnel(node.id);
      return info.url;
    } catch (err) {
      const fallbackUrl = (node.artex_url || '').trim().replace(/\/+$/, '');
      if (fallbackUrl) {
        const norm = normalizeArtexBaseUrl(fallbackUrl);
        if (norm.ok) return norm.url;
      }
      throw err;
    }
  }

  private async resolveApiEndpoint(
    node: NodePublic,
  ): Promise<{ base: string; apiBase: string; cookie?: string; tunnelLocalPort?: number }> {
    const base = await this.resolveBaseUrl(node);
    let tunnelLocalPort: number | undefined;
    if (node.access_mode !== 'direct' && typeof this.tunnels.listTunnels === 'function') {
      const activeInfo = this.tunnels.listTunnels().find((t) => t.nodeId === node.id);
      if (activeInfo && base === activeInfo.url) {
        tunnelLocalPort = activeInfo.localPort;
      }
    }
    const cached = gateModeByNormalizedUrl.get(base);
    if (cached) {
      return { base, apiBase: cached.origin, cookie: cached.cookie, tunnelLocalPort };
    }
    return { base, apiBase: base, tunnelLocalPort };
  }

  private invalidateNodeTunnel(nodeId: string, failedLocalPort: number | undefined, reason: string): void {
    if (failedLocalPort === undefined) return;
    if (typeof this.tunnels.invalidateTunnel === 'function') {
      this.tunnels.invalidateTunnel(nodeId, failedLocalPort, reason);
    } else {
      this.tunnels.closeTunnel(nodeId);
    }
  }

  private async request<T>(
    node: NodePublic,
    method: string,
    apiPath: string,
    opts: { token?: string; body?: unknown; timeoutMs?: number } = {},
  ): Promise<{ status: number; data: T }> {
    const buildHeaders = (cookie?: string): Record<string, string> => {
      const h: Record<string, string> = {};
      if (opts.token) h.Authorization = `Bearer ${opts.token}`;
      if (opts.body !== undefined) h['Content-Type'] = 'application/json';
      if (cookie) h.Cookie = cookie;
      return h;
    };

    const doFetch = async (target: {
      base: string;
      apiBase: string;
      cookie?: string;
    }): Promise<{ status: number; data: T }> => {
      let res = await fetch(`${target.apiBase}${apiPath}`, {
        method,
        headers: buildHeaders(target.cookie),
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15000),
      });

      if (res.status === 404 && !target.cookie) {
        const norm = normalizeArtexBaseUrl(target.base);
        const gate = norm.ok ? extractSingleSegmentGate(norm) : null;
        if (gate) {
          const retryRes = await fetch(`${gate.origin}${apiPath}`, {
            method,
            headers: buildHeaders(gate.cookie),
            body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
            signal: AbortSignal.timeout(opts.timeoutMs ?? 15000),
          }).catch(() => null);
          if (retryRes && retryRes.status !== 404) {
            gateModeByNormalizedUrl.set(target.base, gate);
            res = retryRes;
          }
        }
      }

      const text = await res.text();
      if (res.status === 401 && opts.token) {
        this.verifiedJwtCache.delete(node.id);
      }
      let data: unknown = {};
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = { raw: text };
        }
      }
      return { status: res.status, data: data as T };
    };

    const target = await this.resolveApiEndpoint(node);
    try {
      return await doFetch(target);
    } catch (err) {
      if (target.tunnelLocalPort !== undefined) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
        const upperMethod = method.toUpperCase();
        const canRetry =
          upperMethod === 'GET' ||
          upperMethod === 'HEAD' ||
          upperMethod === 'PUT' ||
          upperMethod === 'DELETE' ||
          apiPath === '/api/auth/login';
        if (canRetry) {
          this.invalidateNodeTunnel(node.id, target.tunnelLocalPort, `${upperMethod} ${apiPath}: ${errMsg}`);
          const retryTarget = await this.resolveApiEndpoint(node);
          return await doFetch(retryTarget);
        }
        if (!isTimeout) {
          this.invalidateNodeTunnel(node.id, target.tunnelLocalPort, `${upperMethod} ${apiPath}: ${errMsg}`);
        }
      }
      throw err;
    }
  }

  async health(node: NodePublic): Promise<boolean> {
    try {
      const { status, data } = await this.request<{ ok?: boolean }>(node, 'GET', '/api/health', {
        timeoutMs: 5000,
      });
      return status === 200 && Boolean(data?.ok);
    } catch {
      return false;
    }
  }

  async authStatus(node: NodePublic): Promise<{ initialized: boolean }> {
    const { status, data } = await this.request<{ initialized?: boolean; error?: string }>(
      node,
      'GET',
      '/api/auth/status',
    );
    if (status !== 200) {
      throw new Error(`GET /api/auth/status 返回 ${status}: ${data?.error || ''}`);
    }
    return { initialized: Boolean(data.initialized) };
  }

  async authInit(node: NodePublic, setupToken: string | null | undefined, password: string): Promise<string> {
    const body: Record<string, string> = { password };
    if (setupToken && setupToken.trim()) {
      body.setup_token = setupToken.trim();
    }
    const { status, data } = await this.request<{ token?: string; error?: string }>(
      node,
      'POST',
      '/api/auth/init',
      { body },
    );
    if (status !== 200) {
      throw new Error(`POST /api/auth/init 失败 (${status}): ${data.error || JSON.stringify(data)}`);
    }
    const token = data.token || (await this.authLogin(node, password));
    this.db.updateNodeRuntime(node.id, {
      artex_initialized: true,
      artex_password: password,
      artex_jwt: token,
    });
    this.verifiedJwtCache.set(node.id, { token, verifiedAt: Date.now() });
    return token;
  }

  async authLogin(node: NodePublic, password: string): Promise<string> {
    const { status, data } = await this.request<{ token?: string; error?: string }>(
      node,
      'POST',
      '/api/auth/login',
      { body: { username: 'ARTEX', password } },
    );
    if (status !== 200 || !data.token) {
      throw new Error(`POST /api/auth/login 失败 (${status}): ${data.error || JSON.stringify(data)}`);
    }
    this.db.updateNodeRuntime(node.id, {
      artex_initialized: true,
      artex_password: password,
      artex_jwt: data.token,
    });
    this.verifiedJwtCache.set(node.id, { token: data.token, verifiedAt: Date.now() });
    return data.token;
  }

  async ensureJWT(node: NodePublic): Promise<string> {
    const secrets = this.db.getNodeSecrets(node.id);
    if (!secrets) throw new Error(`找不到节点凭据: ${node.name}`);

    const cached = this.verifiedJwtCache.get(node.id);
    if (secrets.artex_jwt && cached && cached.token === secrets.artex_jwt && Date.now() - cached.verifiedAt < 45_000) {
      return secrets.artex_jwt;
    }

    const inflight = this.pendingJwt.get(node.id);
    if (inflight) return inflight;

    const promise = (async () => {
      const latestSecrets = this.db.getNodeSecrets(node.id) ?? secrets;
      if (latestSecrets.artex_jwt) {
        const check = await this.request<Record<string, unknown>>(node, 'GET', '/api/stats', {
          token: latestSecrets.artex_jwt,
          timeoutMs: 8000,
        });
        if (check.status === 200) {
          this.verifiedJwtCache.set(node.id, { token: latestSecrets.artex_jwt, verifiedAt: Date.now() });
          return latestSecrets.artex_jwt;
        }
        this.verifiedJwtCache.delete(node.id);
      }

      if (latestSecrets.artex_password) {
        return await this.authLogin(node, latestSecrets.artex_password);
      }

      throw new Error(`节点 ${node.name} 未保存 ARTEX 管理员密码或 JWT，请补充密码后重试`);
    })().finally(() => {
      this.pendingJwt.delete(node.id);
    });

    this.pendingJwt.set(node.id, promise);
    return promise;
  }

  async listLLMProfiles(node: NodePublic): Promise<ArtexProfileDTO[]> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ profiles?: ArtexProfileDTO[]; error?: string }>(
      node,
      'GET',
      '/api/llm/profiles',
      { token },
    );
    if (status !== 200) {
      throw new Error(`获取 LLM Profiles 失败 (${status}): ${data?.error || ''}`);
    }
    return data.profiles || [];
  }

  async saveLLMProfile(
    node: NodePublic,
    template: LLMTemplatePublic & { api_key: string },
    existingId?: number | string,
  ): Promise<void> {
    const token = await this.ensureJWT(node);
    const payload = buildSaveLLMProfilePayload(template, existingId);

    const { status, data } = await this.request<{ error?: string }>(
      node,
      'POST',
      '/api/llm/profiles',
      { token, body: payload },
    );
    if (status !== 200) {
      throw new Error(`下发 LLM Profile 失败 (${status}): ${data?.error || JSON.stringify(data)}`);
    }
  }

  async getTask(node: NodePublic, taskId: string): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'GET',
      `/api/tasks/${encodeURIComponent(taskId)}`,
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/tasks/${taskId} 失败 (${status}): ${String(data?.error || '')}`);
    }
    return data;
  }

  async updateTaskLLMProfiles(
    node: NodePublic,
    taskId: string,
    payload: {
      llm_profile_ids: number[];
      active_llm_profile_id?: number;
      llm_rotate?: boolean;
    },
  ): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const body: Record<string, unknown> = {
      llm_profile_ids: payload.llm_profile_ids,
    };
    if (payload.active_llm_profile_id !== undefined && payload.active_llm_profile_id > 0) {
      body.active_llm_profile_id = payload.active_llm_profile_id;
    }
    if (payload.llm_rotate !== undefined) {
      body.llm_rotate = payload.llm_rotate;
    }
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'PUT',
      `/api/tasks/${encodeURIComponent(taskId)}/llm`,
      { token, body },
    );
    if (status < 200 || status >= 300) {
      throw new Error(`PUT /api/tasks/${taskId}/llm 失败 (${status}): ${String(data?.error || '')}`);
    }
    return data;
  }

  async listLLMRecords(
    node: NodePublic,
    opts: { task: string; session?: string; model?: string; page?: number; size?: number },
  ): Promise<{ records: TaskLLMRecordItem[]; total: number }> {
    const token = await this.ensureJWT(node);
    const q = new URLSearchParams({
      task: opts.task,
      page: String(Math.max(0, Number(opts.page) || 0)),
      size: String(Math.max(1, Math.min(100, Number(opts.size) || 30))),
    });
    if (opts.session?.trim()) q.set('session', opts.session.trim());
    if (opts.model?.trim()) q.set('model', opts.model.trim());
    const { status, data } = await this.request<{
      records?: TaskLLMRecordItem[];
      total?: number;
      error?: string;
    }>(node, 'GET', `/api/llm/records?${q.toString()}`, { token, timeoutMs: 25000 });
    if (status !== 200) {
      throw new Error(`GET /api/llm/records 失败 (${status}): ${data?.error || ''}`);
    }
    return {
      records: Array.isArray(data.records) ? data.records : [],
      total: Number(data.total || 0),
    };
  }

  async getLLMRecordDetail(node: NodePublic, recordId: number): Promise<TaskLLMRecordItem | null> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<TaskLLMRecordItem & { error?: string }>(
      node,
      'GET',
      `/api/llm/records/${recordId}`,
      { token, timeoutMs: 25000 },
    );
    if (status === 404) return null;
    if (status !== 200) {
      throw new Error(`GET /api/llm/records/${recordId} 失败 (${status}): ${data?.error || ''}`);
    }
    return data;
  }

  async deleteTask(
    node: NodePublic,
    taskId: string,
    opts?: {
      delete_assets?: boolean;
      delete_traffic?: boolean;
      delete_files?: boolean;
      delete_findings?: boolean;
      delete_llm_records?: boolean;
    },
  ): Promise<{
    deleted: string;
    already_gone?: boolean;
    assets_deleted?: number;
    assets_detached?: number;
    traffic_deleted?: number;
    files_deleted?: boolean;
    findings_deleted?: number;
    llm_records_deleted?: number;
    cleanup_warning?: string;
  }> {
    const token = await this.ensureJWT(node);
    const body = {
      delete_assets: opts?.delete_assets ?? false,
      delete_traffic: opts?.delete_traffic ?? true,
      delete_files: opts?.delete_files ?? true,
      delete_findings: opts?.delete_findings ?? true,
      delete_llm_records: opts?.delete_llm_records ?? true,
    };
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'DELETE',
      `/api/tasks/${encodeURIComponent(taskId)}`,
      { token, body, timeoutMs: 60000 },
    );
    if (status === 404) {
      return { deleted: taskId, already_gone: true, files_deleted: false };
    }
    if (status === 409) {
      throw new Error(`任务 #${taskId} 仍有运行中的 Agent 或正在删除 (${String(data?.error || status)})`);
    }
    if (status < 200 || status >= 300) {
      throw new Error(`DELETE /api/tasks/${taskId} 失败 (${status}): ${String(data?.error || JSON.stringify(data))}`);
    }
    return {
      deleted: String(data?.deleted ?? taskId),
      assets_deleted: Number(data?.assets_deleted ?? 0),
      assets_detached: Number(data?.assets_detached ?? 0),
      traffic_deleted: Number(data?.traffic_deleted ?? 0),
      files_deleted: Boolean(data?.files_deleted),
      findings_deleted: Number(data?.findings_deleted ?? 0),
      llm_records_deleted: Number(data?.llm_records_deleted ?? 0),
      ...(typeof data?.cleanup_warning === 'string' && data.cleanup_warning
        ? { cleanup_warning: data.cleanup_warning }
        : {}),
    };
  }

  async getSystemDisk(
    node: NodePublic,
    opts?: { detail?: boolean; timeoutMs?: number },
  ): Promise<SystemDiskResponse | null> {
    const token = await this.ensureJWT(node);
    const detail = opts?.detail !== false;
    const { status, data } = await this.request<Partial<SystemDiskResponse> & { error?: string }>(
      node,
      'GET',
      `/api/system/disk?detail=${detail ? '1' : '0'}`,
      { token, timeoutMs: opts?.timeoutMs ?? 20000 },
    );
    if (status === 404 || status === 405 || status === 501) {
      return null;
    }
    if (status < 200 || status >= 300 || typeof data?.used_pct !== 'number') {
      throw new Error(`GET /api/system/disk 失败 (${status}): ${String(data?.error || JSON.stringify(data))}`);
    }
    return {
      total_bytes: Number(data.total_bytes || 0),
      used_bytes: Number(data.used_bytes || 0),
      avail_bytes: Number(data.avail_bytes || 0),
      used_pct: Number(data.used_pct || 0),
      staging_sessions_bytes: Number(data.staging_sessions_bytes || 0),
      tasks: Array.isArray(data.tasks) ? data.tasks : [],
    };
  }

  async runSystemDiskGC(
    node: NodePublic,
    req: SystemDiskGCRequest = {},
    timeoutMs = 90000,
  ): Promise<SystemDiskGCResponse | null> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Partial<SystemDiskGCResponse> & { error?: string }>(
      node,
      'POST',
      '/api/system/disk/gc',
      { token, body: req, timeoutMs },
    );
    if (status === 404 || status === 405 || status === 501) {
      return null;
    }
    if (status < 200 || status >= 300 || !data?.ok) {
      throw new Error(`POST /api/system/disk/gc 失败 (${status}): ${String(data?.error || JSON.stringify(data))}`);
    }
    return {
      ok: true,
      reclaimed_bytes: Number(data.reclaimed_bytes || 0),
      before_used_pct: Number(data.before_used_pct || 0),
      after_used_pct: Number(data.after_used_pct || 0),
    };
  }

  async deleteTaskLLMRecords(node: NodePublic, taskId: string): Promise<{ deleted: number }> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ deleted?: number; error?: string }>(
      node,
      'DELETE',
      `/api/llm/records?task=${encodeURIComponent(taskId)}`,
      { token },
    );
    if (status !== 200) {
      throw new Error(`DELETE /api/llm/records 失败 (${status}): ${data?.error || ''}`);
    }
    return { deleted: Number(data.deleted || 0) };
  }

  async getTaskTokenByModel(node: NodePublic, taskId: string): Promise<TaskModelTokenStat[]> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ models?: TaskModelTokenStat[]; error?: string }>(
      node,
      'GET',
      `/api/llm/records/by-model?task=${encodeURIComponent(taskId)}`,
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/llm/records/by-model 失败 (${status}): ${data?.error || ''}`);
    }
    return Array.isArray(data.models) ? data.models : [];
  }

  async getTaskLLMContextSummary(
    node: NodePublic,
    taskId: string,
    days = 30,
  ): Promise<{ enabled: boolean; by_worker_model: Array<Record<string, unknown>>; top_tasks: Array<Record<string, unknown>> }> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{
      enabled?: boolean;
      by_worker_model?: Array<Record<string, unknown>>;
      top_tasks?: Array<Record<string, unknown>>;
      error?: string;
    }>(
      node,
      'GET',
      `/api/llm/context/summary?days=${Math.max(1, days)}&task=${encodeURIComponent(taskId)}`,
      { token },
    );
    if (status === 404 || status === 405 || status === 501) {
      return {
        enabled: false,
        by_worker_model: [],
        top_tasks: [],
      };
    }
    if (status !== 200) {
      throw new Error(`GET /api/llm/context/summary 失败 (${status}): ${data?.error || ''}`);
    }
    return {
      enabled: Boolean(data.enabled),
      by_worker_model: Array.isArray(data.by_worker_model) ? data.by_worker_model : [],
      top_tasks: Array.isArray(data.top_tasks) ? data.top_tasks : [],
    };
  }

  async listTaskActivities(
    node: NodePublic,
    taskId: string,
    since = 0,
    limit = 500,
  ): Promise<{ items: Array<Record<string, unknown>>; cursor: number }> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{
      items?: Array<Record<string, unknown>>;
      cursor?: number;
      error?: string;
    }>(
      node,
      'GET',
      `/api/exploration/activity?task=${encodeURIComponent(taskId)}&since=${since}&limit=${limit}`,
      { token, timeoutMs: 25000 },
    );
    if (status !== 200) {
      throw new Error(`GET /api/exploration/activity 失败 (${status}): ${data?.error || ''}`);
    }
    return {
      items: Array.isArray(data.items) ? data.items : [],
      cursor: Number(data.cursor ?? 0),
    };
  }

  async getStats(node: NodePublic): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(node, 'GET', '/api/stats', { token });
    if (status !== 200) {
      throw new Error(`GET /api/stats 失败 (${status})`);
    }
    return data;
  }

  async listTasks(node: NodePublic): Promise<Array<Record<string, unknown>>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<
      Array<Record<string, unknown>> | { tasks?: Array<Record<string, unknown>> }
    >(node, 'GET', '/api/tasks', { token });
    if (status !== 200) {
      throw new Error(`GET /api/tasks 失败 (${status})`);
    }
    if (Array.isArray(data)) return data;
    return data.tasks || [];
  }

  async listFindings(node: NodePublic): Promise<Array<Record<string, unknown>>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<
      Array<Record<string, unknown>> | { findings?: Array<Record<string, unknown>>; items?: Array<Record<string, unknown>> }
    >(node, 'GET', '/api/exploration/findings?limit=200', { token });
    if (status !== 200) {
      throw new Error(`GET /api/exploration/findings 失败 (${status})`);
    }
    if (Array.isArray(data)) return data;
    return data.findings || data.items || [];
  }

  async findingStats(node: NodePublic): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'GET',
      '/api/exploration/findings/stats',
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/exploration/findings/stats 失败 (${status})`);
    }
    return data;
  }

  async createTask(
    node: NodePublic,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'POST',
      '/api/tasks',
      { token, body: payload, timeoutMs: 20000 },
    );
    if (status < 200 || status >= 300) {
      throw new Error(`POST /api/tasks 失败 (${status}): ${String(data?.error || JSON.stringify(data))}`);
    }
    return data;
  }

  async addTaskScope(
    node: NodePublic,
    taskId: string,
    kind: string,
    value: string,
    reason = 'Added by ArtexFleet',
  ): Promise<void> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/scope`,
      { token, body: { kind, value, reason } },
    );
    if (status < 200 || status >= 300) {
      throw new Error(
        `POST /api/tasks/${taskId}/scope 失败 (${status}): ${String(data?.error || JSON.stringify(data))}`,
      );
    }
  }

  async suspendTask(node: NodePublic, taskId: string, action: 'pause' | 'resume' | 'stop'): Promise<string> {
    const token = await this.ensureJWT(node);
    const base = `/api/tasks/${encodeURIComponent(taskId)}`;
    const actionZh = action === 'pause' ? '暂停' : action === 'resume' ? '恢复' : '停止';
    const expected = action === 'pause' ? 'paused' : action === 'resume' ? 'running' : 'stopped';
    for (const endpoint of ['control', 'action', action]) {
      const { status, data } = await this.request<{
        status?: string; error?: string; ok?: boolean; raw?: string;
      }>(node, 'POST', `${base}/${endpoint}`, { token, body: { action }, timeoutMs: 30_000 });
      const error = String(data?.error || '');
      // Probe older routes only on an explicit unsupported path or action.
      if (status === 404 || status === 405 || status === 501 ||
          (status === 400 && /action must be|unsupported action|unknown action/i.test(error))) continue;
      if (status < 200 || status >= 300 || data?.ok === false || error) {
        throw new Error(`节点拒绝任务操作 (${status}) ${error.slice(0, 200)}`);
      }
      if (action === 'resume' && data?.status === 'done') {
        return 'done';
      }
      if (data?.raw !== undefined || (data?.status && data.status !== expected) ||
          (!data?.status && data?.ok !== true && status !== 204)) {
        throw new Error('节点未确认预期任务状态，请刷新核对');
      }
      return expected;
    }
    throw new Error(`节点找不到任务或当前版本不支持${actionZh}，请在子面板核对`);
  }

  async controlTasksBatch(
    node: NodePublic,
    taskIds: string[],
    action: 'pause' | 'resume',
  ): Promise<Array<Record<string, unknown>>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ items?: Array<Record<string, unknown>>; error?: string }>(
      node,
      'POST',
      '/api/tasks/control/batch',
      { token, body: { task_ids: taskIds, action } },
    );
    if (status < 200 || status >= 300) {
      throw new Error(`POST /api/tasks/control/batch 失败 (${status}): ${data?.error || ''}`);
    }
    return data.items || [];
  }

  async listPendingIntercepts(node: NodePublic): Promise<Array<Record<string, unknown>>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ pending?: Array<Record<string, unknown>>; error?: string }>(
      node,
      'GET',
      '/api/intercept/pending',
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/intercept/pending 失败 (${status}): ${data?.error || ''}`);
    }
    return data.pending || [];
  }

  async decideIntercept(
    node: NodePublic,
    pendingId: number,
    decision: 'allowed' | 'denied',
  ): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'POST',
      `/api/intercept/pending/${pendingId}/decide`,
      { token, body: { decision } },
    );
    if (status < 200 || status >= 300) {
      throw new Error(`审批失败 (${status}): ${String(data?.error || JSON.stringify(data))}`);
    }
    return data;
  }

  async batchDecideIntercepts(
    node: NodePublic,
    ids: number[],
    decision: 'allowed' | 'denied',
  ): Promise<Record<string, unknown>> {
    if (ids.length === 0) return { ok: true, decided: 0 };
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'POST',
      '/api/intercept/pending/batch-decide',
      { token, body: { ids, decision } },
    );
    if (status === 404 || status === 405 || status === 501) {
      let decided = 0;
      const errors: string[] = [];
      for (const id of ids) {
        try {
          await this.decideIntercept(node, id, decision);
          decided++;
        } catch (err) {
          errors.push(`#${id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (decided === 0 && errors.length > 0) {
        throw new Error(`批量审批降级逐条执行失败: ${errors.join('; ')}`);
      }
      return {
        ok: errors.length === 0,
        fallback: 'single',
        decided,
        failed: errors.length,
        ...(errors.length > 0 ? { errors } : {}),
      };
    }
    if (status < 200 || status >= 300) {
      throw new Error(`批量审批失败 (${status}): ${String(data?.error || JSON.stringify(data))}`);
    }
    return data;
  }

  async listTaskPendingScopes(node: NodePublic, taskId: string): Promise<Array<Record<string, unknown>>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ items?: Array<Record<string, unknown>>; error?: string }>(
      node,
      'GET',
      `/api/tasks/${encodeURIComponent(taskId)}/pending-scope`,
      { token },
    );
    if (status === 404 || status === 405 || status === 501) {
      return [];
    }
    if (status !== 200) {
      throw new Error(
        `GET /api/tasks/${taskId}/pending-scope 失败 (${status}): ${String(data?.error || JSON.stringify(data))}`,
      );
    }
    const items = Array.isArray(data?.items) ? data.items : [];
    return items.filter((it) => String(it?.status || 'pending').toLowerCase() === 'pending');
  }

  async decidePendingScope(
    node: NodePublic,
    pendingScopeId: number,
    action: 'approve' | 'dismiss',
  ): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'POST',
      `/api/pending-scope/${pendingScopeId}/decide`,
      { token, body: { action } },
    );
    if (status < 200 || status >= 300) {
      throw new Error(`Scope 审批失败 (${status}): ${String(data?.error || JSON.stringify(data))}`);
    }
    return data;
  }

  async approveAllTaskPendingScopes(
    node: NodePublic,
    taskId: string,
  ): Promise<{ approved: number; failed: number; errors?: Array<Record<string, unknown>> }> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{
      approved?: number;
      failed?: number;
      errors?: Array<Record<string, unknown>>;
      error?: string;
    }>(node, 'POST', `/api/tasks/${encodeURIComponent(taskId)}/pending-scope/approve-all`, {
      token,
      body: {},
    });
    if (status === 404 || status === 405 || status === 501) {
      const items = await this.listTaskPendingScopes(node, taskId);
      let approved = 0;
      let failed = 0;
      const errors: Array<Record<string, unknown>> = [];
      for (const it of items) {
        const pid = Number(it.id);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        try {
          await this.decidePendingScope(node, pid, 'approve');
          approved++;
        } catch (err) {
          failed++;
          errors.push({ id: pid, error: err instanceof Error ? err.message : String(err) });
        }
      }
      return { approved, failed, ...(errors.length > 0 ? { errors } : {}) };
    }
    if (status < 200 || status >= 300) {
      throw new Error(
        `POST /api/tasks/${taskId}/pending-scope/approve-all 失败 (${status}): ${String(data?.error || JSON.stringify(data))}`,
      );
    }
    return {
      approved: Number(data?.approved ?? 0),
      failed: Number(data?.failed ?? 0),
      ...(Array.isArray(data?.errors) ? { errors: data.errors } : {}),
    };
  }

  async getGuardAutoAllow(node: NodePublic): Promise<GuardAutoAllowStatus> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{
      enabled?: boolean;
      expires_at?: number;
      remaining_seconds?: number;
      error?: string;
    }>(node, 'GET', '/api/guard/auto-allow', { token });
    if (status === 404 || status === 405 || status === 501) {
      return { supported: false, enabled: false, expires_at: 0, remaining_seconds: 0 };
    }
    if (status !== 200) {
      throw new Error(`GET /api/guard/auto-allow 失败 (${status}): ${data?.error || JSON.stringify(data)}`);
    }
    return {
      supported: true,
      enabled: Boolean(data?.enabled),
      expires_at: Number(data?.expires_at || 0),
      remaining_seconds: Number(data?.remaining_seconds || 0),
    };
  }

  async setGuardAutoAllow(node: NodePublic, enabled: boolean, hours = 8): Promise<GuardAutoAllowStatus> {
    const token = await this.ensureJWT(node);
    const safeHours = enabled ? Math.max(1, Math.min(8, Math.round(Number(hours) || 8))) : 0;
    const { status, data } = await this.request<{
      enabled?: boolean;
      expires_at?: number;
      remaining_seconds?: number;
      error?: string;
    }>(node, 'PUT', '/api/guard/auto-allow', {
      token,
      body: { enabled, hours: safeHours },
    });
    if (status === 404 || status === 405 || status === 501) {
      return { supported: false, enabled: false, expires_at: 0, remaining_seconds: 0 };
    }
    if (status < 200 || status >= 300) {
      throw new Error(`PUT /api/guard/auto-allow 失败 (${status}): ${data?.error || JSON.stringify(data)}`);
    }
    return {
      supported: true,
      enabled: Boolean(data?.enabled ?? enabled),
      expires_at: Number(data?.expires_at || 0),
      remaining_seconds: Number(data?.remaining_seconds || 0),
    };
  }

  async getLicenseStatus(node: NodePublic): Promise<ArtexLicenseStatus> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'GET',
      '/api/license/status',
      { token },
    );
    if (status === 404 || status === 405 || status === 501) {
      return { supported: false, active: true };
    }
    if (status !== 200) {
      throw new Error(`GET /api/license/status 失败 (${status}): ${String(data?.error || JSON.stringify(data))}`);
    }
    return {
      supported: true,
      active: Boolean(data?.active),
      licensee: String(data?.licensee || ''),
      expires_at: String(data?.expires_at || ''),
      raw: data,
    };
  }

  async activateLicense(node: NodePublic, code: string): Promise<ArtexLicenseStatus> {
    const trimmed = (code || '').trim();
    if (!trimmed) {
      throw new Error('授权码不能为空');
    }
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'POST',
      '/api/license/activate',
      { token, body: { code: trimmed } },
    );
    if (status === 404 || status === 405 || status === 501) {
      return { supported: false, active: true };
    }
    if (status < 200 || status >= 300) {
      throw new Error(`POST /api/license/activate 失败 (${status}): ${String(data?.error || '授权码激活失败')}`);
    }
    const confirmed = await this.getLicenseStatus(node).catch(() => null);
    if (confirmed && confirmed.supported) {
      return confirmed;
    }
    return {
      supported: true,
      active: Boolean(data?.active ?? true),
      licensee: String(data?.licensee || ''),
      expires_at: String(data?.expires_at || ''),
      raw: data,
    };
  }

  async getTokenUsage(node: NodePublic, days = 30): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'GET',
      `/api/tokens/usage?days=${days}`,
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/tokens/usage 失败 (${status})`);
    }
    return data;
  }

  async getLLMPoolStatus(node: NodePublic): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'GET',
      '/api/llm/pool',
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/llm/pool 失败 (${status})`);
    }
    return data;
  }

  async resetLLMPool(node: NodePublic, id = 0): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'POST',
      '/api/llm/pool/reset',
      { token, body: { id } },
    );
    if (status < 200 || status >= 300) {
      throw new Error(`POST /api/llm/pool/reset 失败 (${status})`);
    }
    return data;
  }

  async getFindingDetail(node: NodePublic, findingId: string): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'GET',
      `/api/exploration/findings/${encodeURIComponent(findingId)}`,
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/exploration/findings/${findingId} 失败 (${status})`);
    }
    return data;
  }

  // ── Task Categories, Templates, Attachments & Sessions ────────────────────
  async listTaskCategories(node: NodePublic): Promise<Array<{ id: number; name: string }>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ categories?: Array<{ id: number; name: string }>; error?: string }>(
      node,
      'GET',
      '/api/task-categories',
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/task-categories 失败 (${status}): ${data?.error || ''}`);
    }
    return Array.isArray(data.categories) ? data.categories : [];
  }

  async createTaskCategory(node: NodePublic, name: string): Promise<{ id: number; name: string }> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ id?: number; name?: string; error?: string }>(
      node,
      'POST',
      '/api/task-categories',
      { token, body: { name } },
    );
    if (status < 200 || status >= 300 || !data.id) {
      throw new Error(`POST /api/task-categories 失败 (${status}): ${data?.error || JSON.stringify(data)}`);
    }
    return { id: Number(data.id), name: String(data.name || name) };
  }

  async ensureTaskCategoryId(node: NodePublic, categoryName: string): Promise<number | null> {
    const trimmed = categoryName.trim();
    if (!trimmed) return null;
    const existing = await this.listTaskCategories(node);
    const hit = existing.find((c) => c.name.trim().toLowerCase() === trimmed.toLowerCase());
    if (hit) return hit.id;
    const created = await this.createTaskCategory(node, trimmed);
    return created.id;
  }

  async listRemoteTaskTemplates(
    node: NodePublic,
  ): Promise<
    Array<{
      id: number;
      name: string;
      description: string;
      goal: string;
      category_id?: number | null;
      intercept_rules?: AssetInterceptRuleInput[];
    }>
  > {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{
      templates?: Array<{
        id: number;
        name: string;
        description: string;
        goal: string;
        category_id?: number | null;
        intercept_rules?: AssetInterceptRuleInput[];
      }>;
      error?: string;
    }>(node, 'GET', '/api/task-templates', { token });
    if (status !== 200) {
      throw new Error(`GET /api/task-templates 失败 (${status}): ${data?.error || ''}`);
    }
    return Array.isArray(data.templates) ? data.templates : [];
  }

  async saveRemoteTaskTemplate(
    node: NodePublic,
    payload: {
      name: string;
      description: string;
      goal: string;
      category_id?: number | null;
      intercept_rules?: AssetInterceptRuleInput[];
    },
    existingId?: number,
  ): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const method = existingId ? 'PATCH' : 'POST';
    const endpoint = existingId ? `/api/task-templates/${existingId}` : '/api/task-templates';
    const { status, data } = await this.request<Record<string, unknown>>(node, method, endpoint, {
      token,
      body: payload,
    });
    if (status < 200 || status >= 300) {
      throw new Error(`${method} ${endpoint} 失败 (${status}): ${String(data?.error || JSON.stringify(data))}`);
    }
    return data;
  }

  async uploadChatFiles(
    node: NodePublic,
    scope: 'staging' | 'task' | 'session',
    id: string,
    files: Array<{ name: string; buffer: Buffer; mimeType?: string }>,
  ): Promise<Array<{ name: string; path: string; size: number; abs?: string }>> {
    if (files.length === 0) return [];
    const token = await this.ensureJWT(node);
    const target = await this.resolveApiEndpoint(node);
    const url = `${target.apiBase}/api/chat/upload?scope=${encodeURIComponent(scope)}&id=${encodeURIComponent(id)}`;
    const fd = new FormData();
    for (const f of files) {
      const blob = new Blob([new Uint8Array(f.buffer)], {
        type: f.mimeType || 'application/octet-stream',
      });
      fd.append('file', blob, f.name);
    }
    const uploadHeaders: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (target.cookie) uploadHeaders.Cookie = target.cookie;
    const res = await fetch(url, {
      method: 'POST',
      headers: uploadHeaders,
      body: fd,
      signal: AbortSignal.timeout(60000),
    });
    const text = await res.text();
    let data: { attachments?: Array<{ name: string; path: string; size: number; abs?: string }>; error?: string } = {};
    if (text) {
      try {
        data = JSON.parse(text) as typeof data;
      } catch {
        data = { error: text };
      }
    }
    if (!res.ok) {
      throw new Error(`POST /api/chat/upload 失败 (${res.status}): ${data.error || text}`);
    }
    return Array.isArray(data.attachments) ? data.attachments : [];
  }

  async listMainSessions(
    node: NodePublic,
    taskId: string,
  ): Promise<{ sessions: Array<{ seq: number; created_at: string }>; current: number }> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{
      sessions?: Array<{ seq: number; created_at: string }>;
      current?: number;
      error?: string;
    }>(node, 'GET', `/api/exploration/main-sessions?task=${encodeURIComponent(taskId)}`, { token });
    if (status !== 200) {
      throw new Error(`GET /api/exploration/main-sessions 失败 (${status}): ${data?.error || ''}`);
    }
    return { sessions: Array.isArray(data.sessions) ? data.sessions : [], current: Number(data.current ?? 0) };
  }

  async createMainSession(
    node: NodePublic,
    taskId: string,
  ): Promise<{ seq: number; created_at: string; current: number }> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{
      seq?: number;
      created_at?: string;
      current?: number;
      error?: string;
    }>(node, 'POST', `/api/exploration/main-session/new?task=${encodeURIComponent(taskId)}`, { token });
    if (status < 200 || status >= 300) {
      throw new Error(`POST /api/exploration/main-session/new 失败 (${status}): ${data?.error || ''}`);
    }
    return {
      seq: Number(data.seq ?? 0),
      created_at: String(data.created_at || ''),
      current: Number(data.current ?? data.seq ?? 0),
    };
  }

  async listTaskIntents(
    node: NodePublic,
    taskId: string,
    before = 0,
    limit = 300,
  ): Promise<{ items: Array<Record<string, unknown>>; has_more: boolean }> {
    const token = await this.ensureJWT(node);
    const q = new URLSearchParams({
      task: taskId,
      page: '1',
      before: String(before > 0 ? before : 0),
      limit: String(limit),
    });
    const { status, data } = await this.request<{
      items?: Array<Record<string, unknown>>;
      has_more?: boolean;
      error?: string;
    }>(node, 'GET', `/api/exploration/intents?${q.toString()}`, { token });
    if (status !== 200) {
      throw new Error(`GET /api/exploration/intents 失败 (${status}): ${data?.error || ''}`);
    }
    if (Array.isArray(data)) {
      return { items: data as Array<Record<string, unknown>>, has_more: false };
    }
    return {
      items: Array.isArray(data.items) ? data.items : [],
      has_more: Boolean(data.has_more),
    };
  }

  async addTaskConstraint(
    node: NodePublic,
    taskId: string,
    text: string,
    kind: 'deny' | 'allow' = 'deny',
  ): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/constraints`,
      { token, body: { text, kind } },
    );
    if (status < 200 || status >= 300) {
      throw new Error(`POST /api/tasks/${taskId}/constraints 失败 (${status}): ${String(data?.error || '')}`);
    }
    return data;
  }

  async controlTaskIntent(
    node: NodePublic,
    taskId: string,
    intentId: string | number,
    action: 'pause' | 'resume' | 'cancel',
    reason = '',
    mode: 'soft' | 'hard' = 'soft',
  ): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/intents/${encodeURIComponent(String(intentId))}/control`,
      { token, body: { action, reason, mode } },
    );
    if (status < 200 || status >= 300) {
      throw new Error(
        `POST /api/tasks/${taskId}/intents/${intentId}/control 失败 (${status}): ${String(data?.error || '')}`,
      );
    }
    return data;
  }

  async listTaskGoals(node: NodePublic, taskId: string): Promise<Array<Record<string, unknown>>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<
      Array<Record<string, unknown>> | { goals?: Array<Record<string, unknown>>; error?: string }
    >(node, 'GET', `/api/tasks/${encodeURIComponent(taskId)}/goals`, { token });
    if (status !== 200) {
      const errMsg = !Array.isArray(data) ? String(data?.error || '') : '';
      throw new Error(`GET /api/tasks/${taskId}/goals 失败 (${status}): ${errMsg}`);
    }
    if (Array.isArray(data)) return data;
    return Array.isArray(data.goals) ? data.goals : [];
  }

  async forceCompleteTaskNative(
    node: NodePublic,
    taskId: string,
    reason = '',
  ): Promise<
    | { supported: false }
    | {
        supported: true;
        ok: boolean;
        status: string;
        cancelled_intents: number;
        deleted_open_goals: number;
        cancel_errors: string[];
      }
  > {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{
      ok?: boolean;
      status?: string;
      cancelled_intents?: number;
      deleted_open_goals?: number;
      cancel_errors?: string[];
      error?: string;
    }>(node, 'POST', `/api/tasks/${encodeURIComponent(taskId)}/force-complete`, {
      token,
      body: { reason },
      timeoutMs: 25000,
    });
    if (status === 404 || status === 405 || status === 501) {
      return { supported: false };
    }
    if (status < 200 || status >= 300) {
      throw new Error(
        `POST /api/tasks/${taskId}/force-complete 失败 (${status}): ${String(data?.error || JSON.stringify(data))}`,
      );
    }
    return {
      supported: true,
      ok: Boolean(data?.ok ?? true),
      status: String(data?.status || 'done'),
      cancelled_intents: Number(data?.cancelled_intents ?? 0),
      deleted_open_goals: Number(data?.deleted_open_goals ?? 0),
      cancel_errors: Array.isArray(data?.cancel_errors) ? data.cancel_errors.map(String) : [],
    };
  }

  async drainCloseTaskNative(
    node: NodePublic,
    taskId: string,
    opts?: { reason?: string; keep_intent_ids?: number[]; timeout_minutes?: number },
  ): Promise<
    | { supported: false }
    | {
        supported: true;
        ok: boolean;
        status: string;
        draining: boolean;
        cancelled_intents: number;
        deleted_open_goals: number;
        active_intents_remaining: number;
        timeout_minutes: number;
        drain_deadline_unix: number;
        cancel_errors: string[];
        message: string;
      }
  > {
    const token = await this.ensureJWT(node);
    const body: Record<string, unknown> = {};
    if (opts?.reason) body.reason = opts.reason;
    if (Array.isArray(opts?.keep_intent_ids) && opts.keep_intent_ids.length > 0) {
      body.keep_intent_ids = opts.keep_intent_ids;
    }
    if (typeof opts?.timeout_minutes === 'number' && Number.isFinite(opts.timeout_minutes)) {
      body.timeout_minutes = Math.max(0, Math.min(120, Math.round(opts.timeout_minutes)));
    }
    const { status, data } = await this.request<{
      ok?: boolean;
      status?: string;
      draining?: boolean;
      cancelled_intents?: number;
      deleted_open_goals?: number;
      active_intents_remaining?: number;
      timeout_minutes?: number;
      drain_deadline_unix?: number;
      cancel_errors?: string[];
      message?: string;
      error?: string;
    }>(node, 'POST', `/api/tasks/${encodeURIComponent(taskId)}/drain-close`, {
      token,
      body,
      timeoutMs: 25000,
    });
    if (status === 404 || status === 405 || status === 501) {
      return { supported: false };
    }
    if (status < 200 || status >= 300) {
      throw new Error(
        `POST /api/tasks/${taskId}/drain-close 失败 (${status}): ${String(data?.error || JSON.stringify(data))}`,
      );
    }
    return {
      supported: true,
      ok: Boolean(data?.ok ?? true),
      status: String(data?.status || 'running'),
      draining: Boolean(data?.draining),
      cancelled_intents: Number(data?.cancelled_intents ?? 0),
      deleted_open_goals: Number(data?.deleted_open_goals ?? 0),
      active_intents_remaining: Number(data?.active_intents_remaining ?? 0),
      timeout_minutes: Number(data?.timeout_minutes ?? 15),
      drain_deadline_unix: Number(data?.drain_deadline_unix ?? 0),
      cancel_errors: Array.isArray(data?.cancel_errors) ? data.cancel_errors.map(String) : [],
      message: String(data?.message || ''),
    };
  }

  async deleteTaskGoal(node: NodePublic, taskId: string, goalId: string | number): Promise<void> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ error?: string }>(
      node,
      'DELETE',
      `/api/tasks/${encodeURIComponent(taskId)}/goals/${encodeURIComponent(String(goalId))}`,
      { token },
    );
    if (status < 200 || status >= 300) {
      throw new Error(`DELETE /api/tasks/${taskId}/goals/${goalId} 失败 (${status}): ${String(data?.error || '')}`);
    }
  }

  async getTaskTokenStats(node: NodePublic, taskId: string): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'GET',
      `/api/exploration/tokens?task=${encodeURIComponent(taskId)}`,
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/exploration/tokens 失败 (${status})`);
    }
    return data;
  }

  async getActivityHistory(
    node: NodePublic,
    taskId: string,
    session = 'main',
    before = 0,
    limit = 200,
  ): Promise<{
    items: Array<Record<string, unknown>>;
    snapshot_cursor: number;
    earliest_cursor: number;
    has_more: boolean;
  }> {
    const token = await this.ensureJWT(node);
    const q = new URLSearchParams({ task: taskId, session, limit: String(limit) });
    if (before > 0) q.set('before', String(before));
    const { status, data } = await this.request<{
      items?: Array<Record<string, unknown>>;
      snapshot_cursor?: number;
      earliest_cursor?: number;
      has_more?: boolean;
      error?: string;
    }>(node, 'GET', `/api/exploration/activity/history?${q.toString()}`, { token, timeoutMs: 25000 });
    if (status !== 200) {
      throw new Error(`GET /api/exploration/activity/history 失败 (${status}): ${data?.error || ''}`);
    }
    return {
      items: Array.isArray(data.items) ? data.items : [],
      snapshot_cursor: Number(data.snapshot_cursor ?? 0),
      earliest_cursor: Number(data.earliest_cursor ?? 0),
      has_more: Boolean(data.has_more),
    };
  }

  async getActivityDetail(node: NodePublic, taskId: string, activityId: number): Promise<string> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ detail?: string; error?: string }>(
      node,
      'GET',
      `/api/exploration/activity/${activityId}?task=${encodeURIComponent(taskId)}`,
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/exploration/activity/${activityId} 失败 (${status}): ${data?.error || ''}`);
    }
    return String(data.detail ?? '');
  }

  async openActivityStream(
    node: NodePublic,
    taskId: string,
    since = 0,
    signal?: AbortSignal,
  ): Promise<Response> {
    const token = await this.ensureJWT(node);
    const target = await this.resolveApiEndpoint(node);
    const url = `${target.apiBase}/api/exploration/activity/stream?task=${encodeURIComponent(taskId)}&since=${since}`;
    const streamHeaders: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'text/event-stream',
    };
    if (target.cookie) streamHeaders.Cookie = target.cookie;
    return fetch(url, {
      method: 'GET',
      headers: streamHeaders,
      signal,
    });
  }

  async getChatStatus(node: NodePublic, taskId: string): Promise<{ running: boolean }> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ running?: boolean }>(
      node,
      'GET',
      `/api/tasks/${encodeURIComponent(taskId)}/chat/status`,
      { token },
    );
    if (status !== 200) return { running: false };
    return { running: Boolean(data.running) };
  }

  async sendChatMessage(
    node: NodePublic,
    taskId: string,
    message: string,
    attachments?: Array<{ name: string; path: string; size: number }>,
    seg?: number,
  ): Promise<{ reply: string; mode: string }> {
    const token = await this.ensureJWT(node);
    const body: Record<string, unknown> = { message };
    if (attachments && attachments.length > 0) body.attachments = attachments;
    if (seg !== undefined) body.seg = seg;
    const { status, data } = await this.request<{ reply?: string; mode?: string; error?: string }>(
      node,
      'POST',
      `/api/chat?task=${encodeURIComponent(taskId)}`,
      { token, body, timeoutMs: 180000 },
    );
    if (status < 200 || status >= 300) {
      throw new Error(`POST /api/chat 失败 (${status}): ${data?.error || JSON.stringify(data)}`);
    }
    return { reply: String(data.reply || ''), mode: String(data.mode || '') };
  }

  async stopChat(node: NodePublic, taskId: string): Promise<{ status: string }> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ status?: string; error?: string }>(
      node,
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/chat/stop`,
      { token, body: {} },
    );
    if (status < 200 || status >= 300) {
      throw new Error(`POST /api/tasks/${taskId}/chat/stop 失败 (${status}): ${data?.error || ''}`);
    }
    return { status: String(data.status || 'stopped') };
  }

  async listTaskCredentials(node: NodePublic, taskId: string): Promise<Array<Record<string, unknown>>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Array<Record<string, unknown>> | { credentials?: Array<Record<string, unknown>> }>(
      node,
      'GET',
      `/api/tasks/${encodeURIComponent(taskId)}/credentials`,
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/tasks/${taskId}/credentials 失败 (${status})`);
    }
    if (Array.isArray(data)) return data;
    return Array.isArray(data.credentials) ? data.credentials : [];
  }

  async listExplorationNodes(
    node: NodePublic,
    taskId: string,
    page = 1,
    size = 20,
  ): Promise<Array<Record<string, unknown>>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ items?: Array<Record<string, unknown>> }>(
      node,
      'GET',
      `/api/exploration/nodes?task=${encodeURIComponent(taskId)}&page=${page}&size=${size}`,
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/exploration/nodes 失败 (${status})`);
    }
    return Array.isArray(data.items) ? data.items : [];
  }

  async getTaskReport(node: NodePublic, taskId: string): Promise<string> {
    const token = await this.ensureJWT(node);
    const doFetch = async (target: { apiBase: string; cookie?: string }): Promise<string> => {
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      if (target.cookie) headers.Cookie = target.cookie;
      const res = await fetch(`${target.apiBase}/api/report?task=${encodeURIComponent(taskId)}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      if (!res.ok) {
        if (res.status === 401) {
          this.verifiedJwtCache.delete(node.id);
        }
        throw new Error(`GET /api/report 失败 (${res.status}): ${text.slice(0, 200)}`);
      }
      return text;
    };

    const target = await this.resolveApiEndpoint(node);
    try {
      return await doFetch(target);
    } catch (err) {
      if (target.tunnelLocalPort !== undefined && err instanceof Error && !err.message.startsWith('GET /api/report 失败')) {
        this.invalidateNodeTunnel(node.id, target.tunnelLocalPort, `GET /api/report: ${err.message}`);
        const retryTarget = await this.resolveApiEndpoint(node);
        return await doFetch(retryTarget);
      }
      throw err;
    }
  }

  async fetchClusterSnapshot(node: NodePublic): Promise<{
    stats: Record<string, unknown>;
    tasks: Array<Record<string, unknown>>;
    findings: Array<Record<string, unknown>>;
    finding_stats: Record<string, unknown>;
    pending_intercepts: Array<Record<string, unknown>>;
    token_usage: Record<string, unknown>;
    llm_pool: Record<string, unknown>;
  }> {
    await this.ensureJWT(node);

    const [stats, tasks] = await Promise.all([
      this.getStats(node),
      this.listTasks(node),
    ]);
    const [findings, finding_stats] = await Promise.all([
      this.listFindings(node),
      this.findingStats(node),
    ]);

    const [pendingRes, usageRes, poolRes] = await Promise.allSettled([
      this.listPendingIntercepts(node),
      this.getTokenUsage(node, 30),
      this.getLLMPoolStatus(node),
    ]);

    return {
      stats,
      tasks,
      findings,
      finding_stats,
      pending_intercepts: pendingRes.status === 'fulfilled' ? pendingRes.value : [],
      token_usage: usageRes.status === 'fulfilled' ? usageRes.value : {},
      llm_pool: poolRes.status === 'fulfilled' ? poolRes.value : {},
    };
  }

  async listKBEntries(node: NodePublic): Promise<{ supported: boolean; items: RemoteKBEntry[] }> {
    const token = await this.ensureJWT(node);
    const byCode = new Map<string, RemoteKBEntry>();
    const fetchBucket = async (qs: string): Promise<{ supported: boolean; items: RemoteKBEntry[] }> => {
      const { status, data } = await this.request<{ items?: RemoteKBEntry[]; error?: string }>(
        node,
        'GET',
        `/api/kb?${qs}`,
        { token, timeoutMs: 20_000 },
      );
      if (status === 404 || status === 405 || status === 501) {
        return { supported: false, items: [] };
      }
      if (status !== 200) {
        throw new Error(`GET /api/kb?${qs} 失败 (${status}): ${data?.error || ''}`);
      }
      const items = Array.isArray(data?.items) ? data.items : [];
      for (const it of items) {
        const k = String(it?.code || '').trim().toLowerCase();
        if (k && !byCode.has(k)) byCode.set(k, it);
      }
      return { supported: true, items };
    };

    const first = await fetchBucket('limit=500');
    if (!first.supported) {
      return { supported: false, items: [] };
    }
    if (first.items.length >= 50) {
      for (const pol of ['positive', 'context', 'negative'] as const) {
        const polRes = await fetchBucket(`limit=50&polarity=${pol}`);
        if (polRes.items.length >= 50) {
          await Promise.all([
            fetchBucket(`limit=50&polarity=${pol}&verified=true`),
            fetchBucket(`limit=50&polarity=${pol}&verified=false`),
          ]);
        }
      }
    }
    return { supported: true, items: Array.from(byCode.values()) };
  }

  async getKBEntry(
    node: NodePublic,
    code: string,
  ): Promise<{ supported: boolean; entry: RemoteKBEntry | null }> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<RemoteKBEntry & { error?: string; raw?: string }>(
      node,
      'GET',
      `/api/kb/${encodeURIComponent(code)}`,
      { token, timeoutMs: 15_000 },
    );
    if (status === 405 || status === 501) {
      return { supported: false, entry: null };
    }
    if (status === 404) {
      const errText = String(data?.error || data?.raw || '');
      if (errText.includes('知识库条目不存在')) {
        return { supported: true, entry: null };
      }
      return { supported: false, entry: null };
    }
    if (status !== 200) {
      throw new Error(`GET /api/kb/${code} 失败 (${status}): ${data?.error || ''}`);
    }
    return { supported: true, entry: data };
  }

  async saveKBEntry(
    node: NodePublic,
    payload: SaveRemoteKBEntryPayload,
  ): Promise<{ supported: boolean; entry?: RemoteKBEntry }> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<RemoteKBEntry & { error?: string }>(
      node,
      'POST',
      '/api/kb',
      { token, body: payload, timeoutMs: 15_000 },
    );
    if (status === 404 || status === 405 || status === 501) {
      return { supported: false };
    }
    if (status !== 200 && status !== 201) {
      throw new Error(`POST /api/kb 失败 (${status}): ${data?.error || ''}`);
    }
    return { supported: true, entry: data };
  }

  async deleteKBEntryById(
    node: NodePublic,
    id: number,
  ): Promise<{ supported: boolean; deleted: boolean }> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ ok?: boolean; error?: string }>(
      node,
      'DELETE',
      `/api/kb/${id}`,
      { token, timeoutMs: 15_000 },
    );
    if (status === 405 || status === 501) {
      return { supported: false, deleted: false };
    }
    if (status === 404) {
      return { supported: true, deleted: false };
    }
    if (status !== 200) {
      throw new Error(`DELETE /api/kb/${id} 失败 (${status}): ${data?.error || ''}`);
    }
    return { supported: true, deleted: true };
  }

  async deleteKBEntryByCode(
    node: NodePublic,
    code: string,
  ): Promise<{ supported: boolean; existed: boolean; deleted: boolean }> {
    const found = await this.getKBEntry(node, code);
    if (!found.supported) {
      return { supported: false, existed: false, deleted: false };
    }
    if (!found.entry || !found.entry.id) {
      return { supported: true, existed: false, deleted: false };
    }
    const delRes = await this.deleteKBEntryById(node, found.entry.id);
    return { supported: delRes.supported, existed: true, deleted: delRes.deleted };
  }
}
