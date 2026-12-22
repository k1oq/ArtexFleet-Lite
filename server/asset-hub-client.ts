export type AssetHubMatchMode = 'root_domain' | 'exact';
export type AssetHubTargetStatus = 'probing' | 'claimed' | 'dispatched' | 'released';
export type AssetHubHostBlockCategory = 'honeypot' | 'pure_sso' | 'manual_block';

export interface AssetHubTargetInput {
  target_key: string;
  root_key?: string;
  display_value?: string;
  scope_kind?: string;
  source_file?: string;
  batch_id?: string;
  item_id?: string;
  first_seen_at?: string;
}

export interface AssetHubConflictItem {
  input_key: string;
  target_key: string;
  root_key: string;
  matched_key: string;
  matched_by: 'target_key' | 'root_key';
  status: AssetHubTargetStatus;
  owner_client_id: string;
  owner_label: string;
  source_file: string;
  first_seen_at: string;
  lease_expires_at: string;
}

export interface AssetHubRemoteTarget {
  target_key: string;
  root_key: string;
  display_value: string;
  scope_kind: string;
  status: AssetHubTargetStatus;
  owner_client_id: string;
  owner_label: string;
  source_file: string;
  batch_id: string;
  item_id: string;
  node_name: string;
  remote_task_id: string;
  lease_expires_at: string;
  expires_at: string;
  first_seen_at: string;
  updated_at: string;
  seq: number;
}

export interface AssetHubRemoteHostProfile {
  host_key: string;
  category: AssetHubHostBlockCategory;
  reason: string;
  source_node_name: string;
  source_task_id: string;
  source_task_name: string;
  evidence: string;
  hit_count: number;
  owner_client_id: string;
  owner_label: string;
  deleted: boolean;
  first_seen_at: string;
  last_seen_at: string;
  updated_at: string;
  seq: number;
}

export interface AssetHubHostProfileInput {
  host_key: string;
  category: AssetHubHostBlockCategory;
  reason?: string;
  source_node_name?: string;
  source_task_id?: string;
  source_task_name?: string;
  evidence?: string;
  hit_count?: number;
  deleted?: boolean;
  first_seen_at?: string;
  last_seen_at?: string;
}

export interface AssetHubCheckResponse {
  ok: true;
  match_mode: AssetHubMatchMode;
  total: number;
  hits: AssetHubConflictItem[];
  fresh_keys: string[];
  server_seq: number;
}

export interface AssetHubClaimResponse {
  ok: true;
  mode: 'probing' | 'claimed' | 'dispatched';
  match_mode: AssetHubMatchMode;
  total: number;
  accepted: Array<{
    input_key: string;
    target_key: string;
    root_key: string;
    display_value: string;
    status: AssetHubTargetStatus;
    seq: number;
  }>;
  conflicts: AssetHubConflictItem[];
  invalid: string[];
  server_seq: number;
}

export interface AssetHubPullResponse {
  ok: true;
  since_seq: number;
  next_seq: number;
  server_seq: number;
  has_more: boolean;
  targets: AssetHubRemoteTarget[];
  host_profiles: AssetHubRemoteHostProfile[];
}

export interface AssetHubPushResponse {
  ok: true;
  inserted_targets: number;
  skipped_conflicts: number;
  released_targets: number;
  upserted_host_profiles: number;
  server_seq: number;
}

export interface AssetHubMeResponse {
  ok: true;
  client: {
    id: string;
    label: string;
    enabled: boolean;
    last_seen_at: string;
    last_pull_seq: number;
  };
  is_admin: boolean;
  server_seq: number;
  default_match_mode: AssetHubMatchMode;
}

export class AssetHubUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssetHubUnavailableError';
  }
}

export interface AssetHubClientOptions {
  baseUrl: string;
  token?: string;
  clientId?: string;
  clientLabel?: string;
  timeoutMs?: number;
}

const CHUNK_SIZE = 1500;

export class AssetHubClient {
  public readonly baseUrl: string;
  private readonly token: string;
  private readonly clientId: string;
  private readonly clientLabel: string;
  private readonly timeoutMs: number;

