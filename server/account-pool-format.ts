import type { SupplyCredentialLike } from './credential-supply-format.js';

export const ACCOUNT_PROVIDER_ORDER = [
  'antigravity',
  'codex_oauth',
  'claude_oauth',
  'gemini_oauth',
  'other_oauth',
] as const;

export type AccountProviderKey = (typeof ACCOUNT_PROVIDER_ORDER)[number];

export const ACCOUNT_PROVIDER_SET = new Set<string>(ACCOUNT_PROVIDER_ORDER);

export const ACCOUNT_CREDENTIAL_KINDS = new Set<string>([
  'antigravity_auth_json',
  'codex_oauth_json',
  'claude_oauth_json',
  'gemini_oauth_json',
  'other_oauth_json',
]);

export type AccountFormatSource = 'json' | 'refresh_token' | 'access_only';

export interface AccountProviderMeta {
  key: AccountProviderKey;
  label: string;
  shortLabel: string;
  hint: string;
}

export const ACCOUNT_PROVIDER_META: Record<AccountProviderKey, AccountProviderMeta> = {
  antigravity: {
    key: 'antigravity',
    label: 'Google Antigravity Plan',
    shortLabel: 'Antigravity',
    hint: '邮箱 + consumer auth_json / Refresh Token',
  },
  codex_oauth: {
    key: 'codex_oauth',
    label: 'OpenAI Codex / ChatGPT',
    shortLabel: 'Codex / GPT',
    hint: 'ChatGPT auth.json / rt.1... Refresh Token',
  },
  claude_oauth: {
    key: 'claude_oauth',
    label: 'Claude Code OAuth',
    shortLabel: 'Claude OAuth',
    hint: '.credentials.json / sk-ant-ort01-... Refresh Token',
  },
  gemini_oauth: {
    key: 'gemini_oauth',
    label: 'Gemini CLI / Google ADC',
    shortLabel: 'Gemini CLI',
    hint: 'oauth_creds.json / cloud-platform Refresh Token',
  },
  other_oauth: {
    key: 'other_oauth',
    label: '其他 AI 订阅/CLI 账号',
    shortLabel: '其他账号',
    hint: 'OpenCode / Kimi Code 等 OAuth JSON / Refresh Token',
  },
};

export interface ParsedAccountCredential {
  provider: AccountProviderKey;
  valid: boolean;
  email: string;
  accountId: string;
  planType: string;
  refreshToken: string;
  accessToken: string;
  expiry: string;
  hasRefreshToken: boolean;
  formatSource: AccountFormatSource;
  compactJson: string;
  prettyJson: string;
  fileName: string;
  subLabel: string;
  displayTitle: string;
}

function isRedactedOrEllipsis(val: string): boolean {
  const s = (val || '').trim();
  if (!s) return false;
  return /\.\.\.|…|\*{3,}|\[?(?:REDACTED|TRUNCATED|OMITTED|MASKED)\]?|<truncated>/i.test(s);
}

function normalizePlanBadge(raw: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  if (low === 'default_claude_max_20x' || low === 'claude_max_20x' || low === 'max_20x' || low === 'max 20x') {
    return 'Max 20x';
  }
  if (low === 'default_claude_max_5x' || low === 'claude_max_5x' || low === 'max_5x' || low === 'max 5x') {
    return 'Max 5x';
  }
  if (low === 'default_claude_max' || low === 'claude_max' || low === 'max') return 'Max';
  if (low === 'default_claude_pro' || low === 'claude_pro' || low === 'pro' || low === 'chatgpt_pro') return 'Pro';
  if (low === 'plus' || low === 'chatgpt_plus') return 'Plus';
  if (low === 'go' || low === 'chatgpt_go') return 'Go';
  if (low === 'edu' || low === 'chatgpt_edu') return 'Edu';
  if (low === 'claude_team' || low === 'team' || low === 'chatgpt_team') return 'Team';
  if (low === 'claude_enterprise' || low === 'enterprise' || low === 'enterprise-tier') return 'Enterprise';
  if (
    low === 'g1-ultra-tier' ||
    low === 'ai_ultra' ||
    low === 'ai ultra' ||
    low === 'google_ai_ultra' ||
    low === 'ultra'
  ) {
    return 'AI Ultra';
  }
  if (low === 'g1-pro-tier' || low === 'ai_pro' || low === 'ai pro' || low === 'google_ai_pro') {
    return 'AI Pro';
  }
  if (low === 'standard-tier' || low === 'gcp standard' || low === 'gcp_standard') {
    return 'GCP Standard';
  }
  if (
    low === 'free' ||
    low === 'free-tier' ||
    low === 'legacy-tier' ||
    low === 'claude_free' ||
    low === 'default_claude_free'
  ) {
    return 'Free';
  }
  if (low === 'consumer') return 'consumer';
  return s;
}

