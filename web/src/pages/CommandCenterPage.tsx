import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Bell,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  ExternalLink,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  X,
} from 'lucide-react';
import { apiFetch } from '../api';
import { StatusBadge } from '../components/StatusBadge';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS } from '../components/ui';
import type {
  AutoSyncStatus,
  ClusterTelemetry,
  FleetLogRecord,
  FleetSettings,
  InterceptAutoPolicy,
  InterceptAutoPolicySummary,
  PendingInterceptItem,
  PendingScopeAutoPolicySummary,
  PendingScopeItem,
} from '../types';

interface CommandCenterPageProps {
  nodesCount: number;
  onRefresh: () => Promise<void>;
  onOpenSession?: (nodeId: string, taskId?: string) => void;
  onEnterNodeById?: (nodeId: string, nextPath?: string) => void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

type CmdTab = 'intercepts' | 'telemetry' | 'autosync';

const POLICY_BADGE_MAP: Record<InterceptAutoPolicy, { status: string; label: string }> = {
  manual: { status: 'info', label: '人工审批' },
  deny_all: { status: 'error', label: '自动拒绝' },
  allow_all: { status: 'running', label: '自动批准' },
};

const SCOPE_POLICY_BADGE_MAP: Record<InterceptAutoPolicy, { status: string; label: string }> = {
  manual: { status: 'info', label: '人工授权' },
  deny_all: { status: 'error', label: '自动拒绝' },
  allow_all: { status: 'running', label: '自动批准' },
};

function formatRemainingTime(seconds?: number): string {
  if (!seconds || seconds <= 0) return '';
  const h = Math.floor(seconds / 3600);
  const m = Math.ceil((seconds % 3600) / 60);
  if (h <= 0) return `${Math.max(1, m)} 分钟`;
  if (m > 0 && m < 60) return `${h} 小时 ${m} 分`;
  return `${h + (m >= 60 ? 1 : 0)} 小时`;
}

export const CommandCenterPage: React.FC<CommandCenterPageProps> = ({
  nodesCount,
  onRefresh,
  onOpenSession,
  onEnterNodeById,
  notify,
}) => {
  const [tab, setTab] = useState<CmdTab>('intercepts');

  // Pending intercepts
  const [pending, setPending] = useState<PendingInterceptItem[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<Record<string, boolean>>({});
  const [loadingPending, setLoadingPending] = useState(false);

  // Pending scopes (ARTEX 0.4.8+ out-of-scope discoveries)
  const [pendingScopes, setPendingScopes] = useState<PendingScopeItem[]>([]);
  const [selectedScopeKeys, setSelectedScopeKeys] = useState<Record<string, boolean>>({});
  const [scopePolicy, setScopePolicy] = useState<InterceptAutoPolicy>('manual');
  const [scopeAutoNotifyAgent, setScopeAutoNotifyAgent] = useState(true);
  const [scopePolicyStatus, setScopePolicyStatus] = useState<PendingScopeAutoPolicySummary | null>(null);
  const [savingScopePolicy, setSavingScopePolicy] = useState(false);
  const [confirmScopeAllowAll, setConfirmScopeAllowAll] = useState(false);
  const [expandedScopeGroups, setExpandedScopeGroups] = useState<Record<string, boolean>>({});
  const [decidingScopeBusy, setDecidingScopeBusy] = useState<Record<string, boolean>>({});

  // Telemetry & LLM Pool
  const [telemetry, setTelemetry] = useState<ClusterTelemetry | null>(null);

  // Auto-sync settings
  const [settings, setSettings] = useState<FleetSettings>({
    auto_sync_enabled: true,
    auto_sync_interval_sec: 30,
    intercept_auto_policy: 'manual',
    notify_webhook_url: '',
  });
  const [autoSyncStatus, setAutoSyncStatus] = useState<AutoSyncStatus | null>(null);
  const [autoPolicy, setAutoPolicy] = useState<InterceptAutoPolicy>('manual');
  const [autoPolicyStatus, setAutoPolicyStatus] = useState<InterceptAutoPolicySummary | null>(null);
  const [recentAutoLogs, setRecentAutoLogs] = useState<FleetLogRecord[]>([]);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [confirmAllowAll, setConfirmAllowAll] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);

  const loadData = useCallback(
    async (forceRefresh = false) => {
      setLoadingPending(forceRefresh);
      try {
        const [pRes, psRes, tRes, sRes] = await Promise.all([
          apiFetch<{
            pending: PendingInterceptItem[];
            auto_sync: AutoSyncStatus | null;
            auto_policy?: InterceptAutoPolicy;
            auto_policy_status?: InterceptAutoPolicySummary | null;
            recent_auto_logs?: FleetLogRecord[];
          }>(`/api/intercepts/pending${forceRefresh ? '?refresh=1' : ''}`),
          apiFetch<{
            pending_scopes: PendingScopeItem[];
            pending_scope_policy?: InterceptAutoPolicy;
            pending_scope_policy_status?: PendingScopeAutoPolicySummary | null;
            recent_auto_logs?: FleetLogRecord[];
          }>(`/api/intercepts/pending-scopes${forceRefresh ? '?refresh=1' : ''}`).catch(() => ({
            pending_scopes: [] as PendingScopeItem[],
            pending_scope_policy: undefined,
            pending_scope_policy_status: null,
            recent_auto_logs: undefined,
          })),
          apiFetch<ClusterTelemetry>('/api/cluster/telemetry'),
          apiFetch<{ settings: FleetSettings; auto_sync: AutoSyncStatus | null }>('/api/settings/fleet'),
        ]);
        setPending(pRes.pending || []);
        setPendingScopes(psRes.pending_scopes || []);
        setTelemetry(tRes);
        setSettings(sRes.settings);
        setAutoSyncStatus(sRes.auto_sync || pRes.auto_sync);
        setAutoPolicy(pRes.auto_policy || sRes.settings.intercept_auto_policy || 'manual');
        setAutoPolicyStatus(pRes.auto_policy_status ?? null);
        setScopePolicy(psRes.pending_scope_policy || sRes.settings.pending_scope_auto_policy || 'manual');
        setScopeAutoNotifyAgent(
          psRes.pending_scope_policy_status?.auto_notify_agent ??
            sRes.settings.pending_scope_auto_notify_agent ??
            true,
        );
        setScopePolicyStatus(psRes.pending_scope_policy_status ?? null);
        setRecentAutoLogs(psRes.recent_auto_logs || pRes.recent_auto_logs || []);
      } catch (err) {
        if (forceRefresh) {
          notify('error', err instanceof Error ? err.message : String(err));
        }
      } finally {
        setLoadingPending(false);
      }
    },
    [notify],
  );

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  const itemKey = (p: PendingInterceptItem) => `${p._node_id}:${p.id}`;
  const selectedItems = pending.filter((p) => selectedKeys[itemKey(p)]);

  const scopeItemKey = (s: PendingScopeItem) => `${s._node_id}:${s.task_id}:${s.id}`;
  const selectedScopeItems = useMemo(
    () => pendingScopes.filter((s) => selectedScopeKeys[scopeItemKey(s)]),
    [pendingScopes, selectedScopeKeys],
  );
  const scopeGroups = useMemo(() => {
    const map = new Map<
      string,
      { groupKey: string; nodeId: string; nodeName: string; taskId: string; taskName: string; items: PendingScopeItem[] }
    >();
    for (const s of pendingScopes) {
      const tid = String(s.task_id);
      const gk = `${s._node_id}::${tid}`;
      let g = map.get(gk);
      if (!g) {
        g = {
          groupKey: gk,
          nodeId: s._node_id,
          nodeName: s._node_name,
          taskId: tid,
          taskName: s._task_name || `Task #${tid}`,
          items: [],
        };
        map.set(gk, g);
      }
      g.items.push(s);
    }
    return Array.from(map.values());
  }, [pendingScopes]);

  const maxNodeTokens = useMemo(() => {
    const list = telemetry?.by_node || [];
    return Math.max(1, ...list.map((n) => n.total_tokens || 0));
  }, [telemetry]);

  const handleDecideOne = async (p: PendingInterceptItem, decision: 'allowed' | 'denied') => {
    try {
      await apiFetch('/api/intercepts/decide', {
        method: 'POST',
        body: JSON.stringify({ node_id: p._node_id, pending_id: p.id, decision }),
      });
      notify('success', `已${decision === 'allowed' ? '批准' : '拒绝'} ${p._node_name} 请求 #${p.id}`);
      await loadData(false);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleBatchDecide = async (decision: 'allowed' | 'denied') => {
    if (selectedItems.length === 0) return;
    try {
      await apiFetch('/api/intercepts/batch-decide', {
        method: 'POST',
        body: JSON.stringify({
          decision,
          items: selectedItems.map((p) => ({ node_id: p._node_id, pending_id: p.id })),
        }),
      });
      setSelectedKeys({});
      notify('success', `已批量${decision === 'allowed' ? '批准' : '拒绝'} ${selectedItems.length} 条审批请求`);
      await loadData(false);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetPools = async (nodeIds: string[]) => {
    if (nodeIds.length === 0) return;
    try {
      await apiFetch('/api/jobs/llm-pool/reset', {
        method: 'POST',
        body: JSON.stringify({ node_ids: nodeIds }),
      });
      notify('success', `已对 ${nodeIds.length} 台节点下发 LLM 熔断重置指令`);
      window.setTimeout(() => void loadData(false), 1500);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleApplyAutoPolicy = async (nextPolicy: InterceptAutoPolicy, forceResync = false) => {
    setSavingPolicy(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        policy: InterceptAutoPolicy;
        settings: FleetSettings;
        auto_sync: AutoSyncStatus | null;
        auto_policy_status: InterceptAutoPolicySummary | null;
        guard_sync_nodes: Array<{
          node_id: string;
          node_name: string;
          ok: boolean;
          supported: boolean;
          enabled: boolean;
          remaining_seconds?: number;
          error?: string;
        }>;
        drained_count: number;
        recent_auto_logs: FleetLogRecord[];
      }>('/api/intercepts/auto-policy', {
        method: 'PUT',
        body: JSON.stringify({ policy: nextPolicy }),
      });
      setConfirmAllowAll(false);
      setAutoPolicy(res.policy);
      setSettings(res.settings);
      if (res.auto_sync) setAutoSyncStatus(res.auto_sync);
      if (res.auto_policy_status) setAutoPolicyStatus(res.auto_policy_status);
      if (res.recent_auto_logs) setRecentAutoLogs(res.recent_auto_logs);

      const syncNodes = res.guard_sync_nodes || [];
      const supportedOk = syncNodes.filter((n) => n.supported && n.ok).length;
      const supportedTotal = syncNodes.filter((n) => n.supported).length;
      const policyTitle =
        nextPolicy === 'allow_all' ? '默认全批准' : nextPolicy === 'deny_all' ? '默认全拒绝' : '人工审批';
      const actionLabel = forceResync ? '已重新同步子机 auto-allow' : `已切换为「${policyTitle}」`;
      const syncHint =
        syncNodes.length > 0
          ? `（联动 ${supportedOk}/${supportedTotal} 台子机${
              res.drained_count > 0 ? `，即时处理 ${res.drained_count} 条待审批` : ''
            }）`
          : '';
      notify('success', `${actionLabel}${syncHint}`);
      await loadData(false);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleApplyScopePolicy = async (nextPolicy: InterceptAutoPolicy) => {
    setSavingScopePolicy(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        policy: InterceptAutoPolicy;
        settings: FleetSettings;
        pending_scopes: PendingScopeItem[];
        pending_scope_policy_status: PendingScopeAutoPolicySummary | null;
        drained_count: number;
        recent_auto_logs: FleetLogRecord[];
      }>('/api/intercepts/pending-scope-policy', {
        method: 'PUT',
        body: JSON.stringify({ policy: nextPolicy }),
      });
      setConfirmScopeAllowAll(false);
      setScopePolicy(res.policy);
      setSettings(res.settings);
      setPendingScopes(res.pending_scopes || []);
      if (res.pending_scope_policy_status) setScopePolicyStatus(res.pending_scope_policy_status);
      if (res.recent_auto_logs) setRecentAutoLogs(res.recent_auto_logs);
      const policyTitle =
        nextPolicy === 'allow_all' ? '默认全批准' : nextPolicy === 'deny_all' ? '默认全拒绝' : '人工授权';
      notify(
        'success',
        `待授权测试范围策略已切换为「${policyTitle}」${
          res.drained_count > 0 ? `（已即时处理 ${res.drained_count} 条）` : ''
        }`,
      );
      await loadData(false);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingScopePolicy(false);
    }
  };

  const handleToggleScopeAutoNotify = async (nextEnabled: boolean) => {
    setSavingScopePolicy(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        policy: InterceptAutoPolicy;
        auto_notify_agent: boolean;
        settings: FleetSettings;
        pending_scope_policy_status: PendingScopeAutoPolicySummary | null;
        recent_auto_logs: FleetLogRecord[];
      }>('/api/intercepts/pending-scope-policy', {
        method: 'PUT',
        body: JSON.stringify({ auto_notify_agent: nextEnabled }),
      });
      setScopeAutoNotifyAgent(res.auto_notify_agent);
      setSettings(res.settings);
      if (res.pending_scope_policy_status) setScopePolicyStatus(res.pending_scope_policy_status);
      if (res.recent_auto_logs) setRecentAutoLogs(res.recent_auto_logs);
      notify(
        'success',
        nextEnabled
          ? '已开启「扩域批准后自动唤醒主 Agent」'
          : '已关闭「扩域批准后自动唤醒主 Agent」',
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingScopePolicy(false);
    }
  };

  const handleDecideScopeOne = async (sc: PendingScopeItem, action: 'approve' | 'dismiss') => {
    const busyKey = scopeItemKey(sc);
    setDecidingScopeBusy((prev) => ({ ...prev, [busyKey]: true }));
    try {
      await apiFetch('/api/intercepts/pending-scopes/decide', {
        method: 'POST',
        body: JSON.stringify({
          node_id: sc._node_id,
          pending_scope_id: sc.id,
          task_id: sc.task_id,
          value: sc.value,
          action,
        }),
      });
      notify('success', `已${action === 'approve' ? '批准扩域' : '忽略'} ${sc.value} (${sc._node_name})`);
      setPendingScopes((prev) => prev.filter((x) => scopeItemKey(x) !== busyKey));
      await loadData(false);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDecidingScopeBusy((prev) => {
        const next = { ...prev };
        delete next[busyKey];
        return next;
      });
    }
  };

  const handleApproveAllScopeTasks = async (
    tasks: Array<{ nodeId: string; taskId: string }>,
    label: string,
    busyKey: string,
  ) => {
    if (tasks.length === 0) return;
    setDecidingScopeBusy((prev) => ({ ...prev, [busyKey]: true }));
    try {
      const res = await apiFetch<{ decided: number; failed: number }>('/api/intercepts/pending-scopes/batch-decide', {
        method: 'POST',
        body: JSON.stringify({
          approve_all_tasks: tasks.map((t) => ({ node_id: t.nodeId, task_id: t.taskId })),
        }),
      });
      setSelectedScopeKeys({});
      notify(
        'success',
        `${label}已完成：批准 ${res.decided} 条${res.failed > 0 ? `（失败 ${res.failed} 条）` : ''}`,
      );
      await loadData(true);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDecidingScopeBusy((prev) => {
        const next = { ...prev };
        delete next[busyKey];
        return next;
      });
    }
  };

  const handleBatchDecideScopeItems = async (
    picked: PendingScopeItem[],
    action: 'approve' | 'dismiss',
    busyKey = 'scope_batch',
  ) => {
    if (picked.length === 0) return;
    setDecidingScopeBusy((prev) => ({ ...prev, [busyKey]: true }));
    try {
      const res = await apiFetch<{ decided: number; failed: number }>('/api/intercepts/pending-scopes/batch-decide', {
        method: 'POST',
        body: JSON.stringify({
          action,
          items: picked.map((s) => ({ node_id: s._node_id, pending_scope_id: s.id })),
        }),
      });
      setSelectedScopeKeys({});
      notify(
        'success',
        `已批量${action === 'approve' ? '批准' : '忽略'} ${res.decided} 条待授权范围${
          res.failed > 0 ? `（失败 ${res.failed} 条）` : ''
        }`,
      );
      await loadData(true);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDecidingScopeBusy((prev) => {
        const next = { ...prev };
        delete next[busyKey];
        return next;
      });
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    try {
      const res = await apiFetch<{ settings: FleetSettings; auto_sync: AutoSyncStatus | null }>(
        '/api/settings/fleet',
        {
          method: 'PUT',
          body: JSON.stringify(settings),
        },
      );
      setSettings(res.settings);
      setAutoSyncStatus(res.auto_sync);
      notify('success', '后台自动同步与告警配置已保存并立即生效');
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSettings(false);
    }
  };

  const formatInput = (val: unknown): string => {
    if (typeof val === 'string') return val;
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return String(val ?? '');
    }
  };

  const tripped = telemetry?.totals.tripped_providers ?? 0;
  const degraded = telemetry?.totals.degraded_providers ?? 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setTab('intercepts')}
            className={`px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-2 transition-colors ${
              tab === 'intercepts' ? 'bg-brand text-white' : 'text-ink-muted hover:text-ink hover:bg-subtle'
            }`}
          >
            <ShieldCheck className="w-4 h-4" />
            审批收件箱
            {pending.length + pendingScopes.length > 0 && (
              <span className="px-1.5 py-0.5 text-[11px] rounded-full bg-rose-500 text-white font-bold">
                {pending.length + pendingScopes.length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setTab('telemetry')}
            className={`px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-2 transition-colors ${
              tab === 'telemetry' ? 'bg-brand text-white' : 'text-ink-muted hover:text-ink hover:bg-subtle'
            }`}
          >
            <Cpu className="w-4 h-4" />
            Token 与熔断
          </button>
          <button
            type="button"
            onClick={() => setTab('autosync')}
            className={`px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-2 transition-colors ${
              tab === 'autosync' ? 'bg-brand text-white' : 'text-ink-muted hover:text-ink hover:bg-subtle'
            }`}
          >
            <Bell className="w-4 h-4" />
            同步与告警
          </button>
        </div>

        {tab !== 'autosync' && (
          <button
            type="button"
            onClick={() => loadData(true)}
            disabled={loadingPending || nodesCount === 0}
            className={`px-3.5 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingPending ? 'animate-spin' : ''}`} />
            刷新状态
          </button>
        )}
      </div>

      {/* Tab 1: Intercept Inbox */}
      {tab === 'intercepts' && (
        <div className="space-y-4">
          {(() => {
            const guardNodes = autoPolicyStatus?.guard_sync_nodes || [];
            const supportedNodes = guardNodes.filter((n) => n.supported);
            const okSupported = supportedNodes.filter((n) => n.ok);
            const legacyNodes = guardNodes.filter((n) => !n.supported);
            const failedNodes = guardNodes.filter((n) => !n.ok);
            const minRemaining = okSupported
              .map((n) => n.remaining_seconds || 0)
              .filter((sec) => sec > 0)
              .sort((a, b) => a - b)[0];
            const badge = POLICY_BADGE_MAP[autoPolicy];

            return (
              <div className="bg-surface border border-line rounded-xl p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="text-sm font-semibold text-ink">拦截审批策略</span>
                    <StatusBadge status={badge.status} label={badge.label} />
                    {autoPolicyStatus?.auto_handled_count ? (
                      <span className="text-xs text-ink-muted">
                        本轮累计自动处理 {autoPolicyStatus.auto_handled_count} 条
                      </span>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex rounded-lg border border-line bg-canvas p-0.5">
                      <button
                        type="button"
                        disabled={savingPolicy}
                        onClick={() => {
                          setConfirmAllowAll(false);
                          if (autoPolicy !== 'manual') {
                            void handleApplyAutoPolicy('manual');
                          }
                        }}
                        className={`px-3 py-1.5 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors ${
                          autoPolicy === 'manual'
                            ? 'bg-primary text-primary-ink shadow-xs'
                            : 'text-ink-muted hover:text-ink'
                        }`}
                      >
                        <ShieldCheck className="w-3.5 h-3.5" />
                        人工审批
                      </button>
                      <button
                        type="button"
                        disabled={savingPolicy}
                        onClick={() => {
                          setConfirmAllowAll(false);
                          if (autoPolicy !== 'deny_all') {
                            void handleApplyAutoPolicy('deny_all');
                          }
                        }}
                        className={`px-3 py-1.5 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors ${
                          autoPolicy === 'deny_all'
                            ? 'bg-rose-600 text-white shadow-xs'
                            : 'text-ink-muted hover:text-ink'
                        }`}
                      >
                        <ShieldOff className="w-3.5 h-3.5" />
                        默认全拒绝
                      </button>
                      <button
                        type="button"
                        disabled={savingPolicy}
                        onClick={() => {
                          if (autoPolicy !== 'allow_all') {
                            setConfirmAllowAll(true);
                          }
                        }}
                        className={`px-3 py-1.5 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors ${
                          autoPolicy === 'allow_all'
                            ? 'bg-emerald-600 text-white shadow-xs'
                            : 'text-ink-muted hover:text-ink'
                        }`}
                      >
                        <ShieldAlert className="w-3.5 h-3.5" />
                        默认全批准
                      </button>
                    </div>

                    {autoPolicy === 'allow_all' && (
                      <button
                        type="button"
                        disabled={savingPolicy || nodesCount === 0}
                        onClick={() => void handleApplyAutoPolicy('allow_all', true)}
                        className={`px-2.5 py-1.5 text-xs flex items-center gap-1 ${BTN_SECONDARY}`}
                      >
                        <RefreshCw className={`w-3 h-3 ${savingPolicy ? 'animate-spin' : ''}`} />
                        重新同步子机
                      </button>
                    )}
                  </div>
                </div>

                {confirmAllowAll && autoPolicy !== 'allow_all' && (
                  <div className="bg-amber-500/10 border border-amber-500/30 rounded-lg px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="text-amber-800 dark:text-amber-200">
                        开启「默认全批准」将联动各节点 auto-allow 并放行当前待审批请求，确认开启？
                      </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={savingPolicy}
                        onClick={() => void handleApplyAutoPolicy('allow_all')}
                        className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-medium disabled:opacity-50"
                      >
                        {savingPolicy ? '下发中...' : '确认开启全批准'}
                      </button>
                      <button
                        type="button"
                        disabled={savingPolicy}
                        onClick={() => setConfirmAllowAll(false)}
                        className={`px-2.5 py-1.5 ${BTN_SECONDARY}`}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}

                <div className="text-xs text-ink-secondary flex flex-wrap items-center justify-between gap-2">
                  <div>
                    {autoPolicy === 'allow_all' && (
                      <span>
                        {guardNodes.length > 0
                          ? `已联动 ${okSupported.length}/${supportedNodes.length} 台节点 auto-allow${
                              minRemaining ? `（剩约 ${formatRemainingTime(minRemaining)}）` : ''
                            } · 每 10s 巡检`
                          : '自动批准已开启 · 自动联动节点 auto-allow'}
                      </span>
                    )}
                    {autoPolicy === 'deny_all' && (
                      <span>已关闭 auto-allow · 每 10s 自动拒绝新拦截请求</span>
                    )}
                    {autoPolicy === 'manual' && (
                      <span>已关闭 auto-allow · 新拦截请求进入下方待审批列表</span>
                    )}
                  </div>
                  {autoPolicyStatus?.last_checked_at && (
                    <span className="text-ink-muted flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      最近巡检: {new Date(autoPolicyStatus.last_checked_at).toLocaleTimeString()}
                    </span>
                  )}
                </div>

                {guardNodes.length > 0 && (legacyNodes.length > 0 || failedNodes.length > 0) && (
                  <div className="flex flex-wrap gap-1.5 text-[11px]">
                    {legacyNodes.map((n) => (
                      <span
                        key={n.node_id}
                        className="px-2 py-0.5 rounded border border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                      >
                        {n.node_name}: 旧版本无 auto-allow 接口，由 Master 10s 兜底
                      </span>
                    ))}
                    {failedNodes.map((n) => (
                      <span
                        key={n.node_id}
                        className="px-2 py-0.5 rounded border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300"
                        title={n.error || '同步失败'}
                      >
                        {n.node_name}: 联动失败 ({n.error || '未知错误'})
                      </span>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}

          {pending.length > 0 && (
            <div className="bg-surface border border-line rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  if (selectedItems.length === pending.length) {
                    setSelectedKeys({});
                  } else {
                    const next: Record<string, boolean> = {};
                    for (const p of pending) next[itemKey(p)] = true;
                    setSelectedKeys(next);
                  }
                }}
                className="text-xs text-ink-secondary flex items-center gap-1.5"
              >
                <CheckSquare className="w-4 h-4 text-brand-fg" />
                {selectedItems.length === pending.length ? '取消全选' : `全选 (${pending.length})`}
              </button>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={selectedItems.length === 0}
                  onClick={() => handleBatchDecide('allowed')}
                  className="px-3 py-1.5 bg-emerald-500/15 hover:bg-emerald-500/25 disabled:opacity-40 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 rounded-lg text-xs"
                >
                  批量批准 ({selectedItems.length})
                </button>
                <button
                  type="button"
                  disabled={selectedItems.length === 0}
                  onClick={() => handleBatchDecide('denied')}
                  className="px-3 py-1.5 bg-rose-500/15 hover:bg-rose-500/25 disabled:opacity-40 text-rose-700 dark:text-rose-300 border border-rose-500/30 rounded-lg text-xs"
                >
                  批量拒绝 ({selectedItems.length})
                </button>
              </div>
            </div>
          )}

          {pending.length === 0 ? (
            <div className="bg-surface border border-dashed border-line rounded-xl py-14 text-center text-sm text-ink-muted">
              {nodesCount === 0
                ? '暂无节点，接入或部署节点后将在此汇总待审批请求。'
                : autoPolicy === 'allow_all'
                  ? '暂无待审批请求（当前为自动批准）。'
                  : autoPolicy === 'deny_all'
                    ? '暂无待审批请求（当前为自动拒绝）。'
                    : '暂无待审批请求。'}
            </div>
          ) : (
            <div className="space-y-3">
              {pending.map((p) => {
                const k = itemKey(p);
                const riskLevel = String(p.risk?.level || 'medium').toLowerCase();
                return (
                  <div key={k} className="bg-surface border border-line rounded-xl p-4 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={Boolean(selectedKeys[k])}
                          onChange={(e) => setSelectedKeys((prev) => ({ ...prev, [k]: e.target.checked }))}
                        />
                        <span className="px-2 py-0.5 rounded bg-brand-soft border border-brand/30 text-brand-fg text-xs font-medium">
                          {p._node_name}
                        </span>
                        <span className="text-xs font-mono text-ink-secondary">
                          #{p.id} · Task {p.task_id || '-'} · {p.agent_name}
                        </span>
                        <StatusBadge status={riskLevel} label={`风险: ${riskLevel.toUpperCase()}`} />
                      </div>
                      <div className="flex items-center gap-2">
                        {p.task_id && onOpenSession && (
                          <button
                            type="button"
                            onClick={() => onOpenSession(p._node_id, String(p.task_id))}
                            className={`px-2.5 py-1.5 text-xs flex items-center gap-1 ${BTN_SECONDARY}`}
                          >
                            <MessageSquare className="w-3.5 h-3.5 text-brand-fg" /> 查看会话
                          </button>
                        )}
                        {onEnterNodeById && (
                          <button
                            type="button"
                            onClick={() =>
                              onEnterNodeById(
                                p._node_id,
                                p.task_id
                                  ? `/function/tasks/detail/?id=${encodeURIComponent(String(p.task_id))}&tab=intercept`
                                  : '/system/intercept/approvals/',
                              )
                            }
                            className={`px-2.5 py-1.5 text-xs flex items-center gap-1 ${BTN_SECONDARY}`}
                          >
                            <ExternalLink className="w-3.5 h-3.5 text-brand-fg" /> 子面板
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleDecideOne(p, 'allowed')}
                          className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium rounded-lg flex items-center gap-1"
                        >
                          <Check className="w-3.5 h-3.5" /> 批准放行
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDecideOne(p, 'denied')}
                          className="px-3 py-1.5 bg-rose-600 hover:bg-rose-500 text-white text-xs font-medium rounded-lg flex items-center gap-1"
                        >
                          <X className="w-3.5 h-3.5" /> 拒绝拦截
                        </button>
                      </div>
                    </div>

                    <div className="text-xs text-ink-secondary">
                      工具：<code className="text-amber-600 dark:text-amber-300 font-mono">{p.tool_name}</code>
                      {p.reason && <span className="ml-3 text-ink-muted">原因: {p.reason}</span>}
                    </div>
                    <pre className="bg-terminal border border-line rounded-lg p-2.5 text-xs font-mono text-terminal-ink overflow-x-auto max-h-40">
                      {formatInput(p.tool_input)}
                    </pre>
                  </div>
                );
              })}
            </div>
          )}

          {/* Pending-Scope (Out-of-Scope Discoveries on ARTEX 0.4.8+) Section */}
          <div className="space-y-3 pt-2">
            {(() => {
              const sBadge = SCOPE_POLICY_BADGE_MAP[scopePolicy];
              return (
                <div className="bg-surface border border-line rounded-xl p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span className="text-sm font-semibold text-ink">
                        扩域授权策略
                      </span>
                      <StatusBadge status={sBadge.status} label={sBadge.label} />
                      {pendingScopes.length > 0 && (
                        <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-500/15 border border-amber-500/35 text-amber-700 dark:text-amber-300 tabular-nums">
                          当前待授权 {pendingScopes.length} 条
                        </span>
                      )}
                      {scopePolicyStatus?.auto_handled_count ? (
                        <span className="text-xs text-ink-muted">
                          本轮累计自动处理 {scopePolicyStatus.auto_handled_count} 条
                        </span>
                      ) : null}
                      {scopePolicyStatus?.auto_notified_count ? (
                        <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-sky-500/15 border border-sky-500/30 text-sky-700 dark:text-sky-300 tabular-nums">
                          已联动唤醒主 Agent {scopePolicyStatus.auto_notified_count} 次
                        </span>
                      ) : null}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <div className="inline-flex rounded-lg border border-line bg-canvas p-0.5">
                        <button
                          type="button"
                          disabled={savingScopePolicy}
                          onClick={() => {
                            setConfirmScopeAllowAll(false);
                            if (scopePolicy !== 'manual') {
                              void handleApplyScopePolicy('manual');
                            }
                          }}
                          className={`px-3 py-1.5 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors ${
                            scopePolicy === 'manual'
                              ? 'bg-primary text-primary-ink shadow-xs'
                              : 'text-ink-muted hover:text-ink'
                          }`}
                        >
                          <ShieldCheck className="w-3.5 h-3.5" />
                          人工授权
                        </button>
                        <button
                          type="button"
                          disabled={savingScopePolicy}
                          onClick={() => {
                            setConfirmScopeAllowAll(false);
                            if (scopePolicy !== 'deny_all') {
                              void handleApplyScopePolicy('deny_all');
                            }
                          }}
                          className={`px-3 py-1.5 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors ${
                            scopePolicy === 'deny_all'
                              ? 'bg-rose-600 text-white shadow-xs'
                              : 'text-ink-muted hover:text-ink'
                          }`}
                        >
                          <ShieldOff className="w-3.5 h-3.5" />
                          默认全拒绝
                        </button>
                        <button
                          type="button"
                          disabled={savingScopePolicy}
                          onClick={() => {
                            if (scopePolicy !== 'allow_all') {
                              setConfirmScopeAllowAll(true);
                            }
                          }}
                          className={`px-3 py-1.5 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors ${
                            scopePolicy === 'allow_all'
                              ? 'bg-emerald-600 text-white shadow-xs'
                              : 'text-ink-muted hover:text-ink'
                          }`}
                        >
                          <ShieldAlert className="w-3.5 h-3.5" />
                          默认全批准
                        </button>
                      </div>
                    </div>
                  </div>

                  {confirmScopeAllowAll && scopePolicy !== 'allow_all' && (
                    <div className="bg-amber-500/10 border border-amber-500/30 rounded-lg px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="text-amber-800 dark:text-amber-200">
                        开启「默认全批准」后，越界新域名/IP 将每 10s 自动加入范围并放行当前队列，确认开启？
                      </span>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={savingScopePolicy}
                          onClick={() => void handleApplyScopePolicy('allow_all')}
                          className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-medium disabled:opacity-50"
                        >
                          {savingScopePolicy ? '下发中...' : '确认开启全批准'}
                        </button>
                        <button
                          type="button"
                          disabled={savingScopePolicy}
                          onClick={() => setConfirmScopeAllowAll(false)}
                          className={`px-2.5 py-1.5 ${BTN_SECONDARY}`}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="text-xs text-ink-secondary flex flex-wrap items-center justify-between gap-2">
                    <div>
                      {scopePolicy === 'allow_all' && (
                        <span>
                          自动批准已开启 · 每 10s 自动放行待授权扩域目标
                        </span>
                      )}
                      {scopePolicy === 'deny_all' && (
                        <span>
                          自动拒绝已开启 · 每 10s 自动忽略新扩域请求
                        </span>
                      )}
                      {scopePolicy === 'manual' && (
                        <span>
                          人工授权 · 新发现的越界域名/IP 汇总到下方列表
                        </span>
                      )}
                    </div>
                    {scopePolicyStatus?.last_checked_at && (
                      <span className="text-ink-muted flex items-center gap-1">
                        <Clock className="w-3 h-3" />
                        最近巡检: {new Date(scopePolicyStatus.last_checked_at).toLocaleTimeString()}
                      </span>
                    )}
                  </div>

                  <div className="pt-2 border-t border-line/70 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <label className="inline-flex items-center gap-2 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        disabled={savingScopePolicy}
                        checked={scopeAutoNotifyAgent}
                        onChange={(e) => void handleToggleScopeAutoNotify(e.target.checked)}
                        className="rounded border-line text-brand-fg focus:ring-brand-fg"
                      />
                      <span className="font-medium text-ink">
                        批准后自动通知主 Agent
                      </span>
                    </label>
                    <span className="text-[11px] text-ink-muted">
                      仅当主 Agent 等待扩域审批时触发，不打扰后台 Worker
                    </span>
                  </div>
                </div>
              );
            })()}

            {pendingScopes.length > 0 && (
              <div className="bg-surface border border-line rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    if (selectedScopeItems.length === pendingScopes.length) {
                      setSelectedScopeKeys({});
                    } else {
                      const next: Record<string, boolean> = {};
                      for (const sc of pendingScopes) next[scopeItemKey(sc)] = true;
                      setSelectedScopeKeys(next);
                    }
                  }}
                  className="text-xs text-ink-secondary flex items-center gap-1.5"
                >
                  <CheckSquare className="w-4 h-4 text-brand-fg" />
                  {selectedScopeItems.length === pendingScopes.length
                    ? '取消全选范围'
                    : `全选待授权范围 (${pendingScopes.length})`}
                </button>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={selectedScopeItems.length === 0 || Boolean(decidingScopeBusy.scope_batch)}
                    onClick={() => void handleBatchDecideScopeItems(selectedScopeItems, 'approve')}
                    className="px-3 py-1.5 bg-emerald-500/15 hover:bg-emerald-500/25 disabled:opacity-40 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 rounded-lg text-xs"
                  >
                    勾选批准 ({selectedScopeItems.length})
                  </button>
                  <button
                    type="button"
                    disabled={selectedScopeItems.length === 0 || Boolean(decidingScopeBusy.scope_batch)}
                    onClick={() => void handleBatchDecideScopeItems(selectedScopeItems, 'dismiss')}
                    className="px-3 py-1.5 bg-rose-500/15 hover:bg-rose-500/25 disabled:opacity-40 text-rose-700 dark:text-rose-300 border border-rose-500/30 rounded-lg text-xs"
                  >
                    勾选忽略 ({selectedScopeItems.length})
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(decidingScopeBusy.cluster_all)}
                    onClick={() =>
                      void handleApproveAllScopeTasks(
                        scopeGroups.map((g) => ({ nodeId: g.nodeId, taskId: g.taskId })),
                        `全集群 (${pendingScopes.length} 条)`,
                        'cluster_all',
                      )
                    }
                    className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white rounded-lg text-xs font-medium"
                  >
                    {decidingScopeBusy.cluster_all ? '批准中…' : `全集群一键全批 (${pendingScopes.length})`}
                  </button>
                </div>
              </div>
            )}

            {pendingScopes.length === 0 ? (
              <div className="bg-surface border border-dashed border-line rounded-xl py-10 text-center text-sm text-ink-muted">
                {nodesCount === 0
                  ? '暂无待授权范围。'
                  : scopePolicy === 'allow_all'
                    ? '暂无待授权范围（当前为自动批准）。'
                    : scopePolicy === 'deny_all'
                      ? '暂无待授权范围（当前为自动拒绝）。'
                      : '暂无待授权范围。'}
              </div>
            ) : (
              <div className="space-y-3">
                {scopeGroups.map((grp) => {
                  const isExpanded = expandedScopeGroups[grp.groupKey] ?? grp.items.length <= 10;
                  const approveBusyKey = `approve_${grp.groupKey}`;
                  const dismissBusyKey = `dismiss_${grp.groupKey}`;
                  return (
                    <div key={grp.groupKey} className="bg-surface border border-line rounded-xl overflow-hidden">
                      <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-2 bg-canvas/40 border-b border-line/70">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedScopeGroups((prev) => ({ ...prev, [grp.groupKey]: !isExpanded }))
                            }
                            className="inline-flex items-center gap-1 text-xs font-medium text-ink-secondary hover:text-ink"
                          >
                            {isExpanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                            <span>{isExpanded ? '收起' : '展开'}</span>
                          </button>
                          <span className="px-2 py-0.5 rounded bg-brand-soft border border-brand/30 text-brand-fg text-xs font-medium">
                            {grp.nodeName}
                          </span>
                          <span className="text-xs font-mono text-ink font-medium truncate max-w-md" title={grp.taskName}>
                            Task #{grp.taskId} · {grp.taskName}
                          </span>
                          <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/15 border border-amber-500/35 text-amber-700 dark:text-amber-300 tabular-nums">
                            {grp.items.length} 条待授权
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          {onOpenSession && (
                            <button
                              type="button"
                              onClick={() => onOpenSession(grp.nodeId, grp.taskId)}
                              className={`px-2.5 py-1 text-xs flex items-center gap-1 ${BTN_SECONDARY}`}
                            >
                              <MessageSquare className="w-3.5 h-3.5 text-brand-fg" /> 查看会话
                            </button>
                          )}
                          {onEnterNodeById && (
                            <button
                              type="button"
                              onClick={() =>
                                onEnterNodeById(
                                  grp.nodeId,
                                  `/function/tasks/detail/?id=${encodeURIComponent(grp.taskId)}`,
                                )
                              }
                              className={`px-2.5 py-1 text-xs flex items-center gap-1 ${BTN_SECONDARY}`}
                            >
                              <ExternalLink className="w-3.5 h-3.5 text-brand-fg" /> 子面板
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={Boolean(decidingScopeBusy[approveBusyKey])}
                            onClick={() =>
                              void handleApproveAllScopeTasks(
                                [{ nodeId: grp.nodeId, taskId: grp.taskId }],
                                `${grp.nodeName} Task #${grp.taskId}`,
                                approveBusyKey,
                              )
                            }
                            className="px-3 py-1 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-medium rounded-lg flex items-center gap-1"
                          >
                            <Check className="w-3.5 h-3.5" />
                            {decidingScopeBusy[approveBusyKey] ? '批准中…' : `一键全批 (${grp.items.length})`}
                          </button>
                          <button
                            type="button"
                            disabled={Boolean(decidingScopeBusy[dismissBusyKey])}
                            onClick={() => void handleBatchDecideScopeItems(grp.items, 'dismiss', dismissBusyKey)}
                            className="px-3 py-1 bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white text-xs font-medium rounded-lg flex items-center gap-1"
                          >
                            <X className="w-3.5 h-3.5" />
                            {decidingScopeBusy[dismissBusyKey] ? '拒绝中…' : '一键全拒'}
                          </button>
                        </div>
                      </div>

                      {!isExpanded && (
                        <div className="px-4 py-2 text-xs text-ink-muted flex flex-wrap items-center gap-2">
                          <span>预览目标：</span>
                          {grp.items.slice(0, 6).map((sc) => (
                            <span
                              key={scopeItemKey(sc)}
                              className="px-1.5 py-0.5 rounded bg-subtle border border-line font-mono text-[11px] text-ink-secondary"
                            >
                              {sc.value}
                            </span>
                          ))}
                          {grp.items.length > 6 && <span>… 共 {grp.items.length} 条</span>}
                        </div>
                      )}

                      {isExpanded && (
                        <div className="max-h-72 overflow-y-auto divide-y divide-line/60">
                          {grp.items.map((sc) => {
                            const k = scopeItemKey(sc);
                            const rowBusy = Boolean(decidingScopeBusy[k]);
                            return (
                              <div key={k} className="px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs hover:bg-subtle/40">
                                <div className="flex items-center gap-2 min-w-0 flex-1">
                                  <input
                                    type="checkbox"
                                    checked={Boolean(selectedScopeKeys[k])}
                                    onChange={(e) =>
                                      setSelectedScopeKeys((prev) => ({ ...prev, [k]: e.target.checked }))
                                    }
                                  />
                                  <span className="px-1.5 py-0.5 rounded bg-subtle border border-line text-[11px] text-ink-secondary shrink-0">
                                    {sc.kind || 'root_domain'}
                                  </span>
                                  <span className="font-mono text-ink truncate" title={sc.value}>
                                    {sc.value}
                                  </span>
                                  <span className="text-[11px] text-ink-muted shrink-0 tabular-nums">
                                    命中 {sc.hits} 次
                                  </span>
                                </div>
                                <div className="flex items-center gap-1.5 shrink-0">
                                  <button
                                    type="button"
                                    disabled={rowBusy}
                                    onClick={() => void handleDecideScopeOne(sc, 'approve')}
                                    className="px-2.5 py-1 rounded border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-700 dark:text-emerald-300 text-[11px] font-medium disabled:opacity-40"
                                  >
                                    批准
                                  </button>
                                  <button
                                    type="button"
                                    disabled={rowBusy}
                                    onClick={() => void handleDecideScopeOne(sc, 'dismiss')}
                                    className="px-2.5 py-1 rounded border border-rose-500/35 bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 text-[11px] disabled:opacity-40"
                                  >
                                    忽略
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {recentAutoLogs.length > 0 && (
            <div className="bg-surface border border-line rounded-xl p-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-semibold text-ink">最近自动审批与策略变更记录</h4>
                <span className="text-[11px] text-ink-muted">最近 {Math.min(10, recentAutoLogs.length)} 条</span>
              </div>
              <div className="divide-y divide-line">
                {recentAutoLogs.slice(0, 10).map((ev) => (
                  <div key={ev.id} className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span className="text-[11px] font-mono text-ink-muted shrink-0">
                        {new Date(ev.ts).toLocaleString()}
                      </span>
                      {ev.node_name && (
                        <span className="px-1.5 py-0.5 rounded bg-subtle border border-line text-ink-secondary font-medium shrink-0">
                          {ev.node_name}
                        </span>
                      )}
                      <span className="font-medium text-ink">{ev.title}</span>
                    </div>
                    {ev.detail && <span className="text-[11px] text-ink-muted truncate max-w-2xl">{ev.detail}</span>}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Tab 2: Token Telemetry & LLM Pool */}
      {tab === 'telemetry' && telemetry && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <div className="bg-surface border border-line rounded-xl p-4">
              <div className="text-xs text-ink-muted">30日 LLM 调用数</div>
              <div className="text-xl font-bold text-ink mt-1">{telemetry.totals.calls.toLocaleString()}</div>
            </div>
            <div className="bg-surface border border-line rounded-xl p-4">
              <div className="text-xs text-ink-muted">Input Tokens</div>
              <div className="text-xl font-bold text-sky-500 mt-1">
                {telemetry.totals.input_tokens.toLocaleString()}
              </div>
            </div>
            <div className="bg-surface border border-line rounded-xl p-4">
              <div className="text-xs text-ink-muted">Output Tokens</div>
              <div className="text-xl font-bold text-brand-fg mt-1">
                {telemetry.totals.output_tokens.toLocaleString()}
              </div>
            </div>
            <div className="bg-surface border border-line rounded-xl p-4">
              <div className="text-xs text-ink-muted">估算费用 (EUR)</div>
              <div className="text-xl font-bold text-emerald-500 mt-1">
                €{telemetry.totals.cost_eur.toFixed(4)}
              </div>
            </div>
            <div className="bg-surface border border-line rounded-xl p-4">
              <div className="text-xs text-ink-muted">熔断 / 降级 Provider</div>
              <div
                className={`text-xl font-bold mt-1 ${
                  tripped > 0
                    ? 'text-rose-500'
                    : degraded > 0
                      ? 'text-amber-500'
                      : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {tripped} / {degraded}
              </div>
            </div>
          </div>

          {/* LLM Pool Grid */}
          <div className="bg-surface border border-line rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-ink flex items-center gap-2">
                  <Activity className="w-4 h-4 text-emerald-500" /> 节点熔断状态
                </h3>
                <button
                  type="button"
                  onClick={() => handleResetPools(telemetry.pools.map((p) => p.node_id))}
                  disabled={telemetry.pools.length === 0}
                  className={`px-3.5 py-1.5 text-xs flex items-center gap-1.5 ${BTN_PRIMARY}`}
                >
                  <RotateCcw className="w-3.5 h-3.5" /> 全部重置
                </button>
              </div>

              {telemetry.pools.length === 0 ? (
                <div className="py-10 text-center text-xs text-ink-muted border border-dashed border-line rounded-lg">
                  暂无熔断状态，点击右上角「刷新状态」拉取。
                </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {telemetry.pools.map((pool) => (
                  <div key={pool.node_id} className="bg-subtle border border-line rounded-lg p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-medium text-ink">{pool.node_name}</span>
                      <button
                        type="button"
                        onClick={() => handleResetPools([pool.node_id])}
                        className="text-xs text-brand-fg hover:underline"
                      >
                        重置该节点
                      </button>
                    </div>
                    {pool.chain.length === 0 ? (
                      <div className="text-xs text-ink-muted">未配置 LLM Profile</div>
                    ) : (
                      <div className="space-y-1.5">
                        {pool.chain.map((m) => (
                          <div
                            key={m.profile_id}
                            className="flex items-center justify-between text-xs bg-surface px-2.5 py-1.5 rounded border border-line"
                          >
                            <div className="truncate">
                              <span className="text-ink font-medium">{m.name}</span>
                              <span className="text-ink-muted font-mono ml-2">{m.model}</span>
                            </div>
                            <StatusBadge
                              status={m.state === 'ok' ? 'success' : m.state === 'degraded' ? 'partial' : 'error'}
                              label={
                                m.state === 'ok'
                                  ? '正常'
                                  : m.state === 'degraded'
                                    ? `降级(${m.fails})`
                                    : `熔断(${m.cooldown_secs || 0}s)`
                              }
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Per-node Token Breakdown */}
          <div className="bg-surface border border-line rounded-xl overflow-hidden">
            <table className="w-full text-sm text-left">
              <thead className="bg-subtle text-xs text-ink-muted border-b border-line">
                <tr>
                  <th className="p-3">节点名称</th>
                  <th className="p-3">调用次数</th>
                  <th className="p-3">Input Tokens</th>
                  <th className="p-3">Output Tokens</th>
                  <th className="p-3">总 Tokens 与占比</th>
                  <th className="p-3">估算费用</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {telemetry.by_node.map((n) => {
                  const pct = Math.min(100, Math.round((n.total_tokens / maxNodeTokens) * 100));
                  return (
                    <tr key={n.node_id}>
                      <td className="p-3 font-medium text-ink">{n.node_name}</td>
                      <td className="p-3 text-ink-secondary">{n.calls.toLocaleString()}</td>
                      <td className="p-3 text-ink-secondary">{n.input_tokens.toLocaleString()}</td>
                      <td className="p-3 text-ink-secondary">{n.output_tokens.toLocaleString()}</td>
                      <td className="p-3">
                        <div className="flex items-center gap-3">
                          <span className="text-brand-fg font-semibold w-20">
                            {n.total_tokens.toLocaleString()}
                          </span>
                          <div className="flex-1 h-1.5 bg-subtle rounded-full overflow-hidden max-w-36">
                            <div style={{ width: `${pct}%` }} className="h-full bg-brand" />
                          </div>
                        </div>
                      </td>
                      <td className="p-3 text-emerald-600 dark:text-emerald-300">€{n.cost_eur.toFixed(4)}</td>
                    </tr>
                  );
                })}
                {telemetry.by_node.length === 0 && (
                  <tr>
                    <td colSpan={6} className="p-8 text-center text-xs text-ink-muted">
                      暂无 Token 用量记录
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Tab 3: Auto Sync & Webhook Settings */}
      {tab === 'autosync' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <form
            onSubmit={handleSaveSettings}
            className="lg:col-span-7 bg-surface border border-line rounded-xl p-5 space-y-4 text-sm"
          >
            <h3 className="text-sm font-semibold text-ink">自动巡检与 Webhook 告警</h3>
            <label className="flex items-center gap-2.5 text-ink-secondary cursor-pointer">
              <input
                type="checkbox"
                checked={settings.auto_sync_enabled}
                onChange={(e) => setSettings({ ...settings, auto_sync_enabled: e.target.checked })}
              />
              开启定时巡检（同步任务、漏洞、审批与 Token）
            </label>
            <div>
              <label className="block text-xs text-ink-muted mb-1">巡检周期（秒，10~3600）</label>
              <input
                type="number"
                min={10}
                max={3600}
                value={settings.auto_sync_interval_sec}
                onChange={(e) => setSettings({ ...settings, auto_sync_interval_sec: Number(e.target.value) })}
                className={`${INPUT_CLS} w-48`}
              />
            </div>
            <div>
              <label className="block text-xs text-ink-muted mb-1">
                告警 Webhook（可选）
              </label>
              <input
                value={settings.notify_webhook_url}
                onChange={(e) => setSettings({ ...settings, notify_webhook_url: e.target.value })}
                placeholder="飞书 / 自定义 Webhook URL"
                className={`${INPUT_CLS} font-mono text-xs`}
              />
            </div>

            <button
              type="submit"
              disabled={savingSettings}
              className={`px-5 py-2 text-sm ${BTN_PRIMARY}`}
            >
              {savingSettings ? '保存中...' : '保存并应用设置'}
            </button>
          </form>

          <div className="lg:col-span-5 bg-surface border border-line rounded-xl p-5 space-y-4">
            <h4 className="text-sm font-semibold text-ink">调度器实时状态与推送示例</h4>
            {autoSyncStatus && (
              <div className="bg-subtle border border-line rounded-lg p-3 text-xs text-ink-secondary space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-ink-muted">调度状态</span>
                  <StatusBadge
                    status={autoSyncStatus.enabled ? 'running' : 'stopped'}
                    label={autoSyncStatus.enabled ? `运行中 (${autoSyncStatus.interval_sec}s)` : '已暂停'}
                  />
                </div>
                <div className="flex justify-between">
                  <span className="text-ink-muted">自动审批策略</span>
                  <StatusBadge
                    status={POLICY_BADGE_MAP[autoSyncStatus.intercept_auto_policy || autoPolicy].status}
                    label={POLICY_BADGE_MAP[autoSyncStatus.intercept_auto_policy || autoPolicy].label}
                  />
                </div>
                <div className="flex justify-between">
                  <span className="text-ink-muted">Webhook 配置</span>
                  <span>{autoSyncStatus.webhook_configured ? '已配置' : '未配置'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-ink-muted">最近同步</span>
                  <span>{autoSyncStatus.last_run_at ? new Date(autoSyncStatus.last_run_at).toLocaleString() : '尚未运行'}</span>
                </div>
                {autoSyncStatus.last_error && (
                  <div className="text-rose-500 pt-1">错误: {autoSyncStatus.last_error}</div>
                )}
              </div>
            )}

            <div>
              <div className="text-xs text-ink-muted mb-1.5">Webhook JSON 载荷格式</div>
              <pre className="bg-terminal text-terminal-ink border border-line rounded-lg p-3 text-[11px] font-mono overflow-x-auto">
{`{
  "event": "artex_pending_intercepts",
  "count": 1,
  "timestamp": "2026-12-04T10:30:00.000Z",
  "items": [
    { "node_name": "hk-1", "id": 12, "tool_name": "bash" }
  ]
}`}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
