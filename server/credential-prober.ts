import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { decodeJwtPayloadSafe, inferAccountProviderKey } from './account-pool-format.js';
import { isCanaryOrOastHost, isCanaryOrOastUrl } from './credential-supply-format.js';
export { isCanaryOrOastHost, isCanaryOrOastUrl };
import type {
  AggregatedCredentialItem,
  CredentialAiTier,
  CredentialProbeTargetModels,
  OpenAiCreditsBonusStatus,
} from './types.js';

export interface ProbeHttpResponse {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

export type ProbeHttpRequestFn = (req: {
  url: string;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}) => Promise<ProbeHttpResponse>;

export interface VertexProjectProbeMemo {
  outcome: 'big_neon' | 'small_flash' | 'billing_closed' | 'api_disabled' | 'quota_exhausted';
  tier: CredentialAiTier;
  summaryBase: string;
  models_sample?: string[];
  rate_limit_rpm?: number;
  http_status?: number;
}

export interface ProbeBatchContext {
  /** Lowercase hostnames confirmed ENOTFOUND during this batch; subsequent same-batch probes short-circuit with 0 HTTP calls */
  deadDnsHosts: Set<string>;
  /** Lowercase host:port confirmed ECONNREFUSED on public third-party endpoints during this batch */
  refusedHosts?: Set<string>;
  /** Per-project Vertex AI SA probe verdict cache for same-batch Probe-1-Infer-N reuse */
  vertexProjectMemos: Map<string, VertexProjectProbeMemo>;
}

export function createProbeBatchContext(): ProbeBatchContext {
  return {
    deadDnsHosts: new Set<string>(),
    refusedHosts: new Set<string>(),
    vertexProjectMemos: new Map<string, VertexProjectProbeMemo>(),
  };
}

export interface CredentialProbeOptions {
  /** false (default) = deep balance/quota probe (minimal completion); true = zero-cost only (/models & /auth/key) */
  zeroCostOnly?: boolean;
  timeoutMs?: number;
  httpRequest?: ProbeHttpRequestFn;
  /** Optional hint from previous AI classification or context */
  existingBaseUrl?: string;
  /** Only for unit tests pointing at local mock HTTP servers */
  allowPrivateUrlForTest?: boolean;
  /** Optional shared per-batch state (dead DNS host short-circuit cache & Vertex project memoization) */
  batchContext?: ProbeBatchContext;
  /** Whether to run optional post-confirmation capability checks (e.g. Claude on confirmed paid 4-neon Vertex SA during deepAudit); default true */
  checkExtraCapabilities?: boolean;
  /** false (default) = stealth minimal probing (no GCP storage/compute/billing/serviceusage/Claude scans); true = manual deep audit */
  deepAudit?: boolean;
  /** Optional per-provider priority flagship models to probe first (configurable in panel settings). */
  targetModels?: Partial<CredentialProbeTargetModels>;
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

export interface CredentialProbeResult {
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
  updated_secret?: string;
  updated_username?: string;
  rotated?: boolean;
}

function isDnsNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return /\bENOTFOUND\b/i.test(String(err || ''));
  }
  const rec = err as { code?: unknown; cause?: { code?: unknown }; message?: unknown };
  if (rec.code === 'ENOTFOUND' || rec.cause?.code === 'ENOTFOUND') return true;
  return /\bENOTFOUND\b/i.test(String(rec.message || ''));
}

function isConnRefusedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return /\bECONNREFUSED\b/i.test(String(err || ''));
  }
  const rec = err as { code?: unknown; cause?: { code?: unknown }; message?: unknown };
  if (rec.code === 'ECONNREFUSED' || rec.cause?.code === 'ECONNREFUSED') return true;
  return /\bECONNREFUSED\b/i.test(String(rec.message || ''));
}

function isModelScopeError(status: number, errTxt: string): boolean {
  if (status === 404) return true;
  if (
    status === 400 &&
    /model_not_found|invalid model name|does not exist|not a chat model|not supported|deprecated|no longer available|not_found_error/i.test(
      errTxt,
    )
  ) {
    return true;
  }
  if (
    status === 403 &&
    /(?:(?:do(?:es)?\s+not|don'?t|doesn'?t)\s+have\s+access\s+to|not\s+authorized\s+(?:to\s+use|for)|no\s+access\s+to|permission\s+denied\s+(?:for|on))\s+(?:the\s+|this\s+)?model\b|model[_ ]not[_ ]allowed|\bmodel\b.*(?:not permitted|access denied|not allowed|restricted to tier)|无权使用(?:该)?模型|当前分组无权|令牌无权使用|不支持该模型|模型未开放|未授权.*模型|group.*not allowed.*model/i.test(
      errTxt,
    )
  ) {
    return true;
  }
  if (status === 503 && /model_not_found|no available channel|无可用渠道|没有可用渠道/i.test(errTxt)) {
    return true;
  }
  return false;
}

function isAccountDisabled403(status: number, errTxt: string): boolean {
  return (
    status === 403 &&
    !/unsupported_country|region|territory/i.test(errTxt) &&
    /(?:account|organization|org|user|key).*(?:disabled|suspended|deactivated|banned|terminated|revoked)|permission_error.*disabled|账号已禁用|用户已被禁用|账户已停用|令牌已禁用|令牌已过期|已被封禁/i.test(
      errTxt,
    )
  );
}

const OFFICIAL_MULTI_TENANT_HOSTS = new Set<string>([
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'openrouter.ai',
  'api.groq.com',
  'open.bigmodel.cn',
  'api.z.ai',
  'api.moonshot.cn',
  'api.moonshot.ai',
  'api.kimi.com',
  'api.deepseek.com',
  'api.mistral.ai',
  'codestral.mistral.ai',
  'api.minimax.io',
  'api.minimaxi.com',
  'api.deepinfra.com',
  'integrate.api.nvidia.com',
  'api.x.ai',
  'api.siliconflow.cn',
  'dashscope.aliyuncs.com',
  'api.together.xyz',
  'api.fireworks.ai',
  'api.perplexity.ai',
  'api.cerebras.ai',
  'api.github.com',
  'aiplatform.googleapis.com',
  'oauth2.googleapis.com',
]);

interface OfficialHostProviderMeta {
  name: string;
  targetKey?: 'openai' | 'anthropic' | 'deepseek' | 'moonshot' | 'zhipu' | 'xai';
  isKimiCoding?: boolean;
  deepSeekBalanceUrl?: string;
}

function resolveOfficialHostProvider(rawHost: string): OfficialHostProviderMeta | null {
  const h = (rawHost || '').trim().toLowerCase();
  if (!h) return null;
  if (/(?:^|\.)deepseek\.com$/i.test(h)) {
    return {
      name: 'DeepSeek',
      targetKey: 'deepseek',
      deepSeekBalanceUrl: 'https://api.deepseek.com/user/balance',
    };
  }
  if (/(?:^|\.)kimi\.com$/i.test(h)) {
    return { name: 'Moonshot', targetKey: 'moonshot', isKimiCoding: true };
  }
  if (/(?:^|\.)moonshot\.(?:cn|ai)$/i.test(h)) {
    return { name: 'Moonshot', targetKey: 'moonshot' };
  }
  if (/(?:^|\.)(?:bigmodel\.cn|zhipuai\.cn|z\.ai)$/i.test(h)) {
    return { name: 'Zhipu', targetKey: 'zhipu' };
  }
  if (/(?:^|\.)openai\.com$/i.test(h)) return { name: 'OpenAI', targetKey: 'openai' };
  if (/(?:^|\.)anthropic\.com$/i.test(h)) return { name: 'Anthropic', targetKey: 'anthropic' };
  if (/(?:^|\.)groq\.com$/i.test(h)) return { name: 'Groq' };
  if (/(?:^|\.)mistral\.ai$/i.test(h)) return { name: 'Mistral' };
  if (/(?:^|\.)(?:minimax\.(?:io|chat|com)|minimaxi\.com)$/i.test(h)) return { name: 'MiniMax' };
  if (/(?:^|\.)deepinfra\.com$/i.test(h)) return { name: 'DeepInfra' };
  if (/(?:^|\.)nvidia\.com$/i.test(h)) return { name: 'NVIDIA NIM' };
  if (/(?:^|\.)x\.ai$/i.test(h)) return { name: 'xAI', targetKey: 'xai' };
  if (/(?:^|\.)siliconflow\.(?:cn|com)$/i.test(h)) return { name: 'SiliconFlow' };
  if (/(?:^|\.)chutes\.ai$/i.test(h)) return { name: 'Chutes' };
  if (/(?:^|\.)together\.(?:xyz|ai)$/i.test(h)) return { name: 'Together' };
  if (/(?:^|\.)fireworks\.ai$/i.test(h)) return { name: 'Fireworks' };
  if (/(?:^|\.)perplexity\.ai$/i.test(h)) return { name: 'Perplexity' };
  if (/(?:^|\.)cerebras\.ai$/i.test(h)) return { name: 'Cerebras' };
  if (/(?:^|\.)dashscope(?:-intl)?\.aliyuncs\.com$/i.test(h)) return { name: 'DashScope' };
  if (/(?:^|\.)volces\.com$/i.test(h)) return { name: '火山方舟' };
  return null;
}

function extractSafeLowerHost(rawUrl: string): string | null {
  try {
    const host = new URL((rawUrl || '').trim()).hostname.trim().toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

function extractSafeLowerHostPort(rawUrl: string): string | null {
  try {
    const u = new URL((rawUrl || '').trim());
    const host = u.hostname.trim().toLowerCase();
    if (!host) return null;
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    return `${host}:${port}`;
  } catch {
    return null;
  }
}

export function getCredentialProbeOriginKey(
  item: AggregatedCredentialItem,
  existingBaseUrl?: string,
): { originKey: string | null; host: string | null } {
  const secret = (item.secret || '').trim();
  if (item.kind === 'moonshot_key' || secret.startsWith('sk-kimi-') || item.kind === 'xai_key' || secret.startsWith('xai-')) {
    return { originKey: null, host: null };
  }
  if (
    item.kind === 'azure_openai_key' ||
    item.kind === 'azure_claude_key' ||
    item.provider_group === 'azure' ||
    /^https?:\/\/[^|]+\|[^|]+/.test(secret)
  ) {
    const rawRes = secret.split('|')[0]?.trim() || '';
    const host = extractSafeLowerHost(rawRes);
    return host ? { originKey: `host:${host}`, host } : { originKey: null, host: null };
  }
  if (item.kind === 'vertex_sa_json' || (secret.startsWith('{') && secret.includes('service_account'))) {
    try {
      const parsed = JSON.parse(secret) as { project_id?: unknown };
      const projectId = String(parsed?.project_id || '').trim().toLowerCase();
      if (projectId) return { originKey: `gcp-project:${projectId}`, host: null };
    } catch {
      // ignore invalid JSON
    }
    return { originKey: null, host: null };
  }
  if (item.kind === 'relay_api_key' || /^relay\|https?:\/\//i.test(secret)) {
    const rawUrl = secret.split('|')[1]?.trim() || '';
    const host = extractSafeLowerHost(rawUrl);
    if (host && !OFFICIAL_MULTI_TENANT_HOSTS.has(host)) {
      return { originKey: `host:${host}`, host };
    }
    return { originKey: null, host: null };
  }
  if (item.kind === 'llm_gateway' || /^gateway\|https?:\/\//i.test(secret)) {
    const rawUrl = secret.split('|')[1]?.trim() || '';
    const host = extractSafeLowerHost(rawUrl);
    if (host && !OFFICIAL_MULTI_TENANT_HOSTS.has(host)) {
      return { originKey: `host:${host}`, host };
    }
    return { originKey: null, host: null };
  }
  const relayUrl =
    (existingBaseUrl && isSafePublicProbeUrl(existingBaseUrl) ? existingBaseUrl : '') ||
    extractRelayBaseUrlFromText(`${item.context_snippet || ''}\n${item.note || ''}`);
  if (relayUrl) {
    const host = extractSafeLowerHost(relayUrl);
    if (host && !OFFICIAL_MULTI_TENANT_HOSTS.has(host)) {
      return { originKey: `host:${host}`, host };
    }
  }
  return { originKey: null, host: null };
}

const MAX_PROBE_BODY_BYTES = 256 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = (hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === 'localhost.localdomain' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const parts = host.split('.').map((n) => Number(n));
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ipVer === 6) {
    if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
      return true;
    }
    if (host.startsWith('::ffff:')) {
      return isPrivateOrLoopbackHost(host.slice(7));
    }
    return false;
  }
  return false;
}

export function isSafePublicProbeUrl(rawUrl: string, allowPrivateForTest = false): boolean {
  const s = (rawUrl || '').trim();
  if (!s) return false;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (!parsed.hostname) return false;
    if (isCanaryOrOastHost(parsed.hostname)) return false;
    if (!allowPrivateForTest && isPrivateOrLoopbackHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

export function pickStealthUserAgent(hostname: string): string {
  const h = (hostname || '').trim().toLowerCase();
  if (/(?:googleapis\.com|google\.com)$/i.test(h)) {
    return 'google-genai-sdk/1.15.0 gl-node/22.14.0';
  }
  if (/api\.anthropic\.com$/i.test(h)) {
    return 'Anthropic/JS 0.52.0';
  }
  if (/amazonaws\.com$/i.test(h)) {
    return 'aws-sdk-js-v3/3.758.0';
  }
  if (/(?:api\.openai\.com|openai\.azure\.com|cognitiveservices\.azure\.com|services\.ai\.azure\.com)$/i.test(h)) {
    return 'OpenAI/JS 4.96.0';
  }
  return 'OpenAI/JS 4.96.0';
}

function pickMinimalProbePrompt(): string {
  const prompts = ['hi', 'ok', 'hey', 'ping'];
  return prompts[Math.floor(Math.random() * prompts.length)] || 'hi';
}

export async function sendProbeHttpRequest(
  req: {
    url: string;
    method: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  },
  customCreateConnection?: () => net.Socket,
): Promise<ProbeHttpResponse> {
  const parsed = new URL(req.url);
  const isHttps = parsed.protocol === 'https:';
  const reqFn = isHttps ? https.request : http.request;
  const payload = req.body ?? '';
  const rawHeaders = req.headers || {};
  const hasUserAgent = Object.keys(rawHeaders).some((k) => k.toLowerCase() === 'user-agent');
  const headers: Record<string, string | number> = {
    ...(hasUserAgent ? {} : { 'User-Agent': pickStealthUserAgent(parsed.hostname) }),
    Accept: 'application/json',
    ...rawHeaders,
  };
  if (req.method === 'POST') {
    if (!headers['Content-Type'] && !headers['content-type']) {
      headers['Content-Type'] = 'application/json';
    }
    headers['Content-Length'] = Buffer.byteLength(payload);
  }

  const timeoutMs = Math.max(100, req.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  // Hard wall-clock deadline guarantees settlement even when socket.setTimeout is a no-op (SSH Duplex shim),
  // TLS handshake stalls, or a remote SSE/tarpit stream dribbles bytes continuously.
  const hardTimeoutMs = Math.max(
    timeoutMs + Math.min(2_000, Math.max(200, Math.round(timeoutMs * 0.5))),
    Math.round(timeoutMs * 1.5),
  );

  let customAgent: http.Agent | undefined;
  let customSock: net.Socket | undefined;
  if (customCreateConnection) {
    customAgent = isHttps ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false });
    (customAgent as http.Agent & { createConnection: () => net.Socket }).createConnection = () => {
      customSock = customCreateConnection();
      return customSock;
    };
  }

  const reqOptions: https.RequestOptions = {
    hostname: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
    path: `${parsed.pathname}${parsed.search}`,
    method: req.method,
    headers,
    timeout: timeoutMs,
    ...(customAgent ? { agent: customAgent } : {}),
  };

  return new Promise<ProbeHttpResponse>((resolve, reject) => {
    let settled = false;
    let activeRes: http.IncomingMessage | null = null;

    const cleanupHandles = (destroyTransport: boolean) => {
      clearTimeout(hardTimer);
      if (destroyTransport) {
        try {
          if (activeRes && !activeRes.destroyed) activeRes.destroy();
        } catch {
          // ignore
        }
        try {
          if (!r.destroyed) r.destroy();
        } catch {
          // ignore
        }
        try {
          if (r.socket && !r.socket.destroyed) r.socket.destroy();
        } catch {
          // ignore
        }
        try {
          if (customSock && !customSock.destroyed) customSock.destroy();
        } catch {
          // ignore
        }
      }
      if (customAgent) {
        try {
          customAgent.destroy();
        } catch {
          // ignore
        }
      }
    };

    const finishOk = (resp: ProbeHttpResponse, destroyTransport = false) => {
      if (settled) return;
      settled = true;
      cleanupHandles(destroyTransport);
      resolve(resp);
    };

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupHandles(true);
      reject(err);
    };

    const r = reqFn(reqOptions, (res) => {
      activeRes = res;
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      const buildResp = (): ProbeHttpResponse => ({
        status: res.statusCode || 0,
        body: Buffer.concat(chunks).toString('utf8'),
        headers: res.headers,
      });

      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        if (totalBytes < MAX_PROBE_BODY_BYTES) {
          const remain = MAX_PROBE_BODY_BYTES - totalBytes;
          chunks.push(chunk.length <= remain ? chunk : chunk.subarray(0, remain));
        }
        totalBytes += chunk.length;
        // Immediately stop draining oversized / infinite SSE streams once the body cap is reached.
        if (totalBytes >= MAX_PROBE_BODY_BYTES) {
          finishOk(buildResp(), true);
        }
      });

      res.on('end', () => {
        finishOk(buildResp(), false);
      });

      res.on('aborted', () => {
        finishErr(new Error('probe response aborted'));
      });

      res.on('error', (err) => {
        finishErr(err instanceof Error ? err : new Error(String(err)));
      });

      res.on('close', () => {
        // Defer one tick so same-tick 'end' or 'error' (with err.code) always wins first;
        // if TCP dropped mid-body without emitting 'end'/'error', settle promptly instead of hanging forever.
        setImmediate(() => {
          if (settled) return;
          if (res.complete) {
            finishOk(buildResp(), false);
          } else {
            finishErr(new Error('probe response closed prematurely'));
          }
        });
      });
    });

    const hardTimer = setTimeout(() => {
      finishErr(new Error(`probe timeout (${hardTimeoutMs}ms)`));
    }, hardTimeoutMs);
    hardTimer.unref();

    r.on('timeout', () => {
      finishErr(new Error(`probe timeout (${timeoutMs}ms)`));
    });

    r.on('error', (err) => {
      finishErr(err instanceof Error ? err : new Error(String(err)));
    });

    r.on('close', () => {
      if (settled || activeRes) return;
      setImmediate(() => {
        if (!settled && !activeRes && (r.destroyed || Boolean(r.socket?.destroyed))) {
          finishErr(new Error('probe request closed without response'));
        }
      });
    });

    if (req.method === 'POST' && payload) {
      r.write(payload);
    }
    r.end();
  });
}

export async function defaultProbeHttpRequest(req: {
  url: string;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}): Promise<ProbeHttpResponse> {
  return sendProbeHttpRequest(req);
}

function tryParseJson(raw: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function extractModelsList(body: string): string[] {
  const json = tryParseJson(body);
  if (!json) return [];
  const arr = Array.isArray(json.data)
    ? json.data
    : Array.isArray(json.models)
      ? json.models
      : [];
  const ids: string[] = [];
  for (const entry of arr) {
    if (typeof entry === 'string' && entry.trim()) {
      ids.push(entry.trim());
    } else if (entry && typeof entry === 'object') {
      const obj = entry as Record<string, unknown>;
      const rawId = String(obj.id || obj.name || '').trim();
      if (rawId) {
        ids.push(rawId.replace(/^models\//, ''));
      }
    }
  }
  return ids;
}

interface AzureDeploymentInfo {
  id: string;
  model: string;
  label: string;
}

function extractAzureDeployments(body: string): AzureDeploymentInfo[] {
  const json = tryParseJson(body);
  if (!json || !Array.isArray(json.data)) return [];
  const out: AzureDeploymentInfo[] = [];
  const seen = new Set<string>();
  for (const entry of json.data) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (!id || seen.has(id.toLowerCase())) continue;
    const status = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
    if (status && status !== 'succeeded' && status !== 'running') continue;
    seen.add(id.toLowerCase());
    const model = typeof obj.model === 'string' ? obj.model.trim() : '';
    const label = model && model.toLowerCase() !== id.toLowerCase() ? `${id}→${model}` : id;
    out.push({ id, model: model || id, label });
  }
  return out;
}

function isNonChatAzureModel(model: string): boolean {
  return /embed|ada-002|whisper|dall-e|image|sora|tts|audio|moderation|rerank|realtime|transcribe/i.test(model);
}

function extractHeaderPositiveInt(
  headers: Record<string, string | string[] | undefined> | undefined,
  names: string[],
): number | undefined {
  if (!headers) return undefined;
  const lowerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(headers)) {
    const str = Array.isArray(v) ? v[0] : v;
    if (typeof str === 'string' && str.trim()) {
      lowerMap.set(k.toLowerCase(), str.trim());
    }
  }
  for (const name of names) {
    const raw = lowerMap.get(name.toLowerCase());
    if (!raw) continue;
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) {
      return Math.round(num);
    }
  }
  return undefined;
}

function extractRateLimitsFromHeaders(
  headers: Record<string, string | string[] | undefined> | undefined,
): { rate_limit_tpm?: number; rate_limit_rpm?: number } {
  const tpm = extractHeaderPositiveInt(headers, [
    'x-ratelimit-limit-tokens',
    'anthropic-ratelimit-tokens-limit',
    'anthropic-ratelimit-input-tokens-limit',
  ]);
  const rpm = extractHeaderPositiveInt(headers, [
    'x-ratelimit-limit-requests',
    'anthropic-ratelimit-requests-limit',
  ]);
  return {
    ...(tpm ? { rate_limit_tpm: tpm } : {}),
    ...(rpm ? { rate_limit_rpm: rpm } : {}),
  };
}

function mergeRateLimits(
  primary?: { rate_limit_tpm?: number; rate_limit_rpm?: number },
  fallback?: { rate_limit_tpm?: number; rate_limit_rpm?: number },
): { rate_limit_tpm?: number; rate_limit_rpm?: number } {
  const tpm = primary?.rate_limit_tpm ?? fallback?.rate_limit_tpm;
  const rpm = primary?.rate_limit_rpm ?? fallback?.rate_limit_rpm;
  return {
    ...(tpm ? { rate_limit_tpm: tpm } : {}),
    ...(rpm ? { rate_limit_rpm: rpm } : {}),
  };
}

function rankModelsForSample(models: string[], limit = 16): string[] {
  const deduped = Array.from(new Set(models.map((m) => m.trim()).filter(Boolean)));
  if (deduped.length <= 1) return deduped;
  const rank = (rawName: string): number => {
    const arrowIdx = rawName.indexOf('→');
    const name = arrowIdx >= 0 ? rawName.slice(arrowIdx + 1).trim() : rawName;
    if (/^(?:gemini-4-neon|gpt-6\.3-astra|claude-fable-5-2|claude-opus-5-5|grok-4\.7)(?:$|-)/i.test(name)) return 0;
    if (/^(?:gpt-6(?:\.\d+)?-(?:astra|sol|luna|terra)|gpt-6(?:$|-)|claude-fable-5|claude-opus-5|gemini-4-|grok-4\.5(?:$|-)|grok-imagine-video(?:$|-))/i.test(name)) return 1;
    if (/^gemini-3\.8-flash(?:$|-(?!.*(?:tts|audio|image)))/i.test(name)) return 2;
    if (/^(?:claude-sonnet-5|gpt-5(?:\.\d+)?(?:$|-)|o[134](?:$|-)|anthropic\.claude-(?:opus|fable)-5|openai\.gpt-6|grok-4(?:$|-))/i.test(name)) return 2;
    if (/^(?:claude-(?:opus|sonnet)-4|glm-5\.4|glm-5|kimi-k3|deepseek-v4|grok-3(?:$|-))/i.test(name)) return 3;
    if (/^grok-/i.test(name)) return 8;
    if (/^gpt-4\.1/i.test(name)) return 4;
    if (/^gpt-4o/i.test(name)) return 5;
    if (/^gemini-(?:2\.5|3)/i.test(name)) return 6;
    if (/^gemini-2\.0/i.test(name)) return 7;
    if (/^claude-/i.test(name)) return 8;
    if (/^glm-4/i.test(name)) return 9;
    if (/^kimi-|^moonshot-v1/i.test(name)) return 10;
    if (/^deepseek-/i.test(name)) return 11;
    if (/embed|whisper|tts|dall-e|moderation|audio|realtime|babbage|davinci|aqa|veo/i.test(name)) return 30;
    return 15;
  };
  return [...deduped].sort((a, b) => rank(a) - rank(b)).slice(0, limit);
}

function pickTopOpenAiModel(models: string[]): string {
  const preferred = [
    /^gpt-6\.3-astra(?:$|-)/i,
    /^gpt-6\.2-astra(?:$|-)/i,
    /^gpt-6-astra(?:$|-)/i,
    /^gpt-6(?:\.\d+)?-(?:sol|luna|terra)(?:$|-)/i,
    /^gpt-6(?:$|-)/i,
    /^gpt-5\.6(?:$|-)/i,
    /^gpt-5\.5(?:$|-)/i,
    /^gpt-5\.4(?:$|-)/i,
    /^gpt-5(?:$|-)/i,
    /^o3(?:$|-)/i,
    /^gpt-4\.1(?:$|-)/i,
    /^gpt-4o(?!-mini)/i,
    /^o1(?:$|-)/i,
    /^claude-fable-5/i,
    /^claude-opus-5/i,
    /^claude-sonnet-5/i,
    /^claude-(?:opus|sonnet)-4/i,
    /^claude-3-[57]-sonnet/i,
    /^grok-4\.7(?:$|-)/i,
    /^grok-4\.5(?:$|-)/i,
    /^grok-4(?:$|-)/i,
    /^grok-3(?!-mini)(?:$|-)/i,
    /^grok-3-mini/i,
    /^deepseek-v4/i,
    /^deepseek-r1|deepseek-reasoner/i,
    /^deepseek-chat|deepseek-v3/i,
    /^glm-5\.4(?:$|-)/i,
    /^glm-5/i,
    /^kimi-k3/i,
    /^gpt-4-turbo|^gpt-4$/i,
    /^gpt-4o-mini/i,
    /^gpt-3\.5-turbo/i,
  ];
  for (const re of preferred) {
    const hit = models.find((m) => re.test(m));
    if (hit) return hit;
  }
  return models[0] || '';
}

function pickTopDownOpenAiProbeModels(models: string[]): string[] {
  const rank = (name: string): number => {
    // Dynamic future-version parsing: automatically prioritize newly released gpt-7+, o5+, claude-6+ models
    const futureGpt = /^gpt-(\d+)(?:\.(\d+))?(?:-(?:astra|sol|luna|terra|pro|chat|turbo))?(?:$|-)/i.exec(name);
    if (futureGpt && !/(?:mini|nano|audio|realtime|search|image|transcribe|tts|embed)/i.test(name)) {
      const maj = Number(futureGpt[1]);
      const min = Number(futureGpt[2] || 0);
      if (maj >= 7 || (maj === 6 && min >= 4)) {
        return -1000 - maj * 100 - min * 10;
      }
    }
    const futureO = /^o(\d+)(?:$|-)/i.exec(name);
    if (futureO && !/(?:mini|nano)/i.test(name) && Number(futureO[1]) >= 5) {
      return -500 - Number(futureO[1]) * 10;
    }
    const grokVer = /^grok-(\d+)(?:\.(\d+))?(?:$|-)/i.exec(name);
    if (grokVer && !/(?:video|image|imagine|vision-only|embed|tts|audio)/i.test(name)) {
      const maj = Number(grokVer[1]);
      const min = Number(grokVer[2] || 0);
      if (maj >= 5 || (maj === 4 && min >= 5)) {
        return -300 - maj * 20 - min * 2 + (/mini|fast/i.test(name) ? 5 : 0);
      }
      if (maj === 4) return 12 + (/mini|fast/i.test(name) ? 3 : 0);
      if (maj === 3) return /mini|fast/i.test(name) ? 34 : 21;
      return 38;
    }
    if (/^gpt-6\.3-astra(?:$|-)/i.test(name)) return 0;
    if (/^gpt-6\.2-astra(?:$|-)/i.test(name)) return 1;
    if (/^gpt-6-astra(?:$|-)/i.test(name)) return 2;
    if (/^gpt-6(?:\.\d+)?-(?:sol|luna|terra)(?:$|-)/i.test(name) && !/(?:mini|nano)/i.test(name)) return 3;
    if (/^gpt-6(?:\.\d+)?(?:$|-)/i.test(name) && !/(?:mini|nano)/i.test(name)) return 4;
    if (/^gpt-5\.6(?:-|$)/i.test(name) && !/(?:mini|nano)/i.test(name)) return 5;
    if (/^gpt-5\.5(?:-|$)/i.test(name) && !/(?:mini|nano)/i.test(name)) return 6;
    if (/^gpt-5\.4(?:-|$)/i.test(name) && !/(?:mini|nano)/i.test(name)) return 7;
    if (/^gpt-5\.2(?:-|$)/i.test(name) && !/^gpt-5\.2-(?:mini|nano)/i.test(name)) return 8;
    if (/^gpt-5\.1(?:-|$)/i.test(name) && !/^gpt-5\.1-(?:mini|nano)/i.test(name)) return 9;
    if (/^gpt-5(?:-202\d{5}|-chat(?:-\d{4}-\d{2}-\d{2})?)?$/i.test(name)) return 10;
    if (/^gpt-4\.1$/i.test(name) || /^gpt-4\.1-202\d/i.test(name)) return 11;
    if (/^gpt-4o$/i.test(name) || /^gpt-4o-202\d/i.test(name)) return 12;
    if (/^claude-fable-5-2/i.test(name)) return 13;
    if (/^claude-opus-5-5/i.test(name)) return 14;
    if (/^claude-fable-5/i.test(name)) return 15;
    if (/^claude-opus-5/i.test(name)) return 16;
    if (/^claude-sonnet-5/i.test(name)) return 17;
    if (/^claude-sonnet-4/i.test(name)) return 18;
    if (/^claude-opus-4/i.test(name)) return 19;
    if (/^o4-mini/i.test(name)) return 20;
    if (/^o3(?:-|$)/i.test(name)) return 21;
    if (/^deepseek-v4/i.test(name)) return 22;
    if (/^deepseek-reasoner$/i.test(name)) return 23;
    if (/^deepseek-chat$/i.test(name)) return 24;
    if (/^glm-5\.4/i.test(name)) return 25;
    if (/^glm-5/i.test(name)) return 26;
    if (/^glm-4/i.test(name)) return 27;
    if (/^kimi-k3\.1-pro/i.test(name)) return 28;
    if (/^kimi-k3/i.test(name)) return 29;
    if (/^moonshot-v1-8k$/i.test(name)) return 30;
    if (/^kimi/i.test(name)) return 31;
    if (/^gpt-[56](?:\.\d+)?(?:-\d+(?:\.\d+)?)?-mini/i.test(name)) return 35;
    if (/^gpt-4\.1-mini/i.test(name)) return 36;
    if (/^gpt-4o-mini/i.test(name)) return 37;
    if (/^gpt-[56](?:\.\d+)?(?:-\d+(?:\.\d+)?)?-nano/i.test(name)) return 38;
    if (/^gpt-4\.1-nano/i.test(name)) return 39;
    if (/^gpt-4-turbo/i.test(name)) return 40;
    if (/^gpt-4$/i.test(name)) return 41;
    if (/^gpt-3\.5-turbo/i.test(name)) return 42;
    return 50;
  };
  const chatModels = models.filter(
    (m) =>
      m &&
      !/embed|whisper|tts|dall-e|image|video|imagine|audio|realtime|moderation|sora|babbage|davinci|omni-moderation|search-api|search-preview|codex|transcribe|deep-research|computer-use|instruct|vision-preview/i.test(
        m,
      ) &&
      !/^(?:gpt-\d+(?:\.\d+)?|o[134])-pro(?:-|$)/i.test(m),
  );
  const pool = chatModels.length > 0 ? chatModels : models.filter(Boolean);
  const sorted = Array.from(new Set(pool)).sort((a, b) => rank(a) - rank(b));
  if (sorted.length === 0) return ['gpt-4o', 'gpt-4o-mini'];
  if (sorted.length === 1) return [sorted[0]];
  const anchor = sorted[0];
  const fallback =
    sorted.find((m, i) => i > 0 && rank(m) >= 35) ||
    sorted.find((m, i) => i > 0 && rank(m) !== rank(anchor)) ||
    sorted[1];
  return fallback && fallback !== anchor ? [anchor, fallback] : [anchor];
}

function shortenModelName(name: string): string {
  const s = (name || '').trim();
  if (!s) return '';
  return s
    .replace(/^models\//, '')
    .replace(/-202\d{5}$/, '')
    .replace(/-latest$/, '')
    .slice(0, 20);
}

function extractErrorText(body: string): string {
  const json = tryParseJson(body);
  const errObj = json?.error;
  if (typeof errObj === 'string') return errObj;
  if (errObj && typeof errObj === 'object') {
    const e = errObj as Record<string, unknown>;
    return [e.type, e.code, e.status, e.message].filter(Boolean).join(' ');
  }
  const msgParts = [json?.code, json?.msg, json?.errmsg, json?.message].filter(
    (x) => x !== undefined && x !== null && String(x).trim() !== '',
  );
  if (msgParts.length > 0) {
    return msgParts.map((x) => String(x)).join(' ').slice(0, 260);
  }
  return String(body || '').slice(0, 260);
}

const AUTH_REJECT_TEXT_RE =
  /invalid_api_key|incorrect api key|account_deactivated|invalid[_\s-]*token|token expired|expired or incorrect|authentication_error|invalid x-api-key|unauthorized|api_key_invalid|api key not valid|认证失败|令牌无效|密钥无效|令牌已过期|令牌已禁用|令牌不存在|无效的令牌|无效令牌|密钥已禁用|token[_\s-]*is[_\s-]*(?:disabled|expired)|token[_\s-]*not[_\s-]*found/i;

const QUOTA_EXHAUSTED_TEXT_RE =
  /insufficient_quota|insufficient_user_quota|exceeded your current quota|spending limit|used all available credits|no credits|doesn'?t have any credits|purchase credits|licenses yet|billing|quota|balance|credit|arrears|overdue|package.?expired|resource.?package|余额不足|已欠费|欠费|请充值|无可用资源包|资源包不足|套餐已到期|套餐过期|额度已用完|额度不足|额度耗尽|可用额度不足|余额为0|配额不足|配额已用完|没有可用额度|\b1113\b|\b1309\b/i;

function inspectEmbeddedHttp200Error(body: string): { isError: boolean; code?: number; message: string } {
  const trimmed = (body || '').trim();
  if (!trimmed) return { isError: true, message: 'empty response body' };
  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) {
    return { isError: true, message: 'html page response' };
  }
  const json = tryParseJson(trimmed);
  if (!json) return { isError: true, message: trimmed.slice(0, 180) };

  const rawCode = json.code ?? json.status;
  const numCode =
    typeof rawCode === 'number'
      ? rawCode
      : typeof rawCode === 'string' && /^\d+$/.test(rawCode.trim())
        ? Number(rawCode.trim())
        : undefined;
  const hasErrObj =
    (typeof json.error === 'string' && json.error.trim().length > 0) ||
    (json.error !== null && typeof json.error === 'object' && Object.keys(json.error as Record<string, unknown>).length > 0);
  const hasExplicitFail = json.success === false || json.ok === false;
  const hasErrmsg = typeof json.errmsg === 'string' && json.errmsg.trim().length > 0;
  const hasNonSuccessCode =
    numCode !== undefined &&
    numCode !== 0 &&
    numCode !== 200 &&
    (numCode >= 400 || hasExplicitFail || hasErrmsg || typeof json.msg === 'string');

  if (hasErrObj || hasExplicitFail || hasErrmsg || hasNonSuccessCode) {
    return { isError: true, code: numCode, message: extractErrorText(trimmed) };
  }
  return { isError: false, message: '' };
}

function isValidOpenAiChatBody(body: string): boolean {
  if (inspectEmbeddedHttp200Error(body).isError) return false;
  const json = tryParseJson(body);
  if (!json) return false;
  if (Array.isArray(json.choices) && json.choices.length > 0) return true;
  if (typeof json.output_text === 'string' && json.output_text.length > 0) return true;
  if (Array.isArray(json.content) && json.content.length > 0) return true;
  return false;
}

function isValidAnthropicMessageBody(body: string): boolean {
  if (inspectEmbeddedHttp200Error(body).isError) return false;
  const json = tryParseJson(body);
  if (!json) return false;
  if (Array.isArray(json.content) && json.content.length > 0) return true;
  if (json.type === 'message' && typeof json.id === 'string' && json.id.length > 0) return true;
  return false;
}

function isValidGeminiGenerateBody(body: string): boolean {
  if (inspectEmbeddedHttp200Error(body).isError) return false;
  const json = tryParseJson(body);
  if (!json) return false;
  return Array.isArray(json.candidates) && json.candidates.length > 0;
}

