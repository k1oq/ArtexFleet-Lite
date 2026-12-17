import React, { useEffect, useRef, useState } from 'react';
import { Bell, Clock, Database, Layers, RefreshCw, Sliders, Sparkles, Webhook } from 'lucide-react';
import { apiFetch } from '../api';
import { Modal } from './Modal';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS } from './ui';
import type { AutoSyncStatus, FleetEnabledModules, FleetSettings, FleetUiMode, KBSyncMode, NodePublic } from '../types';

export const DEFAULT_ENABLED_MODULES: FleetEnabledModules = {
  command: true,
  deploy: true,
  ops: true,
  sessions: true,
  reports: true,
  cluster: true,
  logs: true,
};

const MODULE_ITEMS: Array<{ key: keyof FleetEnabledModules; label: string; desc: string }> = [
  { key: 'command', label: '审批', desc: '拦截审批、Token 统计与熔断重置' },
  { key: 'logs', label: '日志', desc: '操作日志、作业与容器日志' },
  { key: 'cluster', label: '漏洞', desc: '跨节点漏洞与任务控制' },
  { key: 'reports', label: '报告', desc: '拉取、预览与导出报告' },
  { key: 'sessions', label: '会话', desc: '任务会话、群发与凭据池' },
  { key: 'deploy', label: '部署', desc: 'SSH 批量部署节点' },
  { key: 'ops', label: '运维', desc: '启停升级、技能同步与备份' },
];

