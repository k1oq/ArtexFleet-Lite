import {
  DEFAULT_DISK_AUTO_CLEANUP_CONFIG,
  DEFAULT_KB_SYNC_CONFIG,
  DEFAULT_TASK_AUTO_COMPLETE_GUARD,
  normalizeTaskLifecycleStatus,
  type FleetDB,
} from './db.js';
import type { AssetHubSyncService, AssetHubSyncStatus } from './asset-hub-sync.js';
import type { FleetOrchestrator } from './deployer.js';
import type { FleetKBSyncService } from './kb-sync.js';
import { hasNewApiAdminCredentials, listNewApiChannels, type NewApiChannelSummary } from './sub2api.js';
import type { TaskCleanupManager } from './task-cleanup.js';
import { taskTiming } from './task-time.js';
import type {
  AutoSyncScopeConfig,
  DiskAutoCleanupConfig,
  DiskAutoCleanupRunSummary,
  InterceptAutoPolicy,
  InterceptAutoPolicySummary,
  InterceptGuardNodeSyncResult,
  KBSyncMode,
  KBSyncRunSummary,
  PendingScopeAutoPolicySummary,
  Sub2ApiSecrets,
  TaskAutoCompleteGuardConfig,
} from './types.js';

const INTERCEPT_POLL_INTERVAL_MS = 10_000;
const GUARD_AUTO_ALLOW_RENEW_INTERVAL_MS = 30 * 60 * 1000;
const GUARD_RETRY_BACKOFF_MS = 2 * 60 * 1000;
const TASK_GUARD_CHECK_INTERVAL_MS = 60_000;
const NEW_API_HEALTH_CHECK_INTERVAL_MS = 5 * 60 * 1000;
const TASK_GUARD_COOLDOWN_MS = 15 * 60 * 1000;
const TASK_GUARD_CHAT_DEFER_MS = 5 * 60 * 1000;
const TASK_GUARD_MAX_PER_TICK = 3;
const ZOMBIE_GOALS_MET_IDLE_MINUTES = 10;
const EMPTY_QUEUE_IDLE_MAX_MINUTES = 25;

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
  const str = String(raw).trim();
  if (!str) return undefined;
  const numeric = Number(str);
  const ms = Number.isFinite(numeric) ? (numeric < 1e12 ? numeric * 1000 : numeric) : Date.parse(str);
  return ms > 0 && Number.isFinite(new Date(ms).getTime()) ? ms : undefined;
}

const POLICY_LABELS: Record<InterceptAutoPolicy, string> = {
  manual: '人工审批',
  allow_all: '默认全批准',
  deny_all: '默认全拒绝',
};

export interface AutoSyncStatus {
  enabled: boolean;
  interval_sec: number;
  intercept_auto_policy: InterceptAutoPolicy;
  pending_scope_auto_policy: InterceptAutoPolicy;
  webhook_configured: boolean;
  running: boolean;
  last_run_at: string;
  last_error: string;
  auto_watch_batches: number;
  last_file_watch_at: string;
  scope: AutoSyncScopeConfig;
  task_guard: TaskAutoCompleteGuardConfig & {
    last_checked_at: string;
    auto_completed_count: number;
    last_triggered_at: string;
    last_triggered_task: string;
  };
  kb_sync?: {
    mode: KBSyncMode;
    interval_hours: number;
    running: boolean;
    last_run_at: string;
    last_error: string;
    last_pulled: number;
    last_pushed: number;
  };
  disk_cleanup?: DiskAutoCleanupConfig & {
    running: boolean;
    last_run_at: string;
    last_error: string;
    last_reclaimed_bytes: number;
    last_removed_task_dirs: number;
    last_nodes_cleaned: number;
  };
  asset_hub?: AssetHubSyncStatus;
}

export class AutoSyncScheduler {
  private readonly db: FleetDB;
  private readonly orchestrator: FleetOrchestrator;
  private readonly kbSync?: FleetKBSyncService;
  private readonly taskCleanup?: TaskCleanupManager;
  private readonly assetHub?: AssetHubSyncService;
  private timer: NodeJS.Timeout | null = null;
  private fileWatchTimer: NodeJS.Timeout | null = null;
  private interceptTimer: NodeJS.Timeout | null = null;
  private kbSyncTimer: NodeJS.Timeout | null = null;
  private diskCleanupTimer: NodeJS.Timeout | null = null;
  private assetHubTimer: NodeJS.Timeout | null = null;
  private running = false;
  private fileWatchRunning = false;
  private interceptRunning = false;
  private pendingScopeRunning = false;
  private kbSyncRunning = false;
  private diskCleanupRunning = false;
  private lastDiskCleanupAt = '';
  private lastDiskCleanupError = '';
  private lastDiskReclaimedBytes = 0;
  private lastDiskRemovedTaskDirs = 0;
  private lastDiskNodesCleaned = 0;
  private lastKbSyncAt = '';
  private lastKbSyncError = '';
  private lastKbPulled = 0;
  private lastKbPushed = 0;
  private lastRunAt = '';
  private lastError = '';
  private lastFileWatchAt = '';
  private lastInterceptCheckAt = '';
  private lastGuardSyncAt = '';
  private lastGuardSyncMs = 0;
  private lastFailedRetryMs = 0;
  private autoHandledCount = 0;
  private lastHandledAt = '';
  private lastPendingScopeCheckAt = '';
  private pendingScopeAutoHandledCount = 0;
  private lastPendingScopeHandledAt = '';
  private lastGuardSyncNodes: InterceptGuardNodeSyncResult[] = [];
  private readonly seenInterceptKeys = new Set<string>();
  private lastTaskGuardCheckMs = 0;
  private lastTaskGuardCheckAt = '';
  private autoCompletedCount = 0;
  private lastTaskGuardTriggeredAt = '';
  private lastTaskGuardTriggeredTask = '';
  private readonly taskGuardCooldown = new Map<string, number>();
  private lastNewApiHealthCheckMs = 0;
  private lastNewApiAlertSignature = '';
  private lastRotationMaintenanceMs = 0;
  private readonly listNewApiChannelsFn: (secrets: Sub2ApiSecrets) => Promise<NewApiChannelSummary[]>;
  private afterCredentialSyncHook?: (nodeIds?: string[]) => void;
  private rotationPoolMaintenanceHook?: () => Promise<void>;

