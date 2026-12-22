import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Globe,
  Layers,
  Loader2,
  RotateCcw,
  Save,
  Server,
  X,
  Zap,
} from 'lucide-react';
import { apiFetch } from '../api';
import {
  APPLE_TINTS,
  AppleGroupedRow,
  AppleGroupedSection,
  AppleIconBadge,
  AppleToggle,
} from '../components/AppleKit';
import { BTN_GHOST, BTN_PRIMARY, BTN_SECONDARY } from '../components/ui';
import type {
  CredentialAiClassifyStatus,
  CredentialProbeTargetModels,
  CredentialProbeTargetProvider,
} from '../types';

interface ProbeModelsPageProps {
  embedded?: boolean;
  notify: (type: 'success' | 'error', msg: string) => void;
}

const ALL_PROVIDERS: readonly CredentialProbeTargetProvider[] = [
  'aws_bedrock',
  'aws_claude',
  'anthropic',
  'openai',
  'azure_openai',
  'azure_claude',
  'gemini',
  'vertex',
  'openrouter',
  'zhipu',
  'moonshot',
  'deepseek',
  'xai',
] as const;

const MAX_MODELS = 8;

interface PlatformRowDef {
  key: CredentialProbeTargetProvider;
  label: string;
  skipKey?: string;
  sharedGroupHint?: string;
  placeholder: string;
}

const CORE_ROWS: readonly PlatformRowDef[] = [
  { key: 'aws_bedrock', label: 'AWS Bedrock', skipKey: 'aws', sharedGroupHint: '与 Claude on AWS 共用开关', placeholder: '输入模型按回车添加，如 openai.gpt-6.2-astra' },
  { key: 'aws_claude', label: 'Claude on AWS', skipKey: 'aws', sharedGroupHint: '与 AWS Bedrock 共用开关', placeholder: '如 anthropic.claude-opus-5-5, anthropic.claude-sonnet-5-5, anthropic.claude-opus-4-6' },
  { key: 'anthropic', label: 'Anthropic', skipKey: 'ant', placeholder: '如 claude-fable-5-2, claude-opus-5-5' },
  { key: 'openai', label: 'OpenAI', skipKey: 'oai', placeholder: '如 gpt-6.3-astra' },
  { key: 'azure_openai', label: 'Azure OpenAI', skipKey: 'azure', sharedGroupHint: '与 Azure Claude 共用开关', placeholder: '如 gpt-6.3-astra, gpt-6-luna' },
  { key: 'azure_claude', label: 'Azure Claude', skipKey: 'azure', sharedGroupHint: '与 Azure OpenAI 共用开关', placeholder: '如 claude-fable-5-2, claude-opus-5-5' },
  { key: 'gemini', label: 'Google AI Studio', skipKey: 'gemini', placeholder: '如 gemini-4-neon' },
  { key: 'vertex', label: 'Vertex AI', skipKey: 'vertex', placeholder: '如 gemini-4-neon' },
  { key: 'openrouter', label: 'OpenRouter', skipKey: 'or', placeholder: '如 openai/gpt-6.3-astra, google/gemini-4-neon, anthropic/claude-opus-5-5' },
] as const;

const EXTRA_ROWS: readonly PlatformRowDef[] = [
  { key: 'zhipu', label: '智谱 Zhipu', placeholder: '如 glm-5.4' },
  { key: 'moonshot', label: 'Moonshot (Kimi)', placeholder: '如 kimi-k3.1-pro-highspeed' },
  { key: 'deepseek', label: 'DeepSeek', placeholder: '如 deepseek-flash' },
  { key: 'xai', label: 'xAI (Grok)', placeholder: '如 grok-4.7, grok-4.5, grok-imagine-video' },
] as const;

/**
 * Visual grouping of the core platforms into inset-grouped sections
 * (lists-and-tables.md › Style — grouped style uses headers, footers and space).
 * Platforms that share one auto-probe switch live in the same section so the
 * shared-switch note can be a quiet section footer.
 */
interface PlatformGroupDef {
  id: string;
  title: string;
  icon: React.FC<{ className?: string }>;
  tint: string;
  keys: readonly CredentialProbeTargetProvider[];
}

const CORE_GROUPS: readonly PlatformGroupDef[] = [
  { id: 'aws', title: 'Amazon Web Services', icon: Cloud, tint: APPLE_TINTS.orange, keys: ['aws_bedrock', 'aws_claude'] },
  { id: 'azure', title: 'Microsoft Azure', icon: Server, tint: APPLE_TINTS.blue, keys: ['azure_openai', 'azure_claude'] },
  { id: 'direct', title: '直连与聚合平台', icon: Globe, tint: APPLE_TINTS.indigo, keys: ['anthropic', 'openai', 'gemini', 'vertex', 'openrouter'] },
] as const;