function decodeBase64UrlUtf8(b64url: string): string {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (b64.length % 4)) % 4;
  const padded = b64 + '='.repeat(padLen);
  if (typeof globalThis.atob === 'function') {
    const bin = globalThis.atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(padded, 'base64').toString('utf8');
  }
  return '';
}

export function decodeJwtPayloadSafe(token: string): Record<string, unknown> | null {
  const s = (token || '').trim();
  if (!s || isRedactedOrEllipsis(s) || /\s/.test(s)) return null;
  const parts = s.split('.');
  if (parts.length !== 3 || parts[1].length < 8) return null;
  try {
    const decoded = decodeBase64UrlUtf8(parts[1]);
    if (!decoded || !decoded.startsWith('{')) return null;
    const obj = JSON.parse(decoded) as Record<string, unknown>;
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

export function isAccountPoolCredential(c: {
  kind?: string;
  provider_group?: string;
  secret?: string;
}): boolean {
  const kind = String(c.kind || '').trim();
  const pg = String(c.provider_group || '').trim();
  if (ACCOUNT_CREDENTIAL_KINDS.has(kind) || ACCOUNT_PROVIDER_SET.has(pg)) {
    return true;
  }
  const s = (c.secret || '').trim();
  if (s.startsWith('{')) {
    if (
      s.includes('"id_token_email"') ||
      s.includes('"type":"antigravity"') ||
      s.includes('"type": "antigravity"') ||
      s.includes('"auth_mode":"chatgpt"') ||
      s.includes('"auth_mode": "chatgpt"') ||
      s.includes('"claudeAiOauth"') ||
      s.includes('"oauth_creds"') ||
      s.includes('opencode.ai/console')
    ) {
      return true;
    }
  }
  return false;
}

export function inferAccountProviderKey(
  c: Pick<SupplyCredentialLike, 'kind' | 'provider_group' | 'secret'>,
): AccountProviderKey {
  const kind = String(c.kind || '').trim();
  const pg = String(c.provider_group || '').trim();
  const s = (c.secret || '').trim();

  if (kind === 'antigravity_auth_json' || pg === 'antigravity') return 'antigravity';
  if (kind === 'codex_oauth_json' || pg === 'codex_oauth') return 'codex_oauth';
  if (kind === 'claude_oauth_json' || pg === 'claude_oauth') return 'claude_oauth';
  if (kind === 'gemini_oauth_json' || pg === 'gemini_oauth') return 'gemini_oauth';
  if (kind === 'other_oauth_json' || pg === 'other_oauth') return 'other_oauth';

  if (s.startsWith('{')) {
    if (s.includes('"id_token_email"') || s.includes('"antigravity"')) return 'antigravity';
    if (s.includes('"auth_mode"') || s.includes('rt.1.') || s.includes('"codex"')) return 'codex_oauth';
    if (s.includes('"claudeAiOauth"') || s.includes('sk-ant-ort') || s.includes('sk-ant-oat')) return 'claude_oauth';
    if (s.includes('681255809395') || s.includes('oauth_creds') || s.includes('"gemini"')) return 'gemini_oauth';
  }
  if (/sk-ant-(?:ort|oat)\d+-/i.test(s)) return 'claude_oauth';
  if (/\brt\.1\.[A-Za-z0-9._-]+/.test(s)) return 'codex_oauth';
  return 'other_oauth';
}

function stripInternalMeta(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith('_')) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = stripInternalMeta(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function buildAccountFileName(prefix: string, emailOrId: string, credId?: string): string {
  const base = (emailOrId.split('@')[0] || prefix)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || prefix;
  const suffix = (credId || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 6);
  return suffix ? `${prefix}-${base}-${suffix}.json` : `${prefix}-${base}.json`;
}

export function parseAccountCredential(c: SupplyCredentialLike): ParsedAccountCredential {
  const provider = inferAccountProviderKey(c);
  const raw = (c.secret || '').trim();
  let obj: Record<string, unknown> | null = null;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      obj = null;
    }
  }

  let email = String(c.username || '').trim();
  let accountId = '';
  let planType = '';
  let refreshToken = '';
  let accessToken = '';
  let expiry = '';
  let subLabel = ACCOUNT_PROVIDER_META[provider].shortLabel;
  let explicitSource = '';

  if (obj) {
    explicitSource = String(obj._format_source || '').trim();
    if (!email && typeof obj._email === 'string') {
      email = obj._email.trim();
    }
    if (typeof obj._plan_type === 'string' && obj._plan_type.trim()) {
      planType = normalizePlanBadge(obj._plan_type);
    }

    if (provider === 'antigravity') {
      const tok =
        obj.token && typeof obj.token === 'object' && !Array.isArray(obj.token)
          ? (obj.token as Record<string, unknown>)
          : null;
      email = String(obj.id_token_email || obj.email || email || '').trim();
      refreshToken = String(tok?.refresh_token || obj.refresh_token || '').trim();
      accessToken = String(tok?.access_token || obj.access_token || '').trim();
      expiry = String(tok?.expiry || obj.expiry || obj.expired || '').trim();
      planType = planType || normalizePlanBadge(obj.auth_method || 'consumer');
      accountId = String(obj.project_id || obj._project_id || '').trim();
      subLabel = 'Google Antigravity';
    } else if (provider === 'codex_oauth') {
      const tokens =
        obj.tokens && typeof obj.tokens === 'object' && !Array.isArray(obj.tokens)
          ? (obj.tokens as Record<string, unknown>)
          : null;
      const rawRt = String(tokens?.refresh_token || obj.refresh_token || '').trim();
      const rawAt = String(tokens?.access_token || obj.access_token || '').trim();
      const rawIdTok = String(tokens?.id_token || obj.id_token || '').trim();
      refreshToken = isRedactedOrEllipsis(rawRt) ? '' : rawRt;
      accessToken = isRedactedOrEllipsis(rawAt) ? '' : rawAt;

      const idJwt = decodeJwtPayloadSafe(rawIdTok);
      const atJwt = decodeJwtPayloadSafe(accessToken);
      const jwt = idJwt || atJwt;
      const authClaim =
        jwt && jwt['https://api.openai.com/auth'] && typeof jwt['https://api.openai.com/auth'] === 'object'
          ? (jwt['https://api.openai.com/auth'] as Record<string, unknown>)
          : null;
      const profClaim =
        jwt && jwt['https://api.openai.com/profile'] && typeof jwt['https://api.openai.com/profile'] === 'object'
          ? (jwt['https://api.openai.com/profile'] as Record<string, unknown>)
          : null;

      email = String(obj.email || jwt?.email || profClaim?.email || email || '').trim();
      accountId = String(
        tokens?.account_id || obj.account_id || authClaim?.chatgpt_account_id || '',
      ).trim();
      planType =
        planType ||
        normalizePlanBadge(obj.plan_type || authClaim?.chatgpt_plan_type || '');
      const rawExpiry = String(obj.last_refresh || obj.expired || obj.expiry || '').trim();
      if (rawExpiry) {
        expiry = rawExpiry;
      } else if (typeof atJwt?.exp === 'number' && Number.isFinite(atJwt.exp)) {
        expiry = new Date(atJwt.exp * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      }
      subLabel = planType ? `ChatGPT ${planType}` : 'Codex OAuth';
    } else if (provider === 'claude_oauth') {
      const oauth =
        obj.claudeAiOauth && typeof obj.claudeAiOauth === 'object' && !Array.isArray(obj.claudeAiOauth)
          ? (obj.claudeAiOauth as Record<string, unknown>)
          : obj;
      const rawRt = String(oauth.refreshToken || oauth.refresh_token || '').trim();
      const rawAt = String(oauth.accessToken || oauth.access_token || '').trim();
      refreshToken = isRedactedOrEllipsis(rawRt) ? '' : rawRt;
      accessToken = isRedactedOrEllipsis(rawAt) ? '' : rawAt;
      email = String(obj.email || oauth.email || email || '').trim();
      accountId = String(obj.account_uuid || oauth.account_uuid || obj.organization_uuid || '').trim();
      planType =
        planType ||
        normalizePlanBadge(
          oauth.rateLimitTier ||
            oauth.rate_limit_tier ||
            obj.rateLimitTier ||
            obj.rate_limit_tier ||
            oauth.subscriptionType ||
            oauth.subscription_type ||
            obj.subscriptionType ||
            '',
        );
      if (typeof oauth.expiresAt === 'number' && Number.isFinite(oauth.expiresAt) && oauth.expiresAt > 0) {
        const ms = oauth.expiresAt > 1e12 ? oauth.expiresAt : oauth.expiresAt * 1000;
        expiry = new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
      } else {
        expiry = String(obj.expired || obj.expiry || '').trim();
      }
      subLabel = planType ? `Claude ${planType}` : 'Claude OAuth';
    } else if (provider === 'gemini_oauth') {
      const tok =
        obj.token && typeof obj.token === 'object' && !Array.isArray(obj.token)
          ? (obj.token as Record<string, unknown>)
          : null;
      refreshToken = String(obj.refresh_token || tok?.refresh_token || '').trim();
      accessToken = String(obj.access_token || tok?.access_token || '').trim();
      if (isRedactedOrEllipsis(refreshToken)) refreshToken = '';
      if (isRedactedOrEllipsis(accessToken)) accessToken = '';
      email = String(obj.email || email || '').trim();
      accountId = String(obj.project_id || obj._project_id || '').trim();
      expiry = String(obj.expiry || obj.expired || tok?.expiry || '').trim();
      planType = planType || (String(obj.scope || '').includes('cloud-platform') ? 'cloud-platform' : String(obj.type || 'oauth'));
      subLabel = 'Gemini CLI';
    } else {
      const meta =
        obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
          ? (obj.metadata as Record<string, unknown>)
          : null;
      refreshToken = String(obj.refresh_token || obj.refresh || '').trim();
      accessToken = String(obj.access_token || obj.access || '').trim();
      if (isRedactedOrEllipsis(refreshToken)) refreshToken = '';
      if (isRedactedOrEllipsis(accessToken)) accessToken = '';
      email = String(obj.email || meta?.email || email || '').trim();
      accountId = String(meta?.accountID || meta?.orgID || obj.account_id || '').trim();
      planType = planType || String(meta?.orgName || obj.type || '').trim();
      const rawExp = obj.expires;
      if (typeof rawExp === 'number' && Number.isFinite(rawExp) && rawExp > 0) {
        const ms = rawExp > 1e12 ? rawExp : rawExp * 1000;
        expiry = new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
      } else {
        expiry = String(obj.expiry || obj.expired || '').trim();
      }
      const serverHint = String(meta?.server || obj._sub_label || obj.type || '').trim();
      if (/opencode\.ai/i.test(serverHint)) subLabel = 'OpenCode';
      else if (/kimi/i.test(serverHint)) subLabel = 'Kimi Code';
      else subLabel = String(obj._sub_label || 'OAuth 账号');
    }
  } else {
    if (/^sk-ant-ort\d+-/i.test(raw)) {
      refreshToken = raw;
      explicitSource = 'refresh_token';
    } else if (/^sk-ant-oat\d+-/i.test(raw)) {
      accessToken = raw;
      explicitSource = 'access_only';
    } else if (/^rt\.1\./i.test(raw)) {
      refreshToken = raw;
      explicitSource = 'refresh_token';
    }
  }

  const hasRefreshToken = Boolean(refreshToken && !isRedactedOrEllipsis(refreshToken));
  const hasAccessToken = Boolean(accessToken && !isRedactedOrEllipsis(accessToken));
  if (!explicitSource && c.note) {
    const noteFmt = /\bformat=(json|refresh_token|access_only)\b/i.exec(c.note)?.[1]?.toLowerCase();
    if (noteFmt) explicitSource = noteFmt;
  }
  const formatSource: AccountFormatSource =
    explicitSource === 'json' || explicitSource === 'refresh_token' || explicitSource === 'access_only'
      ? explicitSource
      : hasRefreshToken
        ? obj
          ? 'json'
          : 'refresh_token'
        : 'access_only';

  const cleanObj = obj ? stripInternalMeta(obj) : null;
  const compactJson = cleanObj ? JSON.stringify(cleanObj) : raw;
  const prettyJson = cleanObj ? JSON.stringify(cleanObj, null, 2) : raw;
  const valid =
    provider === 'antigravity'
      ? Boolean(email.includes('@') && refreshToken.startsWith('1//0'))
      : Boolean(hasRefreshToken || hasAccessToken);

  const filePrefix =
    provider === 'antigravity'
      ? 'agy'
      : provider === 'codex_oauth'
        ? 'codex'
        : provider === 'claude_oauth'
          ? 'claude'
          : provider === 'gemini_oauth'
            ? 'gemini'
            : 'oauth';
  const fileName = buildAccountFileName(filePrefix, email || accountId || subLabel, c.id);
  const identity = email || (accountId ? `id:${accountId.slice(0, 12)}` : subLabel);
  const displayTitle = `${ACCOUNT_PROVIDER_META[provider].shortLabel}: ${identity}${planType ? ` [${planType}]` : ''}`;

  return {
    provider,
    valid,
    email,
    accountId,
    planType,
    refreshToken,
    accessToken,
    expiry,
    hasRefreshToken,
    formatSource,
    compactJson,
    prettyJson,
    fileName,
    subLabel,
    displayTitle,
  };
}

export function parseAntigravityCredential(c: SupplyCredentialLike): {
  valid: boolean;
  email: string;
  refreshToken: string;
  expiry: string;
  compactJson: string;
  prettyJson: string;
  fileName: string;
} {
  const p = parseAccountCredential(c);
  return {
    valid: p.valid,
    email: p.email,
    refreshToken: p.refreshToken,
    expiry: p.expiry,
    compactJson: p.compactJson,
    prettyJson: p.prettyJson,
    fileName: p.fileName,
  };
}

export function buildAccountStaticTagMeta(c: SupplyCredentialLike): {
  sub_provider: string;
  base_url: string;
  summary: string;
} {
  const p = parseAccountCredential(c);
  const parts = ['待人工测活'];
  if (p.subLabel) parts.push(p.subLabel);
  if (p.email) parts.push(p.email);
  else if (p.accountId) parts.push(`ID:${p.accountId.slice(0, 14)}`);
  parts.push(p.hasRefreshToken ? '含Refresh' : '仅Access');
  const baseUrl =
    p.provider === 'antigravity'
      ? 'https://cloudcode-pa.googleapis.com'
      : p.provider === 'codex_oauth'
        ? 'https://auth.openai.com'
        : p.provider === 'claude_oauth'
          ? 'https://api.anthropic.com'
          : p.provider === 'gemini_oauth'
            ? 'https://oauth2.googleapis.com'
            : '';
  return {
    sub_provider: p.subLabel || ACCOUNT_PROVIDER_META[p.provider].shortLabel,
    base_url: baseUrl,
    summary: parts.join(' · ').slice(0, 72),
  };
}