  constructor(
    db: FleetDB,
    orchestrator: FleetOrchestrator,
    opts?: {
      listNewApiChannels?: (secrets: Sub2ApiSecrets) => Promise<NewApiChannelSummary[]>;
      kbSync?: FleetKBSyncService;
      taskCleanup?: TaskCleanupManager;
      assetHub?: AssetHubSyncService;
    },
  ) {
    this.db = db;
    this.orchestrator = orchestrator;
    this.kbSync = opts?.kbSync;
    this.taskCleanup = opts?.taskCleanup;
    this.assetHub = opts?.assetHub;
    this.listNewApiChannelsFn = opts?.listNewApiChannels ?? listNewApiChannels;
  }

  setAfterCredentialSyncHook(fn: (nodeIds?: string[]) => void): void {
    this.afterCredentialSyncHook = fn;
  }

  setRotationPoolMaintenanceHook(fn?: () => Promise<void>): void {
    this.rotationPoolMaintenanceHook = fn;
  }

  start(): void {
    this.reconfigure();
    const settings = this.db.getFleetSettings();
    if ((settings.intercept_auto_policy || 'manual') === 'allow_all') {
      void this.tickInterceptAutoPolicy({ forceGuardSync: true });
    }
    if ((settings.pending_scope_auto_policy || 'manual') !== 'manual') {
      void this.tickPendingScopeAutoPolicy();
    }
    if (this.assetHub?.isEnabled()) {
      void this.assetHub.tickSync();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.fileWatchTimer) {
      clearInterval(this.fileWatchTimer);
      this.fileWatchTimer = null;
    }
    if (this.interceptTimer) {
      clearInterval(this.interceptTimer);
      this.interceptTimer = null;
    }
    if (this.kbSyncTimer) {
      clearInterval(this.kbSyncTimer);
      this.kbSyncTimer = null;
    }
    if (this.diskCleanupTimer) {
      clearInterval(this.diskCleanupTimer);
      this.diskCleanupTimer = null;
    }
    if (this.assetHubTimer) {
      clearInterval(this.assetHubTimer);
      this.assetHubTimer = null;
    }
    this.orchestrator.clearPendingScopeNotifyTimers();
  }

  private hasBackgroundPipelineEnabled(): boolean {
    const settings = this.db.getFleetSettings();
    if (settings.auto_sync_enabled) return true;
    const activeWatch = this.db
      .listFileDispatchBatches({ status: 'active' })
      .some((b) => b.auto_watch && b.counts.pending > 0);
    if (activeWatch) return true;
    return false;
  }

