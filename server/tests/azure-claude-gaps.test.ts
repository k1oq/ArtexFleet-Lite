import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CredentialClassifierManager } from '../credential-classifier.js';
import { inferSupplyProviderKey } from '../credential-supply-format.js';
import { FleetDB } from '../db.js';
import { probeCredentialLive, type ProbeHttpResponse } from '../credential-prober.js';
import { computeCredentialTagKey, extractCredentialsAndKeys } from '../phase3.js';
import type { AggregatedCredentialItem } from '../types.js';

function mkHex(seed: string): string {
  return crypto.createHash('md5').update(seed).digest('hex');
}

function mockResp(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): ProbeHttpResponse {
  return {
    status,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers,
  };
}

function makeCred(overrides: Partial<AggregatedCredentialItem> = {}): AggregatedCredentialItem {
  return {
    id: overrides.id || 'az-gap-cred',
    source: 'session_extract',
    kind: 'azure_openai_key',
    provider_group: 'azure',
    label: 'Azure OpenAI Key',
    domain: '',
    username: '',
    secret: '',
    note: '',
    sources: [{ node_id: 'n1', node_name: 'n1', task_id: '10' }],
    ...overrides,
  };
}

test('Gap 3 & 4: extractCredentialsAndKeys extracts AZURE_CLAUDE_API_KEY, ANTHROPIC_FOUNDRY_RESOURCE, and dict_of_arrays artex-creds', () => {
  const keyClaudeEnv = mkHex('gap3-az-claude-env');
  const keyFoundryEnv = mkHex('gap3-foundry-env');
  const keyResEnv = mkHex('gap3-foundry-res-env');
  const keyBucketClaude = mkHex('gap4-bucket-az-claude');
  const keyBucketOai = mkHex('gap4-bucket-az-oai');
  const skOpenAi = 'sk-' + 'proj-BucketMixedReal9aB2cD4eF6gH8jK0mN3pQ5rS7tU9vW1xY3z';

  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  const bucketBlock = {
    aws: [{ access_key_id: 'AK' + 'IAIOSFODNN7REAL99Z', found: false }],
    azure_oai: [
      {
        endpoint: 'https://bucket-oai.openai.azure.com',
        api_key: keyBucketOai,
        api_version: '2025-01-04-preview',
        deployments: 'gpt-6.3-astra',
        status: 'paid',
      },
    ],
    azure_claude: [
      {
        endpoint: 'https://bucket-claude.services.ai.azure.com',
        api_key: keyBucketClaude,
        deployments: ['claude-fable-5-2', 'claude-sonnet-4-5'],
        status: 'paid',
      },
    ],
    openai: skOpenAi,
    vertex: {
      type: 'service_account',
      project_id: 'bucket-sa-proj-123',
      private_key_id: mkHex('bucket-pkid'),
      private_key: privateKey,
      client_email: 'runner@bucket-sa-proj-123.iam.gserviceaccount.com',
      token_uri: 'https://oauth2.googleapis.com/token',
    },
  };

  const extracted = extractCredentialsAndKeys(
    [],
    [
      {
        node_id: 'n1',
        node_name: 'node-1',
        task_id: '42',
        session_key: 'main',
        intent_id: '',
        worker: 'main',
        main_seg: 0,
        seq: 1,
        ts: '2026-12-18T10:00:00Z',
        kind: 'result',
        tool: '',
        summary: 'azure claude env & bucket dump',
        detail: [
          `AZURE_ENDPOINT=https://claude-env-host.services.ai.azure.com`,
          `AZURE_CLAUDE_API_KEY=${keyClaudeEnv}`,
          '',
          `FOUNDRY_BASE=https://foundry-anth-host.services.ai.azure.com`,
          `ANTHROPIC_FOUNDRY_API_KEY=${keyFoundryEnv}`,
          '',
          `ANTHROPIC_FOUNDRY_RESOURCE=res-only-foundry-99`,
          `AZURE_AI_API_KEY=${keyResEnv}`,
          '',
          '```artex-creds',
          JSON.stringify(bucketBlock, null, 2),
          '```',
        ].join('\n'),
        is_error: false,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: '2026-12-18T10:00:00Z',
      },
    ],
    [],
    [],
  );

  // 1. Env var regex fix routes bare .services.ai.azure.com to /anthropic/v1/messages when CLAUDE/FOUNDRY var used
  const envClaude = extracted.find((c) => c.secret.includes(keyClaudeEnv));
  assert.ok(envClaude, 'Must extract AZURE_CLAUDE_API_KEY');
  assert.equal(envClaude.secret, `https://claude-env-host.services.ai.azure.com/anthropic/v1/messages|${keyClaudeEnv}|v1`);
  assert.equal(inferSupplyProviderKey(envClaude), 'azure_claude');

  const envFoundry = extracted.find((c) => c.secret.includes(keyFoundryEnv));
  assert.ok(envFoundry, 'Must extract ANTHROPIC_FOUNDRY_API_KEY');
  assert.equal(envFoundry.secret, `https://foundry-anth-host.services.ai.azure.com/anthropic/v1/messages|${keyFoundryEnv}|v1`);
  assert.equal(inferSupplyProviderKey(envFoundry), 'azure_claude');

  // 2. Stage C1b ANTHROPIC_FOUNDRY_RESOURCE without explicit URL
  const resOnly = extracted.find((c) => c.secret.includes(keyResEnv));
  assert.ok(resOnly, 'Must extract ANTHROPIC_FOUNDRY_RESOURCE + AZURE_AI_API_KEY');
  assert.equal(resOnly.secret, `https://res-only-foundry-99.services.ai.azure.com/anthropic/v1/messages|${keyResEnv}|v1`);
  assert.equal(inferSupplyProviderKey(resOnly), 'azure_claude');

  // 3. dict_of_arrays artex-creds parsing
  const bucketAzureClaude = extracted.find((c) => c.secret.includes(keyBucketClaude));
  assert.ok(bucketAzureClaude, 'Must extract azure_claude array item from dict_of_arrays artex-creds');
  assert.equal(bucketAzureClaude.secret, `https://bucket-claude.services.ai.azure.com/anthropic/v1/messages|${keyBucketClaude}|v1`);
  assert.equal(inferSupplyProviderKey(bucketAzureClaude), 'azure_claude');

  const bucketAzureOai = extracted.find((c) => c.secret.includes(keyBucketOai));
  assert.ok(bucketAzureOai, 'Must extract azure_oai array item from dict_of_arrays artex-creds');
  assert.equal(inferSupplyProviderKey(bucketAzureOai), 'azure_oai');

  assert.ok(extracted.some((c) => c.kind === 'openai_key' && c.secret === skOpenAi));
  assert.ok(extracted.some((c) => c.kind === 'vertex_sa_json' && c.context_snippet?.includes('bucket-sa-proj-123')));
  assert.equal(
    extracted.some((c) => c.secret.includes('AK' + 'IAIOSFODNN7REAL99Z')),
    false,
    'Negative found:false entry must be skipped',
  );
});

