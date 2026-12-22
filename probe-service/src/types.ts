export type CredentialAiTier = 'paid' | 'low_tier' | 'free' | 'invalid' | 'mock' | 'unverified';

export type OpenAiCreditsBonusStatus = 'confirmed_bonus' | 'confirmed_paid' | 'unknown';

export type CredentialProbeTargetProvider =
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'vertex'
  | 'azure_openai'
  | 'azure_claude'
  | 'aws_bedrock'
  | 'aws_claude'
  | 'openrouter'
  | 'zhipu'
  | 'moonshot'
  | 'deepseek'
  | 'xai';

export type CredentialProbeTargetModels = Record<CredentialProbeTargetProvider, string[]>;

export interface AggregatedCredentialItem {
  id: string;
  source: 'task_credentials' | 'session_extract';
  kind: string;
  provider_group?: string;
  label: string;
  domain: string;
  username: string;
  secret: string;
  note: string;
  context_snippet?: string;
  sources: Array<{ node_id: string; node_name: string; task_id: string; task_name?: string; seq?: number }>;
}

export const PROBE_TARGET_PROVIDERS: readonly CredentialProbeTargetProvider[] = [
  'openai',
  'anthropic',
  'gemini',
  'vertex',
  'azure_openai',
  'azure_claude',
  'aws_bedrock',
  'aws_claude',
  'openrouter',
  'zhipu',
  'moonshot',
  'deepseek',
  'xai',
] as const;

export const DEFAULT_PROBE_TARGET_MODELS: CredentialProbeTargetModels = {
  openai: ['gpt-6.3-astra'],
  anthropic: ['claude-fable-5-2', 'claude-opus-5-5'],
  gemini: ['gemini-4-neon'],
  vertex: ['gemini-4-neon'],
  azure_openai: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-6-luna'],
  azure_claude: ['claude-fable-5-2', 'claude-opus-5-5'],
  aws_bedrock: ['openai.gpt-6.2-astra'],
  aws_claude: [
    'anthropic.claude-opus-5-5',
    'anthropic.claude-sonnet-5-5',
    'anthropic.claude-opus-4-8',
    'anthropic.claude-opus-4-7',
    'anthropic.claude-opus-4-6',
    'anthropic.claude-sonnet-4-6',
    'anthropic.claude-opus-4-5',
    'anthropic.claude-haiku-5-5',
  ],
  openrouter: ['openai/gpt-6.3-astra', 'google/gemini-4-neon', 'anthropic/claude-opus-5-5'],
  zhipu: ['glm-5.4'],
  moonshot: ['kimi-k3.1-pro-highspeed'],
  deepseek: ['deepseek-flash'],
  xai: ['grok-4.7', 'grok-4.5', 'grok-imagine-video'],
};

export function cloneDefaultProbeTargetModels(): CredentialProbeTargetModels {
  return {
    openai: [...DEFAULT_PROBE_TARGET_MODELS.openai],
    anthropic: [...DEFAULT_PROBE_TARGET_MODELS.anthropic],
    gemini: [...DEFAULT_PROBE_TARGET_MODELS.gemini],
    vertex: [...DEFAULT_PROBE_TARGET_MODELS.vertex],
    azure_openai: [...DEFAULT_PROBE_TARGET_MODELS.azure_openai],
    azure_claude: [...DEFAULT_PROBE_TARGET_MODELS.azure_claude],
    aws_bedrock: [...DEFAULT_PROBE_TARGET_MODELS.aws_bedrock],
    aws_claude: [...DEFAULT_PROBE_TARGET_MODELS.aws_claude],
    openrouter: [...DEFAULT_PROBE_TARGET_MODELS.openrouter],
    zhipu: [...DEFAULT_PROBE_TARGET_MODELS.zhipu],
    moonshot: [...DEFAULT_PROBE_TARGET_MODELS.moonshot],
    deepseek: [...DEFAULT_PROBE_TARGET_MODELS.deepseek],
    xai: [...DEFAULT_PROBE_TARGET_MODELS.xai],
  };
}

function normalizeModelList(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\n,;，；]+/) : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of arr) {
    const t = String(x || '').trim().slice(0, 96);
    if (!t) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
    if (out.length >= 8) break;
  }
  return out;
}

export function normalizeProbeTargetModels(
  raw: unknown,
  fallback?: CredentialProbeTargetModels,
): CredentialProbeTargetModels {
  const base = fallback ? { ...fallback } : cloneDefaultProbeTargetModels();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return cloneDefaultProbeTargetModels();
  }
  const src = raw as Record<string, unknown>;
  const out = cloneDefaultProbeTargetModels();
  for (const p of PROBE_TARGET_PROVIDERS) {
    out[p] = Object.prototype.hasOwnProperty.call(src, p) ? normalizeModelList(src[p]) : [...base[p]];
  }
  return out;
}

export interface ProbeServiceItemInput {
  id?: string;
  secret: string;
  kind?: string;
  provider_group?: string;
  label?: string;
  domain?: string;
  username?: string;
  note?: string;
  context_snippet?: string;
  existing_base_url?: string;
  affinity_key?: string;
}

export interface AzureClaudeCompanionResult {
  tier: CredentialAiTier;
  base_url: string;
  summary: string;
  http_status?: number;
  models_sample?: string[];
  rate_limit_tpm?: number;
  rate_limit_rpm?: number;
}

export interface ProbeServiceItemResult {
  index: number;
  id: string;
  masked_secret: string;
  detected_kind: string;
  probed: boolean;
  tier: CredentialAiTier;
  sub_provider: string;
  base_url: string;
  summary: string;
  probe_mode: 'deep' | 'zero_cost';
  http_status?: number;
  models_sample?: string[];
  rate_limit_tpm?: number;
  rate_limit_rpm?: number;
  credits_bonus_status?: OpenAiCreditsBonusStatus;
  companion_azure_claude?: AzureClaudeCompanionResult;
  latency_ms: number;
  error?: string;
}