  reconfigure(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.fileWatchTimer) {
      clearInterval(this.fileWatchTimer);
      this.fileWatchTimer = null;
    }
    if (this.interceptTimer) {
      clearInterval(this.interceptTimer);
      this.interceptTimer = null;
    }
    if (this.kbSyncTimer) {
      clearInterval(this.kbSyncTimer);
      this.kbSyncTimer = null;
    }
    if (this.diskCleanupTimer) {
      clearInterval(this.diskCleanupTimer);
      this.diskCleanupTimer = null;
    }
    if (this.assetHubTimer) {
      clearInterval(this.assetHubTimer);
      this.assetHubTimer = null;
    }
    const settings = this.db.getFleetSettings();
    const hasEnabledHooks = this.db.listStatusHookRules().some((r) => r.enabled);
    const hasTaskGuard = Boolean(settings.task_auto_complete_guard?.enabled);
    if (settings.auto_sync_enabled || hasEnabledHooks || hasTaskGuard) {
      const intervalMs = Math.max(10, settings.auto_sync_interval_sec || 30) * 1000;
      this.timer = setInterval(() => {
        void this.tick();
      }, intervalMs);
      this.timer.unref();
    }
    if (this.hasBackgroundPipelineEnabled()) {
      this.fileWatchTimer = setInterval(() => {
        void this.tickFileWatch();
      }, 20_000);
      this.fileWatchTimer.unref();
    }
    if (
      (settings.intercept_auto_policy || 'manual') !== 'manual' ||
      (settings.pending_scope_auto_policy || 'manual') !== 'manual'
    ) {
      this.interceptTimer = setInterval(() => {
        void this.tickInterceptAutoPolicy();
        void this.tickPendingScopeAutoPolicy();
      }, INTERCEPT_POLL_INTERVAL_MS);
      this.interceptTimer.unref();
    }
    const kbCfg = settings.kb_sync ?? DEFAULT_KB_SYNC_CONFIG;
    if (this.kbSync && kbCfg.mode !== 'off') {
      const kbIntervalMs = Math.max(1, Math.min(72, kbCfg.interval_hours || 6)) * 3600 * 1000;
      this.kbSyncTimer = setInterval(() => {
        void this.tickKBSync();
      }, kbIntervalMs);
      this.kbSyncTimer.unref();
    }
    const diskCfg = settings.disk_auto_cleanup ?? DEFAULT_DISK_AUTO_CLEANUP_CONFIG;
    if (this.taskCleanup && diskCfg.enabled) {
      const diskIntervalMs = Math.max(15, Math.min(1440, diskCfg.check_interval_minutes || 60)) * 60 * 1000;
      this.diskCleanupTimer = setInterval(() => {
        void this.tickDiskAutoCleanup();
      }, diskIntervalMs);
      this.diskCleanupTimer.unref();
    }
    if (this.assetHub?.isEnabled()) {
      const hubIntervalMs = Math.max(5, this.assetHub.getSyncIntervalSec()) * 1000;
      this.assetHubTimer = setInterval(() => {
        void this.assetHub?.tickSync();
      }, hubIntervalMs);
      this.assetHubTimer.unref();
    }
  }

  getStatus(): AutoSyncStatus {
    const settings = this.db.getFleetSettings();
    const guardCfg = settings.task_auto_complete_guard ?? DEFAULT_TASK_AUTO_COMPLETE_GUARD;
    const activeWatch = this.db
      .listFileDispatchBatches({ status: 'active' })
      .filter((b) => b.auto_watch && b.counts.pending > 0).length;
    return {
      enabled: settings.auto_sync_enabled,
      interval_sec: settings.auto_sync_interval_sec,
      intercept_auto_policy: settings.intercept_auto_policy || 'manual',
      pending_scope_auto_policy: settings.pending_scope_auto_policy || 'manual',
      webhook_configured: settings.notify_webhook_url !== '',
      running: this.running,
      last_run_at: this.lastRunAt,
      last_error: this.lastError,
      auto_watch_batches: activeWatch,
      last_file_watch_at: this.lastFileWatchAt,
      scope: settings.auto_sync_scope ?? {
        node_ids: [],
        sync_snapshots: true,
        sync_sessions: true,
        sync_credentials: true,
      },
      task_guard: {
        ...guardCfg,
        last_checked_at: this.lastTaskGuardCheckAt,
        auto_completed_count: this.autoCompletedCount,
        last_triggered_at: this.lastTaskGuardTriggeredAt,
        last_triggered_task: this.lastTaskGuardTriggeredTask,
      },
      kb_sync: {
        mode: settings.kb_sync?.mode || 'off',
        interval_hours: settings.kb_sync?.interval_hours ?? 6,
        running: this.kbSyncRunning,
        last_run_at: this.lastKbSyncAt,
        last_error: this.lastKbSyncError,
        last_pulled: this.lastKbPulled,
        last_pushed: this.lastKbPushed,
      },
      disk_cleanup: {
        ...(settings.disk_auto_cleanup ?? DEFAULT_DISK_AUTO_CLEANUP_CONFIG),
        running: this.diskCleanupRunning,
        last_run_at: this.lastDiskCleanupAt,
        last_error: this.lastDiskCleanupError,
        last_reclaimed_bytes: this.lastDiskReclaimedBytes,
        last_removed_task_dirs: this.lastDiskRemovedTaskDirs,
        last_nodes_cleaned: this.lastDiskNodesCleaned,
      },
      ...(this.assetHub ? { asset_hub: this.assetHub.getStatus() } : {}),
    };
  }

  hasKBSyncTimerActive(): boolean {
    return this.kbSyncTimer !== null;
  }

  hasDiskCleanupTimerActive(): boolean {
    return this.diskCleanupTimer !== null;
  }

  async tickDiskAutoCleanup(): Promise<DiskAutoCleanupRunSummary | null> {
    if (!this.taskCleanup) return null;
    const diskCfg = this.db.getFleetSettings().disk_auto_cleanup ?? DEFAULT_DISK_AUTO_CLEANUP_CONFIG;
    if (!diskCfg.enabled) return null;
    return this.triggerDiskAutoCleanupNow({ trigger: 'scheduler' });
  }

  async triggerDiskAutoCleanupNow(opts?: {
    nodeIds?: string[];
    trigger?: 'scheduler' | 'manual';
  }): Promise<DiskAutoCleanupRunSummary | null> {
    if (!this.taskCleanup || this.diskCleanupRunning) return null;
    this.diskCleanupRunning = true;
    try {
      const res = await this.taskCleanup.runAutoDiskCleanup({
        nodeIds: opts?.nodeIds,
        trigger: opts?.trigger ?? 'manual',
      });
      this.lastDiskCleanupAt = res.ran_at;
      this.lastDiskReclaimedBytes = res.reclaimed_bytes;
      this.lastDiskRemovedTaskDirs = res.finished_tasks_removed;
      this.lastDiskNodesCleaned = res.nodes_cleaned;
      const errNode = res.results.find((n) => !n.ok && n.error);
      this.lastDiskCleanupError = errNode?.error || '';
      return res;
    } catch (err) {
      this.lastDiskCleanupError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      this.diskCleanupRunning = false;
    }
  }

  async tickKBSync(): Promise<KBSyncRunSummary | null> {
    if (!this.kbSync) return null;
    const kbCfg = this.db.getFleetSettings().kb_sync ?? DEFAULT_KB_SYNC_CONFIG;
    if (kbCfg.mode === 'off') return null;
    return this.triggerKBSyncNow({ action: 'sync', modeOverride: kbCfg.mode, trigger: 'scheduler' });
  }

  async triggerKBSyncNow(opts: {
    action?: 'sync' | 'pull' | 'push';
    modeOverride?: KBSyncMode;
    trigger: 'scheduler' | 'manual';
    includeIncidents?: boolean;
  }): Promise<KBSyncRunSummary | null> {
    if (!this.kbSync || this.kbSyncRunning) return null;
    this.kbSyncRunning = true;
    try {
      const res = await this.kbSync.syncCluster({
        action: opts.action || 'sync',
        modeOverride: opts.modeOverride,
        trigger: opts.trigger,
        includeIncidents: opts.includeIncidents,
      });
      this.lastKbSyncAt = res.synced_at;
      this.lastKbPulled = res.pulled_total;
      this.lastKbPushed = res.pushed_total;
      const errNode = res.by_node.find((n) => !n.ok && n.error);
      this.lastKbSyncError = errNode?.error || '';
      return res;
    } catch (err) {
      this.lastKbSyncError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      this.kbSyncRunning = false;
    }
  }

  getInterceptAutoPolicySummary(): InterceptAutoPolicySummary {
    const policy = this.db.getFleetSettings().intercept_auto_policy || 'manual';
    return {
      policy,
      last_checked_at: this.lastInterceptCheckAt,
      last_guard_sync_at: this.lastGuardSyncAt,
      auto_handled_count: this.autoHandledCount,
      last_handled_at: this.lastHandledAt,
      guard_sync_nodes: this.lastGuardSyncNodes,
    };
  }

  getPendingScopeAutoPolicySummary(): PendingScopeAutoPolicySummary {
    const settings = this.db.getFleetSettings();
    const policy = settings.pending_scope_auto_policy || 'manual';
    const notifyStats = this.orchestrator.getPendingScopeNotifyStats();
    return {
      policy,
      auto_notify_agent: settings.pending_scope_auto_notify_agent !== false,
      last_checked_at: this.lastPendingScopeCheckAt,
      auto_handled_count: this.pendingScopeAutoHandledCount,
      last_handled_at: this.lastPendingScopeHandledAt,
      auto_notified_count: notifyStats.auto_notified_count,
      last_notified_at: notifyStats.last_notified_at,
    };
  }

  async applyPendingScopeAutoPolicyNow(
    policy: InterceptAutoPolicy,
    opts?: { nodeIds?: string[] },
  ): Promise<{
    drained_count: number;
    drain_by_node: Array<{ node_id: string; node_name: string; decided: number; ok: boolean; error?: string }>;
  }> {
    let drainRes: {
      total_decided: number;
      by_node: Array<{ node_id: string; node_name: string; decided: number; ok: boolean; error?: string }>;
    } = { total_decided: 0, by_node: [] };

    if (policy === 'allow_all' || policy === 'deny_all') {
      drainRes = await this.orchestrator.drainPendingScopesByPolicy(policy, {
        nodeIds: opts?.nodeIds,
        reason: 'policy_switch',
      });
      const ts = new Date().toISOString();
      this.lastPendingScopeCheckAt = ts;
      if (drainRes.total_decided > 0) {
        this.pendingScopeAutoHandledCount += drainRes.total_decided;
        this.lastPendingScopeHandledAt = ts;
      }
    }

    const failedNodes = drainRes.by_node.filter((n) => !n.ok);
    const label = policy === 'allow_all' ? '默认全批准' : policy === 'deny_all' ? '默认全拒绝' : '人工授权';
    const detailParts = [`策略=${label}`];
    if (policy === 'allow_all' || policy === 'deny_all') {
      detailParts.push(`即时清理待授权范围 ${drainRes.total_decided} 条`);
    }
    if (failedNodes.length > 0) {
      detailParts.push(`部分节点失败: ${failedNodes.map((n) => n.node_name).join(', ')}`);
    }

    this.db.addLog({
      level: failedNodes.length > 0 ? 'warn' : 'info',
      category: 'intercept',
      title: `切换全集群待授权范围策略为「${label}」`,
      detail: detailParts.join(' · '),
    });

    return {
      drained_count: drainRes.total_decided,
      drain_by_node: drainRes.by_node,
    };
  }

  async tickPendingScopeAutoPolicy(): Promise<number> {
    if (this.pendingScopeRunning) return 0;
    this.pendingScopeRunning = true;
    try {
      const policy = this.db.getFleetSettings().pending_scope_auto_policy || 'manual';
      if (policy === 'manual') return 0;
      const drainRes = await this.orchestrator.drainPendingScopesByPolicy(policy, {
        reason: 'scheduler_poll',
      });
      const ts = new Date().toISOString();
      this.lastPendingScopeCheckAt = ts;
      if (drainRes.total_decided > 0) {
        this.pendingScopeAutoHandledCount += drainRes.total_decided;
        this.lastPendingScopeHandledAt = ts;
      }
      return drainRes.total_decided;
    } catch {
      return 0;
    } finally {
      this.pendingScopeRunning = false;
    }
  }

  private recordGuardSyncResults(results: InterceptGuardNodeSyncResult[]): void {
    const nowMs = Date.now();
    this.lastGuardSyncNodes = results;
    this.lastGuardSyncAt = new Date(nowMs).toISOString();
    this.lastGuardSyncMs = nowMs;
    if (results.some((r) => !r.ok)) {
      this.lastFailedRetryMs = nowMs;
    }
  }

  async applyInterceptAutoPolicyNow(
    policy: InterceptAutoPolicy,
    opts?: { nodeIds?: string[] },
  ): Promise<{
    guard_sync_nodes: InterceptGuardNodeSyncResult[];
    drained_count: number;
    drain_by_node: Array<{ node_id: string; node_name: string; decided: number; ok: boolean; error?: string }>;
  }> {
    const guardSyncNodes = await this.orchestrator.syncInterceptGuardAutoAllow(policy === 'allow_all', {
      nodeIds: opts?.nodeIds,
      hours: 8,
    });
    this.recordGuardSyncResults(guardSyncNodes);

    let drainRes: {
      total_decided: number;
      by_node: Array<{ node_id: string; node_name: string; decided: number; ok: boolean; error?: string }>;
    } = { total_decided: 0, by_node: [] };

    if (policy === 'allow_all' || policy === 'deny_all') {
      drainRes = await this.orchestrator.drainPendingInterceptsByPolicy(policy, {
        nodeIds: opts?.nodeIds,
        reason: 'policy_switch',
      });
      const ts = new Date().toISOString();
      this.lastInterceptCheckAt = ts;
      if (drainRes.total_decided > 0) {
        this.autoHandledCount += drainRes.total_decided;
        this.lastHandledAt = ts;
      }
    }

    const supportedNodes = guardSyncNodes.filter((n) => n.supported);
    const okSupported = supportedNodes.filter((n) => n.ok).length;
    const legacyNodes = guardSyncNodes.filter((n) => !n.supported);
    const failedNodes = guardSyncNodes.filter((n) => !n.ok);
    const detailParts = [
      `策略=${POLICY_LABELS[policy]}`,
      `子机 auto-allow ${policy === 'allow_all' ? '已开启(8h自动续期)' : '已关闭'}: ${okSupported}/${supportedNodes.length} 成功`,
    ];
    if (legacyNodes.length > 0) {
      detailParts.push(`旧版不原生支持 ${legacyNodes.length} 台`);
    }
    if (failedNodes.length > 0) {
      detailParts.push(`同步失败: ${failedNodes.map((n) => n.node_name).join(', ')}`);
    }
    if (policy === 'allow_all' || policy === 'deny_all') {
      detailParts.push(`即时清理待审批 ${drainRes.total_decided} 条`);
    }

    this.db.addLog({
      level: failedNodes.length > 0 ? 'warn' : 'info',
      category: 'intercept',
      title: `切换全集群审批策略为「${POLICY_LABELS[policy]}」`,
      detail: detailParts.join(' · '),
    });

    return {
      guard_sync_nodes: guardSyncNodes,
      drained_count: drainRes.total_decided,
      drain_by_node: drainRes.by_node,
    };
  }

  async tickInterceptAutoPolicy(opts?: { forceGuardSync?: boolean }): Promise<number> {
    if (this.interceptRunning) return 0;
    this.interceptRunning = true;
    try {
      const policy = this.db.getFleetSettings().intercept_auto_policy || 'manual';
      if (policy === 'manual') return 0;

      if (policy === 'allow_all') {
        const nowMs = Date.now();
        const syncedIds = new Set(this.lastGuardSyncNodes.map((n) => n.node_id));
        const activeNodes = this.db
          .listNodes()
          .filter((n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt);
        const hasMissingOrFailed =
          activeNodes.some((n) => !syncedIds.has(n.id)) || this.lastGuardSyncNodes.some((n) => !n.ok);
        const needsRenew =
          Boolean(opts?.forceGuardSync) ||
          this.lastGuardSyncMs === 0 ||
          nowMs - this.lastGuardSyncMs >= GUARD_AUTO_ALLOW_RENEW_INTERVAL_MS ||
          (hasMissingOrFailed && nowMs - this.lastFailedRetryMs >= GUARD_RETRY_BACKOFF_MS);

        if (needsRenew) {
          const synced = await this.orchestrator.syncInterceptGuardAutoAllow(true, { hours: 8 });
          this.recordGuardSyncResults(synced);
        }
      }

      const drainRes = await this.orchestrator.drainPendingInterceptsByPolicy(policy, {
        reason: 'scheduler_poll',
      });
      const ts = new Date().toISOString();
      this.lastInterceptCheckAt = ts;
      if (drainRes.total_decided > 0) {
        this.autoHandledCount += drainRes.total_decided;
        this.lastHandledAt = ts;
      }
      return drainRes.total_decided;
    } catch {
      return 0;
    } finally {
      this.interceptRunning = false;
    }
  }

  async tickFileWatch(): Promise<number> {
    if (this.fileWatchRunning) return 0;
    this.fileWatchRunning = true;
    try {
      const batchDispatched = await this.orchestrator.tickAutoWatchFileBatches();
      this.lastFileWatchAt = new Date().toISOString();
      return batchDispatched;
    } catch {
      return 0;
    } finally {
      this.fileWatchRunning = false;
    }
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const settings = this.db.getFleetSettings();
      const scope = settings.auto_sync_scope ?? {
        node_ids: [],
        sync_snapshots: true,
        sync_sessions: true,
        sync_credentials: true,
      };
      const targetNodeIds = scope.node_ids.length > 0 ? scope.node_ids : undefined;
      const hasEnabledHooks = this.db.listStatusHookRules().some((r) => r.enabled);
      if (scope.sync_snapshots || hasEnabledHooks) {
        await this.orchestrator.syncClusterQuiet(targetNodeIds);
      }
      if (scope.sync_sessions || scope.sync_credentials) {
        await this.orchestrator
          .collectSessionIndex(targetNodeIds, { includeCredentials: scope.sync_credentials })
          .catch(() => undefined);
        if (scope.sync_credentials) {
          this.afterCredentialSyncHook?.(targetNodeIds);
        }
      }
      await this.checkTaskAutoCompleteGuard(targetNodeIds).catch(() => undefined);
      await this.checkNewApiChannelHealth().catch(() => undefined);
      if (this.rotationPoolMaintenanceHook) {
        const intervalMin = Math.max(
          5,
          Math.min(720, this.db.getDeepSeekAutoPoolConfig().sync_interval_minutes || 15),
        );
        const nowMs = Date.now();
        if (
          this.lastRotationMaintenanceMs === 0 ||
          nowMs - this.lastRotationMaintenanceMs >= intervalMin * 60_000
        ) {
          this.lastRotationMaintenanceMs = nowMs;
          await this.rotationPoolMaintenanceHook().catch(() => undefined);
        }
      }
      this.lastRunAt = new Date().toISOString();
      this.lastError = '';
      if (scope.sync_snapshots) {
        await this.checkAndNotifyPendingIntercepts(targetNodeIds);
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.db.addLog({
        level: 'warn',
        category: 'sync',
        title: '集群定时巡检异常',
        detail: this.lastError,
      });
    } finally {
      this.running = false;
    }
  }

  private async checkAndNotifyPendingIntercepts(targetNodeIds?: string[]): Promise<void> {
    const settings = this.db.getFleetSettings();
    if (settings.enabled_modules?.command === false) return;
    if ((settings.intercept_auto_policy || 'manual') !== 'manual') {
      const hasAnyPending = this.db
        .listSnapshots()
        .some((s) => (s.pending_intercepts || []).length > 0);
      if (hasAnyPending) {
        void this.tickInterceptAutoPolicy();
      }
      return;
    }
    const nodes = this.db.listNodes();
    const nodeNames = new Map(nodes.map((n) => [n.id, n.name]));
    const allowedSet = targetNodeIds && targetNodeIds.length > 0 ? new Set(targetNodeIds) : null;
    const snapshots = this.db
      .listSnapshots()
      .filter((s) => !allowedSet || allowedSet.has(s.node_id));

    const newItems: Array<Record<string, unknown>> = [];
    for (const snap of snapshots) {
      for (const item of snap.pending_intercepts || []) {
        const key = `${snap.node_id}:${String(item.id ?? '')}`;
        if (!this.seenInterceptKeys.has(key)) {
          this.seenInterceptKeys.add(key);
          newItems.push({
            node_id: snap.node_id,
            node_name: nodeNames.get(snap.node_id) || snap.node_id,
            ...item,
          });
        }
      }
    }

    if (newItems.length === 0 || !settings.notify_webhook_url) return;

    try {
      await fetch(settings.notify_webhook_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: 'artex_pending_intercepts',
          count: newItems.length,
          timestamp: new Date().toISOString(),
          items: newItems,
        }),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      // Non-blocking webhook delivery
    }
  }

  async checkTaskAutoCompleteGuard(
    targetNodeIds?: string[],
    opts?: { force?: boolean; nowMs?: number },
  ): Promise<number> {
    const cfg = this.db.getFleetSettings().task_auto_complete_guard ?? DEFAULT_TASK_AUTO_COMPLETE_GUARD;
    const zeroYieldHours = cfg.zero_yield_hours ?? 0;
    const guardEnabled = Boolean(
      cfg.enabled && (cfg.max_runtime_hours > 0 || cfg.stall_minutes > 0 || zeroYieldHours > 0),
    );
    const hasPendingResumes = this.orchestrator.hasPendingForceCompleteResumes();
    if (!guardEnabled && !hasPendingResumes) {
      return 0;
    }

    const highPlusSeverities = new Set(['high', 'critical']);
    const dismissedFindingStates = new Set(['dismissed', 'false_positive', 'rejected', 'invalid']);
    const countTaskHighPlusFindings = (findings: Array<Record<string, unknown>>, tid: string): number => {
      let count = 0;
      for (const f of findings) {
        if (!f || typeof f !== 'object') continue;
        const fTid = String(f.task_id ?? f.taskId ?? '').trim();
        if (fTid !== tid) continue;
        const st = String(f.state ?? f.status ?? '').trim().toLowerCase();
        if (dismissedFindingStates.has(st)) continue;
        const sev = String(f.severity ?? f.Severity ?? '').trim().toLowerCase();
        if (highPlusSeverities.has(sev)) count++;
      }
      return count;
    };

    const nowMs = opts?.nowMs ?? Date.now();
    if (!opts?.force && this.lastTaskGuardCheckMs > 0 && nowMs - this.lastTaskGuardCheckMs < TASK_GUARD_CHECK_INTERVAL_MS) {
      return 0;
    }
    this.lastTaskGuardCheckMs = nowMs;
    this.lastTaskGuardCheckAt = new Date(nowMs).toISOString();

    const allowedSet = targetNodeIds && targetNodeIds.length > 0 ? new Set(targetNodeIds) : null;
    const nodeMap = new Map(this.db.listNodes().map((n) => [n.id, n]));
    const snapshots = this.db.listSnapshots().filter((s) => !allowedSet || allowedSet.has(s.node_id));

    let triggered = 0;
    for (const snap of snapshots) {
      const node = nodeMap.get(snap.node_id);
      if (!node || snap.sync_error) continue;

      for (const t of snap.tasks || []) {
        if (triggered >= TASK_GUARD_MAX_PER_TICK) break;
        const taskId = String(t.id ?? t.task_id ?? '').trim();
        if (!taskId) continue;

        const taskKey = `${node.id}:${taskId}`;
        const taskStatus = normalizeTaskLifecycleStatus(t.status ?? t.task_status);
        const isPaused = t.paused === true || taskStatus === 'paused';

        const pendingRecovery = this.orchestrator.getForceCompletePendingResume(node.id, taskId);
        if (pendingRecovery) {
          if (taskStatus === 'done' || taskStatus === 'failed' || taskStatus === 'stopped') {
            this.orchestrator.clearForceCompletePendingResume(node.id, taskId);
            this.orchestrator.clearForceCompleteWakeupGuard(node.id, taskId);
            continue;
          }
          if (isPaused) {
            if (pendingRecovery.firstSeenBySchedulerMs === undefined) {
              pendingRecovery.firstSeenBySchedulerMs = nowMs;
            }
            if (pendingRecovery.attempts >= 10 || nowMs - pendingRecovery.firstSeenBySchedulerMs > 30 * 60_000) {
              this.orchestrator.clearForceCompletePendingResume(node.id, taskId);
              this.orchestrator.clearForceCompleteWakeupGuard(node.id, taskId);
              continue;
            }
            pendingRecovery.attempts += 1;
            this.orchestrator.markForceCompleteWakeupGuard(node.id, taskId, 300_000);
            try {
              const fcRes = await this.orchestrator.forceCompleteTask(node, taskId, {
                reason: `${pendingRecovery.reason}（自动守卫暂停残留自愈 #${pendingRecovery.attempts}）`,
              });
              triggered += 1;
              if (fcRes.completed || !fcRes.left_paused) {
                this.orchestrator.clearForceCompletePendingResume(node.id, taskId);
                this.taskGuardCooldown.set(taskKey, nowMs + TASK_GUARD_COOLDOWN_MS);
              } else {
                this.orchestrator.markForceCompletePendingResume(node.id, taskId, pendingRecovery.reason, nowMs);
              }
              this.db.addLog({
                level: fcRes.left_paused ? 'warn' : 'info',
                category: 'system',
                node_id: node.id,
                node_name: node.name,
                title: `自动守卫恢复残留暂停任务 ${node.name} #${taskId}`,
                detail: `第 ${pendingRecovery.attempts} 次自愈恢复 · 完成=${fcRes.completed ? '已落done' : fcRes.left_paused ? '仍滞留暂停态' : '已恢复待落终态'}`,
              });
            } catch (err) {
              this.db.addLog({
                level: 'warn',
                category: 'system',
                node_id: node.id,
                node_name: node.name,
                title: `自动守卫自愈恢复失败 ${node.name} #${taskId}`,
                detail: `第 ${pendingRecovery.attempts} 次尝试失败: ${err instanceof Error ? err.message : String(err)}`,
              });
            }
            continue;
          }
          // Back to running: clear recovery record and fall through to normal guard logic if enabled.
          this.orchestrator.clearForceCompletePendingResume(node.id, taskId);
          if (!guardEnabled) continue;
        }

        if (!guardEnabled) continue;
        if (isPaused) continue;
        if (taskStatus !== 'running') continue;

        const cooldownUntil = this.taskGuardCooldown.get(taskKey) ?? 0;
        if (cooldownUntil > nowMs) continue;

        const snapFailoverState = String((t as Record<string, unknown>).llm_failover_state || '').trim().toLowerCase();
        if (snapFailoverState === 'chain_exhausted') {
          this.taskGuardCooldown.set(taskKey, nowMs + TASK_GUARD_COOLDOWN_MS);
          const taskName = String(t.name ?? t.task_name ?? `Task #${taskId}`).trim();
          this.db.addLog({
            level: 'warn',
            category: 'system',
            node_id: node.id,
            node_name: node.name,
            title: `自动守卫跳过断粮任务 ${node.name} #${taskId}`,
            detail: `任务「${taskName}」当前 llm_failover_state=chain_exhausted（模型链耗尽），跳过自动结单以免白费弹药，请先恢复模型池后重置续跑`,
          });
          continue;
        }

        const timing = taskTiming(t as Record<string, unknown>, nowMs);
        const startMs = parseTimestampMs(timing.task_started_at) ?? parseTimestampMs(timing.task_created_at);
        if (!startMs) continue;
        const runtimeHours = Math.max(0, (nowMs - startMs) / 3_600_000);

        const snapActMs = parseTimestampMs(t.last_activity_unix) ?? parseTimestampMs(t.updated_at);
        const sessionIdx = this.db.listSessionIndex({ nodeId: node.id, taskId })[0];
        const sessionActMs = parseTimestampMs(sessionIdx?.last_activity_ts);
        const archivedActMs = parseTimestampMs(this.db.getLatestTaskActivityTs(node.id, taskId));
        const meaningfulActMs = parseTimestampMs(this.db.getLatestMeaningfulTaskActivityTs(node.id, taskId));
        const lastActivityMs = Math.max(startMs, snapActMs ?? 0, sessionActMs ?? 0, archivedActMs ?? 0);
        const idleMinutes = Math.max(0, (nowMs - lastActivityMs) / 60_000);
        // When archived worker/meaningful activity exists, use it to detect idle tasks whose
        // timestamps were artificially bumped by 10-minute planner heartbeat rounds.
        const meaningfulIdleMinutes =
          meaningfulActMs !== undefined ? Math.max(0, (nowMs - Math.max(startMs, meaningfulActMs)) / 60_000) : idleMinutes;

        const hitMaxRuntime = cfg.max_runtime_hours > 0 && runtimeHours >= cfg.max_runtime_hours;
        const snapGoalsTotal = Number(t.goals_total ?? 0) || 0;
        const snapGoalsMet = Number(t.goals_met ?? 0) || 0;
        const snapInFlight = Number(t.in_flight ?? 0) || 0;
        const emptyQueueThresholdMin = Math.min(cfg.stall_minutes || EMPTY_QUEUE_IDLE_MAX_MINUTES, EMPTY_QUEUE_IDLE_MAX_MINUTES);
        const hitZombieMet =
          cfg.stall_minutes > 0 &&
          runtimeHours >= cfg.stall_min_runtime_hours &&
          snapGoalsTotal > 0 &&
          snapGoalsMet >= snapGoalsTotal &&
          snapInFlight === 0 &&
          Math.max(idleMinutes, meaningfulIdleMinutes) >= ZOMBIE_GOALS_MET_IDLE_MINUTES;
        const hitEmptyQueueIdle =
          cfg.stall_minutes > 0 &&
          runtimeHours >= 0.5 &&
          snapInFlight === 0 &&
          meaningfulActMs !== undefined &&
          meaningfulIdleMinutes >= emptyQueueThresholdMin;
        const hitStall =
          cfg.stall_minutes > 0 &&
          runtimeHours >= cfg.stall_min_runtime_hours &&
          ((idleMinutes >= cfg.stall_minutes && (snapInFlight === 0 || idleMinutes >= cfg.stall_minutes * 2)) ||
            (snapInFlight === 0 && meaningfulIdleMinutes >= cfg.stall_minutes));
        const highPlusFindings =
          zeroYieldHours > 0 && runtimeHours >= zeroYieldHours
            ? countTaskHighPlusFindings(snap.findings || [], taskId)
            : -1;
        const hitZeroYield =
          zeroYieldHours > 0 &&
          runtimeHours >= zeroYieldHours &&
          highPlusFindings === 0 &&
          !this.db.hasTaskCredentialBreakthrough(node.id, taskId);

        if (!hitMaxRuntime && !hitZombieMet && !hitEmptyQueueIdle && !hitStall && !hitZeroYield) continue;

        const live = await this.orchestrator.inspectRunningTaskForGuard(node, taskId);
        if (!live.reachable || live.paused || live.status !== 'running') continue;

        if (live.llm_failover_state === 'chain_exhausted') {
          this.taskGuardCooldown.set(taskKey, nowMs + TASK_GUARD_COOLDOWN_MS);
          const taskName = String(t.name ?? t.task_name ?? `Task #${taskId}`).trim();
          this.db.addLog({
            level: 'warn',
            category: 'system',
            node_id: node.id,
            node_name: node.name,
            title: `自动守卫跳过断粮任务 ${node.name} #${taskId}`,
            detail: `任务「${taskName}」实时检测为 llm_failover_state=chain_exhausted（模型链耗尽），跳过自动结单以免白费弹药，请先恢复模型池后重置续跑`,
          });
          continue;
        }

        // Active human chat protection: if chat is running or mainagent acted recently, defer cleanly.
        const mainChatMs = parseTimestampMs(this.db.getLatestTaskActivityTs(node.id, taskId, 'mainagent'));
        const chatIdleMinutes = mainChatMs !== undefined ? Math.max(0, (nowMs - mainChatMs) / 60_000) : Infinity;
        if (
          live.chat_running ||
          (cfg.skip_active_chat_minutes > 0 && chatIdleMinutes < cfg.skip_active_chat_minutes)
        ) {
          this.taskGuardCooldown.set(taskKey, nowMs + TASK_GUARD_CHAT_DEFER_MS);
          continue;
        }

        const liveActMs = parseTimestampMs(live.last_activity_unix);
        const effectiveLastActMs = Math.max(lastActivityMs, liveActMs ?? 0);
        const liveIdleMinutes = Math.max(0, (nowMs - effectiveLastActMs) / 60_000);
        const liveGoalsDone =
          live.goals_total > 0 && (live.goals_met >= live.goals_total || live.open_goals_count === 0);
        const liveIdleWorkers = live.in_flight === 0 && live.active_intents_count === 0;
        const effectiveMeaningfulIdleMin =
          liveIdleWorkers && meaningfulActMs !== undefined
            ? Math.max(liveIdleMinutes, meaningfulIdleMinutes)
            : liveIdleMinutes;

        const liveHitZombieMet =
          cfg.stall_minutes > 0 &&
          runtimeHours >= cfg.stall_min_runtime_hours &&
          liveGoalsDone &&
          liveIdleWorkers &&
          effectiveMeaningfulIdleMin >= ZOMBIE_GOALS_MET_IDLE_MINUTES;
        const liveHitEmptyQueueIdle =
          cfg.stall_minutes > 0 &&
          runtimeHours >= 0.5 &&
          liveIdleWorkers &&
          meaningfulActMs !== undefined &&
          meaningfulIdleMinutes >= emptyQueueThresholdMin;
        const liveHitStall =
          cfg.stall_minutes > 0 &&
          runtimeHours >= cfg.stall_min_runtime_hours &&
          ((liveIdleMinutes >= cfg.stall_minutes && (liveIdleWorkers || liveIdleMinutes >= cfg.stall_minutes * 2)) ||
            (liveIdleWorkers && effectiveMeaningfulIdleMin >= cfg.stall_minutes));
        const liveHitZeroYield =
          hitZeroYield && !this.db.hasTaskCredentialBreakthrough(node.id, taskId);

        if (!hitMaxRuntime && !liveHitZombieMet && !liveHitEmptyQueueIdle && !liveHitStall && !liveHitZeroYield) continue;

        const taskName = String(t.name ?? t.task_name ?? `Task #${taskId}`).trim();
        const runtimeLabel = `${runtimeHours.toFixed(1)}h`;
        const idleLabel = `${Math.round(effectiveMeaningfulIdleMin)}m`;
        const reason = hitMaxRuntime
          ? `主控自动守卫：任务已持续运行 ${runtimeLabel}（达到最长运行上限 ${cfg.max_runtime_hours}h），自动触发极速结单并保留已有战果`
          : liveHitZombieMet
            ? `主控自动守卫：任务目标已全部达成且无在跑意图但停滞 ${idleLabel}（引擎疑似挂起），自动触发极速结单恢复收尾`
            : liveHitEmptyQueueIdle
              ? `主控自动守卫：任务已无在跑/排队意图且连续 ${idleLabel} 无有效 Worker 执行进展（已排除空转心跳干扰），自动触发极速结单释放节点`
              : liveHitStall
                ? `主控自动守卫：任务已运行 ${runtimeLabel} 且连续 ${idleLabel} 无有效活动（达到停滞阈值 ${cfg.stall_minutes}m），自动触发极速结单释放节点`
                : `主控自动守卫：任务已运行 ${runtimeLabel}（达到零突破早停阈值 ${zeroYieldHours}h），仍无高危及以上有效发现且无有效凭据突破，自动触发极速结单换弹`;

        this.taskGuardCooldown.set(taskKey, nowMs + TASK_GUARD_COOLDOWN_MS);
        try {
          const fcRes = await this.orchestrator.forceCompleteTask(node, taskId, { reason });
          triggered += 1;
          this.autoCompletedCount += 1;
          this.lastTaskGuardTriggeredAt = new Date(nowMs).toISOString();
          this.lastTaskGuardTriggeredTask = `${node.name} #${taskId} (${taskName})`;
          if (fcRes.left_paused) {
            this.orchestrator.markForceCompletePendingResume(node.id, taskId, reason, nowMs);
            const entry = this.orchestrator.getForceCompletePendingResume(node.id, taskId);
            if (entry && entry.firstSeenBySchedulerMs === undefined) {
              entry.firstSeenBySchedulerMs = nowMs;
            }
          } else {
            this.orchestrator.clearForceCompletePendingResume(node.id, taskId);
          }
          this.db.addLog({
            level: fcRes.left_paused ? 'warn' : 'info',
            category: 'system',
            node_id: node.id,
            node_name: node.name,
            title: `自动守卫极速结单 ${node.name} #${taskId}`,
            detail: `${reason} · 方式=${fcRes.mode} · 完成=${fcRes.completed ? '已落done' : fcRes.left_paused ? '滞留暂停待下轮自愈' : '等待终态'}${fcRes.planner_wakeup_attempted ? ' · 已尝试pause→resume唤醒Planner' : ''}`,
          });
        } catch (err) {
          this.db.addLog({
            level: 'warn',
            category: 'system',
            node_id: node.id,
            node_name: node.name,
            title: `自动守卫结单失败 ${node.name} #${taskId}`,
            detail: `${reason} · 错误=${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
      if (triggered >= TASK_GUARD_MAX_PER_TICK) break;
    }

    return triggered;
  }

  /**
   * Monitors upstream New API high-priority channels and warns if active channels drop
   * or default group traffic falls back to priority<=0 fallback channels.
   */
  async checkNewApiChannelHealth(opts?: {
    force?: boolean;
    nowMs?: number;
  }): Promise<{ alerted: boolean; summary: string }> {
    const nowMs = opts?.nowMs ?? Date.now();
    if (!opts?.force && this.lastNewApiHealthCheckMs > 0 && nowMs - this.lastNewApiHealthCheckMs < NEW_API_HEALTH_CHECK_INTERVAL_MS) {
      return { alerted: false, summary: 'throttled' };
    }
    this.lastNewApiHealthCheckMs = nowMs;

    const secrets = this.db.getSub2ApiSecrets();
    if (!hasNewApiAdminCredentials(secrets)) {
      return { alerted: false, summary: 'unconfigured' };
    }

    let channels: NewApiChannelSummary[];
    try {
      channels = await this.listNewApiChannelsFn(secrets);
    } catch (err) {
      return { alerted: false, summary: err instanceof Error ? err.message : String(err) };
    }

    const splitGroups = (raw: string) =>
      String(raw || '')
        .split(',')
        .map((g) => g.trim())
        .filter(Boolean);

    const downHighPri = channels.filter(
      (ch) =>
        ch.priority > 0 &&
        ch.status !== 1 &&
        splitGroups(ch.group).some((g) => g === 'default' || g === 'fleet-pool'),
    );
    const activeDefault = channels.filter(
      (ch) => ch.status === 1 && splitGroups(ch.group).includes('default'),
    );
    const fallbackOnly = activeDefault.length > 0 && activeDefault.every((ch) => ch.priority <= 0);
    const noActiveDefault = channels.length > 0 && activeDefault.length === 0;

    if (downHighPri.length === 0 && !fallbackOnly && !noActiveDefault) {
      if (this.lastNewApiAlertSignature !== '') {
        this.lastNewApiAlertSignature = '';
        this.db.addLog({
          level: 'info',
          category: 'system',
          title: 'New API 高优渠道已恢复正常',
          detail: `当前 default 组在线渠道 ${activeDefault.length} 条`,
        });
      }
      return { alerted: false, summary: 'healthy' };
    }

    const downText = downHighPri.map((c) => `#${c.id}(${c.name},st=${c.status})`).join(', ');
    const summaryParts: string[] = [];
    if (downHighPri.length > 0) summaryParts.push(`高优渠道异常: ${downText}`);
    if (noActiveDefault) summaryParts.push('default 组无可用在线渠道');
    else if (fallbackOnly) summaryParts.push('default 组已回落至低优/兜底渠道(priority<=0)');
    const summary = summaryParts.join(' · ');

    const sig = `${downText}|${noActiveDefault ? 'nod' : ''}|${fallbackOnly ? 'fb' : ''}`;
    if (sig === this.lastNewApiAlertSignature) {
      return { alerted: false, summary };
    }
    this.lastNewApiAlertSignature = sig;

    this.db.addLog({
      level: 'warn',
      category: 'system',
      title: 'New API 主力渠道健康告警',
      detail: summary,
    });

    const settings = this.db.getFleetSettings();
    if (settings.notify_webhook_url) {
      try {
        await fetch(settings.notify_webhook_url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            event: 'new_api_channel_health',
            summary,
            down_high_priority: downHighPri.map((c) => ({
              id: c.id,
              name: c.name,
              status: c.status,
              priority: c.priority,
              group: c.group,
            })),
            active_default_count: activeDefault.length,
            timestamp: new Date(nowMs).toISOString(),
          }),
          signal: AbortSignal.timeout(8000),
        });
      } catch {
        // Non-blocking webhook delivery
      }
    }

    return { alerted: true, summary };
  }
}
