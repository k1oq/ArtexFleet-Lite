import React, { useMemo, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileDown,
  Loader2,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { apiFetch } from '../api';
import { AccountReportImportModal } from './AccountReportImportModal';
import { BTN_ACCENT, BTN_SECONDARY, INPUT_CLS } from './ui';
import {
  ACCOUNT_PROVIDER_META,
  ACCOUNT_PROVIDER_ORDER,
  inferAccountProviderKey,
  parseAccountCredential,
  type AccountFormatSource,
  type AccountProviderKey,
  type ParsedAccountCredential,
} from '../utils/accountPoolFormat';
import type { ClusterHighlightsResponse, NodePublic } from '../types';

type CredItem = NonNullable<ClusterHighlightsResponse['credentials']>[number];

interface AccountPoolPanelProps {
  activeAccounts: CredItem[];
  archivedAccounts: CredItem[];
  loadingArchived: boolean;
  nodes: NodePublic[];
  revealSecrets: boolean;
  onToggleRevealSecrets: () => void;
  highlightedCredId?: string;
  onReloadAll: () => Promise<void>;
  dismissing?: boolean;
  onDismissAccounts: (
    items: CredItem[],
    label: string,
    opts?: { skipConfirm?: boolean; purgeOnly?: boolean; fromArchived?: boolean },
  ) => Promise<void>;
  onRestoreAccounts: (items: CredItem[], label?: string) => Promise<void>;
  onCopyText: (text: string, label: string) => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

const TIER_META: Record<string, { label: string; cls: string }> = {
  paid: {
    label: '有效/付费',
    cls: 'bg-emerald-500/15 border-emerald-500/35 text-emerald-700 dark:text-emerald-300',
  },
  free: {
    label: '免费/普通',
    cls: 'bg-sky-500/15 border-sky-500/35 text-sky-700 dark:text-sky-300',
  },
  invalid: {
    label: '已失效',
    cls: 'bg-rose-500/15 border-rose-500/35 text-rose-600 dark:text-rose-300',
  },
  unverified: {
    label: '待人工测活',
    cls: 'bg-amber-500/10 border-amber-500/30 text-amber-700 dark:text-amber-300',
  },
};

const FORMAT_META: Record<AccountFormatSource, { label: string; cls: string }> = {
  json: {
    label: '完整 JSON',
    cls: 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300',
  },
  refresh_token: {
    label: 'Refresh Token',
    cls: 'bg-sky-500/10 border-sky-500/30 text-sky-700 dark:text-sky-300',
  },
  access_only: {
    label: '仅 Access',
    cls: 'bg-amber-500/10 border-amber-500/30 text-amber-700 dark:text-amber-300',
  },
};

function maskTok(tok: string): string {
  const s = (tok || '').trim();
  if (!s) return '-';
  if (s.length <= 16) return `${s.slice(0, 5)}••••••`;
  return `${s.slice(0, 10)}••••••${s.slice(-6)}`;
}

function downloadBlobFile(filename: string, content: string) {
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const AccountPoolPanel: React.FC<AccountPoolPanelProps> = ({
  activeAccounts,
  archivedAccounts,
  loadingArchived,
  nodes,
  revealSecrets,
  onToggleRevealSecrets,
  highlightedCredId,
  onReloadAll,
  dismissing = false,
  onDismissAccounts,
  onRestoreAccounts,
  onCopyText,
  notify,
}) => {
  const [vaultMode, setVaultMode] = useState<'active' | 'archived'>('active');
  const [categoryFilter, setCategoryFilter] = useState<'all' | AccountProviderKey>('all');
  const [formatFilter, setFormatFilter] = useState<'all' | AccountFormatSource>('all');
  const [tierFilter, setTierFilter] = useState<'all' | 'unverified' | 'paid' | 'free' | 'invalid'>('all');
  const [nodeFilter, setNodeFilter] = useState('');
  const [search, setSearch] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const [markingId, setMarkingId] = useState<string>('');
  const [probingBatch, setProbingBatch] = useState(false);
  const [probingGroupKey, setProbingGroupKey] = useState<string>('');
  const [probingItemId, setProbingItemId] = useState<string>('');
  const [cleaningInvalid, setCleaningInvalid] = useState(false);

  const sourcePool = vaultMode === 'archived' ? archivedAccounts : activeAccounts;

  const parsedPool = useMemo(
    () =>
      sourcePool.map((item) => ({
        item,
        parsed: parseAccountCredential(item),
        provider: inferAccountProviderKey(item),
      })),
    [sourcePool],
  );

  const searchAndNodeMatched = useMemo(() => {
    const q = search.trim().toLowerCase();
    return parsedPool.filter(({ item, parsed, provider }) => {
      if (nodeFilter && !item.sources.some((s) => s.node_id === nodeFilter || s.node_name === nodeFilter)) {
        return false;
      }
      if (!q) return true;
      return (
        parsed.email.toLowerCase().includes(q) ||
        parsed.accountId.toLowerCase().includes(q) ||
        parsed.planType.toLowerCase().includes(q) ||
        parsed.subLabel.toLowerCase().includes(q) ||
        ACCOUNT_PROVIDER_META[provider].label.toLowerCase().includes(q) ||
        item.secret.toLowerCase().includes(q) ||
        item.sources.some((s) => s.node_name.toLowerCase().includes(q) || (s.task_name || '').toLowerCase().includes(q))
      );
    });
  }, [parsedPool, nodeFilter, search]);

  const categoryCounts = useMemo(() => {
    const map: Record<string, number> = { all: searchAndNodeMatched.length };
    for (const k of ACCOUNT_PROVIDER_ORDER) map[k] = 0;
    for (const row of searchAndNodeMatched) {
      map[row.provider] = (map[row.provider] || 0) + 1;
    }
    return map;
  }, [searchAndNodeMatched]);

  const filteredRows = useMemo(
    () =>
      searchAndNodeMatched.filter(({ item, parsed, provider }) => {
        if (categoryFilter !== 'all' && provider !== categoryFilter) return false;
        if (formatFilter !== 'all' && parsed.formatSource !== formatFilter) return false;
        const effectiveTier =
          item.ai_tag?.tier === 'paid' || item.ai_tag?.tier === 'free' || item.ai_tag?.tier === 'invalid'
            ? item.ai_tag.tier
            : 'unverified';
        if (tierFilter !== 'all' && effectiveTier !== tierFilter) return false;
        return true;
      }),
    [searchAndNodeMatched, categoryFilter, formatFilter, tierFilter],
  );

  const grouped = useMemo(() => {
    const map = new Map<AccountProviderKey, Array<{ item: CredItem; parsed: ParsedAccountCredential }>>();
    for (const k of ACCOUNT_PROVIDER_ORDER) map.set(k, []);
    for (const row of filteredRows) {
      map.get(row.provider)!.push({ item: row.item, parsed: row.parsed });
    }
    return ACCOUNT_PROVIDER_ORDER.map((k) => ({ key: k, meta: ACCOUNT_PROVIDER_META[k], rows: map.get(k) || [] })).filter(
      (g) => g.rows.length > 0,
    );
  }, [filteredRows]);

  const unverifiedFilteredRows = useMemo(
    () =>
      filteredRows.filter(
        ({ item, provider }) =>
          provider !== 'other_oauth' &&
          (!item.ai_tag ||
            (item.ai_tag.tier !== 'paid' && item.ai_tag.tier !== 'free' && item.ai_tag.tier !== 'invalid')),
      ),
    [filteredRows],
  );

  const probeableFilteredRows = useMemo(
    () => filteredRows.filter(({ provider }) => provider !== 'other_oauth'),
    [filteredRows],
  );

  const allInvalidAccounts = useMemo(
    () => sourcePool.filter((item) => item.ai_tag?.tier === 'invalid'),
    [sourcePool],
  );

  const tierCounts = useMemo(() => {
    const counts: Record<'all' | 'unverified' | 'paid' | 'free' | 'invalid', number> = {
      all: 0,
      unverified: 0,
      paid: 0,
      free: 0,
      invalid: 0,
    };
    for (const { item, parsed, provider } of searchAndNodeMatched) {
      if (categoryFilter !== 'all' && provider !== categoryFilter) continue;
      if (formatFilter !== 'all' && parsed.formatSource !== formatFilter) continue;
      const effectiveTier =
        item.ai_tag?.tier === 'paid' || item.ai_tag?.tier === 'free' || item.ai_tag?.tier === 'invalid'
          ? item.ai_tag.tier
          : 'unverified';
      counts.all += 1;
      counts[effectiveTier] += 1;
    }
    return counts;
  }, [searchAndNodeMatched, categoryFilter, formatFilter]);

  const handlePurgeInvalidAccounts = async (targets: CredItem[], scopeLabel?: string) => {
    if (targets.length === 0) return;
    let label = (scopeLabel || '').trim();
    if (!label) {
      const byProvider = new Map<AccountProviderKey, number>();
      for (const item of targets) {
        const p = inferAccountProviderKey(item);
        byProvider.set(p, (byProvider.get(p) || 0) + 1);
      }
      const parts = ACCOUNT_PROVIDER_ORDER.map((k) => {
        const cnt = byProvider.get(k) || 0;
        return cnt > 0 ? `${ACCOUNT_PROVIDER_META[k].shortLabel} ${cnt}` : '';
      }).filter(Boolean);
      label = parts.length > 0 ? `全部已失效账号（${parts.join(' · ')}）` : '全部已失效账号';
    }
    setCleaningInvalid(true);
    try {
      await onDismissAccounts(targets, label, {
        purgeOnly: true,
        fromArchived: vaultMode === 'archived',
      });
    } finally {
      setCleaningInvalid(false);
    }
  };

  const handleProbeAccounts = async (
    targetItems: CredItem[],
    opts?: { singleId?: string; groupKey?: string; confirmMsg?: string },
  ) => {
    const cleanTargets = targetItems.filter((it) => inferAccountProviderKey(it) !== 'other_oauth');
    if (cleanTargets.length === 0) {
      notify('error', '当前所选账号属于暂不支持自动测活的渠道');
      return;
    }
    if (opts?.confirmMsg && !window.confirm(opts.confirmMsg)) {
      return;
    }
    if (opts?.singleId) setProbingItemId(opts.singleId);
    else if (opts?.groupKey) setProbingGroupKey(opts.groupKey);
    else setProbingBatch(true);

    try {
      let totalProbed = 0;
      let totalRotated = 0;
      const counts = { paid: 0, free: 0, invalid: 0, unverified: 0 };
      const chunkSize = 50;
      for (let i = 0; i < cleanTargets.length; i += chunkSize) {
        const chunk = cleanTargets.slice(i, i + chunkSize);
        const res = await apiFetch<{
          ok: boolean;
          probed: number;
          rotated: number;
          tier_counts: { paid: number; free: number; invalid: number; unverified: number };
        }>('/api/sessions/accounts/probe', {
          method: 'POST',
          body: JSON.stringify({
            scope: vaultMode,
            items: chunk.map((c) => ({ secret: c.secret, domain: c.domain, username: c.username })),
          }),
        });
        totalProbed += res.probed || 0;
        totalRotated += res.rotated || 0;
        counts.paid += res.tier_counts?.paid || 0;
        counts.free += res.tier_counts?.free || 0;
        counts.invalid += res.tier_counts?.invalid || 0;
        counts.unverified += res.tier_counts?.unverified || 0;
      }

      const rtMsg = totalRotated > 0 ? `（已自动回写 ${totalRotated} 个新 Refresh Token）` : '';
      notify(
        totalProbed > 0 ? 'success' : 'error',
        `测活完成（实测 ${totalProbed}/${cleanTargets.length}）：有效/付费 ${counts.paid} · 降级免费 ${counts.free} · 已失效 ${counts.invalid} · 未核验 ${counts.unverified}${rtMsg}`,
      );
      await onReloadAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setProbingItemId('');
      setProbingGroupKey('');
      setProbingBatch(false);
    }
  };

  const handleMarkStatus = async (
    item: CredItem,
    tier: 'paid' | 'free' | 'invalid' | 'unverified',
  ) => {
    setMarkingId(item.id);
    try {
      await apiFetch('/api/sessions/accounts/mark-status', {
        method: 'POST',
        body: JSON.stringify({
          items: [{ secret: item.secret, domain: item.domain, username: item.username }],
          tier,
        }),
      });
      notify('success', `已标注为「${TIER_META[tier].label}」`);
      await onReloadAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setMarkingId('');
    }
  };

  return (
    <div className="space-y-3 text-xs">
      {/* Top Banner + Import + Vault Toggle */}
      <div className="bg-surface border border-line rounded-xl p-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex items-center rounded-lg bg-subtle border border-line p-0.5">
            <button
              type="button"
              onClick={() => setVaultMode('active')}
              className={`px-3 py-1 rounded-md font-semibold transition-colors tabular-nums ${
                vaultMode === 'active'
                  ? 'bg-surface text-ink shadow-sm border border-line/80'
                  : 'text-ink-secondary hover:text-ink'
              }`}
            >
              ⚡ 活跃账号 ({activeAccounts.length})
            </button>
            <button
              type="button"
              onClick={() => setVaultMode('archived')}
              className={`px-3 py-1 rounded-md font-semibold transition-colors inline-flex items-center gap-1.5 tabular-nums ${
                vaultMode === 'archived'
                  ? 'bg-surface text-brand-fg shadow-sm border border-brand/40'
                  : 'text-ink-secondary hover:text-ink'
              }`}
            >
              <Archive className="w-3.5 h-3.5" />
              <span>已归档 ({archivedAccounts.length})</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="px-2.5 py-1 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 text-[11px] font-medium inline-flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5" />
              仅手动测活 · 自动回写新 Token
            </span>
            <button
              type="button"
              disabled={probingBatch || unverifiedFilteredRows.length === 0}
              onClick={() => void handleProbeAccounts(unverifiedFilteredRows.map((r) => r.item))}
              className={`px-2.5 py-1.5 ${BTN_SECONDARY} inline-flex items-center gap-1 disabled:opacity-40`}
              title="测活当前未核验账号"
            >
              {probingBatch ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5 text-amber-500" />}
              <span>测活未验 ({unverifiedFilteredRows.length})</span>
            </button>
            <button
              type="button"
              disabled={probingBatch || probeableFilteredRows.length === 0}
              onClick={() =>
                void handleProbeAccounts(
                  probeableFilteredRows.map((r) => r.item),
                  {
                    confirmMsg: `确认测活当前全部 ${probeableFilteredRows.length} 个账号？轮换产生的新 Refresh Token 将自动保存。`,
                  },
                )
              }
              className={`px-2.5 py-1.5 ${BTN_SECONDARY} inline-flex items-center gap-1 disabled:opacity-40`}
              title="重测当前全部可测活账号"
            >
              {probingBatch ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5 text-brand-fg" />}
              <span>测活全部 ({probeableFilteredRows.length})</span>
            </button>
            <button
              type="button"
              disabled={cleaningInvalid || dismissing || probingBatch || allInvalidAccounts.length === 0}
              onClick={() => void handlePurgeInvalidAccounts(allInvalidAccounts)}
              title="永久清理已失效账号并防重复入池"
              className="px-2.5 py-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 font-medium inline-flex items-center gap-1 transition-colors disabled:opacity-40"
            >
              {cleaningInvalid ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
              <span>{vaultMode === 'archived' ? '抹除失效' : '清理失效'} ({allInvalidAccounts.length})</span>
            </button>
            <button
              type="button"
              onClick={onToggleRevealSecrets}
              className={`px-2.5 py-1.5 ${BTN_SECONDARY} inline-flex items-center gap-1`}
            >
              {revealSecrets ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
              <span>{revealSecrets ? '隐藏' : '明文'}</span>
            </button>
            <button
              type="button"
              onClick={() => setImportOpen(true)}
              className={`px-3 py-1.5 ${BTN_ACCENT} inline-flex items-center gap-1.5`}
            >
              <Upload className="w-3.5 h-3.5" />
              <span>导入账号</span>
            </button>
          </div>
        </div>

        {/* Category Pills */}
        <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-line/70">
          <button
            type="button"
            onClick={() => setCategoryFilter('all')}
            className={`px-2.5 py-1 rounded-md border font-medium transition-colors tabular-nums ${
              categoryFilter === 'all'
                ? 'bg-primary text-primary-ink border-primary'
                : 'bg-subtle border-line text-ink-secondary hover:text-ink'
            }`}
          >
            全部 ({categoryCounts.all || 0})
          </button>
          {ACCOUNT_PROVIDER_ORDER.map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setCategoryFilter(k)}
              className={`px-2.5 py-1 rounded-md border font-medium transition-colors tabular-nums ${
                categoryFilter === k
                  ? 'bg-primary text-primary-ink border-primary'
                  : 'bg-subtle border-line text-ink-secondary hover:text-ink'
              }`}
            >
              {ACCOUNT_PROVIDER_META[k].shortLabel} ({categoryCounts[k] || 0})
            </button>
          ))}
        </div>

        {/* Secondary Filter Bar: Format + Manual Tier + Machine + Search */}
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-line/70">
          <div className="inline-flex items-center rounded-lg border border-line bg-subtle p-0.5 text-[11px]">
            {(
              [
                ['all', '全部形态'],
                ['json', '完整 JSON'],
                ['refresh_token', '含 Refresh Token'],
                ['access_only', '仅 Access'],
              ] as const
            ).map(([val, lbl]) => (
              <button
                key={val}
                type="button"
                onClick={() => setFormatFilter(val)}
                className={`px-2 py-0.5 rounded font-medium ${
                  formatFilter === val ? 'bg-surface text-ink shadow-xs' : 'text-ink-muted hover:text-ink'
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>

          <div className="inline-flex items-center rounded-lg border border-line bg-subtle p-0.5 text-[11px]">
            {(
              [
                ['all', '全部状态'],
                ['unverified', '待人工测活'],
                ['paid', '有效/付费'],
                ['free', '免费/普通'],
                ['invalid', '已失效'],
              ] as const
            ).map(([val, lbl]) => (
              <button
                key={val}
                type="button"
                onClick={() => setTierFilter(val)}
                className={`px-2 py-0.5 rounded font-medium ${
                  tierFilter === val ? 'bg-surface text-ink shadow-xs' : 'text-ink-muted hover:text-ink'
                }`}
              >
                {lbl} ({tierCounts[val] || 0})
              </button>
            ))}
          </div>

          <select
            value={nodeFilter}
            onChange={(e) => setNodeFilter(e.target.value)}
            className="px-2 py-1 rounded-lg border border-line bg-subtle text-[11px] text-ink"
          >
            <option value="">全部节点</option>
            {nodes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name}
              </option>
            ))}
          </select>

          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索邮箱、套餐或来源任务..."
              className={`${INPUT_CLS} pl-8 py-1 text-[11px]`}
            />
          </div>

          {vaultMode === 'archived' && archivedAccounts.length > 0 && (
            <button
              type="button"
              onClick={() => void onRestoreAccounts(archivedAccounts, `归档账号 (${archivedAccounts.length} 条)`)}
              className={`px-2.5 py-1 ${BTN_SECONDARY} inline-flex items-center gap-1`}
            >
              <RotateCcw className="w-3 h-3" /> 移回活跃池 ({archivedAccounts.length})
            </button>
          )}
        </div>
      </div>

      {/* Grouped Account Cards */}
      {loadingArchived && vaultMode === 'archived' && archivedAccounts.length === 0 ? (
        <div className="bg-surface border border-line rounded-xl p-10 text-center text-ink-muted">
          正在加载历史归档账号...
        </div>
      ) : grouped.length === 0 ? (
        <div className="bg-surface border border-line rounded-xl p-10 text-center space-y-2">
          <div className="text-ink-secondary font-medium">暂无账号记录</div>
          <div className="text-[11px] text-ink-muted">
            可点击右上角「导入账号」从报告提取并入池。
          </div>
        </div>
      ) : (
        grouped.map(({ key, meta, rows }) => {
          const batchRts = rows.map((r) => r.parsed.refreshToken).filter(Boolean);
          const batchJsons = rows.map((r) => r.parsed.compactJson).filter(Boolean);
          const groupInvalidItems = rows.filter(({ item }) => item.ai_tag?.tier === 'invalid').map((r) => r.item);
          return (
            <div key={key} id={`cred-group-${key}`} className="bg-surface border border-line rounded-xl overflow-hidden">
              <div className="px-3.5 py-2.5 bg-subtle border-b border-line flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-ink">{meta.label}</span>
                  <span className="px-1.5 py-0.5 rounded bg-surface border border-line text-[10px] font-mono tabular-nums">
                    {rows.length} 条
                  </span>
                  <span className="text-[11px] text-ink-muted">{meta.hint}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <button
                    type="button"
                    disabled={key === 'other_oauth' || probingBatch || probingGroupKey === key}
                    onClick={() =>
                      void handleProbeAccounts(
                        rows.map((r) => r.item),
                        {
                          groupKey: key,
                          confirmMsg: `确认测活「${meta.label}」共 ${rows.length} 个账号？新 Refresh Token 将自动保存。`,
                        },
                      )
                    }
                    title={key === 'other_oauth' ? '该渠道暂不支持测活' : `测活本组 (${rows.length})`}
                    className="px-2 py-0.5 rounded border border-brand/40 bg-brand-soft/40 hover:bg-brand-soft/70 text-brand-fg font-medium inline-flex items-center gap-1 disabled:opacity-40"
                  >
                    {probingGroupKey === key ? <Loader2 className="w-2.5 h-2.5 animate-spin" /> : <Sparkles className="w-2.5 h-2.5" />}
                    <span>验活本组 ({rows.length})</span>
                  </button>
                  {batchRts.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void onCopyText(batchRts.join('\n'), `${meta.shortLabel} Refresh Token (${batchRts.length} 条)`)}
                      className="px-2 py-0.5 rounded border border-line bg-surface hover:bg-muted-bg text-ink-secondary hover:text-ink inline-flex items-center gap-1"
                    >
                      <Copy className="w-2.5 h-2.5" /> 批量复制 Refresh Token ({batchRts.length})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void onCopyText(batchJsons.join('\n'), `${meta.shortLabel} JSON (${batchJsons.length} 条)`)}
                    className="px-2 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-700 dark:text-emerald-300 font-medium inline-flex items-center gap-1"
                  >
                    <Copy className="w-2.5 h-2.5" /> 批量复制 JSON ({batchJsons.length})
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      downloadBlobFile(
                        `${key}-accounts-${new Date().toISOString().slice(0, 10)}.json`,
                        JSON.stringify(
                          rows.map((r) => {
                            try {
                              return JSON.parse(r.parsed.compactJson);
                            } catch {
                              return r.parsed.compactJson;
                            }
                          }),
                          null,
                          2,
                        ),
                      )
                    }
                    className="px-2 py-0.5 rounded border border-line bg-surface hover:bg-muted-bg text-ink-secondary hover:text-ink inline-flex items-center gap-1"
                  >
                    <Download className="w-2.5 h-2.5" /> 批量下载 JSON
                  </button>
                  {groupInvalidItems.length > 0 && (
                    <button
                      type="button"
                      disabled={cleaningInvalid || dismissing || probingBatch}
                      onClick={() =>
                        void handlePurgeInvalidAccounts(groupInvalidItems, `${meta.shortLabel} 本组已失效账号`)
                      }
                      title="永久清理本组失效账号"
                      className="px-2 py-0.5 rounded border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-700 dark:text-rose-300 font-medium inline-flex items-center gap-1 disabled:opacity-40"
                    >
                      <Trash2 className="w-2.5 h-2.5" /> {vaultMode === 'archived' ? '抹除失效' : '清理失效'} ({groupInvalidItems.length})
                    </button>
                  )}
                  {vaultMode === 'active' ? (
                    <button
                      type="button"
                      disabled={cleaningInvalid || dismissing}
                      onClick={() =>
                        void onDismissAccounts(
                          rows.map((r) => r.item),
                          `${meta.shortLabel} 本组账号`,
                          { fromArchived: false },
                        )
                      }
                      className="px-2 py-0.5 rounded border border-line bg-surface hover:bg-muted-bg text-ink-muted hover:text-ink inline-flex items-center gap-1 disabled:opacity-40"
                    >
                      <Archive className="w-2.5 h-2.5" /> 归档本组
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="divide-y divide-line/60">
                {rows.map(({ item, parsed }) => {
                  const tierKey =
                    item.ai_tag?.tier === 'paid' || item.ai_tag?.tier === 'free' || item.ai_tag?.tier === 'invalid'
                      ? item.ai_tag.tier
                      : 'unverified';
                  const tierMeta = TIER_META[tierKey];
                  const fmtMeta = FORMAT_META[parsed.formatSource];
                  const isHighlighted = highlightedCredId === item.id;
                  const tokenPreview = revealSecrets
                    ? parsed.refreshToken || parsed.accessToken || parsed.compactJson
                    : maskTok(parsed.refreshToken || parsed.accessToken);
                  return (
                    <div
                      key={item.id}
                      data-cred-id={item.id}
                      className={`px-3.5 py-2.5 flex flex-col gap-1.5 transition-colors ${
                        isHighlighted ? 'bg-brand-soft/30' : 'hover:bg-subtle/40'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                          <span className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold ${tierMeta.cls}`}>
                            {tierMeta.label}
                          </span>
                          {parsed.planType && (
                            <span className="px-1.5 py-0.5 rounded bg-violet-500/15 border border-violet-500/30 text-[10px] font-semibold text-violet-700 dark:text-violet-300">
                              {parsed.planType}
                            </span>
                          )}
                          <span className={`px-1.5 py-0.5 rounded border text-[10px] font-medium ${fmtMeta.cls}`}>
                            {fmtMeta.label}
                          </span>
                          <span className="font-mono font-semibold text-ink">
                            {parsed.email || (parsed.accountId ? `account:${parsed.accountId.slice(0, 18)}` : parsed.subLabel)}
                          </span>
                          {parsed.email && parsed.accountId && (
                            <span className="font-mono text-[10px] text-ink-muted">
                              ({parsed.accountId.slice(0, 14)})
                            </span>
                          )}
                          <span className="font-mono text-[11px] text-ink-secondary break-all">
                            {tokenPreview}
                          </span>
                          {parsed.expiry && (
                            <span className="text-[10px] text-ink-muted">到期/刷新：{parsed.expiry.slice(0, 19).replace('T', ' ')}</span>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-1 text-[10px]">
                          <button
                            type="button"
                            disabled={key === 'other_oauth' || probingBatch || probingGroupKey === key || probingItemId === item.id}
                            onClick={() => void handleProbeAccounts([item], { singleId: item.id })}
                            title={key === 'other_oauth' ? '暂不支持测活' : '刷新测活并回写新 Token'}
                            className="px-1.5 py-0.5 rounded border border-brand/40 bg-brand-soft/40 hover:bg-brand-soft/70 text-brand-fg font-medium inline-flex items-center gap-0.5 disabled:opacity-40"
                          >
                            {probingItemId === item.id ? <Loader2 className="w-2.5 h-2.5 animate-spin" /> : <Sparkles className="w-2.5 h-2.5" />}
                            <span>测活</span>
                          </button>
                          {parsed.email && (
                            <button
                              type="button"
                              onClick={() => void onCopyText(parsed.email, '账号邮箱')}
                              className="px-1.5 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-ink-secondary hover:text-ink"
                            >
                              复制邮箱
                            </button>
                          )}
                          {parsed.refreshToken && (
                            <button
                              type="button"
                              onClick={() => void onCopyText(parsed.refreshToken, 'Refresh Token')}
                              className="px-1.5 py-0.5 rounded border border-sky-500/40 bg-sky-500/10 hover:bg-sky-500/20 text-sky-700 dark:text-sky-300 font-medium"
                            >
                              复制 Refresh Token
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void onCopyText(parsed.compactJson, `${parsed.subLabel} JSON`)}
                            className="px-1.5 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-700 dark:text-emerald-300 font-medium"
                          >
                            复制 JSON
                          </button>
                          <button
                            type="button"
                            onClick={() => downloadBlobFile(parsed.fileName, parsed.prettyJson)}
                            title={`下载 ${parsed.fileName}`}
                            className="px-1.5 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-ink-secondary hover:text-ink inline-flex items-center gap-0.5"
                          >
                            <FileDown className="w-2.5 h-2.5" /> .json
                          </button>
                        </div>
                      </div>

                      {/* Manual status marking + sources */}
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-ink-muted">
                        <div className="flex flex-wrap items-center gap-1">
                          <span>人工标注：</span>
                          {(
                            [
                              ['paid', '有效', 'text-emerald-700 dark:text-emerald-300 border-emerald-500/35 bg-emerald-500/10'],
                              ['free', '免费', 'text-sky-700 dark:text-sky-300 border-sky-500/35 bg-sky-500/10'],
                              ['invalid', '失效', 'text-rose-600 dark:text-rose-300 border-rose-500/35 bg-rose-500/10'],
                              ['unverified', '待测', 'text-ink-secondary border-line bg-subtle'],
                            ] as const
                          ).map(([tVal, tLbl, activeCls]) => (
                            <button
                              key={tVal}
                              type="button"
                              disabled={markingId === item.id}
                              onClick={() => void handleMarkStatus(item, tVal)}
                              className={`px-1.5 py-0.2 rounded border transition-colors ${
                                tierKey === tVal
                                  ? `${activeCls} font-semibold`
                                  : 'border-line/70 bg-surface text-ink-muted hover:text-ink'
                              }`}
                            >
                              {tierKey === tVal && <CheckCircle2 className="w-2.5 h-2.5 inline mr-0.5" />}
                              {tLbl}
                            </button>
                          ))}
                          <span className="ml-2 truncate max-w-[360px]">
                            来源：{(item.sources || []).map((s) => `${s.node_name} #${s.task_id}`).join(', ')}
                          </span>
                          {item.ai_tag?.summary && (
                            <span
                              className="ml-1 px-1.5 py-0.2 rounded bg-subtle border border-line/70 text-[10px] text-ink-secondary max-w-[260px] truncate"
                              title={item.ai_tag.summary}
                            >
                              {item.ai_tag.summary}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-1">
                          {vaultMode === 'active' ? (
                            <>
                              <button
                                type="button"
                                disabled={cleaningInvalid || dismissing}
                                onClick={() =>
                                  void onDismissAccounts([item], parsed.displayTitle, {
                                    skipConfirm: true,
                                    fromArchived: false,
                                  })
                                }
                                className="px-1.5 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-ink-muted hover:text-ink inline-flex items-center gap-0.5 disabled:opacity-40"
                              >
                                <Archive className="w-2.5 h-2.5" /> 归档
                              </button>
                              <button
                                type="button"
                                disabled={cleaningInvalid || dismissing}
                                onClick={() =>
                                  void onDismissAccounts([item], parsed.displayTitle, {
                                    purgeOnly: true,
                                    fromArchived: false,
                                  })
                                }
                                className="px-1.5 py-0.5 rounded border border-line bg-subtle hover:bg-rose-500/10 text-ink-muted hover:text-rose-600 inline-flex items-center gap-0.5 disabled:opacity-40"
                              >
                                <Trash2 className="w-2.5 h-2.5" /> 清理
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                onClick={() => void onRestoreAccounts([item], parsed.displayTitle)}
                                className="px-1.5 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-ink-secondary inline-flex items-center gap-0.5"
                              >
                                <RotateCcw className="w-2.5 h-2.5" /> 移回活跃
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  void onDismissAccounts([item], parsed.displayTitle, {
                                    purgeOnly: true,
                                    fromArchived: true,
                                  })
                                }
                                className="px-1.5 py-0.5 rounded border border-line bg-subtle hover:bg-rose-500/10 text-ink-muted hover:text-rose-600 inline-flex items-center gap-0.5"
                              >
                                <Trash2 className="w-2.5 h-2.5" /> 抹除
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })
      )}

      <AccountReportImportModal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImported={onReloadAll}
        notify={notify}
      />
    </div>
  );
};