test('Gap 1: probeCredentialLive probes Azure Claude companion on paid Foundry/OpenAI keys and ignores OpenAI-shaped 200 mocks', async () => {
  const dualKey = mkHex('dual-foundry-az-claude');

  // 1. Classic openai.azure.com paid key whose alias .services.ai.azure.com ALSO serves Claude -> attaches companion_azure_claude
  const dualClassic = await probeCredentialLive(
    makeCred({
      secret: `https://dual-dip.openai.azure.com/openai/v1|${dualKey}|v1`,
    }),
    {
      targetModels: {
        azure_openai: ['gpt-6.3-astra'],
        azure_claude: ['claude-fable-5-2', 'claude-opus-5-5'],
      },
      httpRequest: async (req) => {
        if (req.url === 'https://dual-dip.openai.azure.com/openai/v1/models') {
          return mockResp(200, { data: [{ id: 'gpt-6.3-astra' }, { id: 'claude-opus-5-5' }] });
        }
        if (req.url === 'https://dual-dip.openai.azure.com/openai/v1/chat/completions') {
          return mockResp(200, { model: 'gpt-6.3-astra', choices: [{ message: { content: 'ok' } }] });
        }
        if (req.url === 'https://dual-dip.services.ai.azure.com/anthropic/v1/messages') {
          const b = JSON.parse(req.body || '{}') as { model?: string };
          assert.equal(b.model, 'claude-opus-5-5', 'Must prioritize discovered flagship Claude model from /models');
          return mockResp(
            200,
            { id: 'msg_dual_claude_1', type: 'message', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }] },
            { 'anthropic-ratelimit-tokens-limit': '1200000', 'anthropic-ratelimit-requests-limit': '600' },
          );
        }
        return mockResp(404, {});
      },
    },
  );
  assert.equal(dualClassic.probed, true);
  assert.equal(dualClassic.tier, 'paid');
  assert.equal(dualClassic.sub_provider, 'Azure OpenAI');
  assert.ok(dualClassic.companion_azure_claude, 'Must attach companion_azure_claude');
  assert.equal(dualClassic.companion_azure_claude.tier, 'paid');
  assert.equal(
    dualClassic.companion_azure_claude.base_url,
    'https://dual-dip.services.ai.azure.com/anthropic/v1/messages',
  );
  assert.equal(dualClassic.companion_azure_claude.rate_limit_tpm, 1_200_000);
  assert.equal(dualClassic.companion_azure_claude.rate_limit_rpm, 600);
  assert.ok(dualClassic.companion_azure_claude.models_sample?.includes('claude-opus-5-5'));

  // 2. Non-Anthropic 200 catch-all ({ choices: [...] }) on /anthropic/v1/messages must NOT trigger false companion
  const catchAllRes = await probeCredentialLive(
    makeCred({
      secret: `https://catchall-foundry.services.ai.azure.com/openai/v1|${dualKey}|v1`,
    }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/openai/v1/models')) {
          return mockResp(200, { data: [{ id: 'gpt-6.3-astra' }] });
        }
        return mockResp(200, { choices: [{ message: { content: 'ok' } }] });
      },
    },
  );
  assert.equal(catchAllRes.tier, 'paid');
  assert.equal(catchAllRes.companion_azure_claude, undefined);
});