function createEmptyModels(): CredentialProbeTargetModels {
  return {
    openai: [],
    anthropic: [],
    gemini: [],
    vertex: [],
    azure_openai: [],
    azure_claude: [],
    aws_bedrock: [],
    aws_claude: [],
    openrouter: [],
    zhipu: [],
    moonshot: [],
    deepseek: [],
    xai: [],
  };
}

function normalizeList(items: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const trimmed = raw.trim().slice(0, 96);
    if (!trimmed) continue;
    const low = trimmed.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    out.push(trimmed);
    if (out.length >= 8) break;
  }
  return out;
}

interface InlineModelRowProps {
  row: PlatformRowDef;
  models: string[];
  isSkipped: boolean;
  disabled?: boolean;
  toggling?: boolean;
  onChangeModels: (next: string[]) => void;
  onToggleAuto?: (enabled: boolean) => void;
}

/**
 * One platform = one inset-grouped row: label column · model chips editor · mini switch.
 * Built on `apple-grouped-row` so it gets the automatic 0.5px inset divider.
 */
const InlineModelRow: React.FC<InlineModelRowProps> = ({
  row,
  models,
  isSkipped,
  disabled,
  toggling,
  onChangeModels,
  onToggleAuto,
}) => {
  const [draft, setDraft] = useState('');

  const commitDraft = (rawText: string) => {
    const tokens = rawText
      .split(/[\n,;，；]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length === 0) return;
    onChangeModels(normalizeList([...models, ...tokens]));
    setDraft('');
  };

  return (
    <div className="apple-grouped-row px-3.5 py-2.5 min-h-[44px] flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-4 transition-colors hover:bg-fill-3/40">
      {/* Platform label */}
      <div className="sm:w-40 shrink-0 min-w-0">
        <div className="text-[13px] leading-[18px] text-ink truncate">{row.label}</div>
        <div className="text-[11.5px] leading-[16px] text-ink-muted tabular-nums">
          {models.length > 0 ? `${models.length}/${MAX_MODELS} 个模型` : '留空自动追新'}
        </div>
      </div>

      {/* Model chips + compact inline input */}
      <div className="flex-1 min-w-0 flex flex-wrap items-center gap-1.5 min-h-[26px]">
        {models.map((m, idx) => (
          <span key={m} className="apple-chip pr-0.5 font-mono text-ink max-w-full">
            <span className="truncate">{m}</span>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onChangeModels(models.filter((_, i) => i !== idx))}
              className="w-4 h-4 inline-grid place-items-center rounded-full text-ink-muted hover:text-danger hover:bg-fill-2 active:scale-90 transition shrink-0 disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
              title={`移除 ${m}`}
              aria-label={`移除 ${m}`}
            >
              <X className="w-2.5 h-2.5" strokeWidth={2.5} />
            </button>
          </span>
        ))}

        {models.length < 8 && (
          <input
            type="text"
            disabled={disabled}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitDraft(draft);
              } else if (e.key === 'Backspace' && !draft && models.length > 0) {
                onChangeModels(models.slice(0, -1));
              }
            }}
            onBlur={() => {
              if (draft.trim()) commitDraft(draft);
            }}
            onPaste={(e) => {
              const pasted = e.clipboardData.getData('text');
              if (/[\n,;，；]/.test(pasted)) {
                e.preventDefault();
                commitDraft(pasted);
              }
            }}
            placeholder={models.length === 0 ? `${row.placeholder}（留空自动追新）` : '+ 添加模型…'}
            aria-label={`${row.label} 验活模型`}
            className="min-w-[140px] flex-1 h-[26px] bg-transparent border-0 outline-none rounded-[6px] text-[12px] font-mono text-ink placeholder:text-ink-muted/70 px-1.5 focus:bg-fill-3/60 transition-colors"
          />
        )}
      </div>

      {/* Auto-probe mini switch (toggles.md › Switches — mini switch in grouped form rows) */}
      <div className="sm:w-[104px] shrink-0 flex items-center justify-end gap-2">
        {row.skipKey && onToggleAuto ? (
          <>
            <span
              className={`w-10 text-right text-[11.5px] tabular-nums whitespace-nowrap ${
                isSkipped ? 'text-warning' : 'text-ink-muted'
              }`}
            >
              {isSkipped ? '已跳过' : '自动'}
            </span>
            <AppleToggle
              size="sm"
              checked={!isSkipped}
              disabled={toggling}
              ariaLabel={`${row.label} 自动验活`}
              onChange={(checked) => onToggleAuto(checked)}
            />
          </>
        ) : null}
      </div>
    </div>
  );
};

