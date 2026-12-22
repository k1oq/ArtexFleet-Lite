import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { apiFetch } from '../api';
import type { AggregatedCredentialItem, ClusterHighlightsResponse } from '../types';

export interface PoolTokenMatch {
  state: 'active' | 'archived' | 'missing';
  item?: AggregatedCredentialItem;
  rawToken: string;
  endpointHint?: string;
}

export interface CredentialPoolBadgeContextValue {
  enabled: boolean;
  resolveToken: (rawCode: string, lineContext?: string) => PoolTokenMatch | null;
  onInspectToken?: (token: string) => void;
  onQuickIngestToken?: (token: string, endpointHint?: string) => Promise<void>;
  ingestingTokens: Record<string, boolean>;
}

const CredentialPoolBadgeContext = createContext<CredentialPoolBadgeContextValue>({
  enabled: false,
  resolveToken: () => null,
  ingestingTokens: {},
});

export function useCredentialPoolBadge(): CredentialPoolBadgeContextValue {
  return useContext(CredentialPoolBadgeContext);
}

export function extractIndexableKeyFragments(secretVal: string): string[] {
  const clean = (secretVal || '').trim();
  if (!clean) return [];
  const out = new Set<string>();

  if (clean.startsWith('{')) {
    try {
      const obj = JSON.parse(clean) as Record<string, unknown>;
      for (const k of ['private_key_id', 'client_email']) {
        const v = typeof obj[k] === 'string' ? obj[k].trim() : '';
        if (v.length >= 12) out.add(v.toLowerCase());
      }
    } catch {
      // ignore invalid JSON
    }
    return Array.from(out);
  }

  if (clean.toLowerCase().startsWith('gateway|')) {
    out.add(clean.toLowerCase());
    const parts = clean.split('|');
    if (parts[1]) {
      const urlNorm = parts[1].trim().replace(/\/+$/, '').toLowerCase();
      if (urlNorm.length >= 12) out.add(urlNorm);
    }
    return Array.from(out);
  }

  if (clean.includes('|')) {
    out.add(clean.toLowerCase());
    for (const seg of clean.split('|')) {
      const s = seg.trim();
      if (s.length < 16) continue;
      if (/^https?:\/\//i.test(s)) continue;
      if (/^(?:relay|gateway|token|no-auth|v1|\d{4}-\d{2}-\d{2}(?:-preview)?|[a-z]{2}-[a-z]+-\d)$/i.test(s)) continue;
      out.add(s.toLowerCase());
    }
    return Array.from(out);
  }

  if (clean.length >= 16 && !/^https?:\/\//i.test(clean)) {
    out.add(clean.toLowerCase());
  }
  return Array.from(out);
}

function unwrapCandidateToken(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('\n') && !trimmed.includes('|') && !trimmed.startsWith('{')) {
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length > 1 && lines.every((l) => /^[A-Za-z0-9._+/=-]+$/.test(l))) {
      return lines.join('');
    }
  }
  return trimmed;
}

const STANDARD_OFFICIAL_HOSTS_RE =
  /^https?:\/\/(?:api\.openai\.com|api\.anthropic\.com|openrouter\.ai|generativelanguage\.googleapis\.com|api\.deepseek\.com)\b/i;

