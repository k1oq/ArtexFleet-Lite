import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Archive,
  CheckCircle2,
  Crosshair,
  Loader2,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import { apiFetch } from '../api';
import { BTN_ACCENT, BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS } from './ui';
import type {
  AggregatedCredentialItem,
  CredentialLookupEntry,
  CredentialLookupResponse,
} from '../types';

function maskLookupSecret(val: string, reveal: boolean): string {
  const s = (val || '').trim();
  if (reveal || s.length <= 16) return s;
  if (s.includes('|')) {
    return s
      .split('|')
      .map((seg) => {
        const t = seg.trim();
        if (
          t.length <= 14 ||
          /^https?:\/\//i.test(t) ||
          /^(?:relay|gateway|token|no-auth|v1|\d{4}-\d{2}-\d{2}(?:-preview)?|[a-z]{2}-[a-z]+-\d)$/i.test(t)
        ) {
          return t;
        }
        return `${t.slice(0, 7)}...${t.slice(-5)}`;
      })
      .join('|');
  }
  return `${s.slice(0, 10)}...${s.slice(-6)}`;
}

function renderTierBadge(tier?: string, summary?: string) {
  if (tier === 'paid') {
    return (
      <span
        className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 text-[10px] font-semibold"
        title={summary || '实测付费可用'}
      >
        ⚡ 付费可用
      </span>
    );
  }
  if (tier === 'free') {
    return (
      <span
        className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30 text-[10px] font-semibold"
        title={summary || '免费或额度受限'}
      >
        🆓 免费/受限
      </span>
    );
  }
  if (tier === 'invalid' || tier === 'mock') {
    return (
      <span
        className="px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-600 dark:text-rose-300 border border-rose-500/30 text-[10px] font-semibold"
        title={summary || '已失效或测试假词'}
      >
        💀 {tier === 'mock' ? '测试假Key' : '已失效'}
      </span>
    );
  }
  return (
    <span
      className="px-1.5 py-0.5 rounded bg-slate-500/15 text-ink-secondary border border-line text-[10px] font-medium"
      title={summary || '待核验'}
    >
      ❓ 待核验
    </span>
  );
}

interface CredentialGlobalLookupPanelProps {
  lookupQuery: string;
  onLookupQueryChange: (val: string) => void;
  revealSecrets: boolean;
  visibleActiveIds: Set<string>;
  onLocateActiveItem: (item: AggregatedCredentialItem) => void;
  onRestoreArchivedItem: (item: AggregatedCredentialItem) => Promise<void>;
  onSwitchToArchivedVault: (queryToken: string) => void;
  onAfterManualAdd: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
}

