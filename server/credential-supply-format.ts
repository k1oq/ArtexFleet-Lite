export type SupplyTier = 'paid' | 'low_tier' | 'free' | 'invalid' | 'mock' | 'unverified';

export type OpenAiCreditsBonusStatus = 'confirmed_bonus' | 'confirmed_paid' | 'unknown';

export interface SupplyAiTagLike {
  tier?: SupplyTier | string;
  sub_provider?: string;
  base_url?: string;
  summary?: string;
  model_used?: string;
  updated_at?: string;
  models_sample?: string[];
  rate_limit_tpm?: number;
  rate_limit_rpm?: number;
  credits_bonus_status?: OpenAiCreditsBonusStatus | string;
}

export interface SupplyCredentialLike {
  id?: string;
  source?: string;
  kind: string;
  provider_group?: string;
  label?: string;
  domain?: string;
  username?: string;
  secret: string;
  note?: string;
  is_harvested?: boolean;
  ai_tag?: SupplyAiTagLike;
}

export const SUPPLY_PROVIDER_ORDER = [
  'aws',
  'ant',
  'oai',
  'azure_oai',
  'azure_claude',
  'gemini',
  'vertex',
  'or',
  'deepseek',
  'zhipu',
  'moonshot',
  'xai',
  'other_ai',
  'sk',
  'other',
] as const;

export type SupplyProviderKey = (typeof SUPPLY_PROVIDER_ORDER)[number];

export const CORE_SUPPLY_GROUP_SET = new Set<SupplyProviderKey>([
  'aws',
  'ant',
  'oai',
  'azure_oai',
  'azure_claude',
  'gemini',
  'vertex',
  'or',
]);

export const ALWAYS_VISIBLE_PROVIDER_TAB_SET = new Set<SupplyProviderKey>([
  ...CORE_SUPPLY_GROUP_SET,
  'deepseek',
  'zhipu',
  'moonshot',
  'xai',
]);

export const SUPPLY_ONLY_GROUP_SET = new Set<SupplyProviderKey>([
  'oai',
  'gemini',
  'ant',
  'or',
  'deepseek',
  'zhipu',
  'moonshot',
  'xai',
  'azure_oai',
  'azure_claude',
  'aws',
  'vertex',
]);

export const PURE_SINGLE_KEY_GROUPS = new Set<SupplyProviderKey>([
  'oai',
  'gemini',
  'ant',
  'or',
  'deepseek',
  'zhipu',
  'moonshot',
  'xai',
]);

export interface SupplyProviderMeta {
  key: SupplyProviderKey;
  label: string;
  tabLabel: string;
  pasteHint: string;
  isPureSingleKey: boolean;
  isSupplySupported: boolean;
}

export const SUPPLY_PROVIDER_META: Record<SupplyProviderKey, SupplyProviderMeta> = {
  oai: {
    key: 'oai',
    label: 'OpenAI',
    tabLabel: 'OpenAI',
    pasteHint: '一行一个纯 Key',
    isPureSingleKey: true,
    isSupplySupported: true,
  },
  gemini: {
    key: 'gemini',
    label: 'Google AI Studio',
    tabLabel: 'Google AI Studio',
    pasteHint: '一行一个纯 Key',
    isPureSingleKey: true,
    isSupplySupported: true,
  },
  ant: {
    key: 'ant',
    label: 'Anthropic',
    tabLabel: 'Anthropic',
    pasteHint: '一行一个纯 Key',
    isPureSingleKey: true,
    isSupplySupported: true,
  },
  or: {
    key: 'or',
    label: 'OpenRouter',
    tabLabel: 'OpenRouter',
    pasteHint: '一行一个纯 Key',
    isPureSingleKey: true,
    isSupplySupported: true,
  },
  deepseek: {
    key: 'deepseek',
    label: 'DeepSeek',
    tabLabel: 'DeepSeek',
    pasteHint: '一行一个纯 Key',
    isPureSingleKey: true,
    isSupplySupported: true,
  },
  zhipu: {
    key: 'zhipu',
    label: 'Zhipu',
    tabLabel: 'Zhipu',
    pasteHint: '一行一个纯 Key',
    isPureSingleKey: true,
    isSupplySupported: true,
  },
  moonshot: {
    key: 'moonshot',
    label: 'Moonshot (Kimi)',
    tabLabel: 'Moonshot',
    pasteHint: '一行一个纯 Key',
    isPureSingleKey: true,
    isSupplySupported: true,
  },
  xai: {
    key: 'xai',
    label: 'xAI',
    tabLabel: 'xAI',
    pasteHint: '一行一个纯 Key（xai-...）',
    isPureSingleKey: true,
    isSupplySupported: true,
  },
  azure_oai: {
    key: 'azure_oai',
    label: 'Azure OpenAI',
    tabLabel: 'Azure OpenAI',
    pasteHint: 'Key URL [TPM RPM]（仅 cognitiveservices / services.ai）',
    isPureSingleKey: false,
    isSupplySupported: true,
  },
  azure_claude: {
    key: 'azure_claude',
    label: 'Azure Claude',
    tabLabel: 'Azure Claude',
    pasteHint: 'Key .../anthropic/v1/messages [TPM RPM]',
    isPureSingleKey: false,
    isSupplySupported: true,
  },
  aws: {
    key: 'aws',
    label: 'AWS Bedrock',
    tabLabel: 'AWS Bedrock',
    pasteHint: 'ABSK 单框 或 实测可调 Bedrock 的 AKIA+SK+Region（不含 ASIA）',
    isPureSingleKey: false,
    isSupplySupported: true,
  },
  vertex: {
    key: 'vertex',
    label: 'Google Vertex（小额/大额）',
    tabLabel: 'Google Vertex',
    pasteHint: 'ADC JSON 批量上传 / Express Key',
    isPureSingleKey: false,
    isSupplySupported: true,
  },
  other_ai: {
    key: 'other_ai',
    label: '其他官方 AI（Groq / Mistral / MiniMax / NVIDIA 等）',
    tabLabel: '其他官方 AI',
    pasteHint: '官方直连 Key（非供货 8 厂）',
    isPureSingleKey: false,
    isSupplySupported: false,
  },
  sk: {
    key: 'sk',
    label: '可用中转 / 付费网关',
    tabLabel: '中转 / 网关',
    pasteHint: 'Key + Base URL 中转 或 已实测付费免密网关',
    isPureSingleKey: false,
    isSupplySupported: false,
  },
  other: {
    key: 'other',
    label: '其他凭据',
    tabLabel: '其他凭据',
    pasteHint: '杂项令牌 / 弱网关 / 账号',
    isPureSingleKey: false,
    isSupplySupported: false,
  },
};

