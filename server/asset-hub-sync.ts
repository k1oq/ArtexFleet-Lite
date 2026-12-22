import crypto from 'node:crypto';
import os from 'node:os';
import {
  AssetHubClient,
  type AssetHubConflictItem,
  type AssetHubHostProfileInput,
  type AssetHubMatchMode,
  type AssetHubTargetInput,
} from './asset-hub-client.js';
import type { FleetConfig } from './config.js';
import { maskSecret } from './crypto.js';
import type { FleetDB } from './db.js';
import { normalizeRegistryRootOrIp } from './phase3.js';

export interface AssetHubPublicConfig {
  enabled: boolean;
  url: string;
  has_token: boolean;
  token_masked: string;
  match_mode: AssetHubMatchMode;
  ttl_days: number;
  sync_interval_sec: number;
  client_id: string;
  client_label: string;
  source: 'ui' | 'env' | 'none';
}

export interface AssetHubConfigPatch {
  enabled?: boolean;
  url?: string;
  token?: string;
  clear_token?: boolean;
  match_mode?: AssetHubMatchMode;
  ttl_days?: number;
  sync_interval_sec?: number;
  client_id?: string;
  client_label?: string;
}

export interface AssetHubSyncStatus {
  enabled: boolean;
  url: string;
  match_mode: AssetHubMatchMode;
  sync_interval_sec: number;
  client_id: string;
  client_label: string;
  running: boolean;
  initial_backfill_done: boolean;
  last_seq: number;
  server_seq: number;
  outbox_pending: number;
  last_sync_at: string;
  last_error: string;
  total_pulled_targets: number;
  total_pushed_targets: number;
  total_conflicts_blocked: number;
}

export interface TargetClaimOutcome {
  usedRemote: boolean;
  acceptedKeys: Set<string>;
  conflictKeys: Set<string>;
  conflictDetails: Map<string, AssetHubConflictItem>;
  error?: string;
}

export interface TargetCheckOutcome {
  usedRemote: boolean;
  conflictKeys: Set<string>;
  conflictDetails: Map<string, AssetHubConflictItem>;
  error?: string;
}

function deriveRootKeyForTarget(rawKey: string, displayValue?: string): string | undefined {
  const norm = normalizeRegistryRootOrIp(rawKey) || (displayValue ? normalizeRegistryRootOrIp(displayValue) : null);
  return norm ? norm.target_key : undefined;
}