export function extractRelayBaseUrlFromText(text: string): string {
  if (!text) return '';
  const m =
    /(?:BASE_URL|API_BASE|API_URL|ENDPOINT|GATEWAY|base_url|baseURL|apiUrl|apiBase|openai_api_base)\s*(?:\\?["'`])?\s*[:=]\s*(?:\\?["'`])?(https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]+)/i.exec(
      text,
    ) ||
    /(https?:\/\/[A-Za-z0-9.-]+(?::\d+)?\/v1(?:\/)?)(?=[\s'"`),;\\]|$)/i.exec(text);
  if (!m?.[1]) return '';
  const url = m[1].replace(/[.,;'"`)\]]+$/, '').replace(/\/+$/, '');
  if (isCanaryOrOastUrl(url)) {
    return '';
  }
  if (/api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|openrouter\.ai|api\.groq\.com/i.test(url)) {
    return '';
  }
  return url.slice(0, 180);
}

function normalizeOpenAiBaseUrl(raw: string): string {
  const clean = raw.trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (
    /\/v1$/i.test(clean) ||
    /\/compatible-mode\/v1$/i.test(clean) ||
    /\/openai\/v1$/i.test(clean) ||
    /\/paas\/v4$/i.test(clean)
  ) {
    return clean;
  }
  return `${clean}/v1`;
}

interface KnownOfficialAiTokenSpec {
  name: string;
  baseUrl: string;
  apiKey: string;
  exposeBaseUrl: boolean;
  deepSeekBalanceUrl?: string;
  targetKey?: 'deepseek' | 'moonshot' | 'zhipu' | 'xai';
}

function resolveKnownOfficialAiTokenEndpoint(rawSecret: string): KnownOfficialAiTokenSpec | null {
  const s = (rawSecret || '').trim();
  if (!s) return null;
  const tokMatch = /^token\|([^|]+)\|(.+)$/i.exec(s);
  if (tokMatch) {
    const rawEp = tokMatch[1].trim();
    const apiKey = tokMatch[2].trim();
    if (!apiKey || /\s/.test(apiKey) || /^[^\s:]{1,80}:[^\s:]{1,120}$/.test(apiKey)) return null;
    const host = rawEp.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0].toLowerCase();
    if (/(?:^|\.)(?:bigmodel\.cn|zhipuai\.cn)$/i.test(host) || /^[a-f0-9]{32}\.[A-Za-z0-9]{12,32}$/.test(apiKey)) {
      const isZai = /(?:^|\.)z\.ai$/i.test(host);
      return {
        name: 'Zhipu',
        baseUrl: isZai ? 'https://api.z.ai/api/paas/v4' : 'https://open.bigmodel.cn/api/paas/v4',
        apiKey,
        exposeBaseUrl: isZai,
        targetKey: 'zhipu',
      };
    }
    if (/(?:^|\.)z\.ai$/i.test(host)) {
      return { name: 'Zhipu', baseUrl: 'https://api.z.ai/api/paas/v4', apiKey, exposeBaseUrl: true, targetKey: 'zhipu' };
    }
    if (/(?:^|\.)deepseek\.com$/i.test(host)) {
      return {
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey,
        exposeBaseUrl: true,
        deepSeekBalanceUrl: 'https://api.deepseek.com/user/balance',
        targetKey: 'deepseek',
      };
    }
    if (/(?:^|\.)kimi\.com$/i.test(host)) {
      return { name: 'Moonshot', baseUrl: 'https://api.kimi.com/coding/v1', apiKey, exposeBaseUrl: true };
    }
    if (/(?:^|\.)moonshot\.cn$/i.test(host)) {
      return { name: 'Moonshot', baseUrl: 'https://api.moonshot.cn/v1', apiKey, exposeBaseUrl: true, targetKey: 'moonshot' };
    }
    if (/(?:^|\.)moonshot\.ai$/i.test(host)) {
      return { name: 'Moonshot', baseUrl: 'https://api.moonshot.ai/v1', apiKey, exposeBaseUrl: true, targetKey: 'moonshot' };
    }
    if (/(?:^|\.)groq\.com$/i.test(host) || apiKey.startsWith('gsk_')) {
      return { name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', apiKey, exposeBaseUrl: false };
    }
    if (/(?:^|\.)mistral\.ai$/i.test(host)) {
      return {
        name: 'Mistral',
        baseUrl: host === 'codestral.mistral.ai' ? 'https://codestral.mistral.ai/v1' : 'https://api.mistral.ai/v1',
        apiKey,
        exposeBaseUrl: true,
      };
    }
    if (/(?:^|\.)(?:minimax\.(?:io|chat|com)|minimaxi\.com)$/i.test(host)) {
      return { name: 'MiniMax', baseUrl: 'https://api.minimax.io/v1', apiKey, exposeBaseUrl: true };
    }
    if (/(?:^|\.)deepinfra\.com$/i.test(host)) {
      return { name: 'DeepInfra', baseUrl: 'https://api.deepinfra.com/v1/openai', apiKey, exposeBaseUrl: true };
    }
    if (/(?:^|\.)nvidia\.com$/i.test(host) || apiKey.startsWith('nvapi-')) {
      return { name: 'NVIDIA NIM', baseUrl: 'https://integrate.api.nvidia.com/v1', apiKey, exposeBaseUrl: true };
    }
    if (/(?:^|\.)x\.ai$/i.test(host) || apiKey.startsWith('xai-')) {
      return { name: 'xAI', baseUrl: 'https://api.x.ai/v1', apiKey, exposeBaseUrl: false, targetKey: 'xai' };
    }
    if (/(?:^|\.)siliconflow\.(?:cn|com)$/i.test(host)) {
      return { name: 'SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', apiKey, exposeBaseUrl: true };
    }
    if (/(?:^|\.)chutes\.ai$/i.test(host)) {
      return { name: 'Chutes', baseUrl: 'https://llm.chutes.ai/v1', apiKey, exposeBaseUrl: true };
    }
    if (/(?:^|\.)together\.(?:xyz|ai)$/i.test(host)) {
      return { name: 'Together', baseUrl: 'https://api.together.xyz/v1', apiKey, exposeBaseUrl: true };
    }
    if (/(?:^|\.)fireworks\.ai$/i.test(host)) {
      return { name: 'Fireworks', baseUrl: 'https://api.fireworks.ai/inference/v1', apiKey, exposeBaseUrl: true };
    }
    if (/(?:^|\.)perplexity\.ai$/i.test(host) || apiKey.startsWith('pplx-')) {
      return { name: 'Perplexity', baseUrl: 'https://api.perplexity.ai', apiKey, exposeBaseUrl: true };
    }
    if (/(?:^|\.)cerebras\.ai$/i.test(host)) {
      return { name: 'Cerebras', baseUrl: 'https://api.cerebras.ai/v1', apiKey, exposeBaseUrl: true };
    }
    if (/(?:^|\.)dashscope(?:-intl)?\.aliyuncs\.com$/i.test(host)) {
      return { name: 'DashScope', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKey, exposeBaseUrl: true };
    }
    if (/(?:^|\.)volces\.com$/i.test(host)) {
      const ep = /^https?:\/\//i.test(rawEp) ? rawEp : `https://${host}/api/v3`;
      return { name: '火山方舟', baseUrl: ep, apiKey, exposeBaseUrl: true };
    }
    return null;
  }

  // Unambiguous standalone non-core official AI API key prefixes (even if saved under task_credentials / account)
  if (!/\s/.test(s)) {
    if (s.startsWith('nvapi-') && s.length >= 24) {
      return { name: 'NVIDIA NIM', baseUrl: 'https://integrate.api.nvidia.com/v1', apiKey: s, exposeBaseUrl: true };
    }
    if (s.startsWith('xai-') && s.length >= 24) {
      return { name: 'xAI', baseUrl: 'https://api.x.ai/v1', apiKey: s, exposeBaseUrl: false, targetKey: 'xai' };
    }
    if (s.startsWith('pplx-') && s.length >= 24) {
      return { name: 'Perplexity', baseUrl: 'https://api.perplexity.ai', apiKey: s, exposeBaseUrl: true };
    }
    if (s.startsWith('gsk_') && s.length >= 24) {
      return { name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', apiKey: s, exposeBaseUrl: false };
    }
    if (/^[a-f0-9]{32}\.[A-Za-z0-9]{12,32}$/.test(s)) {
      return { name: 'Zhipu', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKey: s, exposeBaseUrl: false, targetKey: 'zhipu' };
    }
  }
  return null;
}

function isPairedLongTermAwsAkia(secret: string): boolean {
  const parts = (secret || '').trim().split('|').map((s) => s.trim());
  return /^AKIA[0-9A-Z]{16}$/i.test(parts[0] || '') && Boolean(parts[1] && parts[1].length >= 16);
}

export function isProbeableCredential(item: Pick<AggregatedCredentialItem, 'source' | 'kind' | 'provider_group' | 'secret'>): boolean {
  const trimmed = (item.secret || '').trim();
  if (!trimmed) return false;
  if (item.kind === 'aws_ak' || /^(?:AKIA|ASIA)(?:[0-9A-Z]{16})?(?:\||$)/i.test(trimmed)) {
    return isPairedLongTermAwsAkia(trimmed);
  }
  if (resolveKnownOfficialAiTokenEndpoint(item.secret)) return true;
  if (item.kind === 'moonshot_key' || trimmed.startsWith('sk-kimi-')) return true;
  if (item.kind === 'xai_key' || trimmed.startsWith('xai-')) return true;
  if (item.source === 'task_credentials' || item.kind === 'account') return false;
  if (item.kind === 'slack_token') return false;
  return (
    item.kind === 'openai_key' ||
    item.kind === 'anthropic_key' ||
    item.kind === 'openrouter_key' ||
    item.kind === 'gemini_key' ||
    item.kind === 'azure_openai_key' ||
    item.kind === 'azure_claude_key' ||
    item.kind === 'aws_bedrock_key' ||
    item.kind === 'vertex_sa_json' ||
    item.kind === 'vertex_api_key' ||
    item.kind === 'antigravity_auth_json' ||
    item.provider_group === 'antigravity' ||
    item.kind === 'zhipu_key' ||
    item.kind === 'moonshot_key' ||
    item.kind === 'xai_key' ||
    item.kind === 'llm_gateway' ||
    item.kind === 'relay_api_key' ||
    item.kind === 'groq_key' ||
    item.kind === 'generic_sk' ||
    item.kind === 'github_token' ||
    ['oai', 'azure', 'ant', 'aws', 'gemini', 'vertex', 'antigravity', 'or', 'deepseek', 'zhipu', 'moonshot', 'xai', 'groq', 'other_ai', 'sk'].includes(
      item.provider_group || '',
    )
  );
}

export type CredentialProbeBypassProvider = 'vertex' | 'aws' | 'ant' | 'gemini' | 'oai' | 'azure' | 'or';

/** Maps a credential to its canonical bypass provider key, excluding generic third-party relays. */
export function resolveCredentialProviderBypassKey(
  item: Pick<AggregatedCredentialItem, 'source' | 'kind' | 'provider_group' | 'secret'>,
): CredentialProbeBypassProvider | null {
  if (item.source === 'task_credentials' || item.kind === 'account') return null;
  const secret = (item.secret || '').trim();
  if (!secret) return null;

  if (
    item.kind === 'azure_openai_key' ||
    item.kind === 'azure_claude_key' ||
    item.provider_group === 'azure' ||
    /^https?:\/\/[^|]+\|[^|]+/.test(secret)
  ) {
    return 'azure';
  }
  if (item.kind === 'aws_ak' || /^(?:AKIA|ASIA)/i.test(secret)) {
    return isPairedLongTermAwsAkia(secret) ? 'aws' : null;
  }
  if (
    item.kind === 'aws_bedrock_key' ||
    item.provider_group === 'aws' ||
    secret.startsWith('ABSK')
  ) {
    return 'aws';
  }
  if (
    item.kind === 'vertex_sa_json' ||
    item.kind === 'vertex_api_key' ||
    item.provider_group === 'vertex' ||
    secret.startsWith('AQ.Ab8') ||
    (secret.startsWith('{') && secret.includes('service_account'))
  ) {
    return 'vertex';
  }
  if (item.kind === 'openrouter_key' || item.provider_group === 'or' || secret.startsWith('sk-or-v1-')) {
    return 'or';
  }
  if (item.kind === 'anthropic_key' || item.provider_group === 'ant' || secret.startsWith('sk-ant-')) {
    return 'ant';
  }
  if (item.kind === 'gemini_key' || item.provider_group === 'gemini' || secret.startsWith('AIza')) {
    return 'gemini';
  }
  if (
    item.kind === 'openai_key' ||
    item.provider_group === 'oai' ||
    secret.startsWith('sk-proj-') ||
    secret.startsWith('sk-svcacct-') ||
    secret.startsWith('sk-admin-')
  ) {
    return 'oai';
  }
  return null;
}

export interface StaticBypassValidationResult {
  tier: 'unverified' | 'invalid';
  sub_provider: string;
  base_url: string;
  summary: string;
  model_used: 'probe:bypass_stealth' | 'rule:static';
}

/** Pure local static validation for zero-touch bypassed credentials (0 network calls). */
export function validateBypassedCredentialStatically(
  item: Pick<AggregatedCredentialItem, 'kind' | 'provider_group' | 'secret'>,
  providerKey: CredentialProbeBypassProvider,
): StaticBypassValidationResult {
  const trimmed = (item.secret || '').trim();

  if (providerKey === 'vertex') {
    if (trimmed.startsWith('{') || item.kind === 'vertex_sa_json') {
      let sa: Record<string, unknown> | null = null;
      try {
        sa = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return {
          tier: 'invalid',
          sub_provider: 'Vertex AI',
          base_url: '',
          summary: '本地校验GCP SA JSON格式损坏',
          model_used: 'rule:static',
        };
      }
      const clientEmail = String(sa?.client_email || '').trim();
      const privateKey = String(sa?.private_key || '').trim();
      const projectId = String(sa?.project_id || '').trim();
      const tokenUri = String(sa?.token_uri || 'https://oauth2.googleapis.com/token').trim();
      if (!clientEmail || !privateKey || !projectId || !isSafePublicProbeUrl(tokenUri, false)) {
        return {
          tier: 'invalid',
          sub_provider: 'Vertex AI',
          base_url: '',
          summary: '本地校验GCP SA缺少必填字段',
          model_used: 'rule:static',
        };
      }
      try {
        crypto.createPrivateKey(privateKey);
      } catch {
        return {
          tier: 'invalid',
          sub_provider: 'Vertex AI',
          base_url: '',
          summary: '本地校验GCP私钥格式无效',
          model_used: 'rule:static',
        };
      }
      return {
        tier: 'unverified',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: `免探直通·一手未测·${projectId.slice(0, 20)}`,
        model_used: 'probe:bypass_stealth',
      };
    }
    return {
      tier: 'unverified',
      sub_provider: 'Vertex AI',
      base_url: '',
      summary: '免探直通·一手未测·Express Key',
      model_used: 'probe:bypass_stealth',
    };
  }

  if (providerKey === 'aws') {
    const parts = trimmed.split('|').map((s) => s.trim());
    if (parts[0]?.startsWith('ABSK')) {
      if (parts[0].length < 20) {
        return {
          tier: 'invalid',
          sub_provider: 'AWS Bedrock',
          base_url: '',
          summary: '本地校验ABSK格式无效',
          model_used: 'rule:static',
        };
      }
      return {
        tier: 'unverified',
        sub_provider: 'AWS Bedrock',
        base_url: '',
        summary: parts[1] ? `免探直通·一手未测·${parts[1].slice(0, 16)}` : '免探直通·一手未测·ABSK',
        model_used: 'probe:bypass_stealth',
      };
    }
    const [accessKeyId = '', secretAccessKey = '', region = '', sessionToken = ''] = parts;
    if (!accessKeyId || !secretAccessKey) {
      return {
        tier: 'invalid',
        sub_provider: 'AWS Bedrock',
        base_url: '',
        summary: 'AWS AK缺少配套SecretKey不可用',
        model_used: 'rule:static',
      };
    }
    if (accessKeyId.startsWith('ASIA') && !sessionToken) {
      return {
        tier: 'invalid',
        sub_provider: 'AWS Bedrock',
        base_url: '',
        summary: 'AWS临时ASIA缺少SessionToken不可用',
        model_used: 'rule:static',
      };
    }
    return {
      tier: 'unverified',
      sub_provider: 'AWS Bedrock',
      base_url: '',
      summary: region ? `免探直通·一手未测·${region.slice(0, 16)}` : '免探直通·一手未测',
      model_used: 'probe:bypass_stealth',
    };
  }

  if (providerKey === 'azure') {
    const parts = trimmed.split('|').map((s) => s.trim());
    if (!parts[0] || !parts[1] || !/^https?:\/\//i.test(parts[0])) {
      return {
        tier: 'invalid',
        sub_provider: 'Azure OpenAI',
        base_url: '',
        summary: '本地校验Azure凭据格式无效',
        model_used: 'rule:static',
      };
    }
    return {
      tier: 'unverified',
      sub_provider: 'Azure OpenAI',
      base_url: parts[0],
      summary: '免探直通·一手未测',
      model_used: 'probe:bypass_stealth',
    };
  }

  const subProviderMap: Record<Exclude<CredentialProbeBypassProvider, 'vertex' | 'aws' | 'azure'>, string> = {
    ant: 'Anthropic',
    gemini: 'Gemini',
    oai: 'OpenAI',
    or: 'OpenRouter',
  };
  return {
    tier: 'unverified',
    sub_provider: subProviderMap[providerKey],
    base_url: '',
    summary: '免探直通·一手未测',
    model_used: 'probe:bypass_stealth',
  };
}

async function probeOpenAiAdminKey(
  secret: string,
  opts: { zeroCostOnly: boolean; timeoutMs: number; httpRequest: ProbeHttpRequestFn },
): Promise<CredentialProbeResult> {
  const mode: 'deep' | 'zero_cost' = opts.zeroCostOnly ? 'zero_cost' : 'deep';
  const headers = { Authorization: `Bearer ${secret}` };
  const startTime = Math.floor(Date.now() / 1000) - 7 * 86400;

  let usageRes: ProbeHttpResponse;
  let costsRes: ProbeHttpResponse;
  try {
    [usageRes, costsRes] = await Promise.all([
      opts.httpRequest({
        url: `https://api.openai.com/v1/organization/usage/completions?start_time=${startTime}&bucket_width=1d&limit=7`,
        method: 'GET',
        headers,
        timeoutMs: opts.timeoutMs,
      }),
      opts.httpRequest({
        url: `https://api.openai.com/v1/organization/costs?start_time=${startTime}&bucket_width=1d&limit=7`,
        method: 'GET',
        headers,
        timeoutMs: opts.timeoutMs,
      }),
    ]);
  } catch {
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: '',
      probe_mode: mode,
    };
  }

  const usageErr = extractErrorText(usageRes.body).toLowerCase();
  const costsErr = extractErrorText(costsRes.body).toLowerCase();
  if (
    usageRes.status === 401 ||
    costsRes.status === 401 ||
    /invalid_api_key|incorrect api key|account_deactivated|unauthorized/i.test(`${usageErr} ${costsErr}`)
  ) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: '实测401 OpenAI AdminKey失效',
      probe_mode: mode,
      http_status: 401,
    };
  }

  if (usageRes.status !== 200 || costsRes.status !== 200) {
    if (usageRes.status === 403 || costsRes.status === 403) {
      return {
        probed: true,
        tier: 'unverified',
        sub_provider: 'OpenAI',
        base_url: '',
        summary: 'AdminKey存活(缺usage/costs只读权限)',
        probe_mode: mode,
        http_status: 403,
        credits_bonus_status: 'unknown',
      };
    }
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: '',
      probe_mode: mode,
      http_status: usageRes.status !== 200 ? usageRes.status : costsRes.status,
    };
  }

  const usageJson = tryParseJson(usageRes.body);
  const costsJson = tryParseJson(costsRes.body);

  let totalTokens = 0;
  const usageBuckets = Array.isArray(usageJson?.data) ? (usageJson.data as Array<Record<string, unknown>>) : [];
  for (const bucket of usageBuckets) {
    const results = Array.isArray(bucket?.results) ? (bucket.results as Array<Record<string, unknown>>) : [];
    for (const r of results) {
      const inTok = Number(r?.input_tokens || 0);
      const outTok = Number(r?.output_tokens || 0);
      if (Number.isFinite(inTok) && inTok > 0) totalTokens += inTok;
      if (Number.isFinite(outTok) && outTok > 0) totalTokens += outTok;
    }
  }

  let totalCostUsd = 0;
  const costBuckets = Array.isArray(costsJson?.data) ? (costsJson.data as Array<Record<string, unknown>>) : [];
  for (const bucket of costBuckets) {
    const results = Array.isArray(bucket?.results) ? (bucket.results as Array<Record<string, unknown>>) : [];
    for (const r of results) {
      const amt = r?.amount as Record<string, unknown> | undefined;
      const val = Number(amt?.value ?? r?.cost ?? 0);
      if (Number.isFinite(val) && val > 0) totalCostUsd += val;
    }
  }

  const fmtTok = (n: number): string =>
    n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}k` : String(Math.round(n));

  if (totalTokens > 0 && totalCostUsd <= 0.000001) {
    return {
      probed: true,
      tier: 'free',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: `实锤赠金福利(7日${fmtTok(totalTokens)}tok/$0扣费)`.slice(0, 48),
      probe_mode: mode,
      http_status: 200,
      credits_bonus_status: 'confirmed_bonus',
    };
  }
  if (totalCostUsd > 0) {
    return {
      probed: true,
      tier: 'paid',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: `AdminKey实测真付费(7日$${totalCostUsd.toFixed(2)})`.slice(0, 48),
      probe_mode: mode,
      http_status: 200,
      credits_bonus_status: 'confirmed_paid',
    };
  }
  return {
    probed: true,
    tier: 'unverified',
    sub_provider: 'OpenAI',
    base_url: '',
    summary: 'AdminKey存活(近7日无用量·难判赠金)',
    probe_mode: mode,
    http_status: 200,
    credits_bonus_status: 'unknown',
  };
}

async function probeOpenAiCompatible(
  secret: string,
  baseUrl: string,
  subProvider: string,
  opts: {
    zeroCostOnly: boolean;
    timeoutMs: number;
    httpRequest: ProbeHttpRequestFn;
    exposeBaseUrl: boolean;
    deepSeekBalanceUrl?: string;
    batchContext?: ProbeBatchContext;
    targetModels?: string[];
  },
): Promise<CredentialProbeResult> {
  const mode: 'deep' | 'zero_cost' = opts.zeroCostOnly ? 'zero_cost' : 'deep';
  const apiBase = normalizeOpenAiBaseUrl(baseUrl);
  const outBaseUrl = opts.exposeBaseUrl ? apiBase : '';
  const headers = { Authorization: `Bearer ${secret}` };
  const apiHost = extractSafeLowerHost(apiBase);
  const cacheDns = Boolean(apiHost && !OFFICIAL_MULTI_TENANT_HOSTS.has(apiHost));
  const isThirdPartyRelay = cacheDns;
  const apiHostPort = extractSafeLowerHostPort(apiBase);
  const isPublicThirdParty = Boolean(cacheDns && apiHost && !isPrivateOrLoopbackHost(apiHost));
  if (cacheDns && apiHost && opts.batchContext?.deadDnsHosts.has(apiHost)) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: subProvider,
      base_url: outBaseUrl,
      summary: '实测域名不存在(DNS无效)',
      probe_mode: mode,
    };
  }
  if (isPublicThirdParty && apiHostPort && opts.batchContext?.refusedHosts?.has(apiHostPort)) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: subProvider,
      base_url: outBaseUrl,
      summary: '实测端口拒绝连接(已下线)',
      probe_mode: mode,
    };
  }

  let modelsRes: ProbeHttpResponse;
  try {
    modelsRes = await opts.httpRequest({
      url: `${apiBase}/models`,
      method: 'GET',
      headers,
      timeoutMs: opts.timeoutMs,
    });
  } catch (err) {
    if (cacheDns && apiHost && isDnsNotFoundError(err)) {
      opts.batchContext?.deadDnsHosts.add(apiHost);
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: '实测域名不存在(DNS无效)',
        probe_mode: mode,
      };
    }
    if (isPublicThirdParty && isConnRefusedError(err)) {
      if (apiHostPort) opts.batchContext?.refusedHosts?.add(apiHostPort);
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: '实测端口拒绝连接(已下线)',
        probe_mode: mode,
      };
    }
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: subProvider,
      base_url: outBaseUrl,
      summary: '',
      probe_mode: mode,
    };
  }

  const errTxt = extractErrorText(modelsRes.body).toLowerCase();
  const modelsEmbErr = modelsRes.status === 200 ? inspectEmbeddedHttp200Error(modelsRes.body) : { isError: false, message: '' };
  const isMissingScopeErr =
    /missing scopes?|insufficient permissions?/i.test(errTxt) &&
    !/invalid_api_key|incorrect api key|expired|revoked/i.test(errTxt);
  if (
    !isMissingScopeErr &&
    (modelsRes.status === 401 ||
      (modelsEmbErr.isError && (modelsEmbErr.code === 401 || AUTH_REJECT_TEXT_RE.test(modelsEmbErr.message))) ||
      AUTH_REJECT_TEXT_RE.test(errTxt))
  ) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: subProvider,
      base_url: outBaseUrl,
      summary: '实测401 Key已失效',
      probe_mode: mode,
      http_status: modelsEmbErr.code || modelsRes.status,
    };
  }

  if (modelsRes.status === 403 && /unsupported_country|region|territory/i.test(errTxt)) {
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: subProvider,
      base_url: outBaseUrl,
      summary: '',
      probe_mode: mode,
      http_status: modelsRes.status,
    };
  }

  const models = modelsRes.status === 200 ? extractModelsList(modelsRes.body) : [];
  const modelsLimits = extractRateLimitsFromHeaders(modelsRes.headers);
  const sampleModels = rankModelsForSample(models, 16);
  if (modelsRes.status !== 200 && modelsRes.status !== 403 && !isMissingScopeErr) {
    // 5xx / 404 / non-standard gateway: don't blindly mark invalid
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: subProvider,
      base_url: outBaseUrl,
      summary: '',
      probe_mode: mode,
      http_status: modelsRes.status,
    };
  }

  // DeepSeek bonus: zero-cost exact balance endpoint
  if (opts.deepSeekBalanceUrl && modelsRes.status === 200) {
    try {
      const balRes = await opts.httpRequest({
        url: opts.deepSeekBalanceUrl,
        method: 'GET',
        headers,
        timeoutMs: opts.timeoutMs,
      });
      if (balRes.status === 200) {
        const bj = tryParseJson(balRes.body);
        const infos = Array.isArray(bj?.balance_infos) ? (bj.balance_infos as Array<Record<string, unknown>>) : [];
        const isAvail = bj?.is_available === true;
        const firstBal = infos[0];
        const totalBal = firstBal ? Number(firstBal.total_balance || 0) : 0;
        const currency = firstBal?.currency === 'USD' ? '$' : '¥';
        if (!isAvail || totalBal <= 0) {
          return {
            probed: true,
            tier: 'free',
            sub_provider: 'DeepSeek',
            base_url: outBaseUrl,
            summary: `实测DeepSeek余额为0(${currency}${totalBal.toFixed(2)})`,
            probe_mode: mode,
            http_status: 200,
            ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
            ...modelsLimits,
          };
        }
        return {
          probed: true,
          tier: 'paid',
          sub_provider: 'DeepSeek',
          base_url: outBaseUrl,
          summary: `实测DeepSeek可用(余${currency}${totalBal.toFixed(2)})`,
          probe_mode: mode,
          http_status: 200,
          ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
          ...modelsLimits,
        };
      }
    } catch {
      // fall through to standard chat probe
    }
  }

  const configuredTargets = Array.from(
    new Set((opts.targetModels || []).map((m) => String(m || '').trim()).filter(Boolean)),
  ).slice(0, 3);
  const configuredTargetSet = new Set(configuredTargets.map((m) => m.toLowerCase()));
  const matchedListedTarget = configuredTargets.find((t) =>
    models.some((m) => m.toLowerCase() === t.toLowerCase()),
  );
  const topModel = shortenModelName(matchedListedTarget || pickTopOpenAiModel(models));
  const countSuffix = models.length > 0 ? `/${models.length}模型` : '';

  if (opts.zeroCostOnly) {
    if (modelsRes.status === 200 && !modelsEmbErr.isError && (models.length > 0 || /"object"\s*:\s*"list"/i.test(modelsRes.body))) {
      const targetHint = matchedListedTarget ? `含${shortenModelName(matchedListedTarget)}` : topModel || 'ok';
      return {
        probed: true,
        tier: 'unverified',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: `实测存活(${targetHint}${countSuffix}·未验余额)`.slice(0, 44),
        probe_mode: 'zero_cost',
        http_status: 200,
        ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
        ...modelsLimits,
      };
    }
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: subProvider,
      base_url: outBaseUrl,
      summary: '',
      probe_mode: 'zero_cost',
      http_status: modelsRes.status,
    };
  }

  // Deep balance/quota verification: probe configured flagship target model(s) first (if set),
  // stopping on first conclusive status; step down once to best regular model only on 403-model-scope / 404.
  const baseCandidates = pickTopDownOpenAiProbeModels(models);
  const probeCandidates =
    configuredTargets.length > 0
      ? [
          ...configuredTargets,
          ...baseCandidates.filter((m) => !configuredTargetSet.has(m.toLowerCase())).slice(0, 1),
        ]
      : baseCandidates;
  let lastChatRes: ProbeHttpResponse | null = null;
  let lastProbeModel = probeCandidates[0] || 'gpt-4o';
  const buildChatPayload = (model: string, useMaxComp: boolean) =>
    JSON.stringify(
      useMaxComp
        ? { model, messages: [{ role: 'user', content: pickMinimalProbePrompt() }], max_completion_tokens: 16 }
        : { model, messages: [{ role: 'user', content: pickMinimalProbePrompt() }], max_tokens: 4 },
    );

  for (let idx = 0; idx < probeCandidates.length; idx++) {
    const probeModel = probeCandidates[idx];
    lastProbeModel = probeModel;
    const useMaxCompletionTokens = /^(?:o[1-9]|gpt-(?:[5-9]|[1-9]\d))/i.test(probeModel);
    const payload = buildChatPayload(probeModel, useMaxCompletionTokens);

    let chatRes: ProbeHttpResponse;
    try {
      chatRes = await opts.httpRequest({
        url: `${apiBase}/chat/completions`,
        method: 'POST',
        headers,
        body: payload,
        timeoutMs: opts.timeoutMs,
      });
      if (
        chatRes.status === 400 &&
        !useMaxCompletionTokens &&
        /max_completion_tokens|unsupported_parameter.*max_tokens/i.test(extractErrorText(chatRes.body))
      ) {
        chatRes = await opts.httpRequest({
          url: `${apiBase}/chat/completions`,
          method: 'POST',
          headers,
          body: buildChatPayload(probeModel, true),
          timeoutMs: opts.timeoutMs,
        });
      }
    } catch {
      if (modelsRes.status === 200) {
        return {
          probed: true,
          tier: 'unverified',
          sub_provider: subProvider,
          base_url: outBaseUrl,
          summary: `实测存活(${topModel || 'ok'}·验余额超时)`.slice(0, 36),
          probe_mode: 'deep',
          http_status: 200,
          ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
          ...modelsLimits,
        };
      }
      return {
        probed: false,
        tier: 'unverified',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: '',
        probe_mode: 'deep',
      };
    }

    lastChatRes = chatRes;
    const chatErr = extractErrorText(chatRes.body).toLowerCase();
    const effectiveLimits = mergeRateLimits(extractRateLimitsFromHeaders(chatRes.headers), modelsLimits);
    const formatPaidResult = (usedModel: string): CredentialProbeResult => {
      const isTargetHit = configuredTargets.length > 0 && configuredTargetSet.has(usedModel.toLowerCase());
      const isSteppedDownFromTarget = configuredTargets.length > 0 && !isTargetHit;
      const finalSamples = isTargetHit
        ? rankModelsForSample([usedModel, ...models], 16)
        : isSteppedDownFromTarget
          ? rankModelsForSample(models.filter((m) => !configuredTargetSet.has(m.toLowerCase())), 16)
          : sampleModels;
      const summaryText = isTargetHit
        ? `实测付费可用·顶级${shortenModelName(usedModel)}${countSuffix}`
        : isSteppedDownFromTarget
          ? `仅低阶可用·${shortenModelName(usedModel)}(无${shortenModelName(configuredTargets[0])})`
          : `实测付费可用·${topModel || shortenModelName(usedModel)}${countSuffix}`;
      return {
        probed: true,
        tier: isSteppedDownFromTarget ? 'low_tier' : 'paid',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: summaryText.slice(0, 44),
        probe_mode: 'deep',
        http_status: 200,
        ...(finalSamples.length > 0 ? { models_sample: finalSamples } : {}),
        ...effectiveLimits,
      };
    };
    if (chatRes.status === 200) {
      const emb = inspectEmbeddedHttp200Error(chatRes.body);
      if (!emb.isError && isValidOpenAiChatBody(chatRes.body)) {
        return formatPaidResult(probeModel);
      }
      const embMsgLower = emb.message.toLowerCase();
      if (emb.code === 401 || AUTH_REJECT_TEXT_RE.test(embMsgLower)) {
        return {
          probed: true,
          tier: 'invalid',
          sub_provider: subProvider,
          base_url: outBaseUrl,
          summary: '实测401 Key已失效',
          probe_mode: 'deep',
          http_status: emb.code || 401,
        };
      }
      if (
        emb.code === 402 ||
        emb.code === 429 ||
        emb.code === 1113 ||
        emb.code === 1309 ||
        QUOTA_EXHAUSTED_TEXT_RE.test(embMsgLower)
      ) {
        return {
          probed: true,
          tier: 'free',
          sub_provider: subProvider,
          base_url: outBaseUrl,
          summary: `实测零余额/欠费(${topModel || shortenModelName(probeModel)})`.slice(0, 36),
          probe_mode: 'deep',
          http_status: emb.code || 402,
          ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
          ...effectiveLimits,
        };
      }
      return {
        probed: false,
        tier: 'unverified',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: '',
        probe_mode: 'deep',
        http_status: emb.code || 200,
      };
    }
    if (chatRes.status === 400 && /max_tokens or model output limit was reached/i.test(chatErr)) {
      return formatPaidResult(probeModel);
    }
    if (chatRes.status === 401 || AUTH_REJECT_TEXT_RE.test(chatErr)) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: '实测401 Key已失效',
        probe_mode: 'deep',
        http_status: chatRes.status,
      };
    }
    const isQuotaOrBalanceExhausted = QUOTA_EXHAUSTED_TEXT_RE.test(chatErr);
    if (
      chatRes.status === 402 ||
      (chatRes.status === 429 && isQuotaOrBalanceExhausted) ||
      (chatRes.status === 400 && isQuotaOrBalanceExhausted) ||
      (chatRes.status === 403 && isQuotaOrBalanceExhausted)
    ) {
      const isExpiredPkg = /套餐已到期|套餐过期|package.?expired|\b1309\b/i.test(chatErr);
      return {
        probed: true,
        tier: 'free',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: (
          isExpiredPkg
            ? `实测套餐到期受限${chatRes.status}(${topModel || shortenModelName(probeModel)})`
            : `实测零余额/欠费${chatRes.status}(${topModel || shortenModelName(probeModel)})`
        ).slice(0, 36),
        probe_mode: 'deep',
        http_status: chatRes.status,
        ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
        ...effectiveLimits,
      };
    }
    if (chatRes.status === 429) {
      const isSteppedDown429 = configuredTargets.length > 0 && !configuredTargetSet.has(probeModel.toLowerCase());
      return {
        probed: true,
        tier: isSteppedDown429 ? 'low_tier' : 'paid',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: (isSteppedDown429
          ? `仅低阶限流429·${shortenModelName(probeModel)}(无${shortenModelName(configuredTargets[0])})`
          : `实测可用(限流429·${topModel || shortenModelName(probeModel)})`
        ).slice(0, 44),
        probe_mode: 'deep',
        http_status: 429,
        ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
        ...effectiveLimits,
      };
    }
    if (chatRes.status === 403 && /billing|not active|payment|credit/i.test(chatErr)) {
      return {
        probed: true,
        tier: 'free',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: '实测未开通计费403',
        probe_mode: 'deep',
        http_status: 403,
        ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
        ...effectiveLimits,
      };
    }
    if (isAccountDisabled403(chatRes.status, chatErr)) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: '实测403账号/Key禁用',
        probe_mode: 'deep',
        http_status: 403,
      };
    }
    if (isModelScopeError(chatRes.status, chatErr) && idx + 1 < probeCandidates.length) {
      continue;
    }

    if (isThirdPartyRelay) {
      if (chatRes.status === 405) {
        return {
          probed: true,
          tier: 'invalid',
          sub_provider: subProvider,
          base_url: outBaseUrl,
          summary: '实测405非标准对话接口',
          probe_mode: 'deep',
          http_status: 405,
        };
      }
      if (chatRes.status === 503 && /model_not_found|no available channel|无可用渠道|没有可用渠道/i.test(chatErr)) {
        return {
          probed: true,
          tier: 'invalid',
          sub_provider: subProvider,
          base_url: outBaseUrl,
          summary: '实测503无可用渠道',
          probe_mode: 'deep',
          http_status: 503,
        };
      }
      if (chatRes.status === 404 && modelsRes.status === 200 && /\bnot found\b/i.test(chatErr) && !/model/i.test(chatErr)) {
        return {
          probed: true,
          tier: 'invalid',
          sub_provider: subProvider,
          base_url: outBaseUrl,
          summary: '实测404无对话接口',
          probe_mode: 'deep',
          http_status: 404,
        };
      }
      if (chatRes.status === 403) {
        const isGeoOrWaf =
          /unsupported_country|region|territory/i.test(chatErr) ||
          /<!doctype\s+html|<html\b|just a moment|attention required|cloudflare|cf-ray/i.test(chatRes.body);
        if (!isGeoOrWaf) {
          if (isModelScopeError(403, chatErr)) {
            return {
              probed: true,
              tier: 'free',
              sub_provider: subProvider,
              base_url: outBaseUrl,
              summary: '实测403无可用模型权限',
              probe_mode: 'deep',
              http_status: 403,
              ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
              ...effectiveLimits,
            };
          }
          return {
            probed: true,
            tier: 'free',
            sub_provider: subProvider,
            base_url: outBaseUrl,
            summary: `实测403对话受限(${topModel || shortenModelName(lastProbeModel) || 'ok'})`.slice(0, 36),
            probe_mode: 'deep',
            http_status: 403,
            ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
            ...effectiveLimits,
          };
        }
      }
    }

    if (modelsRes.status === 200) {
      return {
        probed: true,
        tier: 'unverified',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: `实测存活(${topModel || shortenModelName(lastProbeModel) || 'ok'}·对话${chatRes.status})`.slice(0, 36),
        probe_mode: 'deep',
        http_status: chatRes.status,
        ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
        ...effectiveLimits,
      };
    }
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: subProvider,
      base_url: outBaseUrl,
      summary: '',
      probe_mode: 'deep',
      http_status: chatRes.status,
    };
  }

  return {
    probed: false,
    tier: 'unverified',
    sub_provider: subProvider,
    base_url: outBaseUrl,
    summary: '',
    probe_mode: 'deep',
    http_status: lastChatRes?.status,
  };
}

function isXaiNonChatModel(model: string): boolean {
  return /(?:video|image|imagine|embed|whisper|tts|audio|moderation)/i.test(model || '');
}

async function probeXai(
  secret: string,
  opts: {
    zeroCostOnly: boolean;
    timeoutMs: number;
    httpRequest: ProbeHttpRequestFn;
    baseUrl?: string;
    exposeBaseUrl?: boolean;
    targetModels?: string[];
  },
): Promise<CredentialProbeResult> {
  const mode: 'deep' | 'zero_cost' = opts.zeroCostOnly ? 'zero_cost' : 'deep';
  const apiBase = normalizeOpenAiBaseUrl(opts.baseUrl || 'https://api.x.ai/v1');
  const outBaseUrl = opts.exposeBaseUrl ? apiBase : '';
  const headers = { Authorization: `Bearer ${secret}` };

  const configuredTargets = Array.from(
    new Set((opts.targetModels || []).map((m) => String(m || '').trim()).filter(Boolean)),
  ).slice(0, 6);
  const configuredChatTargets = configuredTargets.filter((m) => !isXaiNonChatModel(m)).slice(0, 3);
  const configuredMediaTargets = configuredTargets.filter((m) => isXaiNonChatModel(m));
  const configuredChatSet = new Set(configuredChatTargets.map((m) => m.toLowerCase()));

  // 1. Zero-cost xAI key metadata check (/v1/api-key) to immediately catch invalid/disabled/blocked keys
  let apiKeyMetaAlive = false;
  try {
    const keyRes = await opts.httpRequest({
      url: `${apiBase}/api-key`,
      method: 'GET',
      headers,
      timeoutMs: Math.min(opts.timeoutMs, 8000),
    });
    const keyErr = extractErrorText(keyRes.body).toLowerCase();
    if (keyRes.status === 401 || AUTH_REJECT_TEXT_RE.test(keyErr)) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'xAI',
        base_url: outBaseUrl,
        summary: '实测401 Key已失效',
        probe_mode: mode,
        http_status: 401,
      };
    }
    if (keyRes.status === 200) {
      const kj = tryParseJson(keyRes.body);
      if (kj && (kj.api_key_blocked === true || kj.team_blocked === true || kj.disabled === true || kj.api_key_disabled === true)) {
        return {
          probed: true,
          tier: 'invalid',
          sub_provider: 'xAI',
          base_url: outBaseUrl,
          summary: '实测xAI Key/团队已禁用',
          probe_mode: mode,
          http_status: 200,
        };
      }
      if (kj && (kj.api_key_id || kj.team_id || Array.isArray(kj.acls))) {
        apiKeyMetaAlive = true;
      }
    }
  } catch {
    // Non-fatal: continue to /v1/models
  }

  // 2. Zero-cost model catalog (/v1/models + optional /v1/video-generation-models if video target requested)
  let modelsRes: ProbeHttpResponse | null = null;
  try {
    modelsRes = await opts.httpRequest({
      url: `${apiBase}/models`,
      method: 'GET',
      headers,
      timeoutMs: opts.timeoutMs,
    });
  } catch {
    modelsRes = null;
  }

  if (!modelsRes && !apiKeyMetaAlive) {
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: 'xAI',
      base_url: outBaseUrl,
      summary: '',
      probe_mode: mode,
    };
  }

  const modelsErr = modelsRes ? extractErrorText(modelsRes.body).toLowerCase() : '';
  if (modelsRes && (modelsRes.status === 401 || AUTH_REJECT_TEXT_RE.test(modelsErr))) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'xAI',
      base_url: outBaseUrl,
      summary: '实测401 Key已失效',
      probe_mode: mode,
      http_status: modelsRes.status,
    };
  }
  if (modelsRes && isAccountDisabled403(modelsRes.status, modelsErr)) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'xAI',
      base_url: outBaseUrl,
      summary: '实测403账号/Key禁用',
      probe_mode: mode,
      http_status: 403,
    };
  }
  if (modelsRes && modelsRes.status === 403 && /unsupported_country|region|territory/i.test(modelsErr)) {
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: 'xAI',
      base_url: outBaseUrl,
      summary: '',
      probe_mode: mode,
      http_status: 403,
    };
  }

  const models = modelsRes?.status === 200 ? extractModelsList(modelsRes.body) : [];
  const modelsLimits = modelsRes ? extractRateLimitsFromHeaders(modelsRes.headers) : {};

  // If video target model (e.g. grok-imagine-video) is requested and not already listed in /v1/models,
  // do one zero-cost check against /v1/video-generation-models and merge into catalog.
  if (
    modelsRes?.status === 200 &&
    configuredMediaTargets.some((t) => /video|imagine/i.test(t) && !models.some((m) => m.toLowerCase() === t.toLowerCase()))
  ) {
    try {
      const vidRes = await opts.httpRequest({
        url: `${apiBase}/video-generation-models`,
        method: 'GET',
        headers,
        timeoutMs: Math.min(opts.timeoutMs, 6000),
      });
      if (vidRes.status === 200) {
        const vidModels = extractModelsList(vidRes.body);
        const existingLower = new Set(models.map((m) => m.toLowerCase()));
        for (const vm of vidModels) {
          if (!existingLower.has(vm.toLowerCase())) {
            models.push(vm);
            existingLower.add(vm.toLowerCase());
          }
        }
      }
    } catch {
      // Optional zero-cost catalog check
    }
  }

  const matchedMediaTargets = configuredMediaTargets.filter((t) =>
    models.some((m) => m.toLowerCase() === t.toLowerCase()),
  );
  const matchedListedChatTarget = configuredChatTargets.find((t) =>
    models.some((m) => m.toLowerCase() === t.toLowerCase()),
  );
  const sampleModels = rankModelsForSample([...matchedMediaTargets, ...models], 16);
  const countSuffix = models.length > 0 ? `/${models.length}模型` : '';

  if (opts.zeroCostOnly) {
    if (modelsRes?.status === 200 || apiKeyMetaAlive) {
      const hintModel = shortenModelName(matchedListedChatTarget || pickTopOpenAiModel(models) || matchedMediaTargets[0] || 'grok');
      const mediaTag = matchedMediaTargets.length > 0 ? '+视频' : '';
      return {
        probed: true,
        tier: 'unverified',
        sub_provider: 'xAI',
        base_url: outBaseUrl,
        summary: `实测存活(含${hintModel}${mediaTag}${countSuffix}·未验余额)`.slice(0, 44),
        probe_mode: 'zero_cost',
        http_status: 200,
        ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
        ...modelsLimits,
      };
    }
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: 'xAI',
      base_url: outBaseUrl,
      summary: '',
      probe_mode: 'zero_cost',
      http_status: modelsRes?.status,
    };
  }

  // 3. Deep paid/balance verification using xAI chat models only (never send /chat/completions to video/image models or gpt-4o)
  const listedChatModels = models.filter((m) => m && !isXaiNonChatModel(m));
  const autoCandidates =
    listedChatModels.length > 0
      ? pickTopDownOpenAiProbeModels(listedChatModels)
      : ['grok-4.5', 'grok-3-mini'];
  const probeCandidates =
    configuredChatTargets.length > 0
      ? [
          ...configuredChatTargets,
          ...autoCandidates.filter((m) => !configuredChatSet.has(m.toLowerCase())).slice(0, 1),
        ]
      : autoCandidates;

  const buildChatPayload = (model: string, useMaxComp: boolean) =>
    JSON.stringify(
      useMaxComp
        ? { model, messages: [{ role: 'user', content: pickMinimalProbePrompt() }], max_completion_tokens: 16 }
        : { model, messages: [{ role: 'user', content: pickMinimalProbePrompt() }], max_tokens: 4 },
    );

  let lastChatRes: ProbeHttpResponse | null = null;
  for (let idx = 0; idx < probeCandidates.length; idx++) {
    const probeModel = probeCandidates[idx];
    let chatRes: ProbeHttpResponse;
    try {
      chatRes = await opts.httpRequest({
        url: `${apiBase}/chat/completions`,
        method: 'POST',
        headers,
        body: buildChatPayload(probeModel, false),
        timeoutMs: opts.timeoutMs,
      });
      if (
        chatRes.status === 400 &&
        /max_completion_tokens|unsupported_parameter.*max_tokens/i.test(extractErrorText(chatRes.body))
      ) {
        chatRes = await opts.httpRequest({
          url: `${apiBase}/chat/completions`,
          method: 'POST',
          headers,
          body: buildChatPayload(probeModel, true),
          timeoutMs: opts.timeoutMs,
        });
      }
    } catch {
      if (modelsRes?.status === 200 || apiKeyMetaAlive) {
        return {
          probed: true,
          tier: 'unverified',
          sub_provider: 'xAI',
          base_url: outBaseUrl,
          summary: `实测存活(${shortenModelName(probeModel)}·验余额超时)`.slice(0, 36),
          probe_mode: 'deep',
          http_status: 200,
          ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
          ...modelsLimits,
        };
      }
      return {
        probed: false,
        tier: 'unverified',
        sub_provider: 'xAI',
        base_url: outBaseUrl,
        summary: '',
        probe_mode: 'deep',
      };
    }

    lastChatRes = chatRes;
    const chatErr = extractErrorText(chatRes.body).toLowerCase();
    const effectiveLimits = mergeRateLimits(extractRateLimitsFromHeaders(chatRes.headers), modelsLimits);
    const formatXaiPaidResult = (usedModel: string): CredentialProbeResult => {
      const isChatTargetHit = configuredChatTargets.length > 0 && configuredChatSet.has(usedModel.toLowerCase());
      const isSteppedDownChat = configuredChatTargets.length > 0 && !isChatTargetHit;
      const missingMediaOnly =
        !isSteppedDownChat &&
        configuredChatTargets.length === 0 &&
        configuredMediaTargets.length > 0 &&
        models.length > 0 &&
        matchedMediaTargets.length === 0;
      const isLowTier = isSteppedDownChat || missingMediaOnly;
      const mediaTag = matchedMediaTargets.length > 0 ? '+视频' : '';
      const finalSamples = isChatTargetHit
        ? rankModelsForSample([usedModel, ...matchedMediaTargets, ...models], 16)
        : isSteppedDownChat
          ? rankModelsForSample(
              [usedModel, ...matchedMediaTargets, ...models.filter((m) => !configuredChatSet.has(m.toLowerCase()))],
              16,
            )
          : rankModelsForSample([usedModel, ...matchedMediaTargets, ...models], 16);
      const summaryText = isChatTargetHit
        ? `实测付费可用·顶级${shortenModelName(usedModel)}${mediaTag}${countSuffix}`
        : isSteppedDownChat
          ? `仅低阶可用·${shortenModelName(usedModel)}(无${shortenModelName(configuredChatTargets[0])})`
          : missingMediaOnly
            ? `仅低阶可用·${shortenModelName(usedModel)}(无${shortenModelName(configuredMediaTargets[0])})`
            : `实测付费可用·${shortenModelName(usedModel)}${mediaTag}${countSuffix}`;
      return {
        probed: true,
        tier: isLowTier ? 'low_tier' : 'paid',
        sub_provider: 'xAI',
        base_url: outBaseUrl,
        summary: summaryText.slice(0, 44),
        probe_mode: 'deep',
        http_status: 200,
        ...(finalSamples.length > 0 ? { models_sample: finalSamples } : {}),
        ...effectiveLimits,
      };
    };

    if (chatRes.status === 200) {
      const emb = inspectEmbeddedHttp200Error(chatRes.body);
      if (!emb.isError && isValidOpenAiChatBody(chatRes.body)) {
        return formatXaiPaidResult(probeModel);
      }
      const embLower = emb.message.toLowerCase();
      if (emb.code === 401 || AUTH_REJECT_TEXT_RE.test(embLower)) {
        return {
          probed: true,
          tier: 'invalid',
          sub_provider: 'xAI',
          base_url: outBaseUrl,
          summary: '实测401 Key已失效',
          probe_mode: 'deep',
          http_status: emb.code || 401,
        };
      }
      if (emb.code === 402 || emb.code === 429 || QUOTA_EXHAUSTED_TEXT_RE.test(embLower)) {
        return {
          probed: true,
          tier: 'free',
          sub_provider: 'xAI',
          base_url: outBaseUrl,
          summary: `实测零余额/欠费(${shortenModelName(probeModel)})`.slice(0, 36),
          probe_mode: 'deep',
          http_status: emb.code || 402,
          ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
          ...effectiveLimits,
        };
      }
    }
    if (chatRes.status === 400 && /max_tokens or model output limit was reached/i.test(chatErr)) {
      return formatXaiPaidResult(probeModel);
    }
    if (chatRes.status === 401 || AUTH_REJECT_TEXT_RE.test(chatErr)) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'xAI',
        base_url: outBaseUrl,
        summary: '实测401 Key已失效',
        probe_mode: 'deep',
        http_status: chatRes.status,
      };
    }
    const isQuotaExhausted = QUOTA_EXHAUSTED_TEXT_RE.test(chatErr);
    if (
      chatRes.status === 402 ||
      (chatRes.status === 429 && isQuotaExhausted) ||
      (chatRes.status === 400 && isQuotaExhausted) ||
      (chatRes.status === 403 && (isQuotaExhausted || /billing|not active|payment|credit|license/i.test(chatErr)))
    ) {
      return {
        probed: true,
        tier: 'free',
        sub_provider: 'xAI',
        base_url: outBaseUrl,
        summary: `实测零余额/欠费${chatRes.status}(${shortenModelName(probeModel)})`.slice(0, 36),
        probe_mode: 'deep',
        http_status: chatRes.status,
        ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
        ...effectiveLimits,
      };
    }
    if (chatRes.status === 429) {
      const isSteppedDown429 = configuredChatTargets.length > 0 && !configuredChatSet.has(probeModel.toLowerCase());
      return {
        probed: true,
        tier: isSteppedDown429 ? 'low_tier' : 'paid',
        sub_provider: 'xAI',
        base_url: outBaseUrl,
        summary: (isSteppedDown429
          ? `仅低阶限流429·${shortenModelName(probeModel)}(无${shortenModelName(configuredChatTargets[0])})`
          : `实测可用(限流429·${shortenModelName(probeModel)})`
        ).slice(0, 44),
        probe_mode: 'deep',
        http_status: 429,
        ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
        ...effectiveLimits,
      };
    }
    if (isAccountDisabled403(chatRes.status, chatErr)) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'xAI',
        base_url: outBaseUrl,
        summary: '实测403账号/Key禁用',
        probe_mode: 'deep',
        http_status: 403,
      };
    }
    if (isModelScopeError(chatRes.status, chatErr) && idx + 1 < probeCandidates.length) {
      continue;
    }
    break;
  }

  return {
    probed: false,
    tier: 'unverified',
    sub_provider: 'xAI',
    base_url: outBaseUrl,
    summary: '',
    probe_mode: 'deep',
    http_status: lastChatRes?.status,
  };
}

async function probeAnthropic(
  secret: string,
  opts: {
    zeroCostOnly: boolean;
    timeoutMs: number;
    httpRequest: ProbeHttpRequestFn;
    baseUrl?: string;
    subProvider?: string;
    exposeBaseUrl?: boolean;
    batchContext?: ProbeBatchContext;
    targetModels?: string[];
  },
): Promise<CredentialProbeResult> {
  const mode: 'deep' | 'zero_cost' = opts.zeroCostOnly ? 'zero_cost' : 'deep';
  const rawBase = (opts.baseUrl || 'https://api.anthropic.com/v1').trim().replace(/\/+$/, '');
  const apiBase = /\/messages$/i.test(rawBase)
    ? rawBase.replace(/\/messages$/i, '')
    : /\/v1$/i.test(rawBase)
      ? rawBase
      : `${rawBase}/v1`;
  const subProvider = opts.subProvider || 'Anthropic';
  const outBaseUrl = opts.exposeBaseUrl ? apiBase : '';
  const isOfficial = /api\.anthropic\.com/i.test(apiBase);
  const isOAuthToken = isOfficial && /^sk-ant-oat\d+-/i.test(secret);
  const isAdminKey = isOfficial && /^sk-ant-admin\d+-/i.test(secret);
  const headers: Record<string, string> = isOAuthToken
    ? {
        Authorization: `Bearer ${secret}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'oauth-2025-04-20',
      }
    : {
        'x-api-key': secret,
        'anthropic-version': '2023-06-01',
        ...(isOfficial ? {} : { Authorization: `Bearer ${secret}` }),
      };
  const apiHost = extractSafeLowerHost(apiBase);
  const cacheDns = Boolean(apiHost && !OFFICIAL_MULTI_TENANT_HOSTS.has(apiHost));
  const apiHostPort = extractSafeLowerHostPort(apiBase);
  const isPublicThirdParty = Boolean(!isOfficial && cacheDns && apiHost && !isPrivateOrLoopbackHost(apiHost));
  if (cacheDns && apiHost && opts.batchContext?.deadDnsHosts.has(apiHost)) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: subProvider,
      base_url: outBaseUrl,
      summary: '实测域名不存在(DNS无效)',
      probe_mode: mode,
    };
  }
  if (isPublicThirdParty && apiHostPort && opts.batchContext?.refusedHosts?.has(apiHostPort)) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: subProvider,
      base_url: outBaseUrl,
      summary: '实测端口拒绝连接(已下线)',
      probe_mode: mode,
    };
  }

  if (isAdminKey) {
    const adminSubProvider = 'Anthropic Admin';
    try {
      const adminRes = await opts.httpRequest({
        url: `${apiBase}/organizations/api_keys?limit=1`,
        method: 'GET',
        headers,
        timeoutMs: opts.timeoutMs,
      });
      if (adminRes.status === 200) {
        return {
          probed: true,
          tier: 'free',
          sub_provider: adminSubProvider,
          base_url: outBaseUrl,
          summary: 'Anthropic Admin · 仅组织管理不可推理',
          probe_mode: 'zero_cost',
          http_status: 200,
        };
      }
      if (adminRes.status === 401 || adminRes.status === 403) {
        return {
          probed: true,
          tier: 'invalid',
          sub_provider: adminSubProvider,
          base_url: outBaseUrl,
          summary: `实测${adminRes.status} Anthropic Admin Key已失效`,
          probe_mode: 'zero_cost',
          http_status: adminRes.status,
        };
      }
    } catch {
      // network error
    }
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: adminSubProvider,
      base_url: outBaseUrl,
      summary: '',
      probe_mode: 'zero_cost',
    };
  }

  let modelsRes: ProbeHttpResponse;
  try {
    modelsRes = await opts.httpRequest({
      url: `${apiBase}/models`,
      method: 'GET',
      headers,
      timeoutMs: opts.timeoutMs,
    });
  } catch (err) {
    if (cacheDns && apiHost && isDnsNotFoundError(err)) {
      opts.batchContext?.deadDnsHosts.add(apiHost);
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: '实测域名不存在(DNS无效)',
        probe_mode: mode,
      };
    }
    if (isPublicThirdParty && isConnRefusedError(err)) {
      if (apiHostPort) opts.batchContext?.refusedHosts?.add(apiHostPort);
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: '实测端口拒绝连接(已下线)',
        probe_mode: mode,
      };
    }
    return { probed: false, tier: 'unverified', sub_provider: subProvider, base_url: outBaseUrl, summary: '', probe_mode: mode };
  }

  const mErr = extractErrorText(modelsRes.body).toLowerCase();
  const mEmb = modelsRes.status === 200 ? inspectEmbeddedHttp200Error(modelsRes.body) : { isError: false, message: '' };
  const antOrgDisabledRe =
    /organization has been disabled|organization_on_hold|account has been disabled|account.*suspended|api key.*disabled|banned/i;
  if (
    modelsRes.status === 401 ||
    (mEmb.isError && (mEmb.code === 401 || AUTH_REJECT_TEXT_RE.test(mEmb.message))) ||
    AUTH_REJECT_TEXT_RE.test(mErr)
  ) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: subProvider,
      base_url: outBaseUrl,
      summary: '实测401 Key已失效',
      probe_mode: mode,
      http_status: mEmb.code || modelsRes.status,
    };
  }
  const isAntMissingScope =
    modelsRes.status === 403 &&
    /missing|scope|models:read/i.test(mErr) &&
    !/disabled|suspended|oauth_not_allowed/i.test(mErr);
  if (
    (modelsRes.status === 400 || modelsRes.status === 403) &&
    !isAntMissingScope &&
    (antOrgDisabledRe.test(mErr) ||
      (modelsRes.status === 403 && /permission_error|disabled|suspended|oauth_not_allowed/i.test(mErr)))
  ) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: subProvider,
      base_url: outBaseUrl,
      summary: /oauth_not_allowed/i.test(mErr)
        ? `实测${modelsRes.status} OAuth组织禁用`
        : `实测${modelsRes.status} 组织/Key已停用`,
      probe_mode: mode,
      http_status: modelsRes.status,
    };
  }

  const models = modelsRes.status === 200 && !mEmb.isError ? extractModelsList(modelsRes.body) : [];
  const modelsLimits = extractRateLimitsFromHeaders(modelsRes.headers);
  const sampleModels = rankModelsForSample(models, 16);
  const configuredTargets = Array.from(
    new Set((opts.targetModels || []).map((m) => String(m || '').trim()).filter(Boolean)),
  ).slice(0, 3);
  const configuredTargetSet = new Set(configuredTargets.map((m) => m.toLowerCase()));
  const matchedListedTarget = configuredTargets.find((t) =>
    models.some((m) => m.toLowerCase() === t.toLowerCase()),
  );
  const topModel = shortenModelName(
    matchedListedTarget ||
      models.find((m) => /fable-5|opus-5|sonnet-5/i.test(m)) ||
      models.find((m) => /opus-4|sonnet-4/i.test(m)) ||
      models.find((m) => /3-[57]-sonnet/i.test(m)) ||
      models[0] ||
      '',
  );

  if (opts.zeroCostOnly) {
    if (modelsRes.status === 200 && !mEmb.isError && models.length > 0) {
      return {
        probed: true,
        tier: 'unverified',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: `实测存活(${matchedListedTarget ? `含${shortenModelName(matchedListedTarget)}` : topModel || 'claude'}·未验余额)`.slice(0, 44),
        probe_mode: 'zero_cost',
        http_status: 200,
        ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
        ...modelsLimits,
      };
    }
    return { probed: false, tier: 'unverified', sub_provider: subProvider, base_url: outBaseUrl, summary: '', probe_mode: 'zero_cost' };
  }

  const antRank = (name: string): number => {
    // Dynamic future-version parsing: automatically prioritize newly released claude-*-6+ generations
    const futureAnt = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:[.-](\d+))?/i.exec(name);
    if (futureAnt) {
      const fam = futureAnt[1].toLowerCase();
      const maj = Number(futureAnt[2]);
      const min = Number(futureAnt[3] || 0);
      if (maj >= 6) {
        const famOffset = fam === 'fable' ? 0 : fam === 'opus' ? 1 : fam === 'sonnet' ? 2 : 5;
        return -1000 - maj * 100 - min * 10 + famOffset;
      }
    }
    if (/^claude-fable-5-2/i.test(name)) return 0;
    if (/^claude-opus-5-5/i.test(name)) return 1;
    if (/^claude-fable-5-1/i.test(name)) return 2;
    if (/^claude-fable-5/i.test(name)) return 3;
    if (/^claude-opus-5/i.test(name)) return 4;
    if (/^claude-sonnet-5-5/i.test(name)) return 5;
    if (/^claude-sonnet-5/i.test(name)) return 6;
    if (/^claude-opus-4-8/i.test(name)) return 7;
    if (/^claude-opus-4-7/i.test(name)) return 8;
    if (/^claude-sonnet-4-6/i.test(name)) return 9;
    if (/^claude-sonnet-4-5/i.test(name)) return 10;
    if (/^claude-sonnet-4/i.test(name)) return 11;
    if (/^claude-3-7-sonnet/i.test(name)) return 12;
    if (/^claude-3-5-sonnet/i.test(name)) return 13;
    if (/^claude-opus-4-6/i.test(name)) return 14;
    if (/^claude-opus-4-5/i.test(name)) return 15;
    if (/^claude-opus-4/i.test(name)) return 16;
    if (/^claude-haiku-5-5/i.test(name)) return 20;
    if (/^claude-haiku-4-5/i.test(name)) return 21;
    if (/^claude-3-5-haiku/i.test(name)) return 22;
    return 18;
  };
  const sortedAnt = Array.from(new Set(models)).sort((a, b) => antRank(a) - antRank(b));
  const autoAntCandidates = (() => {
    if (sortedAnt.length === 0) return ['claude-sonnet-4-20250514', 'claude-3-5-haiku-latest'];
    if (sortedAnt.length === 1) return [sortedAnt[0]];
    const anchor = sortedAnt[0];
    const fallback =
      sortedAnt.find((m, i) => i > 0 && /haiku/i.test(m)) ||
      sortedAnt.find((m, i) => i > 0 && antRank(m) !== antRank(anchor)) ||
      sortedAnt[1];
    return fallback && fallback !== anchor ? [anchor, fallback] : [anchor];
  })();
  const rawAntCandidates =
    configuredTargets.length > 0
      ? [
          ...configuredTargets,
          ...autoAntCandidates.filter((m) => !configuredTargetSet.has(m.toLowerCase())).slice(0, 1),
        ]
      : autoAntCandidates;

  let lastMsgRes: ProbeHttpResponse | null = null;
  let lastAntLimits = modelsLimits;
  for (let idx = 0; idx < rawAntCandidates.length; idx++) {
    const probeModel = rawAntCandidates[idx];
    let msgRes: ProbeHttpResponse;
    try {
      msgRes = await opts.httpRequest({
        url: `${apiBase}/messages`,
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: probeModel,
          max_tokens: 4,
          messages: [{ role: 'user', content: pickMinimalProbePrompt() }],
        }),
        timeoutMs: opts.timeoutMs,
      });
    } catch {
      if (modelsRes.status === 200 && !mEmb.isError && models.length > 0) {
        return {
          probed: true,
          tier: 'unverified',
          sub_provider: subProvider,
          base_url: outBaseUrl,
          summary: `实测存活(${topModel || 'claude'}·验余额超时)`.slice(0, 36),
          probe_mode: 'deep',
          http_status: 200,
          ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
          ...modelsLimits,
        };
      }
      return { probed: false, tier: 'unverified', sub_provider: subProvider, base_url: outBaseUrl, summary: '', probe_mode: 'deep' };
    }

    lastMsgRes = msgRes;
    const errTxt = extractErrorText(msgRes.body).toLowerCase();
    const effectiveLimits = mergeRateLimits(extractRateLimitsFromHeaders(msgRes.headers), modelsLimits);
    lastAntLimits = effectiveLimits;
    if (msgRes.status === 200) {
      const emb = inspectEmbeddedHttp200Error(msgRes.body);
      if (!emb.isError && isValidAnthropicMessageBody(msgRes.body)) {
        const isTargetHit = configuredTargets.length > 0 && configuredTargetSet.has(probeModel.toLowerCase());
        const isSteppedDown = configuredTargets.length > 0 && !isTargetHit;
        const finalSamples = isTargetHit
          ? rankModelsForSample([probeModel, ...models], 16)
          : isSteppedDown
            ? rankModelsForSample(models.filter((m) => !configuredTargetSet.has(m.toLowerCase())), 16)
            : sampleModels;
        const summaryText = isTargetHit
          ? `实测付费可用·顶级${shortenModelName(probeModel)}`
          : isSteppedDown
            ? `仅低阶可用·${shortenModelName(probeModel)}(无${shortenModelName(configuredTargets[0])})`
            : `实测付费可用·${topModel || shortenModelName(probeModel)}`;
        return {
          probed: true,
          tier: isSteppedDown ? 'low_tier' : 'paid',
          sub_provider: subProvider,
          base_url: outBaseUrl,
          summary: summaryText.slice(0, 44),
          probe_mode: 'deep',
          http_status: 200,
          ...(finalSamples.length > 0 ? { models_sample: finalSamples } : {}),
          ...effectiveLimits,
        };
      }
      const embLower = emb.message.toLowerCase();
      if (emb.code === 401 || AUTH_REJECT_TEXT_RE.test(embLower)) {
        return {
          probed: true,
          tier: 'invalid',
          sub_provider: subProvider,
          base_url: outBaseUrl,
          summary: '实测401 Key已失效',
          probe_mode: 'deep',
          http_status: emb.code || 401,
        };
      }
      if (emb.code === 402 || emb.code === 429 || QUOTA_EXHAUSTED_TEXT_RE.test(embLower)) {
        return {
          probed: true,
          tier: 'free',
          sub_provider: subProvider,
          base_url: outBaseUrl,
          summary: `实测无余额/受限(${topModel || 'claude'})`.slice(0, 36),
          probe_mode: 'deep',
          http_status: emb.code || 402,
          ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
          ...effectiveLimits,
        };
      }
      return {
        probed: false,
        tier: 'unverified',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: '',
        probe_mode: 'deep',
        http_status: emb.code || 200,
      };
    }
    if (msgRes.status === 401 || AUTH_REJECT_TEXT_RE.test(errTxt)) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: '实测401 Key已失效',
        probe_mode: 'deep',
        http_status: msgRes.status,
      };
    }
    if (
      (msgRes.status === 400 || msgRes.status === 403) &&
      (antOrgDisabledRe.test(errTxt) || /oauth_not_allowed/i.test(errTxt))
    ) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: /oauth_not_allowed/i.test(errTxt)
          ? `实测${msgRes.status} OAuth组织禁用`
          : `实测${msgRes.status} 组织/Key已停用`,
        probe_mode: 'deep',
        http_status: msgRes.status,
      };
    }
    if (
      /credit balance is too low|insufficient|billing|upgrade|purchase credits/i.test(errTxt) ||
      QUOTA_EXHAUSTED_TEXT_RE.test(errTxt) ||
      msgRes.status === 402
    ) {
      return {
        probed: true,
        tier: 'free',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: `实测无余额(Credit不足·${topModel || 'claude'})`.slice(0, 36),
        probe_mode: 'deep',
        http_status: msgRes.status,
        ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
        ...effectiveLimits,
      };
    }
    if (msgRes.status === 429) {
      const isSteppedDown429 = configuredTargets.length > 0 && !configuredTargetSet.has(probeModel.toLowerCase());
      return {
        probed: true,
        tier: isSteppedDown429 ? 'low_tier' : 'paid',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: (isSteppedDown429
          ? `仅低阶限流429·${shortenModelName(probeModel)}(无${shortenModelName(configuredTargets[0])})`
          : `实测可用(限流429·${topModel || 'claude'})`
        ).slice(0, 44),
        probe_mode: 'deep',
        http_status: 429,
        ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
        ...effectiveLimits,
      };
    }
    if (isModelScopeError(msgRes.status, errTxt)) {
      if (idx + 1 < rawAntCandidates.length) continue;
      break;
    }
    if (msgRes.status === 403) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: subProvider,
        base_url: outBaseUrl,
        summary: '实测403权限受限/禁用',
        probe_mode: 'deep',
        http_status: msgRes.status,
      };
    }
    break;
  }

  const modelsAlive = modelsRes.status === 200 && !mEmb.isError && models.length > 0;
  return {
    probed: modelsAlive,
    tier: 'unverified',
    sub_provider: subProvider,
    base_url: outBaseUrl,
    summary: modelsAlive ? `实测存活(${topModel || 'claude'}·${lastMsgRes?.status || 'err'})`.slice(0, 36) : '',
    probe_mode: 'deep',
    http_status: lastMsgRes?.status,
    ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
    ...lastAntLimits,
  };
}

