import React, { useMemo, useState } from 'react';
import {
  Archive,
  Check,
  ChevronDown,
  Copy,
  Download,
  FileDown,
  Loader2,
  MoreHorizontal,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { apiFetch } from '../api';
import { AccountReportImportModal } from './AccountReportImportModal';
import { BTN_ACCENT, BTN_SECONDARY, INPUT_CLS, SELECT_CLS } from './ui';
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

const TIER_META: Record<
  'paid' | 'low_tier' | 'free' | 'invalid' | 'unverified',
  { label: string; dot: string; cls: string }
> = {
  paid: {
    label: '有效',
    dot: 'bg-emerald-500',
    cls: 'bg-emerald-500/12 border-emerald-500/30 text-emerald-700 dark:text-emerald-300',
  },
  low_tier: {
    label: '仅低阶',
    dot: 'bg-cyan-500',
    cls: 'bg-cyan-500/12 border-cyan-500/30 text-cyan-700 dark:text-cyan-300',
  },
  free: {
    label: '免费',
    dot: 'bg-sky-500',
    cls: 'bg-sky-500/12 border-sky-500/30 text-sky-700 dark:text-sky-300',
  },
  invalid: {
    label: '失效',
    dot: 'bg-rose-500',
    cls: 'bg-rose-500/12 border-rose-500/30 text-rose-600 dark:text-rose-300',
  },
  unverified: {
    label: '待测',
    dot: 'bg-amber-500',
    cls: 'bg-amber-500/10 border-amber-500/25 text-amber-700 dark:text-amber-300',
  },
};

const FORMAT_META: Record<AccountFormatSource, { label: string }> = {
  json: { label: 'JSON' },
  refresh_token: { label: 'Refresh Token' },
  access_only: { label: 'Access' },
};

function planBadgeClass(planType: string): string {
  const low = planType.trim().toLowerCase();
  if (low === 'ai ultra' || low === 'max 20x' || low === 'pro' || low === 'enterprise') {
    return 'bg-amber-500/15 border-amber-500/40 text-amber-700 dark:text-amber-300 font-semibold';
  }
  if (
    low === 'ai pro' ||
    low === 'max 5x' ||
    low === 'max' ||
    low === 'plus' ||
    low === 'team' ||
    low === 'gcp standard' ||
    low === 'go' ||
    low === 'edu'
  ) {
    return 'bg-violet-500/12 border-violet-500/30 text-violet-700 dark:text-violet-300 font-medium';
  }
  return 'bg-subtle border-line text-ink-muted';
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
  const [tierFilter, setTierFilter] = useState<'all' | 'unverified' | 'paid' | 'low_tier' | 'free' | 'invalid'>('all');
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
          item.ai_tag?.tier === 'paid' ||
          item.ai_tag?.tier === 'low_tier' ||
          item.ai_tag?.tier === 'free' ||
          item.ai_tag?.tier === 'invalid'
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
            (item.ai_tag.tier !== 'paid' &&
              item.ai_tag.tier !== 'low_tier' &&
              item.ai_tag.tier !== 'free' &&
              item.ai_tag.tier !== 'invalid')),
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
    const counts: Record<'all' | 'unverified' | 'paid' | 'low_tier' | 'free' | 'invalid', number> = {
      all: 0,
      unverified: 0,
      paid: 0,
      low_tier: 0,
      free: 0,
      invalid: 0,
    };
    for (const { item, parsed, provider } of searchAndNodeMatched) {
      if (categoryFilter !== 'all' && provider !== categoryFilter) continue;
      if (formatFilter !== 'all' && parsed.formatSource !== formatFilter) continue;
      const effectiveTier =
        item.ai_tag?.tier === 'paid' ||
        item.ai_tag?.tier === 'low_tier' ||
        item.ai_tag?.tier === 'free' ||
        item.ai_tag?.tier === 'invalid'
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
      notify('error', '所选渠道暂不支持自动测活');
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
      let totalArchived = 0;
      const counts = { paid: 0, free: 0, invalid: 0, unverified: 0 };
      const chunkSize = 50;
      for (let i = 0; i < cleanTargets.length; i += chunkSize) {
        const chunk = cleanTargets.slice(i, i + chunkSize);
        const res = await apiFetch<{
          ok: boolean;
          probed: number;
          rotated: number;
          archived?: number;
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
        totalArchived += res.archived || 0;
        counts.paid += res.tier_counts?.paid || 0;
        counts.free += res.tier_counts?.free || 0;
        counts.invalid += res.tier_counts?.invalid || 0;
        counts.unverified += res.tier_counts?.unverified || 0;
      }

      const rtMsg = totalRotated > 0 ? `，已自动保存 ${totalRotated} 个新 Refresh Token` : '';
      const archMsg = totalArchived > 0 ? `，已自动归档 ${totalArchived} 个失效账号` : '';
      notify(
        totalProbed > 0 ? 'success' : 'error',
        `测活完成（${totalProbed}/${cleanTargets.length}）：有效 ${counts.paid} · 免费 ${counts.free} · 失效 ${counts.invalid} · 未核验 ${counts.unverified}${rtMsg}${archMsg}`,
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
    tier: 'paid' | 'low_tier' | 'free' | 'invalid' | 'unverified',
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

  const visiblePlatformKeys = useMemo(
    () => ACCOUNT_PROVIDER_ORDER.filter((k) => (categoryCounts[k] || 0) > 0 || categoryFilter === k),
    [categoryCounts, categoryFilter],
  );

  return (
    <div className="space-y-3 text-xs">
      {/* Compact 2-Row Apple-Style Toolbar */}
      <div className="bg-surface border border-line rounded-xl p-3 space-y-2.5">
        {/* Row 1: Vault & Status Switchers | Core Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center rounded-lg bg-subtle border border-line p-0.5">
              <button
                type="button"
                onClick={() => setVaultMode('active')}
                className={`px-3 py-1 rounded-md font-medium transition-colors tabular-nums ${
                  vaultMode === 'active'
                    ? 'bg-surface text-ink shadow-2xs'
                    : 'text-ink-muted hover:text-ink'
                }`}
              >
                当前 ({activeAccounts.length})
              </button>
              <button
                type="button"
                onClick={() => setVaultMode('archived')}
                className={`px-3 py-1 rounded-md font-medium transition-colors tabular-nums ${
                  vaultMode === 'archived'
                    ? 'bg-surface text-ink shadow-2xs'
                    : 'text-ink-muted hover:text-ink'
                }`}
              >
                已归档 ({archivedAccounts.length})
              </button>
            </div>

            <div className="inline-flex items-center rounded-lg bg-subtle border border-line p-0.5 text-[11px]">
              {(
                [
                  ['all', '全部'],
                  ['paid', '有效'],
                  ['low_tier', '仅低阶'],
                  ['free', '免费'],
                  ['unverified', '待测'],
                  ['invalid', '失效'],
                ] as const
              )
                .filter(([val]) => val === 'all' || tierFilter === val || (tierCounts[val] || 0) > 0)
                .map(([val, lbl]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setTierFilter(val)}
                    className={`px-2.5 py-1 rounded-md font-medium transition-colors tabular-nums ${
                      tierFilter === val
                        ? 'bg-surface text-ink shadow-2xs'
                        : 'text-ink-muted hover:text-ink'
                    }`}
                  >
                    {lbl} ({tierCounts[val] || 0})
                  </button>
                ))}
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={probingBatch || unverifiedFilteredRows.length === 0}
              onClick={() => void handleProbeAccounts(unverifiedFilteredRows.map((r) => r.item))}
              className={`px-3 py-1.5 inline-flex items-center gap-1.5 disabled:opacity-40 ${BTN_ACCENT}`}
              title="测活当前未核验账号，失效账号自动归档，有效账号自动保存轮换后的新 Refresh Token"
            >
              {probingBatch ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
              <span>测活未验 ({unverifiedFilteredRows.length})</span>
            </button>

            <button
              type="button"
              onClick={() => setImportOpen(true)}
              className={`px-3 py-1.5 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
            >
              <Upload className="w-3.5 h-3.5" />
              <span>导入账号</span>
            </button>

            <details
              className="relative"
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false;
              }}
            >
              <summary
                aria-label="更多账号操作"
                className={`cursor-pointer list-none h-8 w-8 inline-flex items-center justify-center rounded-lg relative ${BTN_SECONDARY}`}
                title="更多操作与形态筛选"
              >
                <MoreHorizontal className="w-4 h-4" />
                {formatFilter !== 'all' && (
                  <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-brand" />
                )}
              </summary>
              <div
                className="absolute z-30 right-0 mt-1.5 w-52 rounded-xl border border-line bg-surface shadow-xl p-1 text-xs text-ink"
                onClick={(e) => e.currentTarget.closest('details')?.removeAttribute('open')}
              >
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
                  className="flex items-center justify-between w-full px-3 py-2 rounded-lg hover:bg-subtle text-left disabled:opacity-40"
                >
                  <span className="inline-flex items-center gap-2">
                    <Sparkles className="w-3.5 h-3.5 text-brand-fg" /> 测活全部
                  </span>
                  <span className="font-mono text-[11px] text-ink-muted tabular-nums">
                    {probeableFilteredRows.length}
                  </span>
                </button>

                {vaultMode === 'archived' && archivedAccounts.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void onRestoreAccounts(archivedAccounts, `归档账号 (${archivedAccounts.length} 条)`)}
                    className="flex items-center justify-between w-full px-3 py-2 rounded-lg hover:bg-subtle text-left"
                  >
                    <span className="inline-flex items-center gap-2">
                      <RotateCcw className="w-3.5 h-3.5 text-ink-muted" /> 全部移回活跃
                    </span>
                    <span className="font-mono text-[11px] text-ink-muted tabular-nums">
                      {archivedAccounts.length}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  disabled={cleaningInvalid || dismissing || probingBatch || allInvalidAccounts.length === 0}
                  onClick={() => void handlePurgeInvalidAccounts(allInvalidAccounts)}
                  className="flex items-center justify-between w-full px-3 py-2 rounded-lg hover:bg-rose-500/10 text-rose-600 dark:text-rose-400 text-left disabled:opacity-40"
                >
                  <span className="inline-flex items-center gap-2">
                    <Trash2 className="w-3.5 h-3.5" /> {vaultMode === 'archived' ? '抹除已失效' : '清理已失效'}
                  </span>
                  <span className="font-mono text-[11px] tabular-nums">{allInvalidAccounts.length}</span>
                </button>

                <div className="my-1 border-t border-line" />
                <div className="px-3 py-1 text-[10px] font-medium text-ink-muted">凭证形态</div>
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
                    className="flex items-center justify-between w-full px-3 py-1.5 rounded-lg hover:bg-subtle text-left"
                  >
                    <span>{lbl}</span>
                    {formatFilter === val && <Check className="w-3.5 h-3.5 text-brand-fg" />}
                  </button>
                ))}
              </div>
            </details>
          </div>
        </div>

        {/* Row 2: Non-zero Platform Pills | Compact Node Select + Search */}
        <div className="pt-2 border-t border-line/70 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5 flex-1 min-w-0">
            <button
              type="button"
              onClick={() => setCategoryFilter('all')}
              className={`px-2.5 py-1 rounded-lg border font-medium transition-colors tabular-nums ${
                categoryFilter === 'all'
                  ? 'bg-primary text-primary-ink border-primary'
                  : 'bg-subtle border-line text-ink-secondary hover:text-ink'
              }`}
            >
              全部 ({categoryCounts.all || 0})
            </button>
            {visiblePlatformKeys.map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => setCategoryFilter(categoryFilter === k ? 'all' : k)}
                className={`px-2.5 py-1 rounded-lg border font-medium transition-colors tabular-nums ${
                  categoryFilter === k
                    ? 'bg-primary text-primary-ink border-primary'
                    : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                }`}
              >
                {ACCOUNT_PROVIDER_META[k].shortLabel} ({categoryCounts[k] || 0})
              </button>
            ))}
            {formatFilter !== 'all' && (
              <button
                type="button"
                onClick={() => setFormatFilter('all')}
                className="px-2 py-0.5 rounded-full bg-brand-soft border border-brand/30 text-[11px] text-brand-fg inline-flex items-center gap-1"
              >
                <span>{FORMAT_META[formatFilter].label}</span>
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0 w-full sm:w-auto">
            {nodes.length > 0 && (
              <select
                aria-label="按节点筛选"
                value={nodeFilter}
                onChange={(e) => setNodeFilter(e.target.value)}
                className={`${SELECT_CLS} h-8 text-xs max-w-[140px]`}
              >
                <option value="">全部节点</option>
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name}
                  </option>
                ))}
              </select>
            )}
            <div className="relative flex-1 sm:w-52">
              <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索邮箱、套餐或来源..."
                className={`${INPUT_CLS} pl-8 pr-7 h-8 text-xs`}
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-muted hover:text-ink"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Grouped Account Cards */}
      {loadingArchived && vaultMode === 'archived' && archivedAccounts.length === 0 ? (
        <div className="bg-surface border border-line rounded-xl py-12 text-center text-ink-muted">
          正在加载已归档账号…
        </div>
      ) : grouped.length === 0 ? (
        <div className="bg-surface border border-dashed border-line rounded-xl py-14 text-center space-y-2">
          <div className="text-sm font-medium text-ink">暂无账号记录</div>
          <div className="text-xs text-ink-muted">
            同步集群会话后自动提取，或点击右上角「导入账号」手动添加。
          </div>
        </div>
      ) : (
        grouped.map(({ key, meta, rows }) => {
          const batchRts = rows.map((r) => r.parsed.refreshToken).filter(Boolean);
          const batchJsons = rows.map((r) => r.parsed.compactJson).filter(Boolean);
          const groupInvalidItems = rows.filter(({ item }) => item.ai_tag?.tier === 'invalid').map((r) => r.item);
          return (
            <div key={key} id={`cred-group-${key}`} className="bg-surface border border-line rounded-xl">
              <div className="px-4 py-2.5 bg-subtle/50 border-b border-line rounded-t-xl flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-semibold text-ink">{meta.label}</span>
                  <span className="px-1.5 py-0.5 rounded bg-surface border border-line text-[11px] font-mono text-ink-muted tabular-nums">
                    {rows.length}
                  </span>
                </div>

                <div className="flex items-center gap-1.5 text-[11px]">
                  {key !== 'other_oauth' && (
                    <button
                      type="button"
                      disabled={probingBatch || probingGroupKey === key}
                      onClick={() =>
                        void handleProbeAccounts(
                          rows.map((r) => r.item),
                          {
                            groupKey: key,
                            confirmMsg: `确认测活「${meta.label}」共 ${rows.length} 个账号？新 Refresh Token 将自动保存。`,
                          },
                        )
                      }
                      className={`px-2.5 py-1 inline-flex items-center gap-1 disabled:opacity-40 ${BTN_SECONDARY}`}
                    >
                      {probingGroupKey === key ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Sparkles className="w-3 h-3 text-brand-fg" />
                      )}
                      <span>测活本组</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => void onCopyText(batchJsons.join('\n'), `${meta.shortLabel} JSON (${batchJsons.length} 条)`)}
                    className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                  >
                    <Copy className="w-3 h-3" />
                    <span>复制 JSON ({batchJsons.length})</span>
                  </button>

                  <details
                    className="relative"
                    onBlur={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false;
                    }}
                  >
                    <summary
                      aria-label="本组更多操作"
                      className={`cursor-pointer list-none h-7 w-7 inline-flex items-center justify-center rounded-lg ${BTN_SECONDARY}`}
                    >
                      <MoreHorizontal className="w-3.5 h-3.5" />
                    </summary>
                    <div
                      className="absolute z-30 right-0 mt-1 w-48 rounded-xl border border-line bg-surface shadow-xl p-1 text-xs text-ink"
                      onClick={(e) => e.currentTarget.closest('details')?.removeAttribute('open')}
                    >
                      {batchRts.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            void onCopyText(batchRts.join('\n'), `${meta.shortLabel} Refresh Token (${batchRts.length} 条)`)
                          }
                          className="flex items-center gap-2 w-full px-3 py-2 rounded-lg hover:bg-subtle text-left"
                        >
                          <Copy className="w-3.5 h-3.5 text-ink-muted" /> 复制 Refresh Token ({batchRts.length})
                        </button>
                      )}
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
                        className="flex items-center gap-2 w-full px-3 py-2 rounded-lg hover:bg-subtle text-left"
                      >
                        <Download className="w-3.5 h-3.5 text-ink-muted" /> 下载本组 JSON
                      </button>
                      {groupInvalidItems.length > 0 && (
                        <button
                          type="button"
                          disabled={cleaningInvalid || dismissing || probingBatch}
                          onClick={() =>
                            void handlePurgeInvalidAccounts(groupInvalidItems, `${meta.shortLabel} 本组已失效账号`)
                          }
                          className="flex items-center gap-2 w-full px-3 py-2 rounded-lg hover:bg-rose-500/10 text-rose-600 dark:text-rose-400 text-left disabled:opacity-40"
                        >
                          <Trash2 className="w-3.5 h-3.5" /> {vaultMode === 'archived' ? '抹除本组失效' : '清理本组失效'} ({groupInvalidItems.length})
                        </button>
                      )}
                      {vaultMode === 'active' && (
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
                          className="flex items-center gap-2 w-full px-3 py-2 rounded-lg hover:bg-subtle text-left disabled:opacity-40"
                        >
                          <Archive className="w-3.5 h-3.5 text-ink-muted" /> 归档本组
                        </button>
                      )}
                    </div>
                  </details>
                </div>
              </div>

              <div className="divide-y divide-line/60">
                {rows.map(({ item, parsed }) => {
                  const tierKey: 'paid' | 'low_tier' | 'free' | 'invalid' | 'unverified' =
                    item.ai_tag?.tier === 'paid' ||
                    item.ai_tag?.tier === 'low_tier' ||
                    item.ai_tag?.tier === 'free' ||
                    item.ai_tag?.tier === 'invalid'
                      ? item.ai_tag.tier
                      : 'unverified';
                  const tierMeta = TIER_META[tierKey];
                  const fmtMeta = FORMAT_META[parsed.formatSource];
                  const isHighlighted = highlightedCredId === item.id;
                  const tokenPlain = parsed.refreshToken || parsed.accessToken || parsed.compactJson;

                  return (
                    <div
                      key={item.id}
                      data-cred-id={item.id}
                      className={`px-4 py-3 flex flex-col sm:flex-row sm:items-start justify-between gap-3 transition-colors ${
                        isHighlighted ? 'bg-brand-soft/30' : 'hover:bg-subtle/35'
                      }`}
                    >
                      {/* Left: Interactive Status Pill + Identity + Plaintext Token + Source */}
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          {/* Status Badge doubles as direct status-marking menu */}
                          <details
                            className="relative"
                            onBlur={(e) => {
                              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false;
                            }}
                          >
                            <summary
                              className={`cursor-pointer list-none px-2 py-0.5 rounded-md border text-[11px] font-medium inline-flex items-center gap-1.5 select-none ${tierMeta.cls}`}
                              title="点击切换状态标注"
                            >
                              <span className={`w-1.5 h-1.5 rounded-full ${tierMeta.dot}`} />
                              <span>{markingId === item.id ? '保存中…' : tierMeta.label}</span>
                              <ChevronDown className="w-3 h-3 opacity-70" />
                            </summary>
                            <div
                              className="absolute z-30 left-0 mt-1 w-28 rounded-xl border border-line bg-surface shadow-xl p-1 text-xs text-ink"
                              onClick={(e) => e.currentTarget.closest('details')?.removeAttribute('open')}
                            >
                              {(['paid', 'low_tier', 'free', 'unverified', 'invalid'] as const).map((tVal) => (
                                <button
                                  key={tVal}
                                  type="button"
                                  disabled={markingId === item.id}
                                  onClick={() => void handleMarkStatus(item, tVal)}
                                  className="flex items-center justify-between w-full px-2.5 py-1.5 rounded-lg hover:bg-subtle text-left"
                                >
                                  <span className="inline-flex items-center gap-1.5">
                                    <span className={`w-1.5 h-1.5 rounded-full ${TIER_META[tVal].dot}`} />
                                    {TIER_META[tVal].label}
                                  </span>
                                  {tierKey === tVal && <Check className="w-3 h-3 text-brand-fg" />}
                                </button>
                              ))}
                            </div>
                          </details>

                          <span className="font-mono text-[12.5px] font-semibold text-ink break-all">
                            {parsed.email || (parsed.accountId ? `account:${parsed.accountId.slice(0, 18)}` : parsed.subLabel)}
                          </span>

                          {parsed.planType && (
                            <span className={`px-1.5 py-0.5 rounded border text-[10px] ${planBadgeClass(parsed.planType)}`}>
                              {parsed.planType}
                            </span>
                          )}

                          <span className="px-1.5 py-0.5 rounded bg-subtle border border-line text-[10px] text-ink-muted">
                            {fmtMeta.label}
                          </span>
                        </div>

                        {/* Plaintext Token (Always unmasked) */}
                        <div className="font-mono text-[11.5px] text-ink-secondary break-all select-text leading-relaxed">
                          {tokenPlain}
                        </div>

                        {/* Subtle Metadata Footer */}
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-muted">
                          {item.sources?.length > 0 && (
                            <span className="truncate max-w-[380px]">
                              {(item.sources || []).map((s) => `${s.node_name} #${s.task_id}`).join(' · ')}
                            </span>
                          )}
                          {parsed.expiry && (
                            <span className="font-mono text-[10.5px]">
                              刷新 {parsed.expiry.slice(0, 19).replace('T', ' ')}
                            </span>
                          )}
                          {item.ai_tag?.summary && (
                            <span className="text-ink-secondary truncate max-w-[320px]" title={item.ai_tag.summary}>
                              {item.ai_tag.summary}
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Right: 3 Focused Controls (测活 / 复制 ▾ / ⋯) */}
                      <div className="flex items-center gap-1.5 shrink-0 text-[11px]">
                        {key !== 'other_oauth' && (
                          <button
                            type="button"
                            disabled={probingBatch || probingGroupKey === key || probingItemId === item.id}
                            onClick={() => void handleProbeAccounts([item], { singleId: item.id })}
                            title="刷新测活并自动保存新 Token"
                            className={`px-2.5 py-1 inline-flex items-center gap-1 disabled:opacity-40 ${BTN_SECONDARY}`}
                          >
                            {probingItemId === item.id ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Sparkles className="w-3 h-3 text-brand-fg" />
                            )}
                            <span>测活</span>
                          </button>
                        )}

                        {/* Split Copy JSON + Dropdown */}
                        <div className="inline-flex items-center rounded-lg border border-line bg-surface">
                          <button
                            type="button"
                            onClick={() => void onCopyText(parsed.compactJson, `${parsed.subLabel} JSON`)}
                            className="px-2.5 py-1 hover:bg-subtle text-ink font-medium inline-flex items-center gap-1 rounded-l-lg transition-colors"
                          >
                            <Copy className="w-3 h-3 text-ink-muted" />
                            <span>复制 JSON</span>
                          </button>
                          <details
                            className="relative border-l border-line"
                            onBlur={(e) => {
                              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false;
                            }}
                          >
                            <summary
                              aria-label="更多复制选项"
                              className="cursor-pointer list-none px-1.5 py-1 hover:bg-subtle text-ink-muted hover:text-ink rounded-r-lg inline-flex items-center"
                            >
                              <ChevronDown className="w-3 h-3" />
                            </summary>
                            <div
                              className="absolute z-30 right-0 mt-1 w-40 rounded-xl border border-line bg-surface shadow-xl p-1 text-xs text-ink"
                              onClick={(e) => e.currentTarget.closest('details')?.removeAttribute('open')}
                            >
                              {parsed.refreshToken && (
                                <button
                                  type="button"
                                  onClick={() => void onCopyText(parsed.refreshToken, 'Refresh Token')}
                                  className="flex items-center gap-2 w-full px-2.5 py-1.5 rounded-lg hover:bg-subtle text-left"
                                >
                                  <Copy className="w-3 h-3 text-ink-muted" /> 复制 Refresh Token
                                </button>
                              )}
                              {parsed.email && (
                                <button
                                  type="button"
                                  onClick={() => void onCopyText(parsed.email, '账号邮箱')}
                                  className="flex items-center gap-2 w-full px-2.5 py-1.5 rounded-lg hover:bg-subtle text-left"
                                >
                                  <Copy className="w-3 h-3 text-ink-muted" /> 复制邮箱
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => downloadBlobFile(parsed.fileName, parsed.prettyJson)}
                                className="flex items-center gap-2 w-full px-2.5 py-1.5 rounded-lg hover:bg-subtle text-left"
                              >
                                <FileDown className="w-3 h-3 text-ink-muted" /> 下载 .json
                              </button>
                            </div>
                          </details>
                        </div>

                        {/* Overflow: Archive / Clean / Restore */}
                        <details
                          className="relative"
                          onBlur={(e) => {
                            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false;
                          }}
                        >
                          <summary
                            aria-label="更多账号操作"
                            className={`cursor-pointer list-none h-7 w-7 inline-flex items-center justify-center rounded-lg ${BTN_SECONDARY}`}
                          >
                            <MoreHorizontal className="w-3.5 h-3.5" />
                          </summary>
                          <div
                            className="absolute z-30 right-0 mt-1 w-32 rounded-xl border border-line bg-surface shadow-xl p-1 text-xs text-ink"
                            onClick={(e) => e.currentTarget.closest('details')?.removeAttribute('open')}
                          >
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
                                  className="flex items-center gap-2 w-full px-2.5 py-1.5 rounded-lg hover:bg-subtle text-left disabled:opacity-40"
                                >
                                  <Archive className="w-3.5 h-3.5 text-ink-muted" /> 归档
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
                                  className="flex items-center gap-2 w-full px-2.5 py-1.5 rounded-lg hover:bg-rose-500/10 text-rose-600 dark:text-rose-400 text-left disabled:opacity-40"
                                >
                                  <Trash2 className="w-3.5 h-3.5" /> 清理防重
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() => void onRestoreAccounts([item], parsed.displayTitle)}
                                  className="flex items-center gap-2 w-full px-2.5 py-1.5 rounded-lg hover:bg-subtle text-left"
                                >
                                  <RotateCcw className="w-3.5 h-3.5 text-ink-muted" /> 移回活跃
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    void onDismissAccounts([item], parsed.displayTitle, {
                                      purgeOnly: true,
                                      fromArchived: true,
                                    })
                                  }
                                  className="flex items-center gap-2 w-full px-2.5 py-1.5 rounded-lg hover:bg-rose-500/10 text-rose-600 dark:text-rose-400 text-left"
                                >
                                  <Trash2 className="w-3.5 h-3.5" /> 抹除
                                </button>
                              </>
                            )}
                          </div>
                        </details>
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
