import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import {
  collectLocalNonLoopbackIps,
  createGuardedHttpRequest,
  validateProxyUrl,
} from './http-proxy.js';
import {
  isDeterministicMockSecret,
  maskSecretForDisplay,
  splitRawTextToInputs,
  toAggregatedCredentialItem,
} from './input-parser.js';
import {
  createProbeBatchContext,
  getCredentialProbeOriginKey,
  isProbeableCredential,
  probeCredentialLive,
  type ProbeHttpRequestFn,
} from './prober.js';
import {
  cloneDefaultProbeTargetModels,
  normalizeProbeTargetModels,
  type CredentialAiTier,
  type ProbeServiceItemInput,
  type ProbeServiceItemResult,
} from './types.js';
import { renderProbeTesterHtml } from './ui.js';
import { navigationWorker } from './browser-retry.js';

export interface ProbeServerOptions {
  host?: string;
  port?: number;
  tokens?: string[];
  maxBatchSize?: number;
  maxConcurrency?: number;
  defaultTimeoutMs?: number;
  /** Optional per-item hard timeout guard (primarily for deterministic testing) */
  perItemTimeoutMs?: number;
  sameOriginJitterRangeMs?: [number, number];
  allowLoopbackProxy?: boolean;
  allowPrivateTargetsForTest?: boolean;
  blockedHosts?: Set<string>;
  /** Optional custom HTTP request factory for unit testing */
  httpRequestFactory?: (opts: { proxyUrl: URL | null; affinityKey: string }) => ProbeHttpRequestFn;
  quiet?: boolean;
}