function safeOriginFromUrl(rawUrl: string): string {
  const s = (rawUrl || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.host}`;
  } catch {
    const m = /^(https?:\/\/[^/?#]+)/i.exec(s);
    return m ? m[1] : s;
  }
}

export function safeHostFromUrl(rawUrl: string): string {
  const s = (rawUrl || '').trim();
  if (!s) return '';
  try {
    return new URL(s).hostname.toLowerCase();
  } catch {
    const m = /^https?:\/\/([^/:?#]+)/i.exec(s);
    return m ? m[1].toLowerCase() : '';
  }
}

export const CANARY_OR_OAST_CALLBACK_SUFFIXES = [
  'canarytokens.com',
  'canarytokens.org',
  'canarytoken.com',
  'canary.tools',
  'thinkstcanary.com',
  'oast.pro',
  'oast.live',
  'oast.site',
  'oast.online',
  'oast.fun',
  'oast.me',
  'interact.sh',
  'interactsh.com',
  'burpcollaborator.net',
  'dnslog.cn',
  'ceye.io',
  'webhook.site',
  'requestrepo.com',
  'requestbin.net',
  'requestbin.com',
  'pipedream.net',
  'beeceptor.com',
  'hookbin.com',
  'mockbin.org',
  'httpbin.org',
  'postman-echo.com',
] as const;

const CANARY_HOST_LABEL_SET = new Set(['honeypot', 'decoy', 'canarytoken', 'canary-trap']);

export function isCanaryOrOastHost(hostname: string): boolean {
  const h = (hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return false;
  for (const suf of CANARY_OR_OAST_CALLBACK_SUFFIXES) {
    if (h === suf || h.endsWith(`.${suf}`)) return true;
  }
  for (const lbl of h.split('.')) {
    if (CANARY_HOST_LABEL_SET.has(lbl)) return true;
  }
  return false;
}

export function isCanaryOrOastUrl(rawUrl: string): boolean {
  const s = (rawUrl || '').trim();
  if (!s) return false;
  const host = safeHostFromUrl(s);
  if (host) return isCanaryOrOastHost(host);
  if (!/\s/.test(s) && s.includes('.')) {
    const bare = s.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0];
    return isCanaryOrOastHost(bare);
  }
  return false;
}

export interface PrefixedCredentialParts {
  prefix: 'token' | 'relay' | 'gateway' | null;
  url: string;
  host: string;
  rawKey: string;
}

export function extractPrefixedCredentialParts(secret: string): PrefixedCredentialParts {
  const s = (secret || '').trim();
  const m = /^(token|relay|gateway)\|([^|]+)\|(.*)$/i.exec(s);
  if (!m) {
    return { prefix: null, url: '', host: '', rawKey: s };
  }
  const prefix = m[1].toLowerCase() as 'token' | 'relay' | 'gateway';
  const rawEndpoint = (m[2] || '').trim();
  const rawKey = (m[3] || '').trim();
  const url = /^https?:\/\//i.test(rawEndpoint)
    ? rawEndpoint
    : /^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?(?:\/.*)?$/i.test(rawEndpoint)
      ? `https://${rawEndpoint}`
      : '';
  const host = url ? safeHostFromUrl(url) : rawEndpoint.toLowerCase().split('/')[0].split(':')[0];
  return { prefix, url, host, rawKey };
}

const OFFICIAL_OTHER_AI_HOST_RE =
  /(?:^|\.)(?:groq\.com|mistral\.ai|minimax\.(?:io|chat|com)|minimaxi\.com|deepinfra\.com|integrate\.api\.nvidia\.com|api\.nvcf\.nvidia\.com|volces\.com|chutes\.ai|siliconflow\.(?:cn|com)|together\.(?:xyz|ai)|fireworks\.ai|perplexity\.ai|cohere\.(?:ai|com)|cerebras\.ai|dashscope(?:-intl)?\.aliyuncs\.com|baichuan-ai\.com|stepfun\.com|lingyiwanwu\.com|hunyuan\.cloud\.tencent\.com|novita\.ai|hyperbolic\.xyz|sambanova\.ai|nebius\.com|baseten\.co|replicate\.com)$/i;

const OFFICIAL_OTHER_AI_SUB_RE =
  /\b(?:groq|mistral|minimax|deepinfra|nvidia(?:\s*nim)?|volcengine|ark|chutes|siliconflow|together|fireworks|perplexity|cohere|cerebras|dashscope|baichuan|stepfun|01\.ai|hunyuan|novita|hyperbolic|sambanova|nebius|baseten|replicate)\b|火山方舟|豆包|硅基流动|通义千问|百炼|阶跃|混元/i;

const RELAY_SUB_MARKER_RE = /中转|网关|gateway|relay|proxy/i;

function looksLikeExplicitOtherAiKeyPrefix(rawKey: string): boolean {
  if (!rawKey || /\s/.test(rawKey)) return false;
  return (
    (rawKey.startsWith('gsk_') && rawKey.length >= 20) ||
    (rawKey.startsWith('nvapi-') && rawKey.length >= 24) ||
    (rawKey.startsWith('pplx-') && rawKey.length >= 24) ||
    (rawKey.startsWith('csk-') && rawKey.length >= 24) ||
    (rawKey.startsWith('cpk_') && rawKey.length >= 24) ||
    (rawKey.startsWith('r8_') && rawKey.length >= 24)
  );
}

function isUserPassLike(rawKey: string): boolean {
  return /^[^\s:]{1,80}:[^\s:]{1,120}$/.test(rawKey);
}

export function isNonAiMiscCredential(
  c: Pick<SupplyCredentialLike, 'kind' | 'source'> & Partial<Omit<SupplyCredentialLike, 'kind' | 'source'>>,
): boolean {
  const full: SupplyCredentialLike = {
    kind: c.kind,
    source: c.source,
    provider_group: c.provider_group,
    label: c.label,
    domain: c.domain,
    username: c.username,
    secret: c.secret || '',
    note: c.note,
    ai_tag: c.ai_tag,
  };
  const grp = inferSupplyProviderKey(full);
  // Core 8 + DeepSeek + Zhipu + Moonshot + Other Official AI always stay in the main pool
  if (grp !== 'sk' && grp !== 'other') {
    return false;
  }

  const tier = (c.ai_tag?.tier || '').trim();
  const baseUrl = (c.ai_tag?.base_url || '').trim();
  const prefixed = extractPrefixedCredentialParts(full.secret);

  if (grp === 'sk') {
    if (c.kind === 'relay_api_key' || prefixed.prefix === 'relay') return false;
    if (c.kind === 'llm_gateway' || prefixed.prefix === 'gateway') {
      // Only verified paid / low_tier keyless gateways reach grp === 'sk' (Option A)
      return !(tier === 'paid' || tier === 'low_tier');
    }
    if (tier === 'paid' || tier === 'low_tier') return false;
    if (baseUrl || prefixed.url) return false;
    // Orphan URL-less sk- without verified paid/low_tier usability folds into misc/weak drawer
    return true;
  }

  // grp === 'other': fold non-AI tokens/accounts, free/unverified keyless gateways, AWS IAM AKIA/ASIA, non-AI task_credentials, and non-LLM tokens
  return (
    c.kind === 'platform_token' ||
    c.kind === 'account' ||
    c.kind === 'aws_ak' ||
    /^(?:AKIA|ASIA)(?:[0-9A-Z]{16})?(?:\||$)/i.test(prefixed.rawKey) ||
    c.kind === 'llm_gateway' ||
    prefixed.prefix === 'gateway' ||
    c.kind === 'github_token' ||
    c.kind === 'slack_token' ||
    c.source === 'task_credentials'
  );
}