async function probeOpenRouter(
  secret: string,
  opts: { zeroCostOnly: boolean; timeoutMs: number; httpRequest: ProbeHttpRequestFn; targetModels?: string[] },
): Promise<CredentialProbeResult> {
  const mode: 'deep' | 'zero_cost' = opts.zeroCostOnly ? 'zero_cost' : 'deep';
  let res: ProbeHttpResponse;
  try {
    res = await opts.httpRequest({
      url: 'https://openrouter.ai/api/v1/auth/key',
      method: 'GET',
      headers: { Authorization: `Bearer ${secret}` },
      timeoutMs: opts.timeoutMs,
    });
  } catch {
    return { probed: false, tier: 'unverified', sub_provider: 'OpenRouter', base_url: '', summary: '', probe_mode: mode };
  }

  if (res.status === 401 || res.status === 403) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'OpenRouter',
      base_url: '',
      summary: `实测${res.status} Key已失效`,
      probe_mode: mode,
      http_status: res.status,
    };
  }
  if (res.status !== 200) {
    return { probed: false, tier: 'unverified', sub_provider: 'OpenRouter', base_url: '', summary: '', probe_mode: mode };
  }

  const json = tryParseJson(res.body);
  const data = (json?.data && typeof json.data === 'object' ? json.data : json) as Record<string, unknown> | null;
  if (!data) {
    return {
      probed: true,
      tier: 'unverified',
      sub_provider: 'OpenRouter',
      base_url: '',
      summary: '实测存活(响应格式异常)',
      probe_mode: mode,
      http_status: 200,
    };
  }

  const isFree = data.is_free_tier === true;
  const limitRemaining = typeof data.limit_remaining === 'number' ? data.limit_remaining : null;
  const usage = typeof data.usage === 'number' ? data.usage : 0;
  const usageDaily = typeof data.usage_daily === 'number' ? data.usage_daily : 0;
  const usageMonthly = typeof data.usage_monthly === 'number' ? data.usage_monthly : 0;

  const fmtUsdCompact = (v: number): string => {
    if (v >= 100) return `$${Math.round(v)}`;
    if (v >= 10) return `$${v.toFixed(1).replace(/\.0$/, '')}`;
    return `$${v.toFixed(2)}`;
  };
  const paceParts: string[] = [];
  if (usageDaily > 0) paceParts.push(`日${fmtUsdCompact(usageDaily)}`);
  if (usageMonthly > 0) paceParts.push(`月${fmtUsdCompact(usageMonthly)}`);
  if (limitRemaining === null && usage > 0) paceParts.push(`累${fmtUsdCompact(usage)}`);
  const pace = paceParts.join('/');

  if (limitRemaining !== null) {
    if (limitRemaining <= 0) {
      return {
        probed: true,
        tier: 'free',
        sub_provider: 'OpenRouter',
        base_url: '',
        summary: '实测OpenRouter额度耗尽($0)',
        probe_mode: mode,
        http_status: 200,
      };
    }
    if (limitRemaining < 0.01) {
      return {
        probed: true,
        tier: 'free',
        sub_provider: 'OpenRouter',
        base_url: '',
        summary: `实测OpenRouter单Key余额不足(<$0.01${pace ? `·${pace}` : ''})`.slice(0, 52),
        probe_mode: mode,
        http_status: 200,
      };
    }
    return {
      probed: true,
      tier: isFree ? 'free' : 'paid',
      sub_provider: 'OpenRouter',
      base_url: '',
      summary: isFree
        ? `实测免费层(余$${limitRemaining.toFixed(2)})`
        : `实测付费可用(余$${limitRemaining.toFixed(2)}${pace ? `·${pace}` : ''})`.slice(0, 52),
      probe_mode: mode,
      http_status: 200,
    };
  }

  if (isFree) {
    return {
      probed: true,
      tier: 'free',
      sub_provider: 'OpenRouter',
      base_url: '',
      summary: '实测OpenRouter免费层',
      probe_mode: mode,
      http_status: 200,
    };
  }

  // Zero-cost check for account-level credits when key has no per-key spending limit
  let acctRem: number | null = null;
  try {
    const credRes = await opts.httpRequest({
      url: 'https://openrouter.ai/api/v1/credits',
      method: 'GET',
      headers: { Authorization: `Bearer ${secret}` },
      timeoutMs: Math.min(opts.timeoutMs, 5_000),
    });
    if (credRes.status === 200) {
      const cj = tryParseJson(credRes.body);
      const cd = (cj?.data && typeof cj.data === 'object' ? cj.data : cj) as Record<string, unknown> | null;
      if (cd && typeof cd.total_credits === 'number' && typeof cd.total_usage === 'number') {
        acctRem = Math.max(0, cd.total_credits - cd.total_usage);
      }
    }
  } catch {
    // Non-fatal: fallback to spend-pace summary (also protects strict router mocks)
  }

  if (acctRem !== null && acctRem < 0.01) {
    return {
      probed: true,
      tier: 'free',
      sub_provider: 'OpenRouter',
      base_url: '',
      summary: (
        acctRem <= 0
          ? `实测OpenRouter余额耗尽($0${pace ? `·${pace}` : ''})`
          : `实测OpenRouter余额不足(<$0.01${pace ? `·${pace}` : ''})`
      ).slice(0, 52),
      probe_mode: mode,
      http_status: 200,
    };
  }

  const paidSummary =
    acctRem !== null
      ? `实测付费可用(余$${acctRem.toFixed(2)}${pace ? `·${pace}` : ''})`
      : `实测付费·无上限(${pace || `累$${usage.toFixed(2)}`})`;

  const configuredOrTargets = Array.from(
    new Set((opts.targetModels || []).map((m) => String(m || '').trim()).filter(Boolean)),
  ).slice(0, 6);
  if (!opts.zeroCostOnly && configuredOrTargets.length > 0) {
    let sawHttpError = false;
    let lastErrStatus = 0;
    let saw401 = false;
    for (const targetModel of configuredOrTargets) {
      try {
        const chatRes = await opts.httpRequest({
          url: 'https://openrouter.ai/api/v1/chat/completions',
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secret}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: targetModel,
            messages: [{ role: 'user', content: pickMinimalProbePrompt() }],
            max_tokens: 4,
          }),
          timeoutMs: Math.min(opts.timeoutMs, 10_000),
        });
        if (chatRes.status === 200) {
          const emb = inspectEmbeddedHttp200Error(chatRes.body);
          if (!emb.isError && isValidOpenAiChatBody(chatRes.body)) {
            return {
              probed: true,
              tier: 'paid',
              sub_provider: 'OpenRouter',
              base_url: '',
              summary: `${paidSummary}·${shortenModelName(targetModel)}`.slice(0, 56),
              probe_mode: mode,
              http_status: 200,
              models_sample: [targetModel],
            };
          }
          sawHttpError = true;
          lastErrStatus = emb.code || 400;
          continue;
        }
        if (chatRes.status === 401) {
          saw401 = true;
          return {
            probed: true,
            tier: 'invalid',
            sub_provider: 'OpenRouter',
            base_url: '',
            summary: `实测401 Key不可调用`,
            probe_mode: mode,
            http_status: 401,
          };
        }
        if (chatRes.status === 402) {
          // 402 indicates account-level insufficient credits; early-stop to avoid redundant calls on remaining targets.
          sawHttpError = true;
          lastErrStatus = 402;
          break;
        }
        // 403/404/400/429 on one flagship target: keep trying other configured flagship targets
        sawHttpError = true;
        lastErrStatus = chatRes.status;
      } catch {
        // Non-fatal network error: continue trying other configured targets
      }
    }
    if (sawHttpError && !saw401) {
      if (lastErrStatus === 402) {
        return {
          probed: true,
          tier: 'free',
          sub_provider: 'OpenRouter',
          base_url: '',
          summary: '实测OpenRouter额度不足(402·无目标顶级模型)'.slice(0, 52),
          probe_mode: mode,
          http_status: 402,
        };
      }
      return {
        probed: true,
        tier: 'low_tier',
        sub_provider: 'OpenRouter',
        base_url: '',
        summary: `仅低阶可用(${lastErrStatus}·无目标顶级模型)`.slice(0, 52),
        probe_mode: mode,
        http_status: lastErrStatus || 403,
      };
    }
  }

  return {
    probed: true,
    tier: 'paid',
    sub_provider: 'OpenRouter',
    base_url: '',
    summary: paidSummary.slice(0, 52),
    probe_mode: mode,
    http_status: 200,
  };
}