export const ProbeModelsPage: React.FC<ProbeModelsPageProps> = ({ embedded = false, notify }) => {
  const [status, setStatus] = useState<CredentialAiClassifyStatus | null>(null);
  const [modelsDraft, setModelsDraft] = useState<CredentialProbeTargetModels>(createEmptyModels);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [extraOpen, setExtraOpen] = useState(false);

  const syncFromStatus = useCallback((st: CredentialAiClassifyStatus) => {
    setStatus(st);
    const src = st.target_probe_models || st.default_target_probe_models;
    const next = createEmptyModels();
    for (const k of ALL_PROVIDERS) {
      next[k] = Array.isArray(src?.[k]) ? [...src[k]] : [];
    }
    setModelsDraft(next);
  }, []);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{ ok: boolean; status: CredentialAiClassifyStatus }>(
        '/api/sessions/credentials/probe-settings',
      );
      if (res.status) syncFromStatus(res.status);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '加载验活配置失败');
    } finally {
      setLoading(false);
    }
  }, [notify, syncFromStatus]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const savedModels = useMemo(() => {
    const src = status?.target_probe_models || status?.default_target_probe_models;
    const out = createEmptyModels();
    for (const k of ALL_PROVIDERS) {
      out[k] = Array.isArray(src?.[k]) ? [...src[k]] : [];
    }
    return out;
  }, [status]);

  const hasUnsavedChanges = useMemo(() => {
    for (const k of ALL_PROVIDERS) {
      const a = modelsDraft[k] || [];
      const b = savedModels[k] || [];
      if (a.length !== b.length) return true;
      for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return true;
      }
    }
    return false;
  }, [modelsDraft, savedModels]);

  const skipSet = useMemo(
    () => new Set(status?.skip_probe_providers ?? []),
    [status?.skip_probe_providers],
  );

  const patchPolicy = async (payload: Record<string, unknown>, successMsg: string) => {
    setToggling(true);
    try {
      const res = await apiFetch<{ ok: boolean; status: CredentialAiClassifyStatus }>(
        '/api/sessions/credentials/ai-classify',
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
      );
      if (res.status) setStatus(res.status);
      notify('success', successMsg);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '更新配置失败');
    } finally {
      setToggling(false);
    }
  };

  const handleSaveModels = async () => {
    setSaving(true);
    try {
      const res = await apiFetch<{ ok: boolean; status: CredentialAiClassifyStatus }>(
        '/api/sessions/credentials/ai-classify',
        {
          method: 'POST',
          body: JSON.stringify({
            target_probe_models: modelsDraft,
            zero_cost_only: false,
            auto_probe_timing: 'realtime',
          }),
        },
      );
      if (res.status) syncFromStatus(res.status);
      notify('success', '验活模型已保存');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleResetDefaults = async () => {
    setSaving(true);
    try {
      const res = await apiFetch<{ ok: boolean; status: CredentialAiClassifyStatus }>(
        '/api/sessions/credentials/ai-classify',
        {
          method: 'POST',
          body: JSON.stringify({ reset_target_probe_models: true }),
        },
      );
      if (res.status) syncFromStatus(res.status);
      notify('success', '已恢复默认模型');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : '恢复默认失败');
    } finally {
      setSaving(false);
    }
  };

  const renderRow = (row: PlatformRowDef) => {
    const isSkipped = Boolean(row.skipKey && skipSet.has(row.skipKey));
    return (
      <InlineModelRow
        key={row.key}
        row={row}
        models={modelsDraft[row.key] || []}
        isSkipped={isSkipped}
        disabled={saving}
        toggling={toggling}
        onChangeModels={(next) =>
          setModelsDraft((prev) => ({
            ...prev,
            [row.key]: next,
          }))
        }
        onToggleAuto={
          row.skipKey
            ? (enabled) => {
                const next = new Set(skipSet);
                if (enabled) next.delete(row.skipKey!);
                else next.add(row.skipKey!);
                void patchPolicy(
                  { skip_probe_providers: Array.from(next) },
                  enabled ? `已开启 ${row.label} 自动验活` : `已暂停 ${row.label} 自动验活`,
                );
              }
            : undefined
        }
      />
    );
  };

  /** Quiet section footer for platforms that share one switch. */
  const sharedFooter = (rows: readonly PlatformRowDef[]) => {
    const shared = rows.filter((r) => r.sharedGroupHint);
    if (shared.length < 2) return undefined;
    return `${shared.map((r) => r.label).join(' 与 ')} 共用一个自动验活开关，切换任一项会同时生效。`;
  };

  const sectionTitle = (icon: React.FC<{ className?: string }>, tint: string, text: string) => (
    <span className="inline-flex items-center gap-2">
      <AppleIconBadge icon={icon} color={tint} size="xs" />
      <span>{text}</span>
    </span>
  );

  return (
    <div className={embedded ? 'space-y-5 text-[13px]' : 'max-w-5xl mx-auto space-y-5 text-[13px]'}>
      {/* Header: title + description · secondary + single prominent action (buttons.md › Style) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          {!embedded && (
            <h1 className="text-[17px] font-semibold tracking-[-0.01em] text-ink">验活模型</h1>
          )}
          <p className={`text-[12px] leading-[16px] text-ink-muted ${embedded ? '' : 'mt-0.5'}`}>
            默认深度调用与实时验活，按目标模型自动分级并归档失效凭据。
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={loading || saving}
            onClick={() => void handleResetDefaults()}
            className={`h-8 min-w-[92px] px-3 text-[13px] inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${BTN_SECONDARY}`}
          >
            <RotateCcw className="w-3.5 h-3.5 shrink-0" />
            <span>恢复默认</span>
          </button>

          <button
            type="button"
            disabled={loading || saving || !hasUnsavedChanges}
            onClick={() => void handleSaveModels()}
            className={`h-8 min-w-[92px] px-3 text-[13px] inline-flex items-center justify-center gap-1.5 whitespace-nowrap tabular-nums shrink-0 disabled:opacity-40 ${BTN_PRIMARY}`}
          >
            {saving ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            ) : hasUnsavedChanges ? (
              <Save className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <Check className="w-3.5 h-3.5 shrink-0" />
            )}
            <span>{saving ? '保存中…' : hasUnsavedChanges ? '保存' : '已保存'}</span>
          </button>
        </div>
      </div>

      {/* Policy section — primary settings use the regular switch (toggles.md › Switches) */}
      <AppleGroupedSection title="验活策略">
        <AppleGroupedRow
          icon={Zap}
          iconColor={APPLE_TINTS.green}
          title="自动验活"
          subtitle="新凭据入库后立即实时深度验活"
        >
          <AppleToggle
            checked={status?.auto_enabled !== false}
            disabled={loading || toggling}
            ariaLabel="自动验活"
            onChange={(checked) =>
              void patchPolicy(
                { auto_enabled: checked, zero_cost_only: false, auto_probe_timing: 'realtime' },
                checked ? '已开启新凭据自动验活' : '已关闭新凭据自动验活',
              )
            }
          />
        </AppleGroupedRow>
        <AppleGroupedRow
          icon={Archive}
          iconColor={APPLE_TINTS.orange}
          title="无效自动归档"
          subtitle="验活判定失效的凭据自动移入归档"
        >
          <AppleToggle
            checked={status?.auto_archive_invalid !== false}
            disabled={loading || toggling}
            ariaLabel="无效自动归档"
            onChange={(checked) =>
              void patchPolicy(
                { auto_archive_invalid: checked },
                checked ? '已开启无效 Key 自动归档' : '已关闭无效自动归档',
              )
            }
          />
        </AppleGroupedRow>
      </AppleGroupedSection>

      {loading ? (
        <div className="apple-card py-14 flex items-center justify-center gap-2 text-[13px] text-ink-muted">
          <Loader2 className="w-4 h-4 animate-spin shrink-0" />
          <span>正在加载验活模型配置…</span>
        </div>
      ) : (
        <div className="space-y-5">
          {CORE_GROUPS.map((group, gi) => {
            const rows = CORE_ROWS.filter((r) => group.keys.includes(r.key));
            return (
              <AppleGroupedSection
                key={group.id}
                title={sectionTitle(group.icon, group.tint, group.title)}
                headerAccessory={
                  gi === 0 ? (
                    <span className="text-[11.5px] text-ink-muted whitespace-nowrap">
                      回车添加 · 退格删除 · 最多 {MAX_MODELS} 个
                    </span>
                  ) : undefined
                }
                footer={sharedFooter(rows)}
              >
                {rows.map(renderRow)}
              </AppleGroupedSection>
            );
          })}

          {/* Other platforms — collapsible section */}
          <AppleGroupedSection
            title={sectionTitle(Layers, APPLE_TINTS.gray, '其他平台')}
            headerAccessory={
              <button
                type="button"
                onClick={() => setExtraOpen((v) => !v)}
                aria-expanded={extraOpen}
                className={`h-6 px-2 -mr-1 text-[11.5px] font-medium inline-flex items-center gap-1 whitespace-nowrap ${BTN_GHOST}`}
              >
                <span>{extraOpen ? '收起' : '展开'}</span>
                {extraOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              </button>
            }
            footer={extraOpen ? '这些平台没有独立的自动验活开关。' : undefined}
          >
            {extraOpen ? (
              EXTRA_ROWS.map(renderRow)
            ) : (
              <AppleGroupedRow
                title="智谱 Zhipu · Moonshot · DeepSeek · xAI"
                subtitle={`${EXTRA_ROWS.reduce((n, r) => n + (modelsDraft[r.key]?.length || 0), 0)} 个已配置模型`}
                chevron
                onClick={() => setExtraOpen(true)}
              />
            )}
          </AppleGroupedSection>
        </div>
      )}
    </div>
  );
};
