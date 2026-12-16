import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { cloneDefaultCredentialProbeTargetModels, type FleetDB } from './db.js';
import { buildAccountStaticTagMeta, isAccountPoolCredential } from './account-pool-format.js';
import { computeCredentialTagKey, isDeterministicMockCredential } from './phase3.js';
import {
  createProbeBatchContext,
  getCredentialProbeOriginKey,
  isProbeableCredential,
  isSafePublicProbeUrl,
  probeCredentialLive,
  resolveCredentialProviderBypassKey,
  validateBypassedCredentialStatically,
  type CredentialProbeOptions,
  type CredentialProbeResult,
  type ProbeBatchContext,
} from './credential-prober.js';
import type { EgressProxyBridge } from './egress-proxy-bridge.js';
import type { ProbeEgressRouter } from './probe-egress-router.js';
import { callRemoteProbeServiceBatch, ProbeServiceUnavailableError } from './probe-service-client.js';
import { normalizeSub2ApiOrigin } from './sub2api.js';
import type {
  AggregatedCredentialItem,
  CredentialAiClassifyStatus,
  CredentialAiTagRecord,
  CredentialAiTagSummary,
  CredentialAiTier,
} from './types.js';

export type CredentialLlmChatFn = (
  systemPrompt: string,
  userPrompt: string,
  modelUsed: string,
) => Promise<string | null>;

export type CredentialProbeFn = (
  item: AggregatedCredentialItem,
  opts?: CredentialProbeOptions,
) => Promise<CredentialProbeResult>;

export type CredentialClassifyMode = 'all' | 'probe_only' | 'ai_only';

export interface TargetedCredentialClassifyResult {
  processed: number;
  classified: number;
  probed: number;
  tier_counts: Record<CredentialAiTier, number>;
  results: Array<{
    cred_key_hash: string;
    tier: CredentialAiTier;
    summary: string;
    sub_provider: string;
    model_used: string;
  }>;
}

const VALID_TIERS = new Set<CredentialAiTier>(['paid', 'free', 'invalid', 'mock', 'unverified']);

function buildSecretShapeHint(secret: string): string {
  const s = (secret || '').trim();
  if (!s) return '(empty)';
  if (s.startsWith('{') && s.includes('service_account')) {
    try {
      const obj = JSON.parse(s) as { project_id?: string; client_email?: string };
      return `vertex-sa(project=${obj.project_id || '?'}, email=${obj.client_email || '?'})`;
    } catch {
      return `vertex-sa(len=${s.length})`;
    }
  }
  if (/^gateway\|https?:\/\//i.test(s)) {
    const [, url = ''] = s.split('|');
    return `keyless-gateway(${url})`;
  }
  if (/^relay\|https?:\/\//i.test(s)) {
    const [, url = '', key = ''] = s.split('|');
    const maskedKey = key.length > 10 ? `${key.slice(0, 5)}...${key.slice(-4)}` : '***';
    return `custom-relay(${url} | ${maskedKey})`;
  }
  if (/^token\|[^|]+\|/.test(s)) {
    const [, host = '', tok = ''] = s.split('|');
    const maskedTok = tok.length > 10 ? `${tok.slice(0, 6)}...${tok.slice(-4)}` : '***';
    return `token(${host} | ${maskedTok})`;
  }
  if (/^https?:\/\/[^|]+\|[^|]+/.test(s)) {
    const [res = '', key = '', ver = ''] = s.split('|');
    const maskedKey = key.length > 10 ? `${key.slice(0, 4)}...${key.slice(-4)}` : '***';
    return `azure(${res} | ${maskedKey} | ${ver || '2025-01-04-preview'})`;
  }
  if (/^(?:AKIA|ASIA|ABSK)[A-Za-z0-9+/=_-]+\|/.test(s)) {
    const [ak = '', _sk = '', reg = ''] = s.split('|');
    return `aws(${ak.slice(0, 8)}...${ak.slice(-4)} | has_secret | ${reg || 'us-east-1'})`;
  }
  if (s.length <= 12) return `${s.slice(0, 3)}*** (len=${s.length})`;
  if (s.length <= 24) return `${s.slice(0, 6)}...${s.slice(-4)} (len=${s.length})`;
  return `${s.slice(0, 14)}...${s.slice(-4)} (len=${s.length})`;
}