async function probeGemini(
  secret: string,
  opts: {
    zeroCostOnly: boolean;
    deepAudit?: boolean;
    timeoutMs: number;
    httpRequest: ProbeHttpRequestFn;
    targetModels?: string[];
  },
): Promise<CredentialProbeResult> {
  const mode: 'deep' | 'zero_cost' = opts.zeroCostOnly ? 'zero_cost' : 'deep';
  let modelsRes: ProbeHttpResponse;
  try {
    modelsRes = await opts.httpRequest({
      url: `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(secret)}`,
      method: 'GET',
      timeoutMs: opts.timeoutMs,
    });
  } catch {
    return { probed: false, tier: 'unverified', sub_provider: 'Gemini', base_url: '', summary: '', probe_mode: mode };
  }

  const errTxt = extractErrorText(modelsRes.body).toLowerCase();
  if (modelsRes.status === 400 || modelsRes.status === 401 || modelsRes.status === 403) {
    if (modelsRes.status === 401 || /api_key_invalid|api key not valid|expired|deleted|unauthenticated/i.test(errTxt)) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'Gemini',
        base_url: '',
        summary: '实测Key无效/已失效',
        probe_mode: mode,
        http_status: modelsRes.status,
      };
    }
    if (/service_disabled|has not been used|blocked|referer|ip address|restricted/i.test(errTxt)) {
      return {
        probed: true,
        tier: 'free',
        sub_provider: 'Google Maps/受限',
        base_url: '',
        summary: '实测未开通Gemini(仅Maps/受限)',
        probe_mode: mode,
        http_status: modelsRes.status,
      };
    }
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'Gemini',
      base_url: '',
      summary: `实测${modelsRes.status}不可用`,
      probe_mode: mode,
      http_status: modelsRes.status,
    };
  }

  if (modelsRes.status !== 200) {
    return { probed: false, tier: 'unverified', sub_provider: 'Gemini', base_url: '', summary: '', probe_mode: mode };
  }

  const models = extractModelsList(modelsRes.body);
  const modelsLimits = extractRateLimitsFromHeaders(modelsRes.headers);
  const isGeminiFreeTier4h = (name: string): boolean =>
    /^gemini-4(?:\.\d+)?-(?:hydrogen|h)(?:$|[-.])/i.test(name.trim());
  const isGeminiPaidSeries4Plus = (name: string): boolean => {
    const clean = name.trim();
    if (!/^gemini-(?:[4-9]|\d{2,})(?:[-.]|$)/i.test(clean)) return false;
    if (isGeminiFreeTier4h(clean)) return false;
    if (/embedding|imagen|veo|aqa|tts|audio|image|transcribe|computer-use/i.test(clean)) return false;
    return true;
  };
  const configuredGemTargets = (opts.targetModels || [])
    .map((m) => String(m || '').trim())
    .filter((m) => Boolean(m) && !isGeminiFreeTier4h(m));
  const primaryTarget = configuredGemTargets[0] || 'gemini-4-neon';
  const primaryLower = primaryTarget.toLowerCase();
  const isDefaultNeon = primaryLower === 'gemini-4-neon';
  const primaryShort = isDefaultNeon ? '4-neon' : shortenModelName(primaryTarget);
  const listedPaidSeries4 = models.filter((m) => isGeminiPaidSeries4Plus(m));
  const stage1Targets = Array.from(
    new Set([
      ...(configuredGemTargets.length > 0 ? configuredGemTargets : ['gemini-4-neon']),
      ...listedPaidSeries4,
    ]),
  ).slice(0, 3);
  const hasNeonListed = models.some(
    (m) =>
      stage1Targets.some((t) => m.toLowerCase() === t.toLowerCase() || m.toLowerCase().includes(t.toLowerCase())) ||
      isGeminiPaidSeries4Plus(m),
  );
  const sampleModels = rankModelsForSample(models, 16);
  const topModel = shortenModelName(
    models.find((m) => m.toLowerCase().includes(primaryLower)) ||
      models.find((m) => /gemini-4-neon/i.test(m)) ||
      listedPaidSeries4[0] ||
      models.find((m) => /gemini-3/i.test(m)) ||
      models.find((m) => /gemini-2\.5-pro/i.test(m)) ||
      models.find((m) => /gemini-2\.5-flash/i.test(m)) ||
      models.find((m) => /gemini-2\.0-flash/i.test(m)) ||
      models.find((m) => /gemini-1\.5-pro/i.test(m)) ||
      models[0] ||
      'gemini',
  );

  if (opts.zeroCostOnly) {
    return {
      probed: true,
      tier: 'unverified',
      sub_provider: 'Gemini',
      base_url: '',
      summary: (
        hasNeonListed
          ? `实测Gemini大额候选·含${primaryShort}(未验配额)`
          : `实测Gemini存活(${topModel}·无${primaryShort}·未验配额)`
      ).slice(0, 44),
      probe_mode: 'zero_cost',
      http_status: 200,
      ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
      ...modelsLimits,
    };
  }

  // Stage 1 (Top-Down Early-Exit): probe flagship Gemini 4+ paid models (excluding free-tier 4h/hydrogen).
  const failedStage1Models = new Set<string>();
  const shouldProbePrimary =
    hasNeonListed || models.length === 0 || (!isDefaultNeon && configuredGemTargets.length > 0);
  if (!shouldProbePrimary) {
    failedStage1Models.add(primaryLower);
  }
  let neonState: 'big' | 'small' | 'rate_limited' | 'unknown' = shouldProbePrimary ? 'unknown' : 'small';
  let neonLimits: { rate_limit_tpm?: number; rate_limit_rpm?: number } = {};
  if (shouldProbePrimary) {
    for (const candidateModel of stage1Targets) {
      if (
        models.length > 0 &&
        candidateModel.toLowerCase() !== primaryLower &&
        !models.some((m) => m.toLowerCase() === candidateModel.toLowerCase()) &&
        !configuredGemTargets.some((t) => t.toLowerCase() === candidateModel.toLowerCase())
      ) {
        continue;
      }
      try {
        const neonRes = await opts.httpRequest({
          url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidateModel)}:generateContent?key=${encodeURIComponent(secret)}`,
          method: 'POST',
          body: JSON.stringify({
            contents: [{ parts: [{ text: pickMinimalProbePrompt() }] }],
            generationConfig: { maxOutputTokens: 8 },
          }),
          timeoutMs: opts.timeoutMs,
        });
        neonLimits = mergeRateLimits(extractRateLimitsFromHeaders(neonRes.headers), neonLimits);
        const nErr = extractErrorText(neonRes.body).toLowerCase();
        if (neonRes.status === 200 && isValidGeminiGenerateBody(neonRes.body)) {
          const hitShort =
            candidateModel.toLowerCase() === 'gemini-4-neon' ? '4-neon' : shortenModelName(candidateModel);
          const finalSamples = rankModelsForSample([candidateModel, ...models], 16);
          return {
            probed: true,
            tier: 'paid',
            sub_provider: 'Gemini',
            base_url: '',
            summary: `实测Gemini大额可用·支持${hitShort}`.slice(0, 44),
            probe_mode: 'deep',
            http_status: 200,
            ...(finalSamples.length > 0 ? { models_sample: finalSamples } : {}),
            ...mergeRateLimits(neonLimits, modelsLimits),
          };
        }
        if (neonRes.status === 401 || ((neonRes.status === 400 || neonRes.status === 403) && /api_key_invalid|expired/i.test(nErr))) {
          return {
            probed: true,
            tier: 'invalid',
            sub_provider: 'Gemini',
            base_url: '',
            summary: '实测Key无效/已失效',
            probe_mode: 'deep',
            http_status: neonRes.status,
          };
        }
        if (neonRes.status === 429) {
          if (/limit:\s*0|quota|free|exceeded|resource_exhausted/i.test(nErr)) {
            failedStage1Models.add(candidateModel.toLowerCase());
            if (neonState !== 'rate_limited') neonState = 'small';
          } else {
            neonState = 'rate_limited';
          }
        } else if (neonRes.status === 404 || neonRes.status === 403 || neonRes.status === 400) {
          failedStage1Models.add(candidateModel.toLowerCase());
          if (neonState !== 'rate_limited') neonState = 'small';
        }
      } catch {
        if (neonState === 'unknown') neonState = 'unknown';
      }
    }
  }
  if (neonState === 'small') {
    failedStage1Models.add(primaryLower);
  }

  // Stage 2: step down once to active chat models (max 2 attempts, retry only on 404)
  const gemRank = (name: string): number => {
    if (/^gemini-3\.5-flash-lite$/i.test(name)) return 0;
    if (/^gemini-3\.1-flash-lite$/i.test(name)) return 1;
    if (/^gemini-3\.1-flash-lite-preview$/i.test(name)) return 2;
    if (/^gemini-2\.5-flash$/i.test(name)) return 3;
    if (/^gemini-2\.5-flash-lite$/i.test(name)) return 4;
    if (/^gemini-2\.0-flash$/i.test(name)) return 5;
    if (/^gemini-3-flash-preview$/i.test(name)) return 6;
    if (/^gemini-3\.5-flash$/i.test(name)) return 7;
    if (/^gemini-3\.7-flash/i.test(name)) return 8;
    if (/^gemini-3\.8-flash/i.test(name)) return 9;
    if (/^gemini-3\.1-pro-preview$/i.test(name)) return 10;
    if (/^gemini-3-pro/i.test(name)) return 11;
    if (/^gemini-2\.5-pro$/i.test(name)) return 12;
    if (/^gemini-4-(?:argon|carbon|hydrogen)/i.test(name)) return 13;
    return 15;
  };
  const chatCandidates = models
    .filter(
      (m) =>
        /^gemini-/i.test(m) &&
        m.toLowerCase() !== primaryLower &&
        !/embedding|imagen|veo|aqa|tts|audio|image|transcribe|computer-use/i.test(m),
    )
    .sort((a, b) => gemRank(a) - gemRank(b));
  const fastLite =
    chatCandidates.find((m) => /^gemini-3\.5-flash-lite$/i.test(m)) ||
    chatCandidates.find((m) => /^gemini-3\.1-flash-lite(?:-preview)?$/i.test(m));
  const gaFlash =
    chatCandidates.find((m) => /^gemini-2\.5-flash$/i.test(m)) ||
    chatCandidates.find((m) => /^gemini-2\.0-flash$/i.test(m));
  const rawFallbacks =
    chatCandidates.length > 0 ? chatCandidates : ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash'];
  const fallbackModels = Array.from(
    new Set([fastLite, gaFlash, ...rawFallbacks].filter((m): m is string => Boolean(m))),
  ).slice(0, 3);

  let lastGenRes: ProbeHttpResponse | null = null;
  let lastProbeModel = fallbackModels[0] || 'gemini-3.1-flash-lite';
  const baseLimits = mergeRateLimits(neonLimits, modelsLimits);

  const formatLowTierTag = (name: string): string => {
    if (/^gemini-3\.8-flash$/i.test(name)) return '3.8-flash';
    if (isGeminiFreeTier4h(name)) return '4H';
    return shortenModelName(name);
  };

  for (let idx = 0; idx < fallbackModels.length; idx++) {
    const probeModel = fallbackModels[idx];
    lastProbeModel = probeModel;
    let genRes: ProbeHttpResponse;
    try {
      genRes = await opts.httpRequest({
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(probeModel)}:generateContent?key=${encodeURIComponent(secret)}`,
        method: 'POST',
        body: JSON.stringify({
          contents: [{ parts: [{ text: pickMinimalProbePrompt() }] }],
          generationConfig: { maxOutputTokens: 8 },
        }),
        timeoutMs: opts.timeoutMs,
      });
    } catch {
      if (idx + 1 < fallbackModels.length) continue;
      return {
        probed: true,
        tier: 'unverified',
        sub_provider: 'Gemini',
        base_url: '',
        summary: `实测Gemini存活(${topModel}·探测超时)`.slice(0, 36),
        probe_mode: 'deep',
        http_status: 200,
        ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
        ...baseLimits,
      };
    }

    lastGenRes = genRes;
    const gErr = extractErrorText(genRes.body).toLowerCase();
    let effectiveLimits = mergeRateLimits(extractRateLimitsFromHeaders(genRes.headers), baseLimits);
    if (genRes.status === 200 && isValidGeminiGenerateBody(genRes.body)) {
      const rejectedModels = new Set<string>(failedStage1Models);
      const shortUsed = shortenModelName(probeModel);
      const isPaidRateLimited = neonState === 'rate_limited';
      const verifiedLowTier: string[] = [];
      const busyLowTier: string[] = [];
      const rejectedLowTier: string[] = [];
      let extraLowTargets: string[] = [];

      if (!isPaidRateLimited) {
        if (/^gemini-3\.8-flash$/i.test(probeModel) || isGeminiFreeTier4h(probeModel)) {
          verifiedLowTier.push(probeModel);
        }
        if (opts.deepAudit === true) {
          const cand38 = models.find((m) => /^gemini-3\.8-flash$/i.test(m));
          const cand4h = models.find((m) => isGeminiFreeTier4h(m));
          extraLowTargets = [cand38, cand4h].filter(
            (m): m is string =>
              Boolean(m) &&
              m!.toLowerCase() !== probeModel.toLowerCase() &&
              !rejectedModels.has(m!.toLowerCase()),
          );
          if (extraLowTargets.length > 0) {
            const extraResults = await Promise.all(
              extraLowTargets.map(async (m) => {
                try {
                  const r = await opts.httpRequest({
                    url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(secret)}`,
                    method: 'POST',
                    body: JSON.stringify({
                      contents: [{ parts: [{ text: pickMinimalProbePrompt() }] }],
                      generationConfig: { maxOutputTokens: 4 },
                    }),
                    timeoutMs: Math.min(opts.timeoutMs, 6000),
                  });
                  return { m, res: r };
                } catch {
                  return { m, res: null };
                }
              }),
            );
            for (const { m, res: r } of extraResults) {
              if (!r) continue;
              effectiveLimits = mergeRateLimits(extractRateLimitsFromHeaders(r.headers), effectiveLimits);
              const rErr = extractErrorText(r.body).toLowerCase();
              if (r.status === 200 && isValidGeminiGenerateBody(r.body)) {
                verifiedLowTier.push(m);
              } else if (r.status === 503) {
                busyLowTier.push(m);
              } else if (r.status === 429) {
                if (/limit:\s*0|quota|free|exceeded|resource_exhausted/i.test(rErr)) {
                  rejectedModels.add(m.toLowerCase());
                  rejectedLowTier.push(m);
                } else {
                  busyLowTier.push(m);
                }
              } else if (r.status === 404 || r.status === 403 || r.status === 400) {
                rejectedModels.add(m.toLowerCase());
                rejectedLowTier.push(m);
              }
            }
          }
        }
      }

      const cleanedModels = models.filter((m) => !rejectedModels.has(m.toLowerCase()));
      const finalSamples = rankModelsForSample([...verifiedLowTier, ...cleanedModels], 16);
      const summaryText = isPaidRateLimited
        ? `实测Gemini可用(${primaryShort}限流)·${shortUsed}`
        : verifiedLowTier.length > 0
          ? `仅低阶可用(无${primaryShort})·可跑${verifiedLowTier.map(formatLowTierTag).join('+')}`
          : busyLowTier.length > 0
            ? `仅低阶可用(无${primaryShort})·${shortUsed}(${busyLowTier.map(formatLowTierTag).join('/')}忙)`
            : extraLowTargets.length > 0 && rejectedLowTier.length === extraLowTargets.length
              ? `仅低阶可用(无${primaryShort}/${rejectedLowTier.map(formatLowTierTag).join('/')})·${shortUsed}`
              : `仅低阶可用(无${primaryShort})·${shortUsed}`;
      return {
        probed: true,
        tier: isPaidRateLimited ? 'paid' : 'low_tier',
        sub_provider: 'Gemini',
        base_url: '',
        summary: summaryText.slice(0, 52),
        probe_mode: 'deep',
        http_status: 200,
        ...(finalSamples.length > 0 ? { models_sample: finalSamples } : {}),
        ...effectiveLimits,
      };
    }
    if (genRes.status === 402) {
      return {
        probed: true,
        tier: 'free',
        sub_provider: 'Gemini',
        base_url: '',
        summary: `实测Gemini无额度/欠费402(${shortenModelName(probeModel)})`.slice(0, 36),
        probe_mode: 'deep',
        http_status: 402,
        ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
        ...effectiveLimits,
      };
    }
    if (genRes.status === 429 || /resource_exhausted|quota/i.test(gErr)) {
      const cleanedStage1Samples = rankModelsForSample(
        models.filter((m) => !failedStage1Models.has(m.toLowerCase())),
        16,
      );
      const isQuotaDepleted = /resource_exhausted|quota|limit:\s*0|free_tier|billing|insufficient/i.test(gErr);
      if (genRes.status === 429 && !isQuotaDepleted) {
        const isPaidRateLimited = neonState === 'rate_limited';
        return {
          probed: true,
          tier: isPaidRateLimited ? 'paid' : 'low_tier',
          sub_provider: 'Gemini',
          base_url: '',
          summary: (isPaidRateLimited
            ? `实测Gemini可用(限流429·${shortenModelName(probeModel)})`
            : `仅低阶限流429(无${primaryShort}·${shortenModelName(probeModel)})`
          ).slice(0, 44),
          probe_mode: 'deep',
          http_status: 429,
          ...(cleanedStage1Samples.length > 0 ? { models_sample: cleanedStage1Samples } : {}),
          ...effectiveLimits,
        };
      }
      return {
        probed: true,
        tier: 'free',
        sub_provider: 'Gemini',
        base_url: '',
        summary: `实测Gemini配额耗尽429(${shortenModelName(probeModel)})`.slice(0, 36),
        probe_mode: 'deep',
        http_status: genRes.status,
        ...(cleanedStage1Samples.length > 0 ? { models_sample: cleanedStage1Samples } : {}),
        ...effectiveLimits,
      };
    }
    if (genRes.status === 401) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'Gemini',
        base_url: '',
        summary: '实测Key无效/已失效',
        probe_mode: 'deep',
        http_status: 401,
      };
    }
    if (genRes.status === 400 || genRes.status === 403) {
      if (/api_key_invalid|expired/i.test(gErr)) {
        return { probed: true, tier: 'invalid', sub_provider: 'Gemini', base_url: '', summary: '实测Key无效/已失效', probe_mode: 'deep', http_status: genRes.status };
      }
      if (isModelScopeError(genRes.status, gErr)) {
        if (idx + 1 < fallbackModels.length) continue;
        break;
      }
      return {
        probed: true,
        tier: 'free',
        sub_provider: 'Gemini',
        base_url: '',
        summary: `实测Gemini受限${genRes.status}`,
        probe_mode: 'deep',
        http_status: genRes.status,
        ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
        ...effectiveLimits,
      };
    }
    if ((genRes.status === 404 || genRes.status >= 500) && idx + 1 < fallbackModels.length) {
      continue;
    }
    break;
  }

  return {
    probed: true,
    tier: 'unverified',
    sub_provider: 'Gemini',
    base_url: '',
    summary: `实测Gemini存活(${shortenModelName(lastProbeModel) || topModel}·${lastGenRes?.status || 404})`.slice(0, 36),
    probe_mode: 'deep',
    http_status: lastGenRes?.status || 404,
    ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
    ...baseLimits,
  };
}

async function probeGitHub(
  secret: string,
  opts: { zeroCostOnly: boolean; timeoutMs: number; httpRequest: ProbeHttpRequestFn },
): Promise<CredentialProbeResult> {
  const mode: 'deep' | 'zero_cost' = opts.zeroCostOnly ? 'zero_cost' : 'deep';
  let res: ProbeHttpResponse;
  try {
    res = await opts.httpRequest({
      url: 'https://api.github.com/user',
      method: 'GET',
      headers: {
        Authorization: `Bearer ${secret}`,
        Accept: 'application/vnd.github+json',
      },
      timeoutMs: opts.timeoutMs,
    });
  } catch {
    return { probed: false, tier: 'unverified', sub_provider: 'GitHub', base_url: '', summary: '', probe_mode: mode };
  }

  if (res.status === 401) {
    return { probed: true, tier: 'invalid', sub_provider: 'GitHub', base_url: '', summary: '实测401 Token已失效', probe_mode: mode, http_status: 401 };
  }
  if (res.status === 200) {
    const j = tryParseJson(res.body);
    const login = String(j?.login || '').trim();
    return {
      probed: true,
      tier: 'paid',
      sub_provider: 'GitHub',
      base_url: '',
      summary: login ? `实测有效 · @${login}`.slice(0, 36) : '实测GitHub Token有效',
      probe_mode: mode,
      http_status: 200,
    };
  }
  return { probed: false, tier: 'unverified', sub_provider: 'GitHub', base_url: '', summary: '', probe_mode: mode, http_status: res.status };
}

function extractAzureCandidateDeployments(ctxText: string): string[] {
  if (!ctxText) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const clean = raw.trim().replace(/^['"`(]+|['"`),;]+$/g, '');
    if (!clean || clean.length < 3 || clean.length > 48) return;
    if (/^(?:chat|emb|embedding|text|model|models|deployments?|api-key|bearer|apim|https?|azure|200|401|403|429)$/i.test(clean)) return;
    if (/embed|ada-002|whisper|dall-e|tts|moderation|rerank/i.test(clean)) return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      found.push(clean);
    }
  };
  const explicitMatch = /(?:deployments?|models?)\s*[:=]\s*([^|\n]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = explicitMatch.exec(ctxText)) !== null) {
    for (const part of m[1].split(/[,/;，\s]+/)) {
      if (/^[A-Za-z][A-Za-z0-9._-]{2,47}$/.test(part.trim())) {
        push(part.trim());
      }
    }
  }
  const modelTokenRe = /\b((?:gpt-[345][a-z0-9._-]*|o[134](?:-[a-z0-9._-]+)?|claude-[a-z0-9._-]+|deepseek-[a-z0-9._-]+|llama-[a-z0-9._-]+|phi-[a-z0-9._-]+|mistral-[a-z0-9._-]+))\b/gi;
  while ((m = modelTokenRe.exec(ctxText)) !== null) {
    push(m[1]);
  }
  // Prefer cheapest/most reliable chat models first
  const score = (name: string): number => {
    if (/^gpt-4o-mini/i.test(name)) return 0;
    if (/^gpt-4\.1-mini|^gpt-4\.1-nano/i.test(name)) return 1;
    if (/^gpt-4o/i.test(name)) return 2;
    if (/^gpt-5/i.test(name)) return 3;
    return 4;
  };
  return found.sort((a, b) => score(a) - score(b));
}

function isValidAnthropicMessagesBody(body: string): boolean {
  const j = tryParseJson(body);
  if (!j) return false;
  if (Array.isArray(j.choices)) return false;
  return (
    Array.isArray(j.content) ||
    j.type === 'message' ||
    (typeof j.id === 'string' && j.id.startsWith('msg_'))
  );
}

async function probeAzureOpenAi(
  secret: string,
  item: AggregatedCredentialItem,
  opts: {
    zeroCostOnly: boolean;
    timeoutMs: number;
    httpRequest: ProbeHttpRequestFn;
    allowPrivate: boolean;
    checkExtraCapabilities?: boolean;
    batchContext?: ProbeBatchContext;
    targetModelsOpenAi?: string[];
    targetModelsClaude?: string[];
  },
): Promise<CredentialProbeResult> {
  const mode: 'deep' | 'zero_cost' = opts.zeroCostOnly ? 'zero_cost' : 'deep';
  const [rawResource = '', apiKey = '', rawThird = ''] = secret.split('|').map((s) => s.trim());
  const cleanRes = rawResource.replace(/\/+$/, '');
  const isValidAzureApiVersion = /^(?:v1|202\d-\d{2}-\d{2}(?:-preview)?)$/i.test(rawThird);
  const apiVersion = isValidAzureApiVersion ? rawThird : '2025-01-04-preview';
  const thirdHintsAnthropic = /anthropic|x-api-key|claude/i.test(rawThird);
  if (!cleanRes || !apiKey || !isSafePublicProbeUrl(cleanRes, opts.allowPrivate)) {
    return { probed: false, tier: 'unverified', sub_provider: 'Azure OpenAI', base_url: cleanRes, summary: '', probe_mode: mode };
  }
  const resourceHost = extractSafeLowerHost(cleanRes);
  if (resourceHost && opts.batchContext?.deadDnsHosts.has(resourceHost)) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'Azure OpenAI',
      base_url: cleanRes,
      summary: '实测Azure域名不存在(资源已删)',
      probe_mode: mode,
    };
  }

  const ctxText = `${item.context_snippet || ''}\n${item.note || ''}${!isValidAzureApiVersion && rawThird ? `\n${rawThird}` : ''}`;
  const isApimHost = /\.azure-api\.net/i.test(cleanRes);
  const ctxMentionsBearer = /authorization\s*:\s*bearer/i.test(ctxText);
  const ctxMentionsOcpApim = /ocp-apim-subscription-key/i.test(ctxText);
  const preferBearer = ctxMentionsBearer || /\bapim\b/i.test(ctxText) || isApimHost;
  const authOrder: Array<{ label: 'Bearer' | 'api-key' | 'Ocp-Apim'; headers: Record<string, string> }> =
    ctxMentionsOcpApim && !ctxMentionsBearer
      ? [
          { label: 'Ocp-Apim', headers: { 'Ocp-Apim-Subscription-Key': apiKey } },
          { label: 'api-key', headers: { 'api-key': apiKey } },
          { label: 'Bearer', headers: { Authorization: `Bearer ${apiKey}` } },
        ]
      : preferBearer
        ? [
            { label: 'Bearer', headers: { Authorization: `Bearer ${apiKey}` } },
            { label: 'api-key', headers: { 'api-key': apiKey } },
            ...(isApimHost || ctxMentionsOcpApim
              ? [{ label: 'Ocp-Apim' as const, headers: { 'Ocp-Apim-Subscription-Key': apiKey } }]
              : []),
          ]
        : [
            { label: 'api-key', headers: { 'api-key': apiKey } },
            { label: 'Bearer', headers: { Authorization: `Bearer ${apiKey}` } },
            ...(ctxMentionsOcpApim
              ? [{ label: 'Ocp-Apim' as const, headers: { 'Ocp-Apim-Subscription-Key': apiKey } }]
              : []),
          ];

  let sawDnsNotFound = false;
  const tryWithAuthFallback = async (
    url: string,
    method: 'GET' | 'POST',
    body?: string,
  ): Promise<{ res: ProbeHttpResponse; authLabel: 'Bearer' | 'api-key' | 'Ocp-Apim'; both401: boolean } | null> => {
    let last: { res: ProbeHttpResponse; authLabel: 'Bearer' | 'api-key' | 'Ocp-Apim' } | null = null;
    let count401 = 0;
    for (const auth of authOrder) {
      try {
        const res = await opts.httpRequest({ url, method, headers: auth.headers, body, timeoutMs: opts.timeoutMs });
        last = { res, authLabel: auth.label };
        if (res.status === 401) {
          count401++;
          continue;
        }
        return { res, authLabel: auth.label, both401: false };
      } catch (err) {
        if (isDnsNotFoundError(err)) {
          sawDnsNotFound = true;
          const errHost = extractSafeLowerHost(url) || resourceHost;
          if (
            errHost &&
            /\.(?:openai\.azure\.com|cognitiveservices\.azure\.com|services\.ai\.azure\.com|azure-api\.net)$/i.test(
              errHost,
            )
          ) {
            opts.batchContext?.deadDnsHosts.add(errHost);
          }
          break;
        }
        // try next header or fail out
      }
    }
    if (!last) return null;
    return { ...last, both401: count401 === authOrder.length };
  };

  const buildDnsDeadResult = (): CredentialProbeResult | null => {
    if (
      sawDnsNotFound &&
      resourceHost &&
      /\.(?:openai\.azure\.com|cognitiveservices\.azure\.com|services\.ai\.azure\.com|azure-api\.net)$/i.test(
        resourceHost,
      )
    ) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'Azure OpenAI',
        base_url: cleanRes,
        summary: '实测Azure域名不存在(资源已删)',
        probe_mode: mode,
      };
    }
    return null;
  };

  const configuredAzOai = (opts.targetModelsOpenAi || []).map((m) => m.trim()).filter(Boolean);
  const configuredAzClaude = (opts.targetModelsClaude || []).map((m) => m.trim()).filter(Boolean);
  const matchesTargetModelList = (
    targets: string[],
    ...candidates: Array<string | undefined>
  ): boolean => {
    if (targets.length === 0) return true;
    const loweredTargets = targets.map((t) => t.toLowerCase());
    for (const raw of candidates) {
      const c = String(raw || '').trim().toLowerCase();
      if (!c) continue;
      const pieces = c.includes('→') ? c.split('→').map((p) => p.trim()) : [c];
      for (const p of pieces) {
        if (!p) continue;
        if (loweredTargets.some((t) => p === t || p.startsWith(`${t}-`) || p.startsWith(`${t}:`))) {
          return true;
        }
      }
    }
    return false;
  };

  const evaluateChatResponse = (
    res: ProbeHttpResponse,
    authLabel: string,
    modelName: string,
    both401: boolean,
    extra?: {
      modelsSample?: string[];
      fallbackLimits?: { rate_limit_tpm?: number; rate_limit_rpm?: number };
      subProvider?: string;
      outBaseUrl?: string;
      depId?: string;
    },
  ): CredentialProbeResult | null => {
    let shortM = shortenModelName(modelName);
    const errTxt = extractErrorText(res.body).toLowerCase();
    const subProv = extra?.subProvider || 'Azure OpenAI';
    const activeTargets = subProv === 'Azure Claude' ? configuredAzClaude : configuredAzOai;
    const outUrl = extra?.outBaseUrl || cleanRes;
    const limits = mergeRateLimits(extractRateLimitsFromHeaders(res.headers), extra?.fallbackLimits);
    let sample = extra?.modelsSample && extra.modelsSample.length > 0 ? extra.modelsSample : undefined;
    if (res.status === 200) {
      const resJson = tryParseJson(res.body);
      const returnedModel = typeof resJson?.model === 'string' ? resJson.model.trim() : '';
      if (
        extra?.depId &&
        returnedModel &&
        returnedModel.toLowerCase() !== extra.depId.toLowerCase() &&
        !returnedModel.toLowerCase().startsWith(`${extra.depId.toLowerCase()}-202`)
      ) {
        const mappedLabel = `${extra.depId}→${shortenModelName(returnedModel)}`;
        if (!sample || (sample.length === 1 && sample[0].toLowerCase() === extra.depId.toLowerCase())) {
          sample = [mappedLabel];
        }
        shortM = mappedLabel;
      }
      const targetHit = matchesTargetModelList(activeTargets, modelName, returnedModel, shortM, extra?.depId);
      const isSteppedDown = activeTargets.length > 0 && !targetHit;
      return {
        probed: true,
        tier: isSteppedDown ? 'low_tier' : 'paid',
        sub_provider: subProv,
        base_url: outUrl,
        summary: (isSteppedDown
          ? `仅低阶可用·${shortM}(无${shortenModelName(activeTargets[0])})`
          : `实测${subProv === 'Azure Claude' ? 'Azure Claude' : 'Azure'}付费可用·${shortM}(${authLabel})`
        ).slice(0, 44),
        probe_mode: mode,
        http_status: 200,
        ...(sample ? { models_sample: sample } : {}),
        ...limits,
      };
    }
    if (both401 || (res.status === 401 && /invalid|denied|unauthorized|subscription key|authentication_error/i.test(errTxt))) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: subProv,
        base_url: outUrl,
        summary: '实测401 Azure Key已失效',
        probe_mode: mode,
        http_status: 401,
      };
    }
    if (res.status === 429 && /quota|insufficient|exceeded|billing|limit/i.test(errTxt)) {
      return {
        probed: true,
        tier: 'free',
        sub_provider: subProv,
        base_url: outUrl,
        summary: `实测Azure额度受限429(${shortM})`.slice(0, 36),
        probe_mode: mode,
        http_status: 429,
        ...(sample ? { models_sample: sample } : {}),
        ...limits,
      };
    }
    if (res.status === 429) {
      const targetHit = matchesTargetModelList(activeTargets, modelName, shortM, extra?.depId);
      const isSteppedDown = activeTargets.length > 0 && !targetHit;
      return {
        probed: true,
        tier: isSteppedDown ? 'low_tier' : 'paid',
        sub_provider: subProv,
        base_url: outUrl,
        summary: (isSteppedDown
          ? `仅低阶可用(限流429·${shortM}·无目标模型)`
          : `实测Azure可用(限流429·${shortM})`
        ).slice(0, 44),
        probe_mode: mode,
        http_status: 429,
        ...(sample ? { models_sample: sample } : {}),
        ...limits,
      };
    }
    if (res.status === 400 && /max_tokens or model output limit was reached/i.test(errTxt)) {
      const targetHit = matchesTargetModelList(activeTargets, modelName, shortM, extra?.depId);
      const isSteppedDown = activeTargets.length > 0 && !targetHit;
      return {
        probed: true,
        tier: isSteppedDown ? 'low_tier' : 'paid',
        sub_provider: subProv,
        base_url: outUrl,
        summary: (isSteppedDown
          ? `仅低阶可用·${shortM}(无${shortenModelName(activeTargets[0])})`
          : `实测${subProv === 'Azure Claude' ? 'Azure Claude' : 'Azure'}付费可用·${shortM}(${authLabel})`
        ).slice(0, 44),
        probe_mode: mode,
        http_status: 200,
        ...(sample ? { models_sample: sample } : {}),
        ...limits,
      };
    }
    if (res.status === 403 && /disabled|quota|billing|not allowed/i.test(errTxt)) {
      return {
        probed: true,
        tier: 'free',
        sub_provider: subProv,
        base_url: outUrl,
        summary: '实测Azure权限/计费受限403',
        probe_mode: mode,
        http_status: 403,
        ...(sample ? { models_sample: sample } : {}),
        ...limits,
      };
    }
    return null;
  };

  const runChatCompletion = async (
    url: string,
    modelName?: string,
    extra?: {
      modelsSample?: string[];
      fallbackLimits?: { rate_limit_tpm?: number; rate_limit_rpm?: number };
      depId?: string;
    },
  ): Promise<CredentialProbeResult | null> => {
    const useMaxComp = Boolean(modelName && /^(?:o[134]|gpt-[56])/i.test(modelName));
    const buildPayload = (maxComp: boolean, tokens: number) =>
      JSON.stringify({
        ...(modelName ? { model: modelName } : {}),
        messages: [{ role: 'user', content: pickMinimalProbePrompt() }],
        ...(maxComp ? { max_completion_tokens: tokens } : { max_tokens: tokens }),
      });
    let attempt = await tryWithAuthFallback(url, 'POST', buildPayload(useMaxComp, useMaxComp ? 16 : 4));
    if (!attempt) return null;
    if (attempt.res.status === 400 && /max_completion_tokens|unsupported_parameter|max_tokens|minimum|too small/i.test(attempt.res.body)) {
      const retry = await tryWithAuthFallback(url, 'POST', buildPayload(true, 16));
      if (retry) attempt = retry;
    }
    return evaluateChatResponse(attempt.res, attempt.authLabel, modelName || 'azure', attempt.both401, extra);
  };

  const contextModels = extractAzureCandidateDeployments(ctxText);
  const parsedCleanUrl = new URL(cleanRes);
  const cleanOrigin = parsedCleanUrl.origin;

  let apimPrefix = '';
  if (isApimHost) {
    const cleanPath = parsedCleanUrl.pathname.replace(/\/+$/, '');
    if (cleanPath && !/^\/openai(?:\/|$)/i.test(cleanPath)) {
      apimPrefix = cleanPath.replace(/\/openai\/(?:v1|deployments.*)$/i, '');
    } else {
      const ctxPrefixMatch = /(?:https?:\/\/[a-z0-9.-]+\.azure-api\.net)?(\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)\/openai\/(?:deployments|v1)\b/i.exec(
        ctxText,
      );
      if (ctxPrefixMatch?.[1] && !/^\/openai$/i.test(ctxPrefixMatch[1])) {
        apimPrefix = ctxPrefixMatch[1];
      }
    }
  }

  const probeAzureClaudeAtOrigin = async (
    targetOrigin: string,
    extraModels: string[] = [],
  ): Promise<CredentialProbeResult | null> => {
    const claudeUrl = `${targetOrigin}/anthropic/v1/messages`;
    const discoveredClaude = extraModels.map((m) => m.trim()).filter((m) => m && /claude/i.test(m));
    const claudeModels = Array.from(
      new Set([...discoveredClaude, ...contextModels.filter((m) => /claude/i.test(m))]),
    );
    const discoveredTargetMatches = discoveredClaude.filter((m) =>
      matchesTargetModelList(configuredAzClaude, m),
    );
    const claudeProbeModels = Array.from(
      new Set([
        ...discoveredTargetMatches,
        ...configuredAzClaude,
        ...discoveredClaude,
        ...claudeModels,
        'claude-sonnet-4-6',
        'claude-sonnet-4-5',
        'claude-opus-4-6',
        'claude-opus-4-5',
        'claude-haiku-4-5',
        'claude-sonnet-5',
      ]),
    ).slice(0, Math.max(8, discoveredClaude.length + configuredAzClaude.length + 3));
    if (opts.zeroCostOnly) {
      return {
        probed: false,
        tier: 'unverified',
        sub_provider: 'Azure Claude',
        base_url: claudeUrl,
        summary: '',
        probe_mode: 'zero_cost',
        ...(claudeModels.length > 0 ? { models_sample: rankModelsForSample(claudeModels, 16) } : {}),
      };
    }
    const anthropicAuthOrder: Array<{ label: string; headers: Record<string, string> }> = [
      { label: 'x-api-key', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } },
      { label: 'api-key', headers: { 'api-key': apiKey, 'anthropic-version': '2023-06-01' } },
      { label: 'Bearer', headers: { Authorization: `Bearer ${apiKey}`, 'anthropic-version': '2023-06-01' } },
    ];
    for (const modelName of claudeProbeModels) {
      let lastAttempt: { res: ProbeHttpResponse; authLabel: string } | null = null;
      let count401 = 0;
      for (const auth of anthropicAuthOrder) {
        try {
          const res = await opts.httpRequest({
            url: claudeUrl,
            method: 'POST',
            headers: auth.headers,
            body: JSON.stringify({
              model: modelName,
              max_tokens: 4,
              messages: [{ role: 'user', content: pickMinimalProbePrompt() }],
            }),
            timeoutMs: opts.timeoutMs,
          });
          lastAttempt = { res, authLabel: auth.label };
          if (res.status === 401) {
            count401++;
            continue;
          }
          break;
        } catch (err) {
          if (isDnsNotFoundError(err)) {
            if (extractSafeLowerHost(targetOrigin) === resourceHost) {
              sawDnsNotFound = true;
              if (resourceHost) opts.batchContext?.deadDnsHosts.add(resourceHost);
            }
            break;
          }
          // try next auth header
        }
      }
      if (sawDnsNotFound) break;
      if (!lastAttempt) continue;
      const verdict = evaluateChatResponse(
        lastAttempt.res,
        lastAttempt.authLabel,
        modelName,
        count401 === anthropicAuthOrder.length,
        {
          subProvider: 'Azure Claude',
          outBaseUrl: claudeUrl,
          modelsSample: rankModelsForSample(claudeModels.length > 0 ? claudeModels : [modelName], 16),
        },
      );
      if (verdict) return verdict;
    }
    return null;
  };

  const probeAzureClaudeWithAlias = async (
    targetOrigin: string,
    extraModels: string[] = [],
  ): Promise<CredentialProbeResult | null> => {
    const primary = await probeAzureClaudeAtOrigin(targetOrigin, extraModels);
    if (primary) return primary;
    if (sawDnsNotFound) return null;
    try {
      const parsed = new URL(targetOrigin);
      if (/^([a-z0-9-]+)\.(?:cognitiveservices|openai)\.azure\.com$/i.test(parsed.hostname)) {
        const foundryOrigin = `${parsed.protocol}//${parsed.hostname.replace(
          /\.(?:cognitiveservices|openai)\.azure\.com$/i,
          '.services.ai.azure.com',
        )}`;
        return await probeAzureClaudeAtOrigin(foundryOrigin, extraModels);
      }
    } catch {
      // ignore invalid origin
    }
    return null;
  };

  const probeAzureClaudeCompanion = async (
    targetOrigin: string,
    extraModels: string[] = [],
  ): Promise<AzureClaudeCompanionResult | null> => {
    let foundryOrigin = '';
    let foundryHost = '';
    try {
      const parsed = new URL(targetOrigin);
      const host = parsed.hostname.toLowerCase();
      if (/^[a-z0-9-]+\.services\.ai\.azure\.com$/i.test(host)) {
        foundryHost = host;
        foundryOrigin = `${parsed.protocol}//${parsed.host}`;
      } else if (/^[a-z0-9-]+\.(?:openai|cognitiveservices)\.azure\.com$/i.test(host)) {
        foundryHost = host.replace(/\.(?:openai|cognitiveservices)\.azure\.com$/i, '.services.ai.azure.com');
        foundryOrigin = `${parsed.protocol}//${foundryHost}`;
      } else {
        return null;
      }
    } catch {
      return null;
    }
    if (!foundryHost || !foundryOrigin) return null;
    if (opts.batchContext?.deadDnsHosts.has(foundryHost)) return null;
    if (!isSafePublicProbeUrl(foundryOrigin, opts.allowPrivate)) return null;

    const claudeUrl = `${foundryOrigin}/anthropic/v1/messages`;
    const discoveredClaude = Array.from(
      new Set(
        extraModels
          .map((m) => {
            const arrowIdx = m.indexOf('→');
            return (arrowIdx >= 0 ? m.slice(0, arrowIdx) : m).trim();
          })
          .filter((m) => m && /claude/i.test(m)),
      ),
    );
    const contextClaudeModels = contextModels.filter((m) => /claude/i.test(m));
    const claudeModels = Array.from(new Set([...discoveredClaude, ...contextClaudeModels]));
    const discoveredTargetMatches = discoveredClaude.filter((m) =>
      matchesTargetModelList(configuredAzClaude, m),
    );
    const claudeProbeModels = Array.from(
      new Set([
        ...discoveredTargetMatches,
        ...configuredAzClaude,
        ...discoveredClaude,
        ...contextClaudeModels,
        'claude-opus-4-6',
        'claude-sonnet-4-6',
        'claude-sonnet-4-5',
        'claude-haiku-4-5',
      ]),
    ).slice(0, 6);

    const companionTimeoutMs = Math.min(opts.timeoutMs, 6_000);
    const anthropicAuthOrder: Array<{ label: string; headers: Record<string, string> }> = [
      { label: 'x-api-key', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } },
      { label: 'api-key', headers: { 'api-key': apiKey, 'anthropic-version': '2023-06-01' } },
    ];

    type CompanionOutcome =
      | { status: 'hit'; result: AzureClaudeCompanionResult }
      | { status: 'not_found'; winningAuth: { label: string; headers: Record<string, string> } }
      | { status: 'stop' };

    const probeOneCompanionModel = async (
      modelName: string,
      authList: Array<{ label: string; headers: Record<string, string> }>,
    ): Promise<CompanionOutcome> => {
      let lastAttempt: { res: ProbeHttpResponse; auth: { label: string; headers: Record<string, string> } } | null = null;
      let count401 = 0;
      for (const auth of authList) {
        try {
          const res = await opts.httpRequest({
            url: claudeUrl,
            method: 'POST',
            headers: auth.headers,
            body: JSON.stringify({
              model: modelName,
              max_tokens: 8,
              messages: [{ role: 'user', content: pickMinimalProbePrompt() }],
            }),
            timeoutMs: companionTimeoutMs,
          });
          lastAttempt = { res, auth };
          if (res.status === 401) {
            count401++;
            continue;
          }
          break;
        } catch (err) {
          if (isDnsNotFoundError(err)) {
            opts.batchContext?.deadDnsHosts.add(foundryHost);
            return { status: 'stop' };
          }
          // Strictly non-fatal: ignore transient socket errors or strict mock assertions
        }
      }
      if (!lastAttempt || count401 === authList.length) return { status: 'stop' };
      const { res, auth } = lastAttempt;
      const errTxt = extractErrorText(res.body).toLowerCase();
      if (res.status === 403) return { status: 'stop' };

      const is200Anthropic = res.status === 200 && isValidAnthropicMessagesBody(res.body);
      const is400MaxOut = res.status === 400 && /max_tokens or model output limit was reached/i.test(errTxt);
      const is429Busy = res.status === 429 && !/quota|insufficient|exceeded|billing|limit/i.test(errTxt);
      if (is200Anthropic || is400MaxOut || is429Busy) {
        const resJson = is200Anthropic ? tryParseJson(res.body) : null;
        const returnedModel = typeof resJson?.model === 'string' ? resJson.model.trim() : '';
        const displayModel = returnedModel || modelName;
        const shortM = shortenModelName(displayModel);
        const targetHit = matchesTargetModelList(configuredAzClaude, modelName, returnedModel, shortM);
        const isSteppedDown = configuredAzClaude.length > 0 && !targetHit;
        const cTier: CredentialAiTier = isSteppedDown ? 'low_tier' : 'paid';
        const summary = is429Busy
          ? isSteppedDown
            ? `仅低阶可用(限流429·${shortM}·无${shortenModelName(configuredAzClaude[0])})`
            : `实测Azure Claude可用(限流429·${shortM})`
          : isSteppedDown
            ? `仅低阶可用·${shortM}(无${shortenModelName(configuredAzClaude[0])})`
            : `实测Azure Claude付费可用·${shortM}(${auth.label})`;
        const cSamples = rankModelsForSample([displayModel, ...claudeModels], 16);
        const limits = extractRateLimitsFromHeaders(res.headers);
        return {
          status: 'hit',
          result: {
            tier: cTier,
            base_url: claudeUrl,
            summary: summary.slice(0, 52),
            http_status: is429Busy ? 429 : 200,
            ...(cSamples.length > 0 ? { models_sample: cSamples } : {}),
            ...limits,
          },
        };
      }
      if (res.status === 200 || res.status === 429) {
        return { status: 'stop' };
      }
      if (res.status === 404) {
        if (/api_not_supported|invalid url/i.test(errTxt) && !/deployment/i.test(errTxt)) {
          return { status: 'stop' };
        }
        return { status: 'not_found', winningAuth: auth };
      }
      if (res.status === 400) {
        if (/model|deployment/i.test(errTxt)) {
          return { status: 'not_found', winningAuth: auth };
        }
        return { status: 'stop' };
      }
      return { status: 'stop' };
    };

    if (claudeProbeModels.length === 0) return null;
    const first = await probeOneCompanionModel(claudeProbeModels[0], anthropicAuthOrder);
    if (first.status === 'hit') return first.result;
    if (first.status === 'stop' || claudeProbeModels.length <= 1) return null;

    const rest = await Promise.all(
      claudeProbeModels.slice(1).map((m) => probeOneCompanionModel(m, [first.winningAuth])),
    );
    const paidHit = rest.find(
      (r): r is Extract<CompanionOutcome, { status: 'hit' }> => r.status === 'hit' && r.result.tier === 'paid',
    );
    if (paidHit) return paidHit.result;
    const anyHit = rest.find((r): r is Extract<CompanionOutcome, { status: 'hit' }> => r.status === 'hit');
    return anyHit ? anyHit.result : null;
  };

  const finalizeAzureOpenAiVerdict = async (
    verdict: CredentialProbeResult,
    extraClaudeHints: string[] = [],
  ): Promise<CredentialProbeResult> => {
    if (
      opts.zeroCostOnly ||
      opts.checkExtraCapabilities === false ||
      verdict.sub_provider !== 'Azure OpenAI' ||
      (verdict.tier !== 'paid' && verdict.tier !== 'low_tier')
    ) {
      return verdict;
    }
    const companion = await probeAzureClaudeCompanion(verdict.base_url || cleanOrigin, extraClaudeHints);
    return companion ? { ...verdict, companion_azure_claude: companion } : verdict;
  };

  // 0. Azure Claude / AI Foundry Anthropic endpoint (/anthropic/v1/messages)
  if (/\/anthropic(?:\/v1(?:\/messages)?)?$/i.test(cleanRes)) {
    const claudeUrl = `${cleanOrigin}/anthropic/v1/messages`;
    const claudeModels = contextModels.filter((m) => /claude/i.test(m));
    const claudeVerdict = await probeAzureClaudeWithAlias(cleanOrigin);
    if (claudeVerdict) return claudeVerdict;
    const dnsDead = buildDnsDeadResult();
    if (dnsDead) return dnsDead;
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: 'Azure Claude',
      base_url: claudeUrl,
      summary: '',
      probe_mode: mode,
      ...(claudeModels.length > 0 ? { models_sample: rankModelsForSample(claudeModels, 16) } : {}),
    };
  }
  let hintedClaudeInvalidFallback: CredentialProbeResult | null = null;
  if (
    thirdHintsAnthropic &&
    !opts.zeroCostOnly &&
    /\.(?:cognitiveservices\.azure\.com|services\.ai\.azure\.com|openai\.azure\.com)$/i.test(cleanOrigin)
  ) {
    const hintedClaude = await probeAzureClaudeWithAlias(cleanOrigin);
    if (hintedClaude && (hintedClaude.tier === 'paid' || hintedClaude.tier === 'low_tier' || hintedClaude.tier === 'free')) {
      return hintedClaude;
    }
    if (hintedClaude?.tier === 'invalid') {
      hintedClaudeInvalidFallback = hintedClaude;
    }
    const dnsDead = buildDnsDeadResult();
    if (dnsDead) return dnsDead;
  }

  let v1UnverifiedFallback: CredentialProbeResult | null = null;
  let v1DiscoveredModels: string[] = [];
  const isV1Endpoint = /\/openai\/v1$/i.test(cleanRes) || /services\.ai\.azure\.com|azure-api\.net/i.test(cleanRes);

  const probeV1BaseUrl = async (
    v1Base: string,
    reportedBaseUrl: string,
  ): Promise<{ verdict?: CredentialProbeResult; unverifiedFallback?: CredentialProbeResult; discoveredModels: string[]; both401: boolean }> => {
    const modelsTry = await tryWithAuthFallback(`${v1Base}/models`, 'GET');
    if (sawDnsNotFound) {
      return { both401: false, discoveredModels: [] };
    }
    if (modelsTry?.both401) {
      return {
        both401: true,
        discoveredModels: [],
        verdict: {
          probed: true,
          tier: 'invalid',
          sub_provider: 'Azure OpenAI',
          base_url: reportedBaseUrl,
          summary: '实测401 Azure Key已失效',
          probe_mode: mode,
          http_status: 401,
        },
      };
    }
    const configuredAzOaiLower = configuredAzOai.map((m) => m.toLowerCase());
    const discoveredModels = (modelsTry?.res.status === 200 ? extractModelsList(modelsTry.res.body) : [])
      .filter((m) => !/embed|ada-002|whisper|dall-e|image|sora|tts|audio|moderation|rerank|realtime/i.test(m))
      .sort((a, b) => {
        const rank = (name: string): number => {
          const ci = configuredAzOaiLower.indexOf(name.toLowerCase());
          if (ci >= 0) return -10 + ci;
          if (/^gpt-6/i.test(name)) return 0;
          if (/^gpt-5/i.test(name)) return 1;
          if (/^gpt-4\.1/i.test(name)) return 2;
          if (/^gpt-4o/i.test(name)) return 3;
          if (/^o[134]/i.test(name)) return 4;
          if (/^claude|^deepseek/i.test(name)) return 5;
          if (/^gpt-4/i.test(name)) return 6;
          if (/^gpt-35|^gpt-3\.5/i.test(name)) return 9;
          return 7;
        };
        return rank(a) - rank(b);
      });
    const mergedModels = [...contextModels, ...discoveredModels.filter((m) => !contextModels.includes(m))];
    const sampleModels = rankModelsForSample(mergedModels, 16);
    const modelsLimits = extractRateLimitsFromHeaders(modelsTry?.res.headers);
    if (opts.zeroCostOnly && modelsTry?.res.status === 200) {
      const top = shortenModelName(pickTopOpenAiModel(mergedModels) || mergedModels[0] || 'azure');
      return {
        both401: false,
        discoveredModels,
        verdict: {
          probed: true,
          tier: 'unverified',
          sub_provider: 'Azure OpenAI',
          base_url: reportedBaseUrl,
          summary: `实测Azure存活(${top}·${modelsTry.authLabel}·未验余额)`.slice(0, 36),
          probe_mode: 'zero_cost',
          http_status: 200,
          ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
          ...modelsLimits,
        },
      };
    }
    const prioritizedV1Models = Array.from(
      new Set([...configuredAzOai, ...mergedModels]),
    );
    const chatCandidates =
      prioritizedV1Models.length > 0
        ? prioritizedV1Models.slice(0, Math.max(4, configuredAzOai.length + 2))
        : pickTopDownOpenAiProbeModels(discoveredModels);
    if (!opts.zeroCostOnly) {
      for (const probeModel of chatCandidates) {
        const chatVerdict = await runChatCompletion(`${v1Base}/chat/completions`, probeModel, {
          modelsSample: sampleModels.length > 0 ? sampleModels : [probeModel],
          fallbackLimits: modelsLimits,
        });
        if (chatVerdict) {
          return { both401: false, discoveredModels, verdict: { ...chatVerdict, base_url: reportedBaseUrl } };
        }
        if (sawDnsNotFound) {
          return { both401: false, discoveredModels };
        }
      }
      if (modelsTry?.res.status === 200 && chatCandidates.length > 0) {
        const respModel = chatCandidates[0];
        const respTry = await tryWithAuthFallback(
          `${v1Base}/responses`,
          'POST',
          JSON.stringify({
            model: respModel,
            input: pickMinimalProbePrompt(),
            max_output_tokens: 16,
          }),
        );
        if (respTry) {
          if (respTry.res.status === 200) {
            const rj = tryParseJson(respTry.res.body);
            if (rj && (rj.output !== undefined || rj.output_text !== undefined || typeof rj.id === 'string')) {
              const respReturnedModel = typeof rj.model === 'string' ? rj.model.trim() : '';
              const respTargetHit = matchesTargetModelList(configuredAzOai, respModel, respReturnedModel);
              const respSteppedDown = configuredAzOai.length > 0 && !respTargetHit;
              return {
                both401: false,
                discoveredModels,
                verdict: {
                  probed: true,
                  tier: respSteppedDown ? 'low_tier' : 'paid',
                  sub_provider: 'Azure OpenAI',
                  base_url: reportedBaseUrl,
                  summary: (respSteppedDown
                    ? `仅低阶可用·${shortenModelName(respModel)}(无${shortenModelName(configuredAzOai[0])})`
                    : `实测Azure付费可用·${shortenModelName(respModel)}(${respTry.authLabel})`
                  ).slice(0, 44),
                  probe_mode: mode,
                  http_status: 200,
                  models_sample: sampleModels.length > 0 ? sampleModels : [respModel],
                  ...mergeRateLimits(extractRateLimitsFromHeaders(respTry.res.headers), modelsLimits),
                },
              };
            }
          }
          const respVerdict = evaluateChatResponse(respTry.res, respTry.authLabel, respModel, respTry.both401, {
            outBaseUrl: reportedBaseUrl,
            modelsSample: sampleModels.length > 0 ? sampleModels : [respModel],
            fallbackLimits: modelsLimits,
          });
          if (respVerdict && (respVerdict.tier === 'paid' || respVerdict.tier === 'low_tier' || respVerdict.tier === 'free')) {
            return { both401: false, discoveredModels, verdict: respVerdict };
          }
        }
        if (sawDnsNotFound) {
          return { both401: false, discoveredModels };
        }
      }
      if (/services\.ai\.azure\.com|cognitiveservices\.azure\.com/i.test(v1Base)) {
        const claudeFallback = await probeAzureClaudeWithAlias(new URL(v1Base).origin, discoveredModels);
        if (
          claudeFallback &&
          (claudeFallback.tier === 'paid' ||
            claudeFallback.tier === 'low_tier' ||
            claudeFallback.tier === 'free' ||
            (modelsTry?.res.status !== 200 && claudeFallback.tier === 'invalid'))
        ) {
          return { both401: false, discoveredModels, verdict: claudeFallback };
        }
      }
    }
    const unverifiedFallback =
      modelsTry?.res.status === 200
        ? {
            probed: true,
            tier: 'unverified' as const,
            sub_provider: 'Azure OpenAI',
            base_url: reportedBaseUrl,
            summary: `实测Azure存活(${shortenModelName(mergedModels[0] || 'azure')}·${modelsTry.authLabel})`.slice(0, 36),
            probe_mode: mode,
            http_status: 200,
            ...(sampleModels.length > 0 ? { models_sample: sampleModels } : {}),
            ...modelsLimits,
          }
        : undefined;
    return { both401: false, discoveredModels, unverifiedFallback };
  };

  if (isV1Endpoint) {
    const v1Base = /\/openai\/v1$/i.test(cleanRes)
      ? cleanRes
      : apimPrefix && !cleanRes.endsWith(apimPrefix)
        ? `${cleanOrigin}${apimPrefix}/openai/v1`
        : `${cleanRes}/openai/v1`;
    const v1Out = await probeV1BaseUrl(v1Base, cleanRes);
    if (v1Out.verdict) return await finalizeAzureOpenAiVerdict(v1Out.verdict, v1Out.discoveredModels.length <= 40 ? v1Out.discoveredModels : []);
    const v1DnsDead = buildDnsDeadResult();
    if (v1DnsDead) return v1DnsDead;
    if (v1Out.unverifiedFallback) v1UnverifiedFallback = v1Out.unverifiedFallback;
    v1DiscoveredModels = v1Out.discoveredModels;
  }

  // Classic Azure OpenAI endpoint: https://<resource>.openai.azure.com (and fallback from unresolved /openai/v1 or APIM prefix)
  const origin = isApimHost && apimPrefix ? `${cleanOrigin}${apimPrefix}` : cleanOrigin;
  const ctxVer = /api_version=(202\d-\d{2}-\d{2}(?:-preview)?)/.exec(ctxText)?.[1];
  const primaryVer = apiVersion && apiVersion !== 'v1' ? apiVersion : '2025-01-04-preview';
  const candidateVersions = Array.from(new Set([primaryVer, ctxVer || '', '2024-12-01-preview', '2024-10-21'].filter(Boolean)));
  const classicSample = rankModelsForSample(contextModels, 16);

  const maybeResolveCognitiveAlias = async (verdictBase: CredentialProbeResult): Promise<CredentialProbeResult> => {
    try {
      const host = new URL(origin).hostname;
      if (!/^([a-z0-9-]+)\.openai\.azure\.com$/i.test(host)) return verdictBase;
      const cogOrigin = `${new URL(origin).protocol}//${host.replace(/\.openai\.azure\.com$/i, '.cognitiveservices.azure.com')}`;
      const cogTry = await tryWithAuthFallback(
        `${cogOrigin}/openai/models?api-version=${encodeURIComponent(candidateVersions[0] || '2024-10-21')}`,
        'GET',
      );
      if (cogTry && cogTry.res.status === 200) {
        const cogMods = rankModelsForSample([...contextModels, ...extractModelsList(cogTry.res.body)], 16);
        return {
          ...verdictBase,
          base_url: cogOrigin,
          ...(cogMods.length > 0 && !verdictBase.models_sample?.length ? { models_sample: cogMods } : {}),
        };
      }
    } catch {
      // Strictly non-fatal: preserve original cleanRes on network/strict mock rejection
    }
    return verdictBase;
  };

  const discoverClassicDeployments = async (): Promise<AzureDeploymentInfo[]> => {
    try {
      const depTry = await tryWithAuthFallback(
        `${origin}/openai/deployments?api-version=2023-03-15-preview`,
        'GET',
      );
      if (depTry?.res.status === 200) {
        return extractAzureDeployments(depTry.res.body);
      }
    } catch {
      // Non-fatal: strict mocks or legacy API proxies may reject /openai/deployments
    }
    return [];
  };

  const sortAzureDeployments = (deps: AzureDeploymentInfo[]): AzureDeploymentInfo[] => {
    if (deps.length <= 1) return deps;
    const rankedLabels = rankModelsForSample(
      deps.map((d) => d.label),
      Math.max(64, deps.length),
    );
    const orderMap = new Map(rankedLabels.map((lbl, idx) => [lbl, idx]));
    return [...deps].sort((a, b) => (orderMap.get(a.label) ?? 999) - (orderMap.get(b.label) ?? 999));
  };

  const enrichClassicVerdict = async (
    verdictBase: CredentialProbeResult,
    probedDep: string,
    knownDeps?: AzureDeploymentInfo[],
  ): Promise<CredentialProbeResult> => {
    const rawDeps = knownDeps && knownDeps.length > 0 ? knownDeps : await discoverClassicDeployments();
    const sortedDeps = sortAzureDeployments(rawDeps);
    let enriched = verdictBase;
    if (sortedDeps.length > 0) {
      const depLabels = sortedDeps.map((d) => d.label).slice(0, 16);
      enriched = { ...enriched, models_sample: depLabels };
      const matchedProbed = sortedDeps.find((d) => d.id.toLowerCase() === probedDep.toLowerCase());
      if ((enriched.tier === 'paid' || enriched.tier === 'low_tier' || enriched.tier === 'free') && !opts.zeroCostOnly) {
        const targetChatDep =
          configuredAzOai.length > 0
            ? sortedDeps.find(
                (d) =>
                  !isNonChatAzureModel(d.model) &&
                  !isNonChatAzureModel(d.id) &&
                  matchesTargetModelList(configuredAzOai, d.id, d.model, d.label),
              )
            : undefined;
        const topChatDep =
          targetChatDep ||
          (enriched.tier === 'paid'
            ? sortedDeps.find((d) => !isNonChatAzureModel(d.model) && !isNonChatAzureModel(d.id))
            : undefined);
        if (topChatDep && topChatDep.id.toLowerCase() !== probedDep.toLowerCase()) {
          try {
            const topUrl = `${origin}/openai/deployments/${encodeURIComponent(topChatDep.id)}/chat/completions?api-version=${encodeURIComponent(candidateVersions[0] || '2024-12-01-preview')}`;
            const topVerdict = await runChatCompletion(topUrl, topChatDep.id, {
              modelsSample: depLabels,
              depId: topChatDep.id,
              fallbackLimits: {
                rate_limit_tpm: enriched.rate_limit_tpm,
                rate_limit_rpm: enriched.rate_limit_rpm,
              },
            });
            if (topVerdict && topVerdict.tier === 'paid') {
              let nextSummary = topVerdict.summary;
              if (topChatDep.label !== topChatDep.id && !nextSummary.includes('→')) {
                nextSummary = nextSummary.replace(shortenModelName(topChatDep.id), topChatDep.label).slice(0, 36);
              }
              enriched = { ...topVerdict, summary: nextSummary, models_sample: depLabels };
            }
          } catch {
            // Keep existing paid verdict cleanly if secondary flagship verification fails
          }
        } else if (matchedProbed && matchedProbed.label !== matchedProbed.id && !enriched.summary.includes('→')) {
          enriched = {
            ...enriched,
            summary: enriched.summary.replace(shortenModelName(probedDep), matchedProbed.label).slice(0, 36),
          };
        }
      }
    }
    return await maybeResolveCognitiveAlias(enriched);
  };

  if (!opts.zeroCostOnly && (configuredAzOai.length > 0 || contextModels.length > 0 || v1DiscoveredModels.length > 0)) {
    const preCandidates = Array.from(new Set([...configuredAzOai, ...contextModels, ...v1DiscoveredModels])).slice(
      0,
      Math.max(3, configuredAzOai.length + 2),
    );
    for (const dep of preCandidates) {
      for (const ver of candidateVersions.slice(0, 3)) {
        const chatUrl = `${origin}/openai/deployments/${encodeURIComponent(dep)}/chat/completions?api-version=${encodeURIComponent(ver)}`;
        const verdict = await runChatCompletion(chatUrl, dep, {
          modelsSample: classicSample.length > 0 ? classicSample : v1DiscoveredModels.length > 0 ? rankModelsForSample(v1DiscoveredModels, 16) : [dep],
          depId: dep,
        });
        if (verdict) {
          if (verdict.tier === 'paid' || verdict.tier === 'low_tier' || verdict.tier === 'free') {
            const enriched = await enrichClassicVerdict(verdict, dep);
            return await finalizeAzureOpenAiVerdict(enriched, [
              ...(enriched.models_sample || []),
              ...v1DiscoveredModels,
            ]);
          }
          return verdict;
        }
        const depDnsDead = buildDnsDeadResult();
        if (depDnsDead) return depDnsDead;
      }
    }
  }

  let effectiveModelsTry = await tryWithAuthFallback(
    `${origin}/openai/models?api-version=${encodeURIComponent(candidateVersions[0] || '2024-10-21')}`,
    'GET',
  );
  if (effectiveModelsTry?.both401) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'Azure OpenAI',
      base_url: cleanRes,
      summary: '实测401 Azure Key已失效',
      probe_mode: mode,
      http_status: 401,
    };
  }
  const classicDnsDead = buildDnsDeadResult();
  if (classicDnsDead) return classicDnsDead;
  let effectiveChatVer = candidateVersions[0] || '2024-12-01-preview';
  if (
    (!effectiveModelsTry || effectiveModelsTry.res.status === 400 || effectiveModelsTry.res.status === 404) &&
    (candidateVersions[0] || '') !== '2024-10-21'
  ) {
    const retryModels = await tryWithAuthFallback(`${origin}/openai/models?api-version=2024-10-21`, 'GET');
    if (retryModels?.both401) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'Azure OpenAI',
        base_url: cleanRes,
        summary: '实测401 Azure Key已失效',
        probe_mode: mode,
        http_status: 401,
      };
    }
    const retryDnsDead = buildDnsDeadResult();
    if (retryDnsDead) return retryDnsDead;
    if (retryModels?.res.status === 200) {
      effectiveModelsTry = retryModels;
      effectiveChatVer = '2024-12-01-preview';
    }
  }
  if (effectiveModelsTry?.res.status === 200) {
    // Classic .openai.azure.com /openai/models returns the regional catalog rather than deployed models;
    // keep only the count as a diagnostic hint and surface real deployments from /openai/deployments.
    const catalogCount = extractModelsList(effectiveModelsTry.res.body).length;
    const modelsLimits = extractRateLimitsFromHeaders(effectiveModelsTry.res.headers);
    const discoveredDeps = sortAzureDeployments(await discoverClassicDeployments());
    const discoveredDepLabels = discoveredDeps.map((d) => d.label).slice(0, 16);
    const discoveredClaudeIds = discoveredDeps
      .filter((d) => /claude/i.test(d.id) || /claude/i.test(d.model))
      .map((d) => d.id);
    const discoveredChatIds = discoveredDeps
      .filter(
        (d) =>
          !isNonChatAzureModel(d.model) &&
          !isNonChatAzureModel(d.id) &&
          !/claude/i.test(d.id) &&
          !/claude/i.test(d.model),
      )
      .map((d) => d.id);
    const discoveredIds =
      discoveredChatIds.length > 0
        ? discoveredChatIds
        : discoveredDeps
            .filter((d) => !/claude/i.test(d.id) && !/claude/i.test(d.model))
            .map((d) => d.id);

    if (!opts.zeroCostOnly) {
      let classicVerdict: CredentialProbeResult | null = null;
      const onlyClaudeDiscovered = discoveredClaudeIds.length > 0 && discoveredIds.length === 0;
      if (!onlyClaudeDiscovered) {
        const triedCtx = new Set(
          [...configuredAzOai, ...contextModels, ...v1DiscoveredModels]
            .slice(0, Math.max(3, configuredAzOai.length + 2))
            .map((d) => d.toLowerCase()),
        );
        const targetMatchedDiscoveredIds =
          configuredAzOai.length > 0
            ? discoveredDeps
                .filter(
                  (d) =>
                    !isNonChatAzureModel(d.model) &&
                    !isNonChatAzureModel(d.id) &&
                    !/claude/i.test(d.id) &&
                    !/claude/i.test(d.model) &&
                    matchesTargetModelList(configuredAzOai, d.id, d.model, d.label),
                )
                .map((d) => d.id)
            : [];
        const fallbackPool =
          discoveredIds.length > 0
            ? Array.from(new Set([...targetMatchedDiscoveredIds, ...configuredAzOai, ...discoveredIds, 'gpt-4o', 'gpt-4.1', 'gpt-5']))
            : Array.from(new Set([...configuredAzOai, 'gpt-4o', 'gpt-4.1', 'gpt-5']));
        const fallbackLimit = Math.max(5, configuredAzOai.length + 2);
        const fallbackDeps = fallbackPool.filter((d) => d && !triedCtx.has(d.toLowerCase())).slice(0, fallbackLimit);
        for (const dep of fallbackDeps) {
          const chatUrl = `${origin}/openai/deployments/${encodeURIComponent(dep)}/chat/completions?api-version=${encodeURIComponent(effectiveChatVer)}`;
          let verdict = await runChatCompletion(chatUrl, dep, {
            modelsSample: discoveredDepLabels.length > 0 ? discoveredDepLabels : [dep],
            fallbackLimits: modelsLimits,
            depId: dep,
          });
          if (!verdict && discoveredIds.length > 0 && effectiveChatVer !== '2024-10-21') {
            const fallbackChatUrl = `${origin}/openai/deployments/${encodeURIComponent(dep)}/chat/completions?api-version=2024-10-21`;
            verdict = await runChatCompletion(fallbackChatUrl, dep, {
              modelsSample: discoveredDepLabels.length > 0 ? discoveredDepLabels : [dep],
              fallbackLimits: modelsLimits,
              depId: dep,
            });
          }
          if (verdict) {
            if (verdict.tier === 'paid' || verdict.tier === 'low_tier' || verdict.tier === 'free') {
              classicVerdict = await enrichClassicVerdict(verdict, dep, discoveredDeps);
            } else {
              classicVerdict = verdict;
            }
            break;
          }
        }
      }
      if (classicVerdict && (classicVerdict.tier === 'paid' || discoveredClaudeIds.length === 0)) {
        return await finalizeAzureOpenAiVerdict(classicVerdict, [
          ...discoveredClaudeIds,
          ...(classicVerdict.models_sample || []),
          ...v1DiscoveredModels,
        ]);
      }
      if (
        discoveredClaudeIds.length > 0 ||
        (!classicVerdict &&
          discoveredDeps.length === 0 &&
          /\.(?:cognitiveservices|services\.ai)\.azure\.com$/i.test(origin))
      ) {
        const claudeFallback = await probeAzureClaudeWithAlias(origin, discoveredClaudeIds);
        if (claudeFallback) {
          if (claudeFallback.tier === 'paid' || !classicVerdict) {
            if (
              claudeFallback.tier === 'paid' ||
              claudeFallback.tier === 'low_tier' ||
              claudeFallback.tier === 'free'
            ) {
              return {
                ...claudeFallback,
                ...(discoveredDepLabels.length > 0
                  ? { models_sample: discoveredDepLabels }
                  : {}),
              };
            }
            if (claudeFallback.tier === 'invalid' && !classicVerdict && discoveredDeps.length === 0) {
              return claudeFallback;
            }
          }
        }
      }
      if (classicVerdict) {
        return await finalizeAzureOpenAiVerdict(classicVerdict, [
          ...discoveredClaudeIds,
          ...(classicVerdict.models_sample || []),
          ...v1DiscoveredModels,
        ]);
      }
    }
    if (v1UnverifiedFallback) return v1UnverifiedFallback;
  if (hintedClaudeInvalidFallback) return hintedClaudeInvalidFallback;
    return await maybeResolveCognitiveAlias({
      probed: true,
      tier: 'unverified',
      sub_provider: 'Azure OpenAI',
      base_url: cleanRes,
      summary:
        discoveredDepLabels.length > 0
          ? `实测Azure存活(${discoveredDepLabels.length}部署·待验出字)`.slice(0, 36)
          : `实测Azure存活(缺部署名·${catalogCount > 0 ? `目录${catalogCount}模型` : 'ok'})`.slice(0, 36),
      probe_mode: mode,
      http_status: 200,
      ...(discoveredDepLabels.length > 0 ? { models_sample: discoveredDepLabels } : {}),
      ...modelsLimits,
    });
  }

  if (v1UnverifiedFallback) return v1UnverifiedFallback;
  if (hintedClaudeInvalidFallback) return hintedClaudeInvalidFallback;

  if (
    sawDnsNotFound &&
    /\.(?:openai\.azure\.com|cognitiveservices\.azure\.com|services\.ai\.azure\.com)$/i.test(cleanOrigin)
  ) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'Azure OpenAI',
      base_url: cleanRes,
      summary: '实测Azure域名不存在(资源已删)',
      probe_mode: mode,
    };
  }
  return { probed: false, tier: 'unverified', sub_provider: 'Azure OpenAI', base_url: cleanRes, summary: '', probe_mode: mode };
}

