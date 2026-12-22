import type { AggregatedCredentialItem, ProbeServiceItemInput } from './types.js';

export function maskSecretForDisplay(secret: string): string {
  const s = (secret || '').trim();
  if (!s) return '';
  if (s.startsWith('{') && /"private_key"/i.test(s)) {
    const pid = /"project_id"\s*:\s*"([^"]{1,48})"/i.exec(s)?.[1] || 'sa-json';
    return `vertex-sa(${pid})`;
  }
  if (s.includes('|')) {
    const parts = s.split('|').map((p) => p.trim());
    if (parts.length >= 2) {
      const head = parts[0].length > 36 ? `${parts[0].slice(0, 32)}...` : parts[0];
      const tok = parts[1];
      const maskedTok = tok.length > 10 ? `${tok.slice(0, 4)}***${tok.slice(-4)}` : '***';
      return `${head}|${maskedTok}${parts[2] ? `|${parts[2]}` : ''}`;
    }
  }
  if (s.length <= 10) return `${s.slice(0, 2)}***${s.slice(-2)}`;
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

export function isDeterministicMockSecret(rawSecret: string): boolean {
  const s = (rawSecret || '').trim();
  if (!s) return true;
  if (/example|placeholder|dummy|your[_-]?api[_-]?key|replace[_-]?me|changeme|fake[_-]?key|test[_-]?key|xxxx{2,}|12345678/i.test(s)) {
    return true;
  }
  // Repeating single-character runs like 111111111111 or aaaaaaaaaaaa
  if (/([A-Za-z0-9])\1{9,}/.test(s)) {
    return true;
  }
  return false;
}

export function inferKindFromSecret(rawSecret: string, explicitKind?: string, explicitGroup?: string): {
  kind: string;
  provider_group: string;
  normalizedSecret: string;
  extraNote: string;
} {
  let s = (rawSecret || '').trim();
  let extraNote = '';

  // Support "https://relay.example.com/v1 sk-xxxx" two-token convenience line
  if (!s.startsWith('{') && !s.includes('|')) {
    const twoTok = /^(https?:\/\/\S+)\s+(\S+)$/i.exec(s);
    if (twoTok) {
      const url = twoTok[1].trim();
      const key = twoTok[2].trim();
      if (/\.azure\.com|\.services\.ai\.azure\.com|\.azure-api\.net/i.test(url)) {
        s = `${url}|${key}`;
      } else if (/^no-auth$/i.test(key)) {
        s = `gateway|${url}|no-auth`;
      } else {
        s = `relay|${url}|${key}`;
      }
      extraNote = `base_url=${url}`;
    }
  }

  if (explicitKind && explicitKind.trim()) {
    return {
      kind: explicitKind.trim(),
      provider_group: (explicitGroup || '').trim(),
      normalizedSecret: s,
      extraNote,
    };
  }

  if (s.startsWith('{') && /"private_key"/i.test(s) && /"client_email"/i.test(s)) {
    return { kind: 'vertex_sa_json', provider_group: 'vertex', normalizedSecret: s, extraNote };
  }
  if (/^AQ\.Ab8/i.test(s)) {
    return { kind: 'vertex_api_key', provider_group: 'vertex', normalizedSecret: s, extraNote };
  }
  if (/^gateway\|https?:\/\//i.test(s)) {
    return { kind: 'llm_gateway', provider_group: 'gateway', normalizedSecret: s, extraNote };
  }
  if (/^relay\|https?:\/\//i.test(s)) {
    return { kind: 'relay_api_key', provider_group: 'relay', normalizedSecret: s, extraNote };
  }
  if (/^https?:\/\/[^|]+\|[^|]+/i.test(s)) {
    return { kind: 'azure_openai_key', provider_group: 'azure', normalizedSecret: s, extraNote };
  }
  if (/^ABSK[A-Za-z0-9+/=_-]{10,}/i.test(s)) {
    return { kind: 'aws_bedrock_key', provider_group: 'aws', normalizedSecret: s, extraNote };
  }
  if (/^(?:AKIA|ASIA)[0-9A-Z]{16}/i.test(s)) {
    return { kind: 'aws_ak', provider_group: 'other', normalizedSecret: s, extraNote };
  }
  if (s.startsWith('sk-or-v1-')) {
    return { kind: 'openrouter_key', provider_group: 'or', normalizedSecret: s, extraNote };
  }
  if (s.startsWith('sk-kimi-')) {
    return { kind: 'moonshot_key', provider_group: 'moonshot', normalizedSecret: s, extraNote };
  }
  if (s.startsWith('xai-') && s.length >= 24) {
    return { kind: 'xai_key', provider_group: 'xai', normalizedSecret: s, extraNote };
  }
  if (s.startsWith('sk-ant-')) {
    return { kind: 'anthropic_key', provider_group: 'ant', normalizedSecret: s, extraNote };
  }
  if (s.startsWith('AIza')) {
    return { kind: 'gemini_key', provider_group: 'gemini', normalizedSecret: s, extraNote };
  }
  if (/^[a-f0-9]{32}\.[A-Za-z0-9]{12,32}$/.test(s)) {
    return { kind: 'zhipu_key', provider_group: 'zhipu', normalizedSecret: s, extraNote };
  }
  if (s.startsWith('gsk_')) {
    return { kind: 'groq_key', provider_group: 'groq', normalizedSecret: s, extraNote };
  }
  if (/^gh[pousr]_/i.test(s)) {
    return { kind: 'github_token', provider_group: 'github', normalizedSecret: s, extraNote };
  }
  if (s.startsWith('sk-proj-') || s.startsWith('sk-svcacct-') || s.startsWith('sk-admin-')) {
    return { kind: 'openai_key', provider_group: 'oai', normalizedSecret: s, extraNote };
  }
  if (s.startsWith('sk-')) {
    return { kind: 'generic_sk', provider_group: 'sk', normalizedSecret: s, extraNote };
  }
  return { kind: 'generic_sk', provider_group: 'other', normalizedSecret: s, extraNote };
}

export function splitRawTextToInputs(rawText: string): ProbeServiceItemInput[] {
  const trimmed = (rawText || '').trim();
  if (!trimmed) return [];
  // Whole payload is a single Vertex Service Account JSON object
  if (trimmed.startsWith('{') && trimmed.endsWith('}') && /"private_key"/i.test(trimmed)) {
    try {
      JSON.parse(trimmed);
      return [{ secret: trimmed }];
    } catch {
      // fall through to line split
    }
  }
  const out: ProbeServiceItemInput[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    out.push({ secret: line });
  }
  return out;
}

export function toAggregatedCredentialItem(
  input: ProbeServiceItemInput,
  idx: number,
): { item: AggregatedCredentialItem; existingBaseUrl?: string; affinityKey?: string } {
  const inferred = inferKindFromSecret(input.secret, input.kind, input.provider_group);
  const noteParts = [input.note || '', inferred.extraNote].filter(Boolean);
  const item: AggregatedCredentialItem = {
    id: (input.id || '').trim() || `probe-${idx + 1}`,
    source: 'session_extract',
    kind: inferred.kind,
    provider_group: inferred.provider_group || undefined,
    label: (input.label || inferred.kind).trim(),
    domain: (input.domain || '').trim(),
    username: (input.username || '').trim(),
    secret: inferred.normalizedSecret,
    note: noteParts.join(' | '),
    context_snippet: input.context_snippet,
    sources: [],
  };
  return {
    item,
    existingBaseUrl: (input.existing_base_url || '').trim() || undefined,
    affinityKey: (input.affinity_key || '').trim() || undefined,
  };
}