export function formatConflictOwnersSummary(
  conflicts: Iterable<AssetHubConflictItem>,
  maxOwners = 4,
): string {
  const counts = new Map<string, number>();
  for (const c of conflicts) {
    const label = (c.owner_label || c.owner_client_id || '其他Fleet').trim();
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  if (counts.size === 0) return '';
  const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  const top = sorted.slice(0, maxOwners).map(([name, cnt]) => `${name}(${cnt})`);
  if (sorted.length > maxOwners) top.push(`等${sorted.length}个Fleet`);
  return `已被 ${top.join('、')} 命中`;
}

export class AssetHubSyncService {
  private readonly db: FleetDB;
  private readonly envConfig: FleetConfig;
  private readonly customClientOverride?: AssetHubClient | null;
  private client: AssetHubClient | null = null;
  private enabledFlag = false;
  private matchMode: AssetHubMatchMode = 'exact';
  private syncIntervalSec = 20;
  private ttlDays = 30;
  private hubUrl = '';
  private hubToken = '';
  private configSource: 'ui' | 'env' | 'none' = 'none';

  private clientId = '';
  private clientLabel = '';
  private identityVerified = false;
  private running = false;
  private lastSyncAt = '';
  private lastError = '';
  private serverSeq = 0;
  private totalPulledTargets = 0;
  private totalPushedTargets = 0;
  private totalConflictsBlocked = 0;

  constructor(db: FleetDB, config: FleetConfig, customClient?: AssetHubClient | null) {
    this.db = db;
    this.envConfig = config;
    this.customClientOverride = customClient;
    this.reloadConfigFromDbOrEnv();
  }

  private ensureAutoInstanceIdentity(): { id: string; label: string } {
    const existingId = this.db.getSimpleSetting('asset_hub_auto_client_id_v1').trim();
    const existingLabel = this.db.getSimpleSetting('asset_hub_auto_client_label_v1').trim();
    if (existingId) {
      return { id: existingId, label: existingLabel || existingId };
    }
    const rawHost = (os.hostname() || 'fleet')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 20) || 'fleet';
    const suffix = crypto.randomBytes(3).toString('hex');
    const id = `fleet-${rawHost}-${suffix}`;
    const label = `Fleet(${rawHost}-${suffix})`;
    this.db.setSimpleSetting('asset_hub_auto_client_id_v1', id);
    this.db.setSimpleSetting('asset_hub_auto_client_label_v1', label);
    return { id, label };
  }

  reloadConfigFromDbOrEnv(): void {
    this.identityVerified = false;
    const stored = this.db.getAssetHubStoredConfig();
    const envUrl = (this.envConfig.assetHubUrl || '').trim().replace(/\/+$/, '');
    const envToken = (this.envConfig.assetHubToken || '').trim();
    const envMatchMode: AssetHubMatchMode = this.envConfig.assetHubMatchMode === 'root_domain' ? 'root_domain' : 'exact';
    const envInterval = Math.max(5, Number(this.envConfig.assetHubSyncIntervalSec) || 20);
    const envTtl =
      this.envConfig.assetHubTtlDays !== undefined && Number.isFinite(Number(this.envConfig.assetHubTtlDays))
        ? Math.max(0, Number(this.envConfig.assetHubTtlDays))
        : 30;

    if (stored) {
      this.configSource = 'ui';
      this.enabledFlag = Boolean(stored.enabled && stored.url);
      this.hubUrl = stored.url;
      this.hubToken = stored.token || (stored.url === envUrl ? envToken : '');
      this.matchMode = stored.match_mode;
      this.syncIntervalSec = stored.sync_interval_sec;
      this.ttlDays = stored.ttl_days;
      this.clientId = stored.client_id || (this.envConfig.assetHubClientId || '').trim();
      this.clientLabel = stored.client_label || (this.envConfig.assetHubClientLabel || '').trim();
    } else if (envUrl) {
      this.configSource = 'env';
      // Keep default shared hub URL pre-filled, but only auto-enable env sync once a token is also configured
      this.enabledFlag = Boolean(envToken);
      this.hubUrl = envUrl;
      this.hubToken = envToken;
      this.matchMode = envMatchMode;
      this.syncIntervalSec = envInterval;
      this.ttlDays = envTtl;
      this.clientId = (this.envConfig.assetHubClientId || '').trim();
      this.clientLabel = (this.envConfig.assetHubClientLabel || '').trim();
    } else {
      this.configSource = 'none';
      this.enabledFlag = false;
      this.hubUrl = '';
      this.hubToken = '';
      this.matchMode = envMatchMode;
      this.syncIntervalSec = envInterval;
      this.ttlDays = envTtl;
      this.clientId = '';
      this.clientLabel = '';
    }

    if (this.enabledFlag && this.hubUrl && !this.clientId) {
      const autoIdentity = this.ensureAutoInstanceIdentity();
      this.clientId = autoIdentity.id;
      if (!this.clientLabel) this.clientLabel = autoIdentity.label;
    }

    if (this.customClientOverride !== undefined) {
      this.client = this.customClientOverride;
      this.enabledFlag = Boolean(this.client && this.client.isConfigured());
    } else if (this.enabledFlag && this.hubUrl) {
      this.client = new AssetHubClient({
        baseUrl: this.hubUrl,
        token: this.hubToken,
        clientId: this.clientId,
        clientLabel: this.clientLabel,
        timeoutMs: this.envConfig.assetHubTimeoutMs,
      });
    } else {
      this.client = null;
    }
  }

  getPublicConfig(): AssetHubPublicConfig {
    return {
      enabled: this.enabledFlag,
      url: this.hubUrl,
      has_token: Boolean(this.hubToken),
      token_masked: this.hubToken ? maskSecret(this.hubToken) : '',
      match_mode: this.matchMode,
      ttl_days: this.ttlDays,
      sync_interval_sec: this.syncIntervalSec,
      client_id: this.clientId,
      client_label: this.clientLabel,
      source: this.configSource,
    };
  }

  updateConfig(patch: AssetHubConfigPatch): { config: AssetHubPublicConfig; status: AssetHubSyncStatus } {
    const prevUrl = this.hubUrl;
    const effectiveBase = this.db.getAssetHubStoredConfig() || {
      enabled: this.enabledFlag || Boolean(patch.url),
      url: this.hubUrl,
      token: this.hubToken,
      match_mode: this.matchMode,
      ttl_days: this.ttlDays,
      sync_interval_sec: this.syncIntervalSec,
      client_id: this.clientId,
      client_label: this.clientLabel,
    };
    const nextUrl = patch.url !== undefined ? String(patch.url || '').trim().replace(/\/+$/, '') : effectiveBase.url;
    if (nextUrl && !/^https?:\/\/[^/\s]+/i.test(nextUrl)) {
      throw new Error('中心资产池地址必须以 http:// 或 https:// 开头');
    }
    const tokenToPersist =
      patch.clear_token
        ? undefined
        : typeof patch.token === 'string' && patch.token.trim() !== ''
          ? patch.token.trim()
          : !this.db.getAssetHubStoredConfig() && effectiveBase.token
            ? effectiveBase.token
            : undefined;
    this.db.saveAssetHubStoredConfig({
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : effectiveBase.enabled,
      url: nextUrl,
      ...(tokenToPersist !== undefined ? { token: tokenToPersist } : {}),
      ...(patch.clear_token ? { clear_token: true } : {}),
      match_mode: patch.match_mode ?? effectiveBase.match_mode,
      ttl_days: patch.ttl_days ?? effectiveBase.ttl_days,
      sync_interval_sec: patch.sync_interval_sec ?? effectiveBase.sync_interval_sec,
      client_id: patch.client_id ?? effectiveBase.client_id,
      client_label: patch.client_label ?? effectiveBase.client_label,
    });
    if (nextUrl !== prevUrl) {
      this.serverSeq = 0;
      this.lastError = '';
    }
    this.reloadConfigFromDbOrEnv();
    return { config: this.getPublicConfig(), status: this.getStatus() };
  }

  async testConnection(override?: {
    url?: string;
    token?: string;
    client_id?: string;
    client_label?: string;
  }): Promise<{
    ok: boolean;
    client_id?: string;
    client_label?: string;
    server_seq?: number;
    default_match_mode?: AssetHubMatchMode;
    error?: string;
  }> {
    const url = (override?.url !== undefined ? override.url : this.hubUrl).trim().replace(/\/+$/, '');
    const token = (override?.token && override.token.trim() ? override.token : this.hubToken).trim();
    if (!url) {
      return { ok: false, error: '请先填写中心资产池地址 (ASSET_HUB_URL)' };
    }
    if (!/^https?:\/\/[^/\s]+/i.test(url)) {
      return { ok: false, error: '地址格式无效，需以 http:// 或 https:// 开头' };
    }
    const probe = new AssetHubClient({
      baseUrl: url,
      token,
      clientId: override?.client_id || this.clientId,
      clientLabel: override?.client_label || this.clientLabel,
      timeoutMs: Math.min(8000, this.envConfig.assetHubTimeoutMs || 5000),
    });
    try {
      const me = await probe.getMe();
      return {
        ok: true,
        client_id: me.client.id,
        client_label: me.client.label || me.client.id,
        server_seq: me.server_seq,
        default_match_mode: me.default_match_mode,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  isEnabled(): boolean {
    return Boolean(this.enabledFlag && this.client && this.client.isConfigured());
  }

  getSyncIntervalSec(): number {
    return this.syncIntervalSec;
  }

  getMatchMode(): AssetHubMatchMode {
    return this.matchMode;
  }

  getTtlDays(): number {
    return this.ttlDays;
  }

  private getSeqSettingKey(): string {
    return `asset_hub_last_seq::${this.hubUrl}`;
  }

  private getBackfillSettingKey(): string {
    return `asset_hub_backfilled_v1::${this.hubUrl}`;
  }

  private getLastSeq(): number {
    const raw = this.db.getSimpleSetting(this.getSeqSettingKey());
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }

  private setLastSeq(seq: number): void {
    this.db.setSimpleSetting(this.getSeqSettingKey(), String(Math.max(0, Math.floor(seq))));
  }

  getStatus(): AssetHubSyncStatus {
    return {
      enabled: this.isEnabled(),
      url: this.hubUrl,
      match_mode: this.matchMode,
      sync_interval_sec: this.syncIntervalSec,
      client_id: this.clientId,
      client_label: this.clientLabel,
      running: this.running,
      initial_backfill_done: Boolean(this.hubUrl && this.db.getSimpleSetting(this.getBackfillSettingKey()) === '1'),
      last_seq: this.hubUrl ? this.getLastSeq() : 0,
      server_seq: this.serverSeq,
      outbox_pending: this.db.countAssetHubOutbox(),
      last_sync_at: this.lastSyncAt,
      last_error: this.lastError,
      total_pulled_targets: this.totalPulledTargets,
      total_pushed_targets: this.totalPushedTargets,
      total_conflicts_blocked: this.totalConflictsBlocked,
    };
  }

  private enrichTargetInputs(items: AssetHubTargetInput[]): AssetHubTargetInput[] {
    return items.map((item) => ({
      ...item,
      root_key: item.root_key || deriveRootKeyForTarget(item.target_key, item.display_value),
    }));
  }

  /**
   * Read-only check against the central mutual pool (falls back cleanly when offline).
   */
  async checkTargets(
    targets: AssetHubTargetInput[],
    opts?: { matchMode?: AssetHubMatchMode; excludeBatchId?: string },
  ): Promise<TargetCheckOutcome> {
    const conflictKeys = new Set<string>();
    const conflictDetails = new Map<string, AssetHubConflictItem>();
    if (!this.client || !this.isEnabled() || targets.length === 0) {
      return { usedRemote: false, conflictKeys, conflictDetails };
    }
    try {
      const effectiveMode = opts?.matchMode ?? this.matchMode;
      const res = await this.client.checkTargets({
        targets: this.enrichTargetInputs(targets),
        match_mode: effectiveMode,
        exclude_batch_id: opts?.excludeBatchId,
      });
      this.serverSeq = Math.max(this.serverSeq, res.server_seq);
      for (const hit of res.hits) {
        conflictKeys.add(hit.input_key);
        conflictKeys.add(hit.target_key);
        conflictDetails.set(hit.input_key, hit);
        conflictDetails.set(hit.target_key, hit);
        if (effectiveMode === 'root_domain' && hit.root_key) {
          conflictKeys.add(hit.root_key);
          conflictDetails.set(hit.root_key, hit);
        }
      }
      return { usedRemote: true, conflictKeys, conflictDetails };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      return { usedRemote: false, conflictKeys, conflictDetails, error: msg };
    }
  }

  /**
   * Claim short-lived probing leases before DNS/HTTP liveness probing
   * so concurrent Fleets do not waste probe work on the exact same candidates.
   */
  async claimProbingTargets(
    targets: AssetHubTargetInput[],
    batchId: string,
    leaseSec = 900,
  ): Promise<TargetClaimOutcome> {
    const acceptedKeys = new Set<string>();
    const conflictKeys = new Set<string>();
    const conflictDetails = new Map<string, AssetHubConflictItem>();
    if (!this.client || !this.isEnabled() || targets.length === 0) {
      for (const t of targets) acceptedKeys.add(t.target_key);
      return { usedRemote: false, acceptedKeys, conflictKeys, conflictDetails };
    }
    try {
      const res = await this.client.claimTargets({
        targets: this.enrichTargetInputs(targets),
        mode: 'probing',
        match_mode: this.matchMode,
        batch_id: batchId,
        lease_sec: leaseSec,
      });
      this.serverSeq = Math.max(this.serverSeq, res.server_seq);
      for (const a of res.accepted) {
        acceptedKeys.add(a.input_key);
        acceptedKeys.add(a.target_key);
      }
      for (const c of res.conflicts) {
        conflictKeys.add(c.input_key);
        conflictKeys.add(c.target_key);
        conflictDetails.set(c.input_key, c);
        conflictDetails.set(c.target_key, c);
      }
      this.totalConflictsBlocked += res.conflicts.length;
      return { usedRemote: true, acceptedKeys, conflictKeys, conflictDetails };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      for (const t of targets) acceptedKeys.add(t.target_key);
      return { usedRemote: false, acceptedKeys, conflictKeys, conflictDetails, error: msg };
    }
  }

  /**
   * Core mutual deduplication gate when a Fleet acquires assets:
   * atomically claims fresh assets on the central hub, returning conflicts already hit
   * by other Fleets so the caller removes them from the second asset set.
   * When the hub is unreachable, falls back to local DB and queues accepted items in outbox.
   */
  async claimAcquiredTargets(
    targets: AssetHubTargetInput[],
    opts: {
      batchId?: string;
      sourceFile?: string;
      matchMode?: AssetHubMatchMode;
      mode?: 'claimed' | 'dispatched';
    } = {},
  ): Promise<TargetClaimOutcome> {
    const acceptedKeys = new Set<string>();
    const conflictKeys = new Set<string>();
    const conflictDetails = new Map<string, AssetHubConflictItem>();
    if (targets.length === 0) {
      return { usedRemote: false, acceptedKeys, conflictKeys, conflictDetails };
    }

    const enriched = this.enrichTargetInputs(targets);
    if (!this.client || !this.isEnabled()) {
      for (const t of enriched) acceptedKeys.add(t.target_key);
      return { usedRemote: false, acceptedKeys, conflictKeys, conflictDetails };
    }

    const effectiveMode = opts.matchMode ?? this.matchMode;
    try {
      const res = await this.client.claimTargets({
        targets: enriched,
        mode: opts.mode || 'claimed',
        match_mode: effectiveMode,
        batch_id: opts.batchId,
        source_file: opts.sourceFile,
        ttl_days: this.ttlDays,
      });
      this.serverSeq = Math.max(this.serverSeq, res.server_seq);
      this.totalPushedTargets += res.accepted.length;
      this.totalConflictsBlocked += res.conflicts.length;
      for (const a of res.accepted) {
        acceptedKeys.add(a.input_key);
        acceptedKeys.add(a.target_key);
      }
      for (const c of res.conflicts) {
        conflictKeys.add(c.input_key);
        conflictKeys.add(c.target_key);
        conflictDetails.set(c.input_key, c);
        conflictDetails.set(c.target_key, c);
        if (effectiveMode === 'root_domain' && c.root_key) {
          conflictKeys.add(c.root_key);
          conflictDetails.set(c.root_key, c);
        }
      }
      // Mirror remote conflict owners into local DB immediately so local lookups stay fresh
      if (res.conflicts.length > 0) {
        const defaultExp =
          this.ttlDays > 0 ? new Date(Date.now() + this.ttlDays * 24 * 3600 * 1000).toISOString() : '';
        this.db.applyRemoteAssetTargets(
          res.conflicts
            .filter((c) => c.status === 'claimed' || c.status === 'dispatched')
            .map((c) => ({
              target_key: c.matched_key || c.target_key,
              root_key: c.root_key,
              display_value: (c.matched_key || c.target_key).replace(/^(?:domain|ip|cidr|url):/, ''),
              scope_kind: (c.matched_key || c.target_key).startsWith('domain:') ? 'subdomain' : 'auto',
              source_file: `[hub:${c.owner_label || c.owner_client_id}] ${c.source_file || ''}`.trim(),
              batch_id: `hub:${c.owner_client_id}`,
              item_id: '',
              first_seen_at: c.first_seen_at,
              expires_at: defaultExp,
            })),
          { mirrorRootKey: effectiveMode === 'root_domain' },
        );
      }
      this.lastError = '';
      return { usedRemote: true, acceptedKeys, conflictKeys, conflictDetails };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      // Offline graceful fallback: accept targets not in local DB and enqueue into outbox for later push
      const localLookupKeys =
        effectiveMode === 'root_domain'
          ? enriched.flatMap((t) => (t.root_key && t.root_key !== t.target_key ? [t.target_key, t.root_key] : [t.target_key]))
          : enriched.map((t) => t.target_key);
      const localKeys = this.db.findExistingAssetTargets(localLookupKeys);
      const toQueue: AssetHubTargetInput[] = [];
      for (const t of enriched) {
        if (
          localKeys.has(t.target_key) ||
          (effectiveMode === 'root_domain' && t.root_key && localKeys.has(t.root_key))
        ) {
          conflictKeys.add(t.target_key);
        } else {
          acceptedKeys.add(t.target_key);
          toQueue.push({
            ...t,
            batch_id: t.batch_id || opts.batchId || '',
            source_file: t.source_file || opts.sourceFile || '',
          });
        }
      }
      if (toQueue.length > 0) {
        this.db.enqueueAssetHubOutbox('push_targets', { targets: toQueue });
      }
      return { usedRemote: false, acceptedKeys, conflictKeys, conflictDetails, error: msg };
    }
  }

  /**
   * Upgrade targets to `dispatched` on the hub after a task is successfully created on an ArtexStar node.
   */
  async confirmDispatchedTargets(
    targetKeys: string[],
    meta: { batchId?: string; sourceFile?: string; nodeName?: string; remoteTaskId?: string } = {},
  ): Promise<void> {
    if (!this.client || !this.isEnabled() || targetKeys.length === 0) return;
    const unique = Array.from(new Set(targetKeys.filter(Boolean)));
    if (unique.length === 0) return;
    try {
      const res = await this.client.confirmTargets({
        target_keys: unique,
        status: 'dispatched',
        batch_id: meta.batchId,
        source_file: meta.sourceFile,
        node_name: meta.nodeName,
        remote_task_id: meta.remoteTaskId,
        ttl_days: this.ttlDays,
      });
      this.serverSeq = Math.max(this.serverSeq, res.server_seq);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.db.enqueueAssetHubOutbox('push_targets', {
        targets: unique.map((k) => ({
          target_key: k,
          root_key: deriveRootKeyForTarget(k),
          batch_id: meta.batchId || '',
          source_file: meta.sourceFile || '',
        })),
      });
    }
  }

  async releaseTargets(req: {
    targetKeys?: string[];
    batchId?: string;
    sourceFile?: string;
    itemId?: string;
    probingOnly?: boolean;
  }): Promise<void> {
    if (!this.client || !this.isEnabled()) return;
    const payload = {
      ...(req.targetKeys && req.targetKeys.length > 0 ? { target_keys: req.targetKeys } : {}),
      ...(req.batchId ? { batch_id: req.batchId } : {}),
      ...(req.sourceFile ? { source_file: req.sourceFile } : {}),
      ...(req.itemId ? { item_id: req.itemId } : {}),
      ...(req.probingOnly ? { probing_only: true } : {}),
    };
    if (Object.keys(payload).length === 0) return;
    try {
      const res = await this.client.releaseTargets(payload);
      this.serverSeq = Math.max(this.serverSeq, res.server_seq);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      if (!req.probingOnly && req.targetKeys && req.targetKeys.length > 0) {
        this.db.enqueueAssetHubOutbox('release_targets', { target_keys: req.targetKeys });
      }
    }
  }

  async pushHostProfiles(profiles: AssetHubHostProfileInput[]): Promise<void> {
    if (!this.client || !this.isEnabled() || profiles.length === 0) return;
    try {
      const res = await this.client.pushSync({ host_profiles: profiles });
      this.serverSeq = Math.max(this.serverSeq, res.server_seq);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.db.enqueueAssetHubOutbox('push_host_profiles', { host_profiles: profiles });
    }
  }

  /**
   * Periodic bidirectional sync tick:
   * 1) Identify client on hub (/v1/me)
   * 2) One-time historical backfill of local dispatched_asset_targets + global_host_profiles
   * 3) Flush offline outbox
   * 4) Incremental pull from since_seq into local fleet.db
   */
  async tickSync(): Promise<AssetHubSyncStatus> {
    if (!this.client || !this.isEnabled() || this.running) {
      return this.getStatus();
    }
    this.running = true;
    try {
      // 0. Prune locally expired targets (default 30-day TTL) so re-scanning is always unblocked
      this.db.pruneExpiredAssetTargets(this.ttlDays);

      // 1. Identify authoritative client identity from hub once per config reload
      if (!this.identityVerified) {
        const me = await this.client.getMe();
        this.clientId = me.client.id;
        this.clientLabel = me.client.label || me.client.id;
        this.serverSeq = Math.max(this.serverSeq, me.server_seq);
        this.identityVerified = true;
      }

      // 2. One-time initial backfill of existing local pool so all Fleets immediately share historical hits
      if (this.db.getSimpleSetting(this.getBackfillSettingKey()) !== '1') {
        const existingTargets = this.db.listAllAssetTargets();
        for (let i = 0; i < existingTargets.length; i += 1000) {
          const chunk = existingTargets.slice(i, i + 1000);
          const pushRes = await this.client.pushSync({
            targets: chunk.map((t) => ({
              target_key: t.target_key,
              root_key: deriveRootKeyForTarget(t.target_key, t.display_value),
              display_value: t.display_value,
              scope_kind: t.scope_kind,
              source_file: t.source_file,
              batch_id: t.batch_id,
              item_id: t.item_id,
              first_seen_at: t.first_seen_at,
            })),
            ttl_days: this.ttlDays,
          });
          this.totalPushedTargets += pushRes.inserted_targets;
          this.serverSeq = Math.max(this.serverSeq, pushRes.server_seq);
        }

        const existingHosts = this.db.listGlobalHostProfiles({ limit: 5000 }).items;
        for (let i = 0; i < existingHosts.length; i += 500) {
          const chunk = existingHosts.slice(i, i + 500);
          const pushRes = await this.client.pushSync({
            host_profiles: chunk.map((h) => ({
              host_key: h.host_key,
              category: h.category,
              reason: h.reason,
              source_node_name: h.source_node_name,
              source_task_id: h.source_task_id,
              source_task_name: h.source_task_name,
              evidence: h.evidence,
              hit_count: h.hit_count,
              first_seen_at: h.first_seen_at,
              last_seen_at: h.last_seen_at,
            })),
          });
          this.serverSeq = Math.max(this.serverSeq, pushRes.server_seq);
        }

        this.db.setSimpleSetting(this.getBackfillSettingKey(), '1');
      }

      // 3. Flush offline outbox
      await this.flushOutbox();

      // 4. Incremental pull loop
      let cursor = this.getLastSeq();
      for (let page = 0; page < 50; page++) {
        const pull = await this.client.pullSync(cursor, 1000);
        this.serverSeq = Math.max(this.serverSeq, pull.server_seq);

        const toUpsert: Array<{
          target_key: string;
          root_key?: string;
          display_value: string;
          scope_kind: string;
          source_file: string;
          batch_id: string;
          item_id: string;
          first_seen_at?: string;
          expires_at?: string;
        }> = [];
        const toRemove: string[] = [];

        for (const t of pull.targets) {
          if (t.status === 'released') {
            toRemove.push(t.target_key);
          } else if (t.status === 'claimed' || t.status === 'dispatched') {
            const fromOther = Boolean(this.clientId && t.owner_client_id && t.owner_client_id !== this.clientId);
            const ownerTag = t.owner_label || t.owner_client_id;
            const sourceFile = fromOther
              ? `[hub:${ownerTag}] ${t.source_file || ''}`.trim()
              : t.source_file || '';
            toUpsert.push({
              target_key: t.target_key,
              root_key: t.root_key,
              display_value: t.display_value,
              scope_kind: t.scope_kind,
              source_file: sourceFile,
              batch_id: fromOther ? `hub:${t.owner_client_id}` : t.batch_id,
              item_id: t.item_id,
              first_seen_at: t.first_seen_at,
              expires_at: t.expires_at,
            });
          }
        }

        if (toUpsert.length > 0) {
          this.totalPulledTargets += this.db.applyRemoteAssetTargets(toUpsert, {
            mirrorRootKey: this.matchMode === 'root_domain',
          });
        }
        if (toRemove.length > 0) {
          this.db.removeRemoteAssetTargetKeys(toRemove);
        }

        for (const hp of pull.host_profiles) {
          if (hp.deleted) {
            this.db.removeGlobalHostProfile(hp.host_key);
          } else {
            this.db.recordGlobalHostProfile({
              host: hp.host_key,
              category: hp.category,
              reason: hp.reason || `[hub:${hp.owner_label || hp.owner_client_id}]`,
              source_node_name: hp.source_node_name || `hub:${hp.owner_label || hp.owner_client_id}`,
              source_task_id: hp.source_task_id,
              source_task_name: hp.source_task_name,
              evidence: hp.evidence,
            });
          }
        }

        cursor = pull.next_seq;
        this.setLastSeq(cursor);
        if (!pull.has_more) break;
      }

      this.lastSyncAt = new Date().toISOString();
      this.lastError = '';
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      this.running = false;
    }

    return this.getStatus();
  }

  private async flushOutbox(): Promise<void> {
    if (!this.client) return;
    const rows = this.db.listAssetHubOutbox(50);
    if (rows.length === 0) return;

    const flushedIds: number[] = [];
    for (const row of rows) {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        flushedIds.push(row.id);
        continue;
      }

      if (row.kind === 'push_targets') {
        const targets = Array.isArray(parsed.targets) ? (parsed.targets as AssetHubTargetInput[]) : [];
        if (targets.length > 0) {
          const res = await this.client.pushSync({ targets, ttl_days: this.ttlDays });
          this.totalPushedTargets += res.inserted_targets;
          this.serverSeq = Math.max(this.serverSeq, res.server_seq);
        }
      } else if (row.kind === 'release_targets') {
        const keys = Array.isArray(parsed.target_keys) ? (parsed.target_keys as string[]) : [];
        if (keys.length > 0) {
          const res = await this.client.pushSync({ released_target_keys: keys });
          this.serverSeq = Math.max(this.serverSeq, res.server_seq);
        }
      } else if (row.kind === 'push_host_profiles') {
        const profiles = Array.isArray(parsed.host_profiles)
          ? (parsed.host_profiles as AssetHubHostProfileInput[])
          : [];
        if (profiles.length > 0) {
          const res = await this.client.pushSync({ host_profiles: profiles });
          this.serverSeq = Math.max(this.serverSeq, res.server_seq);
        }
      }
      flushedIds.push(row.id);
    }

    if (flushedIds.length > 0) {
      this.db.deleteAssetHubOutboxIds(flushedIds);
    }
  }
}
