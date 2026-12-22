import type { CredentialProbeResult } from './credential-prober.js';
import type { AggregatedCredentialItem, CredentialProbeTargetModels } from './types.js';

export class ProbeServiceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProbeServiceUnavailableError';
  }
}

export interface RemoteProbeBatchItem {
  item: AggregatedCredentialItem;
  existingBaseUrl?: string;
  affinityKey?: string;
}

export async function callRemoteProbeServiceBatch(
  serviceBaseUrl: string,
  batchItems: RemoteProbeBatchItem[],
  opts: {
    token?: string;
    zeroCostOnly: boolean;
    deepAudit?: boolean;
    targetModels?: Partial<CredentialProbeTargetModels>;
    proxyUrl?: string;
    concurrency?: number;
    timeoutMs?: number;
  },
): Promise<CredentialProbeResult[]> {
  const base = serviceBaseUrl.trim().replace(/\/+$/, '');
  if (!base) {
    throw new ProbeServiceUnavailableError('PROBE_SERVICE_URL 未配置');
  }

  const payload = {
    zero_cost_only: opts.zeroCostOnly,
    deep_audit: Boolean(opts.deepAudit),
    ...(opts.targetModels ? { target_models: opts.targetModels } : {}),
    ...(opts.proxyUrl ? { proxy_url: opts.proxyUrl } : {}),
    concurrency: opts.concurrency ?? 4,
    timeout_ms: opts.timeoutMs ?? 12_000,
    items: batchItems.map((entry, idx) => ({
      id: entry.item.id || `fleet-${idx + 1}`,
      secret: entry.item.secret,
      kind: entry.item.kind,
      provider_group: entry.item.provider_group,
      label: entry.item.label,
      domain: entry.item.domain,
      username: entry.item.username,
      note: entry.item.note,
      context_snippet: entry.item.context_snippet,
      ...(entry.existingBaseUrl ? { existing_base_url: entry.existingBaseUrl } : {}),
      ...(entry.affinityKey ? { affinity_key: entry.affinityKey } : {}),
    })),
  };

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (opts.token?.trim()) {
    headers.Authorization = `Bearer ${opts.token.trim()}`;
  }

  // Allow sufficient headroom for multi-step probes (AWS multi-region, AQ.Ab8 dual-endpoint, slow context relays).
  const perItemMs = Math.max(8_000, Math.round((opts.timeoutMs ?? 12_000) * 0.75));
  const reqTimeoutMs = Math.min(240_000, Math.max(90_000, 30_000 + batchItems.length * perItemMs));
  let res: Response;
  try {
    res = await fetch(`${base}/v1/probe/batch`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(reqTimeoutMs),
    });
  } catch (err) {
    throw new ProbeServiceUnavailableError(
      `连接独立测活服务失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (res.status >= 500 || res.status === 404 || res.status === 401 || res.status === 403) {
    const errText = await res.text().catch(() => '');
    throw new ProbeServiceUnavailableError(
      `独立测活服务返回异常 HTTP ${res.status}: ${errText.slice(0, 120)}`,
    );
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new ProbeServiceUnavailableError(`独立测活服务拒绝请求 (${res.status}): ${errText.slice(0, 120)}`);
  }

  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new ProbeServiceUnavailableError('独立测活服务返回非法 JSON');
  }

  const rec = json as { ok?: boolean; results?: Array<Record<string, unknown>> };
  if (!rec?.ok || !Array.isArray(rec.results) || rec.results.length !== batchItems.length) {
    throw new ProbeServiceUnavailableError('独立测活服务返回条数不匹配');
  }

  return rec.results.map((r) => ({
    probed: Boolean(r.probed),
    tier: (String(r.tier || 'unverified') as CredentialProbeResult['tier']),
    sub_provider: String(r.sub_provider || ''),
    base_url: String(r.base_url || ''),
    summary: String(r.summary || ''),
    probe_mode: r.probe_mode === 'zero_cost' ? 'zero_cost' : 'deep',
    ...(typeof r.http_status === 'number' ? { http_status: r.http_status } : {}),
    ...(Array.isArray(r.models_sample)
      ? { models_sample: r.models_sample.map((m) => String(m || '').trim()).filter(Boolean) }
      : {}),
    ...(typeof r.rate_limit_tpm === 'number' ? { rate_limit_tpm: r.rate_limit_tpm } : {}),
    ...(typeof r.rate_limit_rpm === 'number' ? { rate_limit_rpm: r.rate_limit_rpm } : {}),
    ...(r.credits_bonus_status === 'confirmed_bonus' ||
    r.credits_bonus_status === 'confirmed_paid' ||
    r.credits_bonus_status === 'unknown'
      ? { credits_bonus_status: r.credits_bonus_status }
      : {}),
    ...(r.companion_azure_claude && typeof r.companion_azure_claude === 'object'
      ? {
          companion_azure_claude: {
            tier: String((r.companion_azure_claude as Record<string, unknown>).tier || 'paid') as CredentialProbeResult['tier'],
            base_url: String((r.companion_azure_claude as Record<string, unknown>).base_url || ''),
            summary: String((r.companion_azure_claude as Record<string, unknown>).summary || ''),
            ...(typeof (r.companion_azure_claude as Record<string, unknown>).http_status === 'number'
              ? { http_status: (r.companion_azure_claude as Record<string, unknown>).http_status as number }
              : {}),
            ...(Array.isArray((r.companion_azure_claude as Record<string, unknown>).models_sample)
              ? {
                  models_sample: ((r.companion_azure_claude as Record<string, unknown>).models_sample as unknown[])
                    .map((m) => String(m || '').trim())
                    .filter(Boolean),
                }
              : {}),
            ...(typeof (r.companion_azure_claude as Record<string, unknown>).rate_limit_tpm === 'number'
              ? { rate_limit_tpm: (r.companion_azure_claude as Record<string, unknown>).rate_limit_tpm as number }
              : {}),
            ...(typeof (r.companion_azure_claude as Record<string, unknown>).rate_limit_rpm === 'number'
              ? { rate_limit_rpm: (r.companion_azure_claude as Record<string, unknown>).rate_limit_rpm as number }
              : {}),
          },
        }
      : {}),
  }));
}