export function isPairedLongTermAwsAkia(secret: string): boolean {
  const parts = (secret || '').trim().split('|').map((s) => s.trim());
  return /^AKIA[0-9A-Z]{16}$/i.test(parts[0] || '') && Boolean(parts[1] && parts[1].length >= 16);
}

export function inferSupplyProviderKey(c: SupplyCredentialLike): SupplyProviderKey {
  const s = (c.secret || '').trim();
  const sub = (c.ai_tag?.sub_provider || '').trim();
  const baseUrl = (c.ai_tag?.base_url || '').trim();
  const tier = (c.ai_tag?.tier || '').trim();
  const modelsSample = c.ai_tag?.models_sample || [];
  const prefixed = extractPrefixedCredentialParts(s);
  const rawKey = prefixed.prefix ? prefixed.rawKey : s;
  const effectiveUrl = baseUrl || prefixed.url;
  const effectiveHost = safeHostFromUrl(effectiveUrl) || prefixed.host;
  const isAccount = c.kind === 'account';
  const isGateway = c.kind === 'llm_gateway' || prefixed.prefix === 'gateway';
  const isRelayPrefix = prefixed.prefix === 'relay';
  const subIsOfficial = Boolean(sub) && !RELAY_SUB_MARKER_RE.test(sub);
  const canUseHostForOfficial = !isAccount && !isGateway && !isUserPassLike(rawKey);

  // Keyless gateways: Option A surfaces verified paid/low_tier gateways in 'sk' (relays & paid gateways),
  // while folding free/unverified/weak gateways into 'other'.
  if (isGateway) {
    return tier === 'paid' || tier === 'low_tier' ? 'sk' : 'other';
  }

  if (c.kind === 'github_token' || c.kind === 'slack_token') {
    return 'other';
  }

  if (
    c.kind === 'azure_openai_key' ||
    c.kind === 'azure_claude_key' ||
    c.provider_group === 'azure' ||
    (!prefixed.prefix && /^https?:\/\/[^|]+\|[^|]+/.test(s))
  ) {
    const rawEndpoint = s.split('|')[0]?.trim() || '';
    const checkUrl = baseUrl || rawEndpoint;
    if (/\/anthropic\b/i.test(rawEndpoint) || /\/anthropic\b/i.test(baseUrl) || /azure\s*claude|anthropic/i.test(sub)) {
      return 'azure_claude';
    }
    if (
      /\.services\.ai\.azure\.com$/i.test(safeHostFromUrl(checkUrl)) &&
      modelsSample.length > 0 &&
      modelsSample.every((m) => /claude/i.test(m))
    ) {
      return 'azure_claude';
    }
    return 'azure_oai';
  }

  if (c.kind === 'aws_ak' || /^(?:AKIA|ASIA)(?:[0-9A-Z]{16})?(?:\||$)/i.test(rawKey)) {
    // Only paired long-term AKIA+SecretKey that passed real Bedrock inference (paid/low_tier)
    // enters the AWS Bedrock tab; unverified, free (S3/SES/no-Bedrock), bare AKIA, and temp ASIA stay folded in 'other'.
    if (!isAccount && isPairedLongTermAwsAkia(rawKey) && (tier === 'paid' || tier === 'low_tier')) {
      return 'aws';
    }
    return 'other';
  }

  if (
    c.kind === 'aws_bedrock_key' ||
    (!isAccount && (c.provider_group === 'aws' || /^ABSK[A-Za-z0-9+/=_-]{20,}/.test(rawKey)))
  ) {
    return 'aws';
  }

  if (c.kind === 'vertex_sa_json' || (!isAccount && rawKey.startsWith('{') && rawKey.includes('"service_account"'))) {
    return 'vertex';
  }

  if (c.kind === 'vertex_api_key' || c.provider_group === 'vertex' || (!isAccount && /^AQ\.Ab8[A-Za-z0-9_-]{24,}$/.test(rawKey))) {
    if (/\b(?:gemini|google\s*ai\s*studio|google\s*maps)\b/i.test(sub) || /generativelanguage\.googleapis\.com/i.test(effectiveUrl)) {
      return 'gemini';
    }
    return 'vertex';
  }

  if (
    c.kind === 'openai_key' ||
    c.provider_group === 'oai' ||
    (!isAccount &&
      !/\s|[<>]/.test(rawKey) &&
      (!isRelayPrefix || /(?:^|\.)openai\.com$/i.test(effectiveHost)) &&
      (rawKey.startsWith('sk-proj-') || rawKey.startsWith('sk-svcacct-') || rawKey.startsWith('sk-admin-')))
  ) {
    return 'oai';
  }

  if (
    c.kind === 'anthropic_key' ||
    c.provider_group === 'ant' ||
    (!isAccount &&
      !/\s|[<>]/.test(rawKey) &&
      (!isRelayPrefix || /(?:^|\.)anthropic\.com$/i.test(effectiveHost)) &&
      /^sk-ant-(?:api\d+|admin\d+)-/i.test(rawKey))
  ) {
    return 'ant';
  }

  if (c.kind === 'openrouter_key' || c.provider_group === 'or' || (!isAccount && /^sk-or-v1-[A-Za-z0-9_-]{20,}$/.test(rawKey))) {
    return 'or';
  }

  if (c.kind === 'gemini_key' || c.provider_group === 'gemini' || (!isAccount && /^AIza[0-9A-Za-z_-]{35}$/.test(rawKey))) {
    return 'gemini';
  }

  if (
    c.provider_group === 'deepseek' ||
    (canUseHostForOfficial && /(?:^|\.)deepseek\.com$/i.test(effectiveHost)) ||
    (!isAccount && subIsOfficial && /deepseek/i.test(sub))
  ) {
    return 'deepseek';
  }

  if (
    c.kind === 'zhipu_key' ||
    c.provider_group === 'zhipu' ||
    /^[a-f0-9]{32}\.[A-Za-z0-9]{12,32}$/.test(rawKey) ||
    (canUseHostForOfficial && /(?:^|\.)(?:bigmodel\.cn|z\.ai|zhipuai\.cn)$/i.test(effectiveHost)) ||
    (!isAccount && subIsOfficial && /\b(?:zhipu|bigmodel|z\.ai)\b|智谱/i.test(sub))
  ) {
    return 'zhipu';
  }

  if (
    c.kind === 'moonshot_key' ||
    c.provider_group === 'moonshot' ||
    rawKey.startsWith('sk-kimi-') ||
    (canUseHostForOfficial && /(?:^|\.)(?:moonshot\.(?:cn|ai)|kimi\.com)$/i.test(effectiveHost)) ||
    (!isAccount && subIsOfficial && /moonshot|kimi|月之暗面/i.test(sub))
  ) {
    return 'moonshot';
  }

  if (
    c.kind === 'xai_key' ||
    c.provider_group === 'xai' ||
    (rawKey.startsWith('xai-') && rawKey.length >= 24) ||
    (canUseHostForOfficial && /(?:^|\.)x\.ai$/i.test(effectiveHost)) ||
    (!isAccount && subIsOfficial && /\b(?:xai|x\.ai|grok)\b/i.test(sub))
  ) {
    return 'xai';
  }

  if (
    c.kind === 'groq_key' ||
    c.provider_group === 'groq' ||
    c.provider_group === 'other_ai' ||
    looksLikeExplicitOtherAiKeyPrefix(rawKey) ||
    (canUseHostForOfficial && OFFICIAL_OTHER_AI_HOST_RE.test(effectiveHost)) ||
    (!isAccount && subIsOfficial && OFFICIAL_OTHER_AI_SUB_RE.test(sub))
  ) {
    return 'other_ai';
  }

  if (c.kind === 'relay_api_key' || isRelayPrefix) {
    return 'sk';
  }

  if (c.kind === 'platform_token' || isAccount || prefixed.prefix === 'token') {
    return 'other';
  }

  if (c.kind === 'generic_sk' || c.provider_group === 'sk' || rawKey.startsWith('sk-')) {
    // Legacy sk-... keys verified directly against official OpenAI (no custom relay URL) map into OpenAI
    if (/^openai$/i.test(sub) && !effectiveUrl) {
      return 'oai';
    }
    return 'sk';
  }

  return 'other';
}