interface FleetSettingsModalProps {
  open: boolean;
  onClose: () => void;
  nodes?: NodePublic[];
  settings: FleetSettings;
  autoSync: AutoSyncStatus | null;
  onSaved: (next: FleetSettings) => void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

export const FleetSettingsModal: React.FC<FleetSettingsModalProps> = ({
  open,
  onClose,
  nodes = [],
  settings,
  autoSync,
  onSaved,
  notify,
}) => {
  const [uiMode, setUiMode] = useState<FleetUiMode>(settings.ui_mode === 'pro' ? 'pro' : 'simple');
  const [modules, setModules] = useState<FleetEnabledModules>({
    ...DEFAULT_ENABLED_MODULES,
    ...(settings.enabled_modules || {}),
  });
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(settings.auto_sync_enabled);
  const [intervalSec, setIntervalSec] = useState(settings.auto_sync_interval_sec || 30);
  const [syncSnapshots, setSyncSnapshots] = useState(settings.auto_sync_scope?.sync_snapshots !== false);
  const [syncSessions, setSyncSessions] = useState(settings.auto_sync_scope?.sync_sessions !== false);
  const [syncCredentials, setSyncCredentials] = useState(settings.auto_sync_scope?.sync_credentials !== false);
  const [syncNodeIds, setSyncNodeIds] = useState<string[]>(settings.auto_sync_scope?.node_ids || []);
  const [webhookUrl, setWebhookUrl] = useState(settings.notify_webhook_url || '');
  const [guardEnabled, setGuardEnabled] = useState(settings.task_auto_complete_guard?.enabled !== false);
  const [guardMaxHours, setGuardMaxHours] = useState(settings.task_auto_complete_guard?.max_runtime_hours ?? 8);
  const [guardStallMin, setGuardStallMin] = useState(settings.task_auto_complete_guard?.stall_minutes ?? 60);
  const [guardMinRunHours, setGuardMinRunHours] = useState(
    settings.task_auto_complete_guard?.stall_min_runtime_hours ?? 2,
  );
  const [guardSkipChatMin, setGuardSkipChatMin] = useState(
    settings.task_auto_complete_guard?.skip_active_chat_minutes ?? 15,
  );
  const [guardZeroYieldHours, setGuardZeroYieldHours] = useState(
    settings.task_auto_complete_guard?.zero_yield_hours ?? 0,
  );
  const [kbSyncMode, setKbSyncMode] = useState<KBSyncMode>(settings.kb_sync?.mode || 'off');
  const [kbSyncHours, setKbSyncHours] = useState<number>(settings.kb_sync?.interval_hours ?? 6);
  const [saving, setSaving] = useState(false);
  const [indexStats, setIndexStats] = useState<{
    total_archived: number;
    high_signal: number;
    broad_signal: number;
    total_indexed: number;
    version: string;
  } | null>(null);
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const [rebuildingIndex, setRebuildingIndex] = useState(false);
  const [lastRebuildNote, setLastRebuildNote] = useState('');

  const prevOpenRef = useRef(false);

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open) {
      setConfirmRebuild(false);
      return;
    }
    if (wasOpen) {
      // Modal is already open: ignore 10s background settings refreshes so unsaved edits are preserved.
      return;
    }
    setUiMode(settings.ui_mode === 'pro' ? 'pro' : 'simple');
    setModules({ ...DEFAULT_ENABLED_MODULES, ...(settings.enabled_modules || {}) });
    setAutoSyncEnabled(settings.auto_sync_enabled);
    setIntervalSec(settings.auto_sync_interval_sec || 30);
    setSyncSnapshots(settings.auto_sync_scope?.sync_snapshots !== false);
    setSyncSessions(settings.auto_sync_scope?.sync_sessions !== false);
    setSyncCredentials(settings.auto_sync_scope?.sync_credentials !== false);
    setSyncNodeIds(settings.auto_sync_scope?.node_ids || []);
    setWebhookUrl(settings.notify_webhook_url || '');
    setGuardEnabled(settings.task_auto_complete_guard?.enabled !== false);
    setGuardMaxHours(settings.task_auto_complete_guard?.max_runtime_hours ?? 8);
    setGuardStallMin(settings.task_auto_complete_guard?.stall_minutes ?? 60);
    setGuardMinRunHours(settings.task_auto_complete_guard?.stall_min_runtime_hours ?? 2);
    setGuardSkipChatMin(settings.task_auto_complete_guard?.skip_active_chat_minutes ?? 15);
    setGuardZeroYieldHours(settings.task_auto_complete_guard?.zero_yield_hours ?? 0);
    setKbSyncMode(settings.kb_sync?.mode || 'off');
    setKbSyncHours(settings.kb_sync?.interval_hours ?? 6);
    setConfirmRebuild(false);
    void apiFetch<{
      ok: boolean;
      total_archived: number;
      high_signal: number;
      broad_signal: number;
      total_indexed: number;
      version: string;
    }>('/api/sessions/credentials/index-stats')
      .then((res) => {
        if (res?.ok) {
          setIndexStats({
            total_archived: res.total_archived,
            high_signal: res.high_signal,
            broad_signal: res.broad_signal,
            total_indexed: res.total_indexed,
            version: res.version,
          });
        }
      })
      .catch(() => undefined);
  }, [open, settings]);

  const handleRebuildIndex = async () => {
    setRebuildingIndex(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        scanned: number;
        matched: number;
        elapsed_ms: number;
        total_credentials: number;
        index_stats: {
          total_archived: number;
          high_signal: number;
          broad_signal: number;
          total_indexed: number;
          version: string;
        };
      }>('/api/sessions/credentials/rebuild-index', { method: 'POST' });
      if (res.index_stats) setIndexStats(res.index_stats);
      setConfirmRebuild(false);
      const sec = (res.elapsed_ms / 1000).toFixed(1);
      const summary = `重建完成：索引 ${res.matched.toLocaleString()} 条，凭据 ${res.total_credentials} 条（${sec}s）`;
      setLastRebuildNote(summary);
      notify('success', summary);
    } catch (err) {
      setConfirmRebuild(false);
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setRebuildingIndex(false);
    }
  };

  const toggleSyncNode = (nodeId: string) => {
    setSyncNodeIds((prev) => {
      if (prev.includes(nodeId)) {
        return prev.filter((id) => id !== nodeId);
      }
      return [...prev, nodeId];
    });
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await apiFetch<{ settings: FleetSettings }>('/api/settings/fleet', {
        method: 'PUT',
        body: JSON.stringify({
          ui_mode: uiMode,
          auto_sync_enabled: autoSyncEnabled,
          auto_sync_interval_sec: Math.max(10, Math.min(3600, Math.round(Number(intervalSec) || 30))),
          auto_sync_scope: {
            node_ids: syncNodeIds,
            sync_snapshots: syncSnapshots,
            sync_sessions: syncSessions,
            sync_credentials: syncCredentials,
          },
          notify_webhook_url: webhookUrl.trim(),
          task_auto_complete_guard: {
            enabled: guardEnabled,
            max_runtime_hours: Math.max(0, Math.min(72, Number(guardMaxHours) || 0)),
            stall_minutes: Math.max(0, Math.min(720, Math.round(Number(guardStallMin) || 0))),
            stall_min_runtime_hours: Math.max(0, Math.min(24, Number(guardMinRunHours) || 0)),
            skip_active_chat_minutes: Math.max(0, Math.min(120, Math.round(Number(guardSkipChatMin) || 0))),
            zero_yield_hours: Math.max(0, Math.min(24, Number(guardZeroYieldHours) || 0)),
          },
          kb_sync: {
            mode: kbSyncMode,
            interval_hours: Math.max(1, Math.min(72, Math.round(Number(kbSyncHours) || 6))),
          },
          enabled_modules: modules,
        }),
      });
      notify('success', '设置已保存');
      onSaved(res.settings);
      onClose();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="系统设置"
      subtitle="界面模式、模块开关、定时巡检与自动结单"
      maxWidth="max-w-2xl"
    >
      <div className="space-y-5 text-xs">
        {/* UI Mode Switcher */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-sm text-ink flex items-center gap-1.5">
              <Sparkles className="w-4 h-4 text-brand-fg" />
              界面模式
            </span>
            <span className="text-[11px] text-ink-muted">随时切换</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => setUiMode('simple')}
              className={`text-left p-3 rounded-xl border transition-colors ${
                uiMode === 'simple'
                  ? 'border-brand bg-brand-soft/35 text-ink'
                  : 'border-line bg-subtle/40 text-ink-secondary hover:border-line-strong'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-ink flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-brand-fg" />
                  精简模式
                </span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-emerald-500/15 text-emerald-600 dark:text-emerald-300">
                  默认
                </span>
              </div>
              <p className="text-[11px] text-ink-muted leading-snug mt-1">
                侧栏保留常用入口，其余折叠到「更多」。
              </p>
            </button>

            <button
              type="button"
              onClick={() => setUiMode('pro')}
              className={`text-left p-3 rounded-xl border transition-colors ${
                uiMode === 'pro'
                  ? 'border-brand bg-brand-soft/35 text-ink'
                  : 'border-line bg-subtle/40 text-ink-secondary hover:border-line-strong'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-ink flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-brand-fg" />
                  完整模式
                </span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-subtle border border-line text-ink-muted">
                  全展开
                </span>
              </div>
              <p className="text-[11px] text-ink-muted leading-snug mt-1">
                展开全部分组导航与高级编排选项。
              </p>
            </button>
          </div>
        </div>

        {/* Module toggles */}
        <div className="space-y-2.5 border-t border-line pt-4">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-sm text-ink flex items-center gap-1.5">
              <Sliders className="w-4 h-4 text-brand-fg" />
              模块开关
            </span>
            <button
              type="button"
              onClick={() => setModules({ ...DEFAULT_ENABLED_MODULES })}
              className="text-[11px] text-brand-fg hover:underline"
            >
              全部开启
            </button>
          </div>
          <p className="text-[11px] text-ink-muted">
            关闭后从侧栏和快捷搜索中隐藏。
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {MODULE_ITEMS.map((item) => {
              const checked = modules[item.key];
              return (
                <label
                  key={item.key}
                  className={`flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer transition-colors ${
                    checked
                      ? 'bg-surface border-line-strong'
                      : 'bg-subtle/40 border-line text-ink-muted'
                  }`}
                >
                  <input
                    type="checkbox"
                    className="mt-0.5 shrink-0"
                    checked={checked}
                    onChange={(e) => setModules((prev) => ({ ...prev, [item.key]: e.target.checked }))}
                  />
                  <span className="min-w-0">
                    <span className="font-medium text-ink block">{item.label}</span>
                    <span className="text-[11px] text-ink-muted leading-snug block mt-0.5">{item.desc}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        {/* Auto Sync & Webhook */}
        <div className="space-y-3 border-t border-line pt-4">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-sm text-ink flex items-center gap-1.5">
              <Bell className="w-4 h-4 text-brand-fg" />
              定时巡检与告警
            </span>
            {autoSync?.last_run_at && (
              <span className="text-[11px] font-mono text-ink-muted">
                上次巡检: {new Date(autoSync.last_run_at).toLocaleTimeString('zh-CN', { hour12: false })}
              </span>
            )}
          </div>

          <label className="flex items-center gap-2 text-ink cursor-pointer">
            <input
              type="checkbox"
              checked={autoSyncEnabled}
              onChange={(e) => setAutoSyncEnabled(e.target.checked)}
            />
            <span className="font-medium">开启定时巡检</span>
          </label>

          {/* Custom Auto-Sync Content Toggles */}
          <div className="rounded-lg border border-line bg-subtle/40 p-3 space-y-2.5">
            <div className="font-medium text-ink-secondary">巡检内容</div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <label className="flex items-start gap-2 p-2 rounded border border-line bg-surface cursor-pointer select-none">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={syncSessions}
                  onChange={(e) => setSyncSessions(e.target.checked)}
                />
                <span>
                  <span className="font-medium text-ink block">会话进度</span>
                  <span className="text-[10px] text-ink-muted block">刷新任务状态</span>
                </span>
              </label>

              <label className="flex items-start gap-2 p-2 rounded border border-line bg-surface cursor-pointer select-none">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={syncCredentials}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setSyncCredentials(checked);
                    if (checked) setSyncSessions(true);
                  }}
                />
                <span>
                  <span className="font-medium text-ink block">凭据提取</span>
                  <span className="text-[10px] text-ink-muted block">提取新凭据并归类</span>
                </span>
              </label>

              <label className="flex items-start gap-2 p-2 rounded border border-line bg-surface cursor-pointer select-none">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={syncSnapshots}
                  onChange={(e) => setSyncSnapshots(e.target.checked)}
                />
                <span>
                  <span className="font-medium text-ink block">漏洞与审批</span>
                  <span className="text-[10px] text-ink-muted block">快照与 Webhook 推送</span>
                </span>
              </label>
            </div>

            {nodes.length > 0 && (
              <div className="pt-2 border-t border-line/60 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-ink-secondary">
                    巡检节点（{syncNodeIds.length === 0 ? `全部 ${nodes.length} 台` : `已选 ${syncNodeIds.length}/${nodes.length} 台`}）
                  </span>
                  <div className="flex items-center gap-2 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setSyncNodeIds([])}
                      className={`px-2 py-0.5 rounded border ${
                        syncNodeIds.length === 0
                          ? 'bg-primary text-primary-ink border-primary font-medium'
                          : 'bg-surface border-line text-ink-secondary hover:text-ink'
                      }`}
                    >
                      全部机器 ({nodes.length})
                    </button>
                    {syncNodeIds.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setSyncNodeIds([])}
                        className="text-brand-fg hover:underline"
                      >
                        恢复全部
                      </button>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                  {nodes.map((n) => {
                    const selected = syncNodeIds.includes(n.id);
                    return (
                      <button
                        key={n.id}
                        type="button"
                        onClick={() => toggleSyncNode(n.id)}
                        className={`px-2 py-1 rounded-md border text-[11px] font-mono transition-colors ${
                          selected
                            ? 'bg-brand text-white border-brand font-medium'
                            : syncNodeIds.length === 0
                              ? 'bg-surface border-line text-ink-secondary hover:border-brand/50'
                              : 'bg-surface/60 border-line text-ink-muted hover:text-ink'
                        }`}
                        title={
                          syncNodeIds.length === 0
                            ? `当前为全部机器模式；点击可切换为仅巡检 ${n.name}`
                            : `点击勾选/取消巡检 ${n.name}`
                        }
                      >
                        {selected ? '✓ ' : ''}
                        {n.name}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-ink-secondary font-medium mb-1">巡检周期（秒）</label>
              <input
                type="number"
                min={10}
                max={3600}
                value={intervalSec}
                onChange={(e) => setIntervalSec(Number(e.target.value) || 30)}
                className={`${INPUT_CLS} text-xs`}
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-ink-secondary font-medium mb-1 flex items-center gap-1">
                <Webhook className="w-3 h-3" /> 告警 Webhook（可选）
              </label>
              <input
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                placeholder="https://oapi.dingtalk.com/robot/send?..."
                className={`${INPUT_CLS} font-mono text-xs`}
              />
            </div>
          </div>
        </div>

        {/* Task Auto-Complete Guard */}
        <div className="space-y-3 border-t border-line pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-sm text-ink flex items-center gap-1.5">
              <Clock className="w-4 h-4 text-brand-fg" />
              自动结单
            </span>
            {autoSync?.task_guard && (
              <span className="text-[11px] font-mono text-ink-muted">
                已自动结单 {autoSync.task_guard.auto_completed_count} 次
                {autoSync.task_guard.last_triggered_task ? ` · 最近: ${autoSync.task_guard.last_triggered_task}` : ''}
              </span>
            )}
          </div>

          <label className="flex items-center gap-2 text-ink cursor-pointer">
            <input
              type="checkbox"
              checked={guardEnabled}
              onChange={(e) => setGuardEnabled(e.target.checked)}
            />
            <span className="font-medium">超时或停滞时自动结单</span>
          </label>

          <div className="rounded-lg border border-line bg-subtle/40 p-3 space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div>
                <label className="block text-ink-secondary font-medium mb-1">最长运行（小时，0 不限）</label>
                <input
                  type="number"
                  min={0}
                  max={72}
                  step={0.5}
                  disabled={!guardEnabled}
                  value={guardMaxHours}
                  onChange={(e) => setGuardMaxHours(Number(e.target.value))}
                  className={`${INPUT_CLS} text-xs`}
                />
              </div>
              <div>
                <label className="block text-ink-secondary font-medium mb-1">无产出早停（小时，0 不限）</label>
                <input
                  type="number"
                  min={0}
                  max={24}
                  step={0.5}
                  disabled={!guardEnabled}
                  value={guardZeroYieldHours}
                  onChange={(e) => setGuardZeroYieldHours(Number(e.target.value))}
                  className={`${INPUT_CLS} text-xs`}
                />
              </div>
              <div>
                <label className="block text-ink-secondary font-medium mb-1">停滞阈值（分钟，0 不限）</label>
                <input
                  type="number"
                  min={0}
                  max={720}
                  step={5}
                  disabled={!guardEnabled}
                  value={guardStallMin}
                  onChange={(e) => setGuardStallMin(Number(e.target.value))}
                  className={`${INPUT_CLS} text-xs`}
                />
              </div>
              <div>
                <label className="block text-ink-secondary font-medium mb-1">对话避让（分钟，0 不避让）</label>
                <input
                  type="number"
                  min={0}
                  max={120}
                  disabled={!guardEnabled}
                  value={guardSkipChatMin}
                  onChange={(e) => setGuardSkipChatMin(Number(e.target.value))}
                  className={`${INPUT_CLS} text-xs`}
                />
              </div>
            </div>
            <p className="text-[11px] text-ink-muted leading-snug">
              超时、无产出或运行满 {guardMinRunHours}h 后无活动时自动结单；人工对话期间顺延。
            </p>
          </div>
        </div>

        {/* KB Central Sync Valve */}
        <div className="space-y-2.5 border-t border-line pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-sm text-ink flex items-center gap-1.5">
              <Layers className="w-4 h-4 text-brand-fg" />
              实战知识库（KB）同步阀门
            </span>
            {autoSync?.kb_sync && (
              <span className="text-[11px] font-mono text-ink-muted">
                当前 {autoSync.kb_sync.mode} / {autoSync.kb_sync.interval_hours}h
                {autoSync.kb_sync.last_run_at
                  ? ` · 上次 ${new Date(autoSync.kb_sync.last_run_at).toLocaleString()}`
                  : ''}
              </span>
            )}
          </div>
          <div className="rounded-lg border border-line bg-subtle/40 p-3 space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {(
                [
                  ['off', '关闭（默认）', '仅保留在各子机，可去「知识库」手动拉取通用型'],
                  ['semi_auto', '半自动（策略 A）', '仅上传通用型，verified 正向自动广播，事件型留本地'],
                  ['full_auto', '全自动同步', '仅上传通用型并自动广播，事件型直接留本地'],
                ] as const
              ).map(([m, title, desc]) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setKbSyncMode(m)}
                  className={`text-left rounded-lg border p-2 transition-colors ${
                    kbSyncMode === m
                      ? 'bg-brand-soft/60 border-brand text-ink'
                      : 'bg-surface border-line text-ink-secondary hover:text-ink'
                  }`}
                >
                  <div className="text-xs font-semibold">{title}</div>
                  <div className="text-[11px] text-ink-muted mt-0.5 leading-snug">{desc}</div>
                </button>
              ))}
            </div>
            <div className="flex items-center gap-3">
              <label className="text-ink-secondary font-medium">定时同步周期（小时，1–72）</label>
              <input
                type="number"
                min={1}
                max={72}
                value={kbSyncHours}
                onChange={(e) => setKbSyncHours(Number(e.target.value) || 6)}
                className="w-24 h-8 px-2.5 bg-canvas border border-line rounded-lg text-ink text-xs"
              />
            </div>
          </div>
        </div>

        {/* Data & Credential Index Maintenance */}
        <div className="space-y-2.5 border-t border-line pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-sm text-ink flex items-center gap-1.5">
              <Database className="w-4 h-4 text-brand-fg" />
              索引维护
            </span>
            {indexStats && (
              <span className="text-[11px] font-mono text-ink-muted">
                已索引 {indexStats.total_indexed.toLocaleString()} / {indexStats.total_archived.toLocaleString()} 条历史归档 (v{indexStats.version})
              </span>
            )}
          </div>

          <div className="rounded-lg border border-line bg-subtle/40 p-3 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="font-medium text-ink">重建凭据索引</div>
              <p className="text-[11px] text-ink-muted leading-snug mt-0.5">
                重扫全部历史归档重建索引（约 5～15 秒）。
              </p>
              {lastRebuildNote && (
                <p className="text-[11px] text-emerald-600 dark:text-emerald-300 mt-1">{lastRebuildNote}</p>
              )}
            </div>

            {!confirmRebuild ? (
              <button
                type="button"
                disabled={rebuildingIndex}
                onClick={() => setConfirmRebuild(true)}
                className={`px-3 py-1.5 text-xs shrink-0 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
              >
                <RefreshCw className="w-3.5 h-3.5" />
                重建索引
              </button>
            ) : (
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={rebuildingIndex}
                  onClick={() => setConfirmRebuild(false)}
                  className={`px-2.5 py-1.5 text-xs ${BTN_SECONDARY}`}
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={rebuildingIndex}
                  onClick={() => void handleRebuildIndex()}
                  className={`px-3 py-1.5 text-xs inline-flex items-center gap-1.5 ${BTN_PRIMARY}`}
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${rebuildingIndex ? 'animate-spin' : ''}`} />
                  {rebuildingIndex ? '重建中...' : '确认重建'}
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-3 border-t border-line">
          <button type="button" onClick={onClose} className={`px-4 py-2 text-xs ${BTN_SECONDARY}`}>
            取消
          </button>
          <button type="button" disabled={saving} onClick={() => void handleSave()} className={`px-4 py-2 text-xs ${BTN_PRIMARY}`}>
            {saving ? '保存中...' : '保存设置'}
          </button>
        </div>
      </div>
    </Modal>
  );
};