export const CredentialGlobalLookupPanel: React.FC<CredentialGlobalLookupPanelProps> = ({
  lookupQuery,
  onLookupQueryChange,
  revealSecrets,
  visibleActiveIds,
  onLocateActiveItem,
  onRestoreArchivedItem,
  onSwitchToArchivedVault,
  onAfterManualAdd,
  notify,
  inputRef,
}) => {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<CredentialLookupResponse | null>(null);
  const [endpointDrafts, setEndpointDrafts] = useState<Record<string, string>>({});
  const [addingKeys, setAddingKeys] = useState<Record<string, boolean>>({});
  const [batchAdding, setBatchAdding] = useState(false);
  const [restoringIds, setRestoringIds] = useState<Record<string, boolean>>({});
  const reqSeqRef = useRef(0);

  const runLookup = useCallback(async (q: string) => {
    const trimmed = q.trim();
    if (!trimmed) {
      reqSeqRef.current++;
      setResult(null);
      setLoading(false);
      return;
    }
    const seq = ++reqSeqRef.current;
    setLoading(true);
    try {
      const res = await apiFetch<CredentialLookupResponse>('/api/sessions/credentials/lookup', {
        method: 'POST',
        body: JSON.stringify({ query: trimmed }),
      });
      if (reqSeqRef.current !== seq) return;
      setResult(res);
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      if (reqSeqRef.current === seq) setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    const trimmed = lookupQuery.trim();
    if (!trimmed) {
      reqSeqRef.current++;
      setResult(null);
      setLoading(false);
      return;
    }
    const timer = window.setTimeout(() => {
      void runLookup(trimmed);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [lookupQuery, runLookup]);

  const handleManualAddSingle = async (entry: CredentialLookupEntry) => {
    const key = entry.suggested_secret;
    if (!key || addingKeys[key]) return;
    setAddingKeys((prev) => ({ ...prev, [key]: true }));
    try {
      const ep = (endpointDrafts[key] || '').trim();
      await apiFetch('/api/sessions/credentials/manual-add', {
        method: 'POST',
        body: JSON.stringify({
          secret: key,
          endpoint: ep,
          kind: entry.suggested_kind,
          provider_group: entry.suggested_provider,
          label: entry.suggested_label,
          note: '全库查重面板手动补录',
        }),
      });
      notify('success', '已补录入池并开始测活');
      await onAfterManualAdd();
      await runLookup(lookupQuery);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setAddingKeys((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const handleBatchAddMissing = async () => {
    if (!result) return;
    const missingList = result.entries.filter(
      (e) => e.status === 'missing' && !(/^(?:AKIA|ASIA)[0-9A-Z]{10,}$/.test(e.suggested_secret) && !e.suggested_secret.includes('|')),
    );
    if (missingList.length === 0) return;
    setBatchAdding(true);
    try {
      let okCnt = 0;
      for (const entry of missingList) {
        const key = entry.suggested_secret;
        const ep = (endpointDrafts[key] || '').trim();
        await apiFetch('/api/sessions/credentials/manual-add', {
          method: 'POST',
          body: JSON.stringify({
            secret: key,
            endpoint: ep,
            kind: entry.suggested_kind,
            provider_group: entry.suggested_provider,
            label: entry.suggested_label,
            note: '全库查重面板批量补录',
          }),
        });
        okCnt++;
      }
      notify('success', `已补录 ${okCnt} 条凭据并开始测活`);
      await onAfterManualAdd();
      await runLookup(lookupQuery);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBatchAdding(false);
    }
  };

  const isMultiline = lookupQuery.includes('\n') || lookupQuery.length > 90;

  return (
    <div className="bg-surface border border-brand/35 rounded-xl p-3 space-y-2.5 shadow-2xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
          <Search className="w-3.5 h-3.5 text-brand-fg" />
          <span>凭据查重</span>
          <span className="text-[11px] font-normal text-ink-muted">
            （检索活跃池、归档库与已清理记录）
          </span>
        </div>
        {lookupQuery.trim() !== '' && (
          <button
            type="button"
            onClick={() => onLookupQueryChange('')}
            className="px-2 py-0.5 rounded border border-line bg-subtle hover:text-ink text-ink-secondary text-[11px] inline-flex items-center gap-1"
          >
            <X className="w-3 h-3" /> 清空查重
          </button>
        )}
      </div>

      <div className="flex flex-col sm:flex-row items-stretch sm:items-start gap-2">
        <div className="relative flex-1 min-w-0">
          <textarea
            ref={inputRef}
            rows={isMultiline ? 3 : 1}
            value={lookupQuery}
            onChange={(e) => onLookupQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                void runLookup(lookupQuery);
              }
            }}
            placeholder="粘贴 Key、前缀、域名或整段汇总表..."
            className={`${INPUT_CLS} w-full py-1.5 px-3 text-xs font-mono resize-y min-h-[34px] leading-relaxed`}
          />
        </div>
        <button
          type="button"
          disabled={loading || !lookupQuery.trim()}
          onClick={() => void runLookup(lookupQuery)}
          className={`px-3 py-1.5 shrink-0 inline-flex items-center justify-center gap-1.5 text-xs ${BTN_PRIMARY}`}
        >
          {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
          <span>{loading ? '核对中…' : '全库核对'}</span>
        </button>
      </div>

      {result && result.entries.length > 0 && (
        <div className="pt-2 border-t border-line/80 space-y-2">
          {/* Summary Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="font-semibold text-ink">
                核对结果（共识别 {result.summary.total} 项）：
              </span>
              <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 font-medium">
                🟢 已在活跃池 {result.summary.active}
              </span>
              <span className="px-2 py-0.5 rounded-full bg-purple-500/15 text-purple-700 dark:text-purple-300 border border-purple-500/30 font-medium">
                📦 历史归档库 {result.summary.archived}
              </span>
              {result.summary.purged > 0 && (
                <span className="px-2 py-0.5 rounded-full bg-zinc-500/15 text-ink-secondary border border-line font-medium">
                  🪦 已防重清理 {result.summary.purged}
                </span>
              )}
              <span
                className={`px-2 py-0.5 rounded-full border font-medium ${
                  result.summary.missing > 0
                    ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/35 font-semibold'
                    : 'bg-subtle text-ink-muted border-line'
                }`}
              >
                {result.summary.missing > 0 ? `🔴 未入库 ${result.summary.missing}` : '✓ 未入库 0（无漏抓）'}
              </span>
            </div>

            {result.summary.missing > 1 && (
              <button
                type="button"
                disabled={batchAdding}
                onClick={() => void handleBatchAddMissing()}
                className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_ACCENT}`}
              >
                {batchAdding ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
                <span>一键补录全部未入库 ({result.summary.missing})</span>
              </button>
            )}
          </div>

          {/* Per-Candidate Detailed Breakdown */}
          <div className="space-y-1.5 max-h-80 overflow-y-auto pr-1">
            {result.entries.map((entry, idx) => {
              if (entry.status === 'active') {
                const activeMatches = entry.matches.filter((m) => m.vault === 'active');
                return (
                  <div
                    key={`${entry.query_token}-${idx}`}
                    className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-3 py-2 space-y-1.5"
                  >
                    {activeMatches.map(({ item }) => {
                      const isCurrentlyVisible = visibleActiveIds.has(item.id);
                      const srcText = (item.sources || [])
                        .slice(0, 2)
                        .map((s) => `${s.node_name}${s.task_name ? ` · ${s.task_name}` : ''}`)
                        .join(' / ');
                      return (
                        <div key={item.id} className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                                已在当前活跃池
                              </span>
                              {renderTierBadge(item.ai_tag?.tier, item.ai_tag?.summary)}
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] border ${
                                  item.is_harvested
                                    ? 'bg-subtle text-ink-muted border-line'
                                    : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30 font-semibold'
                                }`}
                              >
                                {item.is_harvested ? '✓ 已读' : '● 未读'}
                              </span>
                              {!isCurrentlyVisible && (
                                <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30 text-[10px]">
                                  已入池（当前被筛选隐藏）
                                </span>
                              )}
                            </div>
                            <div className="font-mono text-[11.5px] text-ink break-all">
                              {maskLookupSecret(item.secret, revealSecrets)}
                            </div>
                            <div className="text-[11px] text-ink-muted flex flex-wrap items-center gap-x-3 gap-y-0.5">
                              {item.ai_tag?.summary && <span>实测：{item.ai_tag.summary}</span>}
                              {srcText && <span>来源：{srcText}</span>}
                            </div>
                          </div>

                          <button
                            type="button"
                            onClick={() => onLocateActiveItem(item)}
                            className={`px-2.5 py-1 text-[11px] shrink-0 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                            title="定位到该凭据"
                          >
                            <Crosshair className="w-3 h-3" />
                            <span>{isCurrentlyVisible ? '在池中定位' : '解除折叠并定位'}</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                );
              }

              if (entry.status === 'archived') {
                const archMatches = entry.matches.filter((m) => m.vault === 'archived');
                return (
                  <div
                    key={`${entry.query_token}-${idx}`}
                    className="rounded-lg border border-purple-500/30 bg-purple-500/5 px-3 py-2 space-y-1.5"
                  >
                    {archMatches.map(({ item }) => {
                      const busy = Boolean(restoringIds[item.id]);
                      const srcText = (item.sources || [])
                        .slice(0, 2)
                        .map((s) => `${s.node_name}${s.task_name ? ` · ${s.task_name}` : ''}`)
                        .join(' / ');
                      return (
                        <div key={item.id} className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-purple-700 dark:text-purple-300">
                                <Archive className="w-3.5 h-3.5 shrink-0" />
                                已在历史归档库（非漏抓）
                              </span>
                              {renderTierBadge(item.ai_tag?.tier, item.ai_tag?.summary)}
                              {item.archived_at && (
                                <span className="text-[10px] text-ink-muted font-mono">
                                  归档于 {item.archived_at.replace('T', ' ').slice(0, 16)}
                                </span>
                              )}
                            </div>
                            <div className="font-mono text-[11.5px] text-ink break-all">
                              {maskLookupSecret(item.secret, revealSecrets)}
                            </div>
                            <div className="text-[11px] text-ink-muted flex flex-wrap items-center gap-x-3 gap-y-0.5">
                              {item.ai_tag?.summary && <span>原结论：{item.ai_tag.summary}</span>}
                              {srcText && <span>原来源：{srcText}</span>}
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => onSwitchToArchivedVault(entry.query_token)}
                              className={`px-2 py-1 text-[11px] ${BTN_SECONDARY}`}
                            >
                              切到归档库
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={async () => {
                                setRestoringIds((p) => ({ ...p, [item.id]: true }));
                                try {
                                  await onRestoreArchivedItem(item);
                                  await runLookup(lookupQuery);
                                } finally {
                                  setRestoringIds((p) => {
                                    const n = { ...p };
                                    delete n[item.id];
                                    return n;
                                  });
                                }
                              }}
                              className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_ACCENT}`}
                            >
                              {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <RotateCcw className="w-3 h-3" />}
                              <span>移回活跃池</span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              }

              if (entry.status === 'purged') {
                const busy = Boolean(addingKeys[entry.suggested_secret]);
                return (
                  <div
                    key={`${entry.query_token}-${idx}`}
                    className="rounded-lg border border-line bg-subtle/60 px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-ink-secondary">
                          <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                          已清理（防重保留）
                        </span>
                        {entry.purged_info?.ai_tag &&
                          renderTierBadge(entry.purged_info.ai_tag.tier, entry.purged_info.ai_tag.summary)}
                        {entry.purged_info?.dismissed_at && (
                          <span className="text-[10px] font-mono text-ink-muted">
                            清理于 {entry.purged_info.dismissed_at.replace('T', ' ').slice(0, 16)}
                          </span>
                        )}
                      </div>
                      <div className="font-mono text-[11.5px] text-ink-secondary break-all">
                        {maskLookupSecret(entry.suggested_secret, revealSecrets)}
                      </div>
                      {entry.purged_info?.ai_tag?.summary && (
                        <div className="text-[11px] text-ink-muted">
                          历史探活记录：{entry.purged_info.ai_tag.summary}
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleManualAddSingle(entry)}
                      className={`px-2.5 py-1 text-[11px] shrink-0 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                    >
                      {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <RotateCcw className="w-3 h-3" />}
                      <span>重新补录入池</span>
                    </button>
                  </div>
                );
              }

              // status === 'missing'
              const busy = Boolean(addingKeys[entry.suggested_secret]);
              const isIncompleteAwsAk =
                /^(?:AKIA|ASIA)[0-9A-Z]{10,}$/.test(entry.suggested_secret) && !entry.suggested_secret.includes('|');
              const needsEndpointInput =
                !isIncompleteAwsAk &&
                !entry.suggested_secret.includes('|') &&
                !entry.suggested_secret.startsWith('{') &&
                !/^(?:sk-proj-|sk-ant-|sk-or-v1-|AIza|AQ\.Ab8|ABSK)/i.test(entry.suggested_secret);

              return (
                <div
                  key={`${entry.query_token}-${idx}`}
                  className="rounded-lg border border-rose-500/35 bg-rose-500/5 px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-rose-600 dark:text-rose-300">
                        <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                        未入库
                      </span>
                      {entry.suggested_label && (
                        <span className="px-1.5 py-0.5 rounded bg-subtle border border-line text-[10px] text-ink-secondary">
                          识别类型：{entry.suggested_label}
                        </span>
                      )}
                    </div>
                    <div className="font-mono text-[11.5px] text-ink break-all">{entry.suggested_secret}</div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {needsEndpointInput && (
                      <input
                        type="text"
                        value={endpointDrafts[entry.suggested_secret] || ''}
                        onChange={(e) =>
                          setEndpointDrafts((p) => ({ ...p, [entry.suggested_secret]: e.target.value }))
                        }
                        placeholder="选填网关/Azure URL"
                        className={`${INPUT_CLS} h-7 px-2 text-[11px] font-mono w-48`}
                      />
                    )}
                    {isIncompleteAwsAk ? (
                      <span className="px-2 py-1 rounded bg-subtle border border-line text-[11px] text-ink-muted">
                        缺少 SecretKey，请按 AKIA...|SecretKey|region 补录
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleManualAddSingle(entry)}
                        className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_PRIMARY}`}
                      >
                        {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Plus className="w-3 h-3" />}
                        <span>+ 补录入池并探活</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