export interface ParsedAzureCredential {
  rawUrl: string;
  verifiedUrl: string;
  apiKey: string;
  apiVersion: string;
  resourceName: string;
  host: string;
  urlStatus: 'ok' | 'legacy_openai_only' | 'other_azure';
  formGroup: 'azure_oai' | 'azure_claude';
  openaiFormUrl: string;
  claudeFormUrl: string;
  formUrl: string;
  inferredCognitiveUrl: string;
  tpm?: number;
  rpm?: number;
  batchLine: string;
}

export function parseAzureCredential(c: SupplyCredentialLike): ParsedAzureCredential {
  const parts = (c.secret || '').split('|').map((s) => s.trim());
  const rawUrl = parts[0] || '';
  const apiKey = parts[1] || '';
  const apiVersion = parts[2] || '';
  const tagUrl = (c.ai_tag?.base_url || '').trim();
  const tagHost = safeHostFromUrl(tagUrl);
  const tagIsFormCompliant = /\.(?:cognitiveservices|services\.ai)\.azure\.com$/i.test(tagHost);
  const verifiedUrl = tagIsFormCompliant ? tagUrl : rawUrl;

  const host = safeHostFromUrl(verifiedUrl);
  const resourceName = host ? host.split('.')[0] || '' : '';
  const origin = safeOriginFromUrl(verifiedUrl);

  const isCompliant = /\.(?:cognitiveservices|services\.ai)\.azure\.com$/i.test(host);
  const isLegacyOpenAi = /\.openai\.azure\.com$/i.test(host);
  const urlStatus: ParsedAzureCredential['urlStatus'] = isCompliant
    ? 'ok'
    : isLegacyOpenAi
      ? 'legacy_openai_only'
      : 'other_azure';

  const inferredCognitiveUrl =
    isLegacyOpenAi && resourceName ? `https://${resourceName}.cognitiveservices.azure.com` : '';
  const openaiFormUrl = origin || verifiedUrl;
  const isFoundry = /\.services\.ai\.azure\.com$/i.test(host);
  const claudeFormUrl =
    isFoundry || /\.cognitiveservices\.azure\.com$/i.test(host) || /\/anthropic\b/i.test(verifiedUrl)
      ? origin
        ? `${origin}/anthropic/v1/messages`
        : ''
      : resourceName
        ? `https://${resourceName}.services.ai.azure.com/anthropic/v1/messages`
        : '';

  const formGroup = inferSupplyProviderKey(c) === 'azure_claude' ? 'azure_claude' : 'azure_oai';
  const formUrl = formGroup === 'azure_claude' ? claudeFormUrl : openaiFormUrl;

  const rawTpm = c.ai_tag?.rate_limit_tpm;
  const rawRpm = c.ai_tag?.rate_limit_rpm;
  const tpm = typeof rawTpm === 'number' && Number.isFinite(rawTpm) && rawTpm > 0 ? Math.round(rawTpm) : undefined;
  const rpm = typeof rawRpm === 'number' && Number.isFinite(rawRpm) && rawRpm > 0 ? Math.round(rawRpm) : undefined;
  const rateSuffix = tpm && rpm ? ` ${tpm} ${rpm}` : '';
  const batchLine = apiKey && formUrl ? `${apiKey} ${formUrl}${rateSuffix}` : '';

  return {
    rawUrl,
    verifiedUrl,
    apiKey,
    apiVersion,
    resourceName,
    host,
    urlStatus,
    formGroup,
    openaiFormUrl,
    claudeFormUrl,
    formUrl,
    inferredCognitiveUrl,
    ...(tpm ? { tpm } : {}),
    ...(rpm ? { rpm } : {}),
    batchLine,
  };
}

export interface ParsedAwsCredential {
  subtype: 'absk' | 'akia' | 'asia' | 'invalid';
  accessKey: string;
  secretKey: string;
  region: string;
  sessionToken: string;
  formSupported: boolean;
}

export function parseAwsCredential(c: SupplyCredentialLike): ParsedAwsCredential {
  const parts = (c.secret || '').trim().split('|').map((s) => s.trim());
  const p0 = parts[0] || '';
  const p1 = parts[1] || '';
  const p2 = parts[2] || '';
  const p3 = parts[3] || '';
  const summaryRegion = /\((?:global\/|无目标模型·(?:global\/)?)?((?:us|eu|ap|ca|sa|me|af|il)-[a-z]+-\d)\)/i.exec(
    c.ai_tag?.summary || '',
  )?.[1];
  if (p0.startsWith('ABSK')) {
    return {
      subtype: 'absk',
      accessKey: p0,
      secretKey: '',
      region: summaryRegion || p1 || 'us-east-1',
      sessionToken: '',
      formSupported: p0.length >= 20,
    };
  }
  if (p0.startsWith('ASIA')) {
    return {
      subtype: 'asia',
      accessKey: p0,
      secretKey: p1,
      region: p2 || 'us-east-1',
      sessionToken: p3,
      formSupported: false,
    };
  }
  if (p0.startsWith('AKIA') && p1) {
    return {
      subtype: 'akia',
      accessKey: p0,
      secretKey: p1,
      region: summaryRegion || p2 || 'us-east-1',
      sessionToken: '',
      formSupported: true,
    };
  }
  return {
    subtype: 'invalid',
    accessKey: p0,
    secretKey: p1,
    region: p2 || '',
    sessionToken: p3,
    formSupported: false,
  };
}

export { parseAntigravityCredential } from './account-pool-format.js';

export interface ParsedVertexCredential {
  subtype: 'adc_json' | 'api_key' | 'invalid';
  valid: boolean;
  projectId: string;
  clientEmail: string;
  compactJson: string;
  prettyJson: string;
  apiKey: string;
  fileName: string;
}