function extractBaseUrlDeterministic(snippet: string): string {
  if (!snippet) return '';
  const m =
    /(?:BASE_URL|API_BASE|API_URL|ENDPOINT|GATEWAY|base_url|baseURL|apiUrl|apiBase|openai_api_base)\s*(?:\\?["'`])?\s*[:=]\s*(?:\\?["'`])?(https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]+)/i.exec(
      snippet,
    ) ||
    /(https?:\/\/[A-Za-z0-9.-]+(?::\d+)?\/v1(?:\/)?)(?=[\s'"`),;\\]|$)/i.exec(snippet);
  if (!m?.[1]) return '';
  const url = m[1].replace(/[.,;'"`)\]]+$/, '');
  if (/api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|openrouter\.ai|api\.groq\.com/i.test(url)) {
    return '';
  }
  return url.slice(0, 160);
}

function defaultSubProvider(c: AggregatedCredentialItem): string {
  switch (c.provider_group || c.kind) {
    case 'oai':
    case 'openai_key':
      return 'OpenAI';
    case 'azure':
    case 'azure_openai_key':
      return 'Azure OpenAI';
    case 'ant':
    case 'anthropic_key':
      return 'Anthropic';
    case 'aws':
    case 'aws_ak':
    case 'aws_bedrock_key':
      return 'AWS Bedrock';
    case 'gemini':
    case 'gemini_key':
      return 'Gemini';
    case 'vertex':
    case 'vertex_sa_json':
    case 'vertex_api_key':
      return 'Vertex AI';
    case 'or':
    case 'openrouter_key':
      return 'OpenRouter';
    case 'zhipu':
    case 'zhipu_key':
      return 'Zhipu';
    case 'moonshot':
      return 'Moonshot';
    case 'groq':
    case 'groq_key':
      return 'Groq';
    case 'github_token':
      return 'GitHub';
    case 'slack_token':
      return 'Slack';
    case 'llm_gateway':
      return '免密网关';
    case 'relay_api_key':
      return '自定义网关';
    case 'platform_token':
      return '平台令牌';
    case 'account':
      return '站点账号';
    default:
      return '通用/中转';
  }
}

function parseJsonArrayFromLlm(raw: string): Array<Record<string, unknown>> | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const tryParse = (str: string): Array<Record<string, unknown>> | null => {
    try {
      const val = JSON.parse(str) as unknown;
      if (Array.isArray(val)) return val as Array<Record<string, unknown>>;
      if (val && typeof val === 'object' && Array.isArray((val as { items?: unknown }).items)) {
        return (val as { items: Array<Record<string, unknown>> }).items;
      }
      return null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(cleaned);
  if (direct) return direct;
  const firstBracket = cleaned.indexOf('[');
  const lastBracket = cleaned.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    return tryParse(cleaned.slice(firstBracket, lastBracket + 1));
  }
  return null;
}

const CLASSIFIER_SYSTEM_PROMPT = `你是 ArtexFleet 安全资产管理面板的凭据语义归类引擎。
你的任务是根据每条凭据的「前缀格式提示 (shape)」、「来源域名/账号」以及「从子 Agent 会话中截取的脱敏上下文片段 (context)」，客观准确地输出 JSON 数组分类结果。
注意：context 中当前待判定的目标凭据已被标记为 <<TARGET_KEY>>（或其首尾掩码），相邻出现的其它凭据已被替换为 <OTHER_KEY>；请严格只根据针对 <<TARGET_KEY>> 的描述做判定，切勿把 <OTHER_KEY> 的状态张冠李戴！

严格分类准则（严禁无依据臆测）：
1. tier（核心价值等级，仅限以下 5 个枚举值之一）：
   - "paid"：上下文中明确已验证可用且有付费额度/余额（如 Paid Tier 1~5、充值余额 > 0、is_free_tier=false、实测付费高阶模型正常响应、或明确标注有效付费 Key / 登录成功的正式高权限账号）。
   - "free"：上下文中表明属于免费套餐或零余额受限状态（如 Free Tier、is_free_tier=true、免费试用层、429 insufficient_quota / credit balance too low / 余额为 0 / 欠费限流、或 AIza 仅限 Google Maps/Firebase 未开通大模型 API）。
   - "invalid"：上下文中已明确验证失效（如 401 Unauthorized、invalid_api_key、revoked、disabled、key not found、账号封禁或密码错误）。
   - "mock"：上下文或格式表明属于单元测试桩、示例文档占位符、假数据。
   - "unverified"：仅从配置文件（.env / JSON / 数据库 / 源码）提取出凭据，上下文中没有任何实测死活、额度或套餐结论。拿不准时必须标为 "unverified"！
2. sub_provider（10字内精炼归属名）：
   - 对已知厂商写标准名（如 "OpenAI", "Azure OpenAI", "Azure Claude", "Anthropic", "Gemini", "OpenRouter", "Zhipu", "Moonshot", "Groq"）；
   - 对 sk 通用/中转或其它凭据，根据上下文识别真实平台（如 "DeepSeek", "Moonshot", "Zhipu", "SiliconFlow", "DashScope", "NewAPI中转", "OneAPI中转", "LiteLLM网关", "Google Maps", "GitHub", "AWS", "后台账号" 等，未知则写 "通用中转"）。
3. base_url：若该凭据搭配了非官方自建中转站/网关接口地址（如 https://xxx/v1），从上下文提取完整 URL；若为官方默认接口或上下文未提及则填 ""。
4. summary：16字以内的极简中文判据摘要（如 "Tier3付费可用"、"Free层/零余额429"、"401已吊销失效"、"仅.env提取待验"、"仅Maps权限非Gemini"）。

仅输出合法 JSON 数组（不要任何 Markdown 代码块以外的解释文字），格式如下：
[{"idx":0,"tier":"paid","sub_provider":"OpenAI","base_url":"","summary":"Tier3实测可用"}]`;

function scrubOtherSecretsFromContext(context: string, targetSecret: string): string {
  if (!context) return '';
  let out = targetSecret ? context.split(targetSecret).join('<<TARGET_KEY>>') : context;
  // Redact any other neighboring API keys/tokens in the same .env or sentence as <OTHER_KEY>
  out = out.replace(
    /\b(?:sk-[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|AQ\.Ab8[A-Za-z0-9_-]{30,}|ABSK[A-Za-z0-9+/=_-]{32,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
    '<OTHER_KEY>',
  );
  return out;
}

export class CredentialClassifierManager {
  private running = false;
  private processed = 0;
  private total = 0;
  private classified = 0;
  private probed = 0;
  private currentMode: CredentialClassifyMode = 'all';
  private lastRunAt = '';
  private lastError = '';
  private preferredEndpointId = '';
  private activePromise: Promise<{ processed: number; classified: number; probed: number }> | null = null;
  private readonly activeProbeFn: CredentialProbeFn | null;
  private readonly autoRetryCooldown = new Map<string, number>();
  private readonly sameOriginJitterRangeMs: [number, number];
  private readonly egressRouter: ProbeEgressRouter | null;
  private readonly egressProxyBridge: EgressProxyBridge | null;
  private readonly probeServiceUrl: string;
  private readonly probeServiceToken: string;
  private lastProbeEngine: 'remote_service' | 'remote_fallback' | 'builtin' = 'builtin';
  private lastRemoteWarnAtMs = 0;

  constructor(
    private readonly db: FleetDB,
    private readonly llmChat?: CredentialLlmChatFn,
    probeFn?: CredentialProbeFn | null,
    opts?: {
      sameOriginJitterRangeMs?: [number, number];
      egressRouter?: ProbeEgressRouter | null;
      egressProxyBridge?: EgressProxyBridge | null;
      probeServiceUrl?: string;
      probeServiceToken?: string;
    },
  ) {
    // Production default (no custom llmChat mock injected) enables live active probing out of the box;
    // unit tests passing only llmChat stay offline unless they also inject probeFn.
    this.activeProbeFn = probeFn !== undefined ? probeFn : llmChat ? null : probeCredentialLive;
    this.sameOriginJitterRangeMs = opts?.sameOriginJitterRangeMs ?? (probeFn !== undefined ? [0, 0] : [200, 450]);
    this.egressRouter = opts?.egressRouter ?? null;
    this.egressProxyBridge = opts?.egressProxyBridge ?? null;
    this.probeServiceUrl = (opts?.probeServiceUrl || '').trim().replace(/\/+$/, '');
    this.probeServiceToken = (opts?.probeServiceToken || '').trim();
    this.lastProbeEngine = this.probeServiceUrl ? 'remote_service' : 'builtin';
  }

  resolveLlmCandidates(
    modelOverride?: string,
  ): Array<{ id: string; name: string; baseUrl: string; apiKey: string; model: string; isAnthropic: boolean }> {
    const out: Array<{ id: string; name: string; baseUrl: string; apiKey: string; model: string; isAnthropic: boolean }> =
      [];
    const seen = new Set<string>();
    const tpls = this.db.listLLMTemplates();

    // Order: preferred healthy endpoint -> explicit model match -> is_default -> remaining templates
    const ordered = [...tpls].sort((a, b) => {
      const score = (x: typeof a) => {
        if (this.preferredEndpointId && x.id === this.preferredEndpointId) return 0;
        if (modelOverride && x.model.toLowerCase() === modelOverride.toLowerCase()) return 1;
        if (x.is_default) return 2;
        return 3;
      };
      return score(a) - score(b);
    });

    for (const t of ordered) {
      const full = this.db.getLLMTemplate(t.id);
      if (!full || !full.base_url || !full.api_key) continue;
      const cleanBase = full.base_url.replace(/\/+$/, '');
      const isAnthropic = full.format === 'anthropic' || /\/anthropic(?:\/|$)/i.test(cleanBase);
      const dedup = `${cleanBase}|${full.model}|${full.api_key.slice(-6)}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      out.push({
        id: full.id,
        name: full.name,
        baseUrl: cleanBase,
        apiKey: full.api_key,
        model: modelOverride || full.model,
        isAnthropic,
      });
    }

    const sub = this.db.getSub2ApiSecrets();
    if (sub.base_url && sub.base_url.trim() && (sub.client_api_key || sub.admin_api_key)) {
      try {
        const origin = normalizeSub2ApiOrigin(sub.base_url);
        const apiKey = sub.client_api_key || sub.admin_api_key;
        const dedup = `${origin}/v1|${modelOverride || 'deepseek-v4.1-flash'}|${apiKey.slice(-6)}`;
        if (origin && !seen.has(dedup)) {
          out.push({
            id: '__sub2api__',
            name: 'NewAPI',
            baseUrl: `${origin}/v1`,
            apiKey,
            model: modelOverride || 'deepseek-v4.1-flash',
            isAnthropic: false,
          });
        }
      } catch {
        // ignore invalid sub2api url
      }
    }

    return out;
  }

  resolveLlmEndpoint(modelOverride?: string): { baseUrl: string; apiKey: string; model: string } | null {
    const first = this.resolveLlmCandidates(modelOverride)[0];
    return first ? { baseUrl: first.baseUrl, apiKey: first.apiKey, model: first.model } : null;
  }

  hasLlmConfigured(): boolean {
    return Boolean(this.llmChat || this.resolveLlmEndpoint());
  }

  hasActiveProber(): boolean {
    return Boolean(this.activeProbeFn);
  }

  canProcess(mode: CredentialClassifyMode = 'all'): boolean {
    if (mode === 'probe_only') return this.hasActiveProber();
    if (mode === 'ai_only') return this.hasLlmConfigured();
    return this.hasActiveProber() || this.hasLlmConfigured();
  }

  computeContextHash(item: AggregatedCredentialItem): string {
    const payload = `${item.kind}|${item.domain}|${item.username}|${item.note}|${item.context_snippet || ''}`;
    return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
  }

  needsClassification(
    item: AggregatedCredentialItem,
    existing: CredentialAiTagRecord | undefined,
    force = false,
    mode: CredentialClassifyMode = 'all',
    skipProvidersSet?: ReadonlySet<string>,
  ): boolean {
    if (isDeterministicMockCredential(item.secret)) {
      return existing?.tier !== 'mock';
    }
    if (isAccountPoolCredential(item)) {
      // Account-pool OAuth credentials are NEVER auto-probed externally (prevents RT rotation invalidation).
      // Only enqueue once when untagged to record 0-network static metadata.
      return !existing;
    }
    const effectiveSkipSet = skipProvidersSet ?? new Set(this.db.getCredentialProbeSkipProviders());
    const bypassKey = mode !== 'ai_only' ? resolveCredentialProviderBypassKey(item) : null;
    if (bypassKey && effectiveSkipSet.has(bypassKey)) {
      // Only untagged brand-new items need 0-network static intake; already-tagged items
      // (paid/free/invalid/probe:bypass_stealth/etc.) must NOT be re-queued or overwritten.
      return !existing;
    }
    if (force) return true;
    if (!existing) return true;
    // Re-evaluate previously unverified credentials if active prober hasn't probed them yet
    // (or if previously bypassed by zero-touch policy and now unchecked),
    // or if richer session context arrived later.
    if (existing.tier === 'unverified') {
      if (
        mode !== 'ai_only' &&
        this.activeProbeFn &&
        isProbeableCredential(item) &&
        (!existing.model_used?.startsWith('probe:') || existing.model_used === 'probe:bypass_stealth')
      ) {
        return true;
      }
      const curCtxHash = this.computeContextHash(item);
      if (existing.context_hash && existing.context_hash !== curCtxHash) {
        return true;
      }
    }
    return false;
  }

  isItemDeferredByActiveTask(item: AggregatedCredentialItem, activeTaskKeys: ReadonlySet<string>): boolean {
    if (activeTaskKeys.size === 0) return false;
    const sources = Array.isArray(item.sources) ? item.sources : [];
    if (sources.length === 0) return false;
    // Defer only when ALL sources of this credential belong to currently active (running/paused/queued) tasks.
    // As soon as any task referencing this credential finishes (done/failed/stopped) or it's manually imported, probe immediately.
    return sources.every((s) => {
      const nid = String(s.node_id || '').trim();
      const tid = String(s.task_id || '').trim();
      if (!nid || !tid) return false;
      return activeTaskKeys.has(`${nid}:${tid}`);
    });
  }

  annotateCredentials(items: AggregatedCredentialItem[]): {
    items: AggregatedCredentialItem[];
    pendingCount: number;
    deferredRunningCount: number;
  } {
    const tagMap = this.db.getCredentialAiTagsMap();
    const skipProvidersSet = new Set(this.db.getCredentialProbeSkipProviders());
    const deferRunning = this.db.getCredentialProbeAutoTiming() === 'after_task_done';
    const activeTaskKeys = deferRunning ? this.db.getActiveTaskKeySet() : new Set<string>();
    let pendingCount = 0;
    let deferredRunningCount = 0;
    const enriched = items.map((c) => {
      const keyHash = computeCredentialTagKey(c);
      const hit = tagMap.get(keyHash);
      // Hard rule override FIRST: deterministic mock/test keys can never stay mislabeled as paid/unverified
      if (isDeterministicMockCredential(c.secret)) {
        return {
          ...c,
          ai_tag: {
            tier: 'mock' as const,
            sub_provider: defaultSubProvider(c),
            base_url: '',
            summary: '测试桩/占位假Key',
            model_used: 'rule',
            updated_at: hit?.updated_at,
          },
        };
      }
      if (this.needsClassification(c, hit, false, 'all', skipProvidersSet)) {
        pendingCount++;
        if (deferRunning && this.isItemDeferredByActiveTask(c, activeTaskKeys)) {
          deferredRunningCount++;
        }
      }
      if (hit) {
        const tag: CredentialAiTagSummary = {
          tier: hit.tier,
          sub_provider: hit.sub_provider,
          base_url: hit.base_url,
          summary: hit.summary,
          model_used: hit.model_used,
          updated_at: hit.updated_at,
          ...(hit.models_sample && hit.models_sample.length > 0 ? { models_sample: hit.models_sample } : {}),
          ...(hit.rate_limit_tpm && hit.rate_limit_tpm > 0 ? { rate_limit_tpm: hit.rate_limit_tpm } : {}),
          ...(hit.rate_limit_rpm && hit.rate_limit_rpm > 0 ? { rate_limit_rpm: hit.rate_limit_rpm } : {}),
          ...(hit.credits_bonus_status ? { credits_bonus_status: hit.credits_bonus_status } : {}),
        };
        return { ...c, ai_tag: tag };
      }
      return c;
    });
    return { items: enriched, pendingCount, deferredRunningCount };
  }

  getStatus(pendingCount = 0, deferredRunningCount = 0): CredentialAiClassifyStatus {
    const distributedEgress = this.db.getCredentialProbeDistributedEgress();
    const skipPaidOnBulk = this.db.getCredentialProbeSkipPaidOnBulk();
    const skipProbeProviders = this.db.getCredentialProbeSkipProviders();
    const autoProbeTiming = this.db.getCredentialProbeAutoTiming();
    const targetProbeModels = this.db.getCredentialProbeTargetModels();
    const egressNodesAvailable = this.egressRouter ? this.egressRouter.getAvailableNodeCount() : 0;
    return {
      running: this.running,
      processed: this.processed,
      total: this.total,
      classified: this.classified,
      probed: this.probed,
      pending_unclassified: pendingCount,
      deferred_running_count: deferredRunningCount,
      auto_enabled: this.db.getCredentialAiAutoEnabled(),
      auto_probe_timing: autoProbeTiming,
      zero_cost_only: this.db.getCredentialProbeZeroCostOnly(),
      distributed_egress: distributedEgress,
      skip_paid_on_bulk: skipPaidOnBulk,
      skip_probe_providers: skipProbeProviders,
      target_probe_models: targetProbeModels,
      default_target_probe_models: cloneDefaultCredentialProbeTargetModels(),
      egress_nodes_available: egressNodesAvailable,
      egress_mode: distributedEgress && egressNodesAvailable > 0 ? 'child_nodes' : 'local_direct',
      probe_service_configured: Boolean(this.probeServiceUrl),
      probe_engine: this.lastProbeEngine,
      mode: this.currentMode,
      last_run_at: this.lastRunAt,
      last_error: this.lastError,
    };
  }

  maybeAutoClassify(items: AggregatedCredentialItem[]): void {
    if (this.running || !this.db.getCredentialAiAutoEnabled() || !this.canProcess('all')) {
      return;
    }
    const now = Date.now();
    const tagMap = this.db.getCredentialAiTagsMap();
    const skipProvidersSet = new Set(this.db.getCredentialProbeSkipProviders());
    const deferRunning = this.db.getCredentialProbeAutoTiming() === 'after_task_done';
    const activeTaskKeys = deferRunning ? this.db.getActiveTaskKeySet() : new Set<string>();
    const eligible = items.filter((c) => {
      const keyHash = computeCredentialTagKey(c);
      const hit = tagMap.get(keyHash);
      if (!this.needsClassification(c, hit, false, 'all', skipProvidersSet)) return false;
      // Under Scheme B ('after_task_done'), still allow zero-network deterministic mock tagging immediately,
      // but defer live probing / AI classification for credentials that ONLY come from active running tasks.
      if (deferRunning && !isDeterministicMockCredential(c.secret) && this.isItemDeferredByActiveTask(c, activeTaskKeys)) {
        return false;
      }
      const cdKey = `${keyHash}:${this.computeContextHash(c)}`;
      const until = this.autoRetryCooldown.get(cdKey) ?? 0;
      return until <= now;
    });
    if (eligible.length === 0) return;
    void this.classifyCredentials(eligible, { force: false, mode: 'all', applySkipProviders: true }).catch(() => {});
  }

  async classifyCredentials(
    items: AggregatedCredentialItem[],
    opts?: {
      force?: boolean;
      modelOverride?: string;
      mode?: CredentialClassifyMode;
      zeroCostOnly?: boolean;
      deepAudit?: boolean;
      skipPaid?: boolean;
      applySkipProviders?: boolean;
    },
  ): Promise<{ processed: number; classified: number; probed: number }> {
    if (this.activePromise) {
      return this.activePromise;
    }
    const force = Boolean(opts?.force);
    if (force) {
      this.autoRetryCooldown.clear();
    }
    const mode: CredentialClassifyMode = opts?.mode || 'all';
    const zeroCostOnly =
      opts?.zeroCostOnly !== undefined ? Boolean(opts.zeroCostOnly) : this.db.getCredentialProbeZeroCostOnly();
    const skipPaid = Boolean(opts?.skipPaid);
    const applySkipProviders = opts?.applySkipProviders !== false;
    const skipProvidersSet = applySkipProviders ? new Set(this.db.getCredentialProbeSkipProviders()) : new Set<string>();
    const tagMap = this.db.getCredentialAiTagsMap();
    const candidates = items.filter((c) => {
      const existing = tagMap.get(computeCredentialTagKey(c));
      if (skipPaid && existing?.tier === 'paid' && String(existing.model_used || '').startsWith('probe:')) {
        return false;
      }
      return this.needsClassification(c, existing, force, mode, skipProvidersSet);
    });
    if (candidates.length === 0) {
      return { processed: 0, classified: 0, probed: 0 };
    }

    const canProbe = mode !== 'ai_only' && Boolean(this.activeProbeFn);
    const canAi = mode !== 'probe_only' && this.hasLlmConfigured();
    if (!canProbe && !canAi) {
      this.lastError = '尚未配置可用的管理面板预设 LLM 模型';
      throw new Error(this.lastError);
    }

    this.running = true;
    this.processed = 0;
    this.total = candidates.length;
    this.classified = 0;
    this.probed = 0;
    this.currentMode = mode;
    this.lastError = '';

    let runPromise: Promise<{ processed: number; classified: number; probed: number }>;
    runPromise = (async () => {
      try {
        const res = await this.runClassificationPipeline(candidates, {
          mode,
          zeroCostOnly,
          deepAudit: opts?.deepAudit,
          modelOverride: opts?.modelOverride,
          trackGlobalProgress: true,
          applySkipProviders,
          skipProvidersSet,
        });
        this.lastRunAt = new Date().toISOString();
        return res;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      }
    })().finally(() => {
      this.running = false;
      if (this.activePromise === runPromise) {
        this.activePromise = null;
      }
    });

    this.activePromise = runPromise;
    return runPromise;
  }

  async classifyTargetedCredentials(
    items: AggregatedCredentialItem[],
    opts?: {
      force?: boolean;
      modelOverride?: string;
      mode?: CredentialClassifyMode;
      zeroCostOnly?: boolean;
      deepAudit?: boolean;
    },
  ): Promise<TargetedCredentialClassifyResult> {
    const force = opts?.force !== false;
    const mode: CredentialClassifyMode = opts?.mode || 'all';
    const zeroCostOnly =
      opts?.zeroCostOnly !== undefined ? Boolean(opts.zeroCostOnly) : this.db.getCredentialProbeZeroCostOnly();
    if (force) {
      for (const item of items) {
        const keyPrefix = `${computeCredentialTagKey(item)}:`;
        for (const cdKey of Array.from(this.autoRetryCooldown.keys())) {
          if (cdKey.startsWith(keyPrefix)) {
            this.autoRetryCooldown.delete(cdKey);
          }
        }
      }
    }
    const emptySkipSet = new Set<string>();
    const tagMap = this.db.getCredentialAiTagsMap();
    const candidates = items.filter((c) =>
      this.needsClassification(c, tagMap.get(computeCredentialTagKey(c)), force, mode, emptySkipSet),
    );
    const emptyCounts: Record<CredentialAiTier, number> = {
      paid: 0,
      free: 0,
      invalid: 0,
      mock: 0,
      unverified: 0,
    };
    if (candidates.length === 0) {
      return {
        processed: 0,
        classified: 0,
        probed: 0,
        tier_counts: emptyCounts,
        results: [],
      };
    }

    const canProbe = mode !== 'ai_only' && Boolean(this.activeProbeFn);
    const canAi = mode !== 'probe_only' && this.hasLlmConfigured();
    if (!canProbe && !canAi) {
      throw new Error('尚未配置可用的管理面板预设 LLM 模型');
    }

    const stats = await this.runClassificationPipeline(candidates, {
      mode,
      zeroCostOnly,
      deepAudit: opts?.deepAudit,
      modelOverride: opts?.modelOverride,
      trackGlobalProgress: false,
      applySkipProviders: false,
    });

    const finalTagMap = this.db.getCredentialAiTagsMap();
    const tierCounts: Record<CredentialAiTier, number> = {
      paid: 0,
      free: 0,
      invalid: 0,
      mock: 0,
      unverified: 0,
    };
    const results: TargetedCredentialClassifyResult['results'] = candidates.map((item) => {
      const credKeyHash = computeCredentialTagKey(item);
      const rec = finalTagMap.get(credKeyHash);
      const tier: CredentialAiTier = rec?.tier && VALID_TIERS.has(rec.tier) ? rec.tier : 'unverified';
      tierCounts[tier] += 1;
      return {
        cred_key_hash: credKeyHash,
        tier,
        summary: rec?.summary || '',
        sub_provider: rec?.sub_provider || defaultSubProvider(item),
        model_used: rec?.model_used || '',
      };
    });

    return {
      processed: stats.processed,
      classified: stats.classified,
      probed: stats.probed,
      tier_counts: tierCounts,
      results,
    };
  }

  private async runClassificationPipeline(
    candidates: AggregatedCredentialItem[],
    opts: {
      mode: CredentialClassifyMode;
      zeroCostOnly: boolean;
      deepAudit?: boolean;
      modelOverride?: string;
      trackGlobalProgress: boolean;
      applySkipProviders?: boolean;
      skipProvidersSet?: ReadonlySet<string>;
    },
  ): Promise<{ processed: number; classified: number; probed: number }> {
    const { mode, zeroCostOnly, deepAudit, modelOverride, trackGlobalProgress } = opts;
    const skipSet = opts.applySkipProviders
      ? opts.skipProvidersSet ?? new Set(this.db.getCredentialProbeSkipProviders())
      : null;
    const canProbe = mode !== 'ai_only' && Boolean(this.activeProbeFn);
    const canAi = mode !== 'probe_only' && this.hasLlmConfigured();
    const ep = canAi ? this.resolveLlmEndpoint(modelOverride) : null;
    const modelName = ep?.model || modelOverride || 'fleet-llm';
    const tagMap = this.db.getCredentialAiTagsMap();
    const distributedEgress = Boolean(
      this.egressRouter &&
        this.db.getCredentialProbeDistributedEgress() &&
        this.egressRouter.getAvailableNodeCount() > 0,
    );
    const resolveHttpRequest = (affinityKey: string) =>
      distributedEgress ? this.egressRouter!.createHttpRequestForKey(affinityKey) : undefined;

    let localProcessed = 0;
    let localClassified = 0;
    let localProbed = 0;

    const ts = new Date().toISOString();
    const immediateRecords: CredentialAiTagRecord[] = [];
    const probeQueue: AggregatedCredentialItem[] = [];
    const llmQueue: AggregatedCredentialItem[] = [];
    const probeAttemptedKeys = new Set<string>();
    const officialRejectedSkKeys = new Set<string>();

    for (const item of candidates) {
      if (isDeterministicMockCredential(item.secret)) {
        immediateRecords.push({
          cred_key_hash: computeCredentialTagKey(item),
          tier: 'mock',
          sub_provider: defaultSubProvider(item),
          base_url: '',
          summary: '测试桩/占位假Key',
          context_hash: this.computeContextHash(item),
          model_used: 'rule',
          updated_at: ts,
        });
      } else if (isAccountPoolCredential(item)) {
        const keyHash = computeCredentialTagKey(item);
        const existingTag = tagMap.get(keyHash);
        const staticMeta = buildAccountStaticTagMeta(item);
        const keepManual = existingTag?.model_used === 'manual:user';
        immediateRecords.push({
          cred_key_hash: keyHash,
          tier: keepManual
            ? existingTag.tier
            : existingTag?.tier && existingTag.tier !== 'unverified'
              ? existingTag.tier
              : 'unverified',
          sub_provider: staticMeta.sub_provider,
          base_url: staticMeta.base_url || existingTag?.base_url || '',
          summary: keepManual && existingTag?.summary ? existingTag.summary : staticMeta.summary,
          context_hash: this.computeContextHash(item),
          model_used: keepManual ? 'manual:user' : 'probe:account_manual_only',
          updated_at: ts,
        });
      } else {
        const bypassKey = skipSet && mode !== 'ai_only' ? resolveCredentialProviderBypassKey(item) : null;
        if (bypassKey && skipSet!.has(bypassKey)) {
          const staticRes = validateBypassedCredentialStatically(item, bypassKey);
          immediateRecords.push({
            cred_key_hash: computeCredentialTagKey(item),
            tier: staticRes.tier,
            sub_provider: staticRes.sub_provider || defaultSubProvider(item),
            base_url: staticRes.base_url,
            summary: staticRes.summary.slice(0, 72),
            context_hash: this.computeContextHash(item),
            model_used: staticRes.model_used,
            updated_at: ts,
          });
        } else if (canProbe && isProbeableCredential(item)) {
          probeQueue.push(item);
        } else if (canAi) {
          llmQueue.push(item);
        } else {
          localProcessed += 1;
          if (trackGlobalProgress) this.processed += 1;
        }
      }
    }

    if (immediateRecords.length > 0) {
      this.db.upsertCredentialAiTags(immediateRecords);
      localProcessed += immediateRecords.length;
      localClassified += immediateRecords.length;
      if (trackGlobalProgress) {
        this.processed += immediateRecords.length;
        this.classified += immediateRecords.length;
      }
    }

    const batchContext: ProbeBatchContext = createProbeBatchContext();

    // Phase 1: Active Live Probing (prefers standalone probe-service if configured, with automatic builtin fallback)
    if (canProbe && this.activeProbeFn && probeQueue.length > 0) {
      const targetModels = this.db.getCredentialProbeTargetModels();

      const applyProbeOutcome = (
        item: AggregatedCredentialItem,
        keyHash: string,
        existingTag: CredentialAiTagRecord | undefined,
        probeRes: CredentialProbeResult | null,
      ) => {
        if (probeRes?.probed) {
          const rec: CredentialAiTagRecord = {
            cred_key_hash: keyHash,
            tier: probeRes.tier,
            sub_provider: probeRes.sub_provider || defaultSubProvider(item),
            base_url: probeRes.base_url || existingTag?.base_url || '',
            summary: probeRes.summary.slice(0, 72),
            context_hash: this.computeContextHash(item),
            model_used: probeRes.probe_mode === 'zero_cost' ? 'probe:zero_cost' : 'probe:deep',
            models_sample:
              probeRes.models_sample && probeRes.models_sample.length > 0
                ? probeRes.models_sample
                : probeRes.tier === 'invalid' || probeRes.tier === 'free'
                  ? undefined
                  : existingTag?.models_sample,
            rate_limit_tpm: probeRes.rate_limit_tpm ?? existingTag?.rate_limit_tpm,
            rate_limit_rpm: probeRes.rate_limit_rpm ?? existingTag?.rate_limit_rpm,
            credits_bonus_status: probeRes.credits_bonus_status ?? existingTag?.credits_bonus_status,
            updated_at: new Date().toISOString(),
          };
          this.db.upsertCredentialAiTags([rec]);
          localProcessed += 1;
          localClassified += 1;
          localProbed += 1;
          if (trackGlobalProgress) {
            this.processed += 1;
            this.classified += 1;
            this.probed += 1;
          }
          return;
        }
        probeAttemptedKeys.add(keyHash);
        if (item.kind === 'generic_sk' && probeRes?.http_status === 401) {
          officialRejectedSkKeys.add(keyHash);
        }
        if (canAi) {
          llmQueue.push(item);
        } else {
          const isOrphanSk =
            item.kind === 'generic_sk' && officialRejectedSkKeys.has(keyHash) && !(existingTag?.base_url || '').trim();
          this.db.upsertCredentialAiTags([
            {
              cred_key_hash: keyHash,
              tier: isOrphanSk ? 'invalid' : existingTag?.tier || 'unverified',
              sub_provider: existingTag?.sub_provider || defaultSubProvider(item),
              base_url: existingTag?.base_url || '',
              summary: (isOrphanSk ? '官网全401且无中转URL不可用' : existingTag?.summary || '暂无法主动探活·待核验').slice(0, 52),
              context_hash: this.computeContextHash(item),
              models_sample: existingTag?.models_sample,
              rate_limit_tpm: existingTag?.rate_limit_tpm,
              rate_limit_rpm: existingTag?.rate_limit_rpm,
              credits_bonus_status: existingTag?.credits_bonus_status,
              model_used: isOrphanSk ? 'probe:no_url' : 'probe:skipped',
              updated_at: new Date().toISOString(),
            },
          ]);
          localProcessed += 1;
          if (trackGlobalProgress) this.processed += 1;
        }
      };

      let remainingQueue: AggregatedCredentialItem[] = probeQueue;
      if (this.probeServiceUrl && this.activeProbeFn === probeCredentialLive) {
        let bridgeProxyUrl: string | undefined;
        if (distributedEgress && this.egressProxyBridge) {
          try {
            bridgeProxyUrl = await this.egressProxyBridge.ensureStarted();
          } catch {
            bridgeProxyUrl = undefined;
          }
        }
        const REMOTE_CHUNK_SIZE = 20;
        const fallbackPending: AggregatedCredentialItem[] = [];
        let remoteFailed = false;
        for (let start = 0; start < probeQueue.length; start += REMOTE_CHUNK_SIZE) {
          const chunk = probeQueue.slice(start, start + REMOTE_CHUNK_SIZE);
          if (remoteFailed) {
            fallbackPending.push(...chunk);
            continue;
          }
          const batchPayload = chunk.map((item) => {
            const keyHash = computeCredentialTagKey(item);
            const existingTag = tagMap.get(keyHash);
            const { originKey } = getCredentialProbeOriginKey(item, existingTag?.base_url);
            return {
              item,
              existingBaseUrl: existingTag?.base_url || undefined,
              affinityKey: originKey || keyHash,
            };
          });
          try {
            const remoteResults = await callRemoteProbeServiceBatch(this.probeServiceUrl, batchPayload, {
              token: this.probeServiceToken || undefined,
              zeroCostOnly,
              deepAudit,
              targetModels,
              proxyUrl: bridgeProxyUrl,
              concurrency: 6,
            });
            this.lastProbeEngine = 'remote_service';
            for (let i = 0; i < chunk.length; i++) {
              const item = chunk[i];
              const keyHash = computeCredentialTagKey(item);
              const existingTag = tagMap.get(keyHash);
              applyProbeOutcome(item, keyHash, existingTag, remoteResults[i] ?? null);
            }
          } catch (err) {
            remoteFailed = true;
            this.lastProbeEngine = 'remote_fallback';
            fallbackPending.push(...chunk);
            const nowMs = Date.now();
            if (nowMs - this.lastRemoteWarnAtMs >= 60_000) {
              this.lastRemoteWarnAtMs = nowMs;
              const msg = err instanceof ProbeServiceUnavailableError ? err.message : err instanceof Error ? err.message : String(err);
              try {
                this.db.addLog({
                  level: 'warn',
                  category: 'system',
                  title: '独立测活微服务不可达，已自动降级内置探针',
                  detail: `${this.probeServiceUrl} :: ${msg.slice(0, 180)}`,
                });
              } catch {
                // ignore closed db
              }
            }
          }
        }
        remainingQueue = fallbackPending;
      } else {
        this.lastProbeEngine = 'builtin';
      }

      if (remainingQueue.length > 0) {
        const originChains = new Map<string, Promise<void>>();
        const originHitCount = new Map<string, number>();
        const [minJitter, maxJitter] = this.sameOriginJitterRangeMs;
        const runWithOriginSlot = async <T>(
          originKey: string | null,
          host: string | null,
          fn: () => Promise<T>,
        ): Promise<T> => {
          if (!originKey) return fn();
          const prev = originChains.get(originKey) ?? Promise.resolve();
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          const nextChain = prev.then(() => gate);
          originChains.set(originKey, nextChain);
          await prev;
          try {
            const hit = originHitCount.get(originKey) ?? 0;
            originHitCount.set(originKey, hit + 1);
            const alreadyDeadDns = Boolean(host && batchContext.deadDnsHosts.has(host));
            if (hit > 0 && !alreadyDeadDns && maxJitter > 0) {
              const delayMs =
                maxJitter > minJitter ? minJitter + Math.floor(Math.random() * (maxJitter - minJitter + 1)) : minJitter;
              if (delayMs > 0) {
                await new Promise((r) => setTimeout(r, delayMs));
              }
            }
            return await fn();
          } finally {
            release();
          }
        };

        let probeCursor = 0;
        const probeWorkersCount = Math.min(4, remainingQueue.length);
        const probeWorkers = Array.from({ length: probeWorkersCount }, async () => {
          while (probeCursor < remainingQueue.length) {
            const idx = probeCursor++;
            const item = remainingQueue[idx];
            if (!item) break;
            const keyHash = computeCredentialTagKey(item);
            const existingTag = tagMap.get(keyHash);
            const { originKey, host } = getCredentialProbeOriginKey(item, existingTag?.base_url);
            let probeRes: CredentialProbeResult | null = null;
            try {
              const httpRequest = resolveHttpRequest(originKey || keyHash);
              probeRes = await runWithOriginSlot(originKey, host, () =>
                this.activeProbeFn!(item, {
                  zeroCostOnly,
                  deepAudit,
                  existingBaseUrl: existingTag?.base_url || undefined,
                  batchContext,
                  targetModels,
                  ...(httpRequest ? { httpRequest } : {}),
                }),
              );
            } catch {
              // Non-fatal probe error: fall through to AI context classification if available
            }
            applyProbeOutcome(item, keyHash, existingTag, probeRes);
          }
        });
        await Promise.all(probeWorkers);
      }
    }

    // Phase 2: AI Semantic Classification for non-probeable accounts / unresolved relays
    if (canAi && llmQueue.length > 0) {
      const BATCH_SIZE = 25;
      const batches: AggregatedCredentialItem[][] = [];
      for (let i = 0; i < llmQueue.length; i += BATCH_SIZE) {
        batches.push(llmQueue.slice(i, i + BATCH_SIZE));
      }

      let cursor = 0;
      const workerCount = Math.min(2, batches.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (cursor < batches.length) {
          const batchIdx = cursor++;
          const batch = batches[batchIdx];
          if (!batch) break;
          const { saved, discoveredRelays } = await this.classifySingleBatch(
            batch,
            modelName,
            modelOverride,
            probeAttemptedKeys,
            officialRejectedSkKeys,
            trackGlobalProgress,
          );
          localClassified += saved;
          if (trackGlobalProgress) this.classified += saved;
          if (saved === 0) {
            const retryUntil = Date.now() + 5 * 60_000;
            for (const item of batch) {
              this.autoRetryCooldown.set(`${computeCredentialTagKey(item)}:${this.computeContextHash(item)}`, retryUntil);
            }
          }

          // Follow-up live probe if AI just discovered a safe custom relay base_url for a generic sk- key
          if (canProbe && this.activeProbeFn && discoveredRelays.length > 0) {
            for (const { item, baseUrl } of discoveredRelays) {
              try {
                const relayKeyHash = computeCredentialTagKey(item);
                const relayOrigin = getCredentialProbeOriginKey(item, baseUrl).originKey || relayKeyHash;
                const relayHttpRequest = resolveHttpRequest(relayOrigin);
                const relayProbe = await this.activeProbeFn(item, {
                  zeroCostOnly,
                  deepAudit,
                  existingBaseUrl: baseUrl,
                  batchContext,
                  ...(relayHttpRequest ? { httpRequest: relayHttpRequest } : {}),
                });
                if (relayProbe.probed) {
                  const prevRelayTag = tagMap.get(relayKeyHash);
                  this.db.upsertCredentialAiTags([
                    {
                      cred_key_hash: relayKeyHash,
                      tier: relayProbe.tier,
                      sub_provider: relayProbe.sub_provider || defaultSubProvider(item),
                      base_url: relayProbe.base_url || baseUrl,
                      summary: relayProbe.summary.slice(0, 72),
                      context_hash: this.computeContextHash(item),
                      model_used: relayProbe.probe_mode === 'zero_cost' ? 'probe:zero_cost' : 'probe:deep',
                      models_sample:
                        relayProbe.models_sample && relayProbe.models_sample.length > 0
                          ? relayProbe.models_sample
                          : prevRelayTag?.models_sample,
                      rate_limit_tpm: relayProbe.rate_limit_tpm ?? prevRelayTag?.rate_limit_tpm,
                      rate_limit_rpm: relayProbe.rate_limit_rpm ?? prevRelayTag?.rate_limit_rpm,
                      credits_bonus_status: relayProbe.credits_bonus_status ?? prevRelayTag?.credits_bonus_status,
                      updated_at: new Date().toISOString(),
                    },
                  ]);
                  localProbed += 1;
                  if (trackGlobalProgress) this.probed += 1;
                }
              } catch {
                // keep AI result on relay probe failure
              }
            }
          }

          localProcessed += batch.length;
          if (trackGlobalProgress) this.processed += batch.length;
        }
      });
      await Promise.all(workers);
    }

    return { processed: localProcessed, classified: localClassified, probed: localProbed };
  }

  private async classifySingleBatch(
    batch: AggregatedCredentialItem[],
    modelName: string,
    modelOverride?: string,
    probeAttemptedKeys?: Set<string>,
    officialRejectedSkKeys?: Set<string>,
    trackGlobalError = true,
  ): Promise<{ saved: number; discoveredRelays: Array<{ item: AggregatedCredentialItem; baseUrl: string }> }> {
    const promptItems = batch.map((c, idx) => ({
      idx,
      kind: c.kind,
      group: c.provider_group || '',
      shape: buildSecretShapeHint(c.secret),
      domain: c.domain || undefined,
      username: c.username || undefined,
      label: c.label,
      context: scrubOtherSecretsFromContext(c.context_snippet || c.note || '', c.secret).slice(0, 560),
    }));

    const userPrompt = `请对以下 ${promptItems.length} 条凭据逐条归类并返回 JSON 数组：\n${JSON.stringify(promptItems)}`;
    const llmRes = await this.callLlm(CLASSIFIER_SYSTEM_PROMPT, userPrompt, modelName, modelOverride, trackGlobalError);
    const rawReply = llmRes?.content || null;
    const actualModel = llmRes?.usedModel || modelName;
    const ts = new Date().toISOString();

    const parsedArr = rawReply ? parseJsonArrayFromLlm(rawReply) : null;
    if (!parsedArr) {
      if (!rawReply && trackGlobalError && !this.lastError) {
        this.lastError = '模型调用未返回有效内容';
      }
      return { saved: 0, discoveredRelays: [] };
    }

    const byIdx = new Map<number, Record<string, unknown>>();
    for (const entry of parsedArr) {
      const idx = Number(entry.idx);
      if (Number.isInteger(idx) && idx >= 0 && idx < batch.length) {
        byIdx.set(idx, entry);
      }
    }

    const existingTags = this.db.getCredentialAiTagsMap();
    const toSave: CredentialAiTagRecord[] = [];
    const discoveredRelays: Array<{ item: AggregatedCredentialItem; baseUrl: string }> = [];
    batch.forEach((item, idx) => {
      const hit = byIdx.get(idx);
      const rawTier = String(hit?.tier || 'unverified').toLowerCase().trim() as CredentialAiTier;
      const tier: CredentialAiTier = VALID_TIERS.has(rawTier) ? rawTier : 'unverified';
      const subProvider =
        String(hit?.sub_provider || '')
          .trim()
          .slice(0, 24) || defaultSubProvider(item);
      const llmBaseUrl = String(hit?.base_url || '')
        .trim()
        .slice(0, 180);
      const baseUrl =
        /^https?:\/\//i.test(llmBaseUrl)
          ? llmBaseUrl
          : extractBaseUrlDeterministic(item.context_snippet || '');
      const summary =
        String(hit?.summary || '')
          .trim()
          .slice(0, 52) ||
        (tier === 'paid'
          ? '上下文验证付费可用'
          : tier === 'free'
            ? '免费层或零余额受限'
            : tier === 'invalid'
              ? '上下文确认已失效'
              : tier === 'mock'
                ? '测试/示例占位符'
                : '仅配置提取待核验');

      if (item.kind === 'generic_sk' && baseUrl && isSafePublicProbeUrl(baseUrl)) {
        discoveredRelays.push({ item, baseUrl });
      }

      const credKeyHash = computeCredentialTagKey(item);
      const isOrphanUnusableSk =
        item.kind === 'generic_sk' &&
        officialRejectedSkKeys?.has(credKeyHash) &&
        !baseUrl &&
        tier === 'unverified';
      const blockedUnverifiedAzurePaid =
        (item.kind === 'azure_openai_key' || item.kind === 'azure_claude_key') &&
        Boolean(probeAttemptedKeys?.has(credKeyHash)) &&
        tier === 'paid';
      const finalTier: CredentialAiTier = isOrphanUnusableSk
        ? 'invalid'
        : blockedUnverifiedAzurePaid
          ? 'unverified'
          : tier;
      const finalSummary = isOrphanUnusableSk
        ? '官网全401且无中转URL不可用'
        : blockedUnverifiedAzurePaid
          ? '主动探活未连通·待核验域名与Key'
          : summary;
      const effectiveModel = isOrphanUnusableSk
        ? 'probe:ai:no_url'
        : probeAttemptedKeys?.has(credKeyHash) && !actualModel.startsWith('probe:')
          ? `probe:ai:${actualModel}`
          : actualModel;

      const existingTag = existingTags.get(credKeyHash);
      toSave.push({
        cred_key_hash: credKeyHash,
        tier: finalTier,
        sub_provider: subProvider,
        base_url: baseUrl,
        summary: finalSummary,
        context_hash: this.computeContextHash(item),
        model_used: effectiveModel,
        ...(existingTag?.models_sample && existingTag.models_sample.length > 0
          ? { models_sample: existingTag.models_sample }
          : {}),
        ...(existingTag?.rate_limit_tpm ? { rate_limit_tpm: existingTag.rate_limit_tpm } : {}),
        ...(existingTag?.rate_limit_rpm ? { rate_limit_rpm: existingTag.rate_limit_rpm } : {}),
        ...(existingTag?.credits_bonus_status ? { credits_bonus_status: existingTag.credits_bonus_status } : {}),
        updated_at: ts,
      });
    });

    return { saved: this.db.upsertCredentialAiTags(toSave), discoveredRelays };
  }

  private async callLlm(
    systemPrompt: string,
    userPrompt: string,
    modelName: string,
    modelOverride?: string,
    trackGlobalError = true,
  ): Promise<{ content: string; usedModel: string } | null> {
    if (this.llmChat) {
      const txt = await this.llmChat(systemPrompt, userPrompt, modelName);
      return txt ? { content: txt, usedModel: modelName } : null;
    }
    const candidates = this.resolveLlmCandidates(modelOverride);
    if (candidates.length === 0) return null;

    let lastErrMsg = '';
    for (const ep of candidates) {
      try {
        const endpointUrl = ep.isAnthropic
          ? ep.baseUrl.endsWith('/v1')
            ? `${ep.baseUrl}/messages`
            : `${ep.baseUrl}/v1/messages`
          : ep.baseUrl.endsWith('/v1')
            ? `${ep.baseUrl}/chat/completions`
            : `${ep.baseUrl}/v1/chat/completions`;
        const parsed = new URL(endpointUrl);
        const isHttps = parsed.protocol === 'https:';
        const payload = ep.isAnthropic
          ? JSON.stringify({
              model: ep.model,
              max_tokens: 4096,
              temperature: 0.1,
              system: systemPrompt,
              messages: [{ role: 'user', content: userPrompt }],
            })
          : JSON.stringify({
              model: ep.model,
              temperature: 0.1,
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt },
              ],
            });
        const headers: Record<string, string | number> = ep.isAnthropic
          ? {
              'Content-Type': 'application/json',
              'x-api-key': ep.apiKey,
              Authorization: `Bearer ${ep.apiKey}`,
              'anthropic-version': '2023-06-01',
              'Content-Length': Buffer.byteLength(payload),
            }
          : {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${ep.apiKey}`,
              'Content-Length': Buffer.byteLength(payload),
            };

        const body = await new Promise<string>((resolve, reject) => {
          const reqFn = isHttps ? https.request : http.request;
          const r = reqFn(
            {
              hostname: parsed.hostname,
              port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
              path: `${parsed.pathname}${parsed.search}`,
              method: 'POST',
              headers,
              timeout: 40_000,
              rejectUnauthorized: false,
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () => {
                const txt = Buffer.concat(chunks).toString('utf8');
                if ((res.statusCode || 500) >= 400) {
                  reject(new Error(`[${ep.name}] HTTP ${res.statusCode}: ${txt.slice(0, 160)}`));
                } else {
                  resolve(txt);
                }
              });
            },
          );
          r.on('timeout', () => r.destroy(new Error(`[${ep.name}] LLM timeout`)));
          r.on('error', reject);
          r.write(payload);
          r.end();
        });

        let content = '';
        if (ep.isAnthropic) {
          const json = JSON.parse(body) as { content?: Array<{ type?: string; text?: string }> };
          content = (json.content || [])
            .map((b) => b.text || '')
            .join('')
            .trim();
        } else {
          const json = JSON.parse(body) as { choices?: Array<{ message?: { content?: string } }> };
          content = json.choices?.[0]?.message?.content?.trim() || '';
        }

        if (content) {
          this.preferredEndpointId = ep.id;
          if (trackGlobalError) {
            this.lastError = '';
          }
          return { content, usedModel: `${ep.name}:${ep.model}` };
        }
      } catch (err) {
        lastErrMsg = err instanceof Error ? err.message : String(err);
      }
    }

    if (lastErrMsg && trackGlobalError) {
      this.lastError = lastErrMsg;
    }
    return null;
  }
}
