import React, { useMemo, useState } from 'react';
import {
  Archive,
  Copy,
  MoreHorizontal,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS } from './ui';
import type { ClusterHighlightsResponse, NodePublic } from '../types';

type CredItem = NonNullable<ClusterHighlightsResponse['credentials']>[number];

interface SlackTokenPanelProps {
  activeItems: CredItem[];
  archivedItems: CredItem[];
  loadingArchived: boolean;
  nodes: NodePublic[];
  highlightedCredId?: string;
  dismissing?: boolean;
  onDismissItems: (
    items: CredItem[],
    label: string,
    opts?: { skipConfirm?: boolean; purgeOnly?: boolean; fromArchived?: boolean },
  ) => Promise<void>;
  onRestoreItems: (items: CredItem[], label?: string) => Promise<void>;
  onCopyText: (text: string, label: string) => Promise<void>;
}

function classifySlackTokenType(secret: string): string {
  const s = (secret || '').trim();
  if (/^xoxb-/i.test(s)) return 'Bot Token';
  if (/^xoxp-/i.test(s)) return 'User Token';
  if (/^xoxa-/i.test(s)) return 'App Token';
  if (/^xoxr-/i.test(s)) return 'Refresh Token';
  if (/^xoxs-/i.test(s)) return 'Legacy Token';
  return 'Slack Token';
}