export function parseVertexCredential(c: SupplyCredentialLike): ParsedVertexCredential {
  const raw = (c.secret || '').trim();
  if (raw.startsWith('{') && raw.includes('service_account')) {
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      const projectId = String(obj.project_id || '').trim();
      const clientEmail = String(obj.client_email || '').trim();
      const privateKey = String(obj.private_key || '').trim();
      const valid = Boolean(projectId && clientEmail && privateKey.includes('PRIVATE KEY'));
      const compactJson = JSON.stringify(obj);
      const prettyJson = JSON.stringify(obj, null, 2);
      const slug = (projectId || 'vertex-sa')
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'vertex-sa';
      const suffix = (c.id || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 6);
      const fileName = suffix ? `${slug}-${suffix}.json` : `${slug}.json`;
      return {
        subtype: 'adc_json',
        valid,
        projectId,
        clientEmail,
        compactJson,
        prettyJson,
        apiKey: '',
        fileName,
      };
    } catch {
      return {
        subtype: 'adc_json',
        valid: false,
        projectId: '',
        clientEmail: '',
        compactJson: raw,
        prettyJson: raw,
        apiKey: '',
        fileName: 'vertex-sa-invalid.json',
      };
    }
  }
  if (raw.startsWith('AQ.Ab8') || c.kind === 'vertex_api_key') {
    return {
      subtype: 'api_key',
      valid: raw.length >= 20,
      projectId: '',
      clientEmail: '',
      compactJson: '',
      prettyJson: '',
      apiKey: raw,
      fileName: '',
    };
  }
  return {
    subtype: 'invalid',
    valid: false,
    projectId: '',
    clientEmail: '',
    compactJson: '',
    prettyJson: '',
    apiKey: '',
    fileName: '',
  };
}

export function scoreVertexSaCandidate(c: SupplyCredentialLike): number {
  const tier = String(c.ai_tag?.tier || 'unverified').toLowerCase();
  const summary = c.ai_tag?.summary || '';
  const models = c.ai_tag?.models_sample || [];
  let score = 0;

  if (tier === 'paid') score += 1000;
  else if (tier === 'low_tier') score += 400;
  else if (tier === 'unverified') score += 200;
  else if (tier === 'free') score += 50;

  if (models.some((m) => /gemini-4-neon/i.test(m)) || /大额|支持4-neon/i.test(summary)) {
    score += 300;
  }
  if (models.some((m) => /claude/i.test(m)) || /支持Claude/i.test(summary)) {
    score += 200;
  }
  if (/账单[A-Z]{3}/.test(summary)) {
    score += 100;
  }
  if (!/疑似试用/.test(summary)) {
    score += 50;
  }
  const rpm = typeof c.ai_tag?.rate_limit_rpm === 'number' && Number.isFinite(c.ai_tag.rate_limit_rpm)
    ? Math.max(0, c.ai_tag.rate_limit_rpm)
    : 0;
  score += Math.min(40, Math.floor(Math.log10(rpm + 1) * 10));
  if (!c.is_harvested) {
    score += 5;
  }
  return score;
}

export function deduplicateVertexSaCredentials<T extends SupplyCredentialLike>(
  items: T[],
): {
  deduped: T[];
  projectCounts: Map<string, number>;
  duplicateCount: number;
} {
  const projectCounts = new Map<string, number>();
  const deduped: T[] = [];
  const winnerIdxByProject = new Map<string, number>();
  const winnerScoreByProject = new Map<string, number>();
  let validCount = 0;

  for (const item of items) {
    const vx = parseVertexCredential(item);
    if (vx.subtype !== 'adc_json' || !vx.valid || !vx.projectId) continue;
    validCount += 1;
    const key = vx.projectId.toLowerCase();
    projectCounts.set(key, (projectCounts.get(key) || 0) + 1);
    const sc = scoreVertexSaCandidate(item);
    const existingIdx = winnerIdxByProject.get(key);
    if (existingIdx === undefined) {
      winnerIdxByProject.set(key, deduped.length);
      winnerScoreByProject.set(key, sc);
      deduped.push(item);
    } else if (sc > (winnerScoreByProject.get(key) ?? Number.NEGATIVE_INFINITY)) {
      winnerScoreByProject.set(key, sc);
      deduped[existingIdx] = item;
    }
  }

  return {
    deduped,
    projectCounts,
    duplicateCount: Math.max(0, validCount - deduped.length),
  };
}

export function formatSupplyLine(c: SupplyCredentialLike, opts?: { strictSupply?: boolean }): string | null {
  const strict = opts?.strictSupply !== false;
  const grp = inferSupplyProviderKey(c);
  if (PURE_SINGLE_KEY_GROUPS.has(grp)) {
    const prefixed = extractPrefixedCredentialParts(c.secret || '');
    const key = prefixed.prefix ? prefixed.rawKey : (c.secret || '').trim();
    if (!key) return null;
    if (strict && key.length < 20) return null;
    // Anthropic Organization Admin keys (sk-ant-admin01-...) cannot invoke /v1/messages; block from supply copy
    if (strict && /^sk-ant-admin\d+-/i.test(key)) return null;
    return key;
  }
  if (grp === 'azure_oai' || grp === 'azure_claude') {
    const az = parseAzureCredential(c);
    if (!az.apiKey || !az.formUrl) return null;
    if (strict && (az.urlStatus !== 'ok' || az.apiKey.length < 20)) return null;
    return az.batchLine;
  }
  if (grp === 'aws') {
    const aws = parseAwsCredential(c);
    if (aws.subtype === 'absk') {
      return aws.accessKey.length >= 20 ? aws.accessKey : null;
    }
    if (strict) {
      // AKIA requires multi-field paste (AK + SK + Region) and ASIA is unsupported by single-box batch paste
      return null;
    }
    if (aws.subtype === 'akia' && aws.secretKey) {
      return `${aws.accessKey}|${aws.secretKey}|${aws.region || 'us-east-1'}`;
    }
    return (c.secret || '').trim() || null;
  }
  if (grp === 'vertex') {
    const vx = parseVertexCredential(c);
    if (vx.subtype === 'api_key') {
      return vx.valid ? vx.apiKey : null;
    }
    if (vx.subtype === 'adc_json') {
      return vx.valid ? vx.compactJson : null;
    }
    return strict ? null : (c.secret || '').trim() || null;
  }
  if (strict) return null;
  return (c.secret || '').trim() || null;
}

export function formatRawCredentialLine(c: SupplyCredentialLike): string {
  const val = (c.secret || '').trim();
  const domain = (c.domain || '').trim();
  const username = (c.username || '').trim();
  if (domain || username) {
    return `${domain ? `${domain} ` : ''}${username ? `${username}:` : ''}${val}`.trim();
  }
  return val;
}

