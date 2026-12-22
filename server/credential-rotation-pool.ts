import {
  assessDeepSeekFuelCredential,
  extractPrefixedCredentialParts,
  inferSupplyProviderKey,
  parseAwsCredential,
  parseAzureCredential,
  parseVertexCredential,
  type DeepSeekFuelAssessment,
  type SupplyCredentialLike,
  type SupplyProviderKey,
} from './credential-supply-format.js';
import type { FleetDB } from './db.js';
import { computeCredentialTagKey } from './phase3.js';
import {
  createNewApiChannel,
  deleteNewApiChannel,
  ensureNewApiGroupToken,
  ensureNewApiIsolatedGroup,
  hasNewApiAdminCredentials,
  listNewApiChannels,
  normalizeSub2ApiOrigin,
  testNewApiChannel,
  type NewApiChannelCreateInput,
  type NewApiChannelSummary,
} from './sub2api.js';
import type {
  AggregatedCredentialItem,
  CredentialRotationEntry,
  CredentialRotationPoolStatus,
  DeepSeekAutoPoolConfig,
  LLMTemplatePublic,
  RotationPoolFamily,
  Sub2ApiSecrets,
} from './types.js';

export const DEFAULT_ROTATION_POOL_GROUP = 'fleet-pool';
export const DEFAULT_ROTATION_POOL_TOKEN_NAME = 'artex-fleet-pool';

export interface RotationPoolFamilySpec {
  family: RotationPoolFamily;
  aliasModel: string;
  templateName: string;
  templatePriority: number;
  channelPriority: number;
}

export const ROTATION_POOL_FAMILY_SPECS: Record<RotationPoolFamily, RotationPoolFamilySpec> = {
  oai: {
    family: 'oai',
    aliasModel: 'pool-oai',
    templateName: 'new-api/pool-oai',
    templatePriority: 100,
    channelPriority: 100,
  },
  claude: {
    family: 'claude',
    aliasModel: 'pool-claude',
    templateName: 'new-api/pool-claude',
    templatePriority: 90,
    channelPriority: 100,
  },
  gemini: {
    family: 'gemini',
    aliasModel: 'pool-gemini',
    templateName: 'new-api/pool-gemini',
    templatePriority: 80,
    channelPriority: 100,
  },
};

export const ROTATION_POOL_TEMPLATE_ORDER = [
  ROTATION_POOL_FAMILY_SPECS.oai.templateName,
  ROTATION_POOL_FAMILY_SPECS.claude.templateName,
  ROTATION_POOL_FAMILY_SPECS.gemini.templateName,
] as const;

const MANAGED_POOL_TEMPLATE_NAMES = new Set<string>(ROTATION_POOL_TEMPLATE_ORDER);

const NON_CHAT_MODEL_RE =
  /(?:embedding|embed-|whisper|tts-|dall-e|moderation|rerank|realtime|transcribe|imagen|sora|veo|babbage|davinci|-audio-)/i;

const MODEL_PRIORITY_BY_FAMILY: Record<RotationPoolFamily, { patterns: RegExp[]; defaultModel: string }> = {
  oai: {
    patterns: [
      /gpt-5\.2/i,
      /gpt-5\.1/i,
      /gpt-5(?![a-z]|-mini|-nano)/i,
      /gpt-5-mini/i,
      /gpt-4\.1(?!-mini|-nano)/i,
      /gpt-4\.1-mini/i,
      /gpt-4o(?!-mini)/i,
      /\bo3\b/i,
      /\bo4-mini\b/i,
      /gpt-4o-mini/i,
    ],
    defaultModel: 'gpt-4o',
  },
  claude: {
    patterns: [
      /claude-(?:opus|sonnet)-4-5|claude-4\.5/i,
      /claude-sonnet-4|claude-4/i,
      /claude-opus-4/i,
      /claude-3-7-sonnet|claude-3\.7-sonnet/i,
      /claude-3-5-sonnet|claude-3\.5-sonnet/i,
      /claude-3-5-haiku/i,
    ],
    defaultModel: 'claude-sonnet-4-20250514',
  },
  gemini: {
    patterns: [/gemini-2\.5-pro/i, /gemini-2\.5-flash/i, /gemini-2\.0-flash/i, /gemini-1\.5-pro/i],
    defaultModel: 'gemini-2.5-pro',
  },
};

const OPENROUTER_PATTERNS = [
  /openai\/gpt-4\.1/i,
  /openai\/gpt-4o/i,
  /anthropic\/claude-sonnet-4/i,
  /deepseek\/deepseek-chat/i,
  /google\/gemini-2\.5-pro/i,
  ...MODEL_PRIORITY_BY_FAMILY.oai.patterns,
];

function stripApiSuffix(rawUrl: string): string {
  return (rawUrl || '')
    .trim()
    .replace(/\/chat\/completions\/?$/i, '')
    .replace(/\/anthropic\/v1\/messages\/?$/i, '')
    .replace(/\/v1\/messages\/?$/i, '')
    .replace(/\/v1\/?$/i, '')
    .replace(/\/+$/, '');
}