export const SlackTokenPanel: React.FC<SlackTokenPanelProps> = ({
  activeItems,
  archivedItems,
  loadingArchived,
  nodes,
  highlightedCredId,
  dismissing = false,
  onDismissItems,
  onRestoreItems,
  onCopyText,
}) => {
  const [vaultMode, setVaultMode] = useState<'active' | 'archived'>('active');
  const [nodeFilter, setNodeFilter] = useState('');
  const [search, setSearch] = useState('');

  const sourcePool = vaultMode === 'archived' ? archivedItems : activeItems;

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sourcePool.filter((item) => {
      if (nodeFilter && !item.sources.some((s) => s.node_id === nodeFilter || s.node_name === nodeFilter)) {
        return false;
      }
      if (!q) return true;
      return (
        item.secret.toLowerCase().includes(q) ||
        (item.domain || '').toLowerCase().includes(q) ||
        (item.username || '').toLowerCase().includes(q) ||
        (item.ai_tag?.summary || '').toLowerCase().includes(q) ||
        item.sources.some((s) => s.node_name.toLowerCase().includes(q) || (s.task_name || '').toLowerCase().includes(q))
      );
    });
  }, [sourcePool, nodeFilter, search]);

  return (
    <div className="space-y-3 text-xs">
      {/* Compact Single-Row Apple Toolbar */}
      <div className="bg-surface border border-line rounded-xl p-3 flex flex-wrap items-center justify-between gap-2.5">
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
            当前 ({activeItems.length})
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
            已归档 ({archivedItems.length})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 flex-1 sm:flex-initial justify-end">
          {nodes.length > 0 && (
            <select
              aria-label="按节点筛选 Slack Token"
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
              placeholder="搜索 Token 或来源任务..."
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

          <button
            type="button"
            disabled={filteredItems.length === 0}
            onClick={() =>
              void onCopyText(
                filteredItems.map((i) => i.secret).join('\n'),
                `Slack Token (${filteredItems.length} 条)`,
              )
            }
            className={`px-3 py-1.5 inline-flex items-center gap-1.5 disabled:opacity-40 ${BTN_PRIMARY}`}
          >
            <Copy className="w-3.5 h-3.5" />
            <span>复制全部 ({filteredItems.length})</span>
          </button>

          <details
            className="relative"
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false;
            }}
          >
            <summary
              aria-label="更多 Slack Token 操作"
              className={`cursor-pointer list-none h-8 w-8 inline-flex items-center justify-center rounded-lg ${BTN_SECONDARY}`}
            >
              <MoreHorizontal className="w-4 h-4" />
            </summary>
            <div
              className="absolute z-30 right-0 mt-1.5 w-44 rounded-xl border border-line bg-surface shadow-xl p-1 text-xs text-ink"
              onClick={(e) => e.currentTarget.closest('details')?.removeAttribute('open')}
            >
              {vaultMode === 'active' ? (
                <>
                  <button
                    type="button"
                    disabled={dismissing || filteredItems.length === 0}
                    onClick={() =>
                      void onDismissItems(filteredItems, `Slack Token (${filteredItems.length} 条)`, {
                        fromArchived: false,
                      })
                    }
                    className="flex items-center gap-2 w-full px-3 py-2 rounded-lg hover:bg-subtle text-left disabled:opacity-40"
                  >
                    <Archive className="w-3.5 h-3.5 text-ink-muted" /> 归档当前全部
                  </button>
                  <button
                    type="button"
                    disabled={dismissing || filteredItems.length === 0}
                    onClick={() =>
                      void onDismissItems(filteredItems, `Slack Token (${filteredItems.length} 条)`, {
                        purgeOnly: true,
                        fromArchived: false,
                      })
                    }
                    className="flex items-center gap-2 w-full px-3 py-2 rounded-lg hover:bg-rose-500/10 text-rose-600 dark:text-rose-400 text-left disabled:opacity-40"
                  >
                    <Trash2 className="w-3.5 h-3.5" /> 清理并防重
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={dismissing || archivedItems.length === 0}
                    onClick={() => void onRestoreItems(archivedItems, `Slack Token (${archivedItems.length} 条)`)}
                    className="flex items-center gap-2 w-full px-3 py-2 rounded-lg hover:bg-subtle text-left disabled:opacity-40"
                  >
                    <RotateCcw className="w-3.5 h-3.5 text-ink-muted" /> 全部移回活跃
                  </button>
                  <button
                    type="button"
                    disabled={dismissing || filteredItems.length === 0}
                    onClick={() =>
                      void onDismissItems(filteredItems, `归档 Slack Token (${filteredItems.length} 条)`, {
                        purgeOnly: true,
                        fromArchived: true,
                      })
                    }
                    className="flex items-center gap-2 w-full px-3 py-2 rounded-lg hover:bg-rose-500/10 text-rose-600 dark:text-rose-400 text-left disabled:opacity-40"
                  >
                    <Trash2 className="w-3.5 h-3.5" /> 抹除当前明文
                  </button>
                </>
              )}
            </div>
          </details>
        </div>
      </div>

      {/* Plaintext Slack Token List */}
      {loadingArchived && vaultMode === 'archived' && archivedItems.length === 0 ? (
        <div className="bg-surface border border-line rounded-xl py-12 text-center text-ink-muted">
          正在加载已归档 Slack Token…
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="bg-surface border border-dashed border-line rounded-xl py-14 text-center text-ink-muted">
          暂无 Slack Token 记录。
        </div>
      ) : (
        <div className="bg-surface border border-line rounded-xl divide-y divide-line/60 overflow-hidden">
          {filteredItems.map((item) => {
            const tokenType = classifySlackTokenType(item.secret);
            const isHighlighted = highlightedCredId === item.id;
            return (
              <div
                key={item.id}
                data-cred-id={item.id}
                className={`px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 transition-colors ${
                  isHighlighted ? 'bg-brand-soft/30' : 'hover:bg-subtle/35'
                }`}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="px-1.5 py-0.5 rounded bg-subtle border border-line text-[10.5px] font-medium text-ink-secondary">
                      {tokenType}
                    </span>
                    <span className="font-mono text-xs text-ink break-all select-text">
                      {item.secret}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-ink-muted">
                    {item.sources?.length > 0 && (
                      <span>
                        {(item.sources || []).map((s) => `${s.node_name} #${s.task_id}`).join(' · ')}
                      </span>
                    )}
                    {item.domain && <span className="font-mono">{item.domain}</span>}
                    {item.ai_tag?.summary && <span className="text-ink-secondary">{item.ai_tag.summary}</span>}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0 text-[11px]">
                  <button
                    type="button"
                    onClick={() => void onCopyText(item.secret, 'Slack Token')}
                    className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                  >
                    <Copy className="w-3 h-3" /> 复制
                  </button>
                  {vaultMode === 'active' ? (
                    <>
                      <button
                        type="button"
                        disabled={dismissing}
                        onClick={() =>
                          void onDismissItems([item], tokenType, { skipConfirm: true, fromArchived: false })
                        }
                        className={`px-2.5 py-1 inline-flex items-center gap-1 disabled:opacity-40 ${BTN_SECONDARY}`}
                      >
                        <Archive className="w-3 h-3" /> 归档
                      </button>
                      <button
                        type="button"
                        disabled={dismissing}
                        onClick={() =>
                          void onDismissItems([item], tokenType, {
                            skipConfirm: true,
                            purgeOnly: true,
                            fromArchived: false,
                          })
                        }
                        className="px-2 py-1 rounded-lg border border-line bg-surface text-ink-muted hover:text-rose-500 hover:border-rose-500/40 inline-flex items-center gap-1 disabled:opacity-40"
                        title="清理并防重"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={dismissing}
                        onClick={() => void onRestoreItems([item], tokenType)}
                        className={`px-2.5 py-1 inline-flex items-center gap-1 disabled:opacity-40 ${BTN_SECONDARY}`}
                      >
                        <RotateCcw className="w-3 h-3" /> 移回活跃
                      </button>
                      <button
                        type="button"
                        disabled={dismissing}
                        onClick={() =>
                          void onDismissItems([item], tokenType, {
                            skipConfirm: true,
                            purgeOnly: true,
                            fromArchived: true,
                          })
                        }
                        className="px-2 py-1 rounded-lg border border-line bg-surface text-ink-muted hover:text-rose-500 hover:border-rose-500/40 inline-flex items-center gap-1 disabled:opacity-40"
                        title="抹除明文"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