export function formatAuditCopyLine(c: SupplyCredentialLike, opts?: { withMeta?: boolean }): string {
  const base = formatRawCredentialLine(c);
  if (!opts?.withMeta || !c.ai_tag) return base;
  const tierLabel =
    c.ai_tag.tier === 'paid'
      ? '付费/可用'
      : c.ai_tag.tier === 'low_tier'
        ? '仅低阶可用'
        : c.ai_tag.tier === 'free'
          ? '免费/受限'
          : c.ai_tag.tier === 'invalid'
            ? '已失效'
            : c.ai_tag.tier === 'mock'
              ? '假Key'
              : '待核验';
  const grp = inferSupplyProviderKey(c);
  const sub = c.ai_tag.sub_provider?.trim() || '';
  const needSub =
    Boolean(sub) &&
    (grp === 'sk' ||
      grp === 'other_ai' ||
      grp === 'other' ||
      !['OpenAI', 'Azure OpenAI', 'Azure Claude', 'Anthropic', 'AWS Bedrock', 'Gemini', 'Vertex AI', 'OpenRouter', 'DeepSeek', 'Zhipu', 'Moonshot'].includes(sub));
  const parts = [base, needSub ? `${tierLabel}·${sub}` : tierLabel];
  if (c.ai_tag.summary?.trim()) {
    parts.push(c.ai_tag.summary.trim());
  }
  if (
    c.ai_tag.base_url?.trim() &&
    !base.startsWith(`${c.ai_tag.base_url.trim()}|`) &&
    !base.startsWith(`gateway|${c.ai_tag.base_url.trim()}|`) &&
    !base.startsWith(`relay|${c.ai_tag.base_url.trim()}|`)
  ) {
    parts.push(c.ai_tag.base_url.trim());
  }
  return parts.join('  ');
}

export function buildSupplyBatchPayload(
  items: SupplyCredentialLike[],
  opts?: {
    mode?: 'supply' | 'audit';
    strictSupply?: boolean;
    withGroupHeaders?: boolean;
    withMeta?: boolean;
  },
): {
  text: string;
  includedItems: SupplyCredentialLike[];
  includedCount: number;
  skippedCount: number;
} {
  const mode = opts?.mode || 'supply';
  if (mode === 'supply') {
    const strict = opts?.strictSupply !== false;
    const seen = new Set<string>();
    const lines: string[] = [];
    const includedItems: SupplyCredentialLike[] = [];
    let skippedCount = 0;
    for (const item of items) {
      const line = formatSupplyLine(item, { strictSupply: strict });
      if (!line) {
        skippedCount++;
        continue;
      }
      if (!seen.has(line)) {
        seen.add(line);
        lines.push(line);
        includedItems.push(item);
      }
    }
    return {
      text: lines.join('\n'),
      includedItems,
      includedCount: lines.length,
      skippedCount,
    };
  }

  // Audit mode
  const withMeta = Boolean(opts?.withMeta);
  const byGroup = new Map<SupplyProviderKey, SupplyCredentialLike[]>();
  for (const p of SUPPLY_PROVIDER_ORDER) byGroup.set(p, []);
  for (const item of items) {
    const g = inferSupplyProviderKey(item);
    byGroup.get(g)!.push(item);
  }
  const activeGroups = SUPPLY_PROVIDER_ORDER.filter((g) => (byGroup.get(g)?.length || 0) > 0);
  const useHeaders = Boolean(opts?.withGroupHeaders) && activeGroups.length > 1;
  const text = useHeaders
    ? activeGroups
        .map(
          (g) =>
            `${g}:\n${byGroup
              .get(g)!
              .map((c) => formatAuditCopyLine(c, { withMeta }))
              .join('\n')}`,
        )
        .join('\n\n')
    : items
        .map((c) => formatAuditCopyLine(c, { withMeta }))
        .filter(Boolean)
        .join('\n');
  return {
    text,
    includedItems: text.trim() ? items : [],
    includedCount: items.length,
    skippedCount: 0,
  };
}

export function formatCompactNumber(n?: number): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '';
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (n >= 1_000) {
    const k = n / 1_000;
    return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(Math.round(n));
}

export function formatCompactRateLimit(tpm?: number, rpm?: number): string {
  const parts: string[] = [];
  const t = formatCompactNumber(tpm);
  const r = formatCompactNumber(rpm);
  if (t) parts.push(`TPM ${t}`);
  if (r) parts.push(`RPM ${r}`);
  return parts.join(' · ');
}

export interface ProviderTierAdvice {
  tierBadge: string;
  flagshipHint: string;
  tierLevel?: 0 | 1 | 2 | 3 | 4 | 5;
}

export function estimateProviderTierAdvice(
  grp: SupplyProviderKey,
  tpm?: number,
  rpm?: number,
): ProviderTierAdvice | null {
  const hasTpm = typeof tpm === 'number' && Number.isFinite(tpm) && tpm > 0;
  const hasRpm = typeof rpm === 'number' && Number.isFinite(rpm) && rpm > 0;
  if (!hasTpm && !hasRpm) return null;
  const t = hasTpm ? tpm! : 0;
  const r = hasRpm ? rpm! : 0;

  if (grp === 'oai') {
    if (t >= 25_000_000 || r >= 10_000) {
      return {
        tierBadge: '约 Tier 5',
        flagshipHint: 'mini 实测属 OpenAI Tier 5 · 旗舰模型建议填 TPM 10M~30M / RPM 5k~10k',
        tierLevel: 5,
      };
    }
    if (t >= 8_000_000 || r >= 5_000) {
      return {
        tierBadge: '约 Tier 4',
        flagshipHint: 'mini 实测属 OpenAI Tier 4 · 旗舰模型建议填 TPM 2M~5M / RPM 1k~5k',
        tierLevel: 4,
      };
    }
    if (t >= 3_500_000 || r >= 3_000) {
      return {
        tierBadge: '约 Tier 3',
        flagshipHint: 'mini 实测属 OpenAI Tier 3 · 旗舰模型建议填 TPM 800k~2M / RPM 1k',
        tierLevel: 3,
      };
    }
    if (t >= 1_500_000 || r >= 1_000) {
      return {
        tierBadge: '约 Tier 2',
        flagshipHint: 'mini 实测属 OpenAI Tier 2 · 旗舰模型建议填 TPM 450k~1M / RPM 300~500',
        tierLevel: 2,
      };
    }
    if (t >= 150_000 || r >= 100) {
      return {
        tierBadge: '约 Tier 1',
        flagshipHint: 'mini 实测属 OpenAI Tier 1 · 旗舰模型建议保守填 TPM 100k~300k / RPM 60~300',
        tierLevel: 1,
      };
    }
    return {
      tierBadge: '低配额',
      flagshipHint: '实测限额较低 · 建议保守填 TPM 100k / RPM 60',
      tierLevel: 0,
    };
  }

  if (grp === 'ant' || grp === 'azure_claude') {
    if (t >= 1_500_000 || r >= 3_000) {
      return {
        tierBadge: '约 Tier 4',
        flagshipHint: '实测属 Anthropic Tier 4 · 旗舰建议填 TPM 800k~2M / RPM 1k~4k',
        tierLevel: 4,
      };
    }
    if (t >= 400_000 || r >= 1_500) {
      return {
        tierBadge: '约 Tier 3',
        flagshipHint: '实测属 Anthropic Tier 3 · 旗舰建议填 TPM 400k~800k / RPM 1k',
        tierLevel: 3,
      };
    }
    if (t >= 150_000 || r >= 800) {
      return {
        tierBadge: '约 Tier 2',
        flagshipHint: '实测属 Anthropic Tier 2 · 旗舰建议填 TPM 100k~400k / RPM 300~1k',
        tierLevel: 2,
      };
    }
    if (t >= 30_000 || r >= 40) {
      return {
        tierBadge: '约 Tier 1',
        flagshipHint: '实测属 Anthropic Tier 1 · 旗舰建议保守填 TPM 40k~100k / RPM 50~60',
        tierLevel: 1,
      };
    }
    return {
      tierBadge: '基础限速',
      flagshipHint: '建议保守填 TPM 40k / RPM 50',
      tierLevel: 0,
    };
  }

  if (grp === 'azure_oai') {
    return {
      tierBadge: t >= 1_000_000 ? '高配额部署' : '部署配额',
      flagshipHint: 'Azure 返回当前部署的精确限额，表单可直接按实测 TPM/RPM 填写',
    };
  }

  return null;
}