  constructor(opts: AssetHubClientOptions) {
    this.baseUrl = (opts.baseUrl || '').trim().replace(/\/+$/, '');
    this.token = (opts.token || '').trim();
    this.clientId = (opts.clientId || '').trim();
    this.clientLabel = (opts.clientLabel || '').trim();
    this.timeoutMs = Math.max(1500, Math.min(30_000, Number(opts.timeoutMs) || 5000));
  }

  isConfigured(): boolean {
    return Boolean(this.baseUrl);
  }

  private buildHeaders(hasBody: boolean): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (hasBody) headers['Content-Type'] = 'application/json';
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (this.clientId) headers['X-Fleet-Client-Id'] = this.clientId;
    if (this.clientLabel) headers['X-Fleet-Client-Label'] = this.clientLabel;
    return headers;
  }

  private async requestJson<T>(
    method: 'GET' | 'POST',
    endpoint: string,
    body?: unknown,
    timeoutOverrideMs?: number,
  ): Promise<T> {
    if (!this.baseUrl) {
      throw new AssetHubUnavailableError('ASSET_HUB_URL 未配置');
    }
    const url = `${this.baseUrl}${endpoint}`;
    const timeoutMs = timeoutOverrideMs ?? this.timeoutMs;
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: this.buildHeaders(body !== undefined),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new AssetHubUnavailableError(
        `连接资产同步中枢失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const text = await res.text().catch(() => '');
    let parsed: Record<string, unknown> | null = null;
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      const errMsg = typeof parsed?.error === 'string' ? parsed.error : text.slice(0, 160) || `HTTP ${res.status}`;
      throw new AssetHubUnavailableError(`资产同步中枢返回 HTTP ${res.status}: ${errMsg}`);
    }
    if (!parsed || parsed.ok !== true) {
      throw new AssetHubUnavailableError('资产同步中枢返回非法响应');
    }
    return parsed as unknown as T;
  }

  async getMe(): Promise<AssetHubMeResponse> {
    return this.requestJson<AssetHubMeResponse>('GET', '/v1/me');
  }

  async checkTargets(req: {
    targets: AssetHubTargetInput[];
    match_mode?: AssetHubMatchMode;
    exclude_batch_id?: string;
  }): Promise<AssetHubCheckResponse> {
    if (req.targets.length === 0) {
      return {
        ok: true,
        match_mode: req.match_mode || 'root_domain',
        total: 0,
        hits: [],
        fresh_keys: [],
        server_seq: 0,
      };
    }
    const allHits: AssetHubConflictItem[] = [];
    const allFresh: string[] = [];
    let total = 0;
    let serverSeq = 0;
    let matchMode: AssetHubMatchMode = req.match_mode || 'root_domain';

    for (let i = 0; i < req.targets.length; i += CHUNK_SIZE) {
      const chunk = req.targets.slice(i, i + CHUNK_SIZE);
      const res = await this.requestJson<AssetHubCheckResponse>('POST', '/v1/targets/check', {
        targets: chunk,
        ...(req.match_mode ? { match_mode: req.match_mode } : {}),
        ...(req.exclude_batch_id ? { exclude_batch_id: req.exclude_batch_id } : {}),
      });
      matchMode = res.match_mode;
      total += res.total;
      serverSeq = Math.max(serverSeq, res.server_seq);
      allHits.push(...res.hits);
      allFresh.push(...res.fresh_keys);
    }

    return {
      ok: true,
      match_mode: matchMode,
      total,
      hits: allHits,
      fresh_keys: allFresh,
      server_seq: serverSeq,
    };
  }

  async claimTargets(req: {
    targets: AssetHubTargetInput[];
    mode?: 'probing' | 'claimed' | 'dispatched';
    match_mode?: AssetHubMatchMode;
    batch_id?: string;
    source_file?: string;
    lease_sec?: number;
    ttl_days?: number;
    node_name?: string;
    remote_task_id?: string;
  }): Promise<AssetHubClaimResponse> {
    const mode = req.mode || 'claimed';
    if (req.targets.length === 0) {
      return {
        ok: true,
        mode,
        match_mode: req.match_mode || 'root_domain',
        total: 0,
        accepted: [],
        conflicts: [],
        invalid: [],
        server_seq: 0,
      };
    }

    const accepted: AssetHubClaimResponse['accepted'] = [];
    const conflicts: AssetHubConflictItem[] = [];
    const invalid: string[] = [];
    let total = 0;
    let serverSeq = 0;
    let matchMode: AssetHubMatchMode = req.match_mode || 'root_domain';

    for (let i = 0; i < req.targets.length; i += CHUNK_SIZE) {
      const chunk = req.targets.slice(i, i + CHUNK_SIZE);
      const res = await this.requestJson<AssetHubClaimResponse>('POST', '/v1/targets/claim', {
        targets: chunk,
        mode,
        ...(req.match_mode ? { match_mode: req.match_mode } : {}),
        ...(req.batch_id ? { batch_id: req.batch_id } : {}),
        ...(req.source_file ? { source_file: req.source_file } : {}),
        ...(req.lease_sec ? { lease_sec: req.lease_sec } : {}),
        ...(req.ttl_days !== undefined ? { ttl_days: req.ttl_days } : {}),
        ...(req.node_name ? { node_name: req.node_name } : {}),
        ...(req.remote_task_id ? { remote_task_id: req.remote_task_id } : {}),
      });
      matchMode = res.match_mode;
      total += res.total;
      serverSeq = Math.max(serverSeq, res.server_seq);
      accepted.push(...res.accepted);
      conflicts.push(...res.conflicts);
      invalid.push(...res.invalid);
    }

    return {
      ok: true,
      mode,
      match_mode: matchMode,
      total,
      accepted,
      conflicts,
      invalid,
      server_seq: serverSeq,
    };
  }

  async confirmTargets(req: {
    target_keys: string[];
    status?: 'claimed' | 'dispatched';
    batch_id?: string;
    source_file?: string;
    node_name?: string;
    remote_task_id?: string;
    ttl_days?: number;
  }): Promise<{ ok: true; confirmed: number; server_seq: number }> {
    if (req.target_keys.length === 0) {
      return { ok: true, confirmed: 0, server_seq: 0 };
    }
    let confirmed = 0;
    let serverSeq = 0;
    for (let i = 0; i < req.target_keys.length; i += CHUNK_SIZE) {
      const chunk = req.target_keys.slice(i, i + CHUNK_SIZE);
      const res = await this.requestJson<{ ok: true; confirmed: number; server_seq: number }>(
        'POST',
        '/v1/targets/confirm',
        {
          target_keys: chunk,
          status: req.status || 'dispatched',
          ...(req.batch_id ? { batch_id: req.batch_id } : {}),
          ...(req.source_file ? { source_file: req.source_file } : {}),
          ...(req.node_name ? { node_name: req.node_name } : {}),
          ...(req.remote_task_id ? { remote_task_id: req.remote_task_id } : {}),
          ...(req.ttl_days !== undefined ? { ttl_days: req.ttl_days } : {}),
        },
      );
      confirmed += res.confirmed;
      serverSeq = Math.max(serverSeq, res.server_seq);
    }
    return { ok: true, confirmed, server_seq: serverSeq };
  }

  async releaseTargets(req: {
    target_keys?: string[];
    batch_id?: string;
    source_file?: string;
    item_id?: string;
    probing_only?: boolean;
  }): Promise<{ ok: true; released: number; server_seq: number }> {
    return this.requestJson<{ ok: true; released: number; server_seq: number }>(
      'POST',
      '/v1/targets/release',
      req,
    );
  }

  async pushSync(req: {
    targets?: AssetHubTargetInput[];
    released_target_keys?: string[];
    host_profiles?: AssetHubHostProfileInput[];
    ttl_days?: number;
  }): Promise<AssetHubPushResponse> {
    return this.requestJson<AssetHubPushResponse>(
      'POST',
      '/v1/sync/push',
      req,
      Math.max(this.timeoutMs, 15_000),
    );
  }

  async pullSync(sinceSeq: number, limit = 1000): Promise<AssetHubPullResponse> {
    const q = new URLSearchParams({
      since_seq: String(Math.max(0, Math.floor(sinceSeq))),
      limit: String(Math.max(1, Math.min(5000, Math.floor(limit)))),
    });
    return this.requestJson<AssetHubPullResponse>(
      'GET',
      `/v1/sync/pull?${q.toString()}`,
      undefined,
      Math.max(this.timeoutMs, 15_000),
    );
  }
}
