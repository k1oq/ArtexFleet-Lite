import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  RotateCcw,
  Save,
  X,
} from 'lucide-react';
import { apiFetch } from '../api';
import { BTN_PRIMARY, BTN_SECONDARY } from '../components/ui';
import type {
  CredentialAiClassifyStatus,
  CredentialProbeTargetModels,
  CredentialProbeTargetProvider,
} from '../types';

interface ProbeModelsPageProps {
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
] as const;

interface PlatformRowDef {
  key: CredentialProbeTargetProvider;
  label: string;
  skipKey?: string;
  placeholder: string;
}

const CORE_ROWS: readonly PlatformRowDef[] = [
  { key: 'aws_bedrock', label: 'AWS Bedrock', skipKey: 'aws', placeholder: '输入模型按回车添加，如 openai.gpt-6.2-astra' },
  { key: 'aws_claude', label: 'Claude on AWS', skipKey: 'aws', placeholder: '如 anthropic.claude-opus-5-5' },
  { key: 'anthropic', label: 'Anthropic', skipKey: 'ant', placeholder: '如 claude-fable-5-2, claude-opus-5-5' },
  { key: 'openai', label: 'OpenAI', skipKey: 'oai', placeholder: '如 gpt-6.3-astra' },
  { key: 'azure_openai', label: 'Azure OpenAI', skipKey: 'azure', placeholder: '如 gpt-6.3-astra, gpt-6-luna' },
  { key: 'azure_claude', label: 'Azure Claude', skipKey: 'azure', placeholder: '如 claude-fable-5-2, claude-opus-5-5' },
  { key: 'gemini', label: 'Google AI Studio', skipKey: 'gemini', placeholder: '如 gemini-4-neon' },
  { key: 'vertex', label: 'Vertex AI', skipKey: 'vertex', placeholder: '如 gemini-4-neon' },
  { key: 'openrouter', label: 'OpenRouter', skipKey: 'or', placeholder: '如 openai/gpt-6.3-astra, google/gemini-4-neon, anthropic/claude-opus-5-5' },
] as const;