export type OpenAiCreditsRiskLevel =
  | 'confirmed_bonus'
  | 'confirmed_paid'
  | 'high_risk'
  | 'unverifiable'
  | 'low_risk';

export interface OpenAiCreditsRiskInfo {
  level: OpenAiCreditsRiskLevel;
  badge: string;
  detailHint: string;
  /** True when the account is confirmed bonus or high-risk/unprobed OpenAI direct key that strict buyers should filter out */
  isHighRiskOrConfirmed: boolean;
}

export const OPENAI_CREDITS_BONUS_NOTICE =
  '请勿接入已开通 OpenAI API Credits 赠金福利（Data Sharing 每日免费 Token）的账号（涉 gpt-4o、gpt-4o-mini-tts 等 20 个模型），会被需求方下线处理。普通 sk-proj Key 无法远程读取后台开关，仅 sk-admin Key 可实锤；建议勾选「过滤赠金高危」隔离低 Tier / 未测号，或优先供 Azure / 高 Tier。';

export function assessOpenAiCreditsRisk(cred: SupplyCredentialLike): OpenAiCreditsRiskInfo | null {
  if (inferSupplyProviderKey(cred) !== 'oai') return null;
  const aiTier = cred.ai_tag?.tier;
  if (aiTier === 'invalid' || aiTier === 'mock') return null;

  const bonusStatus = cred.ai_tag?.credits_bonus_status;
  if (bonusStatus === 'confirmed_bonus') {
    return {
      level: 'confirmed_bonus',
      badge: '🚫 实锤赠金福利',
      detailHint:
        'sk-admin 实测近 7 天存在真实 Token 消耗但账单费用为 $0（Data Sharing 每日赠金福利），严禁接入需求方（涉 gpt-4o、gpt-4o-mini-tts 等 20 模型）',
      isHighRiskOrConfirmed: true,
    };
  }
  if (bonusStatus === 'confirmed_paid') {
    return {
      level: 'confirmed_paid',
      badge: '✅ 实测真付费',
      detailHint: 'sk-admin 实测近 7 天存在真实付费账单扣费（非纯 0 费赠金抵扣）',
      isHighRiskOrConfirmed: false,
    };
  }

  const secret = (cred.secret || '').trim();
  if (secret.startsWith('sk-admin-')) {
    return {
      level: 'unverifiable',
      badge: '🔑 AdminKey待查赠金',
      detailHint: 'OpenAI 组织管理员 Key：点击深度/零消费探活可自动拉取近 7 天用量与账单实锤是否开通赠金福利',
      isHighRiskOrConfirmed: false,
    };
  }

  const tierAdvice = estimateProviderTierAdvice('oai', cred.ai_tag?.rate_limit_tpm, cred.ai_tag?.rate_limit_rpm);
  if (!tierAdvice) {
    return {
      level: 'unverifiable',
      badge: '⚠️ 赠金未测(无Tier)',
      detailHint:
        '尚未获取 OpenAI 限流响应头（请先执行深度实测验活以识别 Tier 1–5）。普通 Key 无法远程读取 Data Sharing 赠金开关，严格需求方建议先过滤或改供 Azure',
      isHighRiskOrConfirmed: true,
    };
  }

  const lv = tierAdvice.tierLevel ?? 0;
  if (lv <= 1 || aiTier === 'free') {
    return {
      level: 'high_risk',
      badge: '⚠️ 赠金高危(T1)',
      detailHint:
        'OpenAI 低档位（Tier 1 / 低配额）是开启 Data Sharing 赠金福利的重灾区，且普通 Key 无法远程证伪；需求方严禁接入（涉 gpt-4o、gpt-4o-mini-tts 等 20 模型），建议隔离或自用',
      isHighRiskOrConfirmed: true,
    };
  }
  if (lv === 2) {
    return {
      level: 'high_risk',
      badge: '⚠️ 赠金留意(T2)',
      detailHint:
        'OpenAI Tier 2 仍属低档位 Build 梯队，存在开启 Data Sharing 赠金福利风险且普通 Key 无法远程证伪；严格需求方建议谨慎接入或优先改供 Azure / Tier 3–5',
      isHighRiskOrConfirmed: true,
    };
  }
  if (lv === 3) {
    return {
      level: 'unverifiable',
      badge: 'ℹ️ 赠金未证伪(T3)',
      detailHint:
        'OpenAI Tier 3 正常付费特征较强，但普通 Key 接口仍无法远程证实是否关闭 Data Sharing（涉 gpt-4o、gpt-4o-mini-tts 等 20 模型）',
      isHighRiskOrConfirmed: false,
    };
  }
  return {
    level: 'low_risk',
    badge: '🛡️ 高Tier低风险',
    detailHint:
      'OpenAI Tier 4–5 企业级高配额账号（通常不参与 Data Sharing 赠金福利；注：普通 Key 仍无法 100% 远程读取后台开关）',
    isHighRiskOrConfirmed: false,
  };
}

export function isOpenAiCreditsBonusHighRisk(cred: SupplyCredentialLike): boolean {
  return Boolean(assessOpenAiCreditsRisk(cred)?.isHighRiskOrConfirmed);
}

export type DeepSeekFuelKind = 'official' | 'ds_relay' | 'flagship_relay';

export interface DeepSeekFuelAssessment {
  eligible: boolean;
  kind?: DeepSeekFuelKind;
  matchedModel?: string;
  balanceUsd?: number | null;
  rawBalanceLabel?: string;
  hasFlagshipOther?: boolean;
  reason?: string;
}

export interface DeepSeekFuelAssessOptions {
  gatewayBaseUrl?: string;
  includeDsRelays?: boolean;
  includeFlagshipRelays?: boolean;
  minBalanceUsd?: number;
  minBalanceCny?: number;
  preferredModel?: 'deepseek-flash' | 'deepseek-v4-pro';
}

const DS_TOY_MODEL_RE =
  /gguf|qwen|llama|mistral|gemma|distill|uncensored|heretic|embed|rerank|whisper|tts|\b(?:1\.5|3|7|8|9|14|32)b\b/i;

const DS_REAL_MODEL_RE =
  /^(?:(?:deepseek|deepseek-ai|auto|openai)\/)?(?:deepseek-(?:flash|chat|reasoner|v4(?:\.\d+)?(?:-(?:flash|pro))?(?:-(?:max|none|free|\d{4}))?|v3(?:\.\d+)?(?:-\d{4})?))(?:-tee)?$/i;

const FLAGSHIP_OTHER_MODEL_RE = /(?:claude|gpt-[456]|gpt-4o|gemini-[234]|o[134](?:-|$))/i;