function safeOriginFromUrl(rawUrl: string): string {
  const s = (rawUrl || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.host}`;
  } catch {
    return stripApiSuffix(s);
  }
}

export function familyForProvider(provider: SupplyProviderKey): RotationPoolFamily {
  if (provider === 'ant' || provider === 'azure_claude' || provider === 'aws') return 'claude';
  if (provider === 'gemini' || provider === 'vertex') return 'gemini';
  return 'oai';
}

export function pickBestChatModel(
  provider: SupplyProviderKey,
  modelsSample?: string[],
  overrideModel?: string,
  familyOverride?: RotationPoolFamily,
): string {
  const manual = (overrideModel || '').trim();
  if (manual) return manual;

  const chatCands = (modelsSample || [])
    .map((m) => String(m || '').trim())
    .filter((m) => Boolean(m) && !NON_CHAT_MODEL_RE.test(m));

  const fam = familyOverride || familyForProvider(provider);
  const patterns =
    provider === 'or'
      ? OPENROUTER_PATTERNS
      : provider === 'deepseek'
        ? [/deepseek-v4-pro/i, /deepseek-reasoner/i, /deepseek-chat/i, /deepseek-flash/i, /deepseek/i]
        : provider === 'zhipu'
          ? [/glm-4-plus/i, /glm-4-air/i, /glm-4/i]
          : provider === 'moonshot'
            ? [/moonshot-v1-128k/i, /kimi-/i, /moonshot-v1-32k/i]
            : MODEL_PRIORITY_BY_FAMILY[fam].patterns;

  for (const re of patterns) {
    const hit = chatCands.find((m) => re.test(m));
    if (hit) return hit;
  }
  if (chatCands.length > 0) return chatCands[0];

  if (provider === 'or') return 'openai/gpt-4.1';
  if (provider === 'deepseek') return 'deepseek-chat';
  if (provider === 'zhipu') return 'glm-4-plus';
  if (provider === 'moonshot') return 'moonshot-v1-128k';
  return MODEL_PRIORITY_BY_FAMILY[fam].defaultModel;
}

export interface PlannedRotationChannel {
  credKeyHash: string;
  providerGroup: SupplyProviderKey;
  poolFamily: RotationPoolFamily;
  aliasModel: string;
  upstreamModel: string;
  channelInput: NewApiChannelCreateInput;
}

export function planCredentialChannelSpec(
  cred: SupplyCredentialLike & { cred_key_hash?: string },
  opts?: {
    group?: string;
    pool_family?: RotationPoolFamily;
    upstream_model?: string;
    priority?: number;
    extra_alias_models?: string[];
  },
): PlannedRotationChannel {
  if (cred.ai_tag?.tier === 'mock') {
    throw new Error('假 Key / Mock 凭据不可加入轮转池');
  }
  const secretRaw = (cred.secret || '').trim();
  if (!secretRaw) {
    throw new Error('凭据密钥为空，无法接入 New API');
  }

  if (cred.kind === 'aws_ak' || /^(?:AKIA|ASIA)(?:[0-9A-Z]{16})?(?:\||$)/i.test(secretRaw)) {
    const aws = parseAwsCredential(cred);
    if (aws.subtype === 'asia') {
      throw new Error('AWS 临时会话凭据 (ASIA) 不支持长期入池，跳过');
    }
    if (aws.subtype !== 'akia' || !aws.secretKey || aws.secretKey.length < 16) {
      throw new Error('独立 AKIA 缺少 SecretAccessKey，无法接入 AWS Bedrock');
    }
    const tier = cred.ai_tag?.tier;
    if (tier !== 'paid' && tier !== 'low_tier') {
      throw new Error('AWS AKIA+SK 需先实测可调用 Bedrock（paid/low_tier）才可接入轮转池');
    }
  }

  const group = (opts?.group || DEFAULT_ROTATION_POOL_GROUP).trim() || DEFAULT_ROTATION_POOL_GROUP;
  const providerGroup = inferSupplyProviderKey(cred);
  const credKeyHash =
    (cred.cred_key_hash || '').trim() ||
    computeCredentialTagKey({ secret: cred.secret, domain: cred.domain, username: cred.username });

  let defaultFamily: RotationPoolFamily = familyForProvider(providerGroup);
  let type = 1;
  let key = secretRaw;
  let baseUrl = '';
  let other = '';

  const tagBaseUrl = (cred.ai_tag?.base_url || '').trim();
  const domainUrl = (cred.domain || '').trim();

  if (providerGroup === 'oai') {
    type = 1;
    defaultFamily = 'oai';
    if (tagBaseUrl && !/api\.openai\.com/i.test(tagBaseUrl)) {
      baseUrl = stripApiSuffix(tagBaseUrl);
    }
  } else if (providerGroup === 'azure_oai') {
    const az = parseAzureCredential(cred);
    const chosenUrl = az.formUrl || az.verifiedUrl || az.rawUrl;
    if (!az.apiKey || !chosenUrl) {
      throw new Error('Azure OpenAI 凭据缺少有效 Endpoint 或 Key');
    }
    type = 3;
    defaultFamily = 'oai';
    key = az.apiKey;
    baseUrl = safeOriginFromUrl(chosenUrl);
    other = az.apiVersion || '2024-12-01-preview';
  } else if (providerGroup === 'or') {
    type = 20;
    defaultFamily = 'oai';
  } else if (providerGroup === 'ant') {
    type = 14;
    defaultFamily = 'claude';
  } else if (providerGroup === 'azure_claude') {
    const az = parseAzureCredential(cred);
    const chosenUrl = az.claudeFormUrl || az.verifiedUrl || az.rawUrl;
    if (!az.apiKey || !chosenUrl) {
      throw new Error('Azure Claude 凭据缺少有效 Endpoint 或 Key');
    }
    type = 14;
    defaultFamily = 'claude';
    key = az.apiKey;
    baseUrl = chosenUrl.replace(/\/v1\/messages\/?$/i, '').replace(/\/+$/, '');
  } else if (providerGroup === 'aws') {
    const aws = parseAwsCredential(cred);
    if (aws.subtype === 'asia') {
      throw new Error('AWS 临时会话凭据 (ASIA) 不支持长期入池，跳过');
    }
    if (aws.subtype === 'akia') {
      if (!aws.secretKey) {
        throw new Error('独立 AKIA 缺少 SecretAccessKey，无法接入 AWS Bedrock');
      }
      type = 33;
      defaultFamily = 'claude';
      key = `${aws.accessKey}|${aws.secretKey}|${aws.region || 'us-east-1'}`;
      other = aws.region || 'us-east-1';
    } else if (aws.subtype === 'absk' && aws.formSupported) {
      type = 33;
      defaultFamily = 'claude';
      key = `${aws.accessKey}|${aws.region || 'us-east-1'}`;
      other = aws.region || 'us-east-1';
    } else if (aws.accessKey.startsWith('AKIA') && !aws.secretKey) {
      throw new Error('独立 AKIA 缺少 SecretAccessKey，无法接入 AWS Bedrock');
    } else {
      throw new Error('无法识别或残缺的 AWS Bedrock 凭据格式');
    }
  } else if (providerGroup === 'gemini') {
    type = 24;
    defaultFamily = 'gemini';
  } else if (providerGroup === 'vertex') {
    const vx = parseVertexCredential(cred);
    if (vx.subtype === 'adc_json') {
      if (!vx.valid) {
        throw new Error('Vertex Service Account JSON 缺少 project_id / client_email / private_key');
      }
      type = 41;
      defaultFamily = 'gemini';
      key = vx.compactJson;
      other = 'us-central1';
    } else if (vx.subtype === 'api_key' && vx.valid) {
      type = 41;
      defaultFamily = 'gemini';
      key = vx.apiKey;
      other = 'global';
    } else {
      throw new Error('无法识别的 Vertex AI 凭据格式');
    }
  } else if (providerGroup === 'deepseek') {
    const prefixed = extractPrefixedCredentialParts(secretRaw);
    type = 1;
    defaultFamily = 'oai';
    key = prefixed.prefix ? prefixed.rawKey : secretRaw;
    baseUrl = stripApiSuffix(tagBaseUrl || prefixed.url || 'https://api.deepseek.com/v1').replace(
      /\/anthropic$/i,
      '',
    );
  } else if (providerGroup === 'zhipu') {
    const prefixed = extractPrefixedCredentialParts(secretRaw);
    type = 16;
    defaultFamily = 'oai';
    key = prefixed.prefix ? prefixed.rawKey : secretRaw;
  } else if (providerGroup === 'moonshot') {
    const prefixed = extractPrefixedCredentialParts(secretRaw);
    type = 25;
    defaultFamily = 'oai';
    key = prefixed.prefix ? prefixed.rawKey : secretRaw;
  } else {
    // Generic sk / relay / gateway / other_ai / other
    const prefixed = extractPrefixedCredentialParts(secretRaw);
    let rawRelayBase = '';
    if (prefixed.prefix === 'relay' || prefixed.prefix === 'token') {
      rawRelayBase = prefixed.url || tagBaseUrl;
      key = prefixed.rawKey;
    } else if (prefixed.prefix === 'gateway') {
      rawRelayBase = prefixed.url;
      key = prefixed.rawKey || 'no-auth';
    } else {
      rawRelayBase = tagBaseUrl || (/^https?:\/\//i.test(domainUrl) ? domainUrl : '');
    }
    if (!/^https?:\/\//i.test(rawRelayBase)) {
      throw new Error('通用/未知厂商凭据缺少可用 http(s) 接口地址 (base_url)，暂不可入 New API');
    }
    baseUrl = stripApiSuffix(rawRelayBase);
    type = 1;
    defaultFamily = key.startsWith('sk-ant-') ? 'claude' : 'oai';
  }

  const poolFamily: RotationPoolFamily = opts?.pool_family || defaultFamily;
  const spec = ROTATION_POOL_FAMILY_SPECS[poolFamily];
  const upstreamModel = pickBestChatModel(providerGroup, cred.ai_tag?.models_sample, opts?.upstream_model, poolFamily);
  const aliasModel = spec.aliasModel;
  const extraAliases = (opts?.extra_alias_models || []).map((m) => m.trim()).filter(Boolean);
  const allAliases = Array.from(new Set([aliasModel, ...extraAliases]));
  const models = Array.from(new Set([...allAliases, upstreamModel])).join(',');
  const mappingObj: Record<string, string> = {};
  for (const a of allAliases) {
    if (a !== upstreamModel) mappingObj[a] = upstreamModel;
  }
  const modelMapping = Object.keys(mappingObj).length > 0 ? JSON.stringify(mappingObj) : '';
  const channelName = `artex-${poolFamily}-${credKeyHash.slice(0, 8)}`;
  const channelPriority =
    typeof opts?.priority === 'number' && Number.isFinite(opts.priority)
      ? Math.round(opts.priority)
      : spec.channelPriority;

  return {
    credKeyHash,
    providerGroup,
    poolFamily,
    aliasModel,
    upstreamModel,
    channelInput: {
      name: channelName,
      type,
      key,
      base_url: baseUrl,
      models,
      group,
      model_mapping: modelMapping,
      priority: channelPriority,
      weight: 1,
      auto_ban: 1,
      other,
      tag: 'artex-pool',
      test_model: upstreamModel,
    },
  };
}

export function computeDeepSeekFuelPriority(
  assessment: DeepSeekFuelAssessment,
  cfg: DeepSeekAutoPoolConfig,
): number {
  if (assessment.kind === 'ds_relay' || assessment.kind === 'flagship_relay') {
    return 120;
  }
  if (assessment.kind === 'official') {
    const lbl = assessment.rawBalanceLabel || '';
    if (lbl.startsWith('¥') || lbl.startsWith('￥')) {
      const cnyVal = Number(lbl.slice(1));
      if (Number.isFinite(cnyVal) && cnyVal > cfg.high_balance_cny) return 100;
    } else if (
      typeof assessment.balanceUsd === 'number' &&
      Number.isFinite(assessment.balanceUsd) &&
      assessment.balanceUsd > cfg.high_balance_usd
    ) {
      return 100;
    }
    return 110;
  }
  return 100;
}

export interface RotationGatewayOps {
  hasAdminCredentials(secrets: Sub2ApiSecrets): boolean;
  ensureIsolatedGroup(secrets: Sub2ApiSecrets, groupName: string, description?: string): Promise<{ ensured: boolean; warning?: string }>;
  ensureGroupToken(secrets: Sub2ApiSecrets, groupName: string, tokenName: string): Promise<{ key_id: string; raw_key: string; created: boolean }>;
  listChannels(secrets: Sub2ApiSecrets): Promise<NewApiChannelSummary[]>;
  createChannel(secrets: Sub2ApiSecrets, input: NewApiChannelCreateInput): Promise<{ id: number; name: string; status: number }>;
  testChannel(secrets: Sub2ApiSecrets, channelId: number, model?: string): Promise<{ ok: boolean; latency_ms?: number; error?: string }>;
  deleteChannel(secrets: Sub2ApiSecrets, channelId: number): Promise<{ deleted: boolean; warning?: string }>;
}

export const DEFAULT_ROTATION_GATEWAY_OPS: RotationGatewayOps = {
  hasAdminCredentials: hasNewApiAdminCredentials,
  ensureIsolatedGroup: ensureNewApiIsolatedGroup,
  ensureGroupToken: ensureNewApiGroupToken,
  listChannels: listNewApiChannels,
  createChannel: createNewApiChannel,
  testChannel: testNewApiChannel,
  deleteChannel: deleteNewApiChannel,
};

function arraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

function findFallbackTemplate(allTemplates: LLMTemplatePublic[]): LLMTemplatePublic | null {
  const nonPool = allTemplates.filter((t) => !MANAGED_POOL_TEMPLATE_NAMES.has(t.name));
  if (nonPool.length === 0) return null;
  return (
    nonPool.find((t) => t.is_default) ||
    nonPool.find((t) => /deepseek/i.test(t.name) || /deepseek/i.test(t.model)) ||
    nonPool[0]
  );
}

/**
 * Keeps high-priority `new-api/pool-*` LLM templates and `task_templates` failover chains
 * in sync with active rotation entries, WITHOUT touching any running tasks on child nodes.
 */
export function syncRotationPoolTemplatesAndTaskChains(
  db: FleetDB,
  gatewayOrigin?: string,
  poolToken?: string,
  group = DEFAULT_ROTATION_POOL_GROUP,
): { templates: LLMTemplatePublic[] } {
  const entries = db.listCredentialRotationEntries();
  const activeByFamily = new Map<RotationPoolFamily, CredentialRotationEntry[]>();
  for (const fam of ['oai', 'claude', 'gemini'] as const) activeByFamily.set(fam, []);
  for (const e of entries) {
    if (e.status === 'active') {
      activeByFamily.get(e.pool_family)?.push(e);
    }
  }

  const allBefore = db.listLLMTemplates();
  const managedIdsBefore = new Set<string>(
    allBefore.filter((t) => MANAGED_POOL_TEMPLATE_NAMES.has(t.name)).map((t) => t.id),
  );
  const existingByName = new Map(allBefore.map((t) => [t.name, t]));
  const fallbackTemplate = findFallbackTemplate(allBefore);

  const normalizedOrigin = gatewayOrigin?.trim() ? normalizeSub2ApiOrigin(gatewayOrigin) : '';
  const effectiveToken = (poolToken || '').trim() || db.getRotationPoolToken(group);

  const activeChainIds: string[] = [];
  const activeTemplateByFamily = new Map<RotationPoolFamily, LLMTemplatePublic>();

  for (const fam of ['oai', 'claude', 'gemini'] as const) {
    const spec = ROTATION_POOL_FAMILY_SPECS[fam];
    const activeItems = activeByFamily.get(fam) || [];
    const existing = existingByName.get(spec.templateName);

    if (activeItems.length > 0) {
      if (normalizedOrigin && effectiveToken) {
        const upserted = db.upsertLLMTemplateByName({
          name: spec.templateName,
          format: 'openai',
          base_url: `${normalizedOrigin}/v1`,
          proxy: '',
          model: spec.aliasModel,
          api_key: effectiveToken,
          is_default: false,
          priority: spec.templatePriority,
          streaming: true,
          context_window_k: 200,
          max_tokens: 0,
        });
        activeChainIds.push(upserted.template.id);
        activeTemplateByFamily.set(fam, upserted.template);
      } else if (existing) {
        const updated = db.updateLLMTemplate(existing.id, {
          priority: spec.templatePriority,
          is_default: false,
          ...(effectiveToken ? { api_key: effectiveToken } : {}),
          ...(normalizedOrigin ? { base_url: `${normalizedOrigin}/v1` } : {}),
        });
        const kept = updated || existing;
        activeChainIds.push(kept.id);
        activeTemplateByFamily.set(fam, kept);
      }
    } else if (existing) {
      db.deleteLLMTemplate(existing.id);
    }
  }

  for (const e of entries) {
    const nextTplId = e.status === 'active' ? activeTemplateByFamily.get(e.pool_family)?.id || e.llm_template_id : '';
    if (nextTplId !== e.llm_template_id) {
      db.upsertCredentialRotationEntry({ ...e, llm_template_id: nextTplId });
    }
  }

  const allManagedIds = new Set<string>([
    ...managedIdsBefore,
    ...Array.from(activeTemplateByFamily.values()).map((t) => t.id),
  ]);

  const taskTemplates = db.listTaskTemplates();
  for (const tpl of taskTemplates) {
    const hadManaged = tpl.llm_template_ids.some((id) => allManagedIds.has(id));
    const preservedNonPool = tpl.llm_template_ids.filter((id) => !allManagedIds.has(id));
    let nextIds: string[];
    let nextRotate: boolean;

    if (activeChainIds.length > 0) {
      const tail = [...preservedNonPool];
      if (tail.length === 0 && fallbackTemplate) {
        tail.push(fallbackTemplate.id);
      }
      nextIds = Array.from(new Set([...activeChainIds, ...tail]));
      nextRotate = nextIds.length > 1 ? true : tpl.llm_rotate;
    } else {
      nextIds =
        preservedNonPool.length > 0
          ? preservedNonPool
          : hadManaged && fallbackTemplate
            ? [fallbackTemplate.id]
            : [];
      nextRotate = nextIds.length > 1 ? tpl.llm_rotate : false;
    }

    if (!arraysEqual(tpl.llm_template_ids, nextIds) || tpl.llm_rotate !== nextRotate) {
      db.updateTaskTemplate(tpl.id, {
        llm_template_ids: nextIds,
        llm_rotate: nextRotate,
      });
    }
  }

  const afterManaged = db
    .listLLMTemplates()
    .filter((t) => MANAGED_POOL_TEMPLATE_NAMES.has(t.name))
    .sort((a, b) => b.priority - a.priority);
  return { templates: afterManaged };
}

export function getCredentialRotationPoolState(
  db: FleetDB,
  group = DEFAULT_ROTATION_POOL_GROUP,
): CredentialRotationPoolStatus {
  const secrets = db.getSub2ApiSecrets();
  const entries = db.listCredentialRotationEntries();
  const templates = db
    .listLLMTemplates()
    .filter((t) => MANAGED_POOL_TEMPLATE_NAMES.has(t.name))
    .sort((a, b) => b.priority - a.priority)
    .map((t) => ({ id: t.id, name: t.name, model: t.model, priority: t.priority }));

  const byFamily: Record<RotationPoolFamily, number> = { oai: 0, claude: 0, gemini: 0 };
  let active = 0;
  let disabled = 0;
  for (const e of entries) {
    if (e.status === 'active') {
      active++;
      byFamily[e.pool_family] = (byFamily[e.pool_family] || 0) + 1;
    } else {
      disabled++;
    }
  }

  return {
    group,
    gateway_configured: Boolean(secrets.base_url.trim()),
    gateway_base_url: secrets.base_url.trim(),
    gateway_type: secrets.gateway_type || 'auto',
    admin_auth_ready: Boolean(secrets.base_url.trim()) && hasNewApiAdminCredentials(secrets),
    entries,
    summary: {
      total: entries.length,
      active,
      disabled,
      by_family: byFamily,
    },
    templates,
    auto_pool_config: db.getDeepSeekAutoPoolConfig(),
    opt_out_count: db.getRotationAutoOptOutHashes().size,
  };
}

export async function addCredentialsToRotationPool(
  db: FleetDB,
  input: {
    items: Array<
      SupplyCredentialLike & {
        cred_key_hash?: string;
        pool_family?: RotationPoolFamily;
        upstream_model?: string;
        group?: string;
        priority?: number;
        extra_alias_models?: string[];
      }
    >;
    group?: string;
    is_auto?: boolean;
  },
  ops: RotationGatewayOps = DEFAULT_ROTATION_GATEWAY_OPS,
): Promise<{
  added: CredentialRotationEntry[];
  skipped: Array<{ cred_key_hash: string; reason: string }>;
  failed: Array<{ cred_key_hash: string; error: string }>;
  warnings: string[];
  status: CredentialRotationPoolStatus;
}> {
  const tokenGroup = (input.group || DEFAULT_ROTATION_POOL_GROUP).trim() || DEFAULT_ROTATION_POOL_GROUP;
  const items = Array.isArray(input.items) ? input.items : [];
  if (items.length === 0) {
    throw new Error('请至少选择一条凭据加入轮转池');
  }

  const secrets = db.getSub2ApiSecrets();
  if (!secrets.base_url.trim()) {
    throw new Error('NEW_API_GATEWAY_NOT_CONFIGURED: 尚未配置 New API 网关地址，请前往「节点与模型 → 网关接入」配置');
  }
  if (!ops.hasAdminCredentials(secrets)) {
    throw new Error(
      'NEW_API_ADMIN_AUTH_REQUIRED: 尚未配置 New API 管理员鉴权（System Access Token 或管理员账号密码），请前往「节点与模型 → 网关接入」配置',
    );
  }
  if (secrets.gateway_type === 'sub2api') {
    throw new Error('当前网关类型为 Sub2API，凭据池直供轮转需要 New API / One API 管理接口');
  }

  const origin = normalizeSub2ApiOrigin(secrets.base_url);
  const warnings: string[] = [];

  const groupsToEnsure = new Set<string>();
  const addGroupTokens = (raw: string | undefined) => {
    for (const g of String(raw || '').split(',')) {
      const clean = g.trim();
      if (clean && clean !== 'default') groupsToEnsure.add(clean);
    }
  };
  addGroupTokens(tokenGroup);
  for (const it of items) {
    if (it.group) addGroupTokens(it.group);
  }
  for (const grp of groupsToEnsure) {
    const grpRes = await ops.ensureIsolatedGroup(secrets, grp);
    if (!grpRes.ensured && grpRes.warning) {
      warnings.push(`分组预设提示 (${grp}): ${grpRes.warning}`);
    }
  }

  const tokRes = await ops.ensureGroupToken(secrets, tokenGroup, DEFAULT_ROTATION_POOL_TOKEN_NAME);
  if (tokRes.raw_key) {
    db.setRotationPoolToken(tokRes.raw_key, tokenGroup);
  }

  const existingChannels = await ops.listChannels(secrets);
  const channelsById = new Map(existingChannels.map((ch) => [ch.id, ch]));
  const activeChannelByName = new Map(
    existingChannels.filter((ch) => ch.status === 1).map((ch) => [ch.name, ch]),
  );
  const existingEntries = db.getCredentialRotationEntriesMap();

  const added: CredentialRotationEntry[] = [];
  const skipped: Array<{ cred_key_hash: string; reason: string }> = [];
  const failed: Array<{ cred_key_hash: string; error: string }> = [];
  const clearOptOutHashes: string[] = [];

  for (const item of items) {
    const itemGroup = (item.group || tokenGroup).trim() || tokenGroup;
    let plan: PlannedRotationChannel;
    try {
      plan = planCredentialChannelSpec(item, {
        group: itemGroup,
        pool_family: item.pool_family,
        upstream_model: item.upstream_model,
        priority: item.priority,
        extra_alias_models: item.extra_alias_models,
      });
    } catch (err) {
      const hash =
        (item.cred_key_hash || '').trim() ||
        computeCredentialTagKey({ secret: item.secret || '', domain: item.domain, username: item.username });
      failed.push({ cred_key_hash: hash, error: err instanceof Error ? err.message : String(err) });
      continue;
    }

    const prevEntry = existingEntries.get(plan.credKeyHash);
    if (
      prevEntry &&
      prevEntry.status === 'active' &&
      prevEntry.new_api_channel_id > 0 &&
      channelsById.get(prevEntry.new_api_channel_id)?.status === 1
    ) {
      skipped.push({ cred_key_hash: plan.credKeyHash, reason: `已在轮转池中 (#${prevEntry.new_api_channel_id})` });
      continue;
    }

    const matchedRemote = activeChannelByName.get(plan.channelInput.name);
    let channelId = matchedRemote?.id || 0;
    try {
      if (channelId <= 0) {
        const created = await ops.createChannel(secrets, plan.channelInput);
        channelId = created.id;
        const testRes = await ops.testChannel(secrets, channelId, plan.upstreamModel);
        if (!testRes.ok) {
          await ops.deleteChannel(secrets, channelId).catch(() => undefined);
          const errText = testRes.error || '未知错误';
          if (
            input.is_auto &&
            /(?:401|402|403|404|503|insufficient|balance|invalid|model_not_found|no\s+available\s+channel|disabled|unauthorized)/i.test(
              errText,
            )
          ) {
            db.addRotationAutoOptOutHashes([plan.credKeyHash]);
          }
          failed.push({
            cred_key_hash: plan.credKeyHash,
            error: `New API 渠道连通测试失败: ${errText}`,
          });
          continue;
        }
      }
      const ts = new Date().toISOString();
      const saved = db.upsertCredentialRotationEntry({
        cred_key_hash: plan.credKeyHash,
        provider_group: plan.providerGroup,
        pool_family: plan.poolFamily,
        alias_model: plan.aliasModel,
        upstream_model: plan.upstreamModel,
        new_api_group: itemGroup,
        new_api_channel_id: channelId,
        new_api_channel_name: plan.channelInput.name,
        llm_template_id: '',
        status: 'active',
        last_error: '',
        added_at: prevEntry?.added_at || ts,
        updated_at: ts,
      });
      if (!input.is_auto) {
        clearOptOutHashes.push(plan.credKeyHash);
      }
      added.push(saved);
    } catch (err) {
      failed.push({ cred_key_hash: plan.credKeyHash, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (clearOptOutHashes.length > 0) {
    db.removeRotationAutoOptOutHashes(clearOptOutHashes);
  }

  syncRotationPoolTemplatesAndTaskChains(db, origin, tokRes.raw_key, tokenGroup);

  // Re-read added items so returned entries contain updated llm_template_id
  const updatedMap = db.getCredentialRotationEntriesMap();
  const refreshedAdded = added.map((e) => updatedMap.get(e.cred_key_hash) || e);

  return {
    added: refreshedAdded,
    skipped,
    failed,
    warnings,
    status: getCredentialRotationPoolState(db, tokenGroup),
  };
}

export async function removeCredentialsFromRotationPool(
  db: FleetDB,
  input: {
    cred_key_hashes?: string[];
    items?: Array<Pick<SupplyCredentialLike, 'secret' | 'domain' | 'username'> & { cred_key_hash?: string }>;
    group?: string;
    force_local?: boolean;
    record_opt_out?: boolean;
  },
  ops: RotationGatewayOps = DEFAULT_ROTATION_GATEWAY_OPS,
): Promise<{
  removed: number;
  failed: Array<{ cred_key_hash: string; channel_id: number; reason: string }>;
  warnings: string[];
  status: CredentialRotationPoolStatus;
}> {
  const group = (input.group || DEFAULT_ROTATION_POOL_GROUP).trim() || DEFAULT_ROTATION_POOL_GROUP;
  const shouldOptOut = input.record_opt_out !== false;
  const hashSet = new Set<string>();
  for (const h of input.cred_key_hashes || []) {
    if (String(h || '').trim()) hashSet.add(String(h).trim());
  }
  for (const it of input.items || []) {
    const h =
      (it.cred_key_hash || '').trim() ||
      computeCredentialTagKey({ secret: it.secret || '', domain: it.domain, username: it.username });
    if (h) hashSet.add(h);
  }
  if (hashSet.size === 0) {
    throw new Error('请指定要移出轮转池的凭据');
  }

  const secrets = db.getSub2ApiSecrets();
  const canCallGateway = Boolean(secrets.base_url.trim()) && ops.hasAdminCredentials(secrets);
  const existingMap = db.getCredentialRotationEntriesMap();
  const warnings: string[] = [];
  const failed: Array<{ cred_key_hash: string; channel_id: number; reason: string }> = [];
  const removedHashes: string[] = [];
  let removed = 0;

  for (const h of hashSet) {
    const entry = existingMap.get(h);
    if (!entry) continue;
    if (entry.new_api_channel_id > 0 && canCallGateway) {
      const delRes = await ops.deleteChannel(secrets, entry.new_api_channel_id);
      if (!delRes.deleted) {
        const reason = delRes.warning || '远端网关未确认删除';
        warnings.push(`删除 New API 渠道 #${entry.new_api_channel_id} 失败（已保留本地记录便于重试）: ${reason}`);
        failed.push({ cred_key_hash: h, channel_id: entry.new_api_channel_id, reason });
        if (!input.force_local) {
          continue;
        }
      }
    }
    if (db.deleteCredentialRotationEntry(h)) {
      removed++;
      removedHashes.push(h);
    }
  }

  if (shouldOptOut && removedHashes.length > 0) {
    db.addRotationAutoOptOutHashes(removedHashes);
  }

  const origin = secrets.base_url.trim() ? normalizeSub2ApiOrigin(secrets.base_url) : undefined;
  syncRotationPoolTemplatesAndTaskChains(db, origin, undefined, group);

  return {
    removed,
    failed,
    warnings,
    status: getCredentialRotationPoolState(db, group),
  };
}

function parseChannelStatusReason(otherInfo?: string): string {
  const raw = (otherInfo || '').trim();
  if (!raw) return '';
  try {
    const obj = JSON.parse(raw) as { status_reason?: unknown };
    if (obj && typeof obj.status_reason === 'string') return obj.status_reason;
  } catch {
    // plain text
  }
  return raw;
}

const FLAGSHIP_OTHER_MODEL_CHECK_RE = /(?:claude|gpt-[456]|gpt-4o|gemini-[234]|o[134](?:-|$))/i;
const MODEL_ONLY_EXHAUST_RE =
  /(?:503|no\s+available\s+channel|model_not_found|model\s+not\s+found|unsupported\s+model|does\s+not\s+exist)/i;
const ACCOUNT_EXHAUST_RE =
  /(?:401|402|insufficient|balance|quota|invalid_api_key|disabled|banned|expired|unauthorized|欠费|余额)/i;

export async function syncCredentialRotationPoolFromGateway(
  db: FleetDB,
  ops: RotationGatewayOps = DEFAULT_ROTATION_GATEWAY_OPS,
  group = DEFAULT_ROTATION_POOL_GROUP,
  opts?: {
    activeCredentialsByHash?: Map<string, AggregatedCredentialItem>;
    cleanupExhausted?: boolean;
  },
): Promise<{
  synced: number;
  active: number;
  disabled: number;
  deleted: number;
  cleaned_exhausted: number;
  invalidated: number;
  archived: number;
  status: CredentialRotationPoolStatus;
}> {
  const secrets = db.getSub2ApiSecrets();
  if (!secrets.base_url.trim()) {
    throw new Error('NEW_API_GATEWAY_NOT_CONFIGURED: 尚未配置 New API 网关地址');
  }
  if (!ops.hasAdminCredentials(secrets)) {
    throw new Error(
      'NEW_API_ADMIN_AUTH_REQUIRED: 尚未配置 New API 管理员鉴权（System Access Token 或管理员账号密码），请前往「节点与模型 → 网关接入」配置',
    );
  }

  const origin = normalizeSub2ApiOrigin(secrets.base_url);
  const channels = await ops.listChannels(secrets);
  const byId = new Map(channels.map((ch) => [ch.id, ch]));
  const entries = db.listCredentialRotationEntries();
  const shouldCleanup = opts?.cleanupExhausted ?? db.getDeepSeekAutoPoolConfig().auto_cleanup_exhausted;
  const autoArchiveInvalid = db.getCredentialAutoArchiveInvalid();
  const ts = new Date().toISOString();

  let active = 0;
  let disabled = 0;
  let deleted = 0;
  let cleanedExhausted = 0;
  let invalidated = 0;
  let archived = 0;
  let fallbackSavedByHash: Map<string, AggregatedCredentialItem> | null = null;

  const findCredentialByHash = (hash: string): AggregatedCredentialItem | undefined => {
    const fromActive = opts?.activeCredentialsByHash?.get(hash);
    if (fromActive) return fromActive;
    if (!fallbackSavedByHash) {
      fallbackSavedByHash = new Map();
      for (const it of [...db.listPreservedCredentials(), ...db.listManualCredentials()]) {
        fallbackSavedByHash.set(computeCredentialTagKey(it), it);
      }
    }
    return fallbackSavedByHash.get(hash);
  };

  for (const e of entries) {
    const ch = e.new_api_channel_id > 0 ? byId.get(e.new_api_channel_id) : undefined;
    if (!ch) {
      deleted++;
      db.upsertCredentialRotationEntry({
        ...e,
        status: 'deleted',
        last_error: '渠道已在 New API 中被删除',
        updated_at: ts,
      });
    } else if (ch.status !== 1) {
      const isAutoBanned = ch.status === 3;
      if (shouldCleanup && isAutoBanned) {
        const delRes = await ops.deleteChannel(secrets, ch.id);
        if (delRes.deleted) {
          db.deleteCredentialRotationEntry(e.cred_key_hash);
          db.addRotationAutoOptOutHashes([e.cred_key_hash]);
          cleanedExhausted++;
        } else {
          disabled++;
          db.upsertCredentialRotationEntry({
            ...e,
            status: 'disabled',
            last_error: `自动删渠道失败: ${delRes.warning || '未知错误'}`,
            updated_at: ts,
          });
          continue;
        }
        const statusReason = parseChannelStatusReason(ch.other_info);
        const existingTag = db.getCredentialAiTagsMap().get(e.cred_key_hash);
        const hasFlagshipOther = (existingTag?.models_sample || []).some((m) =>
          FLAGSHIP_OTHER_MODEL_CHECK_RE.test(m),
        );
        const isModelOnlyErr =
          MODEL_ONLY_EXHAUST_RE.test(statusReason) && !ACCOUNT_EXHAUST_RE.test(statusReason);
        if (!(hasFlagshipOther && isModelOnlyErr)) {
          const updatedTagRec = {
            cred_key_hash: e.cred_key_hash,
            tier: 'invalid' as const,
            sub_provider: existingTag?.sub_provider || (e.provider_group === 'deepseek' ? 'DeepSeek' : '通用/中转'),
            base_url: existingTag?.base_url || ch.base_url || '',
            summary: '轮转池已耗尽/失效(已清渠道)',
            context_hash: existingTag?.context_hash || '',
            model_used: 'rotation:exhausted',
            updated_at: ts,
          };
          db.upsertCredentialAiTags([updatedTagRec]);
          invalidated++;
          if (autoArchiveInvalid) {
            const credObj = findCredentialByHash(e.cred_key_hash);
            if (credObj) {
              db.dismissCredentials([{ ...credObj, ai_tag: updatedTagRec }]);
              archived++;
            }
          }
        }
      } else {
        disabled++;
        db.upsertCredentialRotationEntry({
          ...e,
          status: 'disabled',
          last_error: 'New API 渠道已禁用或自动熔断',
          updated_at: ts,
        });
      }
    } else {
      active++;
      if (e.status !== 'active' || e.last_error) {
        db.upsertCredentialRotationEntry({
          ...e,
          status: 'active',
          last_error: '',
          updated_at: ts,
        });
      }
    }
  }

  if (cleanedExhausted > 0) {
    try {
      db.addLog({
        level: 'info',
        category: 'sub2api',
        title: `轮转池耗尽自动清理完成：删除死渠道 ${cleanedExhausted} 个`,
        detail: `本地标失效 ${invalidated} 条 · 自动归档 ${archived} 条 · 当前活跃 ${active} 个`,
      });
    } catch {
      // ignore closed db
    }
  }

  syncRotationPoolTemplatesAndTaskChains(db, origin, undefined, group);

  return {
    synced: entries.length,
    active,
    disabled,
    deleted,
    cleaned_exhausted: cleanedExhausted,
    invalidated,
    archived,
    status: getCredentialRotationPoolState(db, group),
  };
}

export async function autoEnlistDeepSeekFuelToRotationPool(
  db: FleetDB,
  credentials: SupplyCredentialLike[],
  opts?: { maxPerRun?: number; ignoreEnabled?: boolean },
  ops: RotationGatewayOps = DEFAULT_ROTATION_GATEWAY_OPS,
): Promise<{
  added: CredentialRotationEntry[];
  skipped: Array<{ cred_key_hash: string; reason: string }>;
  failed: Array<{ cred_key_hash: string; error: string }>;
  warnings: string[];
  status: CredentialRotationPoolStatus;
}> {
  const cfg = db.getDeepSeekAutoPoolConfig();
  const emptyRes = () => ({
    added: [] as CredentialRotationEntry[],
    skipped: [] as Array<{ cred_key_hash: string; reason: string }>,
    failed: [] as Array<{ cred_key_hash: string; error: string }>,
    warnings: [] as string[],
    status: getCredentialRotationPoolState(db),
  });
  if (!opts?.ignoreEnabled && !cfg.enabled) {
    return emptyRes();
  }
  const secrets = db.getSub2ApiSecrets();
  if (!secrets.base_url.trim() || !ops.hasAdminCredentials(secrets) || secrets.gateway_type === 'sub2api') {
    return emptyRes();
  }

  const dismissedSet = db.getDismissedCredentialHashes();
  const optOutSet = db.getRotationAutoOptOutHashes();
  const rotMap = db.getCredentialRotationEntriesMap();
  const maxPerRun = Math.max(1, Math.min(50, opts?.maxPerRun ?? 15));

  const seenHashes = new Set<string>();
  const candidates: Array<{
    item: SupplyCredentialLike;
    hash: string;
    priority: number;
    matchedModel: string;
  }> = [];

  for (const c of credentials) {
    const hash = computeCredentialTagKey({ secret: c.secret || '', domain: c.domain, username: c.username });
    if (!hash || seenHashes.has(hash)) continue;
    seenHashes.add(hash);
    if (dismissedSet.has(hash) || optOutSet.has(hash)) continue;
    const prev = rotMap.get(hash);
    if (prev && prev.status === 'active' && prev.new_api_channel_id > 0) continue;

    const assess = assessDeepSeekFuelCredential(c, {
      gatewayBaseUrl: secrets.base_url,
      includeDsRelays: false,
      includeFlagshipRelays: false,
      minBalanceUsd: cfg.min_balance_usd,
      minBalanceCny: cfg.min_balance_cny,
      preferredModel: cfg.preferred_model,
    });
    if (!assess.eligible || !assess.matchedModel) continue;

    candidates.push({
      item: c,
      hash,
      priority: computeDeepSeekFuelPriority(assess, cfg),
      matchedModel: assess.matchedModel,
    });
  }

  if (candidates.length === 0) {
    return emptyRes();
  }

  candidates.sort((a, b) => b.priority - a.priority);
  const batch = candidates.slice(0, maxPerRun);

  const res = await addCredentialsToRotationPool(
    db,
    {
      is_auto: true,
      items: batch.map((c) => ({
        ...c.item,
        cred_key_hash: c.hash,
        group: cfg.target_groups,
        pool_family: 'oai' as const,
        upstream_model: c.matchedModel,
        priority: c.priority,
        extra_alias_models: ['deepseek-v4.1-flash'],
      })),
    },
    ops,
  );

  if (res.added.length > 0) {
    try {
      db.addLog({
        level: 'info',
        category: 'sub2api',
        title: `官方 DeepSeek 自动入池 ${res.added.length} 条`,
        detail: `分组=${cfg.target_groups} · 目标=${cfg.preferred_model} · 跳过=${res.skipped.length} · 失败=${res.failed.length}`,
      });
    } catch {
      // ignore closed db
    }
  }

  return res;
}
