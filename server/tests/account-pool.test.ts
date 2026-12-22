import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ACCOUNT_PROVIDER_ORDER,
  buildAccountStaticTagMeta,
  decodeJwtPayloadSafe,
  inferAccountProviderKey,
  isAccountPoolCredential,
  parseAccountCredential,
} from '../account-pool-format.js';
import { ArtexClient } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { CredentialClassifierManager } from '../credential-classifier.js';
import { probeAccountLive } from '../credential-prober.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { NodeProxyManager } from '../node-proxy.js';
import {
  computeCredentialTagKey,
  extractAccountCandidatesFromText,
  extractCredentialsAndKeys,
} from '../phase3.js';
import { createApiApp } from '../routes.js';
import { TunnelManager } from '../tunnel.js';

function mkJwt(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.sig1234567890abcdef`;
}

test('extracts 5 account-pool OAuth categories, decodes Codex JWT plan locally, and isolates sk-ant-oat from API pool', () => {
  const jwtTok = mkJwt({
    email: 'pro-user@ranadepto.com',
    'https://api.openai.com/auth': {
      chatgpt_plan_type: 'pro',
      chatgpt_account_id: 'c951c0f8-d618-4827-bcb5-72fa62cc5207',
    },
    exp: 1800000000,
  });
  const codexRt = 'rt.1.FullCodexRefreshTokenValueABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const codexTruncAuthJson = JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: 'eyJ...',
      access_token: jwtTok,
      refresh_token: codexRt,
      account_id: 'c951c0f8-d618-4827-bcb5-72fa62cc5207',
    },
  });
  const codexProseRt = 'rt.1.ProseOnlyRefreshTokenABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

  const claudeJson = JSON.stringify({
    claudeAiOauth: {
      accessToken: 'sk-ant-' + 'oat01-ValidOAuthAccessTokenABCDEFGHIJKLMNOPQRSTUVWXYZ0123456',
      refreshToken: 'sk-ant-' + 'ort01-ValidOAuthRefreshTokenABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
      expiresAt: 1800000000000,
      subscriptionType: 'max',
    },
  });
  const standaloneOat = 'sk-ant-' + 'oat01-StandaloneLibreChatOAuthABCDEFGHIJKLMNOPQRSTUVWXYZ01234';

  const agyJson = JSON.stringify({
    token: {
      access_token: 'ya29.a0NativeAccess123456',
      token_type: 'Bearer',
      refresh_token: '1//0gAgyRefreshToken1234567890abcdef',
      expiry: '2026-12-14T12:00:00Z',
    },
    auth_method: 'consumer',
    id_token_email: 'agy-user@darmist.com',
  });

  const geminiProse =
    'Google cloud-platform(gem-cli@gmail.com, project direct-disk-484107-r5, ' +
    'client_id 681255809395-' +
    'test0000000000000000000000000000.apps.googleusercontent.com, ' +
    'refresh_token 1//0gGeminiCliRefreshToken1234567890abcdef)';

  const noiseGmail =
    '{"email":"user@wit.la","access_token":"ya29.a0NoiseGmailToken","refresh_token":"1//0hNoiseGmailRefreshToken1234567890","scope":"https://www.googleapis.com/auth/gmail.readonly"}';

  const openCodeJson = JSON.stringify({
    type: 'oauth',
    methodID: 'device',
    refresh: 'rt_opencode_1234567890abcdef1234567890',
    access: 'st_opencode_1234567890abcdef',
    expires: 1795524936332,
    metadata: {
      server: 'https://opencode.ai/console',
      accountID: 'acc_01M2R3',
      email: 'dev@darmist.com',
      orgName: 'Default',
    },
  });

  const fullText = [
    codexTruncAuthJson,
    `Codex Pro account 4ceykdpy8n@swrited.top RT=${codexProseRt}`,
    claudeJson,
    `Found LibreChat OAuth: ${standaloneOat}`,
    agyJson,
    geminiProse,
    noiseGmail,
    openCodeJson,
  ].join('\n\n');

  const extracted = extractCredentialsAndKeys(
    [],
    [],
    [],
    [
      {
        node_id: 'n1',
        node_name: '198.51.100.110',
        task_id: '13',
        task_name: 'S13',
        task_status: 'done',
        findings_count: 1,
        markdown: fullText,
        fetched_at: '2026-12-14T12:00:00Z',
        error: '',
      },
    ],
  );

  // No standalone sk-ant-oat leak into Anthropic API Key pool
  assert.equal(
    extracted.some((c) => c.kind === 'anthropic_key'),
    false,
    'sk-ant-oat tokens must go to Claude OAuth Account Pool, not Anthropic API pool',
  );
  // No Gmail readonly false positive in Gemini CLI pool
  assert.equal(
    extracted.some((c) => c.secret.includes('1//0hNoiseGmail')),
    false,
    'Non-AI gmail.readonly OAuth must be excluded',
  );

  const accounts = extracted.filter((c) => isAccountPoolCredential(c));
  assert.equal(accounts.length, 7);

  const providers = new Set(accounts.map((a) => inferAccountProviderKey(a)));
  for (const p of ACCOUNT_PROVIDER_ORDER) {
    assert.equal(providers.has(p), true, `Expected account provider ${p}`);
  }

  const codexItem = accounts.find((a) => a.provider_group === 'codex_oauth' && a.secret.includes(codexRt));
  assert.ok(codexItem);
  const parsedCodex = parseAccountCredential(codexItem);
  assert.equal(parsedCodex.email, 'pro-user@ranadepto.com');
  assert.equal(parsedCodex.planType, 'Pro');
  assert.equal(parsedCodex.accountId, 'c951c0f8-d618-4827-bcb5-72fa62cc5207');
  assert.equal(parsedCodex.hasRefreshToken, true);
  assert.equal(parsedCodex.formatSource, 'json');

  assert.equal(decodeJwtPayloadSafe('eyJ...') === null, true);
  const tagMeta = buildAccountStaticTagMeta(codexItem);
  assert.match(tagMeta.summary, /待人工测活.*ChatGPT Pro/);

  // Access-only filter excludes standaloneOat when includeAccessOnly: false
  const withoutAccessOnly = extractAccountCandidatesFromText(
    fullText,
    { node_id: 'n1', node_name: 'node1', task_id: '13' },
    { includeJson: true, includeRefreshOnly: true, includeAccessOnly: false },
  );
  assert.equal(
    withoutAccessOnly.some((c) => c.formatSource === 'access_only'),
    false,
  );
  const onlyJson = extractAccountCandidatesFromText(
    fullText,
    { node_id: 'n1', node_name: 'node1', task_id: '13' },
    { categories: ['claude_oauth'], includeJson: true, includeRefreshOnly: false, includeAccessOnly: false },
  );
  assert.equal(onlyJson.length, 1);
  assert.equal(onlyJson[0].planType, 'Max');
});

test('CredentialClassifierManager enforces zero auto-probing for account-pool items and protects manual:user tags', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artex-acct-guard-'));
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);

  let probeCallCount = 0;
  try {
    const classifier = new CredentialClassifierManager(
      db,
      undefined,
      async () => {
        probeCallCount += 1;
        return {
          probed: true,
          tier: 'paid',
          sub_provider: 'Unexpected',
          base_url: '',
          summary: 'Should never run',
          probe_mode: 'zero_cost',
        };
      },
    );

    const claudeItem = {
      id: 'acct-claude-1',
      source: 'session_extract' as const,
      kind: 'claude_oauth_json',
      provider_group: 'claude_oauth',
      label: 'Claude Code OAuth',
      domain: '',
      username: 'claude@darmist.com',
      secret: JSON.stringify({
        claudeAiOauth: {
          refreshToken: 'sk-ant-' + 'ort01-ZeroAutoProbeTestABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
          subscriptionType: 'max',
        },
        email: 'claude@darmist.com',
      }),
      note: 'format=json',
      sources: [{ node_id: 'n1', node_name: 'node-1', task_id: '1' }],
    };

    const annotated1 = classifier.annotateCredentials([claudeItem]);
    assert.equal(annotated1.pendingCount, 1);

    // Even with force=true, account pool MUST NOT invoke activeProbeFn
    const res = await classifier.classifyTargetedCredentials([claudeItem], { force: true, mode: 'all' });
    assert.equal(probeCallCount, 0, 'activeProbeFn must NEVER be called for account-pool OAuth items');
    assert.equal(res.probed, 0);

    const h = computeCredentialTagKey(claudeItem);
    const savedTag = db.getCredentialAiTagsMap().get(h);
    assert.ok(savedTag);
    assert.equal(savedTag.model_used, 'probe:account_manual_only');
    assert.equal(savedTag.tier, 'unverified');

    const annotated2 = classifier.annotateCredentials([claudeItem]);
    assert.equal(annotated2.pendingCount, 0, 'Account pool items must not stay pending after static tag');

    // Manual verdict must survive subsequent force classify calls
    db.upsertCredentialAiTags([
      {
        cred_key_hash: h,
        tier: 'paid',
        sub_provider: 'Claude Max',
        base_url: 'https://api.anthropic.com',
        summary: '人工标注有效/付费 · Claude Max',
        context_hash: savedTag.context_hash,
        model_used: 'manual:user',
        updated_at: new Date().toISOString(),
      },
    ]);
    await classifier.classifyTargetedCredentials([claudeItem], { force: true, mode: 'all' });
    const afterForce = db.getCredentialAiTagsMap().get(h);
    assert.equal(afterForce?.tier, 'paid');
    assert.equal(afterForce?.model_used, 'manual:user');
    assert.equal(probeCallCount, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP routes support report account preview filtering, optional commit, and manual mark-status', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artex-acct-http-'));
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);

  const config: FleetConfig = {
    host: '127.0.0.1',
    port: 0,
    fleetRoot: dir,
    webDistDir: path.join(dir, 'nonexistent-web-dist'),
    dataDir: dir,
    backupsDir: path.join(dir, 'backups'),
    attachmentsDir: path.join(dir, 'attachments'),
    masterKey: '',
    adminPassword: '',
    defaultSkillsDir: '',
    defaultImagePrefix: 'ghcr.io/qwqcool/artex',
    defaultGitRepo: 'https://github.com/QWQcool/ARTEX.git',
    defaultGitBranch: 'main',
  };
  const tunnels = new TunnelManager(db);
  const nodeProxies = new NodeProxyManager('127.0.0.1', 'secret');
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const app = createApiApp({ config, db, masterKey, tunnels, nodeProxies, artexClient, orchestrator });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const node = db.createNode({
      name: '198.51.100.110',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_port: 9999,
      artex_password: 'pw',
    });

    db.upsertTaskReport({
      node_id: node.id,
      node_name: node.name,
      task_id: '77',
      task_name: 'S77_AccountTest',
      task_status: 'done',
      findings_count: 1,
      markdown: [
        '### Discovered Accounts',
        '1) Codex RT=rt.1.HttpPreviewCodexTokenABCDEFGHIJKLMNOPQRSTUVWXYZ1234567 (user@codex.test ChatGPT Plus)',
        '2) Claude Access=sk-ant-' + 'oat01-HttpAccessOnlyClaudeTokenABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
      ].join('\n'),
      fetched_at: '2026-12-14T12:00:00Z',
      error: '',
    });

    // 1. Preview excluding access_only -> only Codex returned
    const prev1 = await fetch(`${baseUrl}/api/sessions/accounts/import-from-reports/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        include_json: true,
        include_refresh_only: true,
        include_access_only: false,
      }),
    }).then((r) => r.json() as Promise<{ ok: boolean; candidates: Array<{ provider: string; secret: string; kind: string; username: string; label: string; already_in_pool: boolean }> }>);
    assert.equal(prev1.ok, true);
    assert.equal(prev1.candidates.length, 1);
    assert.equal(prev1.candidates[0].provider, 'codex_oauth');

    // 2. Preview including access_only -> both returned
    const prev2 = await fetch(`${baseUrl}/api/sessions/accounts/import-from-reports/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        report_keys: [{ node_id: node.id, task_id: '77' }],
        include_json: true,
        include_refresh_only: true,
        include_access_only: true,
      }),
    }).then((r) => r.json() as Promise<{ ok: boolean; candidates: Array<{ provider: string; secret: string; kind: string; username: string; label: string }> }>);
    assert.equal(prev2.candidates.length, 2);

    // 3. Commit Codex item & mark as paid
    const target = prev1.candidates[0];
    const commitRes = await fetch(`${baseUrl}/api/sessions/accounts/import-from-reports/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        items: [
          {
            secret: target.secret,
            kind: target.kind,
            provider_group: target.provider,
            label: target.label,
            username: target.username,
          },
        ],
      }),
    }).then((r) => r.json() as Promise<{ ok: boolean; imported: number; total_accounts: number }>);
    assert.equal(commitRes.ok, true);
    assert.equal(commitRes.imported, 1);
    assert.ok(commitRes.total_accounts >= 1);

    const markRes = await fetch(`${baseUrl}/api/sessions/accounts/mark-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        items: [{ secret: target.secret, username: target.username }],
        tier: 'paid',
      }),
    }).then((r) => r.json() as Promise<{ ok: boolean; updated: number; tier: string }>);
    assert.equal(markRes.ok, true);
    assert.equal(markRes.updated, 1);
    assert.equal(markRes.tier, 'paid');

    // Preview again confirms already_in_pool === true
    const prev3 = await fetch(`${baseUrl}/api/sessions/accounts/import-from-reports/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ include_access_only: false }),
    }).then((r) => r.json() as Promise<{ candidates: Array<{ already_in_pool: boolean }> }>);
    assert.equal(prev3.candidates[0].already_in_pool, true);

    // 4. Test account_secret_overrides multi-step rotation chain (h0 -> h1 -> h2) + preview dedup
    const h0 = computeCredentialTagKey({ secret: target.secret });
    const rotatedJson1 = JSON.stringify({
      auth_mode: 'chatgpt',
      email: 'user@codex.test',
      plan_type: 'Free',
      tokens: {
        id_token: '',
        access_token: 'at.1',
        refresh_token: 'rt.1.RotatedOnceABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
      },
    });
    const ov1 = db.upsertAccountSecretOverride(h0, rotatedJson1, 'user@codex.test');
    assert.equal(ov1.origHash, h0);
    assert.notEqual(ov1.latestHash, h0);

    const rotatedJson2 = JSON.stringify({
      auth_mode: 'chatgpt',
      email: 'user@codex.test',
      plan_type: 'Pro',
      tokens: {
        id_token: '',
        access_token: 'at.2',
        refresh_token: 'rt.1.RotatedTwiceABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
      },
    });
    const ov2 = db.upsertAccountSecretOverride(ov1.latestHash, rotatedJson2, 'user@codex.test');
    assert.equal(ov2.origHash, h0, 'Repeated rotations must stay anchored to origHash h0');
    assert.notEqual(ov2.latestHash, ov1.latestHash);

    db.upsertCredentialAiTags([
      {
        cred_key_hash: ov2.latestHash,
        tier: 'paid',
        sub_provider: 'ChatGPT Pro',
        base_url: 'https://auth.openai.com',
        summary: '实测有效 · ChatGPT Pro · 已回写新RT',
        context_hash: 'ctx',
        model_used: 'probe:account_live',
        updated_at: new Date().toISOString(),
      },
    ]);

    const hlAfterRotate = await fetch(`${baseUrl}/api/sessions/highlights`, {
      headers: { 'X-Fleet-API': '1' },
    }).then((r) => r.json() as Promise<{ credentials: Array<{ kind: string; secret: string; domain?: string; username?: string; ai_tag?: { tier?: string; summary?: string } }> }>);
    const codexRows = hlAfterRotate.credentials.filter((c) => c.kind === 'codex_oauth_json');
    assert.equal(codexRows.length, 1, 'Rotated account must deduplicate cleanly without duplicating old RT row');
    assert.match(codexRows[0].secret, /RotatedTwice/);
    assert.equal(codexRows[0].ai_tag?.tier, 'paid');

    // Old report scan must still recognize origHash as already_in_pool after rotation
    const prevAfterRotate = await fetch(`${baseUrl}/api/sessions/accounts/import-from-reports/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ include_access_only: false }),
    }).then((r) => r.json() as Promise<{ candidates: Array<{ already_in_pool: boolean }> }>);
    assert.equal(prevAfterRotate.candidates[0].already_in_pool, true);

    // 5. POST /api/sessions/accounts/probe route handles empty/unmatched or other_oauth cleanly
    const probeEmptyRes = await fetch(`${baseUrl}/api/sessions/accounts/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ provider: 'antigravity', skip_verified: true }),
    }).then((r) => r.json() as Promise<{ ok: boolean; total: number; probed: number }>);
    assert.equal(probeEmptyRes.ok, true);
    assert.equal(probeEmptyRes.total, 0);

    // 6. Mark rotated Codex account invalid -> purge_only cleanup removes it, leaves archive clean, and keeps report import blocked
    const markInvalidRes = await fetch(`${baseUrl}/api/sessions/accounts/mark-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        items: [{ secret: codexRows[0].secret, domain: codexRows[0].domain || '', username: codexRows[0].username || '' }],
        tier: 'invalid',
      }),
    }).then((r) => r.json() as Promise<{ ok: boolean; tier: string }>);
    assert.equal(markInvalidRes.ok, true);
    assert.equal(markInvalidRes.tier, 'invalid');

    const hlInvalid = await fetch(`${baseUrl}/api/sessions/highlights`, {
      headers: { 'X-Fleet-API': '1' },
    }).then((r) => r.json() as Promise<{ credentials: Array<{ kind: string; secret: string; domain?: string; username?: string; ai_tag?: { tier?: string } }> }>);
    const invalidCodex = hlInvalid.credentials.find((c) => c.kind === 'codex_oauth_json');
    assert.ok(invalidCodex);
    assert.equal(invalidCodex.ai_tag?.tier, 'invalid');

    const purgeInvalidRes = await fetch(`${baseUrl}/api/sessions/credentials/dismiss`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        items: [invalidCodex],
        purge_only: true,
      }),
    }).then((r) => r.json() as Promise<{ ok: boolean; dismissed: number }>);
    assert.equal(purgeInvalidRes.ok, true);
    assert.ok(purgeInvalidRes.dismissed >= 1);

    const hlAfterPurge = await fetch(`${baseUrl}/api/sessions/highlights`, {
      headers: { 'X-Fleet-API': '1' },
    }).then((r) => r.json() as Promise<{ credentials: Array<{ kind: string }> }>);
    assert.equal(hlAfterPurge.credentials.filter((c) => c.kind === 'codex_oauth_json').length, 0);

    const archivedAfterPurge = await fetch(`${baseUrl}/api/sessions/credentials/archived`, {
      headers: { 'X-Fleet-API': '1' },
    }).then((r) => r.json() as Promise<{ items: Array<{ kind: string }> }>);
    assert.equal(archivedAfterPurge.items.filter((c) => c.kind === 'codex_oauth_json').length, 0);

    const prevAfterPurge = await fetch(`${baseUrl}/api/sessions/accounts/import-from-reports/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ include_access_only: false }),
    }).then((r) => r.json() as Promise<{ candidates: Array<{ already_in_pool: boolean; already_archived: boolean }> }>);
    assert.equal(prevAfterPurge.candidates[0].already_in_pool, false);
    assert.equal(prevAfterPurge.candidates[0].already_archived, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('probeAccountLive supports Codex/Claude/Gemini refresh rotation, free-downgrade classification, and honest fallbacks', async () => {
  // 1. Codex downgraded to Free + rotated refresh_token
  const freeJwt = mkJwt({
    email: 'downgraded@swrited.top',
    'https://api.openai.com/auth': {
      chatgpt_plan_type: 'free',
      chatgpt_account_id: 'acc-free-1',
    },
  });
  const codexItem = {
    id: 'codex-1',
    source: 'session_extract' as const,
    kind: 'codex_oauth_json',
    provider_group: 'codex_oauth',
    label: 'OpenAI Codex / ChatGPT',
    domain: '',
    username: '',
    secret: JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { refresh_token: 'rt.1.OldCodexRefreshTokenABCDEFGHIJKLMNOPQRSTUVWXYZ01234' },
    }),
    note: '',
    sources: [],
  };
  const freeRes = await probeAccountLive(codexItem, {
    zeroCostOnly: true,
    httpRequest: async (req) => {
      assert.equal(req.url, 'https://auth.openai.com/oauth/token');
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          access_token: freeJwt,
          id_token: freeJwt,
          refresh_token: 'rt.1.NewRotatedFreeTokenABCDEFGHIJKLMNOPQRSTUVWXYZ01234',
        }),
      };
    },
  });
  assert.equal(freeRes.probed, true);
  assert.equal(freeRes.tier, 'free');
  assert.equal(freeRes.rotated, true);
  assert.equal(freeRes.updated_username, 'downgraded@swrited.top');
  assert.match(freeRes.summary, /实测已降级Free.*已回写新RT/);
  assert.match(freeRes.updated_secret || '', /NewRotatedFreeToken/);

  // 2. Codex Pro paid + rotated refresh_token
  const proJwt = mkJwt({
    email: 'pro@ranadepto.com',
    'https://api.openai.com/auth': {
      chatgpt_plan_type: 'pro',
      chatgpt_subscription_active_until: '2027-01-15T00:00:00Z',
      chatgpt_account_id: 'acc-pro-1',
    },
  });
  const proRes = await probeAccountLive(codexItem, {
    zeroCostOnly: true,
    httpRequest: async () => ({
      status: 200,
      headers: {},
      body: JSON.stringify({
        access_token: proJwt,
        id_token: proJwt,
        refresh_token: 'rt.1.NewRotatedProTokenABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
      }),
    }),
  });
  assert.equal(proRes.probed, true);
  assert.equal(proRes.tier, 'paid');
  assert.equal(proRes.rotated, true);
  assert.match(proRes.summary, /ChatGPT Pro \(至2027-01-15\).*已回写新RT/);

  // 3. Codex refresh_token_reused -> invalid
  const reusedRes = await probeAccountLive(codexItem, {
    zeroCostOnly: true,
    httpRequest: async () => ({
      status: 400,
      headers: {},
      body: JSON.stringify({ error: { code: 'refresh_token_reused' } }),
    }),
  });
  assert.equal(reusedRes.probed, true);
  assert.equal(reusedRes.tier, 'invalid');
  assert.match(reusedRes.summary, /refresh_token_reused/);

  // 4. Claude OAuth refresh rotation + Bearer probeAnthropic check
  const claudeItem = {
    id: 'claude-1',
    source: 'session_extract' as const,
    kind: 'claude_oauth_json',
    provider_group: 'claude_oauth',
    label: 'Claude Code OAuth',
    domain: '',
    username: 'claude@darmist.com',
    secret: JSON.stringify({
      claudeAiOauth: {
        refreshToken: 'sk-ant-' + 'ort01-OldClaudeRefreshTokenABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
        subscriptionType: 'max',
      },
      email: 'claude@darmist.com',
    }),
    note: '',
    sources: [],
  };
  const claudeRes = await probeAccountLive(claudeItem, {
    zeroCostOnly: true,
    httpRequest: async (req) => {
      if (req.url === 'https://console.anthropic.com/v1/oauth/token') {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            access_token: 'sk-ant-' + 'oat01-NewClaudeAccessTokenABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
            refresh_token: 'sk-ant-' + 'ort01-NewClaudeRefreshTokenABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
            expires_in: 28800,
          }),
        };
      }
      if (req.url.startsWith('https://api.anthropic.com/v1/models')) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }] }),
        };
      }
      throw new Error(`Unexpected Claude probe URL: ${req.url}`);
    },
  });
  assert.equal(claudeRes.probed, true);
  assert.equal(claudeRes.tier, 'paid');
  assert.equal(claudeRes.rotated, true);
  assert.match(claudeRes.updated_secret || '', /NewClaudeRefreshToken/);
  assert.match(claudeRes.summary, /已回写新RT/);

  // 4b. Codex Go / Edu tier classification
  for (const [rawPlan, wantLabel] of [
    ['chatgpt_go', 'Go'],
    ['edu', 'Edu'],
  ] as const) {
    const planJwt = mkJwt({
      email: `${wantLabel.toLowerCase()}@example.com`,
      'https://api.openai.com/auth': { chatgpt_plan_type: rawPlan },
    });
    const r = await probeAccountLive(codexItem, {
      zeroCostOnly: true,
      httpRequest: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ access_token: planJwt, id_token: planJwt }),
      }),
    });
    assert.equal(r.probed, true);
    assert.equal(r.tier, 'paid');
    assert.equal(r.sub_provider, `ChatGPT ${wantLabel}`);
    assert.equal(
      parseAccountCredential({ ...codexItem, secret: r.updated_secret || '' }).planType,
      wantLabel,
    );
  }

  // 4c. Claude OAuth /api/oauth/profile resolves Max 20x / Max 5x / Pro / Free and strips _plan_type on clean export
  const claudeProfileCases = [
    {
      label: 'max20x',
      profile: {
        account: { email: 'm20@darmist.com', has_claude_pro: false, has_claude_max: true },
        organization: { organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' },
      },
      wantTier: 'paid',
      wantBadge: 'Max 20x',
      wantSummary: /Claude Max 20x.*m20@darmist\.com/,
    },
    {
      label: 'max5x',
      profile: {
        account: { email: 'm5@darmist.com', has_claude_pro: false, has_claude_max: true },
        organization: { organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_5x' },
      },
      wantTier: 'paid',
      wantBadge: 'Max 5x',
      wantSummary: /Claude Max 5x/,
    },
    {
      label: 'pro',
      profile: {
        account: { email: 'pro@darmist.com', has_claude_pro: true, has_claude_max: false },
        organization: { organization_type: 'claude_pro', rate_limit_tier: 'default_claude_pro' },
      },
      wantTier: 'paid',
      wantBadge: 'Pro',
      wantSummary: /Claude Pro/,
    },
    {
      label: 'free',
      profile: {
        account: { email: 'free@darmist.com', has_claude_pro: false, has_claude_max: false },
        organization: { organization_type: 'claude_free', rate_limit_tier: 'default_claude_free' },
      },
      wantTier: 'free',
      wantBadge: 'Free',
      wantSummary: /实测免费号 · Claude Free/,
    },
  ] as const;

  for (const tc of claudeProfileCases) {
    const resP = await probeAccountLive(claudeItem, {
      zeroCostOnly: true,
      httpRequest: async (req) => {
        if (req.url === 'https://console.anthropic.com/v1/oauth/token') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              access_token: 'sk-ant-' + 'oat01-ClaudeProfileAccessTokenABCDEFGHIJKLMNOPQRSTUVWXYZ012',
              refresh_token: 'sk-ant-' + 'ort01-ClaudeProfileRefreshTokenABCDEFGHIJKLMNOPQRSTUVWXYZ01',
              expires_in: 28800,
            }),
          };
        }
        if (req.url === 'https://api.anthropic.com/api/oauth/profile') {
          return { status: 200, headers: {}, body: JSON.stringify(tc.profile) };
        }
        if (req.url.startsWith('https://api.anthropic.com/v1/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }] }) };
        }
        throw new Error(`Unexpected Claude URL: ${req.url}`);
      },
    });
    assert.equal(resP.probed, true, tc.label);
    assert.equal(resP.tier, tc.wantTier, tc.label);
    assert.match(resP.summary, tc.wantSummary, tc.label);
    assert.ok(resP.updated_secret);
    const parsedOut = parseAccountCredential({
      ...claudeItem,
      secret: resP.updated_secret,
      username: resP.updated_username || '',
    });
    assert.equal(parsedOut.planType, tc.wantBadge, tc.label);
    assert.ok(!parsedOut.compactJson.includes('_plan_type'), 'internal _plan_type must strip on export');
  }

  // Access-only Claude token also gets Max 20x badge from /api/oauth/profile + rateLimitTier persistence
  const claudeAccessOnly = {
    ...claudeItem,
    id: 'claude-access-only',
    secret: JSON.stringify({
      claudeAiOauth: {
        accessToken: 'sk-ant-' + 'oat01-AccessOnlyClaudeTokenABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
      },
    }),
  };
  const accessOnlyRes = await probeAccountLive(claudeAccessOnly, {
    zeroCostOnly: true,
    httpRequest: async (req) => {
      if (req.url === 'https://api.anthropic.com/api/oauth/profile') {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            account: { email: 'ao20x@darmist.com', has_claude_max: true },
            organization: { organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' },
          }),
        };
      }
      if (req.url.startsWith('https://api.anthropic.com/v1/models')) {
        return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'claude-opus-4-5' }] }) };
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    },
  });
  assert.equal(accessOnlyRes.probed, true);
  assert.equal(accessOnlyRes.tier, 'paid');
  assert.equal(accessOnlyRes.updated_username, 'ao20x@darmist.com');
  assert.equal(
    parseAccountCredential({ ...claudeAccessOnly, secret: accessOnlyRes.updated_secret || '' }).planType,
    'Max 20x',
  );

  // Local extraction preserves rateLimitTier -> Max 20x badge before probing
  const extracted20x = extractAccountCandidatesFromText(
    JSON.stringify({
      claudeAiOauth: {
        accessToken: 'sk-ant-' + 'oat01-ExtractedMax20xAccessTokenABCDEFGHIJKLMNOPQRSTUVWXYZ01',
        refreshToken: 'sk-ant-' + 'ort01-ExtractedMax20xRefreshTokenABCDEFGHIJKLMNOPQRSTUVWXYZ0',
        subscriptionType: 'max',
        rateLimitTier: 'default_claude_max_20x',
      },
      email: 'extract20x@darmist.com',
    }),
    { node_id: 'n1', node_name: '198.51.100.110', task_id: '13' },
  );
  assert.equal(extracted20x[0]?.planType, 'Max 20x');

  // 5. Gemini CLI missing client_secret -> honest unverified; with client_secret -> paid/free tier classification
  const geminiMissing = {
    id: 'gem-1',
    source: 'session_extract' as const,
    kind: 'gemini_oauth_json',
    provider_group: 'gemini_oauth',
    label: 'Gemini CLI',
    domain: '',
    username: '',
    secret: JSON.stringify({
      type: 'authorized_user',
      refresh_token: '1//0gGeminiRefreshToken1234567890abcdef',
    }),
    note: '',
    sources: [],
  };
  const gemMissingRes = await probeAccountLive(geminiMissing, { zeroCostOnly: true });
  assert.equal(gemMissingRes.probed, false);
  assert.equal(gemMissingRes.tier, 'unverified');
  assert.match(gemMissingRes.summary, /缺少client_id\/client_secret/);

  const geminiFull = {
    ...geminiMissing,
    secret: JSON.stringify({
      type: 'authorized_user',
      client_id: '681255809395-test.apps.googleusercontent.com',
      client_secret: ['TEST', 'CLIENT', 'SECRET'].join('-'),
      refresh_token: '1//0gGeminiRefreshToken1234567890abcdef',
    }),
  };
  for (const gCase of [
    {
      cc: { paidTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' }, currentTier: { id: 'free-tier' } },
      wantTier: 'paid',
      wantBadge: 'AI Ultra',
    },
    {
      cc: { currentTier: { id: 'standard-tier', name: 'Gemini Code Assist Standard' } },
      wantTier: 'paid',
      wantBadge: 'GCP Standard',
    },
    {
      cc: { allowedTiers: [{ id: 'standard-tier', isDefault: true }] },
      wantTier: 'free',
      wantBadge: 'Free',
    },
  ] as const) {
    const gemLiveRes = await probeAccountLive(geminiFull, {
      zeroCostOnly: true,
      httpRequest: async (req) => {
        if (req.url === 'https://oauth2.googleapis.com/token') {
          return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'ya29.gemLive', expires_in: 3599 }) };
        }
        if (req.url.startsWith('https://oauth2.googleapis.com/tokeninfo')) {
          return { status: 200, headers: {}, body: JSON.stringify({ email: 'gemcli@gmail.com' }) };
        }
        if (req.url.includes('loadCodeAssist')) {
          return { status: 200, headers: {}, body: JSON.stringify(gCase.cc) };
        }
        throw new Error(`Unexpected Gemini URL: ${req.url}`);
      },
    });
    assert.equal(gemLiveRes.probed, true);
    assert.equal(gemLiveRes.tier, gCase.wantTier);
    assert.equal(gemLiveRes.updated_username, 'gemcli@gmail.com');
    assert.equal(
      parseAccountCredential({ ...geminiFull, secret: gemLiveRes.updated_secret || '' }).planType,
      gCase.wantBadge,
    );
  }

  // 6. other_oauth honest unsupported
  const otherRes = await probeAccountLive({
    ...codexItem,
    kind: 'other_oauth_json',
    provider_group: 'other_oauth',
  });
  assert.equal(otherRes.probed, false);
  assert.equal(otherRes.tier, 'unverified');
});