test('Gap 1 classifier persistence: derives Azure Claude into preserved_credentials and respects dismissed_credentials', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-az-claude-cls-'));
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  try {
    const sharedKey = mkHex('classifier-companion-key');
    const sourceItem = makeCred({
      id: 'src-foundry-1',
      secret: `https://cls-foundry.services.ai.azure.com/openai/v1|${sharedKey}|v1`,
    });
    const claudeUrl = 'https://cls-foundry.services.ai.azure.com/anthropic/v1/messages';
    const expectedCompanionSecret = `${claudeUrl}|${sharedKey}|v1`;
    const companionHash = computeCredentialTagKey({ secret: expectedCompanionSecret });

    const mgr = new CredentialClassifierManager(
      db,
      undefined,
      async () => ({
        probed: true,
        tier: 'paid',
        sub_provider: 'Azure OpenAI',
        base_url: 'https://cls-foundry.services.ai.azure.com/openai/v1',
        summary: '实测Azure付费可用·gpt-6.3-astra(api-key)',
        probe_mode: 'deep',
        http_status: 200,
        companion_azure_claude: {
          tier: 'paid',
          base_url: claudeUrl,
          summary: '实测Azure Claude付费可用·fable-5-2(x-api-key)',
          http_status: 200,
          models_sample: ['claude-fable-5-2'],
          rate_limit_tpm: 900_000,
          rate_limit_rpm: 300,
        },
      }),
      { sameOriginJitterRangeMs: [0, 0] },
    );

    const res1 = await mgr.classifyCredentials([sourceItem], { force: true, mode: 'probe_only' });
    assert.equal(res1.probed, 1);

    const preserved1 = db.listPreservedCredentials();
    const derived = preserved1.find((p) => p.secret === expectedCompanionSecret);
    assert.ok(derived, 'Must persist derived Azure Claude item in preserved_credentials');
    assert.equal(inferSupplyProviderKey(derived), 'azure_claude');

    const compTag = db.getCredentialAiTagsMap().get(companionHash);
    assert.ok(compTag, 'Must persist AI probe tag for derived Azure Claude');
    assert.equal(compTag.tier, 'paid');
    assert.equal(compTag.sub_provider, 'Azure Claude');
    assert.equal(compTag.rate_limit_tpm, 900_000);

    // Pre-dismissing a second companion Azure Claude secret must prevent derivation into preserved_credentials & ai_tags
    const blockedUrl = 'https://cls-blocked.services.ai.azure.com/anthropic/v1/messages';
    const blockedSecret = `${blockedUrl}|${sharedKey}|v1`;
    const blockedHash = computeCredentialTagKey({ secret: blockedSecret });
    db.dismissCredentials([{ secret: blockedSecret }], { purgeOnly: true });
    assert.equal(db.getDismissedCredentialHashes().has(blockedHash), true);

    const blockedMgr = new CredentialClassifierManager(
      db,
      undefined,
      async () => ({
        probed: true,
        tier: 'paid',
        sub_provider: 'Azure OpenAI',
        base_url: 'https://cls-blocked.services.ai.azure.com/openai/v1',
        summary: '实测Azure付费可用·gpt-6.3-astra(api-key)',
        probe_mode: 'deep',
        http_status: 200,
        companion_azure_claude: {
          tier: 'paid',
          base_url: blockedUrl,
          summary: '实测Azure Claude付费可用·fable-5-2(x-api-key)',
          http_status: 200,
        },
      }),
      { sameOriginJitterRangeMs: [0, 0] },
    );
    const blockedSource = makeCred({
      id: 'src-foundry-blocked',
      secret: `https://cls-blocked.services.ai.azure.com/openai/v1|${sharedKey}|v1`,
    });
    await blockedMgr.classifyCredentials([blockedSource], { force: true, mode: 'probe_only' });
    const preserved2 = db.listPreservedCredentials();
    assert.equal(
      preserved2.some((p) => p.secret === blockedSecret),
      false,
      'Must not resurrect dismissed/purged companion Azure Claude credential',
    );
    assert.equal(db.getCredentialAiTagsMap().get(blockedHash), undefined);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gap 1 hardening: guards against 500-item catalog flood, reuses winningAuth in parallel Phase 2, and fails fast', async () => {
  const k1 = mkHex('hardening-az-1');

  // 1. 56-item /openai/v1/models list (> 40 catalog guard) + 404 on Phase 1 (x-api-key) + parallel Phase 2 hit on claude-sonnet-4-6
  const anthReqs: Array<{ model: string; hasXApiKey: boolean; hasApiKey: boolean }> = [];
  const catalogData = [
    { id: 'gpt-6.3-astra' },
    ...Array.from({ length: 55 }, (_, i) => ({ id: `claude-catalog-${i}` })),
  ];
  const parallelHit = await probeCredentialLive(
    makeCred({
      secret: `https://flood-foundry.openai.azure.com/openai/v1|${k1}|v1`,
    }),
    {
      httpRequest: async (req) => {
        if (req.url === 'https://flood-foundry.openai.azure.com/openai/v1/models') {
          return mockResp(200, { data: catalogData });
        }
        if (req.url === 'https://flood-foundry.openai.azure.com/openai/v1/chat/completions') {
          return mockResp(200, { model: 'gpt-6.3-astra', choices: [{ message: { content: 'ok' } }] });
        }
        if (req.url === 'https://flood-foundry.services.ai.azure.com/anthropic/v1/messages') {
          const b = JSON.parse(req.body || '{}') as { model?: string };
          anthReqs.push({
            model: b.model || '',
            hasXApiKey: Boolean(req.headers?.['x-api-key']),
            hasApiKey: Boolean(req.headers?.['api-key']),
          });
          if (b.model === 'claude-sonnet-4-6') {
            return mockResp(200, {
              id: 'msg_p2_hit',
              type: 'message',
              model: 'claude-sonnet-4-6',
              content: [{ type: 'text', text: 'ok' }],
            });
          }
          return mockResp(404, {
            error: {
              type: 'not_found_error',
              code: 'DeploymentNotFound',
              message: `The API deployment ${b.model} does not exist.`,
            },
          });
        }
        return mockResp(404, {});
      },
    },
  );
  assert.equal(parallelHit.tier, 'paid');
  assert.ok(parallelHit.companion_azure_claude, 'Phase 2 parallel probe must find claude-sonnet-4-6');
  assert.equal(parallelHit.companion_azure_claude.tier, 'paid');
  assert.equal(anthReqs[0]?.model, 'claude-opus-4-6');
  assert.equal(
    anthReqs.some((r) => r.model.startsWith('claude-catalog-')),
    false,
    'Must not flood claudeProbeModels with 50+ /v1/models catalog items',
  );
  assert.equal(
    anthReqs.some((r) => r.hasApiKey),
    false,
    'Must stop at x-api-key when 404 returns and never send api-key in Phase 1/Phase 2',
  );
  assert.ok(anthReqs.length <= 6);

  // 2. Fail-fast on OpenAI 200 catch-all, api_not_supported 404, and transport timeout
  for (const scenario of ['catch_all', 'api_not_supported', 'timeout'] as const) {
    let calls = 0;
    const res = await probeCredentialLive(
      makeCred({
        secret: `https://${scenario.replace(/_/g, '-')}-ff.openai.azure.com/openai/v1|${mkHex(scenario)}|v1`,
      }),
      {
        httpRequest: async (req) => {
          if (req.url.endsWith('/openai/v1/models')) {
            return mockResp(200, { data: [{ id: 'gpt-6.3-astra' }] });
          }
          if (req.url.endsWith('/openai/v1/chat/completions')) {
            return mockResp(200, { model: 'gpt-6.3-astra', choices: [{ message: { content: 'ok' } }] });
          }
          if (req.url.endsWith('/anthropic/v1/messages')) {
            calls++;
            if (scenario === 'catch_all') {
              return mockResp(200, { choices: [{ message: { content: 'ok' } }] });
            }
            if (scenario === 'api_not_supported') {
              return mockResp(404, {
                error: { type: 'not_found_error', code: 'api_not_supported', message: 'Requested API is currently not supported' },
              });
            }
            throw new Error('ETIMEDOUT');
          }
          return mockResp(404, {});
        },
      },
    );
    assert.equal(res.tier, 'paid');
    assert.equal(res.companion_azure_claude, undefined);
    assert.ok(
      scenario === 'timeout' ? calls <= 2 : calls === 1,
      `Expected fail-fast for ${scenario}, got ${calls} requests`,
    );
  }
});