const EXTRA_ROWS: readonly PlatformRowDef[] = [
  { key: 'zhipu', label: '智谱 Zhipu', placeholder: '如 glm-5.4' },
  { key: 'moonshot', label: 'Moonshot (Kimi)', placeholder: '如 kimi-k3.1-pro-highspeed' },
  { key: 'deepseek', label: 'DeepSeek', placeholder: '如 deepseek-flash' },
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
    <div className="px-4 py-2.5 flex flex-col sm:flex-row sm:items-center gap-2.5 hover:bg-subtle/30 transition-colors">
      {/* Platform Name */}
      <div className="sm:w-36 shrink-0 flex items-center justify-between sm:block">
        <span className="text-xs font-medium text-ink">{row.label}</span>
      </div>

      {/* Inline Pills + Compact Input on the Same Row */}
      <div className="flex-1 min-w-0 flex flex-wrap items-center gap-1.5">
        {models.map((m, idx) => (
          <span
            key={m}
            className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-md bg-subtle border border-line text-[11.5px] font-mono text-ink"
          >
            <span>{m}</span>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onChangeModels(models.filter((_, i) => i !== idx))}
              className="text-ink-muted hover:text-rose-500 transition-colors p-0.5"
              title={`移除 ${m}`}
            >
              <X className="w-3 h-3" />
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
            className="min-w-[140px] flex-1 bg-transparent border-0 outline-none text-xs font-mono text-ink placeholder:text-ink-muted/70 py-1 px-1"
          />
        )}
      </div>

      {/* Right: Optional Auto-Probe Toggle */}
      <div className="sm:w-24 shrink-0 flex items-center justify-end">
        {row.skipKey && onToggleAuto ? (
          <label
            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[11px] cursor-pointer select-none transition-colors ${
              isSkipped
                ? 'bg-amber-500/12 border-amber-500/30 text-amber-700 dark:text-amber-300'
                : 'bg-subtle/60 border-line text-ink-secondary hover:text-ink'
            }`}
            title="是否对该平台新凭据自动验活"
          >
            <input
              type="checkbox"
              disabled={toggling}
              checked={!isSkipped}
              onChange={(e) => onToggleAuto(e.target.checked)}
            />
            <span>{isSkipped ? '已跳过' : '自动'}</span>
          </label>
        ) : null}
      </div>
    </div>
  );
};

export const ProbeModelsPage: React.FC<ProbeModelsPageProps> = ({ notify }) => {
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

  return (
    <div className="max-w-5xl mx-auto space-y-3 text-xs">
      {/* Compact Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-base font-semibold text-ink">验活模型</h1>
          <p className="text-xs text-ink-muted mt-0.5">
            默认深度调用 + 实时验活；调通目标顶级模型归入付费可用，仅低阶/免费层可用归入免费受限，失效自动归档。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-ink-secondary hover:text-ink">
            <input
              type="checkbox"
              disabled={loading || toggling}
              checked={status?.auto_enabled !== false}
              onChange={(e) =>
                void patchPolicy(
                  { auto_enabled: e.target.checked, zero_cost_only: false, auto_probe_timing: 'realtime' },
                  e.target.checked ? '已开启新凭据自动验活' : '已关闭新凭据自动验活',
                )
              }
            />
            <span>自动验活</span>
          </label>

          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-ink-secondary hover:text-ink">
            <input
              type="checkbox"
              disabled={loading || toggling}
              checked={status?.auto_archive_invalid !== false}
              onChange={(e) =>
                void patchPolicy(
                  { auto_archive_invalid: e.target.checked },
                  e.target.checked ? '已开启无效 Key 自动归档' : '已关闭无效自动归档',
                )
              }
            />
            <span>无效自动归档</span>
          </label>

          <button
            type="button"
            disabled={loading || saving}
            onClick={() => void handleResetDefaults()}
            className={`px-2.5 py-1.5 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>恢复默认</span>
          </button>

          <button
            type="button"
            disabled={loading || saving || !hasUnsavedChanges}
            onClick={() => void handleSaveModels()}
            className={`px-3.5 py-1.5 inline-flex items-center gap-1.5 disabled:opacity-40 ${BTN_PRIMARY}`}
          >
            {saving ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : hasUnsavedChanges ? (
              <Save className="w-3.5 h-3.5" />
            ) : (
              <Check className="w-3.5 h-3.5" />
            )}
            <span>{saving ? '保存中…' : hasUnsavedChanges ? '保存' : '已保存'}</span>
          </button>
        </div>
      </div>

      {/* Single Clean One-Row-Per-Platform List */}
      {loading ? (
        <div className="bg-surface border border-line rounded-xl py-14 text-center text-ink-muted">
          正在加载验活模型配置…
        </div>
      ) : (
        <div className="bg-surface border border-line rounded-xl overflow-hidden">
          <div className="px-4 py-2 bg-subtle/50 border-b border-line flex items-center justify-between text-[11px] font-medium text-ink-muted">
            <div className="flex items-center gap-2.5 flex-1">
              <span className="sm:w-36 shrink-0">平台</span>
              <span>优先验证模型（回车添加，退格删除）</span>
            </div>
            <span className="sm:w-24 text-right">状态</span>
          </div>

          <div className="divide-y divide-line/70">
            {CORE_ROWS.map(renderRow)}
          </div>

          <div className="border-t border-line">
            <button
              type="button"
              onClick={() => setExtraOpen((v) => !v)}
              className="w-full px-4 py-2.5 flex items-center justify-between text-[11px] font-medium text-ink-muted hover:text-ink hover:bg-subtle/40 transition-colors"
            >
              <span>其他平台（智谱 Zhipu · Moonshot · DeepSeek）</span>
              {extraOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            </button>
            {extraOpen && (
              <div className="divide-y divide-line/70 border-t border-line/70">
                {EXTRA_ROWS.map(renderRow)}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