export function parseDeepSeekBalanceFromSummary(summary?: string): {
  currency: 'USD' | 'CNY';
  amount: number;
  usdEquiv: number;
  label: string;
} | null {
  const m = /余\s*([¥$￥])\s*(-?\d+(?:\.\d+)?)/.exec(summary || '');
  if (!m) return null;
  const sym = m[1];
  const amount = Number(m[2]);
  if (!Number.isFinite(amount)) return null;
  const currency: 'USD' | 'CNY' = sym === '$' ? 'USD' : 'CNY';
  const usdEquiv = currency === 'USD' ? amount : amount / 7.2;
  return {
    currency,
    amount,
    usdEquiv,
    label: `${currency === 'USD' ? '$' : '¥'}${amount}`,
  };
}

export function pickRealDeepSeekModelFromList(
  models: string[],
  preferred: 'deepseek-flash' | 'deepseek-v4-pro' = 'deepseek-flash',
): string {
  const valid = (models || [])
    .map((m) => String(m || '').trim())
    .filter((m) => Boolean(m) && !DS_TOY_MODEL_RE.test(m) && DS_REAL_MODEL_RE.test(m));
  if (valid.length === 0) return '';

  const patterns =
    preferred === 'deepseek-v4-pro'
      ? [
          /deepseek-v4(?:\.\d+)?-pro/i,
          /deepseek-reasoner/i,
          /deepseek-v4\.1-flash/i,
          /deepseek-v4-flash/i,
          /deepseek-flash/i,
          /deepseek-chat/i,
          /deepseek-v3/i,
        ]
      : [
          /deepseek-flash$/i,
          /deepseek-v4\.1-flash(?:-1017|-1214|-free|-tee)?$/i,
          /deepseek-v4\.1-flash/i,
          /deepseek-v4-flash/i,
          /deepseek-flash/i,
          /deepseek-chat/i,
          /deepseek-v3/i,
          /deepseek-v4(?:\.\d+)?-pro/i,
          /deepseek-reasoner/i,
        ];

  for (const re of patterns) {
    const hit = valid.find((m) => re.test(m));
    if (hit) return hit;
  }
  return valid[0];
}

function isPrivateOrLoopbackHost(rawHost: string): boolean {
  const h = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0' || h.endsWith('.local')) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

// Known toxic/non-standard relays that return HTTP 200 balance-error prose (bypassing New API auto-ban)
const BLOCKED_AUTO_POOL_RELAY_HOST_RE = /(?:^|\.)pollinations\.ai$/i;

export function isSelfOrPrivateRelayUrl(rawUrl: string, gatewayBaseUrl?: string): boolean {
  const clean = (rawUrl || '').trim();
  if (!clean) return true;
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    return true;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLoopbackHost(host)) return true;
  const gw = (gatewayBaseUrl || '').trim();
  if (gw) {
    try {
      const gwHost = new URL(gw).hostname.toLowerCase();
      if (gwHost && host === gwHost) return true;
    } catch {
      // ignore invalid gateway url
    }
  }
  return false;
}

export function assessDeepSeekFuelCredential(
  c: SupplyCredentialLike,
  opts?: DeepSeekFuelAssessOptions,
): DeepSeekFuelAssessment {
  const tier = (c.ai_tag?.tier || '').trim();
  if (tier !== 'paid') {
    return { eligible: false, reason: '非 paid 实测可用状态' };
  }
  const s = (c.secret || '').trim();
  const prefixed = extractPrefixedCredentialParts(s);
  if (
    c.kind === 'account' ||
    c.kind === 'llm_gateway' ||
    prefixed.prefix === 'gateway' ||
    c.kind === 'github_token' ||
    c.kind === 'slack_token' ||
    c.kind === 'aws_ak' ||
    c.kind === 'aws_bedrock_key' ||
    c.kind === 'vertex_sa_json' ||
    c.kind === 'vertex_api_key'
  ) {
    return { eligible: false, reason: '非可自动入池 Key 类型' };
  }

  const providerKey = inferSupplyProviderKey(c);
  const preferredModel = opts?.preferredModel === 'deepseek-v4-pro' ? 'deepseek-v4-pro' : 'deepseek-flash';
  const minUsd = typeof opts?.minBalanceUsd === 'number' && Number.isFinite(opts.minBalanceUsd) ? opts.minBalanceUsd : 2;
  const minCny = typeof opts?.minBalanceCny === 'number' && Number.isFinite(opts.minBalanceCny) ? opts.minBalanceCny : 15;

  if (providerKey === 'deepseek') {
    const effectiveUrl = (c.ai_tag?.base_url || prefixed.url || '').trim();
    if (effectiveUrl) {
      const h = safeHostFromUrl(effectiveUrl);
      if (h && h !== 'api.deepseek.com') {
        return { eligible: false, kind: 'official', reason: '非官方 api.deepseek.com 域名' };
      }
    }
    const bal = parseDeepSeekBalanceFromSummary(c.ai_tag?.summary);
    if (bal) {
      const below = bal.currency === 'USD' ? bal.amount < minUsd : bal.amount < minCny;
      if (below) {
        return {
          eligible: false,
          kind: 'official',
          balanceUsd: bal.usdEquiv,
          rawBalanceLabel: bal.label,
          hasFlagshipOther: false,
          reason: '余额低于入池阈值',
        };
      }
    }
    return {
      eligible: true,
      kind: 'official',
      matchedModel: preferredModel,
      balanceUsd: bal ? bal.usdEquiv : null,
      rawBalanceLabel: bal?.label,
      hasFlagshipOther: false,
    };
  }

  if (providerKey === 'sk') {
    return { eligible: false, reason: '中转站不支持自动入池，请前往中转/网关分组手动加入' };
  }

  return { eligible: false, reason: '非 DeepSeek 或通用中转分组' };
}

export function isDeepSeekFuelDisplayCandidate(
  c: SupplyCredentialLike,
  gatewayBaseUrl?: string,
): { match: boolean; kind?: DeepSeekFuelKind; matchedModel?: string } {
  const providerKey = inferSupplyProviderKey(c);
  if (providerKey === 'deepseek') {
    return { match: true, kind: 'official', matchedModel: 'deepseek-flash' };
  }
  const s = (c.secret || '').trim();
  const prefixed = extractPrefixedCredentialParts(s);
  if (providerKey === 'sk' && c.kind !== 'llm_gateway' && prefixed.prefix !== 'gateway') {
    const relayUrl = (c.ai_tag?.base_url || prefixed.url || (/^https?:\/\//i.test(c.domain || '') ? c.domain || '' : '')).trim();
    if (!relayUrl || isSelfOrPrivateRelayUrl(relayUrl, gatewayBaseUrl)) {
      return { match: false };
    }
    const models = c.ai_tag?.models_sample || [];
    const matchedModel = pickRealDeepSeekModelFromList(models, 'deepseek-flash');
    if (!matchedModel) return { match: false };
    const hasFlagshipOther = models.some((m) => FLAGSHIP_OTHER_MODEL_RE.test(m));
    return { match: true, kind: hasFlagshipOther ? 'flagship_relay' : 'ds_relay', matchedModel };
  }
  return { match: false };
}