function sha256Hex(data: string): string {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function awsUriEncodeSegment(seg: string): string {
  return encodeURIComponent(seg).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function signAwsV4Headers(params: {
  method: 'GET' | 'POST';
  url: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  body?: string;
  contentType?: string;
}): Record<string, string> {
  const parsed = new URL(params.url);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const bodyStr = params.body || '';
  const payloadHash = sha256Hex(bodyStr);

  const canonicalHeadersObj: Record<string, string> = {
    host: parsed.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (params.contentType) {
    canonicalHeadersObj['content-type'] = params.contentType;
  }
  if (params.sessionToken) {
    canonicalHeadersObj['x-amz-security-token'] = params.sessionToken;
  }

  const sortedKeys = Object.keys(canonicalHeadersObj).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${canonicalHeadersObj[k].trim()}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const queryParams = Array.from(parsed.searchParams.entries()).sort(([a], [b]) => a.localeCompare(b));
  const canonicalQuery = queryParams
    .map(([k, v]) => `${awsUriEncodeSegment(k)}=${awsUriEncodeSegment(v)}`)
    .join('&');
  // AWS SigV4 (non-S3 services like sts/bedrock) double-encodes percent-encoded path chars (e.g. %3A -> %253A).
  const canonicalPath = (parsed.pathname || '/')
    .split('/')
    .map((seg) => awsUriEncodeSegment(seg))
    .join('/');
  const canonicalRequest = [
    params.method,
    canonicalPath,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${params.region}/${params.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, params.service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const out: Record<string, string> = {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (params.contentType) out['Content-Type'] = params.contentType;
  if (params.sessionToken) out['x-amz-security-token'] = params.sessionToken;
  return out;
}

interface BedrockProbeCandidate {
  modelId: string;
  isFlagship: boolean;
  shortLabel: string;
}

type BedrockRuntimeOutcome =
  | {
      outcome: 'ok';
      hitModelId: string;
      isFlagship: boolean;
      shortLabel: string;
      countTokensOk: boolean;
      countTokensDenied: boolean;
      httpStatus: 200;
    }
  | {
      outcome:
        | 'use_case_not_submitted'
        | 'invalid_auth'
        | 'billing_blocked'
        | 'no_invoke_permission'
        | 'throttled'
        | 'no_available_model'
        | 'network_error';
      httpStatus?: number;
      detail?: string;
    };

function inferBedrockGeoPrefix(region: string): string {
  const r = (region || '').trim().toLowerCase();
  if (r.startsWith('us-')) return 'us';
  if (r.startsWith('eu-')) return 'eu';
  if (r.startsWith('ap-')) return 'ap';
  return 'global';
}

function formatBedrockModelLabel(modelId: string, preserveLower = false): string {
  const clean = (modelId || '')
    .trim()
    .replace(/^(?:us|eu|ap|global|jp|au)\./i, '')
    .replace(/^(?:anthropic|openai|meta|mistral|amazon|cohere|deepseek)\./i, '')
    .replace(/-202\d{5}(?:-v\d+(?::\d+)?)?$/i, '')
    .replace(/-v\d+(?::\d+)?$/i, '');
  if (!clean) return 'Claude';
  if (preserveLower) return shortenModelName(clean);
  if (/^claude[-_]?/i.test(clean)) {
    const rest = clean.replace(/^claude[-_]?/i, '');
    return rest ? `Claude-${rest.slice(0, 14)}` : 'Claude';
  }
  return shortenModelName(clean);
}

function scoreBedrockClaudeModel(modelId: string): { family: 'opus' | 'sonnet' | 'haiku' | 'other'; rank: number } {
  const low = modelId.toLowerCase();
  const family: 'opus' | 'sonnet' | 'haiku' | 'other' = low.includes('opus')
    ? 'opus'
    : low.includes('sonnet')
      ? 'sonnet'
      : low.includes('haiku')
        ? 'haiku'
        : 'other';
  const mNew = /claude-(?:opus|sonnet|haiku)-(\d{1,2})(?:[.-](\d{1,2})(?!\d))?/i.exec(low);
  const mOld = /claude-(\d{1,2})(?:[.-](\d{1,2})(?!\d))?-(?:opus|sonnet|haiku)/i.exec(low);
  const mMatch = mNew || mOld;
  const maj = mMatch ? Number(mMatch[1] || 0) : 0;
  const min = mMatch ? Number(mMatch[2] || 0) : 0;
  const dateM = /-(202\d{5})/i.exec(low);
  const dateScore = dateM ? Number(dateM[1]) % 100000 : 0;
  return { family, rank: maj * 1_000_000 + min * 10_000 + dateScore };
}

function selectBedrockProbeCandidates(
  brModels: string[],
  targetModels: string[] | undefined,
  region: string,
): BedrockProbeCandidate[] {
  const geo = inferBedrockGeoPrefix(region);
  const validModels = brModels.filter((m) => m && !/:\d+[km]$/i.test(m));
  const out: BedrockProbeCandidate[] = [];
  const seen = new Set<string>();
  const addCandidate = (modelId: string, isFlagship: boolean) => {
    const id = modelId.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({
      modelId: id,
      isFlagship,
      shortLabel: formatBedrockModelLabel(id, isFlagship),
    });
  };

  for (const t of targetModels || []) {
    const targetClean = t.trim().toLowerCase();
    if (!targetClean) continue;
    const matched = validModels.find((m) => m.toLowerCase().includes(targetClean));
    if (matched) {
      addCandidate(matched, true);
    } else if (validModels.length === 0 && out.length < 2) {
      addCandidate(t.trim(), true);
    }
  }

  const claudeModels = validModels
    .filter((m) => /anthropic\.claude/i.test(m))
    .map((m) => ({ modelId: m, ...scoreBedrockClaudeModel(m) }))
    .sort((a, b) => b.rank - a.rank);

  const opus = claudeModels.filter((c) => c.family === 'opus');
  const sonnet = claudeModels.filter((c) => c.family === 'sonnet');
  const haiku = claudeModels.filter((c) => c.family === 'haiku');
  const others = claudeModels.filter((c) => c.family === 'other');

  for (const c of [opus[0], sonnet[0], sonnet[1], haiku[0], opus[1], ...others]) {
    if (c) addCandidate(c.modelId, false);
    if (out.length >= 4) break;
  }

  if (claudeModels.length === 0 && out.length < 4) {
    for (const fb of [
      'global.anthropic.claude-sonnet-4-6',
      `${geo}.anthropic.claude-sonnet-4-5-20250929-v1:0`,
      'anthropic.claude-3-5-sonnet-20241022-v2:0',
      'anthropic.claude-3-haiku-20240307-v1:0',
    ]) {
      addCandidate(fb, false);
      if (out.length >= 4) break;
    }
  }

  return out.slice(0, 4);
}

async function probeBedrockRuntimeInference(params: {
  region: string;
  auth:
    | { kind: 'bearer'; token: string }
    | { kind: 'sigv4'; accessKeyId: string; secretAccessKey: string; sessionToken?: string };
  candidates: BedrockProbeCandidate[];
  timeoutMs: number;
  httpRequest: ProbeHttpRequestFn;
}): Promise<BedrockRuntimeOutcome> {
  const { region, auth, candidates, timeoutMs, httpRequest } = params;
  const geo = inferBedrockGeoPrefix(region);
  const converseBody = JSON.stringify({
    messages: [{ role: 'user', content: [{ text: 'hi' }] }],
    inferenceConfig: { maxTokens: 1 },
  });
  const countTokensBody = JSON.stringify({
    input: { converse: { messages: [{ role: 'user', content: [{ text: 'hi' }] }] } },
  });

  const buildHeaders = (url: string, body: string): Record<string, string> => {
    if (auth.kind === 'bearer') {
      return {
        Authorization: `Bearer ${auth.token}`,
        'Content-Type': 'application/json',
      };
    }
    return signAwsV4Headers({
      method: 'POST',
      url,
      region,
      // AWS SigV4 requires signing service = 'bedrock' even against bedrock-runtime.* endpoints.
      service: 'bedrock',
      accessKeyId: auth.accessKeyId,
      secretAccessKey: auth.secretAccessKey,
      sessionToken: auth.sessionToken,
      body,
      contentType: 'application/json',
    });
  };

  const USE_CASE_FORM_RE = /use case details have not been submitted|Anthropic use case details form/i;
  const INVALID_AUTH_RE =
    /InvalidClientTokenId|UnrecognizedClientException|InvalidSignatureException|SignatureDoesNotMatch|ExpiredToken/i;
  const BILLING_BLOCK_RE =
    /INVALID_PAYMENT_INSTRUMENT|payment instrument|Verify your payment|SubscriptionRequiredException|account.*suspended/i;
  const IAM_INVOKE_DENY_RE =
    /not authorized to perform:\s*bedrock(?:-runtime)?:InvokeModel|with an explicit deny/i;
  const PROFILE_REQUIRED_RE =
    /on-demand throughput isn'?t supported|inference profile|retry your request with the ID or ARN of an inference profile/i;

  let sawThrottling = false;
  let lastStatus: number | undefined;
  let allNetworkErrors = candidates.length > 0;

  for (const cand of candidates) {
    let activeModelId = cand.modelId;
    const callConverse = async (modelId: string): Promise<ProbeHttpResponse | null> => {
      const url = `https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(modelId)}/converse`;
      try {
        return await httpRequest({
          url,
          method: 'POST',
          headers: buildHeaders(url, converseBody),
          body: converseBody,
          timeoutMs,
        });
      } catch {
        return null;
      }
    };

    let res = await callConverse(activeModelId);
    if (!res) continue;

    if (
      res.status === 400 &&
      PROFILE_REQUIRED_RE.test(res.body) &&
      !/^(?:us|eu|ap|global|jp|au)\./i.test(activeModelId)
    ) {
      const baseModelId = activeModelId;
      const profileId = `${geo}.${baseModelId}`;
      const profileRes = await callConverse(profileId);
      if (profileRes) {
        activeModelId = profileId;
        res = profileRes;
      }
      if (
        geo !== 'global' &&
        (!res ||
          ((res.status === 400 || res.status === 404) && !USE_CASE_FORM_RE.test(res.body)) ||
          (res.status === 403 && PROFILE_REQUIRED_RE.test(res.body)))
      ) {
        const globalId = `global.${baseModelId}`;
        const globalRes = await callConverse(globalId);
        if (globalRes) {
          activeModelId = globalId;
          res = globalRes;
        }
      }
    }

    allNetworkErrors = false;
    lastStatus = res.status;

    if (res.status === 200) {
      const parsed = tryParseJson(res.body);
      const hasEmbeddedError =
        Boolean(parsed?.error) ||
        (typeof parsed?.message === 'string' && !parsed?.output && !parsed?.usage);
      if (!hasEmbeddedError) {
        const baseModelForCount = activeModelId.replace(/^(?:us|eu|ap|global|jp|au)\./i, '');
        const ctUrl = `https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(baseModelForCount)}/count-tokens`;
        let countTokensOk = false;
        let countTokensDenied = false;
        try {
          const ctRes = await httpRequest({
            url: ctUrl,
            method: 'POST',
            headers: buildHeaders(ctUrl, countTokensBody),
            body: countTokensBody,
            timeoutMs: Math.min(timeoutMs, 8000),
          });
          if (ctRes.status === 200) {
            countTokensOk = true;
          } else if (
            ctRes.status === 403 &&
            /AccessDenied|not authorized|count-?tokens|CountTokens/i.test(ctRes.body)
          ) {
            countTokensDenied = true;
          }
        } catch {
          // countTokens probe is advisory; do not fail live inference result
        }
        return {
          outcome: 'ok',
          hitModelId: activeModelId,
          isFlagship: cand.isFlagship,
          shortLabel: cand.shortLabel,
          countTokensOk,
          countTokensDenied,
          httpStatus: 200,
        };
      }
    }

    if (USE_CASE_FORM_RE.test(res.body)) {
      return { outcome: 'use_case_not_submitted', httpStatus: res.status };
    }
    if (res.status === 401 || INVALID_AUTH_RE.test(res.body)) {
      return { outcome: 'invalid_auth', httpStatus: res.status };
    }
    if (res.status === 402 || BILLING_BLOCK_RE.test(res.body)) {
      return { outcome: 'billing_blocked', httpStatus: res.status };
    }
    if (res.status === 403 && IAM_INVOKE_DENY_RE.test(res.body)) {
      return { outcome: 'no_invoke_permission', httpStatus: 403 };
    }
    if (res.status === 429) {
      sawThrottling = true;
      continue;
    }
  }

  if (allNetworkErrors) {
    return { outcome: 'network_error' };
  }
  if (sawThrottling) {
    return { outcome: 'throttled', httpStatus: 429 };
  }
  return { outcome: 'no_available_model', httpStatus: lastStatus || 403 };
}

function buildBedrockSuccessSummary(
  outcome: Extract<BedrockRuntimeOutcome, { outcome: 'ok' }>,
  region: string,
): string {
  const isGlobal = /^global\./i.test(outcome.hitModelId);
  const regionTag = isGlobal ? `global/${region}` : region;
  const ctSuffix = outcome.countTokensDenied
    ? '·缺countTokens'
    : outcome.countTokensOk
      ? '·含CT'
      : '';
  const body = outcome.isFlagship
    ? `实测Bedrock可用·顶级${outcome.shortLabel}(${regionTag})${ctSuffix}`
    : `实测Bedrock可用·${outcome.shortLabel}(${regionTag})${ctSuffix}`;
  return body.slice(0, 64);
}

function buildBedrockLowTierSummary(
  outcome: Extract<BedrockRuntimeOutcome, { outcome: 'ok' }>,
  region: string,
): string {
  const isGlobal = /^global\./i.test(outcome.hitModelId);
  const regionTag = isGlobal ? `global/${region}` : region;
  const ctSuffix = outcome.countTokensDenied
    ? '·缺countTokens'
    : outcome.countTokensOk
      ? '·含CT'
      : '';
  return `仅低阶可用·${outcome.shortLabel}(无目标模型·${regionTag})${ctSuffix}`.slice(0, 64);
}

export async function probeAwsBedrock(
  secret: string,
  opts: { zeroCostOnly: boolean; timeoutMs: number; httpRequest: ProbeHttpRequestFn; targetModels?: string[] },
): Promise<CredentialProbeResult> {
  const mode: 'deep' | 'zero_cost' = opts.zeroCostOnly ? 'zero_cost' : 'deep';
  const parts = secret.split('|').map((s) => s.trim());

  // 1. New AWS Bedrock Bearer API Key: ABSK...|region (with multi-region fallback)
  if (parts[0].startsWith('ABSK')) {
    const absk = parts[0];
    const region = parts[1] || 'us-east-1';
    const abskRegions = Array.from(new Set([region, 'us-east-1', 'us-west-2', 'eu-west-1'].filter(Boolean)));
    let saw403 = false;
    let saw403Reg = region;
    let lastAbskRuntimeOutcome: BedrockRuntimeOutcome | null = null;
    let lastAbskRuntimeRegion = region;
    let lastAbskSamples: string[] = [];

    for (const reg of abskRegions) {
      const url = `https://bedrock.${reg}.amazonaws.com/foundation-models?byProvider=Anthropic`;
      try {
        const res = await opts.httpRequest({
          url,
          method: 'GET',
          headers: { Authorization: `Bearer ${absk}` },
          timeoutMs: opts.timeoutMs,
        });
        if (res.status === 200) {
          const bj = tryParseJson(res.body);
          const brModels = Array.isArray(bj?.modelSummaries)
            ? (bj.modelSummaries as Array<Record<string, unknown>>).map((m) => String(m.modelId || '').trim()).filter(Boolean)
            : [];
          const targetHits = (opts.targetModels || [])
            .map((t) => brModels.find((m) => m.toLowerCase().includes(t.toLowerCase())))
            .filter((x): x is string => Boolean(x));
          const hasClaude = /anthropic\.claude/i.test(res.body);
          const rankedSamples = rankModelsForSample([...targetHits, ...brModels], 16);
          if (rankedSamples.length > 0 && lastAbskSamples.length === 0) {
            lastAbskSamples = rankedSamples;
          }

          if (opts.zeroCostOnly) {
            return {
              probed: true,
              tier: 'unverified',
              sub_provider: 'AWS Bedrock',
              base_url: '',
              summary: (hasClaude ? `Bedrock目录存活·未验推理(${reg})` : `Bedrock存活·未验推理(${reg})`).slice(0, 44),
              probe_mode: 'zero_cost',
              http_status: 200,
              ...(rankedSamples.length > 0 ? { models_sample: rankedSamples } : {}),
            };
          }

          const candidates = selectBedrockProbeCandidates(brModels, opts.targetModels, reg);
          const rtRes = await probeBedrockRuntimeInference({
            region: reg,
            auth: { kind: 'bearer', token: absk },
            candidates,
            timeoutMs: opts.timeoutMs,
            httpRequest: opts.httpRequest,
          });
          lastAbskRuntimeOutcome = rtRes;
          lastAbskRuntimeRegion = reg;

          if (rtRes.outcome === 'ok') {
            const orderedSamples = rankModelsForSample([rtRes.hitModelId, ...targetHits, ...brModels], 16);
            const hasConfiguredTargets = Boolean(opts.targetModels?.some((m) => String(m || '').trim().length > 0));
            const steppedDown = hasConfiguredTargets && !rtRes.isFlagship;
            return {
              probed: true,
              tier: steppedDown ? 'low_tier' : 'paid',
              sub_provider: 'AWS Bedrock',
              base_url: '',
              summary: steppedDown
                ? buildBedrockLowTierSummary(rtRes, reg)
                : buildBedrockSuccessSummary(rtRes, reg),
              probe_mode: 'deep',
              http_status: 200,
              ...(orderedSamples.length > 0 ? { models_sample: orderedSamples } : {}),
            };
          }
          if (rtRes.outcome === 'use_case_not_submitted') {
            return {
              probed: true,
              tier: 'free',
              sub_provider: 'AWS Bedrock',
              base_url: '',
              summary: `AWS存活·未填Anthropic用途表(${reg})`.slice(0, 44),
              probe_mode: 'deep',
              http_status: rtRes.httpStatus,
              ...(rankedSamples.length > 0 ? { models_sample: rankedSamples } : {}),
            };
          }
          if (rtRes.outcome === 'billing_blocked') {
            return {
              probed: true,
              tier: 'free',
              sub_provider: 'AWS Bedrock',
              base_url: '',
              summary: `AWS存活·账单/订阅受限(${reg})`.slice(0, 44),
              probe_mode: 'deep',
              http_status: rtRes.httpStatus,
              ...(rankedSamples.length > 0 ? { models_sample: rankedSamples } : {}),
            };
          }
          if (rtRes.outcome === 'invalid_auth') {
            return {
              probed: true,
              tier: 'invalid',
              sub_provider: 'AWS Bedrock',
              base_url: '',
              summary: `实测${rtRes.httpStatus || 401} Bedrock Key已失效`,
              probe_mode: 'deep',
              http_status: rtRes.httpStatus || 401,
            };
          }
          // no_invoke_permission / throttled / no_available_model -> try next region
          continue;
        }
        if (res.status === 401) {
          return {
            probed: true,
            tier: 'invalid',
            sub_provider: 'AWS Bedrock',
            base_url: '',
            summary: '实测401 Bedrock Key已失效',
            probe_mode: mode,
            http_status: 401,
          };
        }
        if (res.status === 403) {
          if (opts.zeroCostOnly) {
            saw403 = true;
            saw403Reg = reg;
            continue;
          }
          const candidates = selectBedrockProbeCandidates([], opts.targetModels, reg);
          const rtRes = await probeBedrockRuntimeInference({
            region: reg,
            auth: { kind: 'bearer', token: absk },
            candidates,
            timeoutMs: opts.timeoutMs,
            httpRequest: opts.httpRequest,
          });
          if (rtRes.outcome === 'ok') {
            return {
              probed: true,
              tier: 'paid',
              sub_provider: 'AWS Bedrock',
              base_url: '',
              summary: buildBedrockSuccessSummary(rtRes, reg),
              probe_mode: 'deep',
              http_status: 200,
              models_sample: [rtRes.hitModelId],
            };
          }
          if (rtRes.outcome === 'use_case_not_submitted') {
            return {
              probed: true,
              tier: 'free',
              sub_provider: 'AWS Bedrock',
              base_url: '',
              summary: `AWS存活·未填Anthropic用途表(${reg})`.slice(0, 44),
              probe_mode: 'deep',
              http_status: rtRes.httpStatus,
            };
          }
          if (rtRes.outcome === 'billing_blocked') {
            return {
              probed: true,
              tier: 'free',
              sub_provider: 'AWS Bedrock',
              base_url: '',
              summary: `AWS存活·账单/订阅受限(${reg})`.slice(0, 44),
              probe_mode: 'deep',
              http_status: rtRes.httpStatus,
            };
          }
          saw403 = true;
          saw403Reg = reg;
          continue;
        }
      } catch {
        // try next region
      }
    }

    if (lastAbskRuntimeOutcome?.outcome === 'throttled') {
      return {
        probed: true,
        tier: 'unverified',
        sub_provider: 'AWS Bedrock',
        base_url: '',
        summary: `AWS待核验·Bedrock限流429(${lastAbskRuntimeRegion})`.slice(0, 44),
        probe_mode: 'deep',
        http_status: 429,
        ...(lastAbskSamples.length > 0 ? { models_sample: lastAbskSamples } : {}),
      };
    }
    if (lastAbskRuntimeOutcome?.outcome === 'no_invoke_permission') {
      return {
        probed: true,
        tier: 'free',
        sub_provider: 'AWS Bedrock',
        base_url: '',
        summary: `AWS存活·无Bedrock推理权限(${lastAbskRuntimeRegion})`.slice(0, 44),
        probe_mode: 'deep',
        http_status: 403,
        ...(lastAbskSamples.length > 0 ? { models_sample: lastAbskSamples } : {}),
      };
    }
    if (lastAbskRuntimeOutcome?.outcome === 'no_available_model') {
      return {
        probed: true,
        tier: 'free',
        sub_provider: 'AWS Bedrock',
        base_url: '',
        summary: `AWS存活·无可用Claude模型(${lastAbskRuntimeRegion})`.slice(0, 44),
        probe_mode: 'deep',
        http_status: lastAbskRuntimeOutcome.httpStatus || 403,
        ...(lastAbskSamples.length > 0 ? { models_sample: lastAbskSamples } : {}),
      };
    }
    if (saw403) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'AWS Bedrock',
        base_url: '',
        summary: `实测403 Bedrock Key已失效`,
        probe_mode: opts.zeroCostOnly ? 'zero_cost' : 'deep',
        http_status: 403,
      };
    }
    return { probed: false, tier: 'unverified', sub_provider: 'AWS Bedrock', base_url: '', summary: '', probe_mode: mode };
  }

  // 2. Classic AWS IAM AK/SK pair: AKIA...|SECRET|region[|sessionToken]
  const [accessKeyId = '', secretAccessKey = '', region = 'us-east-1', sessionToken = ''] = parts;
  if (!accessKeyId || !secretAccessKey) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'AWS Bedrock',
      base_url: '',
      summary: 'AWS AK缺少配套SecretKey不可用',
      probe_mode: 'zero_cost',
    };
  }
  if (accessKeyId.startsWith('ASIA') && !sessionToken) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'AWS Bedrock',
      base_url: '',
      summary: 'AWS临时ASIA缺少SessionToken不可用',
      probe_mode: 'zero_cost',
    };
  }

  const stsUrl = 'https://sts.amazonaws.com/';
  const stsBody = 'Action=GetCallerIdentity&Version=2011-06-15';
  const stsHeaders = signAwsV4Headers({
    method: 'POST',
    url: stsUrl,
    region: 'us-east-1',
    service: 'sts',
    accessKeyId,
    secretAccessKey,
    sessionToken: sessionToken || undefined,
    body: stsBody,
    contentType: 'application/x-www-form-urlencoded; charset=utf-8',
  });

  let stsRes: ProbeHttpResponse;
  try {
    stsRes = await opts.httpRequest({
      url: stsUrl,
      method: 'POST',
      headers: stsHeaders,
      body: stsBody,
      timeoutMs: opts.timeoutMs,
    });
  } catch {
    return { probed: false, tier: 'unverified', sub_provider: 'AWS Bedrock', base_url: '', summary: '', probe_mode: mode };
  }

  if (stsRes.status === 403 || stsRes.status === 401 || /InvalidClientTokenId|SignatureDoesNotMatch|ExpiredToken/i.test(stsRes.body)) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'AWS Bedrock',
      base_url: '',
      summary: '实测AWS Key已失效',
      probe_mode: 'zero_cost',
      http_status: stsRes.status,
    };
  }
  if (stsRes.status !== 200) {
    return { probed: false, tier: 'unverified', sub_provider: 'AWS Bedrock', base_url: '', summary: '', probe_mode: mode, http_status: stsRes.status };
  }

  // STS verified live -> check Bedrock ListFoundationModels, then verify real Converse inference in deep mode
  const regionsToTry = Array.from(new Set([region, 'us-east-1', 'us-west-2'].filter(Boolean)));
  let sawAccessDenied = false;
  let lastRuntimeOutcome: BedrockRuntimeOutcome | null = null;
  let lastRuntimeRegion = region;
  let lastSamples: string[] = [];

  for (const reg of regionsToTry) {
    const bedrockUrl = `https://bedrock.${reg}.amazonaws.com/foundation-models`;
    const bedrockHeaders = signAwsV4Headers({
      method: 'GET',
      url: bedrockUrl,
      region: reg,
      service: 'bedrock',
      accessKeyId,
      secretAccessKey,
      sessionToken: sessionToken || undefined,
    });

    try {
      const brRes = await opts.httpRequest({
        url: bedrockUrl,
        method: 'GET',
        headers: bedrockHeaders,
        timeoutMs: opts.timeoutMs,
      });
      if (brRes.status === 200) {
        const bj = tryParseJson(brRes.body);
        const brModels = Array.isArray(bj?.modelSummaries)
          ? (bj.modelSummaries as Array<Record<string, unknown>>).map((m) => String(m.modelId || '').trim()).filter(Boolean)
          : [];
        const targetHits = (opts.targetModels || [])
          .map((t) => brModels.find((m) => m.toLowerCase().includes(t.toLowerCase())))
          .filter((x): x is string => Boolean(x));
        const hasClaude = /anthropic\.claude/i.test(brRes.body);
        const rankedSamples = rankModelsForSample([...targetHits, ...brModels], 16);
        if (rankedSamples.length > 0 && lastSamples.length === 0) {
          lastSamples = rankedSamples;
        }

        if (opts.zeroCostOnly) {
          return {
            probed: true,
            tier: 'unverified',
            sub_provider: 'AWS Bedrock',
            base_url: '',
            summary: (hasClaude ? `Bedrock目录存活·未验推理(${reg})` : `Bedrock存活·未验推理(${reg})`).slice(0, 44),
            probe_mode: 'zero_cost',
            http_status: 200,
            ...(rankedSamples.length > 0 ? { models_sample: rankedSamples } : {}),
          };
        }

        const candidates = selectBedrockProbeCandidates(brModels, opts.targetModels, reg);
        const rtRes = await probeBedrockRuntimeInference({
          region: reg,
          auth: {
            kind: 'sigv4',
            accessKeyId,
            secretAccessKey,
            sessionToken: sessionToken || undefined,
          },
          candidates,
          timeoutMs: opts.timeoutMs,
          httpRequest: opts.httpRequest,
        });
        lastRuntimeOutcome = rtRes;
        lastRuntimeRegion = reg;

        if (rtRes.outcome === 'ok') {
          const orderedSamples = rankModelsForSample([rtRes.hitModelId, ...targetHits, ...brModels], 16);
          const hasConfiguredTargets = Boolean(opts.targetModels?.some((m) => String(m || '').trim().length > 0));
          const steppedDown = hasConfiguredTargets && !rtRes.isFlagship;
          return {
            probed: true,
            tier: steppedDown ? 'low_tier' : 'paid',
            sub_provider: 'AWS Bedrock',
            base_url: '',
            summary: steppedDown
              ? `仅低阶可用·${rtRes.shortLabel}(无目标模型·${reg})`.slice(0, 56)
              : buildBedrockSuccessSummary(rtRes, reg),
            probe_mode: 'deep',
            http_status: 200,
            ...(orderedSamples.length > 0 ? { models_sample: orderedSamples } : {}),
          };
        }
        if (rtRes.outcome === 'use_case_not_submitted') {
          return {
            probed: true,
            tier: 'free',
            sub_provider: 'AWS Bedrock',
            base_url: '',
            summary: `AWS存活·未填Anthropic用途表(${reg})`.slice(0, 44),
            probe_mode: 'deep',
            http_status: rtRes.httpStatus,
            ...(rankedSamples.length > 0 ? { models_sample: rankedSamples } : {}),
          };
        }
        if (rtRes.outcome === 'no_invoke_permission') {
          return {
            probed: true,
            tier: 'free',
            sub_provider: 'AWS Bedrock',
            base_url: '',
            summary: `AWS存活·无Bedrock推理权限(${reg})`.slice(0, 44),
            probe_mode: 'deep',
            http_status: 403,
            ...(rankedSamples.length > 0 ? { models_sample: rankedSamples } : {}),
          };
        }
        if (rtRes.outcome === 'billing_blocked') {
          return {
            probed: true,
            tier: 'free',
            sub_provider: 'AWS Bedrock',
            base_url: '',
            summary: `AWS存活·账单/订阅受限(${reg})`.slice(0, 44),
            probe_mode: 'deep',
            http_status: rtRes.httpStatus,
            ...(rankedSamples.length > 0 ? { models_sample: rankedSamples } : {}),
          };
        }
        if (rtRes.outcome === 'invalid_auth') {
          return {
            probed: true,
            tier: 'invalid',
            sub_provider: 'AWS Bedrock',
            base_url: '',
            summary: '实测AWS Key已失效',
            probe_mode: 'deep',
            http_status: rtRes.httpStatus || 401,
          };
        }
        // no_available_model / throttled / network_error -> allow trying fallback regions (e.g. us-east-1, us-west-2)
        continue;
      }
      if (brRes.status === 403) {
        sawAccessDenied = true;
        if (!opts.zeroCostOnly) {
          const candidates = selectBedrockProbeCandidates([], opts.targetModels, reg);
          const rtRes = await probeBedrockRuntimeInference({
            region: reg,
            auth: {
              kind: 'sigv4',
              accessKeyId,
              secretAccessKey,
              sessionToken: sessionToken || undefined,
            },
            candidates,
            timeoutMs: opts.timeoutMs,
            httpRequest: opts.httpRequest,
          });
          lastRuntimeOutcome = rtRes;
          lastRuntimeRegion = reg;
          if (rtRes.outcome === 'ok') {
            return {
              probed: true,
              tier: 'paid',
              sub_provider: 'AWS Bedrock',
              base_url: '',
              summary: buildBedrockSuccessSummary(rtRes, reg),
              probe_mode: 'deep',
              http_status: 200,
              models_sample: [rtRes.hitModelId],
            };
          }
          if (rtRes.outcome === 'use_case_not_submitted') {
            return {
              probed: true,
              tier: 'free',
              sub_provider: 'AWS Bedrock',
              base_url: '',
              summary: `AWS存活·未填Anthropic用途表(${reg})`.slice(0, 44),
              probe_mode: 'deep',
              http_status: rtRes.httpStatus,
            };
          }
          if (rtRes.outcome === 'billing_blocked') {
            return {
              probed: true,
              tier: 'free',
              sub_provider: 'AWS Bedrock',
              base_url: '',
              summary: `AWS存活·账单/订阅受限(${reg})`.slice(0, 44),
              probe_mode: 'deep',
              http_status: rtRes.httpStatus,
            };
          }
          if (rtRes.outcome === 'invalid_auth') {
            return {
              probed: true,
              tier: 'invalid',
              sub_provider: 'AWS Bedrock',
              base_url: '',
              summary: '实测AWS Key已失效',
              probe_mode: 'deep',
              http_status: rtRes.httpStatus || 401,
            };
          }
        }
      }
    } catch {
      // try next fallback region
    }
  }

  if (lastRuntimeOutcome?.outcome === 'throttled') {
    return {
      probed: true,
      tier: 'unverified',
      sub_provider: 'AWS Bedrock',
      base_url: '',
      summary: `AWS待核验·Bedrock限流429(${lastRuntimeRegion})`.slice(0, 44),
      probe_mode: 'deep',
      http_status: 429,
      ...(lastSamples.length > 0 ? { models_sample: lastSamples } : {}),
    };
  }
  if (lastRuntimeOutcome?.outcome === 'no_invoke_permission') {
    return {
      probed: true,
      tier: 'free',
      sub_provider: 'AWS Bedrock',
      base_url: '',
      summary: `AWS存活·无Bedrock推理权限(${lastRuntimeRegion})`.slice(0, 44),
      probe_mode: 'deep',
      http_status: 403,
      ...(lastSamples.length > 0 ? { models_sample: lastSamples } : {}),
    };
  }
  if (lastRuntimeOutcome?.outcome === 'no_available_model') {
    return {
      probed: true,
      tier: 'free',
      sub_provider: 'AWS Bedrock',
      base_url: '',
      summary: `AWS存活·无可用Claude模型(${region})`.slice(0, 44),
      probe_mode: 'deep',
      http_status: lastRuntimeOutcome.httpStatus || 403,
      ...(lastSamples.length > 0 ? { models_sample: lastSamples } : {}),
    };
  }

  return {
    probed: true,
    tier: 'free',
    sub_provider: 'AWS Bedrock',
    base_url: '',
    summary: (sawAccessDenied ? `实测AWS存活·无Bedrock权限(${region})` : `实测AWS存活·未开通Bedrock(${region})`).slice(0, 36),
    probe_mode: 'zero_cost',
    http_status: sawAccessDenied ? 403 : 200,
  };
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function mapGcpLocationToRegionHint(rawLoc: string): string {
  const s = (rawLoc || '').trim().toLowerCase();
  if (!s) return '';
  if (/^us$|^us-|^nam\d*/.test(s)) return 'US';
  if (/^eu$|^eur\d*|^europe-/.test(s)) return 'EU';
  if (/^asia-northeast[12]/.test(s)) return 'JP';
  if (/^asia-northeast3/.test(s)) return 'KR';
  if (/^asia-southeast1/.test(s)) return 'SG';
  if (/^asia-east1/.test(s)) return 'TW';
  if (/^asia-east2/.test(s)) return 'HK';
  if (/^asia-south/.test(s)) return 'IN';
  if (/^asia$|^asia-/.test(s)) return 'ASIA';
  if (/^australia-/.test(s)) return 'AU';
  if (/^northamerica-/.test(s)) return 'CA';
  if (/^southamerica-/.test(s)) return 'BR';
  if (/^me-/.test(s)) return 'ME';
  return '';
}