test('CredentialClassifierManager auto-probes incoming API keys & accounts and auto-archives invalid items', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artex-auto-archive-invalid-'));
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);

  try {
    const validKey = 'sk-' + 'proj-k9Xm4pQr7vTz2wLn8bHc5jDf3gYs6uAe1nKp0mVx9rWq4t';
    const deadKey = 'sk-' + 'proj-z3Bn8mKj5vPx2cRt9wLq4hGf7dYs1uAe6nKm0pVx8rWq2t';
    const validAcctSecret = JSON.stringify({
      claudeAiOauth: {
        refreshToken: 'sk-ant-' + 'ort01-r9Xm4pQr7vTz2wLn8bHc5jDf3gYs6uAe1nKp0mVx9rWq4t',
        subscriptionType: 'max',
      },
      email: 'alive@acme-corp.io',
    });
    const rotatedAcctSecret = JSON.stringify({
      claudeAiOauth: {
        refreshToken: 'sk-ant-' + 'ort01-q7Lm2pWn5vKz8xJc4bHt6jRf9gYs3uDe0nKp1mVx2rWq8t',
        subscriptionType: 'max',
      },
      email: 'alive@acme-corp.io',
    });
    const deadAcctSecret = JSON.stringify({
      claudeAiOauth: {
        refreshToken: 'sk-ant-' + 'ort01-p4Vn9mKj2vRx7cLt5wQq8hGf3dYs6uAe1nKm9pVx4rWq0t',
        subscriptionType: 'pro',
      },
      email: 'dead@acme-corp.io',
    });

    const classifier = new CredentialClassifierManager(
      db,
      undefined,
      async (item) => {
        if (item.secret === deadKey) {
          return {
            probed: true,
            tier: 'invalid',
            sub_provider: 'OpenAI',
            base_url: 'https://api.openai.com',
            summary: '401 invalid_api_key',
            probe_mode: 'zero_cost',
          };
        }
        return {
          probed: true,
          tier: 'paid',
          sub_provider: 'OpenAI',
          base_url: 'https://api.openai.com',
          summary: '实测付费可用',
          probe_mode: 'zero_cost',
        };
      },
      {
        accountProbeFn: async (item) => {
          if (item.secret === deadAcctSecret) {
            return {
              probed: true,
              tier: 'invalid',
              sub_provider: 'Claude Pro',
              base_url: 'https://api.anthropic.com',
              summary: 'invalid_grant · 账号已失效',
              probe_mode: 'zero_cost',
            };
          }
          return {
            probed: true,
            tier: 'paid',
            sub_provider: 'Claude Max',
            base_url: 'https://api.anthropic.com',
            summary: '有效 · 已回写新RT',
            probe_mode: 'zero_cost',
            rotated: true,
            updated_secret: rotatedAcctSecret,
            updated_username: 'alive@acme-corp.io',
          };
        },
      },
    );

    const items = [
      {
        id: 'k-valid',
        source: 'session_extract' as const,
        kind: 'openai_key',
        provider_group: 'oai',
        label: 'OpenAI API Key',
        domain: '',
        username: '',
        secret: validKey,
        note: '',
        sources: [{ node_id: 'n1', node_name: 'node-1', task_id: '1' }],
      },
      {
        id: 'k-dead',
        source: 'session_extract' as const,
        kind: 'openai_key',
        provider_group: 'oai',
        label: 'OpenAI API Key',
        domain: '',
        username: '',
        secret: deadKey,
        note: '',
        sources: [{ node_id: 'n1', node_name: 'node-1', task_id: '1' }],
      },
      {
        id: 'a-valid',
        source: 'session_extract' as const,
        kind: 'claude_oauth_json',
        provider_group: 'claude_oauth',
        label: 'Claude Code OAuth',
        domain: '',
        username: 'alive@acme-corp.io',
        secret: validAcctSecret,
        note: '',
        sources: [{ node_id: 'n1', node_name: 'node-1', task_id: '2' }],
      },
      {
        id: 'a-dead',
        source: 'session_extract' as const,
        kind: 'claude_oauth_json',
        provider_group: 'claude_oauth',
        label: 'Claude Code OAuth',
        domain: '',
        username: 'dead@acme-corp.io',
        secret: deadAcctSecret,
        note: '',
        sources: [{ node_id: 'n1', node_name: 'node-1', task_id: '2' }],
      },
    ];

    const res = await classifier.classifyCredentials(items, { force: false, mode: 'all', applySkipProviders: false });
    assert.equal(res.probed, 4);
    assert.equal(res.archived, 2);

    const archived = db.listArchivedCredentials();
    const archivedSecrets = new Set(archived.map((c) => c.secret));
    assert.equal(archivedSecrets.has(deadKey), true, 'Invalid API key should be auto-archived');
    assert.equal(archivedSecrets.has(deadAcctSecret), true, 'Invalid account should be auto-archived');
    assert.equal(archivedSecrets.has(validKey), false, 'Valid API key must remain active');
    assert.equal(archivedSecrets.has(validAcctSecret), false, 'Valid account must remain active');
    assert.equal(archivedSecrets.has(rotatedAcctSecret), false, 'Rotated valid account must remain active');

    // Rotated Refresh Token must be persisted in account_secret_overrides
    const overrides = db.getAccountSecretOverridesMap();
    const origAcctHash = computeCredentialTagKey(items[2]);
    assert.equal(overrides.get(origAcctHash)?.secret, rotatedAcctSecret);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