function extractEndpointHintFromContext(lineContext?: string): string | undefined {
  if (!lineContext) return undefined;
  const matches = lineContext.match(/https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/g);
  if (!matches) return undefined;
  for (const rawUrl of matches) {
    const cleanUrl = rawUrl.replace(/[),.;:`'"]+$/, '');
    if (!STANDARD_OFFICIAL_HOSTS_RE.test(cleanUrl)) {
      return cleanUrl;
    }
  }
  return undefined;
}

function isUnmistakableKeyCandidate(clean: string, lineContext?: string): boolean {
  if (/^https?:\/\//i.test(clean)) return false;
  if (clean.includes('/') && !clean.startsWith('ABSK')) return false;
  if (
    /(?:test|mock|dummy|fake|sample|demo|example|placeholder|redacted|your_api|12345678|abcdef01|00000000|xxxxxxxx)/i.test(
      clean,
    )
  ) {
    return false;
  }
  if (/^([0-9a-fA-F])\1{7,}/.test(clean)) return false;

  if (
    /^(?:sk-(?:proj-|ant-api\d{2}-|or-v1-)[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|ABSK[A-Za-z0-9+/=_-]{24,}|AQ\.Ab8[A-Za-z0-9_-]{24,}|(?:gsk_|xai-|hf_)[A-Za-z0-9_-]{20,})$/.test(
      clean,
    )
  ) {
    return true;
  }

  if (
    /^[0-9a-fA-F]{32}$/.test(clean) &&
    lineContext &&
    /(?:openai\.azure\.com|services\.ai\.azure\.com|cognitiveservices\.azure\.com|azure-api\.net|\bapi-key\b|\bazure\b|\bfoundry\b|\bapim\b)/i.test(
      lineContext,
    )
  ) {
    return true;
  }

  return false;
}

interface ProviderProps {
  activeCredentials?: AggregatedCredentialItem[];
  archivedCredentials?: AggregatedCredentialItem[];
  autoFetchIfMissing?: boolean;
  onInspectToken?: (token: string) => void;
  onAfterIngest?: () => void | Promise<void>;
  notify?: (type: 'success' | 'error', msg: string) => void;
  children: React.ReactNode;
}

export const CredentialPoolBadgeProvider: React.FC<ProviderProps> = ({
  activeCredentials,
  archivedCredentials,
  autoFetchIfMissing = false,
  onInspectToken,
  onAfterIngest,
  notify,
  children,
}) => {
  const [fetchedActive, setFetchedActive] = useState<AggregatedCredentialItem[]>([]);
  const [fetchedArchived, setFetchedArchived] = useState<AggregatedCredentialItem[]>([]);
  const [ingestingTokens, setIngestingTokens] = useState<Record<string, boolean>>({});

  const refreshSelfFetched = useCallback(async () => {
    try {
      const [hl, arch] = await Promise.all([
        apiFetch<ClusterHighlightsResponse>('/api/sessions/highlights'),
        apiFetch<{ items: AggregatedCredentialItem[] }>('/api/sessions/credentials/archived'),
      ]);
      setFetchedActive(hl.credentials || []);
      setFetchedArchived(arch.items || []);
    } catch {
      // ignore background fetch errors
    }
  }, []);

  useEffect(() => {
    if (autoFetchIfMissing && !activeCredentials) {
      void refreshSelfFetched();
    }
  }, [autoFetchIfMissing, activeCredentials, refreshSelfFetched]);

  const effectiveActive = activeCredentials ?? fetchedActive;
  const effectiveArchived = archivedCredentials ?? fetchedArchived;

  const indexMap = useMemo(() => {
    const map = new Map<string, { state: 'active' | 'archived'; item: AggregatedCredentialItem }>();
    for (const item of effectiveArchived) {
      for (const k of extractIndexableKeyFragments(item.secret)) {
        map.set(k, { state: 'archived', item });
      }
    }
    for (const item of effectiveActive) {
      for (const k of extractIndexableKeyFragments(item.secret)) {
        map.set(k, { state: 'active', item });
      }
    }
    return map;
  }, [effectiveActive, effectiveArchived]);

  const resolveToken = useCallback(
    (rawCode: string, lineContext?: string): PoolTokenMatch | null => {
      const clean = unwrapCandidateToken(rawCode);
      if (clean.length < 16 || clean.length > 4096) return null;
      if (
        clean.includes('...') ||
        clean.includes('…') ||
        clean.includes('***') ||
        clean.includes('<') ||
        clean.includes('>')
      ) {
        return null;
      }

      const lower = clean.toLowerCase();
      const directHit =
        indexMap.get(lower) ||
        (/^https?:\/\//i.test(lower) ? indexMap.get(lower.replace(/\/+$/, '')) : undefined);
      if (directHit) {
        return {
          state: directHit.state,
          item: directHit.item,
          rawToken: clean,
        };
      }

      if (isUnmistakableKeyCandidate(clean, lineContext)) {
        return {
          state: 'missing',
          rawToken: clean,
          endpointHint: extractEndpointHintFromContext(lineContext),
        };
      }

      return null;
    },
    [indexMap],
  );

  const handleQuickIngestToken = useCallback(
    async (token: string, endpointHint?: string) => {
      if (!token || ingestingTokens[token]) return;
      setIngestingTokens((prev) => ({ ...prev, [token]: true }));
      try {
        await apiFetch('/api/sessions/credentials/manual-add', {
          method: 'POST',
          body: JSON.stringify({
            secret: token,
            endpoint: endpointHint || '',
            note: '从对话/报告内联角标一键补录',
          }),
        });
        notify?.('success', '已补录入活跃凭据池，正在后台自动实测探活');
        if (onAfterIngest) {
          await onAfterIngest();
        } else if (autoFetchIfMissing) {
          await refreshSelfFetched();
        }
      } catch (err) {
        notify?.('error', err instanceof Error ? err.message : String(err));
      } finally {
        setIngestingTokens((prev) => {
          const next = { ...prev };
          delete next[token];
          return next;
        });
      }
    },
    [ingestingTokens, notify, onAfterIngest, autoFetchIfMissing, refreshSelfFetched],
  );

  const ctxVal = useMemo<CredentialPoolBadgeContextValue>(
    () => ({
      enabled: true,
      resolveToken,
      onInspectToken,
      onQuickIngestToken: handleQuickIngestToken,
      ingestingTokens,
    }),
    [resolveToken, onInspectToken, handleQuickIngestToken, ingestingTokens],
  );

  return <CredentialPoolBadgeContext.Provider value={ctxVal}>{children}</CredentialPoolBadgeContext.Provider>;
};

export const CredentialInlineBadge: React.FC<{ rawCode: string; lineContext?: string }> = ({
  rawCode,
  lineContext,
}) => {
  const ctx = useCredentialPoolBadge();
  if (!ctx.enabled) return null;
  const match = ctx.resolveToken(rawCode, lineContext);
  if (!match) return null;

  if (match.state === 'active' && match.item) {
    const tier = match.item.ai_tag?.tier;
    const readSuffix = match.item.is_harvested ? '·已读' : '';
    const srcText = (match.item.sources || [])
      .slice(0, 2)
      .map((s) => `${s.node_name}${s.task_name ? ` (${s.task_name})` : ''}`)
      .join(', ');
    let label = `✓ 在池·待验${readSuffix}`;
    let cls = 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/35 hover:bg-sky-500/25';
    if (tier === 'paid') {
      label = `✓ 在池·⚡付费${readSuffix}`;
      cls = 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/35 hover:bg-emerald-500/25';
    } else if (tier === 'low_tier') {
      label = `✓ 在池·仅低阶${readSuffix}`;
      cls = 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/35 hover:bg-cyan-500/25';
    } else if (tier === 'free') {
      label = `✓ 在池·免费${readSuffix}`;
      cls = 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/35 hover:bg-amber-500/25';
    } else if (tier === 'invalid' || tier === 'mock') {
      label = `✓ 在池·已失效${readSuffix}`;
      cls = 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/30 hover:bg-rose-500/25';
    }

    const tip = [
      '已在当前活跃凭据池',
      match.item.ai_tag?.summary ? `实测结论: ${match.item.ai_tag.summary}` : '状态: 待实测核验',
      srcText ? `来源: ${srcText}` : '',
      ctx.onInspectToken ? '点击在凭据池对账定位' : '',
    ]
      .filter(Boolean)
      .join(' · ');

    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          ctx.onInspectToken?.(match.rawToken);
        }}
        title={tip}
        className={`ml-1 inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-sans font-semibold leading-none align-middle select-none transition-colors ${cls} ${
          ctx.onInspectToken ? 'cursor-pointer' : 'cursor-default'
        }`}
      >
        {label}
      </button>
    );
  }

  if (match.state === 'archived' && match.item) {
    const tier = match.item.ai_tag?.tier;
    const tierTag = tier === 'paid' ? '·⚡付费' : tier === 'low_tier' ? '·仅低阶' : tier === 'invalid' ? '·已失效' : '';
    const tip = [
      `已在历史归档库${match.item.archived_at ? ` (${match.item.archived_at.slice(0, 10)})` : ''}`,
      match.item.ai_tag?.summary ? `原结论: ${match.item.ai_tag.summary}` : '',
      ctx.onInspectToken ? '点击在凭据池查重面板查看/恢复' : '',
    ]
      .filter(Boolean)
      .join(' · ');

    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          ctx.onInspectToken?.(match.rawToken);
        }}
        title={tip}
        className={`ml-1 inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-sans font-semibold leading-none align-middle select-none transition-colors bg-purple-500/15 text-purple-700 dark:text-purple-300 border-purple-500/30 hover:bg-purple-500/25 ${
          ctx.onInspectToken ? 'cursor-pointer' : 'cursor-default'
        }`}
      >
        📦 已归档{tierTag}
      </button>
    );
  }

  if (match.state === 'missing') {
    const busy = Boolean(ctx.ingestingTokens[match.rawToken]);
    const tip = `活跃池与历史归档库均未检索到此 Key${
      match.endpointHint ? `（已自动关联网关 ${match.endpointHint}）` : ''
    } · 点击一键补录入池并实测探活`;

    return (
      <button
        type="button"
        disabled={busy}
        onClick={(e) => {
          e.stopPropagation();
          void ctx.onQuickIngestToken?.(match.rawToken, match.endpointHint);
        }}
        title={tip}
        className="ml-1 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] font-sans font-semibold leading-none align-middle select-none transition-colors cursor-pointer bg-amber-500/20 hover:bg-amber-500/30 text-amber-800 dark:text-amber-200 border-amber-500/50 disabled:opacity-50"
      >
        {busy && <Loader2 className="w-2.5 h-2.5 animate-spin" />}
        <span>{busy ? '补录中…' : '⚠ 未入池 · +补录'}</span>
      </button>
    );
  }

  return null;
};