interface VertexSaMetadata {
  billingEnabled?: boolean;
  billingOpen?: boolean;
  billingCurrency?: string;
  billingDisplayName?: string;
  isTrialBilling?: boolean;
  regionHint?: string;
  createdMonth?: string;
  quotaRpm?: number;
  quotaZero?: boolean;
}

export function extractVertexQuotaRpm(body: string): { quotaRpm?: number; quotaZero?: boolean } {
  const parsed = tryParseJson(body);
  const metrics = Array.isArray(parsed?.metrics) ? (parsed.metrics as Array<Record<string, unknown>>) : [];
  if (metrics.length === 0) return {};

  let preferredPositive = 0;
  let preferredZero = false;
  let fallbackPositive = 0;
  let fallbackZero = false;

  for (const m of metrics) {
    const metricName = typeof m?.metric === 'string' ? m.metric : '';
    const isGenerateContent = /generate_content_requests_per_minute/i.test(metricName);
    const isFallbackRpm =
      !isGenerateContent &&
      /online_prediction_requests_per_base_model|base_model_requests_per_minute/i.test(metricName);
    if (!isGenerateContent && !isFallbackRpm) continue;

    const limits = Array.isArray(m?.consumerQuotaLimits)
      ? (m.consumerQuotaLimits as Array<Record<string, unknown>>)
      : [];
    for (const lim of limits) {
      const buckets = Array.isArray(lim?.quotaBuckets)
        ? (lim.quotaBuckets as Array<Record<string, unknown>>)
        : [];
      for (const b of buckets) {
        const dims =
          b?.dimensions && typeof b.dimensions === 'object' ? (b.dimensions as Record<string, unknown>) : null;
        if (dims && typeof dims.base_model === 'string' && dims.base_model.trim() && !/gemini/i.test(dims.base_model)) {
          continue;
        }
        const rawVal = b?.effectiveLimit ?? b?.defaultLimit;
        const val = typeof rawVal === 'number' ? rawVal : typeof rawVal === 'string' ? Number(rawVal) : Number.NaN;
        if (!Number.isFinite(val) || val < 0 || val >= 10_000_000) continue;

        if (isGenerateContent) {
          if (val === 0) preferredZero = true;
          else if (val > preferredPositive) preferredPositive = val;
        } else {
          if (val === 0) fallbackZero = true;
          else if (val > fallbackPositive) fallbackPositive = val;
        }
      }
    }
  }

  if (preferredPositive > 0) return { quotaRpm: Math.round(preferredPositive) };
  if (fallbackPositive > 0) return { quotaRpm: Math.round(fallbackPositive) };
  if (preferredZero || fallbackZero) return { quotaRpm: 0, quotaZero: true };
  return {};
}

async function probeVertexSaMetadata(
  projectId: string,
  accessToken: string,
  opts: { timeoutMs: number; httpRequest: ProbeHttpRequestFn },
): Promise<VertexSaMetadata> {
  const pid = encodeURIComponent(projectId);
  const headers = { Authorization: `Bearer ${accessToken}` };
  const metaTimeout = Math.min(opts.timeoutMs, 5_000);

  const safeGet = async (url: string): Promise<ProbeHttpResponse | null> => {
    try {
      return await opts.httpRequest({ url, method: 'GET', headers, timeoutMs: metaTimeout });
    } catch {
      return null;
    }
  };

  const [billInfoRes, projRes, bucketRes, quotaRes] = await Promise.all([
    safeGet(`https://cloudbilling.googleapis.com/v1/projects/${pid}/billingInfo`),
    safeGet(`https://cloudresourcemanager.googleapis.com/v1/projects/${pid}`),
    safeGet(`https://storage.googleapis.com/storage/v1/b?project=${pid}&maxResults=5`),
    safeGet(
      `https://serviceusage.googleapis.com/v1beta1/projects/${pid}/services/aiplatform.googleapis.com/consumerQuotaMetrics?pageSize=100`,
    ),
  ]);

  let billingEnabled: boolean | undefined;
  let billingOpen: boolean | undefined;
  let billingCurrency: string | undefined;
  let billingDisplayName: string | undefined;
  let isTrialBilling: boolean | undefined;
  if (billInfoRes && billInfoRes.status === 200) {
    const bj = tryParseJson(billInfoRes.body);
    if (typeof bj?.billingEnabled === 'boolean') {
      billingEnabled = bj.billingEnabled;
    }
    const acctName = typeof bj?.billingAccountName === 'string' ? bj.billingAccountName.trim() : '';
    if (acctName && /^billingAccounts\/[A-Za-z0-9-]+$/.test(acctName)) {
      const acctRes = await safeGet(`https://cloudbilling.googleapis.com/v1/${acctName}`);
      if (acctRes && acctRes.status === 200) {
        const aj = tryParseJson(acctRes.body);
        const cur = typeof aj?.currencyCode === 'string' ? aj.currencyCode.trim().toUpperCase() : '';
        if (/^[A-Z]{3}$/.test(cur)) {
          billingCurrency = cur;
        }
        if (typeof aj?.open === 'boolean') {
          billingOpen = aj.open;
        }
        const dn = typeof aj?.displayName === 'string' ? aj.displayName.trim() : '';
        if (dn) {
          billingDisplayName = dn;
          if (/\b(?:trial|free[\s_-]*tier|free[\s_-]*trial)\b|试用/i.test(dn)) {
            isTrialBilling = true;
          }
        }
      }
    }
  }

  let createdMonth: string | undefined;
  if (projRes && projRes.status === 200) {
    const pj = tryParseJson(projRes.body);
    const ct = typeof pj?.createTime === 'string' ? pj.createTime.trim() : '';
    const m = /^(\d{4}-\d{2})/.exec(ct);
    if (m?.[1]) createdMonth = m[1];
  }

  let regionHint: string | undefined;
  if (bucketRes && bucketRes.status === 200) {
    const sj = tryParseJson(bucketRes.body);
    const items = Array.isArray(sj?.items) ? (sj.items as Array<Record<string, unknown>>) : [];
    for (const b of items) {
      const loc = typeof b?.location === 'string' ? b.location : '';
      const mapped = mapGcpLocationToRegionHint(loc);
      if (mapped) {
        regionHint = mapped;
        break;
      }
    }
  }

  if (!billingCurrency && !regionHint) {
    const compRes = await safeGet(
      `https://compute.googleapis.com/compute/v1/projects/${pid}/aggregated/instances?maxResults=5`,
    );
    if (compRes && compRes.status === 200) {
      const cj = tryParseJson(compRes.body);
      const itemsObj = cj?.items && typeof cj.items === 'object' ? (cj.items as Record<string, unknown>) : null;
      if (itemsObj) {
        for (const [scopeKey, val] of Object.entries(itemsObj)) {
          const zMatch = /^zones\/([a-z0-9-]+)$/i.exec(scopeKey);
          if (!zMatch) continue;
          const vObj = val && typeof val === 'object' ? (val as Record<string, unknown>) : null;
          if (!Array.isArray(vObj?.instances) || vObj.instances.length === 0) continue;
          const mapped = mapGcpLocationToRegionHint(zMatch[1]);
          if (mapped) {
            regionHint = mapped;
            break;
          }
        }
      }
    }
  }

  const quotaParsed = quotaRes && quotaRes.status === 200 ? extractVertexQuotaRpm(quotaRes.body) : {};

  return {
    billingEnabled,
    billingOpen,
    billingCurrency,
    billingDisplayName,
    isTrialBilling,
    regionHint,
    createdMonth,
    quotaRpm: quotaParsed.quotaRpm,
    quotaZero: quotaParsed.quotaZero,
  };
}

async function probeVertexClaudeOnProject(
  projectId: string,
  accessToken: string,
  opts: { timeoutMs: number; httpRequest: ProbeHttpRequestFn },
): Promise<{ supported: boolean; model?: string }> {
  const pid = encodeURIComponent(projectId);
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
  };
  const body = JSON.stringify({
    anthropic_version: 'vertex-2023-10-16',
    max_tokens: 4,
    messages: [{ role: 'user', content: pickMinimalProbePrompt() }],
  });
  const claudeTimeout = Math.min(opts.timeoutMs, 5_000);
  const urls = [
    `https://us-east5-aiplatform.googleapis.com/v1/projects/${pid}/locations/us-east5/publishers/anthropic/models/claude-sonnet-4@20250514:rawPredict`,
    `https://aiplatform.googleapis.com/v1/projects/${pid}/locations/global/publishers/anthropic/models/claude-sonnet-4@20250514:rawPredict`,
  ];

  for (const url of urls) {
    try {
      const res = await opts.httpRequest({
        url,
        method: 'POST',
        headers,
        body,
        timeoutMs: claudeTimeout,
      });
      if (
        res.status === 200 &&
        /"type"\s*:\s*"message"|(?:"content"\s*:\s*\[)/i.test(res.body) &&
        !inspectEmbeddedHttp200Error(res.body).isError
      ) {
        return { supported: true, model: 'claude-sonnet-4' };
      }
      if (res.status !== 404) {
        return { supported: false };
      }
    } catch {
      return { supported: false };
    }
  }
  return { supported: false };
}