const SERVICE_VERSION = '1.0.0';
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function withHardTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  const effectiveMs = Math.max(50, timeoutMs);
  let timer: NodeJS.Timeout | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} (${effectiveMs}ms)`));
    }, effectiveMs);
    timer.unref();
    promise.then(
      (val) => {
        if (timer) clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('请求体超过 2MB 限制'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('请求体必须为 JSON 对象'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

function constantTimeTokenMatch(provided: string, allowed: readonly string[]): boolean {
  const pBuf = Buffer.from(provided, 'utf8');
  for (const tok of allowed) {
    const tBuf = Buffer.from(tok, 'utf8');
    if (pBuf.length === tBuf.length && crypto.timingSafeEqual(pBuf, tBuf)) {
      return true;
    }
  }
  return false;
}

function extractRequestToken(req: IncomingMessage): string {
  const auth = String(req.headers.authorization || '').trim();
  if (/^bearer\s+/i.test(auth)) {
    return auth.replace(/^bearer\s+/i, '').trim();
  }
  const xKey = req.headers['x-api-key'];
  if (typeof xKey === 'string' && xKey.trim()) return xKey.trim();
  return '';
}

export function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  const addr = String(remoteAddress || '').trim().toLowerCase();
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function readSingleHeader(raw: string | string[] | undefined): string {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return String(v || '').trim();
}

export function isDirectLoopbackCaller(req: Pick<IncomingMessage, 'headers' | 'socket'>): boolean {
  if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) return false;
  if (
    readSingleHeader(req.headers?.['x-forwarded-for']) ||
    readSingleHeader(req.headers?.['x-real-ip']) ||
    readSingleHeader(req.headers?.forwarded)
  ) {
    return false;
  }
  return true;
}

function resolveAccessLogIp(req: IncomingMessage): string {
  const remote = String(req.socket?.remoteAddress || '').trim();
  if (isLoopbackRemoteAddress(remote)) {
    const xReal = readSingleHeader(req.headers?.['x-real-ip']);
    if (xReal) return xReal.replace(/^::ffff:/i, '');
    const xff = readSingleHeader(req.headers?.['x-forwarded-for']).split(',')[0]?.trim();
    if (xff) return xff.replace(/^::ffff:/i, '');
  }
  return (remote || 'unknown').replace(/^::ffff:/i, '');
}

function parseInputItems(body: Record<string, unknown>): ProbeServiceItemInput[] {
  const out: ProbeServiceItemInput[] = [];
  if (typeof body.key === 'string' && body.key.trim()) {
    out.push({ secret: body.key.trim() });
  }
  if (typeof body.secret === 'string' && body.secret.trim()) {
    out.push({
      secret: body.secret.trim(),
      kind: typeof body.kind === 'string' ? body.kind : undefined,
      provider_group: typeof body.provider_group === 'string' ? body.provider_group : undefined,
      context_snippet: typeof body.context_snippet === 'string' ? body.context_snippet : undefined,
      note: typeof body.note === 'string' ? body.note : undefined,
      existing_base_url: typeof body.existing_base_url === 'string' ? body.existing_base_url : undefined,
    });
  }
  if (Array.isArray(body.keys)) {
    for (const k of body.keys) {
      if (typeof k === 'string' && k.trim()) {
        out.push({ secret: k.trim() });
      }
    }
  }
  if (typeof body.text === 'string' && body.text.trim()) {
    out.push(...splitRawTextToInputs(body.text));
  }
  if (Array.isArray(body.items)) {
    for (const raw of body.items) {
      if (typeof raw === 'string' && raw.trim()) {
        out.push({ secret: raw.trim() });
        continue;
      }
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Record<string, unknown>;
      const secret = String(obj.secret ?? obj.key ?? '').trim();
      if (!secret) continue;
      out.push({
        id: typeof obj.id === 'string' ? obj.id : undefined,
        secret,
        kind: typeof obj.kind === 'string' ? obj.kind : undefined,
        provider_group: typeof obj.provider_group === 'string' ? obj.provider_group : undefined,
        label: typeof obj.label === 'string' ? obj.label : undefined,
        domain: typeof obj.domain === 'string' ? obj.domain : undefined,
        username: typeof obj.username === 'string' ? obj.username : undefined,
        note: typeof obj.note === 'string' ? obj.note : undefined,
        context_snippet: typeof obj.context_snippet === 'string' ? obj.context_snippet : undefined,
        existing_base_url: typeof obj.existing_base_url === 'string' ? obj.existing_base_url : undefined,
        affinity_key: typeof obj.affinity_key === 'string' ? obj.affinity_key : undefined,
      });
    }
  }
  return out;
}

export function createProbeServer(opts: ProbeServerOptions = {}) {
  const host = opts.host ?? (process.env.PROBE_SERVICE_HOST || '127.0.0.1');
  const port = opts.port ?? Number.parseInt(process.env.PROBE_SERVICE_PORT || '9099', 10);
  const tokens =
    opts.tokens ??
    (process.env.PROBE_SERVICE_TOKENS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  const maxBatchSize = Math.max(1, opts.maxBatchSize ?? Number.parseInt(process.env.PROBE_MAX_BATCH || '100', 10));
  const maxConcurrency = Math.max(1, Math.min(12, opts.maxConcurrency ?? 6));
  const defaultTimeoutMs = Math.max(2000, Math.min(30_000, opts.defaultTimeoutMs ?? 12_000));
  const [minJitter, maxJitter] = opts.sameOriginJitterRangeMs ?? [180, 400];
  const isLoopbackBind = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const allowLoopbackProxy =
    opts.allowLoopbackProxy ??
    (process.env.PROBE_ALLOW_LOOPBACK_PROXY !== undefined
      ? process.env.PROBE_ALLOW_LOOPBACK_PROXY !== 'false' && process.env.PROBE_ALLOW_LOOPBACK_PROXY !== '0'
      : isLoopbackBind);

  const blockedHosts = new Set<string>(opts.blockedHosts ?? collectLocalNonLoopbackIps());
  for (const extra of (process.env.PROBE_BLOCKED_HOSTS || '').split(',')) {
    const h = extra.trim().toLowerCase();
    if (h) blockedHosts.add(h);
  }

  const startedAtMs = Date.now();
  const uiHtml = renderProbeTesterHtml({ authRequired: tokens.length > 0 });
  const uiHtmlBuf = Buffer.from(uiHtml, 'utf8');

  const server = http.createServer(async (req, res) => {
    const reqStartMs = Date.now();
    const reqMethod = req.method || 'GET';
    const clientIp = resolveAccessLogIp(req);
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;

    if (!opts.quiet) {
      res.on('close', () => {
        const statusLabel = res.writableEnded ? String(res.statusCode) : 'aborted';
        console.log(
          `[artex-probe-service] http method=${reqMethod} path=${pathname} status=${statusLabel} ip=${clientIp} ${Date.now() - reqStartMs}ms`,
        );
      });
    }

    try {
      if (pathname === '/navigation-retry.js' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(navigationWorker);
        return;
      }
      // Built-in lightweight Web Tester UI (no secret stored server-side)
      if ((pathname === '/' || pathname === '/ui') && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(uiHtmlBuf.length),
          'Cache-Control': 'no-store',
        });
        res.end(uiHtmlBuf);
        return;
      }

    if ((pathname === '/v1/health' || pathname === '/health') && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        service: 'artex-probe-service',
        version: SERVICE_VERSION,
        bind: `${host}:${port}`,
        auth_required: tokens.length > 0,
        allow_loopback_proxy: allowLoopbackProxy,
        max_batch_size: maxBatchSize,
        uptime_sec: Math.floor((Date.now() - startedAtMs) / 1000),
      });
      return;
    }

    if (pathname === '/v1/defaults' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        service: 'artex-probe-service',
        version: SERVICE_VERSION,
        default_target_models: cloneDefaultProbeTargetModels(),
        supported_providers: [
          'openai',
          'anthropic',
          'gemini',
          'vertex',
          'azure_openai',
          'azure_claude',
          'aws_bedrock',
          'openrouter',
          'zhipu',
          'moonshot',
          'deepseek',
          'xai',
          'groq',
          'github',
          'relay_api_key',
          'llm_gateway',
        ],
      });
      return;
    }

    if (pathname === '/v1/auth/verify' && (req.method === 'POST' || req.method === 'GET')) {
      if (tokens.length === 0) {
        sendJson(res, 200, { ok: true, auth_required: false });
        return;
      }
      const provided = extractRequestToken(req);
      if (!provided || !constantTimeTokenMatch(provided, tokens)) {
        sendJson(res, 401, { ok: false, error: '访问令牌无效，请检查后重试' });
        return;
      }
      sendJson(res, 200, { ok: true, auth_required: true });
      return;
    }

    if ((pathname === '/v1/probe' || pathname === '/v1/probe/batch') && req.method === 'POST') {
      if (tokens.length > 0) {
        const provided = extractRequestToken(req);
        if (!provided || !constantTimeTokenMatch(provided, tokens)) {
          sendJson(res, 401, { ok: false, error: '未授权：请通过 Authorization: Bearer <token> 或 X-API-Key 提供有效令牌' });
          return;
        }
      }

      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : '无效请求体' });
        return;
      }

      const rawInputs = parseInputItems(body);
      if (rawInputs.length === 0) {
        sendJson(res, 400, {
          ok: false,
          error: '请提供至少一条待验活凭据（支持 key / keys / text / items 字段）',
        });
        return;
      }
      if (rawInputs.length > maxBatchSize) {
        sendJson(res, 400, {
          ok: false,
          error: `单次批量上限为 ${maxBatchSize} 条（当前 ${rawInputs.length} 条），请分批提交`,
        });
        return;
      }

      let parsedProxyUrl: URL | null = null;
      const rawProxy = typeof body.proxy_url === 'string' ? body.proxy_url.trim() : '';
      if (rawProxy) {
        const callerIsLoopback = isDirectLoopbackCaller(req);
        const v = validateProxyUrl(rawProxy, {
          allowLoopbackProxy: allowLoopbackProxy && callerIsLoopback,
        });
        if (!v.ok) {
          sendJson(res, 400, { ok: false, error: v.error });
          return;
        }
        parsedProxyUrl = v.url;
      }

      const zeroCostOnly = Boolean(body.zero_cost_only);
      const deepAudit = Boolean(body.deep_audit);
      const reqTimeoutRaw = Number(body.timeout_ms);
      const timeoutMs =
        Number.isFinite(reqTimeoutRaw) && reqTimeoutRaw >= 1500
          ? Math.min(30_000, Math.round(reqTimeoutRaw))
          : defaultTimeoutMs;
      const reqConcRaw = Number(body.concurrency);
      const concurrency =
        Number.isFinite(reqConcRaw) && reqConcRaw >= 1
          ? Math.min(maxConcurrency, Math.round(reqConcRaw))
          : Math.min(4, maxConcurrency);
      const targetModels =
        body.target_models !== undefined
          ? normalizeProbeTargetModels(body.target_models)
          : cloneDefaultProbeTargetModels();

      const t0 = Date.now();
      const batchContext = createProbeBatchContext();
      const originChains = new Map<string, Promise<void>>();
      const originHitCount = new Map<string, number>();

      const runWithOriginSlot = async <T>(
        originKey: string | null,
        originHost: string | null,
        fn: () => Promise<T>,
      ): Promise<T> => {
        if (!originKey) return fn();
        const prev = originChains.get(originKey) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        originChains.set(originKey, prev.then(() => gate));
        await prev;
        try {
          const hit = originHitCount.get(originKey) ?? 0;
          originHitCount.set(originKey, hit + 1);
          const alreadyDeadDns = Boolean(originHost && batchContext.deadDnsHosts.has(originHost));
          if (hit > 0 && !alreadyDeadDns && maxJitter > 0) {
            const delayMs =
              maxJitter > minJitter
                ? minJitter + Math.floor(Math.random() * (maxJitter - minJitter + 1))
                : minJitter;
            if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          }
          return await fn();
        } finally {
          release();
        }
      };

      const results: ProbeServiceItemResult[] = new Array(rawInputs.length);
      let clientClosed = false;
      res.on('close', () => {
        if (!res.writableEnded) clientClosed = true;
      });
      let cursor = 0;
      const workers = Array.from({ length: Math.min(concurrency, rawInputs.length) }, async () => {
        while (cursor < rawInputs.length) {
          if (clientClosed) break;
          const idx = cursor++;
          const rawInput = rawInputs[idx];
          const itemStart = Date.now();
          const { item, existingBaseUrl, affinityKey } = toAggregatedCredentialItem(rawInput, idx);
          const masked = maskSecretForDisplay(item.secret);

          if (isDeterministicMockSecret(item.secret)) {
            results[idx] = {
              index: idx,
              id: item.id,
              masked_secret: masked,
              detected_kind: item.kind,
              probed: true,
              tier: 'mock',
              sub_provider: item.provider_group || 'mock',
              base_url: '',
              summary: '测试桩/占位假Key',
              probe_mode: zeroCostOnly ? 'zero_cost' : 'deep',
              latency_ms: Date.now() - itemStart,
            };
            continue;
          }

          if (!isProbeableCredential(item)) {
            results[idx] = {
              index: idx,
              id: item.id,
              masked_secret: masked,
              detected_kind: item.kind,
              probed: false,
              tier: 'unverified',
              sub_provider: item.provider_group || 'unknown',
              base_url: '',
              summary: '未识别到可主动探活的凭据格式',
              probe_mode: zeroCostOnly ? 'zero_cost' : 'deep',
              latency_ms: Date.now() - itemStart,
            };
            continue;
          }

          const { originKey, host: originHost } = getCredentialProbeOriginKey(item, existingBaseUrl);
          const effAffinity = affinityKey || originKey || `item-${idx}`;
          const httpRequest = opts.httpRequestFactory
            ? opts.httpRequestFactory({ proxyUrl: parsedProxyUrl, affinityKey: effAffinity })
            : createGuardedHttpRequest({
                proxyUrl: parsedProxyUrl,
                affinityKey: effAffinity,
                blockedHosts,
                allowPrivateTargets: Boolean(opts.allowPrivateTargetsForTest),
              });

          const perItemHardTimeoutMs =
            opts.perItemTimeoutMs ??
            (deepAudit ? Math.max(75_000, timeoutMs * 6) : Math.max(45_000, timeoutMs * 4));
          try {
            const pRes = await runWithOriginSlot(originKey, originHost, () =>
              withHardTimeout(
                probeCredentialLive(item, {
                  zeroCostOnly,
                  deepAudit,
                  timeoutMs,
                  existingBaseUrl,
                  batchContext,
                  targetModels,
                  httpRequest,
                  allowPrivateUrlForTest: Boolean(opts.allowPrivateTargetsForTest),
                }),
                perItemHardTimeoutMs,
                'probe-service item timeout',
              ),
            );
            results[idx] = {
              index: idx,
              id: item.id,
              masked_secret: masked,
              detected_kind: item.kind,
              probed: pRes.probed,
              tier: pRes.tier,
              sub_provider: pRes.sub_provider,
              base_url: pRes.base_url,
              summary: pRes.summary,
              probe_mode: pRes.probe_mode,
              ...(pRes.http_status !== undefined ? { http_status: pRes.http_status } : {}),
              ...(pRes.models_sample && pRes.models_sample.length > 0 ? { models_sample: pRes.models_sample } : {}),
              ...(pRes.rate_limit_tpm !== undefined ? { rate_limit_tpm: pRes.rate_limit_tpm } : {}),
              ...(pRes.rate_limit_rpm !== undefined ? { rate_limit_rpm: pRes.rate_limit_rpm } : {}),
              ...(pRes.credits_bonus_status ? { credits_bonus_status: pRes.credits_bonus_status } : {}),
              ...(pRes.companion_azure_claude ? { companion_azure_claude: pRes.companion_azure_claude } : {}),
              latency_ms: Date.now() - itemStart,
            };
          } catch (err) {
            results[idx] = {
              index: idx,
              id: item.id,
              masked_secret: masked,
              detected_kind: item.kind,
              probed: false,
              tier: 'unverified',
              sub_provider: item.provider_group || '',
              base_url: '',
              summary: '探测请求异常',
              probe_mode: zeroCostOnly ? 'zero_cost' : 'deep',
              latency_ms: Date.now() - itemStart,
              error: err instanceof Error ? err.message.slice(0, 120) : 'probe error',
            };
          }
        }
      });

      await Promise.all(workers);

      const counts: Record<CredentialAiTier, number> = {
        paid: 0,
        low_tier: 0,
        free: 0,
        invalid: 0,
        mock: 0,
        unverified: 0,
      };
      const durationMs = Date.now() - t0;
      if (clientClosed || res.writableEnded || res.destroyed) {
        if (!opts.quiet) {
          console.log(
            `[artex-probe-service] ${pathname} count=${rawInputs.length} aborted=client_closed proxy=${parsedProxyUrl ? 'custom' : 'direct'} ${durationMs}ms`,
          );
        }
        return;
      }
      for (const r of results) {
        if (!r) continue;
        counts[r.tier] = (counts[r.tier] || 0) + 1;
      }
      if (!opts.quiet) {
        // Strict zero-secret log: only aggregate counts, egress mode, and latency.
        console.log(
          `[artex-probe-service] ${pathname} count=${results.length} paid=${counts.paid} low_tier=${counts.low_tier} free=${counts.free} invalid=${counts.invalid} unverified=${counts.unverified} proxy=${parsedProxyUrl ? 'custom' : 'direct'} ${durationMs}ms`,
        );
      }

      sendJson(res, 200, {
        ok: true,
        service: 'artex-probe-service',
        version: SERVICE_VERSION,
        egress: parsedProxyUrl ? 'custom_proxy' : 'direct',
        zero_cost_only: zeroCostOnly,
        duration_ms: durationMs,
        counts,
        results,
      });
      return;
    }

      sendJson(res, 404, { ok: false, error: `Not Found: ${req.method} ${pathname}` });
    } catch {
      if (!res.headersSent && !res.writableEnded) {
        sendJson(res, 500, { ok: false, error: '服务端内部异常' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 300_000;

  return { server, host, port };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const { server, host, port } = createProbeServer();
  server.listen(port, host, () => {
    console.log(`[artex-probe-service] listening on http://${host}:${port} (zero-persistence stateless mode)`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