async function probeVertexAi(
  secret: string,
  opts: {
    zeroCostOnly: boolean;
    timeoutMs: number;
    httpRequest: ProbeHttpRequestFn;
    checkExtraCapabilities?: boolean;
    deepAudit?: boolean;
    batchContext?: ProbeBatchContext;
    targetModels?: string[];
  },
): Promise<CredentialProbeResult> {
  const mode: 'deep' | 'zero_cost' = opts.zeroCostOnly ? 'zero_cost' : 'deep';
  const trimmed = secret.trim();
  const vertexPrimaryTarget = (opts.targetModels?.[0] || '').trim() || 'gemini-4-neon';
  const vertexPrimaryShort =
    vertexPrimaryTarget.toLowerCase() === 'gemini-4-neon' ? '4-neon' : shortenModelName(vertexPrimaryTarget);

  // 1. GCP Service Account JSON
  if (trimmed.startsWith('{') && trimmed.includes('service_account')) {
    let sa: Record<string, unknown> | null = null;
    try {
      sa = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return { probed: false, tier: 'unverified', sub_provider: 'Vertex AI', base_url: '', summary: '', probe_mode: mode };
    }
    const clientEmail = String(sa?.client_email || '').trim();
    const privateKey = String(sa?.private_key || '').trim();
    const projectId = String(sa?.project_id || '').trim();
    const tokenUri = String(sa?.token_uri || 'https://oauth2.googleapis.com/token').trim();
    if (!clientEmail || !privateKey || !projectId || !isSafePublicProbeUrl(tokenUri, false)) {
      return { probed: false, tier: 'unverified', sub_provider: 'Vertex AI', base_url: '', summary: '', probe_mode: mode };
    }

    let jwt = '';
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
      const payload = base64UrlEncode(
        JSON.stringify({
          iss: clientEmail,
          scope: 'https://www.googleapis.com/auth/cloud-platform',
          aud: tokenUri,
          iat: nowSec,
          exp: nowSec + 300,
        }),
      );
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(`${header}.${payload}`);
      signer.end();
      const sig = base64UrlEncode(signer.sign(privateKey));
      jwt = `${header}.${payload}.${sig}`;
    } catch {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: '实测GCP私钥格式无效',
        probe_mode: 'zero_cost',
      };
    }

    let tokRes: ProbeHttpResponse;
    try {
      tokRes = await opts.httpRequest({
        url: tokenUri,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(jwt)}`,
        timeoutMs: opts.timeoutMs,
      });
    } catch {
      return { probed: false, tier: 'unverified', sub_provider: 'Vertex AI', base_url: '', summary: '', probe_mode: mode };
    }

    if (tokRes.status === 400 || tokRes.status === 401 || /invalid_grant|account not found|deleted|disabled/i.test(tokRes.body)) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: '实测GCP服务账号已失效',
        probe_mode: 'zero_cost',
        http_status: tokRes.status,
      };
    }
    const tokJson = tryParseJson(tokRes.body);
    const accessToken = String(tokJson?.access_token || '').trim();
    if (!accessToken) {
      return { probed: false, tier: 'unverified', sub_provider: 'Vertex AI', base_url: '', summary: '', probe_mode: mode, http_status: tokRes.status };
    }

    const buildMetaSuffix = (saMeta: VertexSaMetadata): string => {
      const metaParts: string[] = [];
      if (saMeta.billingCurrency) metaParts.push(`账单${saMeta.billingCurrency}`);
      else if (saMeta.regionHint) metaParts.push(`参考${saMeta.regionHint}`);
      if (saMeta.createdMonth) metaParts.push(saMeta.createdMonth);
      return metaParts.length > 0 ? `·${metaParts.join('·')}` : '';
    };

    const pid = encodeURIComponent(projectId);
    const authHeaders = { Authorization: `Bearer ${accessToken}` };

    if (opts.zeroCostOnly) {
      const [vRes, saMeta] = await Promise.all([
        opts
          .httpRequest({
            url: `https://us-central1-aiplatform.googleapis.com/v1/projects/${pid}/locations/us-central1/models?pageSize=1`,
            method: 'GET',
            headers: authHeaders,
            timeoutMs: opts.timeoutMs,
          })
          .catch(() => null),
        opts.deepAudit === true
          ? probeVertexSaMetadata(projectId, accessToken, opts).catch((): VertexSaMetadata => ({}))
          : Promise.resolve<VertexSaMetadata>({}),
      ]);
      const metaSuffix = buildMetaSuffix(saMeta);
      const rpmField = saMeta.quotaRpm && saMeta.quotaRpm > 0 ? { rate_limit_rpm: saMeta.quotaRpm } : {};

      if (saMeta.billingEnabled === false) {
        return {
          probed: true,
          tier: 'free',
          sub_provider: 'Vertex AI',
          base_url: '',
          summary: `实测Vertex未绑结算${metaSuffix}·${projectId.slice(0, 14)}`.slice(0, 72),
          probe_mode: 'zero_cost',
          http_status: vRes?.status || 200,
          ...rpmField,
        };
      }
      if (saMeta.billingOpen === false) {
        return {
          probed: true,
          tier: 'free',
          sub_provider: 'Vertex AI',
          base_url: '',
          summary: `实测Vertex账单已关闭${metaSuffix}·${projectId.slice(0, 14)}`.slice(0, 72),
          probe_mode: 'zero_cost',
          http_status: vRes?.status || 200,
          ...rpmField,
        };
      }
      if (vRes?.status === 200) {
        return {
          probed: true,
          tier: 'unverified',
          sub_provider: 'Vertex AI',
          base_url: '',
          summary: `实测Vertex存活(未验推理)${saMeta.isTrialBilling ? '·疑似试用' : ''}${metaSuffix}·${projectId.slice(0, 12)}`.slice(
            0,
            72,
          ),
          probe_mode: 'zero_cost',
          http_status: 200,
          ...rpmField,
        };
      }
      if (vRes?.status === 403) {
        return {
          probed: true,
          tier: 'free',
          sub_provider: 'Vertex AI',
          base_url: '',
          summary: '实测GCP存活·Vertex未开通/受限',
          probe_mode: 'zero_cost',
          http_status: 403,
        };
      }
      return {
        probed: true,
        tier: 'unverified',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: `实测GCP SA存活·${projectId.slice(0, 16)}`.slice(0, 40),
        probe_mode: 'zero_cost',
        http_status: 200,
      };
    }

    const projKey = projectId.toLowerCase();
    const memo = opts.deepAudit !== true ? opts.batchContext?.vertexProjectMemos.get(projKey) : undefined;
    if (memo) {
      return {
        probed: true,
        tier: memo.tier,
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: `${memo.summaryBase}(同项目复用)·${projectId.slice(0, 12)}`.slice(0, 72),
        probe_mode: 'deep',
        http_status: memo.http_status ?? 200,
        ...(memo.models_sample ? { models_sample: memo.models_sample } : {}),
        ...(memo.rate_limit_rpm ? { rate_limit_rpm: memo.rate_limit_rpm } : {}),
      };
    }

    const recordProjectMemo = (entry: VertexProjectProbeMemo) => {
      if (opts.deepAudit !== true && opts.batchContext) {
        opts.batchContext.vertexProjectMemos.set(projKey, entry);
      }
    };

    // Deep mode: stealth minimal (default) skips GCP admin metadata & Claude; deepAudit=true queries full metadata + Claude
    const genHeaders = { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' };
    const genBody = JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: pickMinimalProbePrompt() }] }],
      generationConfig: { maxOutputTokens: 8 },
    });
    const [neonRes, saMeta] = await Promise.all([
      opts
        .httpRequest({
          url: `https://aiplatform.googleapis.com/v1/projects/${pid}/locations/global/publishers/google/models/${encodeURIComponent(vertexPrimaryTarget)}:generateContent`,
          method: 'POST',
          headers: genHeaders,
          body: genBody,
          timeoutMs: Math.min(opts.timeoutMs, 8_000),
        })
        .catch(() => null),
      opts.deepAudit === true
        ? probeVertexSaMetadata(projectId, accessToken, opts).catch((): VertexSaMetadata => ({}))
        : Promise.resolve<VertexSaMetadata>({}),
    ]);

    const metaSuffix = buildMetaSuffix(saMeta);
    const rpmField = saMeta.quotaRpm && saMeta.quotaRpm > 0 ? { rate_limit_rpm: saMeta.quotaRpm } : {};

    if (saMeta.billingEnabled === false) {
      return {
        probed: true,
        tier: 'free',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: `实测Vertex未绑结算${metaSuffix}·${projectId.slice(0, 14)}`.slice(0, 72),
        probe_mode: 'deep',
        http_status: 403,
        ...rpmField,
      };
    }
    if (saMeta.billingOpen === false) {
      return {
        probed: true,
        tier: 'free',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: `实测Vertex账单已关闭${metaSuffix}·${projectId.slice(0, 14)}`.slice(0, 72),
        probe_mode: 'deep',
        http_status: 403,
        ...rpmField,
      };
    }

    const neonOk = Boolean(neonRes && neonRes.status === 200 && isValidGeminiGenerateBody(neonRes.body));
    if (neonOk) {
      let claudeOk = false;
      if (opts.deepAudit === true && opts.checkExtraCapabilities !== false) {
        const claudeRes = await probeVertexClaudeOnProject(projectId, accessToken, opts).catch(
          (): { supported: boolean } => ({ supported: false }),
        );
        claudeOk = claudeRes.supported;
      }
      const modelsSample = claudeOk ? [vertexPrimaryTarget, 'claude-sonnet-4'] : [vertexPrimaryTarget];
      const capSuffix = `${claudeOk ? '·支持Claude' : ''}${saMeta.isTrialBilling ? '·疑似试用' : ''}`;
      recordProjectMemo({
        outcome: 'big_neon',
        tier: 'paid',
        summaryBase: `实测Vertex大额·${vertexPrimaryShort}`,
        models_sample: [vertexPrimaryTarget],
        ...(saMeta.quotaRpm && saMeta.quotaRpm > 0 ? { rate_limit_rpm: saMeta.quotaRpm } : {}),
        http_status: 200,
      });
      return {
        probed: true,
        tier: 'paid',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: `实测Vertex大额·${vertexPrimaryShort}${capSuffix}${metaSuffix}·${projectId.slice(0, 14)}`.slice(0, 72),
        probe_mode: 'deep',
        http_status: 200,
        models_sample: modelsSample,
        ...rpmField,
      };
    }
    if (neonRes?.status === 401) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: '实测Vertex鉴权失效(401)',
        probe_mode: 'deep',
        http_status: 401,
      };
    }

    // Step down once to active flash/3-flash inference (retry next only on 404)
    const flashSteps: Array<{ model: string; url: string }> = [
      {
        model: 'gemini-2.5-flash',
        url: `https://us-central1-aiplatform.googleapis.com/v1/projects/${pid}/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent`,
      },
      {
        model: 'gemini-2.5-flash',
        url: `https://aiplatform.googleapis.com/v1/projects/${pid}/locations/global/publishers/google/models/gemini-2.5-flash:generateContent`,
      },
      {
        model: 'gemini-3-flash-preview',
        url: `https://aiplatform.googleapis.com/v1/projects/${pid}/locations/global/publishers/google/models/gemini-3-flash-preview:generateContent`,
      },
    ];
    let flashRes: ProbeHttpResponse | null = null;
    let flashModel = 'gemini-2.5-flash';
    for (const step of flashSteps) {
      try {
        const r = await opts.httpRequest({
          url: step.url,
          method: 'POST',
          headers: genHeaders,
          body: genBody,
          timeoutMs: Math.min(opts.timeoutMs, 8_000),
        });
        flashRes = r;
        flashModel = step.model;
        if (r.status !== 404) break;
      } catch {
        break;
      }
    }

    const flashOk = Boolean(flashRes && flashRes.status === 200 && isValidGeminiGenerateBody(flashRes.body));
    if (flashOk) {
      const neonState: 'small' | 'rate_limited' | 'unknown' =
        neonRes?.status === 429
          ? 'rate_limited'
          : neonRes && (neonRes.status === 404 || neonRes.status === 403 || neonRes.status === 400)
            ? 'small'
            : 'unknown';
      const isSmallDowngrade = neonState === 'small';
      const baseLabel =
        isSmallDowngrade
          ? `仅低阶可用(无${vertexPrimaryShort})`
          : neonState === 'rate_limited'
            ? `实测Vertex可用(${vertexPrimaryShort}限流)`
            : '实测Vertex AI可用';
      const capSuffix = saMeta.isTrialBilling ? '·疑似试用' : '';
      const resolvedTier: CredentialAiTier = isSmallDowngrade ? 'low_tier' : 'paid';
      recordProjectMemo({
        outcome: 'small_flash',
        tier: resolvedTier,
        summaryBase: baseLabel,
        models_sample: [flashModel],
        ...(saMeta.quotaRpm && saMeta.quotaRpm > 0 ? { rate_limit_rpm: saMeta.quotaRpm } : {}),
        http_status: 200,
      });
      return {
        probed: true,
        tier: resolvedTier,
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: `${baseLabel}${capSuffix}${metaSuffix}·${projectId.slice(0, 14)}`.slice(0, 72),
        probe_mode: 'deep',
        http_status: 200,
        models_sample: [flashModel],
        ...rpmField,
      };
    }

    if (flashRes?.status === 401) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: '实测Vertex鉴权失效(401)',
        probe_mode: 'deep',
        http_status: 401,
      };
    }
    const earlyErr = [flashRes?.body, neonRes?.body]
      .map((b) => extractErrorText(b || ''))
      .join(' ')
      .toLowerCase();
    if (
      flashRes?.status === 429 ||
      neonRes?.status === 429 ||
      saMeta.quotaZero ||
      /resource_exhausted|quota/i.test(earlyErr)
    ) {
      recordProjectMemo({
        outcome: 'quota_exhausted',
        tier: 'free',
        summaryBase: '实测Vertex配额耗尽429',
        ...(saMeta.quotaRpm && saMeta.quotaRpm > 0 ? { rate_limit_rpm: saMeta.quotaRpm } : {}),
        http_status: 429,
      });
      return {
        probed: true,
        tier: 'free',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: `实测Vertex配额耗尽429${metaSuffix}·${projectId.slice(0, 12)}`.slice(0, 72),
        probe_mode: 'deep',
        http_status: 429,
        ...rpmField,
      };
    }

    const vRes = await opts
      .httpRequest({
        url: `https://us-central1-aiplatform.googleapis.com/v1/projects/${pid}/locations/us-central1/models?pageSize=1`,
        method: 'GET',
        headers: authHeaders,
        timeoutMs: opts.timeoutMs,
      })
      .catch(() => null);
    const statuses = [flashRes?.status, neonRes?.status, vRes?.status].filter(
      (x): x is number => typeof x === 'number' && x > 0,
    );
    const combinedErr = [flashRes?.body, neonRes?.body, vRes?.body]
      .map((b) => extractErrorText(b || ''))
      .join(' ')
      .toLowerCase();
    if (flashRes?.status === 403 || neonRes?.status === 403 || vRes?.status === 403) {
      const isBilling403 = /billing|not active|payment|delinquent|closed/i.test(combinedErr);
      const isApiDisabled403 = !isBilling403 && /has not been used|service_disabled|api.*disabled/i.test(combinedErr);
      if (isBilling403) {
        recordProjectMemo({
          outcome: 'billing_closed',
          tier: 'free',
          summaryBase: '实测Vertex未开通结算(403)',
          http_status: 403,
        });
      } else if (isApiDisabled403) {
        recordProjectMemo({
          outcome: 'api_disabled',
          tier: 'free',
          summaryBase: '实测GCP存活·Vertex API未启用',
          http_status: 403,
        });
      }
      const errSummary = isBilling403
        ? `实测Vertex未开通结算(403)${metaSuffix}·${projectId.slice(0, 12)}`
        : isApiDisabled403
          ? '实测GCP存活·Vertex API未启用'
          : vRes?.status === 200
            ? `实测Vertex无预测权限(403)${metaSuffix}·${projectId.slice(0, 12)}`
            : '实测GCP存活·Vertex未开通/受限';
      return {
        probed: true,
        tier: 'free',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: errSummary.slice(0, 72),
        probe_mode: 'deep',
        http_status: 403,
        ...rpmField,
      };
    }
    if (vRes?.status === 200) {
      return {
        probed: true,
        tier: 'unverified',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: `实测Vertex仅列表存活·未确认推理${metaSuffix}·${projectId.slice(0, 10)}`.slice(0, 72),
        probe_mode: 'deep',
        http_status: statuses[0] || 200,
        ...rpmField,
      };
    }
    return {
      probed: true,
      tier: 'unverified',
      sub_provider: 'Vertex AI',
      base_url: '',
      summary: `实测GCP SA存活·${projectId.slice(0, 16)}`.slice(0, 40),
      probe_mode: 'deep',
      http_status: 200,
    };
  }

  // 2. Vertex AI Express API Key (AQ.Ab8...)
  const expressPostBody = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: pickMinimalProbePrompt() }] }],
    generationConfig: { maxOutputTokens: 8 },
  });
  if (opts.zeroCostOnly) {
    try {
      const res = await opts.httpRequest({
        url: `https://aiplatform.googleapis.com/v1/publishers/google/models?key=${encodeURIComponent(trimmed)}`,
        method: 'GET',
        timeoutMs: opts.timeoutMs,
      });
      const errTxt = extractErrorText(res.body).toLowerCase();
      if (res.status === 200 && !inspectEmbeddedHttp200Error(res.body).isError) {
        const vModels = extractModelsList(res.body);
        const hasNeon = vModels.some((m) => m.toLowerCase().includes(vertexPrimaryTarget.toLowerCase()));
        const vSample = rankModelsForSample(vModels, 16);
        return {
          probed: true,
          tier: 'unverified',
          sub_provider: 'Vertex AI',
          base_url: '',
          summary: hasNeon
            ? `实测Vertex大额候选·含${vertexPrimaryShort}(未验余额)`.slice(0, 44)
            : '实测Vertex Express存活(未验余额)',
          probe_mode: 'zero_cost',
          http_status: 200,
          ...(vSample.length > 0 ? { models_sample: vSample } : {}),
        };
      }
      if (res.status === 401 || res.status === 403 || (res.status === 400 && /api_key_invalid|invalid/i.test(errTxt))) {
        return {
          probed: true,
          tier: 'invalid',
          sub_provider: 'Vertex AI',
          base_url: '',
          summary: `实测${res.status} Vertex Key已失效`,
          probe_mode: 'zero_cost',
          http_status: res.status,
        };
      }
      if (res.status === 429) {
        return {
          probed: true,
          tier: 'free',
          sub_provider: 'Vertex AI',
          base_url: '',
          summary: '实测Vertex限额429',
          probe_mode: 'zero_cost',
          http_status: 429,
        };
      }
    } catch {
      // network error
    }
    return { probed: false, tier: 'unverified', sub_provider: 'Vertex AI', base_url: '', summary: '', probe_mode: 'zero_cost' };
  }

  // Deep mode (Top-Down Early-Exit): probe flagship target (default gemini-4-neon) first; stop immediately on 200 or auth failure.
  let neonRes: ProbeHttpResponse | null = null;
  try {
    neonRes = await opts.httpRequest({
      url: `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(vertexPrimaryTarget)}:generateContent?key=${encodeURIComponent(trimmed)}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: expressPostBody,
      timeoutMs: opts.timeoutMs,
    });
    const neonErrTxt = extractErrorText(neonRes.body).toLowerCase();
    if (neonRes.status === 200 && isValidGeminiGenerateBody(neonRes.body)) {
      return {
        probed: true,
        tier: 'paid',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: `实测Vertex大额可用·支持${vertexPrimaryShort}`.slice(0, 44),
        probe_mode: 'deep',
        http_status: 200,
        models_sample: [vertexPrimaryTarget],
      };
    }
    if (neonRes.status === 401 || (neonRes.status === 400 && /api_key_invalid|invalid/i.test(neonErrTxt))) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: `实测${neonRes.status} Vertex Key已失效`,
        probe_mode: 'deep',
        http_status: neonRes.status,
      };
    }
  } catch {
    // network error on 4-neon attempt; try step-down once
  }

  // Step down once to active flash model (retry next only on 404)
  const fallbackModels = ['gemini-2.5-flash', 'gemini-3-flash-preview'];
  let flashRes: ProbeHttpResponse | null = null;
  let flashModel = fallbackModels[0];
  for (const m of fallbackModels) {
    try {
      const r = await opts.httpRequest({
        url: `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(trimmed)}`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: expressPostBody,
        timeoutMs: opts.timeoutMs,
      });
      flashRes = r;
      flashModel = m;
      if (r.status !== 404) break;
    } catch {
      break;
    }
  }
  if (flashRes) {
    const flashErrTxt = extractErrorText(flashRes.body).toLowerCase();
    if (flashRes.status === 200 && isValidGeminiGenerateBody(flashRes.body)) {
      const neonState: 'small' | 'rate_limited' | 'unknown' =
        neonRes?.status === 429
          ? 'rate_limited'
          : neonRes && (neonRes.status === 404 || neonRes.status === 403 || neonRes.status === 400)
            ? 'small'
            : 'unknown';
      const isSmallDowngrade = neonState === 'small';
      return {
        probed: true,
        tier: isSmallDowngrade ? 'low_tier' : 'paid',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary:
          isSmallDowngrade
            ? `仅低阶可用(无${vertexPrimaryShort})`
            : neonState === 'rate_limited'
              ? `实测Vertex Express可用(${vertexPrimaryShort}限流)`
              : '实测Vertex Express付费可用',
        probe_mode: 'deep',
        http_status: 200,
        models_sample: [flashModel],
      };
    }
    if (
      flashRes.status === 401 ||
      flashRes.status === 403 ||
      (flashRes.status === 400 && /api_key_invalid|invalid/i.test(flashErrTxt))
    ) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: `实测${flashRes.status} Vertex Key已失效`,
        probe_mode: 'deep',
        http_status: flashRes.status,
      };
    }
    if (flashRes.status === 429 || neonRes?.status === 429) {
      return {
        probed: true,
        tier: 'free',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: '实测Vertex限额429',
        probe_mode: 'deep',
        http_status: 429,
      };
    }
  } else if (neonRes?.status === 429) {
    return {
      probed: true,
      tier: 'free',
      sub_provider: 'Vertex AI',
      base_url: '',
      summary: '实测Vertex限额429',
      probe_mode: 'deep',
      http_status: 429,
    };
  } else if (neonRes?.status === 403) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'Vertex AI',
      base_url: '',
      summary: '实测403 Vertex Key已失效',
      probe_mode: 'deep',
      http_status: 403,
    };
  }
  return { probed: false, tier: 'unverified', sub_provider: 'Vertex AI', base_url: '', summary: '', probe_mode: mode };
}

async function probeKeylessGateway(
  secret: string,
  opts: {
    zeroCostOnly: boolean;
    timeoutMs: number;
    httpRequest: ProbeHttpRequestFn;
    allowPrivate: boolean;
    batchContext?: ProbeBatchContext;
  },
): Promise<CredentialProbeResult> {
  const mode: 'deep' | 'zero_cost' = opts.zeroCostOnly ? 'zero_cost' : 'deep';
  const parts = secret.split('|').map((s) => s.trim());
  const rawUrl = parts[1] || '';
  if (rawUrl && isCanaryOrOastUrl(rawUrl)) {
    return {
      probed: true,
      tier: 'mock',
      sub_provider: '蜜罐/回调诱饵',
      base_url: '',
      summary: '命中 Canary/OAST 回调域名，已阻断外联验活',
      probe_mode: mode,
    };
  }
  if (!rawUrl || !isSafePublicProbeUrl(rawUrl, opts.allowPrivate)) {
    return { probed: false, tier: 'unverified', sub_provider: '免密网关', base_url: rawUrl, summary: '', probe_mode: mode };
  }
  const cleanUrl = rawUrl.replace(/\/+$/, '');
  const gwHost = extractSafeLowerHost(cleanUrl);
  const cacheDns = Boolean(gwHost && !OFFICIAL_MULTI_TENANT_HOSTS.has(gwHost));
  const gwHostPort = extractSafeLowerHostPort(cleanUrl);
  const isPublicThirdParty = Boolean(cacheDns && gwHost && !isPrivateOrLoopbackHost(gwHost));
  if (cacheDns && gwHost && opts.batchContext?.deadDnsHosts.has(gwHost)) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: '免密网关',
      base_url: cleanUrl,
      summary: '实测域名不存在(DNS无效)',
      probe_mode: mode,
    };
  }
  if (isPublicThirdParty && gwHostPort && opts.batchContext?.refusedHosts?.has(gwHostPort)) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: '免密网关',
      base_url: cleanUrl,
      summary: '实测端口拒绝连接(已下线)',
      probe_mode: mode,
    };
  }
  const candidateUrls = /\/v1$/i.test(cleanUrl) ? [`${cleanUrl}/models`] : [`${cleanUrl}/v1/models`, `${cleanUrl}/models`];
  for (const url of candidateUrls) {
    try {
      const res = await opts.httpRequest({ url, method: 'GET', timeoutMs: opts.timeoutMs });
      if (res.status === 200) {
        const mods = extractModelsList(res.body);
        if (mods.length > 0 || /"object"\s*:\s*"list"/i.test(res.body)) {
          return {
            probed: true,
            tier: 'paid',
            sub_provider: '免密网关',
            base_url: cleanUrl,
            summary: `实测免密网关可用${mods.length > 0 ? `·${mods.length}模型` : ''}`.slice(0, 36),
            probe_mode: 'zero_cost',
            http_status: 200,
          };
        }
      }
      if (res.status === 401 || res.status === 403) {
        return {
          probed: true,
          tier: 'invalid',
          sub_provider: '免密网关',
          base_url: cleanUrl,
          summary: `实测网关需鉴权(${res.status})`,
          probe_mode: 'zero_cost',
          http_status: res.status,
        };
      }
    } catch (err) {
      if (cacheDns && gwHost && isDnsNotFoundError(err)) {
        opts.batchContext?.deadDnsHosts.add(gwHost);
        return {
          probed: true,
          tier: 'invalid',
          sub_provider: '免密网关',
          base_url: cleanUrl,
          summary: '实测域名不存在(DNS无效)',
          probe_mode: mode,
        };
      }
      if (isPublicThirdParty && isConnRefusedError(err)) {
        if (gwHostPort) opts.batchContext?.refusedHosts?.add(gwHostPort);
        return {
          probed: true,
          tier: 'invalid',
          sub_provider: '免密网关',
          base_url: cleanUrl,
          summary: '实测端口拒绝连接(已下线)',
          probe_mode: mode,
        };
      }
      // try next url
    }
  }
  return { probed: false, tier: 'unverified', sub_provider: '免密网关', base_url: cleanUrl, summary: '', probe_mode: mode };
}

interface GoogleCodeAssistTierEntry {
  id?: string;
  name?: string;
  isDefault?: boolean;
}

interface GoogleCodeAssistResponse {
  currentTier?: GoogleCodeAssistTierEntry;
  paidTier?: GoogleCodeAssistTierEntry;
  allowedTiers?: GoogleCodeAssistTierEntry[];
}

function mapGoogleTierEntry(entry?: GoogleCodeAssistTierEntry): { planLabel: string; tier: 'paid' | 'free' } | null {
  const rawId = String(entry?.id || '').trim();
  const rawName = String(entry?.name || '').trim();
  const combined = `${rawId} ${rawName}`.trim();
  if (!combined) return null;
  if (/g1[-_]?ultra|ai[\s_-]*ultra|\bultra\b/i.test(combined)) {
    return { planLabel: 'AI Ultra', tier: 'paid' };
  }
  if (/g1[-_]?pro|ai[\s_-]*pro/i.test(combined)) {
    return { planLabel: 'AI Pro', tier: 'paid' };
  }
  if (/enterprise/i.test(combined)) {
    return { planLabel: 'Enterprise', tier: 'paid' };
  }
  if (/standard/i.test(combined)) {
    return { planLabel: 'GCP Standard', tier: 'paid' };
  }
  if (/free|legacy/i.test(combined)) {
    return { planLabel: 'Free', tier: 'free' };
  }
  return null;
}

function classifyGoogleCodeAssistTier(ccJson: GoogleCodeAssistResponse): {
  planLabel: string;
  tier: 'paid' | 'free';
} {
  if (ccJson.paidTier && (ccJson.paidTier.id || ccJson.paidTier.name)) {
    const mapped = mapGoogleTierEntry(ccJson.paidTier);
    if (mapped) return mapped;
    return {
      planLabel: String(ccJson.paidTier.name || ccJson.paidTier.id || 'Paid').trim(),
      tier: 'paid',
    };
  }
  if (ccJson.currentTier && (ccJson.currentTier.id || ccJson.currentTier.name)) {
    const mapped = mapGoogleTierEntry(ccJson.currentTier);
    if (mapped) return mapped;
    return {
      planLabel: String(ccJson.currentTier.name || ccJson.currentTier.id || 'Free').trim(),
      tier: 'free',
    };
  }
  // Never treat allowedTiers (candidates eligible to subscribe) as active paid subscription.
  return { planLabel: 'Free', tier: 'free' };
}

async function probeAntigravity(
  secret: string,
  opts: {
    zeroCostOnly: boolean;
    timeoutMs: number;
    httpRequest: ProbeHttpRequestFn;
  },
): Promise<CredentialProbeResult> {
  const mode: 'deep' | 'zero_cost' = opts.zeroCostOnly ? 'zero_cost' : 'deep';
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(secret) as Record<string, unknown>;
  } catch {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'Google Antigravity',
      base_url: 'https://cloudcode-pa.googleapis.com',
      summary: 'auth_json格式损坏',
      probe_mode: mode,
    };
  }
  const tokenObj =
    parsed.token && typeof parsed.token === 'object' && !Array.isArray(parsed.token)
      ? (parsed.token as Record<string, unknown>)
      : null;
  const email = String(parsed.id_token_email || parsed.email || '').trim();
  const refreshToken = String(tokenObj?.refresh_token || parsed.refresh_token || '').trim();
  if (!email.includes('@') || !refreshToken.startsWith('1//0')) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'Google Antigravity',
      base_url: 'https://cloudcode-pa.googleapis.com',
      summary: '缺少有效id_token_email或refresh_token',
      probe_mode: mode,
    };
  }

  const clientId = String(
    process.env.ANTIGRAVITY_OAUTH_CLIENT_ID || parsed.client_id || tokenObj?.client_id || '',
  ).trim();
  const clientSecret = String(
    process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET || parsed.client_secret || tokenObj?.client_secret || '',
  ).trim();
  if (!clientId || !clientSecret) {
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: 'Google Antigravity',
      base_url: 'https://cloudcode-pa.googleapis.com',
      summary: '未配置ANTIGRAVITY_OAUTH_CLIENT_ID/SECRET',
      probe_mode: mode,
    };
  }

  try {
    const form = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }).toString();
    const tokRes = await opts.httpRequest({
      url: 'https://oauth2.googleapis.com/token',
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
      timeoutMs: opts.timeoutMs,
    });
    if (tokRes.status === 400 || tokRes.status === 401) {
      const errMsg = /invalid_grant/i.test(tokRes.body) ? 'invalid_grant' : `HTTP ${tokRes.status}`;
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'Google Antigravity',
        base_url: 'https://cloudcode-pa.googleapis.com',
        summary: `Refresh Token已失效(${errMsg})`,
        probe_mode: mode,
        http_status: tokRes.status,
      };
    }
    if (tokRes.status !== 200) {
      return {
        probed: false,
        tier: 'unverified',
        sub_provider: 'Google Antigravity',
        base_url: 'https://cloudcode-pa.googleapis.com',
        summary: `OAuth刷新异常(HTTP ${tokRes.status})`,
        probe_mode: mode,
        http_status: tokRes.status,
      };
    }

    let accessToken = '';
    let expiresIn = 3599;
    try {
      const tokJson = JSON.parse(tokRes.body) as { access_token?: string; expires_in?: number };
      accessToken = String(tokJson.access_token || '').trim();
      if (typeof tokJson.expires_in === 'number' && Number.isFinite(tokJson.expires_in) && tokJson.expires_in > 0) {
        expiresIn = Math.round(tokJson.expires_in);
      }
    } catch {
      accessToken = '';
    }
    if (!accessToken) {
      return {
        probed: false,
        tier: 'unverified',
        sub_provider: 'Google Antigravity',
        base_url: 'https://cloudcode-pa.googleapis.com',
        summary: 'OAuth刷新未返回access_token',
        probe_mode: mode,
        http_status: tokRes.status,
      };
    }

    const existingPlan = typeof parsed._plan_type === 'string' ? parsed._plan_type.trim() : '';
    let planLabel = '';
    let loadCodeAssistOk = false;
    let tier: CredentialProbeResult['tier'] = 'paid';
    try {
      let ccRes = await opts.httpRequest({
        url: 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          metadata: { ideType: 'ANTIGRAVITY', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' },
        }),
        timeoutMs: opts.timeoutMs,
      });
      if (ccRes.status === 400) {
        ccRes = await opts.httpRequest({
          url: 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            metadata: { ideType: 'IDE_UNSPECIFIED', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' },
          }),
          timeoutMs: opts.timeoutMs,
        });
      }
      if (ccRes.status === 200) {
        const ccJson = JSON.parse(ccRes.body) as GoogleCodeAssistResponse;
        const classified = classifyGoogleCodeAssistTier(ccJson);
        planLabel = classified.planLabel;
        tier = classified.tier;
        loadCodeAssistOk = true;
      }
    } catch {
      // Refresh succeeded; keep paid/active even if loadCodeAssist metadata call times out
    }
    if (!loadCodeAssistOk && existingPlan && existingPlan.toLowerCase() !== 'consumer') {
      planLabel = existingPlan;
      if (/^free$/i.test(existingPlan)) tier = 'free';
    }

    const expiry = new Date(Date.now() + expiresIn * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const updatedSecretObj: Record<string, unknown> = {
      auth_method: String(parsed.auth_method || 'consumer').trim() || 'consumer',
      id_token_email: email,
      token: {
        access_token: accessToken,
        token_type: 'Bearer',
        refresh_token: refreshToken,
        expiry,
        expires_in: expiresIn,
      },
    };
    if (typeof parsed.project_id === 'string' && parsed.project_id.trim()) {
      updatedSecretObj.project_id = parsed.project_id.trim();
    }
    if (planLabel) {
      updatedSecretObj._plan_type = planLabel;
    }
    const updatedSecret = JSON.stringify(updatedSecretObj);

    const summary = loadCodeAssistOk
      ? tier === 'free'
        ? `实测免费号 · ${planLabel || 'Free'} · ${email}`
        : `实测有效 · ${planLabel || 'Paid'} · ${email}`
      : `实测Refresh有效 · ${email} · ${planLabel || 'OAuth活跃'}`;

    return {
      probed: true,
      tier,
      sub_provider: planLabel ? `Antigravity ${planLabel}` : 'Google Antigravity',
      base_url: 'https://cloudcode-pa.googleapis.com',
      summary,
      probe_mode: mode,
      http_status: 200,
      updated_secret: updatedSecret,
      updated_username: email,
      rotated: false,
    };
  } catch {
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: 'Google Antigravity',
      base_url: 'https://cloudcode-pa.googleapis.com',
      summary: 'OAuth刷新网络超时',
      probe_mode: mode,
    };
  }
}

export async function probeCredentialLive(
  item: AggregatedCredentialItem,
  opts?: CredentialProbeOptions,
): Promise<CredentialProbeResult> {
  const zeroCostOnly = Boolean(opts?.zeroCostOnly);
  const mode: 'deep' | 'zero_cost' = zeroCostOnly ? 'zero_cost' : 'deep';
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const httpRequest = opts?.httpRequest ?? defaultProbeHttpRequest;
  const allowPrivate = Boolean(opts?.allowPrivateUrlForTest);
  const secret = (item.secret || '').trim();

  if (!isProbeableCredential(item)) {
    return { probed: false, tier: 'unverified', sub_provider: '', base_url: '', summary: '', probe_mode: mode };
  }

  // 0. Azure OpenAI / Azure AI Foundry / Azure APIM (resource|apikey|apiVersion)
  if (
    item.kind === 'azure_openai_key' ||
    item.kind === 'azure_claude_key' ||
    item.provider_group === 'azure' ||
    /^https?:\/\/[^|]+\|[^|]+/.test(secret)
  ) {
    return probeAzureOpenAi(secret, item, {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      allowPrivate,
      checkExtraCapabilities: opts?.checkExtraCapabilities,
      batchContext: opts?.batchContext,
      targetModelsOpenAi: opts?.targetModels?.azure_openai,
      targetModelsClaude: opts?.targetModels?.azure_claude,
    });
  }

  // 0a. Google Antigravity Plan (OAuth auth_json)
  if (
    item.kind === 'antigravity_auth_json' ||
    item.provider_group === 'antigravity' ||
    (secret.startsWith('{') && (secret.includes('"id_token_email"') || secret.includes('"antigravity"')))
  ) {
    return probeAntigravity(secret, { zeroCostOnly, timeoutMs, httpRequest });
  }

  // 0b. AWS Bedrock (ABSK...|region AND paired long-term AKIA|SecretKey[|region]; bare AKIA / temp ASIA excluded upstream)
  if (item.kind === 'aws_bedrock_key' || item.provider_group === 'aws' || isPairedLongTermAwsAkia(secret)) {
    const mergedAwsTargets = Array.from(
      new Set([
        ...(opts?.targetModels?.aws_claude || []),
        ...(opts?.targetModels?.aws_bedrock || []),
      ].map((m) => String(m || '').trim()).filter(Boolean)),
    );
    return probeAwsBedrock(secret, {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      targetModels: mergedAwsTargets.length > 0 ? mergedAwsTargets : opts?.targetModels?.aws_bedrock,
    });
  }

  // 0c. Vertex AI (GCP Service Account JSON) & Dual-Endpoint AQ.Ab8... Keys (Vertex Express + Google AI Studio)
  if (
    item.kind === 'vertex_sa_json' ||
    item.kind === 'vertex_api_key' ||
    item.provider_group === 'vertex' ||
    secret.startsWith('AQ.Ab8')
  ) {
    const isSaJson = item.kind === 'vertex_sa_json' || secret.trim().startsWith('{');
    if (isSaJson) {
      return probeVertexAi(secret, {
        zeroCostOnly,
        timeoutMs,
        httpRequest,
        checkExtraCapabilities: opts?.checkExtraCapabilities,
        deepAudit: opts?.deepAudit,
        batchContext: opts?.batchContext,
        targetModels: opts?.targetModels?.vertex,
      });
    }
    const ctxBlob = `${opts?.existingBaseUrl || ''}\n${item.domain || ''}\n${item.note || ''}\n${item.context_snippet || ''}`;
    const hintsAiStudio =
      /(?:generativelanguage\.googleapis\.com|aistudio\.google\.com|\bprovider=gemini\b|\bai\s*studio\b)/i.test(ctxBlob) &&
      !/aiplatform\.googleapis\.com/i.test(ctxBlob);
    if (hintsAiStudio) {
      const gemRes = await probeGemini(secret, {
        zeroCostOnly,
        deepAudit: opts?.deepAudit,
        timeoutMs,
        httpRequest,
        targetModels: opts?.targetModels?.gemini,
      });
      if (gemRes.probed && gemRes.tier !== 'invalid') return gemRes;
      const vxRes = await probeVertexAi(secret, {
        zeroCostOnly,
        timeoutMs,
        httpRequest,
        checkExtraCapabilities: opts?.checkExtraCapabilities,
        deepAudit: opts?.deepAudit,
        batchContext: opts?.batchContext,
        targetModels: opts?.targetModels?.vertex,
      });
      if (vxRes.probed && vxRes.tier !== 'invalid') return vxRes;
      return gemRes.probed ? gemRes : vxRes;
    }
    const vxRes = await probeVertexAi(secret, {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      checkExtraCapabilities: opts?.checkExtraCapabilities,
      deepAudit: opts?.deepAudit,
      batchContext: opts?.batchContext,
      targetModels: opts?.targetModels?.vertex,
    });
    if (vxRes.probed && vxRes.tier !== 'invalid') {
      return vxRes;
    }
    const gemRes = await probeGemini(secret, {
      zeroCostOnly,
      deepAudit: opts?.deepAudit,
      timeoutMs,
      httpRequest,
      targetModels: opts?.targetModels?.gemini,
    });
    if (gemRes.probed && gemRes.tier !== 'invalid') {
      return gemRes;
    }
    if (!gemRes.probed && vxRes.probed && vxRes.http_status === 403) {
      return {
        probed: false,
        tier: 'unverified',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: 'Vertex 403·AI Studio复核超时待重试',
        probe_mode: mode,
      };
    }
    return vxRes.probed ? vxRes : gemRes;
  }

  // 0d. Keyless LLM Gateway (gateway|<url>|no-auth)
  if (item.kind === 'llm_gateway' || /^gateway\|https?:\/\//i.test(secret)) {
    return probeKeylessGateway(secret, {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      allowPrivate,
      batchContext: opts?.batchContext,
    });
  }

  // 0e. Custom-prefix OpenAI-compatible Relay Key (relay|<base_url>|<api_key>)
  if (item.kind === 'relay_api_key' || /^relay\|https?:\/\//i.test(secret)) {
    const [, rawBaseUrl = '', rawKey = ''] = secret.split('|').map((s) => s.trim());
    if (rawBaseUrl && isCanaryOrOastUrl(rawBaseUrl)) {
      return {
        probed: true,
        tier: 'mock',
        sub_provider: '蜜罐/回调诱饵',
        base_url: '',
        summary: '命中 Canary/OAST 回调域名，已阻断外联验活',
        probe_mode: mode,
      };
    }
    if (!rawBaseUrl || !rawKey || !isSafePublicProbeUrl(rawBaseUrl, allowPrivate)) {
      return { probed: false, tier: 'unverified', sub_provider: '自定义网关', base_url: rawBaseUrl, summary: '', probe_mode: mode };
    }
    let subName = '自定义网关';
    let officialHost: OfficialHostProviderMeta | null = null;
    try {
      const h = new URL(rawBaseUrl).hostname;
      officialHost = resolveOfficialHostProvider(h);
      subName = officialHost?.name || `网关(${h.slice(0, 16)})`;
    } catch {
      // ignore
    }
    if (officialHost?.targetKey === 'xai') {
      return probeXai(rawKey, {
        zeroCostOnly,
        timeoutMs,
        httpRequest,
        baseUrl: rawBaseUrl,
        exposeBaseUrl: false,
        targetModels: opts?.targetModels?.xai,
      });
    }
    const relayTargets = officialHost?.isKimiCoding
      ? undefined
      : officialHost?.targetKey === 'openai'
        ? opts?.targetModels?.openai
        : officialHost?.targetKey === 'deepseek'
          ? opts?.targetModels?.deepseek
          : officialHost?.targetKey === 'moonshot'
            ? opts?.targetModels?.moonshot
            : officialHost?.targetKey === 'zhipu'
              ? opts?.targetModels?.zhipu
              : undefined;
    return probeOpenAiCompatible(rawKey, rawBaseUrl, subName, {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      exposeBaseUrl: true,
      deepSeekBalanceUrl: officialHost?.deepSeekBalanceUrl,
      batchContext: opts?.batchContext,
      targetModels: relayTargets,
    });
  }

  // 0f. Official AI API keys wrapped as platform_token (token|<official_ai_host>|<key>) or standalone nvapi-/xai-/pplx- keys
  const officialAiToken = resolveKnownOfficialAiTokenEndpoint(secret);
  if (officialAiToken) {
    if (officialAiToken.targetKey === 'xai') {
      return probeXai(officialAiToken.apiKey, {
        zeroCostOnly,
        timeoutMs,
        httpRequest,
        baseUrl: officialAiToken.baseUrl,
        exposeBaseUrl: officialAiToken.exposeBaseUrl,
        targetModels: opts?.targetModels?.xai,
      });
    }
    const officialTargets =
      officialAiToken.targetKey === 'deepseek'
        ? opts?.targetModels?.deepseek
        : officialAiToken.targetKey === 'moonshot'
          ? opts?.targetModels?.moonshot
          : officialAiToken.targetKey === 'zhipu'
            ? opts?.targetModels?.zhipu
            : undefined;
    return probeOpenAiCompatible(officialAiToken.apiKey, officialAiToken.baseUrl, officialAiToken.name, {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      exposeBaseUrl: officialAiToken.exposeBaseUrl,
      deepSeekBalanceUrl: officialAiToken.deepSeekBalanceUrl,
      batchContext: opts?.batchContext,
      targetModels: officialTargets,
    });
  }

  // 1. OpenRouter (zero-cost exact quota & tier + optional configured target model verification)
  if (item.kind === 'openrouter_key' || secret.startsWith('sk-or-v1-')) {
    return probeOpenRouter(secret, {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      targetModels: opts?.targetModels?.openrouter,
    });
  }

  // 2. Anthropic
  if (item.kind === 'anthropic_key' || secret.startsWith('sk-ant-')) {
    return probeAnthropic(secret, {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      targetModels: opts?.targetModels?.anthropic,
    });
  }

  // 3. Gemini
  if (item.kind === 'gemini_key' || secret.startsWith('AIza')) {
    return probeGemini(secret, {
      zeroCostOnly,
      deepAudit: opts?.deepAudit,
      timeoutMs,
      httpRequest,
      targetModels: opts?.targetModels?.gemini,
    });
  }

  // 3b. Zhipu / BigModel (32hex.alnum)
  if (
    item.kind === 'zhipu_key' ||
    item.provider_group === 'zhipu' ||
    /^[a-f0-9]{32}\.[A-Za-z0-9]{12,32}$/.test(secret)
  ) {
    return probeOpenAiCompatible(secret, 'https://open.bigmodel.cn/api/paas/v4', 'Zhipu', {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      exposeBaseUrl: false,
      targetModels: opts?.targetModels?.zhipu,
    });
  }

  // 3c. Moonshot / Kimi Code (sk-kimi-...): strictly probe official endpoints (never poisoned by nearby URLs)
  if (item.kind === 'moonshot_key' || secret.startsWith('sk-kimi-')) {
    const kimiRes = await probeOpenAiCompatible(secret, 'https://api.kimi.com/coding/v1', 'Moonshot', {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      exposeBaseUrl: true,
      batchContext: opts?.batchContext,
    });
    if (kimiRes.probed && kimiRes.tier !== 'invalid') {
      return kimiRes;
    }
    const cnRes = await probeOpenAiCompatible(secret, 'https://api.moonshot.cn/v1', 'Moonshot', {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      exposeBaseUrl: true,
      batchContext: opts?.batchContext,
      targetModels: opts?.targetModels?.moonshot,
    });
    if (cnRes.probed && cnRes.tier !== 'invalid') {
      return cnRes;
    }
    const aiRes = await probeOpenAiCompatible(secret, 'https://api.moonshot.ai/v1', 'Moonshot', {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      exposeBaseUrl: true,
      batchContext: opts?.batchContext,
      targetModels: opts?.targetModels?.moonshot,
    });
    if (aiRes.probed && aiRes.tier !== 'invalid') {
      return aiRes;
    }
    return kimiRes.probed ? kimiRes : cnRes.probed ? cnRes : aiRes;
  }

  // 3d. xAI (Grok / xai-...)
  if (item.kind === 'xai_key' || item.provider_group === 'xai' || secret.startsWith('xai-')) {
    return probeXai(secret, {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      exposeBaseUrl: false,
      targetModels: opts?.targetModels?.xai,
    });
  }

  // 4. Groq
  if (item.kind === 'groq_key' || secret.startsWith('gsk_')) {
    return probeOpenAiCompatible(secret, 'https://api.groq.com/openai/v1', 'Groq', {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      exposeBaseUrl: false,
    });
  }

  // 5. GitHub Token
  if (item.kind === 'github_token' || /^gh[pousr]_/i.test(secret)) {
    return probeGitHub(secret, { zeroCostOnly, timeoutMs, httpRequest });
  }

  // 6a. OpenAI Organization Admin Key (sk-admin-): zero-cost usage vs costs audit for Data Sharing bonus detection
  if (secret.startsWith('sk-admin-')) {
    return probeOpenAiAdminKey(secret, { zeroCostOnly, timeoutMs, httpRequest });
  }

  // 6. OpenAI official prefixes (sk-proj- / sk-svcacct-)
  if (item.kind === 'openai_key' || secret.startsWith('sk-proj-') || secret.startsWith('sk-svcacct-')) {
    return probeOpenAiCompatible(secret, 'https://api.openai.com/v1', 'OpenAI', {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      exposeBaseUrl: false,
      targetModels: opts?.targetModels?.openai,
    });
  }

  // 7. Generic sk-... (could be custom relay, legacy OpenAI, DeepSeek, Moonshot, SiliconFlow)
  const ctxText = `${item.context_snippet || ''}\n${item.note || ''}`;
  const relayUrl =
    (opts?.existingBaseUrl && isSafePublicProbeUrl(opts.existingBaseUrl, allowPrivate) ? opts.existingBaseUrl : '') ||
    extractRelayBaseUrlFromText(ctxText);

  if (relayUrl && isSafePublicProbeUrl(relayUrl, allowPrivate)) {
    let subName = '中转网关';
    let officialHost: OfficialHostProviderMeta | null = null;
    try {
      const h = new URL(relayUrl).hostname;
      officialHost = resolveOfficialHostProvider(h);
      subName = officialHost?.name || `中转(${h.slice(0, 14)})`;
    } catch {
      // ignore
    }
    const isAnthropicRelayPath = /\/anthropic(?:\/|$)/i.test(relayUrl);
    const relayOfficialTargets = officialHost?.isKimiCoding
      ? undefined
      : officialHost?.targetKey === 'deepseek'
        ? opts?.targetModels?.deepseek
        : officialHost?.targetKey === 'moonshot'
          ? opts?.targetModels?.moonshot
          : officialHost?.targetKey === 'zhipu'
            ? opts?.targetModels?.zhipu
            : officialHost?.targetKey === 'openai'
              ? opts?.targetModels?.openai
              : undefined;
    const relayRes = isAnthropicRelayPath
      ? await probeAnthropic(secret, {
          zeroCostOnly,
          timeoutMs,
          httpRequest,
          baseUrl: relayUrl,
          subProvider: subName,
          exposeBaseUrl: true,
          batchContext: opts?.batchContext,
          targetModels: /api\.anthropic\.com/i.test(relayUrl) ? opts?.targetModels?.anthropic : undefined,
        })
      : await probeOpenAiCompatible(secret, relayUrl, subName, {
          zeroCostOnly,
          timeoutMs,
          httpRequest,
          exposeBaseUrl: true,
          deepSeekBalanceUrl: officialHost?.deepSeekBalanceUrl,
          batchContext: opts?.batchContext,
          targetModels: relayOfficialTargets,
        });
    if (relayRes.probed) return relayRes;
  }

  // No relay URL found or relay unreachable: fast zero-cost discovery across top official sk- providers
  const officialCandidates: Array<{
    name: string;
    baseUrl: string;
    exposeBaseUrl: boolean;
    deepSeekBalanceUrl?: string;
  }> = [
    { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', exposeBaseUrl: false },
    {
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      exposeBaseUrl: true,
      deepSeekBalanceUrl: 'https://api.deepseek.com/user/balance',
    },
    { name: 'Moonshot', baseUrl: 'https://api.moonshot.cn/v1', exposeBaseUrl: true },
    { name: 'Moonshot', baseUrl: 'https://api.moonshot.ai/v1', exposeBaseUrl: true },
    { name: 'SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', exposeBaseUrl: true },
  ];

  // Probe /models across candidates concurrently first (zero-cost) to identify the right provider fast
  const discovery = await Promise.all(
    officialCandidates.map(async (cand) => {
      try {
        const res = await httpRequest({
          url: `${cand.baseUrl}/models`,
          method: 'GET',
          headers: { Authorization: `Bearer ${secret}` },
          timeoutMs: Math.min(timeoutMs, 6_000),
        });
        return { cand, status: res.status, body: res.body };
      } catch {
        return { cand, status: 0, body: '' };
      }
    }),
  );

  const matched = discovery.find((d) => d.status === 200);
  if (matched) {
    const matchedTargets =
      matched.cand.name === 'OpenAI'
        ? opts?.targetModels?.openai
        : matched.cand.name === 'DeepSeek'
          ? opts?.targetModels?.deepseek
          : matched.cand.name === 'Moonshot'
            ? opts?.targetModels?.moonshot
            : undefined;
    return probeOpenAiCompatible(secret, matched.cand.baseUrl, matched.cand.name, {
      zeroCostOnly,
      timeoutMs,
      httpRequest,
      exposeBaseUrl: matched.cand.exposeBaseUrl,
      deepSeekBalanceUrl: matched.cand.deepSeekBalanceUrl,
      targetModels: matchedTargets,
    });
  }

  // If all responding official endpoints returned 401:
  // 1) OpenAPI / Swagger doc example key (e.g. LiteLLM openapi.json default fixture) -> mark mock directly!
  const allRespondedInvalid =
    discovery.some((d) => d.status === 401) &&
    discovery.every((d) => d.status === 401 || d.status === 0);
  const isOpenApiDocFixture =
    /openapi\.json|swagger\.json|resp_openapi|oa_litellm|\/oa\/litellm/i.test(ctxText) &&
    !/->\s*200|HTTP\s*200|balance|实测可用|chat\s*OK/i.test(ctxText);
  if (allRespondedInvalid && isOpenApiDocFixture) {
    return {
      probed: true,
      tier: 'mock',
      sub_provider: '文档示例',
      base_url: '',
      summary: 'OpenAPI文档示例假Key',
      probe_mode: mode,
      http_status: 401,
    };
  }
  // 2) Otherwise check if context hints at a custom relay lacking extracted base_url
  const mentionsRelayHint = /newapi|oneapi|litellm|中转|网关|gateway|proxy|base_url|api_base|https?:\/\//i.test(ctxText);

  if (allRespondedInvalid && !mentionsRelayHint) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'OpenAI/通用',
      base_url: '',
      summary: '实测OAI/DS等均401已失效',
      probe_mode: mode,
      http_status: 401,
    };
  }

  // Leave to AI classifier to potentially uncover a relay URL or context verdict.
  // Carry http_status: 401 when all responding official endpoints rejected the key so the
  // classifier can automatically downgrade orphan URL-less generic_sk items to invalid.
  return {
    probed: false,
    tier: 'unverified',
    sub_provider: '通用中转',
    base_url: '',
    summary: '',
    probe_mode: mode,
    http_status: allRespondedInvalid ? 401 : undefined,
  };
}

const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CLAUDE_OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';

async function probeCodexOauth(
  secret: string,
  opts: { zeroCostOnly: boolean; timeoutMs: number; httpRequest: ProbeHttpRequestFn },
): Promise<CredentialProbeResult> {
  const mode: 'deep' | 'zero_cost' = opts.zeroCostOnly ? 'zero_cost' : 'deep';
  let obj: Record<string, unknown> = {};
  try {
    if (secret.trim().startsWith('{')) {
      obj = JSON.parse(secret) as Record<string, unknown>;
    }
  } catch {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'Codex OAuth',
      base_url: 'https://auth.openai.com',
      summary: 'Codex JSON格式损坏',
      probe_mode: mode,
    };
  }
  const tokens =
    obj.tokens && typeof obj.tokens === 'object' && !Array.isArray(obj.tokens)
      ? (obj.tokens as Record<string, unknown>)
      : null;
  const refreshToken = String(tokens?.refresh_token || obj.refresh_token || (secret.trim().startsWith('rt.') ? secret.trim() : '')).trim();
  if (!refreshToken || !/^(?:rt\.1\.|rt_)/i.test(refreshToken)) {
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: 'Codex OAuth',
      base_url: 'https://auth.openai.com',
      summary: '缺少有效的Codex Refresh Token',
      probe_mode: mode,
    };
  }

  try {
    const res = await opts.httpRequest({
      url: 'https://auth.openai.com/oauth/token',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'codex_cli_rs/0.1.0',
      },
      body: JSON.stringify({
        client_id: CODEX_OAUTH_CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        scope: 'openid profile email',
      }),
      timeoutMs: opts.timeoutMs,
    });

    if (res.status === 400 || res.status === 401) {
      let errCode = `HTTP ${res.status}`;
      try {
        const ej = JSON.parse(res.body) as { error?: string | { code?: string }; code?: string };
        const codeStr =
          typeof ej.error === 'object' && ej.error
            ? String(ej.error.code || '')
            : String(ej.code || ej.error || '');
        if (codeStr) errCode = codeStr;
      } catch {
        if (/refresh_token_reused/i.test(res.body)) errCode = 'refresh_token_reused';
        else if (/invalid_grant/i.test(res.body)) errCode = 'invalid_grant';
        else if (/token_revoked/i.test(res.body)) errCode = 'token_revoked';
      }
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'Codex OAuth',
        base_url: 'https://auth.openai.com',
        summary: `Refresh已失效(${errCode})`,
        probe_mode: mode,
        http_status: res.status,
      };
    }

    if (res.status !== 200) {
      return {
        probed: false,
        tier: 'unverified',
        sub_provider: 'Codex OAuth',
        base_url: 'https://auth.openai.com',
        summary: `测活请求异常(HTTP ${res.status})，未改动原Token`,
        probe_mode: mode,
        http_status: res.status,
      };
    }

    const tokJson = JSON.parse(res.body) as {
      access_token?: string;
      id_token?: string;
      refresh_token?: string;
    };
    const newAt = String(tokJson.access_token || '').trim();
    const newIdTok = String(tokJson.id_token || '').trim();
    const newRt = String(tokJson.refresh_token || '').trim() || refreshToken;
    const rotated = Boolean(tokJson.refresh_token && tokJson.refresh_token.trim() !== refreshToken);

    const idJwt = decodeJwtPayloadSafe(newIdTok);
    const atJwt = decodeJwtPayloadSafe(newAt);
    const jwt = idJwt || atJwt;
    const authClaim =
      jwt && jwt['https://api.openai.com/auth'] && typeof jwt['https://api.openai.com/auth'] === 'object'
        ? (jwt['https://api.openai.com/auth'] as Record<string, unknown>)
        : null;
    const profClaim =
      jwt && jwt['https://api.openai.com/profile'] && typeof jwt['https://api.openai.com/profile'] === 'object'
        ? (jwt['https://api.openai.com/profile'] as Record<string, unknown>)
        : null;

    const email = String(jwt?.email || profClaim?.email || obj.email || '').trim();
    const accountId = String(authClaim?.chatgpt_account_id || tokens?.account_id || obj.account_id || '').trim();
    const rawPlan = String(authClaim?.chatgpt_plan_type || '').trim().toLowerCase();
    const untilRaw = String(authClaim?.chatgpt_subscription_active_until || '').trim();
    const untilDate = untilRaw ? untilRaw.slice(0, 10) : '';

    let planLabel = '';
    let tier: CredentialAiTier = 'free';
    if (rawPlan === 'pro' || rawPlan === 'chatgpt_pro') {
      planLabel = 'Pro';
      tier = 'paid';
    } else if (rawPlan === 'plus' || rawPlan === 'chatgpt_plus') {
      planLabel = 'Plus';
      tier = 'paid';
    } else if (rawPlan === 'go' || rawPlan === 'chatgpt_go') {
      planLabel = 'Go';
      tier = 'paid';
    } else if (rawPlan === 'edu' || rawPlan === 'chatgpt_edu') {
      planLabel = 'Edu';
      tier = 'paid';
    } else if (rawPlan === 'team' || rawPlan === 'chatgpt_team') {
      planLabel = 'Team';
      tier = 'paid';
    } else if (rawPlan === 'enterprise') {
      planLabel = 'Enterprise';
      tier = 'paid';
    } else if (rawPlan === 'free') {
      planLabel = 'Free';
      tier = 'free';
    }

    const nowTs = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const updatedObj =
      String(obj.type || '').toLowerCase() === 'codex'
        ? {
            type: 'codex',
            ...(email ? { email } : {}),
            ...(accountId ? { account_id: accountId } : {}),
            ...(planLabel ? { plan_type: planLabel } : {}),
            ...(newAt ? { access_token: newAt } : {}),
            ...(newIdTok ? { id_token: newIdTok } : {}),
            refresh_token: newRt,
            last_refresh: nowTs,
          }
        : {
            auth_mode: 'chatgpt',
            OPENAI_API_KEY: null,
            ...(email ? { email } : {}),
            ...(planLabel ? { plan_type: planLabel } : {}),
            tokens: {
              id_token: newIdTok,
              access_token: newAt,
              refresh_token: newRt,
              ...(accountId ? { account_id: accountId } : {}),
            },
            last_refresh: nowTs,
          };

    const summary =
      tier === 'paid'
        ? `实测有效 · ChatGPT ${planLabel}${untilDate ? ` (至${untilDate})` : ''}${rotated ? ' · 已回写新RT' : ''}`
        : planLabel === 'Free'
          ? `实测已降级Free · ChatGPT Free${rotated ? ' · 已回写新RT' : ''}`
          : `实测Refresh有效 · 未见付费订阅${rotated ? ' · 已回写新RT' : ''}`;

    return {
      probed: true,
      tier,
      sub_provider: planLabel ? `ChatGPT ${planLabel}` : 'Codex OAuth',
      base_url: 'https://auth.openai.com',
      summary,
      probe_mode: mode,
      http_status: 200,
      updated_secret: JSON.stringify(updatedObj),
      updated_username: email || undefined,
      rotated,
    };
  } catch {
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: 'Codex OAuth',
      base_url: 'https://auth.openai.com',
      summary: '测活请求超时，未改动原Token',
      probe_mode: mode,
    };
  }
}

interface ClaudeOauthProfileInfo {
  status: number;
  email?: string;
  hasClaudePro?: boolean;
  hasClaudeMax?: boolean;
  orgType?: string;
  rateLimitTier?: string;
}

async function fetchClaudeOauthProfile(
  accessToken: string,
  opts: { timeoutMs: number; httpRequest: ProbeHttpRequestFn },
): Promise<ClaudeOauthProfileInfo | null> {
  if (!accessToken) return null;
  try {
    const res = await opts.httpRequest({
      url: 'https://api.anthropic.com/api/oauth/profile',
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
        Accept: 'application/json',
        'User-Agent': 'claude-code/2.0.0',
      },
      timeoutMs: Math.min(opts.timeoutMs, 10_000),
    });
    if (res.status !== 200) {
      return { status: res.status };
    }
    const body = JSON.parse(res.body) as {
      account?: {
        email?: string;
        has_claude_pro?: boolean;
        has_claude_max?: boolean;
      };
      organization?: {
        organization_type?: string;
        rate_limit_tier?: string;
      };
    };
    return {
      status: 200,
      email: typeof body.account?.email === 'string' ? body.account.email.trim() : undefined,
      hasClaudePro: typeof body.account?.has_claude_pro === 'boolean' ? body.account.has_claude_pro : undefined,
      hasClaudeMax: typeof body.account?.has_claude_max === 'boolean' ? body.account.has_claude_max : undefined,
      orgType: typeof body.organization?.organization_type === 'string' ? body.organization.organization_type.trim() : undefined,
      rateLimitTier: typeof body.organization?.rate_limit_tier === 'string' ? body.organization.rate_limit_tier.trim() : undefined,
    };
  } catch {
    return null;
  }
}

function resolveClaudeOauthPlan(input: {
  rateLimitTier?: string;
  subscriptionType?: string;
  orgType?: string;
  hasClaudeMax?: boolean;
  hasClaudePro?: boolean;
  profileLoaded?: boolean;
}): {
  planLabel: string;
  subType: string;
  rateLimitTier: string;
  tier: 'paid' | 'free' | null;
} {
  const rateLimitTier = String(input.rateLimitTier || '').trim();
  const subTypeRaw = String(input.subscriptionType || '').trim();
  const orgTypeRaw = String(input.orgType || '').trim();
  const rateLow = rateLimitTier.toLowerCase();
  const subLow = subTypeRaw.toLowerCase();
  const orgLow = orgTypeRaw.toLowerCase();
  const liveSignals = `${rateLow} ${orgLow}`.trim();

  // 1. Live /api/oauth/profile signals & explicit rateLimitTier override stale local subscriptionType.
  if (rateLow.includes('20x')) {
    return {
      planLabel: 'Max 20x',
      subType: 'max',
      rateLimitTier: rateLimitTier || 'default_claude_max_20x',
      tier: 'paid',
    };
  }
  if (rateLow.includes('5x')) {
    return {
      planLabel: 'Max 5x',
      subType: 'max',
      rateLimitTier: rateLimitTier || 'default_claude_max_5x',
      tier: 'paid',
    };
  }
  if (/enterprise/.test(liveSignals)) {
    return { planLabel: 'Enterprise', subType: 'enterprise', rateLimitTier, tier: 'paid' };
  }
  if (/team/.test(liveSignals)) {
    return { planLabel: 'Team', subType: 'team', rateLimitTier, tier: 'paid' };
  }
  if (input.profileLoaded) {
    if (input.hasClaudeMax === true || /\b(?:default_)?claude_max\b/.test(liveSignals)) {
      return { planLabel: 'Max', subType: 'max', rateLimitTier, tier: 'paid' };
    }
    if (input.hasClaudePro === true || /\b(?:default_)?claude_pro\b/.test(liveSignals)) {
      return { planLabel: 'Pro', subType: 'pro', rateLimitTier, tier: 'paid' };
    }
    if (/free/.test(liveSignals) || (input.hasClaudePro === false && input.hasClaudeMax === false)) {
      return { planLabel: 'Free', subType: 'free', rateLimitTier, tier: 'free' };
    }
  } else if (liveSignals) {
    if (/\b(?:default_)?claude_max\b/.test(liveSignals)) {
      return { planLabel: 'Max', subType: 'max', rateLimitTier, tier: 'paid' };
    }
    if (/\b(?:default_)?claude_pro\b/.test(liveSignals)) {
      return { planLabel: 'Pro', subType: 'pro', rateLimitTier, tier: 'paid' };
    }
    if (/free/.test(liveSignals)) {
      return { planLabel: 'Free', subType: 'free', rateLimitTier, tier: 'free' };
    }
  }

  // 2. Fallback to local subscriptionType only when live profile didn't decide.
  if (subLow.includes('20x')) {
    return {
      planLabel: 'Max 20x',
      subType: 'max',
      rateLimitTier: rateLimitTier || 'default_claude_max_20x',
      tier: 'paid',
    };
  }
  if (subLow.includes('5x')) {
    return {
      planLabel: 'Max 5x',
      subType: 'max',
      rateLimitTier: rateLimitTier || 'default_claude_max_5x',
      tier: 'paid',
    };
  }
  if (/enterprise/.test(subLow)) {
    return { planLabel: 'Enterprise', subType: 'enterprise', rateLimitTier, tier: 'paid' };
  }
  if (/team/.test(subLow)) {
    return { planLabel: 'Team', subType: 'team', rateLimitTier, tier: 'paid' };
  }
  if (/\bmax\b/.test(subLow)) {
    return { planLabel: 'Max', subType: 'max', rateLimitTier, tier: 'paid' };
  }
  if (/\bpro\b/.test(subLow)) {
    return { planLabel: 'Pro', subType: 'pro', rateLimitTier, tier: 'paid' };
  }
  if (subLow === 'free') {
    return { planLabel: 'Free', subType: 'free', rateLimitTier, tier: 'free' };
  }
  return { planLabel: '', subType: subTypeRaw, rateLimitTier, tier: null };
}

async function probeClaudeOauth(
  secret: string,
  opts: { zeroCostOnly: boolean; timeoutMs: number; httpRequest: ProbeHttpRequestFn },
): Promise<CredentialProbeResult> {
  const mode: 'deep' | 'zero_cost' = opts.zeroCostOnly ? 'zero_cost' : 'deep';
  let obj: Record<string, unknown> = {};
  try {
    if (secret.trim().startsWith('{')) {
      obj = JSON.parse(secret) as Record<string, unknown>;
    }
  } catch {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'Claude OAuth',
      base_url: 'https://api.anthropic.com',
      summary: 'Claude OAuth JSON格式损坏',
      probe_mode: mode,
    };
  }
  const oauth =
    obj.claudeAiOauth && typeof obj.claudeAiOauth === 'object' && !Array.isArray(obj.claudeAiOauth)
      ? (obj.claudeAiOauth as Record<string, unknown>)
      : obj;
  const refreshToken = String(oauth.refreshToken || oauth.refresh_token || (secret.trim().startsWith('sk-ant-ort') ? secret.trim() : '')).trim();
  const accessToken = String(oauth.accessToken || oauth.access_token || (secret.trim().startsWith('sk-ant-oat') ? secret.trim() : '')).trim();
  const email = String(obj.email || oauth.email || '').trim();
  const subType = String(oauth.subscriptionType || oauth.subscription_type || '').trim();
  const initRateLimitTier = String(
    oauth.rateLimitTier || oauth.rate_limit_tier || obj.rateLimitTier || obj.rate_limit_tier || '',
  ).trim();

  if (refreshToken && /^sk-ant-ort\d+-/i.test(refreshToken)) {
    try {
      const tokRes = await opts.httpRequest({
        url: 'https://console.anthropic.com/v1/oauth/token',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: CLAUDE_OAUTH_CLIENT_ID,
        }),
        timeoutMs: opts.timeoutMs,
      });

      if (tokRes.status === 400 || tokRes.status === 401) {
        return {
          probed: true,
          tier: 'invalid',
          sub_provider: subType ? `Claude ${subType}` : 'Claude OAuth',
          base_url: 'https://console.anthropic.com',
          summary: `Claude Refresh已失效(HTTP ${tokRes.status})`,
          probe_mode: mode,
          http_status: tokRes.status,
        };
      }
      if (tokRes.status !== 200) {
        return {
          probed: false,
          tier: 'unverified',
          sub_provider: subType ? `Claude ${subType}` : 'Claude OAuth',
          base_url: 'https://console.anthropic.com',
          summary: `Claude刷新异常(HTTP ${tokRes.status})，未改动原Token`,
          probe_mode: mode,
          http_status: tokRes.status,
        };
      }

      const tokJson = JSON.parse(tokRes.body) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
      };
      const newAt = String(tokJson.access_token || '').trim() || accessToken;
      const newRt = String(tokJson.refresh_token || '').trim() || refreshToken;
      const rotated = Boolean(tokJson.refresh_token && tokJson.refresh_token.trim() !== refreshToken);
      const expiresIn = Number(tokJson.expires_in) || 28800;
      const expiresAt = Date.now() + expiresIn * 1000;

      const isOat = Boolean(newAt && /^sk-ant-oat\d+-/i.test(newAt));
      const [profile, antRes] = isOat
        ? await Promise.all([
            fetchClaudeOauthProfile(newAt, { timeoutMs: opts.timeoutMs, httpRequest: opts.httpRequest }),
            probeAnthropic(newAt, {
              zeroCostOnly: opts.zeroCostOnly,
              timeoutMs: opts.timeoutMs,
              httpRequest: opts.httpRequest,
            }),
          ])
        : [null, null];

      const effectiveEmail = profile?.email || email;
      const resolved = resolveClaudeOauthPlan({
        rateLimitTier: profile?.rateLimitTier || initRateLimitTier,
        subscriptionType: subType,
        orgType: profile?.orgType,
        hasClaudeMax: profile?.hasClaudeMax,
        hasClaudePro: profile?.hasClaudePro,
        profileLoaded: Boolean(profile && profile.status === 200),
      });
      const planLabel = resolved.planLabel;
      const effectiveSubType = resolved.subType || subType;
      const effectiveRateLimitTier = resolved.rateLimitTier || initRateLimitTier;

      const updatedObj: Record<string, unknown> = {
        claudeAiOauth: {
          accessToken: newAt,
          refreshToken: newRt,
          expiresAt,
          ...(Array.isArray(oauth.scopes) ? { scopes: oauth.scopes } : {}),
          ...(effectiveSubType ? { subscriptionType: effectiveSubType } : {}),
          ...(effectiveRateLimitTier ? { rateLimitTier: effectiveRateLimitTier } : {}),
        },
        ...(effectiveEmail ? { email: effectiveEmail } : {}),
        ...(planLabel ? { _plan_type: planLabel } : {}),
      };
      const updatedSecret = JSON.stringify(updatedObj);

      let tier: CredentialAiTier = resolved.tier ?? 'paid';
      let summary = `实测Refresh有效 · ${planLabel ? `Claude ${planLabel}` : 'Claude OAuth'}${effectiveEmail ? ` · ${effectiveEmail}` : ''}${rotated ? ' · 已回写新RT' : ''}`;

      if (antRes?.tier === 'invalid') {
        tier = 'invalid';
        summary = `${planLabel ? `Claude ${planLabel} · ` : ''}${antRes.summary}${rotated ? ' · 已回写新RT' : ''}`;
      } else if (resolved.tier === 'free') {
        tier = 'free';
        summary = `实测免费号 · Claude Free${effectiveEmail ? ` · ${effectiveEmail}` : ''}${rotated ? ' · 已回写新RT' : ''}`;
      } else if (resolved.tier === 'paid') {
        tier = 'paid';
        summary = `实测有效 · Claude ${planLabel}${effectiveEmail ? ` · ${effectiveEmail}` : ''}${rotated ? ' · 已回写新RT' : ''}`;
      } else if (antRes?.probed) {
        if (antRes.tier === 'paid' || antRes.tier === 'low_tier' || antRes.tier === 'free') {
          tier = antRes.tier;
        } else if (antRes.http_status === 200) {
          tier = 'paid';
        } else {
          tier = 'unverified';
        }
        summary = `${antRes.summary}${rotated ? ' · 已回写新RT' : ''}`;
      }

      return {
        probed: true,
        tier,
        sub_provider: planLabel ? `Claude ${planLabel}` : effectiveSubType ? `Claude ${effectiveSubType}` : 'Claude OAuth',
        base_url: 'https://api.anthropic.com',
        summary,
        probe_mode: mode,
        http_status: 200,
        updated_secret: updatedSecret,
        updated_username: effectiveEmail || undefined,
        rotated,
      };
    } catch {
      return {
        probed: false,
        tier: 'unverified',
        sub_provider: subType ? `Claude ${subType}` : 'Claude OAuth',
        base_url: 'https://console.anthropic.com',
        summary: 'Claude刷新网络超时，未改动原Token',
        probe_mode: mode,
      };
    }
  }

  if (accessToken && /^sk-ant-oat\d+-/i.test(accessToken)) {
    const [profile, antRes] = await Promise.all([
      fetchClaudeOauthProfile(accessToken, { timeoutMs: opts.timeoutMs, httpRequest: opts.httpRequest }),
      probeAnthropic(accessToken, {
        zeroCostOnly: opts.zeroCostOnly,
        timeoutMs: opts.timeoutMs,
        httpRequest: opts.httpRequest,
      }),
    ]);
    const effectiveEmail = profile?.email || email;
    const resolved = resolveClaudeOauthPlan({
      rateLimitTier: profile?.rateLimitTier || initRateLimitTier,
      subscriptionType: subType,
      orgType: profile?.orgType,
      hasClaudeMax: profile?.hasClaudeMax,
      hasClaudePro: profile?.hasClaudePro,
      profileLoaded: Boolean(profile && profile.status === 200),
    });
    const planLabel = resolved.planLabel;
    const effectiveSubType = resolved.subType || subType;
    const effectiveRateLimitTier = resolved.rateLimitTier || initRateLimitTier;

    const finalTier: CredentialAiTier =
      antRes.tier === 'invalid'
        ? 'invalid'
        : resolved.tier
          ? resolved.tier
          : antRes.tier === 'unverified' && antRes.http_status === 200
            ? 'paid'
            : antRes.tier;
    const probed = antRes.probed || Boolean(profile && profile.status === 200);
    const updatedSecret =
      planLabel || effectiveEmail || effectiveRateLimitTier
        ? JSON.stringify({
            claudeAiOauth: {
              accessToken,
              ...(oauth.expiresAt ? { expiresAt: oauth.expiresAt } : {}),
              ...(Array.isArray(oauth.scopes) ? { scopes: oauth.scopes } : {}),
              ...(effectiveSubType ? { subscriptionType: effectiveSubType } : {}),
              ...(effectiveRateLimitTier ? { rateLimitTier: effectiveRateLimitTier } : {}),
            },
            ...(effectiveEmail ? { email: effectiveEmail } : {}),
            ...(planLabel ? { _plan_type: planLabel } : {}),
            _format_source: 'access_only',
          })
        : undefined;
    const summary =
      finalTier === 'invalid'
        ? `${planLabel ? `Claude ${planLabel} · ` : ''}${antRes.summary}`
        : finalTier === 'free'
          ? `实测免费号 · Claude Free${effectiveEmail ? ` · ${effectiveEmail}` : ''}`
          : planLabel
            ? `实测有效 · Claude ${planLabel}${effectiveEmail ? ` · ${effectiveEmail}` : ''}`
            : antRes.summary;
    return {
      ...antRes,
      probed,
      tier: finalTier,
      sub_provider: planLabel ? `Claude ${planLabel}` : effectiveSubType ? `Claude ${effectiveSubType}` : 'Claude OAuth',
      ...(summary ? { summary } : {}),
      ...(updatedSecret ? { updated_secret: updatedSecret } : {}),
      ...(effectiveEmail ? { updated_username: effectiveEmail } : {}),
    };
  }

  return {
    probed: false,
    tier: 'unverified',
    sub_provider: 'Claude OAuth',
    base_url: 'https://api.anthropic.com',
    summary: '缺少有效Refresh Token或Access Token',
    probe_mode: mode,
  };
}

async function probeGeminiOauth(
  secret: string,
  opts: { zeroCostOnly: boolean; timeoutMs: number; httpRequest: ProbeHttpRequestFn },
): Promise<CredentialProbeResult> {
  const mode: 'deep' | 'zero_cost' = opts.zeroCostOnly ? 'zero_cost' : 'deep';
  let obj: Record<string, unknown> = {};
  try {
    obj = JSON.parse(secret) as Record<string, unknown>;
  } catch {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'Gemini CLI',
      base_url: 'https://oauth2.googleapis.com',
      summary: 'Gemini OAuth JSON格式损坏',
      probe_mode: mode,
    };
  }
  const refreshToken = String(obj.refresh_token || '').trim();
  const clientId = String(obj.client_id || process.env.GEMINI_CLI_OAUTH_CLIENT_ID || '').trim();
  const clientSecret = String(obj.client_secret || process.env.GEMINI_CLI_OAUTH_CLIENT_SECRET || '').trim();
  if (!refreshToken.startsWith('1//0')) {
    return {
      probed: true,
      tier: 'invalid',
      sub_provider: 'Gemini CLI',
      base_url: 'https://oauth2.googleapis.com',
      summary: '缺少有效refresh_token',
      probe_mode: mode,
    };
  }
  if (!clientId || !clientSecret) {
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: 'Gemini CLI',
      base_url: 'https://oauth2.googleapis.com',
      summary: '缺少client_id/client_secret，无法自动刷新',
      probe_mode: mode,
    };
  }

  try {
    const form = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }).toString();
    const tokRes = await opts.httpRequest({
      url: 'https://oauth2.googleapis.com/token',
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
      timeoutMs: opts.timeoutMs,
    });
    if (tokRes.status === 400 || tokRes.status === 401) {
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'Gemini CLI',
        base_url: 'https://oauth2.googleapis.com',
        summary: 'Gemini Refresh已失效(invalid_grant)',
        probe_mode: mode,
        http_status: tokRes.status,
      };
    }
    if (tokRes.status !== 200) {
      return {
        probed: false,
        tier: 'unverified',
        sub_provider: 'Gemini CLI',
        base_url: 'https://oauth2.googleapis.com',
        summary: `Gemini刷新异常(HTTP ${tokRes.status})`,
        probe_mode: mode,
        http_status: tokRes.status,
      };
    }
    const tokJson = JSON.parse(tokRes.body) as { access_token?: string; expires_in?: number };
    const accessToken = String(tokJson.access_token || '').trim();
    const expiresIn = Number(tokJson.expires_in) || 3599;
    let email = String(obj.email || '').trim();
    if (!email && accessToken) {
      try {
        const infoRes = await opts.httpRequest({
          url: `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`,
          method: 'GET',
          timeoutMs: opts.timeoutMs,
        });
        if (infoRes.status === 200) {
          const infoJson = JSON.parse(infoRes.body) as { email?: string };
          if (infoJson.email) email = String(infoJson.email).trim();
        }
      } catch {
        // optional
      }
    }

    const existingPlan = typeof obj._plan_type === 'string' ? obj._plan_type.trim() : '';
    let tier: CredentialAiTier = 'free';
    let planLabel = '';
    let loadCodeAssistOk = false;
    if (accessToken) {
      try {
        const ccRes = await opts.httpRequest({
          url: 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            metadata: { ideType: 'IDE_UNSPECIFIED', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' },
          }),
          timeoutMs: opts.timeoutMs,
        });
        if (ccRes.status === 200) {
          const ccJson = JSON.parse(ccRes.body) as GoogleCodeAssistResponse;
          const classified = classifyGoogleCodeAssistTier(ccJson);
          planLabel = classified.planLabel;
          tier = classified.tier;
          loadCodeAssistOk = true;
        }
      } catch {
        // optional
      }
    }
    if (!loadCodeAssistOk && existingPlan && existingPlan.toLowerCase() !== 'consumer') {
      planLabel = existingPlan;
      tier = /^free$/i.test(existingPlan) ? 'free' : 'paid';
    }

    const expiry = new Date(Date.now() + expiresIn * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const updatedSecret = JSON.stringify({
      ...obj,
      ...(email ? { email } : {}),
      ...(accessToken ? { access_token: accessToken } : {}),
      ...(planLabel ? { _plan_type: planLabel } : {}),
      expiry,
    });

    const summary =
      tier === 'free'
        ? `实测免费号 · ${planLabel || 'Free'} · ${email || 'GCP'}`
        : `实测有效 · ${planLabel || 'Paid'} · ${email || 'GCP'}`;

    return {
      probed: true,
      tier,
      sub_provider: planLabel ? `Gemini ${planLabel}` : 'Gemini CLI',
      base_url: 'https://oauth2.googleapis.com',
      summary,
      probe_mode: mode,
      http_status: 200,
      updated_secret: updatedSecret,
      updated_username: email || undefined,
      rotated: false,
    };
  } catch {
    return {
      probed: false,
      tier: 'unverified',
      sub_provider: 'Gemini CLI',
      base_url: 'https://oauth2.googleapis.com',
      summary: 'Gemini刷新网络超时',
      probe_mode: mode,
    };
  }
}

export async function probeAccountLive(
  item: AggregatedCredentialItem,
  opts?: CredentialProbeOptions,
): Promise<CredentialProbeResult> {
  const zeroCostOnly = opts?.zeroCostOnly !== false;
  const mode: 'deep' | 'zero_cost' = zeroCostOnly ? 'zero_cost' : 'deep';
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const httpRequest = opts?.httpRequest ?? defaultProbeHttpRequest;
  const secret = (item.secret || '').trim();
  const provider = inferAccountProviderKey(item);

  if (provider === 'antigravity') {
    return probeAntigravity(secret, { zeroCostOnly, timeoutMs, httpRequest });
  }
  if (provider === 'codex_oauth') {
    return probeCodexOauth(secret, { zeroCostOnly, timeoutMs, httpRequest });
  }
  if (provider === 'claude_oauth') {
    return probeClaudeOauth(secret, { zeroCostOnly, timeoutMs, httpRequest });
  }
  if (provider === 'gemini_oauth') {
    return probeGeminiOauth(secret, { zeroCostOnly, timeoutMs, httpRequest });
  }
  return {
    probed: false,
    tier: 'unverified',
    sub_provider: 'OAuth 账号',
    base_url: '',
    summary: '该小众渠道暂不支持自动测活，请人工验证',
    probe_mode: mode,
  };
}
