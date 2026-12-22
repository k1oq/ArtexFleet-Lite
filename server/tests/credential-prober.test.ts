import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FleetDB, normalizeBlockedHostKey } from '../db.js';
import {
  computeCredentialTagKey,
  extractCredentialsAndKeys,
  isDeterministicMockCredential,
} from '../phase3.js';
import {
  createProbeBatchContext,
  extractRelayBaseUrlFromText,
  extractVertexQuotaRpm,
  getCredentialProbeOriginKey,
  isSafePublicProbeUrl,
  pickStealthUserAgent,
  probeAwsBedrock,
  probeCredentialLive,
  resolveCredentialProviderBypassKey,
  validateBypassedCredentialStatically,
  type ProbeHttpRequestFn,
  type ProbeHttpResponse,
} from '../credential-prober.js';
import {
  ALWAYS_VISIBLE_PROVIDER_TAB_SET,
  CORE_SUPPLY_GROUP_SET,
  PURE_SINGLE_KEY_GROUPS,
  deduplicateVertexSaCredentials,
  inferSupplyProviderKey,
} from '../credential-supply-format.js';
import { CredentialClassifierManager } from '../credential-classifier.js';
import type { AggregatedCredentialItem } from '../types.js';

function makeCred(overrides: Partial<AggregatedCredentialItem>): AggregatedCredentialItem {
  return {
    id: 'c-1',
    source: 'session_extract',
    kind: 'openai_key',
    provider_group: 'oai',
    label: 'OpenAI Key',
    domain: '',
    username: '',
    secret: 'sk-' + 'proj-RealKey9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q4r3S2t1U',
    note: '',
    context_snippet: '',
    sources: [{ node_id: 'n1', node_name: '198.51.100.139', task_id: '1' }],
    ...overrides,
  };
}

test('isDeterministicMockCredential catches leaked FAKE/zero/low-entropy fixtures without false positives', () => {
  const mocks = [
    'sk-' + 'proj-FAKE00000000000000000000000000000000000000000000000',
    'sk-' + 'proj-0000000000000000000000000000000000000000',
    'sk-' + 'proj-FAKEha00000000000000000000000000000000000000000000',
    'sk-ant-' + 'api03-FAKE000000000000000000000000000000000000000',
    'AK' + 'IAFAKEHARVEST00000',
    'AI' + 'zaFAKEfakeFAKE00000000000000000000000',
    'sk-' + 'proj-REVOKE00000000000000000000000000000000000000000000',
    'sk-' + 'proj-abababababababababababababababab',
    'sk-' + 'proj-1234567890abcdef1234567890abcdef',
    'sk-ant-' + 'api03-my-local-unit-test-slug',
  ];
  for (const s of mocks) {
    assert.equal(isDeterministicMockCredential(s), true, `Expected mock detection for: ${s}`);
  }

  const genuine = [
    'sk-' + 'proj-9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q4r3S2t1UvWxYz0',
    'sk-ant-' + 'api03-Xy9Zp2Qr7St4Uv8Wx1Yz5Ab3Cd6Ef0Gh2Jk4Mn8Pq1Rs',
    'sk-or-' + 'v1-a9f8e7d6c5b4a39281706f5e4d3c2b1a9f8e7d6c5b4a3928',
    'AI' + 'zaSyD8kF9mN2pQ5rT7vW1xY4zA6bC3eG0hJ2kL',
    'gs' + 'k_9Xk2Mp7Qr4Tv8Wy1Zb5Nd3Fg6Hj',
    'gh' + 'p_9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q4r3S2t',
    'sk-9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q4r',
  ];
  for (const s of genuine) {
    assert.equal(isDeterministicMockCredential(s), false, `Unexpected false positive on: ${s}`);
  }
});

test('isSafePublicProbeUrl blocks loopback, RFC1918, cloud metadata, and non-http schemes', () => {
  assert.equal(isSafePublicProbeUrl('https://relay.example.com/v1'), true);
  assert.equal(isSafePublicProbeUrl('http://127.0.0.1:9090/v1'), false);
  assert.equal(isSafePublicProbeUrl('http://localhost:8080/v1'), false);
  assert.equal(isSafePublicProbeUrl('http://169.254.169.254/latest/meta-data'), false);
  assert.equal(isSafePublicProbeUrl('http://10.0.0.5/v1'), false);
  assert.equal(isSafePublicProbeUrl('http://192.168.1.10/v1'), false);
  assert.equal(isSafePublicProbeUrl('http://[::1]:8000/v1'), false);
  assert.equal(isSafePublicProbeUrl('file:///etc/passwd'), false);
});

test('probeCredentialLive supports deep balance checks and zero-cost mode across major providers', async () => {
  const calls: Array<{ method: string; url: string }> = [];
  const makeRouter = (handlers: Record<string, ProbeHttpResponse>): ProbeHttpRequestFn => {
    return async (req) => {
      calls.push({ method: req.method, url: req.url });
      const key = `${req.method} ${req.url}`;
      for (const [pattern, resp] of Object.entries(handlers)) {
        if (key.startsWith(pattern)) return resp;
      }
      return { status: 401, body: JSON.stringify({ error: { message: 'invalid_api_key' } }), headers: {} };
    };
  };

  // 1. OpenAI paid (deep)
  const oaiPaid = await probeCredentialLive(makeCred({ kind: 'openai_key', provider_group: 'oai' }), {
    zeroCostOnly: false,
    httpRequest: makeRouter({
      'GET https://api.openai.com/v1/models': {
        status: 200,
        body: JSON.stringify({ data: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }] }),
        headers: {},
      },
      'POST https://api.openai.com/v1/chat/completions': {
        status: 200,
        body: JSON.stringify({ choices: [{ message: { content: '1' } }] }),
        headers: {},
      },
    }),
  });
  assert.equal(oaiPaid.probed, true);
  assert.equal(oaiPaid.tier, 'paid');
  assert.match(oaiPaid.summary, /实测付费可用.*gpt-4o/);

  // 2. OpenAI zero-balance 429 insufficient_quota (deep)
  const oaiZero = await probeCredentialLive(makeCred({ kind: 'openai_key', provider_group: 'oai' }), {
    zeroCostOnly: false,
    httpRequest: makeRouter({
      'GET https://api.openai.com/v1/models': {
        status: 200,
        body: JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }),
        headers: {},
      },
      'POST https://api.openai.com/v1/chat/completions': {
        status: 429,
        body: JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }),
        headers: {},
      },
    }),
  });
  assert.equal(oaiZero.probed, true);
  assert.equal(oaiZero.tier, 'free');
  assert.match(oaiZero.summary, /零余额/);

  // 3. OpenAI zero-cost mode must NOT invoke POST /chat/completions
  calls.length = 0;
  const oaiZeroCost = await probeCredentialLive(makeCred({ kind: 'openai_key', provider_group: 'oai' }), {
    zeroCostOnly: true,
    httpRequest: makeRouter({
      'GET https://api.openai.com/v1/models': {
        status: 200,
        body: JSON.stringify({ data: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }] }),
        headers: {},
      },
    }),
  });
  assert.equal(oaiZeroCost.probed, true);
  assert.equal(oaiZeroCost.tier, 'unverified');
  assert.equal(oaiZeroCost.probe_mode, 'zero_cost');
  assert.equal(calls.some((c) => c.method === 'POST'), false);

  // 4. Anthropic low credit balance -> free
  const antLowCredit = await probeCredentialLive(
    makeCred({
      kind: 'anthropic_key',
      provider_group: 'ant',
      secret: 'sk-ant-' + 'api03-Xy9Zp2Qr7St4Uv8Wx1Yz5Ab3Cd6Ef0Gh2Jk4Mn8Pq1Rs',
    }),
    {
      zeroCostOnly: false,
      httpRequest: makeRouter({
        'GET https://api.anthropic.com/v1/models': {
          status: 200,
          body: JSON.stringify({ data: [{ id: 'claude-sonnet-4-20250514' }, { id: 'claude-3-5-haiku-20241022' }] }),
          headers: {},
        },
        'POST https://api.anthropic.com/v1/messages': {
          status: 400,
          body: JSON.stringify({ error: { type: 'invalid_request_error', message: 'Your credit balance is too low' } }),
          headers: {},
        },
      }),
    },
  );
  assert.equal(antLowCredit.probed, true);
  assert.equal(antLowCredit.tier, 'free');
  assert.match(antLowCredit.summary, /无余额/);

  // 5. OpenRouter zero-cost exact balance
  const orPaid = await probeCredentialLive(
    makeCred({
      kind: 'openrouter_key',
      provider_group: 'or',
      secret: 'sk-or-' + 'v1-a9f8e7d6c5b4a39281706f5e4d3c2b1a9f8e7d6c5b4a3928',
    }),
    {
      zeroCostOnly: true,
      httpRequest: makeRouter({
        'GET https://openrouter.ai/api/v1/auth/key': {
          status: 200,
          body: JSON.stringify({ data: { is_free_tier: false, limit: 20, limit_remaining: 12.5, usage: 7.5 } }),
          headers: {},
        },
      }),
    },
  );
  assert.equal(orPaid.probed, true);
  assert.equal(orPaid.tier, 'paid');
  assert.match(orPaid.summary, /余\$12\.50/);

  // 6. Gemini Maps-only key -> free/restricted
  const gemMaps = await probeCredentialLive(
    makeCred({
      kind: 'gemini_key',
      provider_group: 'gemini',
      secret: 'AI' + 'zaSyD8kF9mN2pQ5rT7vW1xY4zA6bC3eG0hJ2kL',
    }),
    {
      zeroCostOnly: false,
      httpRequest: makeRouter({
        'GET https://generativelanguage.googleapis.com/v1beta/models': {
          status: 403,
          body: JSON.stringify({ error: { status: 'PERMISSION_DENIED', message: 'Generative Language API has not been used (SERVICE_DISABLED)' } }),
          headers: {},
        },
      }),
    },
  );
  assert.equal(gemMaps.probed, true);
  assert.equal(gemMaps.tier, 'free');
  assert.match(gemMaps.summary, /未开通Gemini/);

  // 7. Generic sk- auto-discovers DeepSeek and fetches exact zero-cost balance
  const dsKey = await probeCredentialLive(
    makeCred({
      kind: 'generic_sk',
      provider_group: 'sk',
      secret: 'sk-9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q4r',
    }),
    {
      zeroCostOnly: false,
      httpRequest: makeRouter({
        'GET https://api.deepseek.com/v1/models': {
          status: 200,
          body: JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }),
          headers: {},
        },
        'GET https://api.deepseek.com/user/balance': {
          status: 200,
          body: JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.50' }] }),
          headers: {},
        },
      }),
    },
  );
  assert.equal(dsKey.probed, true);
  assert.equal(dsKey.tier, 'paid');
  assert.equal(dsKey.sub_provider, 'DeepSeek');
  assert.match(dsKey.summary, /¥88\.50/);
});

test('CredentialClassifierManager overrides stale mislabeled mock tags, runs active probe by default, and follows up AI-discovered relays', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-prober-test-'));
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  try {
    // Default zero_cost_only setting is false (deep balance probe)
    assert.equal(db.getCredentialProbeZeroCostOnly(), false);
    db.setCredentialProbeZeroCostOnly(true);
    assert.equal(db.getCredentialProbeZeroCostOnly(), true);
    db.setCredentialProbeZeroCostOnly(false);

    const fakeKey = makeCred({
      id: 'fake-1',
      secret: 'sk-' + 'proj-FAKE00000000000000000000000000000000000000000000000',
    });
    const realKey = makeCred({
      id: 'real-1',
      secret: 'sk-' + 'proj-9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q4r3S2t1UvWxYz0',
    });
    const relayKey = makeCred({
      id: 'relay-1',
      kind: 'generic_sk',
      provider_group: 'sk',
      secret: 'sk-7Y6t5R4e3W2q1A9s8D7f6G5h4J3k2L1m',
      context_snippet: '公司内部中转站 newapi 网关可用',
    });
    const accountCred = makeCred({
      id: 'acct-1',
      source: 'task_credentials',
      kind: 'account',
      provider_group: 'other',
      domain: 'admin.example.net',
      username: 'ops',
      secret: 'Pass123!@#',
      context_snippet: '后台登录成功管理员账号',
    });

    // Poison DB with a stale wrong 'paid' tag on fakeKey (simulating the live bug!)
    db.upsertCredentialAiTags([
      {
        cred_key_hash: computeCredentialTagKey(fakeKey),
        tier: 'paid',
        sub_provider: 'OpenAI',
        base_url: '',
        summary: '实测alive/gpt-4o可用',
        context_hash: 'stale',
        model_used: 'deepseek',
        updated_at: new Date().toISOString(),
      },
    ]);

    const probedSecrets: Array<{ secret: string; baseUrl?: string; zeroCostOnly?: boolean }> = [];
    const llmCalledSecrets: string[] = [];

    const mgr = new CredentialClassifierManager(
      db,
      async (_sys, userPrompt) => {
        llmCalledSecrets.push(userPrompt);
        const items = JSON.parse(userPrompt.slice(userPrompt.indexOf('['))) as Array<{ idx: number; kind: string }>;
        return JSON.stringify(
          items.map((it) =>
            it.kind === 'generic_sk'
              ? { idx: it.idx, tier: 'unverified', sub_provider: 'NewAPI中转', base_url: 'https://relay.demo.org/v1', summary: 'AI发现中转站' }
              : { idx: it.idx, tier: 'paid', sub_provider: '后台账号', base_url: '', summary: '后台登录成功' },
          ),
        );
      },
      async (item, opts) => {
        probedSecrets.push({ secret: item.secret, baseUrl: opts?.existingBaseUrl, zeroCostOnly: opts?.zeroCostOnly });
        if (item.secret === realKey.secret) {
          return {
            probed: true,
            tier: 'paid',
            sub_provider: 'OpenAI',
            base_url: '',
            summary: '实测付费可用·gpt-4o',
            probe_mode: opts?.zeroCostOnly ? 'zero_cost' : 'deep',
            http_status: 200,
          };
        }
        if (item.secret === relayKey.secret && opts?.existingBaseUrl === 'https://relay.demo.org/v1') {
          return {
            probed: true,
            tier: 'paid',
            sub_provider: '中转(relay.demo.org)',
            base_url: 'https://relay.demo.org/v1',
            summary: '实测付费可用·claude-sonnet-4',
            probe_mode: 'deep',
            http_status: 200,
          };
        }
        return { probed: false, tier: 'unverified', sub_provider: '通用中转', base_url: '', summary: '', probe_mode: 'deep' };
      },
    );

    // 1. Even BEFORE running classifyCredentials, annotateCredentials MUST override the poisoned fakeKey immediately!
    const preAnnotate = mgr.annotateCredentials([fakeKey, realKey, relayKey, accountCred]);
    assert.equal(preAnnotate.items.find((x) => x.id === 'fake-1')?.ai_tag?.tier, 'mock');

    // 2. Run full classification (rule + active deep probe + AI fallback + follow-up relay probe)
    const runRes = await mgr.classifyCredentials([fakeKey, realKey, relayKey, accountCred], { force: false });
    assert.equal(runRes.probed, 2); // realKey + follow-up relayKey!
    assert.equal(probedSecrets.some((p) => p.secret === fakeKey.secret), false, 'Mock key must NEVER be probed');
    assert.equal(probedSecrets.find((p) => p.secret === realKey.secret)?.zeroCostOnly, false, 'Default probe is deep');

    const after = mgr.annotateCredentials([fakeKey, realKey, relayKey, accountCred]);
    const byId = new Map(after.items.map((x) => [x.id, x.ai_tag]));
    assert.equal(byId.get('fake-1')?.tier, 'mock');
    assert.equal(byId.get('fake-1')?.model_used, 'rule');
    assert.equal(byId.get('real-1')?.tier, 'paid');
    assert.equal(byId.get('real-1')?.model_used, 'probe:deep');
    assert.equal(byId.get('relay-1')?.tier, 'paid');
    assert.equal(byId.get('relay-1')?.model_used, 'probe:deep');
    assert.equal(byId.get('relay-1')?.base_url, 'https://relay.demo.org/v1');
    assert.equal(byId.get('acct-1')?.tier, 'paid');
    assert.equal(byId.get('acct-1')?.sub_provider, '后台账号');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CredentialClassifierManager does not deadlock activePromise after a synchronous rule-only mock batch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artex-cred-sync-lock-'));
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  try {
    const syncMockOnly = makeCred({
      id: 'sync-mock-1',
      kind: 'aws_ak',
      provider_group: 'other',
      secret: 'AK' + 'IAIOSFODNN7EXAMPLE',
    });
    const laterRealKey = makeCred({
      id: 'later-real-1',
      kind: 'openai_key',
      provider_group: 'oai',
      secret: 'sk-' + 'proj-RealFreshKey99887766554433221100aabbccddEEFF',
    });

    const probed: string[] = [];
    const mgr = new CredentialClassifierManager(
      db,
      async () => '[]',
      async (item) => {
        probed.push(item.secret);
        return {
          probed: true,
          tier: 'paid',
          sub_provider: 'OpenAI',
          base_url: '',
          summary: '实测付费可用·gpt-4.1',
          probe_mode: 'deep',
          http_status: 200,
        };
      },
    );

    // First batch hits ONLY the synchronous deterministic mock rule (0 awaits inside runPromise)
    const first = await mgr.classifyCredentials([syncMockOnly], { force: false });
    assert.equal(first.processed, 1);
    assert.equal(first.classified, 1);
    assert.equal(first.probed, 0);
    assert.equal(mgr.getStatus(0).running, false);

    // Subsequent batch with a real key MUST NOT be short-circuited by a stale activePromise
    const second = await mgr.classifyCredentials([syncMockOnly, laterRealKey], { force: false });
    assert.equal(second.processed, 1);
    assert.equal(second.probed, 1);
    assert.deepEqual(probed, [laterRealKey.secret]);

    const annotated = mgr.annotateCredentials([syncMockOnly, laterRealKey]);
    assert.equal(annotated.pendingCount, 0);
    assert.equal(annotated.items.find((x) => x.id === 'later-real-1')?.ai_tag?.tier, 'paid');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extractCredentialsAndKeys parses Azure tables, artex-creds blocks, AWS pairs, Vertex SA JSON, and task reports cleanly', () => {
  const hexKey1 = crypto.createHash('md5').update('unit-azure-1').digest('hex');
  const hexKey2 = crypto.createHash('md5').update('unit-azure-2').digest('hex');
  const foundryKey =
    'Chly9Tt9EMYANzPqBmqQrX8SwXZSwj7CCGQGjHLDBcf3U2ZMaTgrJQQJ99CHAMsfrFXJ3w3AAAAACOGjLwx';
  assert.equal(isDeterministicMockCredential(`https://demo-foundry.services.ai.azure.com/openai/v1|${foundryKey}|2025-01-04-preview`), false);

  const awsAk = 'AK' + 'IAQ7W8E9R0T1Y2U3I4';
  const awsSk = 'wJalrX' + 'UtnFEMI/K7MDENG/bPxRfiCYz9Example9';
  const abskKey = `ABSK${Buffer.from('BedrockAPIKey-demo1:Q7w8E9r0T1y2U3i4O5p6A7s8D9f0G1h2J3k4', 'utf8').toString('base64')}`;
  const vertexExpressKey = `AQ.Ab8${'R9t0Y1u2I3o4P5a6S7d8F9g0H1j2K3l4Z5x6'}`;

  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const saJson = JSON.stringify({
    type: 'service_account',
    project_id: 'prod-vertex-9981',
    private_key_id: 'kid-9981',
    private_key: privateKey,
    client_email: 'runner@prod-vertex-9981.iam.gserviceaccount.com',
    token_uri: 'https://oauth2.googleapis.com/token',
  });

  const mdTableReply = [
    '| # | 端点 Base URL | API Key | 认证头 | 可用部署/模型 | 实测 |',
    '| --- | --- | --- | --- | --- | --- |',
    `| 1 | \`https://eastus-demo.openai.azure.com\` | \`${hexKey1}\` | \`api-key\` | chat: \`gpt-4o-mini\` / \`gpt-4o\` | 200 |`,
    `| 2 | \`https://gateway-demo.azure-api.net/openai/v1\` | \`${hexKey2}\` | \`Authorization: Bearer\` (APIM) | \`gpt-5.6-luna\` | 200 |`,
    `| 3 | \`https://foundry-demo.services.ai.azure.com/openai/v1\` | \`${foundryKey}\` | \`api-key\` | \`gpt-5.6-luna\` | 200 |`,
    '',
    '```artex-creds',
    JSON.stringify([
      {
        provider: 'aws',
        api_key: awsAk,
        secret_key: awsSk,
        region: 'us-west-2',
        status: 'paid',
        summary: 'Claude Bedrock',
      },
      {
        provider: 'vertex',
        api_key: vertexExpressKey,
        status: 'paid',
        summary: 'Vertex Express',
      },
    ]),
    '```',
  ].join('\n');

  const sessions = [
    {
      node_id: 'n1',
      task_id: '10',
      node_name: 'node-a',
      task_name: 'S1-demo',
      task_status: 'done',
      goal_preview: '',
      main_session_count: 1,
      current_main_seg: 0,
      worker_count: 2,
      active_worker_count: 0,
      failed_worker_count: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      last_activity_seq: 10,
      last_activity_ts: '',
      last_activity_summary: '',
      last_worker: 'mainagent',
      has_pending_intercept: false,
      milestones: [],
      credentials: [],
      archived_count: 2,
      collected_at: '2026-12-08T00:02:00Z',
      error: '',
    },
  ];
  const activities = [
    {
      node_id: 'n1',
      task_id: '10',
      seq: 1,
      node_name: 'node-a',
      session_key: 'intent:49',
      intent_id: '49',
      worker: 'worker',
      main_seg: 0,
      ts: '2026-12-08T00:00:00Z',
      kind: 'tool_result',
      tool: 'bash',
      is_error: false,
      summary: 'standalone akia before pairing',
      detail: `AWS_ACCESS_KEY_ID=${awsAk}\nBEDROCK_KEY=${abskKey} region=eu-west-1`,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      raw_json: '{}',
      archived_at: '2026-12-08T00:00:00Z',
    },
    {
      node_id: 'n1',
      task_id: '10',
      seq: 2,
      node_name: 'node-a',
      session_key: 'main:0',
      intent_id: '',
      worker: 'mainagent',
      main_seg: 0,
      ts: '2026-12-08T00:01:00Z',
      kind: 'text',
      tool: '',
      is_error: false,
      summary: 'Azure & cloud summary',
      detail: mdTableReply,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      raw_json: '{}',
      archived_at: '2026-12-08T00:01:00Z',
    },
  ];
  const reports = [
    {
      node_id: 'n1',
      task_id: '10',
      node_name: 'node-a',
      task_name: 'S1-demo',
      task_status: 'done',
      findings_count: 1,
      markdown: `GCP Service Account found:\n\`\`\`json\n${saJson}\n\`\`\``,
      fetched_at: '2026-12-08T00:02:00Z',
      error: '',
    },
  ];

  const extracted = extractCredentialsAndKeys(sessions, activities, [], reports);
  const azureCreds = extracted.filter((c) => c.provider_group === 'azure');
  assert.equal(azureCreds.length, 3, 'Must extract all 3 Azure rows with zero cross-row bleed');
  assert.ok(azureCreds.some((c) => c.secret === `https://eastus-demo.openai.azure.com|${hexKey1}|2025-01-04-preview`));
  assert.ok(azureCreds.some((c) => c.secret === `https://gateway-demo.azure-api.net/openai/v1|${hexKey2}|v1`));
  assert.ok(azureCreds.some((c) => c.secret === `https://foundry-demo.services.ai.azure.com/openai/v1|${foundryKey}|v1`));

  const awsCreds = extracted.filter((c) => c.provider_group === 'aws');
  assert.equal(awsCreds.length, 1, 'Only ABSK should carry provider_group=aws; paired AKIA stays in other');
  assert.ok(awsCreds.some((c) => c.secret === `${abskKey}|eu-west-1`));
  const awsAkCreds = extracted.filter((c) => c.kind === 'aws_ak');
  assert.equal(awsAkCreds.length, 1);
  assert.equal(awsAkCreds[0].provider_group, 'other');
  assert.equal(awsAkCreds[0].secret, `${awsAk}|${awsSk}|us-west-2`);

  const vertexCreds = extracted.filter((c) => c.provider_group === 'vertex');
  assert.equal(vertexCreds.length, 2);
  assert.ok(vertexCreds.some((c) => c.kind === 'vertex_api_key' && c.secret === vertexExpressKey));
  assert.ok(vertexCreds.some((c) => c.kind === 'vertex_sa_json' && c.secret.includes('prod-vertex-9981')));
});

test('probeCredentialLive verifies Azure OpenAI/APIM, AWS Bedrock SigV4/ABSK, and Vertex AI SA/Express', async () => {
  const mockResp = (status: number, body: unknown): ProbeHttpResponse => ({
    status,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: {},
  });
  const azureHex = crypto.createHash('md5').update('probe-azure-1').digest('hex');

  // 1. Classic Azure OpenAI (api-key)
  const azureClassic = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://eastus-demo.openai.azure.com|${azureHex}|2025-01-04-preview`,
      context_snippet: 'endpoint=https://eastus-demo.openai.azure.com | auth_header=api-key | deployments=gpt-4o-mini, gpt-4o',
    }),
    {
      httpRequest: async (req) => {
        assert.ok(req.url.includes('/openai/deployments/gpt-4o-mini/chat/completions?api-version=2025-01-04-preview'));
        assert.equal(req.headers?.['api-key'], azureHex);
        return mockResp(200, { choices: [{ message: { content: 'ok' } }] });
      },
    },
  );
  assert.equal(azureClassic.probed, true);
  assert.equal(azureClassic.tier, 'paid');
  assert.ok(azureClassic.summary.includes('api-key'));

  // 2. Azure APIM v1 endpoint (Authorization: Bearer + gpt-5 max_completion_tokens)
  const azureApim = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://gateway-demo.azure-api.net/openai/v1|${azureHex}|2025-01-04-preview`,
      context_snippet: 'auth_header=Authorization: Bearer | deployments=gpt-5.6-luna',
    }),
    {
      httpRequest: async (req) => {
        assert.equal(req.headers?.Authorization, `Bearer ${azureHex}`);
        if (req.url.endsWith('/models')) {
          return mockResp(200, { data: [{ id: 'gpt-5.6-luna' }] });
        }
        assert.ok(req.body?.includes('max_completion_tokens'));
        return mockResp(200, { choices: [{ message: { content: 'ok' } }] });
      },
    },
  );
  assert.equal(azureApim.probed, true);
  assert.equal(azureApim.tier, 'paid');
  assert.ok(azureApim.summary.includes('Bearer'));

  // 3. Azure invalid key (401 on both headers)
  const azureDead = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://eastus-demo.openai.azure.com|${azureHex}|2025-01-04-preview`,
    }),
    { httpRequest: async () => mockResp(401, { error: { message: 'Access denied due to invalid subscription key' } }) },
  );
  assert.equal(azureDead.probed, true);
  assert.equal(azureDead.tier, 'invalid');

  // 4. Bare AKIA / temp ASIA are excluded; paired long-term AKIA|SK and ABSK Bearer keys both probe Bedrock live
  const bareAkiaSkipped = await probeCredentialLive(
    makeCred({
      kind: 'aws_ak',
      provider_group: 'other',
      secret: 'AK' + 'IAQ7W8E9R0T1Y2U3I4',
    }),
    {
      httpRequest: async () => {
        throw new Error('bare AKIA must not invoke Bedrock HTTP probe');
      },
    },
  );
  assert.equal(bareAkiaSkipped.probed, false);
  assert.equal(bareAkiaSkipped.tier, 'unverified');

  const akiaLive = await probeCredentialLive(
    makeCred({
      kind: 'aws_ak',
      provider_group: 'other',
      secret: 'AK' + 'IAQ7W8E9R0T1Y2U3I4|wJalrX' + 'UtnFEMI/K7MDENG/bPxRfiCYz9Example9|us-east-1',
    }),
    {
      httpRequest: async (req) => {
        assert.ok(String(req.headers?.Authorization || '').startsWith('AWS4-HMAC-SHA256 '));
        if (req.url.includes('sts.amazonaws.com')) {
          return mockResp(200, '<GetCallerIdentityResponse><Account>123456789012</Account></GetCallerIdentityResponse>');
        }
        if (req.url.includes('bedrock.us-east-1.amazonaws.com/foundation-models')) {
          return mockResp(200, { modelSummaries: [{ modelId: 'anthropic.claude-3-5-sonnet-20241022-v2:0' }] });
        }
        if (req.url.includes('bedrock-runtime.us-east-1.amazonaws.com') && req.url.endsWith('/converse')) {
          return mockResp(200, {
            output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
            usage: { inputTokens: 1, outputTokens: 1 },
          });
        }
        if (req.url.includes('bedrock-runtime.us-east-1.amazonaws.com') && req.url.endsWith('/count-tokens')) {
          return mockResp(200, { inputTokens: 1 });
        }
        return mockResp(404, {});
      },
    },
  );
  assert.equal(akiaLive.probed, true);
  assert.equal(akiaLive.tier, 'paid');
  assert.match(akiaLive.summary, /·含CT/);

  const abskLive = await probeCredentialLive(
    makeCred({
      kind: 'aws_bedrock_key',
      provider_group: 'aws',
      secret: 'ABSKLiveBedrockTestToken1234567890abcdefghijklmnop|us-east-1',
    }),
    {
      httpRequest: async (req) => {
        assert.equal(req.headers?.Authorization, 'Bearer ABSKLiveBedrockTestToken1234567890abcdefghijklmnop');
        if (req.url.includes('bedrock.us-east-1.amazonaws.com/foundation-models')) {
          return mockResp(200, { modelSummaries: [{ modelId: 'anthropic.claude-3-5-sonnet-20241022-v2:0' }] });
        }
        if (req.url.includes('bedrock-runtime.us-east-1.amazonaws.com') && req.url.endsWith('/converse')) {
          return mockResp(200, {
            output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
            usage: { inputTokens: 1, outputTokens: 1 },
          });
        }
        if (req.url.includes('bedrock-runtime.us-east-1.amazonaws.com') && req.url.endsWith('/count-tokens')) {
          return mockResp(200, { inputTokens: 1 });
        }
        return mockResp(404, {});
      },
    },
  );
  assert.equal(abskLive.probed, true);
  assert.equal(abskLive.tier, 'paid');
  assert.ok(abskLive.summary.includes('Claude'));

  const awsLive = await probeAwsBedrock(
    'AK' + 'IAQ7W8E9R0T1Y2U3I4|wJalrX' + 'UtnFEMI/K7MDENG/bPxRfiCYz9Example9|us-east-1',
    {
      zeroCostOnly: false,
      timeoutMs: 5000,
      httpRequest: async (req) => {
        assert.ok(String(req.headers?.Authorization || '').startsWith('AWS4-HMAC-SHA256 '));
        if (req.url.includes('sts.amazonaws.com')) {
          return mockResp(200, '<GetCallerIdentityResponse><Account>123456789012</Account></GetCallerIdentityResponse>');
        }
        if (req.url.includes('bedrock.us-east-1.amazonaws.com/foundation-models')) {
          return mockResp(200, { modelSummaries: [{ modelId: 'anthropic.claude-3-5-sonnet-20241022-v2:0' }] });
        }
        if (req.url.includes('bedrock-runtime.us-east-1.amazonaws.com') && req.url.endsWith('/converse')) {
          return mockResp(200, {
            output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
            usage: { inputTokens: 1, outputTokens: 1 },
          });
        }
        if (req.url.includes('bedrock-runtime.us-east-1.amazonaws.com') && req.url.endsWith('/count-tokens')) {
          return mockResp(200, { inputTokens: 1 });
        }
        return mockResp(404, {});
      },
    },
  );
  assert.equal(awsLive.probed, true);
  assert.equal(awsLive.tier, 'paid');
  assert.ok(awsLive.summary.includes('Claude'));

  const awsFallbackSample = `${'AKIA' + 'Q7W8E9R0T1Y2U3I4'}|${'AbCdEfGhIjKlMnOpQrSt' + '1234567890+/AbCdEfGh'}|ap-east-1`;
  const awsRegionFallback = await probeAwsBedrock(awsFallbackSample, {
    zeroCostOnly: false,
    timeoutMs: 5000,
    httpRequest: async (req) => {
        if (req.url.includes('sts.amazonaws.com')) {
          return mockResp(200, '<GetCallerIdentityResponse><Account>123456789012</Account></GetCallerIdentityResponse>');
        }
        if (req.url.includes('bedrock.ap-east-1.amazonaws.com')) {
          return mockResp(404, {});
        }
        if (req.url.includes('bedrock.us-east-1.amazonaws.com/foundation-models')) {
          return mockResp(200, { modelSummaries: [{ modelId: 'anthropic.claude-3-7-sonnet' }] });
        }
        if (req.url.includes('bedrock-runtime.us-east-1.amazonaws.com') && req.url.endsWith('/converse')) {
          return mockResp(200, {
            output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
            usage: { inputTokens: 1, outputTokens: 1 },
          });
        }
        if (req.url.includes('bedrock-runtime.us-east-1.amazonaws.com') && req.url.endsWith('/count-tokens')) {
          return mockResp(200, { inputTokens: 1 });
        }
      return mockResp(404, {});
    },
  });
  assert.equal(awsRegionFallback.tier, 'paid');
  assert.ok(awsRegionFallback.summary.includes('us-east-1'));

  // 5. Vertex AI Service Account JSON (ephemeral RS256 JWT + OAuth2 200 + Vertex models 200)
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const saSecret = JSON.stringify({
    type: 'service_account',
    project_id: 'demo-gcp-ai',
    private_key: privateKey,
    client_email: 'ai@demo-gcp-ai.iam.gserviceaccount.com',
    token_uri: 'https://oauth2.googleapis.com/token',
  });
  const vertexLive = await probeCredentialLive(
    makeCred({
      kind: 'vertex_sa_json',
      provider_group: 'vertex',
      secret: saSecret,
    }),
    {
      httpRequest: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          assert.ok(req.body?.includes('assertion='));
          return mockResp(200, { access_token: 'ya29.mock-access-token', token_type: 'Bearer' });
        }
        if (req.url.includes(':generateContent')) {
          assert.equal(req.headers?.Authorization, 'Bearer ya29.mock-access-token');
          return mockResp(200, { candidates: [{ content: { parts: [{ text: '1' }] } }] });
        }
        if (req.url.includes('aiplatform.googleapis.com')) {
          assert.equal(req.headers?.Authorization, 'Bearer ya29.mock-access-token');
          return mockResp(200, { models: [] });
        }
        return mockResp(404, {});
      },
    },
  );
  assert.equal(vertexLive.probed, true);
  assert.equal(vertexLive.tier, 'paid');
  assert.ok(vertexLive.summary.includes('demo-gcp-ai'));
});

test('FleetDB enables running->done 8-platform credential harvest hook by default and auto-upgrades legacy defaults', () => {
  const db = new FleetDB(':memory:', crypto.randomBytes(32));
  try {
    const initial = db.listStatusHookRules();
    const doneRule = initial.find((r) => r.id === 'hook-running-to-done');
    const failedRule = initial.find((r) => r.id === 'hook-running-to-failed');
    assert.ok(doneRule && failedRule);
    assert.equal(doneRule.enabled, true);
    assert.ok(doneRule.prompt.includes('artex-creds') && doneRule.prompt.includes('Canary'));
    assert.equal(failedRule.enabled, true);
    assert.ok(failedRule.prompt.includes('artex-creds') && failedRule.prompt.includes('Canary'));

    // Simulate an untouched legacy DB row -> must upgrade cleanly on read
    db.db
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('status_hook_rules', ?, ?)")
      .run(
        JSON.stringify([
          {
            id: 'hook-running-to-done',
            name: '运行完成自动复核收口',
            from_status: 'running',
            to_status: 'done',
            enabled: false,
            prompt:
              '任务已进入完成状态。请对本任务全过程做最终复核盘点：1) 汇总所有已获取的凭据/API Key 及其存活状态、可用模型与结论；2) 按结构化 Markdown 表格输出最终有效成果清单；3) 若有高复用价值的完整链路，请总结保存为可复用 skill。',
            auto_collect_after: true,
            skip_manual_action: true,
            is_builtin: true,
            updated_at: '2026-12-01T00:00:00Z',
          },
          {
            id: 'hook-running-to-failed',
            name: '失败或超时抢救盘点',
            from_status: 'running',
            to_status: 'failed',
            enabled: false,
            prompt:
              '检测到任务异常或超时结束。请立即抢救性盘点目前已确认有效的全部阶段成果、凭据/Key 清单，以及尚未测完的高价值目标。',
            auto_collect_after: true,
            skip_manual_action: true,
            is_builtin: true,
            updated_at: '2026-12-01T00:00:00Z',
          },
        ]),
        '2026-12-01T00:00:00Z',
      );

    const upgraded = db.listStatusHookRules();
    assert.equal(upgraded.find((r) => r.id === 'hook-running-to-done')?.enabled, true);
    assert.ok(upgraded.find((r) => r.id === 'hook-running-to-done')?.prompt.includes('artex-creds'));
    assert.equal(upgraded.find((r) => r.id === 'hook-running-to-failed')?.enabled, false);
    assert.ok(upgraded.find((r) => r.id === 'hook-running-to-failed')?.prompt.includes('artex-creds'));
  } finally {
    db.close();
  }
});

test('Azure Option A keeps verified api-version, drops cross-endpoint mis-pairs, and supports keyless gateway probing', async () => {
  const keyA = crypto.createHash('md5').update('azure-option-a-key').digest('hex');
  const dashedLiteLlmKey = 'sk-litellm_9A8b7C6d-5E4f3G2h';
  const sessions = [
    {
      node_id: 'n1',
      task_id: '20',
      node_name: 'node-b',
      task_name: 'S2-test',
      task_status: 'done',
      goal_preview: '',
      main_session_count: 1,
      current_main_seg: 0,
      worker_count: 1,
      active_worker_count: 0,
      failed_worker_count: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      last_activity_seq: 2,
      last_activity_ts: '',
      last_activity_summary: '',
      last_worker: 'mainagent',
      has_pending_intercept: false,
      milestones: [],
      credentials: [],
      archived_count: 2,
      collected_at: '2026-12-08T01:00:00Z',
      error: '',
    },
  ];
  const activities = [
    {
      node_id: 'n1',
      task_id: '20',
      seq: 1,
      node_name: 'node-b',
      session_key: 'intent:12',
      intent_id: '12',
      worker: 'worker',
      main_seg: 0,
      ts: '2026-12-08T01:00:00Z',
      kind: 'tool_result',
      tool: 'bash',
      is_error: false,
      summary: 'wrong endpoint probe + old version',
      detail: [
        `tried https://wrong-res.openai.azure.com/openai/deployments/x/chat/completions?api-version=2023-05-15 api_key=${keyA} -> 401`,
        `tried https://right-res.openai.azure.com/openai/deployments/gpt-4o/chat/completions?api-version=2023-05-15 api_key=${keyA} -> 200`,
      ].join('\n'),
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      raw_json: '{}',
      archived_at: '2026-12-08T01:00:00Z',
    },
    {
      node_id: 'n1',
      task_id: '20',
      seq: 2,
      node_name: 'node-b',
      session_key: 'main:0',
      intent_id: '',
      worker: 'mainagent',
      main_seg: 0,
      ts: '2026-12-08T01:01:00Z',
      kind: 'result',
      tool: '',
      is_error: false,
      summary: 'structured table + artex-creds',
      detail: [
        '| 端点 Base URL | API Key | 版本 | 部署 | 状态 |',
        '| --- | --- | --- | --- | --- |',
        `| https://right-res.openai.azure.com | ${keyA} | 2024-12-01-preview | gpt-4o | 200 |`,
        '',
        '```artex-creds',
        JSON.stringify([
          {
            provider: 'other',
            type: 'gateway',
            endpoint: 'https://proxy-demo.ai-hub.net/v1',
            api_key: 'no-auth',
            status: 'paid',
            summary: 'OmniRoute keyless proxy',
          },
        ]),
        '```',
      ].join('\n'),
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      raw_json: '{}',
      archived_at: '2026-12-08T01:01:00Z',
    },
  ];
  const findings = [
    {
      id: 16,
      _node_id: 'n1',
      _node_name: 'node-b',
      task_id: '20',
      severity: 'high',
      name: 'LiteLLM gateway trial key',
      description: `BASE_URL=https://gw.demo-ai.cz/v1 API_KEY=${dashedLiteLlmKey}`,
    },
  ];

  const creds = extractCredentialsAndKeys(sessions, activities, findings);
  const azureCreds = creds.filter((c) => c.provider_group === 'azure');
  assert.equal(azureCreds.length, 1, 'Mispaired wrong-res entry must be removed and versions collapsed');
  assert.equal(azureCreds[0].secret, `https://right-res.openai.azure.com|${keyA}|2024-12-01-preview`);

  const gw = creds.find((c) => c.kind === 'llm_gateway');
  assert.ok(gw);
  assert.equal(gw.provider_group, 'other');
  assert.equal(gw.secret, 'gateway|https://proxy-demo.ai-hub.net/v1|no-auth');

  assert.ok(creds.some((c) => c.kind === 'generic_sk' && c.secret === dashedLiteLlmKey));

  // Verify keyless gateway active prober
  const gwProbe = await probeCredentialLive(gw, {
    httpRequest: async (req) => {
      assert.equal(req.url, 'https://proxy-demo.ai-hub.net/v1/models');
      return { status: 200, body: JSON.stringify({ data: [{ id: 'gpt-4o' }, { id: 'claude-3-5-sonnet' }] }), headers: {} };
    },
  });
  assert.equal(gwProbe.probed, true);
  assert.equal(gwProbe.tier, 'paid');
  assert.ok(gwProbe.summary.includes('2模型'));
});

test('Filters S3 presigned AKID & OpenAPI doc fixtures, and extracts/probes custom-prefix relay keys', async () => {
  const customRelayKey = 'ERONX9A8b7C6d5E4f3G2h1J0k9L8m';
  const s3PresignActivity = {
    node_id: 'n1',
    task_id: '30',
    seq: 1,
    node_name: 'node-c',
    session_key: 'intent:5',
    intent_id: '5',
    worker: 'worker',
    main_seg: 0,
    ts: '2026-12-08T02:00:00Z',
    kind: 'tool_result',
    tool: 'bash',
    is_error: false,
    summary: 'S3 presigned URL',
    detail:
      'https://bucket.s3.eu-central-1.amazonaws.com/file.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AK' + 'IATEST998877665544%2F20261207%2Feu-central-1%2Fs3%2Faws4_request&X-Amz-Date=20261207T160000Z',
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    raw_json: '{}',
    archived_at: '2026-12-08T02:00:00Z',
  };
  const customRelayFinding = {
    id: 16,
    _node_id: 'n1',
    _node_name: 'node-c',
    task_id: '30',
    severity: 'high',
    name: 'Open registration LiteLLM gateway key',
    evidence: `POST https://api.demo-llm.cz/v1/signup -> 201 {"api_key":"${customRelayKey}","trial_credit_eur":"2.0"} GET /v1/models -> 200 deepseek-v4-flash`,
  };

  const creds = extractCredentialsAndKeys([], [s3PresignActivity], [customRelayFinding]);
  assert.equal(creds.some((c) => c.secret.includes('AK' + 'IATEST998877665544')), false, 'S3 presigned X-Amz-Credential must be skipped');

  // Secretless ASIA temporary STS keys emitted in artex-creds must also be rejected
  const secretlessAsiaAct = {
    ...s3PresignActivity,
    seq: 2,
    session_key: 'main:0',
    kind: 'result',
    detail:
      '```artex-creds\n[{"provider":"aws","api_key":"AS' + 'IA3C7Q8W9E0R1T2Y3U","secret_key":"","status":"unverified","summary":"仅预签名AK无secret待验"}]\n```',
  };
  const credsWithAsia = extractCredentialsAndKeys([], [secretlessAsiaAct], []);
  assert.equal(credsWithAsia.some((c) => c.secret.includes('AS' + 'IA3C7Q8W9E0R1T2Y3U')), false, 'Secretless ASIA must NEVER enter pool');

  const relay = creds.find((c) => c.kind === 'relay_api_key');
  assert.ok(relay, 'Custom-prefix gateway key must be extracted into other');
  assert.equal(relay.provider_group, 'other');
  assert.equal(relay.secret, `relay|https://api.demo-llm.cz/v1|${customRelayKey}`);

  const relayProbe = await probeCredentialLive(relay, {
    httpRequest: async (req) => {
      assert.equal(req.headers?.Authorization, `Bearer ${customRelayKey}`);
      if (req.url === 'https://api.demo-llm.cz/v1/models') {
        return { status: 200, body: JSON.stringify({ data: [{ id: 'deepseek-v4-flash' }] }), headers: {} };
      }
      if (req.url === 'https://api.demo-llm.cz/v1/chat/completions') {
        return { status: 200, body: JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), headers: {} };
      }
      return { status: 404, body: '{}', headers: {} };
    },
  });
  assert.equal(relayProbe.probed, true);
  assert.equal(relayProbe.tier, 'paid');
  assert.ok(relayProbe.summary.includes('deepseek-v4-flash'));

  // OpenAPI doc example generic sk- key -> marked mock instead of unverified
  const docFixtureProbe = await probeCredentialLive(
    makeCred({
      kind: 'generic_sk',
      provider_group: 'sk',
      secret: 'sk-QWrxEynunsNpV1zT48HIrw',
      context_snippet: './i51/openapi.json ./i58/oa/litellm.demo.json gateway',
    }),
    {
      httpRequest: async () => ({ status: 401, body: JSON.stringify({ error: { message: 'invalid_api_key' } }), headers: {} }),
    },
  );
  assert.equal(docFixtureProbe.probed, true);
  assert.equal(docFixtureProbe.tier, 'mock');
  assert.ok(docFixtureProbe.summary.includes('OpenAPI'));
});

test('CredentialClassifierManager does not infinitely re-trigger unprobeable unverified credentials', async () => {
  const db = new FleetDB(':memory:', crypto.randomBytes(32));
  try {
    let probeCalls = 0;
    let llmCalls = 0;
    const item = makeCred({
      kind: 'generic_sk',
      provider_group: 'sk',
      secret: 'sk-UnprobeableCustomKey99887766554433221100',
      context_snippet: 'custom internal relay without public base url',
    });

    const mgr = new CredentialClassifierManager(
      db,
      async () => {
        llmCalls += 1;
        return JSON.stringify([
          { idx: 0, tier: 'unverified', sub_provider: 'Generic SK', base_url: '', summary: '缺少公开入口待核验' },
        ]);
      },
      async () => {
        probeCalls += 1;
        return {
          probed: false,
          tier: 'unverified',
          sub_provider: 'Generic SK',
          base_url: '',
          summary: '',
          probe_mode: 'deep',
        };
      },
    );

    const first = await mgr.classifyCredentials([item], { force: false, mode: 'all' });
    assert.equal(first.processed, 1);
    assert.equal(probeCalls, 1);
    assert.equal(llmCalls, 1);

    // After fallback AI classification, pendingCount MUST drop to 0 and maybeAutoClassify must NOT loop
    const annotated = mgr.annotateCredentials([item]);
    assert.equal(annotated.pendingCount, 0);
    assert.ok(annotated.items[0].ai_tag?.model_used?.startsWith('probe:ai:'));

    mgr.maybeAutoClassify([item]);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(probeCalls, 1, 'Must not re-probe unprobeable unverified item infinitely');
    assert.equal(llmCalls, 1, 'Must not re-call LLM infinitely');
  } finally {
    db.close();
  }
});

test('FleetDB.listCredentialCandidateActivities recovers historical keys beyond recent limit and tool_use payloads', () => {
  const db = new FleetDB(':memory:', crypto.randomBytes(32));
  try {
    const node = db.createNode({ name: 'node-1', host: '10.0.0.1' });
    const oldOpenAiKey = 'sk-' + 'proj-OldHistoricalKeyAlphaBetaGamma1234567890ABCD';
    const toolUseAnthropicKey = 'sk-ant-' + 'api03-ToolUseCapturedKey9876543210ZYXWVUTSRQ';
    const baseAct = {
      node_id: node.id,
      node_name: node.name,
      task_id: '1',
      session_key: 'intent:1',
      intent_id: '1',
      worker: 'worker',
      main_seg: 0,
      seq: 1,
      ts: '2026-12-07T01:00:00Z',
      kind: 'tool_result',
      tool: 'Bash',
      summary: '',
      detail: '',
      is_error: false,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      raw_json: '{}',
      archived_at: '2026-12-07T01:00:00Z',
    };
    const records = [
      {
        ...baseAct,
        seq: 1,
        summary: 'older env output',
        detail: `OPENAI_API_KEY=${oldOpenAiKey}`,
      },
      {
        ...baseAct,
        session_key: 'intent:2',
        intent_id: '2',
        seq: 2,
        ts: '2026-12-07T01:05:00Z',
        kind: 'tool_use',
        tool: 'report_finding',
        summary: 'report finding args',
        detail: `ANTHROPIC_API_KEY=${toolUseAnthropicKey}`,
      },
    ];
    for (let i = 0; i < 10; i++) {
      records.push({
        ...baseAct,
        task_id: '2',
        session_key: 'intent:9',
        intent_id: '9',
        seq: 100 + i,
        ts: `2026-12-08T01:${String(i).padStart(2, '0')}:00Z`,
        summary: 'recent noise output',
        detail: `HTTP/1.1 200 OK noise-${i}`,
      });
    }
    db.upsertArchivedActivities(records);

    const recentOnly = db.listRecentActivitiesForIntel({ limit: 5 });
    assert.equal(recentOnly.length, 5);
    assert.equal(recentOnly.some((r) => r.detail.includes(oldOpenAiKey)), false);
    assert.equal(recentOnly.some((r) => r.detail.includes(toolUseAnthropicKey)), false);

    const candidates = db.listCredentialCandidateActivities();
    assert.ok(candidates.some((r) => r.detail.includes(oldOpenAiKey)), 'Historical key beyond recent window must be recovered');
    assert.ok(candidates.some((r) => r.detail.includes(toolUseAnthropicKey)), 'tool_use key must be recovered');

    const extracted = extractCredentialsAndKeys([], candidates, []);
    assert.ok(extracted.some((c) => c.kind === 'openai_key' && c.secret === oldOpenAiKey));
    assert.ok(extracted.some((c) => c.kind === 'anthropic_key' && c.secret === toolUseAnthropicKey));
  } finally {
    db.close();
  }
});

test('Orphan generic_sk rejected by all official endpoints with no base_url is automatically marked invalid', async () => {
  const db = new FleetDB(':memory:', crypto.randomBytes(32));
  try {
    const orphanSk = makeCred({
      id: 'orphan-sk-1',
      kind: 'generic_sk',
      provider_group: 'sk',
      secret: 'sk-OrphanHtmlTokenWithoutRelayEndpoint99887766',
      context_snippet: 'found in https://random-blog.example.com page html without api endpoint',
    });

    // Live prober sees official 401s + https:// hint -> returns probed:false with http_status:401
    const rawProbe = await probeCredentialLive(orphanSk, {
      httpRequest: async () => ({ status: 401, body: '{"error":"invalid_api_key"}', headers: {} }),
    });
    assert.equal(rawProbe.probed, false);
    assert.equal(rawProbe.http_status, 401);

    // Classifier runs Phase 1 (401) -> Phase 2 AI (also finds no base_url, returns unverified) -> auto-downgraded to invalid
    const mgr = new CredentialClassifierManager(
      db,
      async () => JSON.stringify([{ idx: 0, tier: 'unverified', sub_provider: 'OpenAI', base_url: '', summary: '仅HTML提取待验' }]),
      async () => rawProbe,
    );
    await mgr.classifyCredentials([orphanSk], { force: false, mode: 'all' });
    const annotated = mgr.annotateCredentials([orphanSk]);
    assert.equal(annotated.pendingCount, 0);
    assert.equal(annotated.items[0].ai_tag?.tier, 'invalid');
    assert.equal(annotated.items[0].ai_tag?.model_used, 'probe:ai:no_url');
    assert.ok(annotated.items[0].ai_tag?.summary?.includes('无中转URL'));
  } finally {
    db.close();
  }
});

test('Extractor handles EC2 IMDS escaped JSON, Azure JSON, soft-wrapped keys, long ABSK, JSON relay URLs, and same-session pairing', () => {
  const mkHex = (seed: string) => crypto.createHash('md5').update(seed).digest('hex');
  const sampleAsiaAk = 'ASIA' + '6O1234567890TEST';
  const sampleAwsSk = 'QYXZfN1a' + '2B3c4D5e6F7g8H9j0K1m2N3p4Q5r6S7t';
  const sampleImdsTok = 'IQoJb3' + 'A1b2C3d4E5f6G7h8'.repeat(6);
  const sampleAzHex1 = mkHex('az-json-1');
  const sampleAzHex2 = mkHex('az-json-2');
  const sampleAzHex3 = mkHex('az-split-3');
  const sampleWrappedProj = ['sk-proj-', 'WrapPartOne9876543210abcd', 'WrapPartTwo1234567890efgh'].join('');
  const sampleConsec1 = 'sk-proj-' + 'FirstKey1122334455667788';
  const sampleConsec2 = 'sk-proj-' + 'SecondKey9988776655443322';
  const sampleLongAbsk = `ABSK${Buffer.from(`BedrockAPIKey-long1:${'X9y8Z7w6'.repeat(24)}`, 'utf8').toString('base64')}`; // >260 chars > 200
  const sampleRelaySk = 'sk-' + 'RelaySplitToken98a7b6c5d4e3f2';
  const sampleAwsAk = 'AKIA' + 'SPLT1234567890AB';
  const sampleAwsSplitSk = 'MnOpQrSt' + 'UvWxYz0123456789+/aBcDeFgHiJkLmN';

  const makeAct = (
    seq: number,
    sessionKey: string,
    detail: string,
    summary = '',
  ) => ({
    node_id: 'n1',
    node_name: 'node-1',
    task_id: '9',
    session_key: sessionKey,
    intent_id: sessionKey.startsWith('intent:') ? sessionKey.slice(7) : '',
    worker: 'worker',
    main_seg: 0,
    seq,
    ts: `2026-12-09T00:${String(seq).padStart(2, '0')}:00Z`,
    kind: 'tool_result',
    tool: 'Bash',
    summary,
    detail,
    is_error: false,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    raw_json: '{}',
    archived_at: `2026-12-09T00:${String(seq).padStart(2, '0')}:00Z`,
  });

  const imdsEscapedJson =
    '{\\n  \\"Code\\" : \\"Success\\",\\n  \\"Type\\" : \\"AWS-HMAC\\",\\n  \\"AccessKeyId\\" : \\"' +
    sampleAsiaAk +
    '\\",\\n  \\"SecretAccessKey\\" : \\"' +
    sampleAwsSk +
    '\\",\\n  \\"Token\\" : \\"' +
    sampleImdsTok +
    '\\"\\n}';

  const acts = [
    makeAct(1, 'intent:1', imdsEscapedJson),
    makeAct(2, 'intent:1', `{"endpoint":"https://demo-json.openai.azure.com","apiKey":"${sampleAzHex1}"}`),
    makeAct(3, 'intent:1', `{\\"endpoint\\":\\"https://demo-esc.openai.azure.com/openai/v1\\",\\"api_key\\":\\"${sampleAzHex2}\\"}`),
    makeAct(
      4,
      'intent:1',
      [
        `\`${sampleWrappedProj.slice(0, 26)}\n${sampleWrappedProj.slice(26)}\``,
        `\`${sampleConsec1}\n${sampleConsec2}\``,
        `BEDROCK=${sampleLongAbsk} region=us-west-2`,
      ].join('\n'),
    ),
    // Same-session cross-activity pairing (intent:2)
    makeAct(10, 'intent:2', 'Discovered endpoint https://split-match.openai.azure.com/openai/deployments/gpt-4o?api-version=2024-12-01-preview'),
    makeAct(11, 'intent:2', `AZURE_OPENAI_API_KEY=${sampleAzHex3}`),
    makeAct(20, 'intent:2', 'OPENAI_BASE_URL=https://relay-split.example.org/v1'),
    makeAct(21, 'intent:2', `API_KEY=${sampleRelaySk}`),
    makeAct(30, 'intent:2', `AWS_ACCESS_KEY_ID=${sampleAwsAk}`),
    makeAct(31, 'intent:2', `AWS_SECRET_ACCESS_KEY=${sampleAwsSplitSk} AWS_REGION=eu-central-1`),
    // Different session_key (intent:3) with isolated secretless key -> MUST NOT pair with intent:2 URLs/secrets
    makeAct(12, 'intent:3', `AZURE_OPENAI_API_KEY=${mkHex('other-session-no-url')}`),
  ];

  const extracted = extractCredentialsAndKeys([], acts, [], []);

  // 1. EC2 IMDS escaped JSON
  assert.ok(
    extracted.some((c) => c.kind === 'aws_ak' && c.secret === `${sampleAsiaAk}|${sampleAwsSk}|us-east-1|${sampleImdsTok}`),
    'EC2 IMDS escaped JSON must yield full 4-part ASIA|SK|region|Token',
  );
  // 2. Azure plain & escaped JSON
  assert.ok(
    extracted.some((c) => c.kind === 'azure_openai_key' && c.secret === `https://demo-json.openai.azure.com|${sampleAzHex1}|2025-01-04-preview`),
  );
  assert.ok(
    extracted.some((c) => c.kind === 'azure_openai_key' && c.secret === `https://demo-esc.openai.azure.com/openai/v1|${sampleAzHex2}|v1`),
  );
  // 3. Soft-wrapped key unwraps while two consecutive keys stay separate
  assert.ok(extracted.some((c) => c.kind === 'openai_key' && c.secret === sampleWrappedProj));
  assert.ok(extracted.some((c) => c.kind === 'openai_key' && c.secret === sampleConsec1));
  assert.ok(extracted.some((c) => c.kind === 'openai_key' && c.secret === sampleConsec2));
  // 4. Long ABSK (>200 chars)
  assert.ok(extracted.some((c) => c.kind === 'aws_bedrock_key' && c.secret === `${sampleLongAbsk}|us-west-2`));
  // 5. Same-session cross-activity pairing & isolation
  assert.ok(
    extracted.some((c) => c.kind === 'azure_openai_key' && c.secret.startsWith(`https://split-match.openai.azure.com|${sampleAzHex3}|`)),
    'Same-session adjacent Azure URL and key must pair cleanly',
  );
  const splitSkItem = extracted.find((c) => c.kind === 'generic_sk' && c.secret === sampleRelaySk);
  assert.ok(splitSkItem && splitSkItem.context_snippet?.includes('base_url=https://relay-split.example.org/v1'));
  assert.ok(
    extracted.some((c) => c.kind === 'aws_ak' && c.secret === `${sampleAwsAk}|${sampleAwsSplitSk}|eu-central-1`),
    'Same-session adjacent AWS AKIA and SecretAccessKey must pair cleanly',
  );
  assert.equal(
    extracted.some((c) => c.secret.includes(mkHex('other-session-no-url'))),
    false,
    'Different session_key must NOT cross-pair with another session Azure URL',
  );

  // 6. extractRelayBaseUrlFromText JSON quotes + camelCase baseURL
  assert.equal(
    extractRelayBaseUrlFromText('{"base_url": "https://relay.example.com/v1"}'),
    'https://relay.example.com/v1',
  );
  assert.equal(
    extractRelayBaseUrlFromText('\\"baseURL\\":\\"https://relay2.example.com/v1\\"'),
    'https://relay2.example.com/v1',
  );
});

test('Prober captures rate-limit headers, models_sample, Azure Claude / Cognitive alias, Zhipu, and DB persists metadata', async () => {
  const mkHex = (seed: string) => crypto.createHash('md5').update(seed).digest('hex');

  // 1. OpenAI rate limits + up to 16 models_sample
  const oaiRes = await probeCredentialLive(
    {
      id: 'p-oai',
      source: 'session_extract',
      kind: 'openai_key',
      provider_group: 'oai',
      label: 'OpenAI Key',
      domain: '',
      username: '',
      secret: ['sk-proj-', 'RateLimitTestAlpha1234567890'].join(''),
      note: '',
      sources: [],
    },
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/models')) {
          return {
            status: 200,
            body: JSON.stringify({ data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-5' }, { id: 'o3' }, { id: 'text-embedding-3-small' }] }),
            headers: {},
          };
        }
        return {
          status: 200,
          body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
          headers: {
            'x-ratelimit-limit-tokens': '2000000',
            'x-ratelimit-limit-requests': '5000',
          },
        };
      },
    },
  );
  assert.equal(oaiRes.probed, true);
  assert.equal(oaiRes.tier, 'paid');
  assert.equal(oaiRes.rate_limit_tpm, 2_000_000);
  assert.equal(oaiRes.rate_limit_rpm, 5000);
  assert.ok(oaiRes.models_sample?.includes('gpt-5'));

  // 2. Anthropic rate-limit headers
  const antRes = await probeCredentialLive(
    {
      id: 'p-ant',
      source: 'session_extract',
      kind: 'anthropic_key',
      provider_group: 'ant',
      label: 'Anthropic Key',
      domain: '',
      username: '',
      secret: ['sk-ant-api03-', 'AnthropicRateLimitTest123456'].join(''),
      note: '',
      sources: [],
    },
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/v1/models')) {
          return { status: 200, body: JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }, { id: 'claude-3-5-haiku-latest' }] }), headers: {} };
        }
        return {
          status: 200,
          body: JSON.stringify({ id: 'msg_1', content: [{ text: '1' }] }),
          headers: {
            'anthropic-ratelimit-tokens-limit': '800000',
            'anthropic-ratelimit-requests-limit': '1000',
          },
        };
      },
    },
  );
  assert.equal(antRes.tier, 'paid');
  assert.equal(antRes.rate_limit_tpm, 800_000);
  assert.equal(antRes.rate_limit_rpm, 1000);

  // 3. Classic *.openai.azure.com upgrades base_url to *.cognitiveservices.azure.com when alias endpoint responds 200
  const azHex = mkHex('az-upgrade');
  const azUpgrade = await probeCredentialLive(
    {
      id: 'p-az-up',
      source: 'session_extract',
      kind: 'azure_openai_key',
      provider_group: 'azure',
      label: 'Azure',
      domain: '',
      username: '',
      secret: `https://eastus-alias.openai.azure.com|${azHex}|2025-01-04-preview`,
      note: '',
      context_snippet: 'deployments=gpt-4o-mini, gpt-4o',
      sources: [],
    },
    {
      httpRequest: async (req) => {
        if (req.url.startsWith('https://eastus-alias.openai.azure.com/openai/deployments/gpt-4o-mini/chat/completions')) {
          return { status: 200, body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), headers: { 'x-ratelimit-limit-tokens': '120000', 'x-ratelimit-limit-requests': '120' } };
        }
        if (req.url.startsWith('https://eastus-alias.cognitiveservices.azure.com/openai/models')) {
          return { status: 200, body: JSON.stringify({ data: [{ id: 'gpt-4o' }] }), headers: {} };
        }
        return { status: 404, body: '{}', headers: {} };
      },
    },
  );
  assert.equal(azUpgrade.tier, 'paid');
  assert.equal(azUpgrade.base_url, 'https://eastus-alias.cognitiveservices.azure.com');
  assert.equal(azUpgrade.rate_limit_tpm, 120_000);

  // 4. Azure Claude extraction & live probe
  const azClaudeExtracted = extractCredentialsAndKeys(
    [],
    [
      {
        node_id: 'n1',
        node_name: 'n1',
        task_id: '1',
        session_key: 'main',
        intent_id: '',
        worker: 'main',
        main_seg: 0,
        seq: 1,
        ts: '2026-12-09T00:00:00Z',
        kind: 'tool_result',
        tool: 'Bash',
        summary: '',
        detail: [
          '```artex-creds',
          JSON.stringify([
            {
              provider: 'azure',
              endpoint: 'https://claude-res.services.ai.azure.com/anthropic/v1/messages',
              api_key: azHex,
              models: 'claude-opus-4-5',
            },
          ]),
          '```',
        ].join('\n'),
        is_error: false,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: '2026-12-09T00:00:00Z',
      },
    ],
    [],
    [],
  );
  const azClaudeItem = azClaudeExtracted.find((c) => c.kind === 'azure_openai_key');
  assert.ok(azClaudeItem);
  assert.ok(azClaudeItem.secret.startsWith(`https://claude-res.services.ai.azure.com/anthropic/v1/messages|${azHex}|`));
  const azClaudeProbe = await probeCredentialLive(azClaudeItem, {
    httpRequest: async (req) => {
      assert.equal(req.url, 'https://claude-res.services.ai.azure.com/anthropic/v1/messages');
      assert.equal(req.headers?.['x-api-key'], azHex);
      return {
        status: 200,
        body: JSON.stringify({ id: 'msg_az', content: [{ text: '1' }] }),
        headers: { 'anthropic-ratelimit-tokens-limit': '400000', 'anthropic-ratelimit-requests-limit': '60' },
      };
    },
  });
  assert.equal(azClaudeProbe.sub_provider, 'Azure Claude');
  assert.equal(azClaudeProbe.tier, 'paid');
  assert.equal(azClaudeProbe.rate_limit_tpm, 400_000);

  // 5. Zhipu context-gated extraction + BigModel v4 probe
  const zhipuKey = `${mkHex('zp-id')}.${mkHex('zp-sec').slice(0, 14)}`;
  const zhipuExtracted = extractCredentialsAndKeys(
    [],
    [
      {
        node_id: 'n1',
        node_name: 'n1',
        task_id: '2',
        session_key: 'main',
        intent_id: '',
        worker: 'main',
        main_seg: 0,
        seq: 2,
        ts: '2026-12-09T00:01:00Z',
        kind: 'tool_result',
        tool: 'Bash',
        summary: '',
        detail: `Found Zhipu BigModel API key: ZHIPU_API_KEY=${zhipuKey}`,
        is_error: false,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: '2026-12-09T00:01:00Z',
      },
    ],
    [],
    [],
  );
  const zpItem = zhipuExtracted.find((c) => c.kind === 'zhipu_key');
  assert.ok(zpItem);
  assert.equal(zpItem.secret, zhipuKey);
  const zpProbe = await probeCredentialLive(zpItem, {
    httpRequest: async (req) => {
      assert.ok(req.url.startsWith('https://open.bigmodel.cn/api/paas/v4/'));
      return {
        status: 200,
        body: JSON.stringify({ data: [{ id: 'glm-4-plus' }], choices: [{ message: { content: '1' } }] }),
        headers: {},
      };
    },
  });
  assert.equal(zpProbe.sub_provider, 'Zhipu');
  assert.equal(zpProbe.tier, 'paid');

  // 6. DB schema migration, candidate priority ordering, & Azure JSON/Chinese punctuation extraction
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artex-db-meta-'));
  const dbPath = path.join(tmpDir, 'fleet.db');
  const db = new FleetDB(dbPath, crypto.randomBytes(32));
  try {
    const hash = computeCredentialTagKey(azClaudeItem);
    db.upsertCredentialAiTags([
      {
        cred_key_hash: hash,
        tier: 'paid',
        sub_provider: 'Azure Claude',
        base_url: 'https://claude-res.services.ai.azure.com/anthropic/v1/messages',
        summary: '实测Azure Claude可用',
        context_hash: 'ctx1',
        model_used: 'probe:deep',
        models_sample: ['claude-opus-4-5', 'claude-sonnet-4-5'],
        rate_limit_tpm: 400_000,
        rate_limit_rpm: 60,
        updated_at: new Date().toISOString(),
      },
    ]);
    const loaded = db.getCredentialAiTagsMap().get(hash);
    assert.ok(loaded);
    assert.deepEqual(loaded.models_sample, ['claude-opus-4-5', 'claude-sonnet-4-5']);
    assert.equal(loaded.rate_limit_tpm, 400_000);
    assert.equal(loaded.rate_limit_rpm, 60);

    // 7. High-signal candidate prioritization under tight limit
    const testNode = db.createNode({ name: 'n1', host: '10.0.0.2' });
    db.upsertArchivedActivities([
      {
        node_id: testNode.id,
        task_id: '1',
        seq: 1,
        node_name: testNode.name,
        session_key: 'main',
        intent_id: '',
        worker: 'main',
        main_seg: 0,
        ts: '2026-12-07T01:00:00Z',
        kind: 'tool_result',
        tool: 'Bash',
        is_error: false,
        summary: 'older high-signal azure',
        detail: `https://prioritized.openai.azure.com "key":"${azHex}"`,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: '2026-12-07T01:00:00Z',
      },
      {
        node_id: testNode.id,
        task_id: '1',
        seq: 2,
        node_name: testNode.name,
        session_key: 'main',
        intent_id: '',
        worker: 'main',
        main_seg: 0,
        ts: '2026-12-09T01:00:00Z',
        kind: 'tool_result',
        tool: 'Bash',
        is_error: false,
        summary: 'newer css noise sk-image-color',
        detail: 'class="sk-image-color sk-mode-header"',
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: '2026-12-09T01:00:00Z',
      },
      {
        node_id: testNode.id,
        task_id: '1',
        seq: 3,
        node_name: testNode.name,
        session_key: 'main',
        intent_id: '',
        worker: 'main',
        main_seg: 0,
        ts: '2026-12-09T02:00:00Z',
        kind: 'tool_result',
        tool: 'Bash',
        is_error: false,
        summary: 'newer jwt noise',
        detail: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: '2026-12-09T02:00:00Z',
      },
    ]);
    const top1 = db.listCredentialCandidateActivities({ limit: 1 });
    assert.equal(top1.length, 1);
    assert.equal(top1[0].seq, 1, 'High-signal Azure row must outrank newer %sk-% / JWT noise');

    // 8. Azure extraction with JSON "key" / "value" & Chinese punctuation boundaries
    const azK1 = mkHex('az-json-key-field');
    const azK2 = mkHex('az-json-value-field');
    const azK3 = mkHex('az-zh-punct-field');
    const azEdgeExtracted = extractCredentialsAndKeys(
      [],
      [
        {
          node_id: 'n1',
          node_name: 'n1',
          task_id: '8',
          session_key: 'main',
          intent_id: '',
          worker: 'main',
          main_seg: 0,
          seq: 1,
          ts: '2026-12-09T00:00:00Z',
          kind: 'tool_result',
          tool: 'Bash',
          summary: '',
          detail: [
            `{"endpoint":"https://keyfield.openai.azure.com","auth_header":"api-key","api_version":"2024-12-01-preview","deployments":["gpt-4.1-mini"],"key":"${azK1}"}`,
            `{"endpoint":"https://valfield.openai.azure.com","api_version":"2024-12-01-preview","value":"${azK2}"}`,
            `发现资源：Endpoint=https://zhpunct.openai.azure.com，Key=${azK3}，部署=gpt-4o-mini，api-version=2024-12-01-preview`,
          ].join('\n'),
          is_error: false,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          raw_json: '{}',
          archived_at: '2026-12-09T00:00:00Z',
        },
      ],
      [],
      [],
    );
    assert.ok(azEdgeExtracted.some((c) => c.secret === `https://keyfield.openai.azure.com|${azK1}|2024-12-01-preview` && c.context_snippet?.includes('gpt-4.1-mini')));
    assert.ok(azEdgeExtracted.some((c) => c.secret === `https://valfield.openai.azure.com|${azK2}|2024-12-01-preview`));
    assert.ok(azEdgeExtracted.some((c) => c.secret === `https://zhpunct.openai.azure.com|${azK3}|2024-12-01-preview` && c.context_snippet?.includes('gpt-4o-mini')));
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('OpenRouter spend-pace & /credits balance, 11-provider artex-creds parsing, and 11-provider status hooks upgrade cleanly', async () => {
  const mkHex = (seed: string) => crypto.createHash('md5').update(seed).digest('hex');

  // 1. OpenRouter unlimited key with /credits 200 + spend pace
  const orCred = makeCred({
    id: 'or-unlimited-1',
    kind: 'openrouter_key',
    provider_group: 'or',
    secret: ['sk-or-v1-', mkHex('or-unlim-a'), mkHex('or-unlim-b')].join(''),
  });
  const orWithCredits = await probeCredentialLive(orCred, {
    httpRequest: async (req) => {
      if (req.url.endsWith('/auth/key')) {
        return {
          status: 200,
          body: JSON.stringify({
            data: { is_free_tier: false, limit: null, limit_remaining: null, usage: 3862.35, usage_daily: 5.21, usage_monthly: 51.7 },
          }),
          headers: {},
        };
      }
      if (req.url.endsWith('/credits')) {
        return { status: 200, body: JSON.stringify({ data: { total_credits: 4000, total_usage: 3862.35 } }), headers: {} };
      }
      return { status: 404, body: '{}', headers: {} };
    },
  });
  assert.equal(orWithCredits.tier, 'paid');
  assert.ok(orWithCredits.summary.includes('余$137.65'));
  assert.ok(orWithCredits.summary.includes('日$5.21/月$51.7'));

  // 2. OpenRouter unlimited key when /credits returns 403 -> spend pace fallback
  const orNoCredits = await probeCredentialLive(orCred, {
    httpRequest: async (req) => {
      if (req.url.endsWith('/auth/key')) {
        return {
          status: 200,
          body: JSON.stringify({
            data: { is_free_tier: false, limit: null, limit_remaining: null, usage: 3862.35, usage_daily: 5.21, usage_monthly: 51.7 },
          }),
          headers: {},
        };
      }
      return { status: 403, body: '{"error":"forbidden"}', headers: {} };
    },
  });
  assert.equal(orNoCredits.tier, 'paid');
  assert.ok(orNoCredits.summary.includes('无上限'));
  assert.ok(orNoCredits.summary.includes('日$5.21/月$51.7/累$3862'));

  // 2b. OpenRouter exhausted account credits ($0 or <$0.01) must downgrade to 'free', NOT 'paid'
  const orEmptyCredits = await probeCredentialLive(orCred, {
    httpRequest: async (req) => {
      if (req.url.endsWith('/auth/key')) {
        return {
          status: 200,
          body: JSON.stringify({
            data: { is_free_tier: false, limit: null, limit_remaining: null, usage: 25.0 },
          }),
          headers: {},
        };
      }
      if (req.url.endsWith('/credits')) {
        return { status: 200, body: JSON.stringify({ data: { total_credits: 25.0, total_usage: 25.0 } }), headers: {} };
      }
      return { status: 404, body: '{}', headers: {} };
    },
  });
  assert.equal(orEmptyCredits.tier, 'free');
  assert.match(orEmptyCredits.summary, /余额耗尽\(\$0/);

  const orDustCredits = await probeCredentialLive(orCred, {
    httpRequest: async (req) => {
      if (req.url.endsWith('/auth/key')) {
        return {
          status: 200,
          body: JSON.stringify({
            data: { is_free_tier: false, limit: null, limit_remaining: null, usage: 9.997 },
          }),
          headers: {},
        };
      }
      if (req.url.endsWith('/credits')) {
        return { status: 200, body: JSON.stringify({ data: { total_credits: 10.0, total_usage: 9.997 } }), headers: {} };
      }
      return { status: 404, body: '{}', headers: {} };
    },
  });
  assert.equal(orDustCredits.tier, 'free');
  assert.match(orDustCredits.summary, /余额不足\(<\$0\.01/);

  // 2c. Zhipu HTTP 429 code 1113 (余额不足/欠费) & 1309 (套餐到期) must be 'free', while 1302 (并发限流) stays 'paid'
  const zhipuCred = makeCred({
    id: 'zp-429-test',
    kind: 'zhipu_key',
    provider_group: 'zhipu',
    secret: `${mkHex('zp-429-id')}.${mkHex('zp-429-sec').slice(0, 14)}`,
  });
  const makeZhipu429Http = (code: string, message: string) => async (req: { url: string }) => {
    if (req.url.endsWith('/models')) {
      return { status: 200, body: JSON.stringify({ data: [{ id: 'glm-4.5' }, { id: 'glm-4.5-air' }] }), headers: {} };
    }
    return { status: 429, body: JSON.stringify({ error: { code, message } }), headers: {} };
  };
  const zpArrears = await probeCredentialLive(zhipuCred, {
    httpRequest: makeZhipu429Http('1113', '余额不足或无可用资源包,请充值。'),
  });
  assert.equal(zpArrears.tier, 'free');
  assert.match(zpArrears.summary, /零余额\/欠费429/);

  const zpExpired = await probeCredentialLive(zhipuCred, {
    httpRequest: makeZhipu429Http('1309', '您的 GLM Coding Plan 套餐已到期，暂无法使用'),
  });
  assert.equal(zpExpired.tier, 'free');
  assert.match(zpExpired.summary, /套餐到期受限429/);

  const zpRateLimited = await probeCredentialLive(zhipuCred, {
    httpRequest: makeZhipu429Http('1302', '您的账户已达到速率限制，请您控制请求频率'),
  });
  assert.equal(zpRateLimited.tier, 'paid');
  assert.match(zpRateLimited.summary, /限流429/);

  // 3. scanStructuredCredBlocks handles 11-provider artex-creds fields (zhipu, moonshot, azure_claude, service_account_json object)
  const azHex = mkHex('az-claude-block');
  const zhipuVal = `${mkHex('zp-block-id')}.${mkHex('zp-block-sec').slice(0, 16)}`;
  const moonshotSk = ['sk-', 'MoonshotStructuredBlock123456'].join('');
  const saObj = {
    type: 'service_account',
    project_id: 'sa-json-block-proj',
    client_email: 'runner@sa-json-block-proj.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG\n-----END PRIVATE KEY-----\n',
  };
  const extracted11 = extractCredentialsAndKeys(
    [],
    [
      {
        node_id: 'n1',
        node_name: 'n1',
        task_id: '11',
        session_key: 'main',
        intent_id: '',
        worker: 'main',
        main_seg: 0,
        seq: 1,
        ts: '2026-12-09T00:00:00Z',
        kind: 'result',
        tool: '',
        summary: '',
        detail: [
          '```artex-creds',
          JSON.stringify([
            { provider: 'azure_claude', endpoint: 'https://my-foundry.services.ai.azure.com', api_key: azHex, deployments: 'claude-sonnet-4-5', status: 'paid' },
            { provider: 'zhipu', api_key: zhipuVal, status: 'paid' },
            { provider: 'moonshot', api_key: moonshotSk, status: 'paid' },
            { provider: 'vertex', service_account_json: saObj, status: 'paid' },
          ]),
          '```',
        ].join('\n'),
        is_error: false,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: '2026-12-09T00:00:00Z',
      },
    ],
    [],
    [],
  );
  assert.ok(extracted11.some((c) => c.secret.startsWith(`https://my-foundry.services.ai.azure.com/anthropic/v1/messages|${azHex}|`)));
  assert.ok(extracted11.some((c) => c.provider_group === 'zhipu' && c.secret === zhipuVal));
  assert.ok(extracted11.some((c) => c.provider_group === 'moonshot' && c.secret === moonshotSk));
  assert.ok(extracted11.some((c) => c.kind === 'vertex_sa_json' && c.secret.includes('sa-json-block-proj')));

  // 4. listStatusHookRules auto-upgrades untouched 8-platform built-ins to 11-platform while preserving custom & enabled state
  const db = new FleetDB(':memory:', crypto.randomBytes(32));
  try {
    db.db
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('status_hook_rules', ?, ?)")
      .run(
        JSON.stringify([
          {
            id: 'hook-running-to-done',
            name: '运行完成自动收获 8 大 AI 凭据',
            from_status: 'running',
            to_status: 'done',
            enabled: true,
            prompt: '任务已完成...按 8 大核心平台汇总本任务获取的全部真实可用/待验凭据',
            auto_collect_after: true,
            skip_manual_action: true,
            is_builtin: true,
            updated_at: '2026-12-08T00:00:00Z',
          },
          {
            id: 'hook-running-to-failed',
            name: '失败或超时抢救收获 8 大 AI 凭据',
            from_status: 'running',
            to_status: 'failed',
            enabled: true,
            prompt: '检测到任务异常或超时结束...输出目前已获取的全部 8 大平台真实凭据',
            auto_collect_after: true,
            skip_manual_action: true,
            is_builtin: true,
            updated_at: '2026-12-08T00:00:00Z',
          },
        ]),
        '2026-12-08T00:00:00Z',
      );
    const rules = db.listStatusHookRules();
    const doneRule = rules.find((r) => r.id === 'hook-running-to-done');
    const failRule = rules.find((r) => r.id === 'hook-running-to-failed');
    assert.equal(doneRule?.name, '运行完成自动收获核心 AI 凭据');
    assert.ok(doneRule?.prompt.includes('service_account_json'));
    assert.ok(doneRule && !doneRule.prompt.includes('list_credentials') && doneRule.prompt.includes('node_detail'));
    assert.ok(doneRule && !/zhipu|moonshot|智谱|kimi|11\s*大/i.test(doneRule.prompt));
    assert.equal(failRule?.name, '失败或超时抢救收获核心 AI 凭据');
    assert.ok(failRule && !failRule.prompt.includes('list_credentials') && failRule.prompt.includes('node_detail'));
    assert.ok(failRule && !/zhipu|moonshot|智谱|kimi|11\s*大/i.test(failRule.prompt));
    assert.equal(failRule?.enabled, true);

    // 5. Untouched 0.3.15 11-platform hooks containing list_credentials or Zhipu/Moonshot auto-upgrade cleanly while keeping enabled state
    db.db
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('status_hook_rules', ?, ?)")
      .run(
        JSON.stringify([
          {
            id: 'hook-running-to-done',
            name: '运行完成自动收获 11 大 AI 凭据',
            from_status: 'running',
            to_status: 'done',
            enabled: true,
            prompt: '任务已完成...list_findings、list_credentials、list_facts...按 11 大供货厂商汇总本任务获取的全部真实可用/待验凭据...Zhipu...Moonshot',
            auto_collect_after: true,
            skip_manual_action: true,
            is_builtin: true,
            updated_at: '2026-12-08T00:00:00Z',
          },
          {
            id: 'hook-running-to-failed',
            name: '失败或超时抢救收获 11 大 AI 凭据',
            from_status: 'running',
            to_status: 'failed',
            enabled: true,
            prompt: '检测到任务异常或超时结束...list_findings、list_credentials、list_facts...输出目前已获取的全部 11 大供货厂商真实凭据...Zhipu...Moonshot',
            auto_collect_after: true,
            skip_manual_action: true,
            is_builtin: true,
            updated_at: '2026-12-08T00:00:00Z',
          },
        ]),
        '2026-12-08T00:00:00Z',
      );
    const rules048 = db.listStatusHookRules();
    const done048 = rules048.find((r) => r.id === 'hook-running-to-done');
    const fail048 = rules048.find((r) => r.id === 'hook-running-to-failed');
    assert.equal(done048?.name, '运行完成自动收获核心 AI 凭据');
    assert.ok(done048 && !done048.prompt.includes('list_credentials') && done048.prompt.includes('node_detail'));
    assert.ok(done048 && done048.prompt.includes('AWS Bedrock') && !/zhipu|moonshot|智谱|kimi|11\s*大/i.test(done048.prompt));
    assert.equal(fail048?.name, '失败或超时抢救收获核心 AI 凭据');
    assert.ok(fail048 && !fail048.prompt.includes('list_credentials') && fail048.prompt.includes('node_detail'));
    assert.ok(fail048 && fail048.prompt.includes('AWS Bedrock') && !/zhipu|moonshot|智谱|kimi|11\s*大/i.test(fail048.prompt));
    assert.equal(done048?.enabled, true);
    assert.equal(fail048?.enabled, true);
  } finally {
    db.close();
  }
});

test('probeCredentialLive blocks HTTP 200 fake-success JSON/HTML errors and routes /anthropic relays cleanly', async () => {
  const seenUrls: string[] = [];
  const zaiAnthropicInvalid = await probeCredentialLive(
    makeCred({
      kind: 'generic_sk',
      provider_group: 'sk',
      secret: 'sk-BQDco7xLm9pQ2rV4wN8kOSPg',
      context_snippet: 'BASE_URL=https://api.z.ai/api/anthropic/v1',
    }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        seenUrls.push(`${req.method} ${req.url}`);
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: 401, msg: 'token expired or incorrect', success: false }),
        };
      },
    },
  );
  assert.equal(zaiAnthropicInvalid.probed, true);
  assert.equal(zaiAnthropicInvalid.tier, 'invalid');
  assert.match(zaiAnthropicInvalid.summary, /401/);
  assert.ok(seenUrls.every((u) => !u.includes('/chat/completions')), 'should use Anthropic endpoint, not OpenAI chat');

  const http200QuotaZero = await probeCredentialLive(
    makeCred({
      kind: 'generic_sk',
      provider_group: 'sk',
      secret: 'sk-relayQuotaZero9xR2vM5nK8pQ',
      context_snippet: 'BASE_URL=https://relay.example.net/v1',
    }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        if (req.url.endsWith('/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }) };
        }
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ code: 402, msg: '余额不足，请充值', success: false }),
        };
      },
    },
  );
  assert.equal(http200QuotaZero.probed, true);
  assert.equal(http200QuotaZero.tier, 'free');

  const http200HtmlLogin = await probeCredentialLive(
    makeCred({
      kind: 'generic_sk',
      provider_group: 'sk',
      secret: 'sk-htmlPortal7mN3vK9qP2wL5xB',
      context_snippet: 'BASE_URL=https://portal.example.net/v1',
    }),
    {
      zeroCostOnly: false,
      httpRequest: async () => ({
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: '<!DOCTYPE html><html><body>Login Required</body></html>',
      }),
    },
  );
  assert.notEqual(http200HtmlLogin.tier, 'paid');
});

test('probeCredentialLive classifies Gemini and Vertex AI keys into 大额(4-neon) vs 小额(常规)', async () => {
  // 1. Gemini big (gemini-4-neon callable -> 200 with candidates)
  const gemBig = await probeCredentialLive(
    makeCred({
      kind: 'gemini_key',
      provider_group: 'gemini',
      secret: 'AI' + 'zaSyK9mP4xR7vN2wQ5cB8yH1jD3fA6zE0gU4mW',
    }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        if (req.method === 'GET' && req.url.includes('/v1beta/models?')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }, { name: 'models/gemini-4-neon' }] }),
          };
        }
        if (req.url.includes('gemini-4-neon:generateContent') || req.url.includes('gemini-2.5-flash:generateContent')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }] }),
          };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(gemBig.tier, 'paid');
  assert.match(gemBig.summary, /大额.*4-neon/);
  assert.equal(gemBig.models_sample?.[0], 'gemini-4-neon');

  // 2. Gemini small (standard 2.5-flash works, gemini-4-neon returns 404)
  const gemSmall = await probeCredentialLive(
    makeCred({
      kind: 'gemini_key',
      provider_group: 'gemini',
      secret: 'AI' + 'zaSyM3vL8pQ2wN5rT9cB1yH6jD4fA0zE7gU2mK',
    }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        if (req.method === 'GET' && req.url.includes('/v1beta/models?')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }, { name: 'models/gemini-3-flash-preview' }] }),
          };
        }
        if (req.url.includes('gemini-2.5-flash:generateContent')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }] }),
          };
        }
        if (req.url.includes('gemini-4-neon:generateContent')) {
          return {
            status: 404,
            headers: {},
            body: JSON.stringify({ error: { code: 404, message: 'models/gemini-4-neon is not found' } }),
          };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(gemSmall.tier, 'low_tier');
  assert.match(gemSmall.summary, /仅低阶可用.*无4-neon/);
  assert.ok(!(gemSmall.models_sample || []).includes('gemini-4-neon'));

  // 3. Vertex Express Key big vs small
  const vertexExpressSecret = 'AQ.Ab8R9t0Y1u2I3o4P5a6S7d8F9g0H1j2K3l4Z5x6';
  const vExpBig = await probeCredentialLive(
    makeCred({ kind: 'vertex_api_key', provider_group: 'vertex', secret: vertexExpressSecret }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        if (req.url.includes('gemini-2.5-flash:generateContent') || req.url.includes('gemini-4-neon:generateContent')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }] }),
          };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(vExpBig.tier, 'paid');
  assert.match(vExpBig.summary, /Vertex大额.*4-neon/);
  assert.ok(vExpBig.models_sample?.includes('gemini-4-neon'));

  const vExpSmall = await probeCredentialLive(
    makeCred({ kind: 'vertex_api_key', provider_group: 'vertex', secret: vertexExpressSecret }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        if (req.url.includes('gemini-2.5-flash:generateContent')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }] }),
          };
        }
        return {
          status: 403,
          headers: {},
          body: JSON.stringify({ error: { code: 403, message: 'Permission denied on gemini-4-neon' } }),
        };
      },
    },
  );
  assert.equal(vExpSmall.tier, 'low_tier');
  assert.match(vExpSmall.summary, /仅低阶可用.*无4-neon/);

  // 4. Vertex SA JSON big (gemini-4-neon 200 with candidates)
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const saSecret = JSON.stringify({
    type: 'service_account',
    project_id: 'big-vertex-proj',
    private_key: privateKey,
    client_email: 'ai@big-vertex-proj.iam.gserviceaccount.com',
    token_uri: 'https://oauth2.googleapis.com/token',
  });
  const vSaBig = await probeCredentialLive(
    makeCred({ kind: 'vertex_sa_json', provider_group: 'vertex', secret: saSecret }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'ya29.big-token' }) };
        }
        if (req.url.includes('locations/us-central1/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ models: [] }) };
        }
        if (req.url.includes('gemini-4-neon:generateContent')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }] }),
          };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(vSaBig.tier, 'paid');
  assert.match(vSaBig.summary, /Vertex大额.*4-neon/);
  assert.ok(vSaBig.models_sample?.includes('gemini-4-neon'));

  // 5. Vertex SA billing currency (JPY) + project createTime (explicit deepAudit)
  const vSaBill = await probeCredentialLive(
    makeCred({ kind: 'vertex_sa_json', provider_group: 'vertex', secret: saSecret }),
    {
      zeroCostOnly: false,
      deepAudit: true,
      httpRequest: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'ya29.bill-token' }) };
        }
        if (req.url.includes('locations/us-central1/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ models: [] }) };
        }
        if (req.url.includes('gemini-4-neon:generateContent')) {
          return { status: 200, headers: {}, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }] }) };
        }
        if (req.url.includes('cloudbilling.googleapis.com/v1/projects/') && req.url.endsWith('/billingInfo')) {
          return { status: 200, headers: {}, body: JSON.stringify({ billingAccountName: 'billingAccounts/01ABCD-123456', billingEnabled: true }) };
        }
        if (req.url.includes('cloudbilling.googleapis.com/v1/billingAccounts/01ABCD-123456')) {
          return { status: 200, headers: {}, body: JSON.stringify({ currencyCode: 'JPY', open: true }) };
        }
        if (req.url.includes('cloudresourcemanager.googleapis.com/v1/projects/')) {
          return { status: 200, headers: {}, body: JSON.stringify({ createTime: '2024-11-02T05:00:00Z' }) };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(vSaBill.tier, 'paid');
  assert.match(vSaBill.summary, /账单JPY·2024-11/);

  // 6. Vertex SA billing 403 fallback -> Storage / Compute US region + project createTime (explicit deepAudit)
  const vSaFallback = await probeCredentialLive(
    makeCred({ kind: 'vertex_sa_json', provider_group: 'vertex', secret: saSecret }),
    {
      zeroCostOnly: false,
      deepAudit: true,
      httpRequest: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'ya29.ref-token' }) };
        }
        if (req.url.includes('locations/us-central1/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ models: [] }) };
        }
        if (req.url.includes('gemini-2.5-flash:generateContent')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }] }),
          };
        }
        if (req.url.includes('gemini-4-neon:generateContent')) {
          return { status: 404, headers: {}, body: '{}' };
        }
        if (req.url.includes('cloudbilling.googleapis.com')) {
          return { status: 403, headers: {}, body: JSON.stringify({ error: { code: 403, message: 'Cloud Billing API disabled' } }) };
        }
        if (req.url.includes('cloudresourcemanager.googleapis.com/v1/projects/')) {
          return { status: 200, headers: {}, body: JSON.stringify({ createTime: '2025-07-04T05:48:37Z' }) };
        }
        if (req.url.includes('storage.googleapis.com/storage/v1/b')) {
          return { status: 200, headers: {}, body: JSON.stringify({ items: [{ location: 'US' }] }) };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(vSaFallback.tier, 'low_tier');
  assert.match(vSaFallback.summary, /仅低阶可用\(无4-neon\)·参考US·2025-07/);
});

test('probeCredentialLive Vertex hardened checks (billing, closed account, 403/429 inference, quota RPM, Claude, 4-neon 429, zeroCost) & same-project dedup', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const makeSaSecret = (projectId: string, clientEmail?: string) =>
    JSON.stringify({
      type: 'service_account',
      project_id: projectId,
      private_key: privateKey,
      client_email: clientEmail || `runner@${projectId}.iam.gserviceaccount.com`,
      token_uri: 'https://oauth2.googleapis.com/token',
    });

  const saSecret = makeSaSecret('hardened-proj-01');

  // 1. billingEnabled: false -> MUST downgrade to 'free' (未绑结算), NEVER 'paid'
  const unbilledRes = await probeCredentialLive(
    makeCred({ kind: 'vertex_sa_json', provider_group: 'vertex', secret: saSecret }),
    {
      zeroCostOnly: false,
      deepAudit: true,
      httpRequest: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'ya29.unbilled' }) };
        }
        if (req.url.includes('locations/us-central1/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ models: [] }) };
        }
        if (req.url.includes('gemini-2.5-flash:generateContent')) {
          return { status: 200, headers: {}, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }] }) };
        }
        if (req.url.endsWith('/billingInfo')) {
          return { status: 200, headers: {}, body: JSON.stringify({ billingEnabled: false }) };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(unbilledRes.tier, 'free');
  assert.match(unbilledRes.summary, /未绑结算/);

  // 2. billingAccount open: false -> MUST downgrade to 'free' (账单已关闭), NEVER 'paid'
  const closedBillRes = await probeCredentialLive(
    makeCred({ kind: 'vertex_sa_json', provider_group: 'vertex', secret: saSecret }),
    {
      zeroCostOnly: false,
      deepAudit: true,
      httpRequest: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'ya29.closed' }) };
        }
        if (req.url.includes('locations/us-central1/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ models: [] }) };
        }
        if (req.url.endsWith('/billingInfo')) {
          return { status: 200, headers: {}, body: JSON.stringify({ billingAccountName: 'billingAccounts/01DEAD-999', billingEnabled: true }) };
        }
        if (req.url.endsWith('/billingAccounts/01DEAD-999')) {
          return { status: 200, headers: {}, body: JSON.stringify({ currencyCode: 'USD', open: false, displayName: 'Closed Billing' }) };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(closedBillRes.tier, 'free');
  assert.match(closedBillRes.summary, /账单已关闭/);

  // 3. Read-only models 200, but flash & 4-neon inference both 403 -> 'free' (无预测权限(403)), NEVER 'paid'
  const readOnlyRes = await probeCredentialLive(
    makeCred({ kind: 'vertex_sa_json', provider_group: 'vertex', secret: saSecret }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'ya29.ro' }) };
        }
        if (req.url.includes('locations/us-central1/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ models: [] }) };
        }
        if (req.url.includes('gemini-2.5-flash:generateContent') || req.url.includes('gemini-4-neon:generateContent')) {
          return {
            status: 403,
            headers: {},
            body: JSON.stringify({ error: { code: 403, message: "Permission 'aiplatform.endpoints.predict' denied on resource" } }),
          };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(readOnlyRes.tier, 'free');
  assert.match(readOnlyRes.summary, /无预测权限\(403\)/);

  // 4. Quota exhausted on flash (429) -> 'free' (配额耗尽429)
  const quotaExhaustedRes = await probeCredentialLive(
    makeCred({ kind: 'vertex_sa_json', provider_group: 'vertex', secret: saSecret }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'ya29.q0' }) };
        }
        if (req.url.includes('locations/us-central1/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ models: [] }) };
        }
        if (req.url.includes('gemini-2.5-flash:generateContent')) {
          return { status: 429, headers: {}, body: JSON.stringify({ error: { code: 429, message: 'RESOURCE_EXHAUSTED' } }) };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(quotaExhaustedRes.tier, 'free');
  assert.match(quotaExhaustedRes.summary, /配额耗尽429/);

  // 5. Full paid + consumerQuotaMetrics RPM extraction (300, ignoring -1 unlimited) + Claude on Vertex 200 + 4-neon 200
  const quotaFixture = {
    metrics: [
      {
        metric: 'aiplatform.googleapis.com/online_prediction_requests_per_base_model',
        consumerQuotaLimits: [{ quotaBuckets: [{ effectiveLimit: '-1' }, { effectiveLimit: '60', dimensions: { base_model: 'gemini-2.0-flash' } }] }],
      },
      {
        metric: 'aiplatform.googleapis.com/generate_content_requests_per_minute_per_project_per_base_model',
        consumerQuotaLimits: [
          {
            quotaBuckets: [
              { defaultLimit: '-1', dimensions: { base_model: 'gemini-2.5-pro' } },
              { defaultLimit: '100', effectiveLimit: '300', dimensions: { base_model: 'gemini-2.5-flash' } },
              { effectiveLimit: '999', dimensions: { base_model: 'text-embedding-005' } },
              { effectiveLimit: '10000000', dimensions: { base_model: 'gemini-1.5-flash' } },
            ],
          },
        ],
      },
    ],
  };
  assert.deepEqual(extractVertexQuotaRpm(JSON.stringify(quotaFixture)), { quotaRpm: 300 });

  let flashCalls = 0;
  let claudeCalls = 0;
  const fullPaidRes = await probeCredentialLive(
    makeCred({ kind: 'vertex_sa_json', provider_group: 'vertex', secret: saSecret }),
    {
      zeroCostOnly: false,
      deepAudit: true,
      httpRequest: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'ya29.full' }) };
        }
        if (req.url.includes('locations/us-central1/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ models: [] }) };
        }
        if (req.url.includes('gemini-2.5-flash:generateContent')) {
          flashCalls += 1;
          return { status: 200, headers: {}, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }] }) };
        }
        if (req.url.includes('gemini-4-neon:generateContent')) {
          return { status: 200, headers: {}, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }] }) };
        }
        if (req.url.includes('claude-sonnet-4@20250514:rawPredict')) {
          claudeCalls += 1;
          return { status: 200, headers: {}, body: JSON.stringify({ type: 'message', content: [{ type: 'text', text: '1' }] }) };
        }
        if (req.url.includes('consumerQuotaMetrics')) {
          return { status: 200, headers: {}, body: JSON.stringify(quotaFixture) };
        }
        if (req.url.endsWith('/billingInfo')) {
          return { status: 200, headers: {}, body: JSON.stringify({ billingAccountName: 'billingAccounts/01PAID-111', billingEnabled: true }) };
        }
        if (req.url.endsWith('/billingAccounts/01PAID-111')) {
          return { status: 200, headers: {}, body: JSON.stringify({ currencyCode: 'USD', open: true, displayName: 'Production Billing' }) };
        }
        if (req.url.includes('cloudresourcemanager.googleapis.com/v1/projects/')) {
          return { status: 200, headers: {}, body: JSON.stringify({ createTime: '2025-07-04T05:48:37Z' }) };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(fullPaidRes.tier, 'paid');
  assert.equal(fullPaidRes.rate_limit_rpm, 300);
  assert.equal(flashCalls, 0);
  assert.equal(claudeCalls, 1);
  assert.ok(fullPaidRes.models_sample?.includes('gemini-4-neon'));
  assert.ok(fullPaidRes.models_sample?.includes('claude-sonnet-4'));
  assert.match(fullPaidRes.summary, /Vertex大额·4-neon·支持Claude/);
  assert.match(fullPaidRes.summary, /账单USD·2025-07/);

  // 6. Trial billing account displayName -> flags '疑似试用'
  const trialRes = await probeCredentialLive(
    makeCred({ kind: 'vertex_sa_json', provider_group: 'vertex', secret: saSecret }),
    {
      zeroCostOnly: false,
      deepAudit: true,
      httpRequest: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'ya29.trial' }) };
        }
        if (req.url.includes('locations/us-central1/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ models: [] }) };
        }
        if (req.url.includes('gemini-2.5-flash:generateContent')) {
          return { status: 200, headers: {}, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }] }) };
        }
        if (req.url.endsWith('/billingInfo')) {
          return { status: 200, headers: {}, body: JSON.stringify({ billingAccountName: 'billingAccounts/01TRIAL-222', billingEnabled: true }) };
        }
        if (req.url.endsWith('/billingAccounts/01TRIAL-222')) {
          return { status: 200, headers: {}, body: JSON.stringify({ currencyCode: 'USD', open: true, displayName: 'My Free Trial' }) };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(trialRes.tier, 'low_tier');
  assert.match(trialRes.summary, /疑似试用/);

  // 7. gemini-2.5-flash 200, gemini-4-neon 429 -> 'paid' with '4-neon限流' (NOT '小额(无4-neon)')
  const neon429Res = await probeCredentialLive(
    makeCred({ kind: 'vertex_sa_json', provider_group: 'vertex', secret: saSecret }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'ya29.rl' }) };
        }
        if (req.url.includes('locations/us-central1/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ models: [] }) };
        }
        if (req.url.includes('gemini-2.5-flash:generateContent')) {
          return { status: 200, headers: {}, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }] }) };
        }
        if (req.url.includes('gemini-4-neon:generateContent')) {
          return { status: 429, headers: {}, body: JSON.stringify({ error: { code: 429, message: 'Rate limited' } }) };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(neon429Res.tier, 'paid');
  assert.match(neon429Res.summary, /4-neon限流/);
  assert.doesNotMatch(neon429Res.summary, /小额\(无4-neon\)/);

  // 8. zeroCostOnly: true -> 'unverified' ('未验推理') instead of falsely marking 'paid'
  const zeroCostRes = await probeCredentialLive(
    makeCred({ kind: 'vertex_sa_json', provider_group: 'vertex', secret: saSecret }),
    {
      zeroCostOnly: true,
      deepAudit: true,
      httpRequest: async (req) => {
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return { status: 200, headers: {}, body: JSON.stringify({ access_token: 'ya29.zc' }) };
        }
        if (req.url.includes('locations/us-central1/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ models: [] }) };
        }
        if (req.url.endsWith('/billingInfo')) {
          return { status: 200, headers: {}, body: JSON.stringify({ billingAccountName: 'billingAccounts/01ZC-333', billingEnabled: true }) };
        }
        if (req.url.endsWith('/billingAccounts/01ZC-333')) {
          return { status: 200, headers: {}, body: JSON.stringify({ currencyCode: 'USD', open: true }) };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(zeroCostRes.tier, 'unverified');
  assert.match(zeroCostRes.summary, /未验推理/);

  // 9. deduplicateVertexSaCredentials picks best SA across 5 same-project items + 1 separate project
  const saFree = makeCred({
    id: 'sa-1',
    kind: 'vertex_sa_json',
    provider_group: 'vertex',
    secret: makeSaSecret('precise-plane-464905-s0', 'ro@precise-plane-464905-s0.iam.gserviceaccount.com'),
    ai_tag: { tier: 'free', sub_provider: 'Vertex AI', base_url: '', summary: '实测Vertex无预测权限(403)' },
  });
  const saSmall = makeCred({
    id: 'sa-2',
    kind: 'vertex_sa_json',
    provider_group: 'vertex',
    secret: makeSaSecret('precise-plane-464905-s0', 'small@precise-plane-464905-s0.iam.gserviceaccount.com'),
    ai_tag: { tier: 'paid', sub_provider: 'Vertex AI', base_url: '', summary: '实测Vertex小额(无4-neon)·2025-07' },
  });
  const saNeon = makeCred({
    id: 'sa-3',
    kind: 'vertex_sa_json',
    provider_group: 'vertex',
    secret: makeSaSecret('precise-plane-464905-s0', 'neon@precise-plane-464905-s0.iam.gserviceaccount.com'),
    ai_tag: { tier: 'paid', sub_provider: 'Vertex AI', base_url: '', summary: '实测Vertex大额·4-neon·2025-07', models_sample: ['gemini-4-neon'] },
  });
  const saBest = makeCred({
    id: 'sa-4',
    kind: 'vertex_sa_json',
    provider_group: 'vertex',
    secret: makeSaSecret('precise-plane-464905-s0', 'best@precise-plane-464905-s0.iam.gserviceaccount.com'),
    ai_tag: {
      tier: 'paid',
      sub_provider: 'Vertex AI',
      base_url: '',
      summary: '实测Vertex大额·4-neon·支持Claude·账单USD·2025-07',
      models_sample: ['gemini-4-neon', 'claude-sonnet-4'],
      rate_limit_rpm: 600,
    },
  });
  const saUnverified = makeCred({
    id: 'sa-5',
    kind: 'vertex_sa_json',
    provider_group: 'vertex',
    secret: makeSaSecret('precise-plane-464905-s0', 'dup@precise-plane-464905-s0.iam.gserviceaccount.com'),
    ai_tag: { tier: 'unverified', sub_provider: 'Vertex AI', base_url: '', summary: '待核验' },
  });
  const saProj2 = makeCred({
    id: 'sa-6',
    kind: 'vertex_sa_json',
    provider_group: 'vertex',
    secret: makeSaSecret('second-gcp-proj-02', 'ops@second-gcp-proj-02.iam.gserviceaccount.com'),
    ai_tag: { tier: 'paid', sub_provider: 'Vertex AI', base_url: '', summary: '实测Vertex小额(无4-neon)' },
  });

  const dedupOut = deduplicateVertexSaCredentials([saFree, saSmall, saNeon, saBest, saUnverified, saProj2]);
  assert.equal(dedupOut.deduped.length, 2);
  assert.equal(dedupOut.duplicateCount, 4);
  assert.equal(dedupOut.projectCounts.get('precise-plane-464905-s0'), 5);
  assert.equal(dedupOut.projectCounts.get('second-gcp-proj-02'), 1);
  assert.equal(dedupOut.deduped[0].id, 'sa-4');
  assert.equal(dedupOut.deduped[1].id, 'sa-6');
});

test('Top-Down Early-Exit probing stops on flagship success and falls back cleanly on 404/Azure DNS/limit errors', async () => {
  const mockResp = (status: number, body: unknown): ProbeHttpResponse => ({
    status,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: {},
  });

  // (a) Gemini 4-neon 200 stops after 1 generateContent POST
  const gemBigPosts: string[] = [];
  const gemBig = await probeCredentialLive(
    makeCred({
      kind: 'gemini_key',
      provider_group: 'gemini',
      secret: 'AI' + 'zaSyTopDownBigTestKey1234567890abcdefghijk',
    }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        if (req.method === 'GET' && req.url.includes('/v1beta/models')) {
          return mockResp(200, {
            models: [
              { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-3-flash-preview', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            ],
          });
        }
        gemBigPosts.push(req.url);
        return mockResp(200, { candidates: [{ content: { parts: [{ text: '1' }] } }] });
      },
    },
  );
  assert.equal(gemBig.tier, 'paid');
  assert.equal(gemBigPosts.length, 1);
  assert.ok(gemBigPosts[0].includes('gemini-4-neon:generateContent'));
  assert.ok(gemBig.models_sample?.includes('gemini-4-neon'));

  // (b) Gemini 4-neon 404 + 2.5-flash 404 falls back to gemini-3.1-flash-lite and strips stale 4-neon
  const gemFallbackPosts: string[] = [];
  const gemFallback = await probeCredentialLive(
    makeCred({
      kind: 'gemini_key',
      provider_group: 'gemini',
      secret: 'AI' + 'zaSyTopDownFallbackKey1234567890abcdefghi',
    }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        if (req.method === 'GET' && req.url.includes('/v1beta/models')) {
          return mockResp(200, {
            models: [
              { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            ],
          });
        }
        gemFallbackPosts.push(req.url);
        if (req.url.includes('gemini-3.1-flash-lite:generateContent')) {
          return mockResp(200, { candidates: [{ content: { parts: [{ text: '1' }] } }] });
        }
        return mockResp(404, { error: { code: 404, message: 'This model is no longer available to new users.' } });
      },
    },
  );
  assert.equal(gemFallback.tier, 'low_tier');
  assert.match(gemFallback.summary, /仅低阶可用.*无4-neon/);
  assert.ok(!gemFallback.models_sample?.includes('gemini-4-neon'));
  assert.ok(gemFallback.models_sample?.includes('gemini-3.1-flash-lite'));
  assert.ok(gemFallbackPosts.some((u) => u.includes('gemini-4-neon:generateContent')));

  // (c) Vertex Express Key 4-neon 200 stops after 1 POST
  const expressPosts: string[] = [];
  const expressBig = await probeCredentialLive(
    makeCred({
      kind: 'vertex_express_key',
      provider_group: 'vertex',
      secret: 'AQ.Ab8RN6TopDownExpressKey1234567890abcdef',
    }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        expressPosts.push(req.url);
        return mockResp(200, { candidates: [{ content: { parts: [{ text: '1' }] } }] });
      },
    },
  );
  assert.equal(expressBig.tier, 'paid');
  assert.equal(expressPosts.length, 1);
  assert.ok(expressPosts[0].includes('gemini-4-neon:generateContent'));
  assert.deepEqual(expressBig.models_sample, ['gemini-4-neon']);

  // (d1) OpenAI probes flagship first and stops on 200; steps down once on 404
  const oaiModelsTried1: string[] = [];
  const oaiFast = await probeCredentialLive(
    makeCred({
      kind: 'openai_key',
      provider_group: 'oai',
      secret: 'sk-' + 'proj-TopDownFast9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q',
    }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        if (req.url.endsWith('/v1/models')) {
          return mockResp(200, { data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-5' }] });
        }
        const parsed = JSON.parse(req.body || '{}') as { model?: string };
        oaiModelsTried1.push(String(parsed.model || ''));
        return mockResp(200, { choices: [{ message: { content: '1' } }] });
      },
    },
  );
  assert.equal(oaiFast.tier, 'paid');
  assert.equal(oaiModelsTried1.length, 1);
  assert.equal(oaiModelsTried1[0], 'gpt-5');

  const oaiModelsTried2: string[] = [];
  const oaiStepDown = await probeCredentialLive(
    makeCred({
      kind: 'openai_key',
      provider_group: 'oai',
      secret: 'sk-' + 'proj-TopDownStep9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q',
    }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        if (req.url.endsWith('/v1/models')) {
          return mockResp(200, { data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-5' }] });
        }
        const parsed = JSON.parse(req.body || '{}') as { model?: string };
        const m = String(parsed.model || '');
        oaiModelsTried2.push(m);
        if (m === 'gpt-5') return mockResp(404, { error: { message: 'model_not_found' } });
        return mockResp(200, { choices: [{ message: { content: '1' } }] });
      },
    },
  );
  assert.equal(oaiStepDown.tier, 'paid');
  assert.deepEqual(oaiModelsTried2, ['gpt-5', 'gpt-4o-mini']);

  // (d2) Anthropic probes flagship first, stops on 200, steps down once on 404
  const antModelsTried: string[] = [];
  const antStepDown = await probeCredentialLive(
    makeCred({
      kind: 'anthropic_key',
      provider_group: 'ant',
      secret: 'sk-ant-' + 'api03-TopDownKey9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q',
    }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        const parsed = JSON.parse(req.body || '{}') as { model?: string };
        const m = String(parsed.model || '');
        antModelsTried.push(m);
        if (antModelsTried.length === 1) {
          return mockResp(404, { error: { type: 'not_found_error', message: 'model not found' } });
        }
        return mockResp(200, { id: 'msg_1', type: 'message', content: [{ type: 'text', text: '1' }] });
      },
    },
  );
  assert.equal(antStepDown.tier, 'paid');
  assert.equal(antModelsTried.length, 2);
  assert.notEqual(antModelsTried[0], antModelsTried[1]);

  // (e1) Azure ENOTFOUND -> invalid
  const azureDnsDead = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://krris-dead-test.openai.azure.com|${crypto.createHash('md5').update('az-dns').digest('hex')}|2025-01-04-preview`,
    }),
    {
      zeroCostOnly: false,
      httpRequest: async () => {
        const err = new Error('getaddrinfo ENOTFOUND krris-dead-test.openai.azure.com') as Error & { code?: string };
        err.code = 'ENOTFOUND';
        throw err;
      },
    },
  );
  assert.equal(azureDnsDead.tier, 'invalid');
  assert.match(azureDnsDead.summary, /域名不存在/);

  // (e2) Classic Azure without context deployments tries deployments discovery + fallback & treats max_tokens 400 as paid
  const azureNoCtxKey = crypto.createHash('md5').update('az-ydj').digest('hex');
  const azureNoCtx = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://ydj-test.openai.azure.com|${azureNoCtxKey}|2025-01-04-preview`,
      context_snippet: '',
    }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        if (req.url.includes('/openai/v1/models') || req.url.endsWith('/openai/models?api-version=2025-01-04-preview')) {
          return mockResp(200, { data: [{ id: 'gpt-4o' }] });
        }
        if (req.url.includes('/openai/deployments?')) {
          return mockResp(404, { error: { message: 'Resource not found' } });
        }
        if (req.url.includes('/deployments/gpt-4o/chat/completions')) {
          return mockResp(400, { error: { message: 'max_tokens or model output limit was reached.' } });
        }
        return mockResp(404, { error: { code: 'DeploymentNotFound', message: 'DeploymentNotFound' } });
      },
    },
  );
  assert.equal(azureNoCtx.tier, 'paid');
});

test('Prober v2: sweet-spot anchors, error-scope circuit breaking, and lazy Vertex Claude capability check', async () => {
  const mockResp = (status: number, body: unknown, headers: Record<string, string> = {}): ProbeHttpResponse => ({
    status,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers,
  });

  // 1. OpenAI skips exotic gpt-5-pro / gpt-5-codex, anchors on gpt-5 (1 POST on 200), falls back to gpt-4o-mini on 404
  const oaiFastTried: string[] = [];
  const oaiFastRes = await probeCredentialLive(
    makeCred({ kind: 'openai_key', provider_group: 'oai', secret: 'sk-' + 'proj-SweetSpotFast1234567890abcdefghijklmnop' }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/v1/models')) {
          return mockResp(200, { data: [{ id: 'gpt-5-pro' }, { id: 'gpt-5-codex' }, { id: 'gpt-5' }, { id: 'gpt-4o-mini' }] });
        }
        const m = String((JSON.parse(req.body || '{}') as { model?: string }).model || '');
        oaiFastTried.push(m);
        return mockResp(200, { choices: [{ message: { content: '1' } }] });
      },
    },
  );
  assert.equal(oaiFastRes.tier, 'paid');
  assert.deepEqual(oaiFastTried, ['gpt-5']);

  const oaiModel403Tried: string[] = [];
  const oaiModel403Fallback = await probeCredentialLive(
    makeCred({ kind: 'openai_key', provider_group: 'oai', secret: 'sk-' + 'proj-Model403Step1234567890abcdefghijklmnop' }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/v1/models')) {
          return mockResp(200, { data: [{ id: 'gpt-5' }, { id: 'gpt-4o-mini' }] });
        }
        const m = String((JSON.parse(req.body || '{}') as { model?: string }).model || '');
        oaiModel403Tried.push(m);
        if (m === 'gpt-5') return mockResp(403, { error: { message: "You do not have access to model 'gpt-5'." } });
        return mockResp(200, { choices: [{ message: { content: '1' } }] });
      },
    },
  );
  assert.equal(oaiModel403Fallback.tier, 'paid');
  assert.deepEqual(oaiModel403Tried, ['gpt-5', 'gpt-4o-mini']);

  const oaiAcct403Tried: string[] = [];
  const oaiAcct403 = await probeCredentialLive(
    makeCred({ kind: 'openai_key', provider_group: 'oai', secret: 'sk-' + 'proj-Acct403Stop1234567890abcdefghijklmnop' }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/v1/models')) {
          return mockResp(200, { data: [{ id: 'gpt-5' }, { id: 'gpt-4o-mini' }] });
        }
        const m = String((JSON.parse(req.body || '{}') as { model?: string }).model || '');
        oaiAcct403Tried.push(m);
        return mockResp(403, { error: { message: 'Your account has been disabled.' } });
      },
    },
  );
  assert.equal(oaiAcct403.tier, 'invalid');
  assert.deepEqual(oaiAcct403Tried, ['gpt-5']);

  // 2. Anthropic anchors on claude-sonnet-4-5 ahead of claude-opus-4-6, steps down on model-403, stops on org-403
  const antSweetTried: string[] = [];
  const antSweet = await probeCredentialLive(
    makeCred({ kind: 'anthropic_key', provider_group: 'ant', secret: 'sk-ant-' + 'api03-SweetSpotKey1234567890abcdefgh' }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/v1/models')) {
          return mockResp(200, {
            data: [{ id: 'claude-opus-4-6' }, { id: 'claude-sonnet-4-5' }, { id: 'claude-3-5-haiku-latest' }],
          });
        }
        const m = String((JSON.parse(req.body || '{}') as { model?: string }).model || '');
        antSweetTried.push(m);
        return mockResp(
          200,
          { id: 'msg_1', type: 'message', content: [{ type: 'text', text: '1' }] },
          { 'anthropic-ratelimit-tokens-limit': '600000', 'anthropic-ratelimit-requests-limit': '800' },
        );
      },
    },
  );
  assert.equal(antSweet.tier, 'paid');
  assert.deepEqual(antSweetTried, ['claude-sonnet-4-5']);
  assert.equal(antSweet.rate_limit_tpm, 600_000);
  assert.equal(antSweet.rate_limit_rpm, 800);

  const antModel403Tried: string[] = [];
  const antModel403 = await probeCredentialLive(
    makeCred({ kind: 'anthropic_key', provider_group: 'ant', secret: 'sk-ant-' + 'api03-Model403Key1234567890abcdefgh' }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/v1/models')) {
          return mockResp(200, { data: [{ id: 'claude-sonnet-4-5' }, { id: 'claude-3-5-haiku-latest' }] });
        }
        const m = String((JSON.parse(req.body || '{}') as { model?: string }).model || '');
        antModel403Tried.push(m);
        if (m === 'claude-sonnet-4-5') {
          return mockResp(403, { error: { type: 'permission_error', message: 'permission denied for model claude-sonnet-4-5' } });
        }
        return mockResp(200, { id: 'msg_2', type: 'message', content: [{ type: 'text', text: '1' }] });
      },
    },
  );
  assert.equal(antModel403.tier, 'paid');
  assert.deepEqual(antModel403Tried, ['claude-sonnet-4-5', 'claude-3-5-haiku-latest']);

  const antOrg403Tried: string[] = [];
  const antOrg403 = await probeCredentialLive(
    makeCred({ kind: 'anthropic_key', provider_group: 'ant', secret: 'sk-ant-' + 'api03-Org403Key1234567890abcdefgh' }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/v1/models')) {
          return mockResp(200, { data: [{ id: 'claude-sonnet-4-5' }, { id: 'claude-3-5-haiku-latest' }] });
        }
        const m = String((JSON.parse(req.body || '{}') as { model?: string }).model || '');
        antOrg403Tried.push(m);
        return mockResp(403, { error: { type: 'permission_error', message: 'Organization has been disabled' } });
      },
    },
  );
  assert.equal(antOrg403.tier, 'invalid');
  assert.deepEqual(antOrg403Tried, ['claude-sonnet-4-5']);

  // 3. Gemini skips 4-neon when absent from /v1beta/models; distinguishes transient 429 (paid) vs quota 429 (free)
  const gemSkipNeonPosts: string[] = [];
  const gemSkipNeon = await probeCredentialLive(
    makeCred({ kind: 'gemini_key', provider_group: 'gemini', secret: 'AI' + 'zaSySkipNeonNoListed1234567890abcdef' }),
    {
      httpRequest: async (req) => {
        if (req.method === 'GET') {
          return mockResp(200, { models: [{ name: 'models/gemini-3.1-flash-lite' }, { name: 'models/gemini-2.5-flash' }] });
        }
        gemSkipNeonPosts.push(req.url);
        return mockResp(200, { candidates: [{ content: { parts: [{ text: '1' }] } }] });
      },
    },
  );
  assert.equal(gemSkipNeon.tier, 'low_tier');
  assert.equal(gemSkipNeonPosts.length, 1);
  assert.ok(gemSkipNeonPosts[0].includes('gemini-3.1-flash-lite:generateContent'));

  const gemTransientPosts: string[] = [];
  const gemTransient429 = await probeCredentialLive(
    makeCred({ kind: 'gemini_key', provider_group: 'gemini', secret: 'AI' + 'zaSyTransient429Test1234567890abcdef' }),
    {
      httpRequest: async (req) => {
        if (req.method === 'GET') return mockResp(200, { models: [{ name: 'models/gemini-3.1-flash-lite' }] });
        gemTransientPosts.push(req.url);
        return mockResp(429, { error: { code: 429, message: 'Too many requests, retry later' } });
      },
    },
  );
  assert.equal(gemTransient429.tier, 'low_tier');
  assert.match(gemTransient429.summary, /限流429/);
  assert.equal(gemTransientPosts.length, 1);

  const gemQuota429 = await probeCredentialLive(
    makeCred({ kind: 'gemini_key', provider_group: 'gemini', secret: 'AI' + 'zaSyQuota429TestKey1234567890abcdef' }),
    {
      httpRequest: async (req) => {
        if (req.method === 'GET') return mockResp(200, { models: [{ name: 'models/gemini-3.1-flash-lite' }] });
        return mockResp(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for quota metric' } });
      },
    },
  );
  assert.equal(gemQuota429.tier, 'free');

  // 4. Classic Azure without context deployments guesses gpt-4o first and caps blind deployment POSTs at 3
  const azGuessDeps: string[] = [];
  const azCustomMissing = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://qmic-blind-cap.openai.azure.com|${crypto.createHash('md5').update('az-cap').digest('hex')}|2024-12-01-preview`,
      context_snippet: '',
    }),
    {
      httpRequest: async (req) => {
        if (req.url.includes('/openai/models?')) return mockResp(200, { data: [{ id: 'gpt-5' }] });
        if (req.url.includes('/openai/deployments?')) return mockResp(404, { error: { message: 'Not found' } });
        const m = /\/deployments\/([^/]+)\/chat\/completions/.exec(req.url);
        if (m) azGuessDeps.push(decodeURIComponent(m[1]));
        return mockResp(404, { error: { code: 'DeploymentNotFound', message: 'DeploymentNotFound' } });
      },
    },
  );
  assert.equal(azCustomMissing.tier, 'unverified');
  assert.deepEqual(azGuessDeps, ['gpt-4o', 'gpt-4.1', 'gpt-5']);

  // 5. Vertex 2-stage lazy Claude check: skipped on small/free OR when checkExtraCapabilities=false
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const mkSa = (projectId: string, email: string) =>
    JSON.stringify({ type: 'service_account', project_id: projectId, client_email: email, private_key: privateKey });

  let smallClaudeCalls = 0;
  const saSmall = await probeCredentialLive(makeCred({ kind: 'vertex_sa_json', provider_group: 'vertex', secret: mkSa('proj-sm', 'a@proj-sm.iam.gserviceaccount.com') }), {
    httpRequest: async (req) => {
      if (req.url.includes('oauth2.googleapis.com/token')) return mockResp(200, { access_token: 'ya29.sm' });
      if (req.url.includes('billingInfo')) return mockResp(200, { billingAccountName: 'billingAccounts/01-SM', billingEnabled: true });
      if (req.url.includes('billingAccounts/')) return mockResp(200, { currencyCode: 'USD', open: true });
      if (req.url.includes('gemini-2.5-flash:generateContent')) return mockResp(200, { candidates: [{ content: { parts: [{ text: '1' }] } }] });
      if (req.url.includes('rawPredict')) { smallClaudeCalls += 1; return mockResp(200, { type: 'message', content: [] }); }
      return mockResp(404, {});
    },
  });
  assert.equal(saSmall.tier, 'low_tier');
  assert.equal(smallClaudeCalls, 0);

  let disabledOptClaudeCalls = 0;
  const saSkipOpt = await probeCredentialLive(makeCred({ kind: 'vertex_sa_json', provider_group: 'vertex', secret: mkSa('proj-big', 'b@proj-big.iam.gserviceaccount.com') }), {
    checkExtraCapabilities: false,
    httpRequest: async (req) => {
      if (req.url.includes('oauth2.googleapis.com/token')) return mockResp(200, { access_token: 'ya29.bg' });
      if (req.url.includes('billingInfo')) return mockResp(200, { billingAccountName: 'billingAccounts/01-BG', billingEnabled: true });
      if (req.url.includes('billingAccounts/')) return mockResp(200, { currencyCode: 'USD', open: true });
      if (req.url.includes('gemini-4-neon:generateContent')) return mockResp(200, { candidates: [{ content: { parts: [{ text: '1' }] } }] });
      if (req.url.includes('rawPredict')) { disabledOptClaudeCalls += 1; return mockResp(200, { type: 'message', content: [] }); }
      return mockResp(404, {});
    },
  });
  assert.equal(saSkipOpt.tier, 'paid');
  assert.equal(disabledOptClaudeCalls, 0);
});

test('Classifier + Prober v2: same-origin/project serialization with jitter and per-batch dead-DNS short-circuit', async () => {
  // 1. Origin key extraction
  const saA1 = makeCred({
    id: 'sa-a1',
    kind: 'vertex_sa_json',
    provider_group: 'vertex',
    secret: JSON.stringify({ type: 'service_account', project_id: 'proj-Alpha', client_email: 'a1@proj.iam.gserviceaccount.com', private_key: 'pk-sa-test-key-01' }),
  });
  const saA2 = makeCred({
    id: 'sa-a2',
    kind: 'vertex_sa_json',
    provider_group: 'vertex',
    secret: JSON.stringify({ type: 'service_account', project_id: 'proj-alpha', client_email: 'a2@proj.iam.gserviceaccount.com', private_key: 'pk-sa-test-key-02' }),
  });
  const saA3 = makeCred({
    id: 'sa-a3',
    kind: 'vertex_sa_json',
    provider_group: 'vertex',
    secret: JSON.stringify({ type: 'service_account', project_id: 'proj-alpha', client_email: 'a3@proj.iam.gserviceaccount.com', private_key: 'pk-sa-test-key-03' }),
  });
  const saB1 = makeCred({
    id: 'sa-b1',
    kind: 'vertex_sa_json',
    provider_group: 'vertex',
    secret: JSON.stringify({ type: 'service_account', project_id: 'proj-beta', client_email: 'b1@proj.iam.gserviceaccount.com', private_key: 'pk-sa-test-key-04' }),
  });

  assert.deepEqual(getCredentialProbeOriginKey(saA1), { originKey: 'gcp-project:proj-alpha', host: null });
  assert.deepEqual(
    getCredentialProbeOriginKey(
      makeCred({ kind: 'azure_openai_key', provider_group: 'azure', secret: 'https://Res1.openai.azure.com|abc|2025-01-04-preview' }),
    ),
    { originKey: 'host:res1.openai.azure.com', host: 'res1.openai.azure.com' },
  );
  assert.deepEqual(getCredentialProbeOriginKey(makeCred({ kind: 'openai_key', provider_group: 'oai' })), {
    originKey: null,
    host: null,
  });
  assert.deepEqual(
    getCredentialProbeOriginKey(makeCred({ kind: 'relay_api_key', provider_group: 'sk', secret: 'relay|https://relay.demo.org/v1|sk-123' })),
    { originKey: 'host:relay.demo.org', host: 'relay.demo.org' },
  );

  // 2. Same-project concurrency stays strictly 1 while distinct projects run concurrently + jitter between same-origin calls
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-throttle-test-'));
  const db1 = new FleetDB(path.join(dir1, 'fleet.db'), crypto.randomBytes(32));
  db1.setCredentialProbeSkipProviders([]);
  try {
    let totalInFlight = 0;
    let maxTotalInFlight = 0;
    const projInFlight = new Map<string, number>();
    const projMaxInFlight = new Map<string, number>();
    const alphaTimestamps: Array<{ start: number; end: number }> = [];

    const mgr = new CredentialClassifierManager(
      db1,
      undefined,
      async (item) => {
        const parsed = JSON.parse(item.secret) as { project_id: string };
        const proj = parsed.project_id.toLowerCase();
        totalInFlight += 1;
        maxTotalInFlight = Math.max(maxTotalInFlight, totalInFlight);
        const curProj = (projInFlight.get(proj) || 0) + 1;
        projInFlight.set(proj, curProj);
        projMaxInFlight.set(proj, Math.max(projMaxInFlight.get(proj) || 0, curProj));
        const start = Date.now();
        await new Promise((r) => setTimeout(r, 35));
        const end = Date.now();
        if (proj === 'proj-alpha') alphaTimestamps.push({ start, end });
        projInFlight.set(proj, curProj - 1);
        totalInFlight -= 1;
        return { probed: true, tier: 'paid', sub_provider: 'Vertex AI', base_url: '', summary: 'ok', probe_mode: 'deep' };
      },
      { sameOriginJitterRangeMs: [25, 35] },
    );

    await mgr.classifyCredentials([saA1, saA2, saB1, saA3], { force: true, mode: 'probe_only' });
    assert.equal(projMaxInFlight.get('proj-alpha'), 1);
    assert.ok(maxTotalInFlight >= 2, `expected concurrent cross-project probing, got ${maxTotalInFlight}`);
    assert.equal(alphaTimestamps.length, 3);
    assert.ok(alphaTimestamps[1].start - alphaTimestamps[0].end >= 18);
    assert.ok(alphaTimestamps[2].start - alphaTimestamps[1].end >= 18);
  } finally {
    db1.close();
    fs.rmSync(dir1, { recursive: true, force: true });
  }

  // 3. Per-batch ENOTFOUND dead-DNS host short-circuit via CredentialClassifierManager -> 2nd same-host key issues 0 HTTP requests
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-dns-cache-test-'));
  const db2 = new FleetDB(path.join(dir2, 'fleet.db'), crypto.randomBytes(32));
  try {
    let httpCalls = 0;
    const sharedCtx = createProbeBatchContext();
    assert.equal(sharedCtx.deadDnsHosts.size, 0);

    const azDead1 = makeCred({
      id: 'az-dead-1',
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://same-dead-host.openai.azure.com/openai/v1|${crypto.createHash('md5').update('d1').digest('hex')}|v1`,
    });
    const azDead2 = makeCred({
      id: 'az-dead-2',
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://same-dead-host.openai.azure.com|${crypto.createHash('md5').update('d2').digest('hex')}|2025-01-04-preview`,
    });

    const mgrDns = new CredentialClassifierManager(
      db2,
      undefined,
      (item, opts) =>
        probeCredentialLive(item, {
          ...opts,
          httpRequest: async () => {
            httpCalls += 1;
            const err = new Error('getaddrinfo ENOTFOUND same-dead-host.openai.azure.com') as Error & { code?: string };
            err.code = 'ENOTFOUND';
            throw err;
          },
        }),
      { sameOriginJitterRangeMs: [0, 0] },
    );

    const targeted = await mgrDns.classifyTargetedCredentials([azDead1, azDead2], { force: true, mode: 'probe_only' });
    assert.equal(httpCalls, 1);
    assert.equal(targeted.tier_counts.invalid, 2);
    assert.ok(targeted.results.every((r) => r.tier === 'invalid' && /域名不存在/.test(r.summary)));
  } finally {
    db2.close();
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('Prober v3 Stealth: minimal Vertex default, project 1->N memoization, SDK UA & natural prompts, and bulk skipPaid protection', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const mkSa = (projectId: string, clientEmail: string) =>
    JSON.stringify({
      type: 'service_account',
      project_id: projectId,
      client_email: clientEmail,
      private_key: privateKey,
      token_uri: 'https://oauth2.googleapis.com/token',
    });
  const mockResp = (status: number, body: unknown): ProbeHttpResponse => ({
    status,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: {},
  });

  // 1. Stealth minimal Vertex default skips all GCP admin/bucket/VM/billing/quota/Claude APIs (2 HTTP calls total)
  let adminCalls = 0;
  let claudeCalls = 0;
  let flashCalls = 0;
  let vertexUrls: string[] = [];
  const stealthRes = await probeCredentialLive(
    makeCred({ kind: 'vertex_sa_json', provider_group: 'vertex', secret: mkSa('stealth-proj', 's1@stealth-proj.iam.gserviceaccount.com') }),
    {
      httpRequest: async (req) => {
        vertexUrls.push(req.url);
        if (/cloudbilling|cloudresourcemanager|storage\.googleapis|compute\.googleapis|consumerQuotaMetrics/i.test(req.url)) {
          adminCalls += 1;
          return mockResp(403, {});
        }
        if (req.url.includes('rawPredict')) {
          claudeCalls += 1;
          return mockResp(200, {});
        }
        if (req.url.includes('gemini-2.5-flash:generateContent')) {
          flashCalls += 1;
          return mockResp(200, {});
        }
        if (req.url.includes('oauth2.googleapis.com/token')) {
          return mockResp(200, { access_token: 'ya29.stealth' });
        }
        if (req.url.includes('gemini-4-neon:generateContent')) {
          const parsedBody = JSON.parse(req.body || '{}') as { contents?: Array<{ parts?: Array<{ text?: string }> }>; generationConfig?: { maxOutputTokens?: number } };
          assert.notEqual(parsedBody.contents?.[0]?.parts?.[0]?.text, '1');
          assert.equal(parsedBody.generationConfig?.maxOutputTokens, 8);
          return mockResp(200, { candidates: [{ content: { parts: [{ text: 'hi' }] } }] });
        }
        return mockResp(404, {});
      },
    },
  );
  assert.equal(stealthRes.tier, 'paid');
  assert.equal(adminCalls, 0);
  assert.equal(claudeCalls, 0);
  assert.equal(flashCalls, 0);
  assert.equal(vertexUrls.length, 2);

  // 2. Stealth SDK UA + natural non-'1' prompt on OpenAI & Anthropic
  for (const host of ['api.openai.com', 'api.anthropic.com', 'aiplatform.googleapis.com', 'bedrock-runtime.us-east-1.amazonaws.com', 'custom.relay.dev']) {
    const ua = pickStealthUserAgent(host);
    assert.ok(!/ArtexFleet|Prober/i.test(ua), `UA must not leak scanner name: ${ua}`);
  }
  await probeCredentialLive(
    makeCred({ kind: 'openai_key', provider_group: 'oai', secret: 'sk-' + 'proj-NaturalPrompt9876543210abcdefghijk' }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/v1/models')) return mockResp(200, { data: [{ id: 'gpt-4o' }] });
        const b = JSON.parse(req.body || '{}') as { max_tokens?: number; messages?: Array<{ content?: string }> };
        assert.equal(b.max_tokens, 4);
        assert.notEqual(b.messages?.[0]?.content, '1');
        return mockResp(200, { choices: [{ message: { content: 'ok' } }] });
      },
    },
  );
  await probeCredentialLive(
    makeCred({ kind: 'anthropic_key', provider_group: 'ant', secret: 'sk-ant-' + 'api03-NaturalPrompt9876543210abcdef' }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/v1/models')) return mockResp(200, { data: [{ id: 'claude-sonnet-4-5' }] });
        const b = JSON.parse(req.body || '{}') as { max_tokens?: number; messages?: Array<{ content?: string }> };
        assert.equal(b.max_tokens, 4);
        assert.notEqual(b.messages?.[0]?.content, '1');
        return mockResp(200, { id: 'msg_stealth', type: 'message', content: [{ type: 'text', text: 'ok' }] });
      },
    },
  );

  // 3. Same-project 1->N memoization + per-SA OAuth check + bulk skipPaid protection
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-stealth-v3-'));
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  db.setCredentialProbeSkipProviders([]);
  try {
    const sa1 = makeCred({ id: 'sa-m1', kind: 'vertex_sa_json', provider_group: 'vertex', secret: mkSa('proj-shared', 'sa1@proj-shared.iam.gserviceaccount.com') });
    const sa2 = makeCred({ id: 'sa-m2', kind: 'vertex_sa_json', provider_group: 'vertex', secret: mkSa('proj-shared', 'sa2@proj-shared.iam.gserviceaccount.com') });
    const saRevoked = makeCred({ id: 'sa-m3', kind: 'vertex_sa_json', provider_group: 'vertex', secret: mkSa('proj-shared', 'sa3-dead@proj-shared.iam.gserviceaccount.com') });
    const paidOai = makeCred({ id: 'oai-paid-1', kind: 'openai_key', provider_group: 'oai', secret: 'sk-' + 'proj-AlreadyPaid9876543210abcdefghijk' });

    db.upsertCredentialAiTags([
      {
        cred_key_hash: computeCredentialTagKey(paidOai),
        tier: 'paid',
        sub_provider: 'OpenAI',
        base_url: '',
        summary: '实测付费可用·gpt-4o',
        context_hash: 'pre-existing',
        model_used: 'probe:deep',
        updated_at: new Date().toISOString(),
      },
    ]);

    let vertexInferenceCalls = 0;
    let paidOaiProbeCalls = 0;
    let tokenCallIdx = 0;
    const mgr = new CredentialClassifierManager(
      db,
      undefined,
      (item, opts) => {
        if (item.id === 'oai-paid-1') {
          paidOaiProbeCalls += 1;
          return Promise.resolve({ probed: true, tier: 'paid', sub_provider: 'OpenAI', base_url: '', summary: '实测付费可用·gpt-4o', probe_mode: 'deep' });
        }
        return probeCredentialLive(item, {
          ...opts,
          httpRequest: async (req) => {
            if (req.url.includes('oauth2.googleapis.com/token')) {
              tokenCallIdx += 1;
              if (item.id === 'sa-m3') {
                return mockResp(400, { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' });
              }
              return mockResp(200, { access_token: `ya29.tok.${tokenCallIdx}` });
            }
            if (req.url.includes('gemini-4-neon:generateContent')) {
              vertexInferenceCalls += 1;
              return mockResp(200, { candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
            }
            return mockResp(404, {});
          },
        });
      },
      { sameOriginJitterRangeMs: [0, 0] },
    );

    await mgr.classifyCredentials([sa1, sa2, saRevoked, paidOai], { force: true, mode: 'probe_only', skipPaid: true });
    assert.equal(vertexInferenceCalls, 1, 'Expected only 1 Vertex inference call for 3 same-project SAs');
    assert.equal(paidOaiProbeCalls, 0, 'Expected bulk skipPaid=true to skip already-paid probe:deep key');

    const tagMap = db.getCredentialAiTagsMap();
    const t1 = tagMap.get(computeCredentialTagKey(sa1));
    const t2 = tagMap.get(computeCredentialTagKey(sa2));
    const t3 = tagMap.get(computeCredentialTagKey(saRevoked));
    assert.equal(t1?.tier, 'paid');
    assert.equal(t2?.tier, 'paid');
    assert.match(t2?.summary || '', /同项目复用/);
    assert.equal(t3?.tier, 'invalid');

    // Targeted probe MUST still probe paidOai when explicitly selected
    const targetedPaid = await mgr.classifyTargetedCredentials([paidOai], { force: true, mode: 'probe_only' });
    assert.equal(paidOaiProbeCalls, 1);
    assert.equal(targetedPaid.probed, 1);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Prober v4 Zero-Touch Bypass: default Vertex+AWS+Anthropic skip list, static PEM/AK check, 0-network intake, uncheck re-enable, and manual targeted override', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const mkSa = (projectId: string, clientEmail: string, pem: string) =>
    JSON.stringify({
      type: 'service_account',
      project_id: projectId,
      client_email: clientEmail,
      private_key: pem,
      token_uri: 'https://oauth2.googleapis.com/token',
    });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-zero-touch-v4-'));
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  try {
    // 1. Default skip list & persistence (including empty array + alias normalization)
    assert.deepEqual(db.getCredentialProbeSkipProviders(), ['vertex', 'aws', 'ant']);
    assert.deepEqual(db.setCredentialProbeSkipProviders([]), []);
    assert.deepEqual(db.getCredentialProbeSkipProviders(), [], 'Empty array [] must stay persisted rather than falling back');
    assert.deepEqual(db.setCredentialProbeSkipProviders(['Vertex', 'anthropic', 'bedrock', 'oai', 'invalid_name', 'VERTEX']), [
      'vertex',
      'ant',
      'aws',
      'oai',
    ]);
    assert.deepEqual(db.setCredentialProbeSkipProviders(['vertex', 'aws', 'ant']), ['vertex', 'aws', 'ant']);

    // Direct helper check: relay generic_sk must NOT map to 'oai'
    assert.equal(
      resolveCredentialProviderBypassKey(
        makeCred({ kind: 'generic_sk', provider_group: 'sk', secret: 'sk-RelayCustomToken9X8c7V6b5N4m3K2j1H' }),
      ),
      null,
    );
    assert.equal(
      validateBypassedCredentialStatically(
        makeCred({ kind: 'anthropic_key', provider_group: 'ant', secret: 'sk-ant-' + 'api03-DirectStatic9X8c7V6b5N4m3K2j1H' }),
        'ant',
      ).model_used,
      'probe:bypass_stealth',
    );

    const validSa = makeCred({
      id: 'v-valid',
      kind: 'vertex_sa_json',
      provider_group: 'vertex',
      secret: mkSa('prod-alpha-project', 'sa-v1@prod-alpha-project.iam.gserviceaccount.com', privateKey),
    });
    const badPemSa = makeCred({
      id: 'v-badpem',
      kind: 'vertex_sa_json',
      provider_group: 'vertex',
      secret: mkSa('prod-bad-pem', 'sa-bad@prod-bad-pem.iam.gserviceaccount.com', '-----BEGIN PRIVATE KEY-----\nCORRUPTED\n-----END PRIVATE KEY-----'),
    });
    const validAws = makeCred({
      id: 'aws-valid',
      kind: 'aws_bedrock_key',
      provider_group: 'aws',
      secret: 'ABSKLiveBypassBedrock9X8c7V6b5N4m3K2j1H5F6G|us-east-1',
    });
    const brokenAwsAk = makeCred({
      id: 'aws-bad',
      kind: 'aws_bedrock_key',
      provider_group: 'aws',
      secret: 'ABSKshort|us-east-1',
    });
    const validAnt = makeCred({
      id: 'ant-valid',
      kind: 'anthropic_key',
      provider_group: 'ant',
      secret: 'sk-ant-' + 'api03-LiveBypassToken9X8c7V6b5N4m3K2j1H',
    });
    const validOai = makeCred({
      id: 'oai-valid',
      kind: 'openai_key',
      provider_group: 'oai',
      secret: 'sk-' + 'proj-OpenAiLiveProbe9X8c7V6b5N4m3K2j1H',
    });
    const prePaidVertex = makeCred({
      id: 'v-prepaid',
      kind: 'vertex_sa_json',
      provider_group: 'vertex',
      secret: mkSa('prod-existing-paid', 'sa-paid@prod-existing-paid.iam.gserviceaccount.com', privateKey),
    });
    db.upsertCredentialAiTags([
      {
        cred_key_hash: computeCredentialTagKey(prePaidVertex),
        tier: 'paid',
        sub_provider: 'Vertex AI',
        base_url: '',
        summary: '实测Vertex大额·4-neon',
        context_hash: 'prepaid-hash',
        model_used: 'probe:deep',
        updated_at: new Date().toISOString(),
      },
    ]);

    const probedSecrets: string[] = [];
    let llmCalls = 0;
    const mgr = new CredentialClassifierManager(
      db,
      async () => {
        llmCalls += 1;
        return '[]';
      },
      async (item) => {
        probedSecrets.push(item.secret);
        return {
          probed: true,
          tier: 'paid',
          sub_provider: item.provider_group === 'vertex' ? 'Vertex AI' : item.provider_group === 'ant' ? 'Anthropic' : 'OpenAI',
          base_url: '',
          summary: '实测付费可用',
          probe_mode: 'deep',
          http_status: 200,
        };
      },
      { sameOriginJitterRangeMs: [0, 0] },
    );

    const poolItems = [validSa, badPemSa, validAws, brokenAwsAk, validAnt, validOai, prePaidVertex];

    // 2. Initial intake/classify: ONLY oai-valid is live-probed; bypassed valid ones become probe:bypass_stealth, bad ones become rule:static invalid; 0 LLM calls
    await mgr.classifyCredentials(poolItems, { force: false, mode: 'all' });
    assert.deepEqual(probedSecrets, [validOai.secret]);
    assert.equal(llmCalls, 0);

    const tagMap = db.getCredentialAiTagsMap();
    const vTag = tagMap.get(computeCredentialTagKey(validSa));
    assert.equal(vTag?.tier, 'unverified');
    assert.equal(vTag?.model_used, 'probe:bypass_stealth');
    assert.match(vTag?.summary || '', /免探直通.*prod-alpha-project/);

    const badPemTag = tagMap.get(computeCredentialTagKey(badPemSa));
    assert.equal(badPemTag?.tier, 'invalid');
    assert.equal(badPemTag?.model_used, 'rule:static');

    assert.equal(tagMap.get(computeCredentialTagKey(validAws))?.model_used, 'probe:bypass_stealth');
    assert.equal(tagMap.get(computeCredentialTagKey(brokenAwsAk))?.tier, 'invalid');
    assert.equal(tagMap.get(computeCredentialTagKey(brokenAwsAk))?.model_used, 'rule:static');
    assert.equal(tagMap.get(computeCredentialTagKey(validAnt))?.model_used, 'probe:bypass_stealth');
    assert.equal(tagMap.get(computeCredentialTagKey(validOai))?.tier, 'paid');

    // 3. Pending drops to 0 and maybeAutoClassify triggers 0 extra probes or LLM calls
    const annotated = mgr.annotateCredentials(poolItems);
    assert.equal(annotated.pendingCount, 0);
    assert.deepEqual(mgr.getStatus(0).skip_probe_providers, ['vertex', 'aws', 'ant']);
    probedSecrets.length = 0;
    mgr.maybeAutoClassify(poolItems);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(probedSecrets, []);
    assert.equal(llmCalls, 0);

    // 4. Bulk force re-probe MUST still skip bypassed providers AND preserve prePaidVertex's paid status
    await mgr.classifyCredentials(poolItems, { force: true, mode: 'probe_only' });
    assert.deepEqual(probedSecrets, [validOai.secret]);
    assert.equal(db.getCredentialAiTagsMap().get(computeCredentialTagKey(prePaidVertex))?.tier, 'paid');
    assert.equal(db.getCredentialAiTagsMap().get(computeCredentialTagKey(prePaidVertex))?.model_used, 'probe:deep');

    // 5. Explicit manual targeted probe overrides skip_probe_providers and probes live
    probedSecrets.length = 0;
    const targetedRes = await mgr.classifyTargetedCredentials([validSa], { force: true, mode: 'probe_only' });
    assert.deepEqual(probedSecrets, [validSa.secret]);
    assert.equal(targetedRes.probed, 1);
    assert.equal(targetedRes.results[0]?.tier, 'paid');
    assert.equal(db.getCredentialAiTagsMap().get(computeCredentialTagKey(validSa))?.model_used, 'probe:deep');

    // 6. Unchecking 'ant' immediately makes bypassed Anthropic item pending and eligible for live probe
    db.setCredentialProbeSkipProviders(['vertex', 'aws']);
    const afterUncheck = mgr.annotateCredentials([validSa, validAws, validAnt]);
    assert.equal(afterUncheck.pendingCount, 1);
    probedSecrets.length = 0;
    await mgr.classifyCredentials([validSa, validAws, validAnt], { force: false, mode: 'all' });
    assert.deepEqual(probedSecrets, [validAnt.secret]);
    assert.equal(db.getCredentialAiTagsMap().get(computeCredentialTagKey(validAnt))?.tier, 'paid');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Classic Azure OpenAI (*.openai.azure.com) surfaces real /openai/deployments mapping and never leaks uncallable catalog models', async () => {
  const mockResp = (status: number, body: unknown, headers: Record<string, string> = {}): ProbeHttpResponse => ({
    status,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers,
  });

  // Case 1: Regional /openai/models advertises gpt-6.3-astra & gpt-6-astra, while real /openai/deployments has gpt-4o->gpt-5.1
  const key1 = crypto.createHash('md5').update('az-real-deps-1').digest('hex');
  const res1 = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://ydj-real-test.openai.azure.com|${key1}|2023-05-15`,
      context_snippet: '',
    }),
    {
      httpRequest: async (req) => {
        if (req.url.includes('/openai/models?')) {
          return mockResp(200, {
            data: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-6-astra-2026-09-03' }, { id: 'gpt-4o' }],
          });
        }
        if (req.url.includes('/openai/deployments?')) {
          return mockResp(200, {
            data: [
              { id: 'text-embedding-3-large', model: 'text-embedding-3-large', status: 'succeeded' },
              { id: 'gpt-35-turbo-16k', model: 'gpt-4.1-mini', status: 'succeeded' },
              { id: 'gpt-4o', model: 'gpt-5.1', status: 'succeeded' },
            ],
          });
        }
        if (req.url.includes('/deployments/gpt-4o/chat/completions')) {
          return mockResp(200, {
            model: 'gpt-5.1-2025-11-13',
            choices: [{ message: { content: 'ok' } }],
          });
        }
        return mockResp(404, { error: { code: 'DeploymentNotFound' } });
      },
    },
  );
  assert.equal(res1.tier, 'paid');
  assert.deepEqual(res1.models_sample, [
    'gpt-4o→gpt-5.1',
    'gpt-35-turbo-16k→gpt-4.1-mini',
    'text-embedding-3-large',
  ]);
  assert.ok(!res1.models_sample?.some((m) => /astra|gpt-6/i.test(m)), 'must never include uncallable catalog models');
  assert.match(res1.summary, /gpt-4o→gpt-5\.1/);

  // Case 2: context_snippet only mentions gpt-4.1-mini, while real /openai/deployments also has gpt-6-astra & gpt-5.4
  const key2 = crypto.createHash('md5').update('az-real-deps-2').digest('hex');
  const res2 = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://tuition-real-test.openai.azure.com|${key2}|2024-12-01-preview`,
      context_snippet: 'deployments=gpt-4.1-mini',
    }),
    {
      httpRequest: async (req) => {
        if (req.url.includes('/openai/deployments?')) {
          return mockResp(200, {
            data: [
              { id: 'gpt-4o-mini', model: 'gpt-4o-mini', status: 'succeeded' },
              { id: 'gpt-5.4', model: 'gpt-5.4', status: 'succeeded' },
              { id: 'gpt-6-astra', model: 'gpt-6-astra', status: 'succeeded' },
              { id: 'gpt-4.1-mini', model: 'gpt-4.1-mini', status: 'succeeded' },
            ],
          });
        }
        if (req.url.includes('/deployments/gpt-4.1-mini/chat/completions')) {
          return mockResp(200, { model: 'gpt-4.1-mini', choices: [{ message: { content: 'ok' } }] });
        }
        if (req.url.includes('/deployments/gpt-6-astra/chat/completions')) {
          return mockResp(200, { model: 'gpt-6-astra-2026-09-03', choices: [{ message: { content: 'ok' } }] });
        }
        return mockResp(404, { error: { code: 'DeploymentNotFound' } });
      },
    },
  );
  assert.equal(res2.tier, 'paid');
  assert.deepEqual(res2.models_sample, ['gpt-6-astra', 'gpt-5.4', 'gpt-4.1-mini', 'gpt-4o-mini']);
  assert.match(res2.summary, /gpt-6-astra/);

  // Case 3: /openai/deployments returns 404, fallback POST gpt-4o returns runtime model gpt-5.1-2025-11-13
  const key3 = crypto.createHash('md5').update('az-real-deps-3').digest('hex');
  const res3 = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://fallback-map-test.openai.azure.com|${key3}|2024-12-01-preview`,
      context_snippet: '',
    }),
    {
      httpRequest: async (req) => {
        if (req.url.includes('/openai/models?')) {
          return mockResp(200, { data: [{ id: 'gpt-6-astra' }, { id: 'gpt-4o' }] });
        }
        if (req.url.includes('/openai/deployments?')) {
          return mockResp(404, { error: { message: 'Not found' } });
        }
        if (req.url.includes('/deployments/gpt-4o/chat/completions')) {
          return mockResp(200, { model: 'gpt-5.1-2025-11-13', choices: [{ message: { content: 'ok' } }] });
        }
        return mockResp(404, { error: { code: 'DeploymentNotFound' } });
      },
    },
  );
  assert.equal(res3.tier, 'paid');
  assert.deepEqual(res3.models_sample, ['gpt-4o→gpt-5.1-2025-11-13']);
  assert.match(res3.summary, /gpt-4o→gpt-5\.1-2025-11/);

  // Case 4: Stored api-version=2025-01-04-preview rejected with 404 on /openai/models -> falls back to 2024-10-21 + 2024-12-01-preview
  const key4 = crypto.createHash('md5').update('az-real-deps-4').digest('hex');
  const res4 = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://westlake-test.openai.azure.com|${key4}|2025-01-04-preview`,
      context_snippet: '',
    }),
    {
      httpRequest: async (req) => {
        if (req.url.includes('/openai/models?api-version=2025-01-04-preview')) {
          return mockResp(404, { error: { code: 'Resource not found' } });
        }
        if (req.url.includes('/openai/models?api-version=2024-10-21')) {
          return mockResp(200, { data: [{ id: 'gpt-4.1-mini' }] });
        }
        if (req.url.includes('/openai/deployments?')) {
          return mockResp(200, {
            data: [{ id: 'gpt-35', model: 'gpt-4.1-mini', status: 'succeeded' }],
          });
        }
        if (req.url.includes('/deployments/gpt-35/chat/completions?api-version=2024-12-01-preview')) {
          return mockResp(200, { model: 'gpt-4.1-mini-2025-04-14', choices: [{ message: { content: 'ok' } }] });
        }
        return mockResp(404, { error: { code: 'DeploymentNotFound' } });
      },
    },
  );
  assert.equal(res4.tier, 'paid');
  assert.deepEqual(res4.models_sample, ['gpt-35→gpt-4.1-mini']);
  assert.match(res4.summary, /gpt-35→gpt-4\.1-mini/);

  // Guard: when live probe fails network reachability on an Azure key (probed: false),
  // LLM context fallback MUST NOT promote it to 'paid' even if context mentions 200 OK on another endpoint.
  const tmpDirGuard = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-az-llm-guard-'));
  const dbGuard = new FleetDB(path.join(tmpDirGuard, 'fleet.db'), crypto.randomBytes(32));
  try {
    const azKeyUnreachable = crypto.createHash('md5').update('az-unreachable-guard').digest('hex');
    const azItemUnreachable = makeCred({
      id: 'az-unreachable-guard',
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://missing-cog.cognitiveservices.azure.com|${azKeyUnreachable}|2025-04-01`,
      context_snippet: 'earlier log showed HTTP 200 on different endpoint for same project',
    });
    const guardMgr = new CredentialClassifierManager(
      dbGuard,
      async () =>
        JSON.stringify([
          {
            idx: 0,
            tier: 'paid',
            sub_provider: 'Azure OpenAI',
            base_url: 'https://missing-cog.cognitiveservices.azure.com',
            summary: '实测200正常出token',
          },
        ]),
      async () => ({
        probed: false,
        tier: 'unverified',
        sub_provider: 'Azure OpenAI',
        base_url: 'https://missing-cog.cognitiveservices.azure.com',
        summary: '',
        probe_mode: 'deep',
      }),
      { sameOriginJitterRangeMs: [0, 0] },
    );
    await guardMgr.classifyCredentials([azItemUnreachable], { force: true, mode: 'all' });
    const savedTag = dbGuard.getCredentialAiTagsMap().get(computeCredentialTagKey(azItemUnreachable));
    assert.equal(savedTag?.tier, 'unverified');
    assert.match(savedTag?.summary || '', /主动探活未连通/);
  } finally {
    dbGuard.close();
    fs.rmSync(tmpDirGuard, { recursive: true, force: true });
  }
});

test('AQ.Ab8 dual-endpoint probing rescues Google AI Studio keys and phase3 drops truncated AQ.Ab8 / SA JSON fragments', async () => {
  const mockResp = (status: number, body: unknown): ProbeHttpResponse => ({
    status,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: {},
  });

  // 1. 53-char AQ.Ab8RN6... Google AI Studio key: Vertex returns 403 -> automatically falls back to generativelanguage.googleapis.com -> paid Gemini!
  const aiStudioAqKey = `AQ.Ab8RN6${'K7m9P2q4R6t8V0w2X4y6Z8a1B3c5D7e9F1g3H5j7L9n1'}`;
  assert.equal(aiStudioAqKey.length, 53);
  const hitUrls: string[] = [];
  const rescuedRes = await probeCredentialLive(
    makeCred({
      kind: 'vertex_api_key',
      provider_group: 'vertex',
      secret: aiStudioAqKey,
    }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        hitUrls.push(req.url);
        if (req.url.includes('aiplatform.googleapis.com')) {
          return mockResp(403, { error: { code: 403, message: 'Caller does not have permission', status: 'PERMISSION_DENIED' } });
        }
        if (req.url.includes('generativelanguage.googleapis.com/v1beta/models?')) {
          return mockResp(200, {
            models: [{ name: 'models/gemini-2.5-flash' }, { name: 'models/gemini-2.5-pro' }],
          });
        }
        if (req.url.includes('generativelanguage.googleapis.com/v1beta/models/') && req.url.includes(':generateContent')) {
          return mockResp(200, { candidates: [{ content: { parts: [{ text: '1' }] } }] });
        }
        return mockResp(404, {});
      },
    },
  );
  assert.equal(rescuedRes.probed, true);
  assert.equal(rescuedRes.tier, 'low_tier');
  assert.equal(rescuedRes.sub_provider, 'Gemini');
  assert.ok(hitUrls.some((u) => u.includes('aiplatform.googleapis.com')));
  assert.ok(hitUrls.some((u) => u.includes('generativelanguage.googleapis.com')));

  // 2. Context-hinted AQ.Ab8 key with generativelanguage.googleapis.com goes straight to AI Studio without hitting Vertex
  const hintedUrls: string[] = [];
  const hintedRes = await probeCredentialLive(
    makeCred({
      kind: 'vertex_api_key',
      provider_group: 'vertex',
      secret: aiStudioAqKey,
      context_snippet: 'provider=gemini | base_url=https://generativelanguage.googleapis.com/v1beta',
    }),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        hintedUrls.push(req.url);
        if (req.url.includes('generativelanguage.googleapis.com/v1beta/models?')) {
          return mockResp(200, { models: [{ name: 'models/gemini-2.5-flash' }] });
        }
        if (req.url.includes(':generateContent')) {
          return mockResp(402, { error: { code: 402, message: 'Billing required' } });
        }
        return mockResp(404, {});
      },
    },
  );
  assert.equal(hintedRes.tier, 'free');
  assert.equal(hintedRes.sub_provider, 'Gemini');
  assert.equal(hintedRes.http_status, 402);
  assert.ok(hintedUrls.every((u) => u.includes('generativelanguage.googleapis.com')));

  // 3. Dead AQ.Ab8 key rejected on BOTH Vertex (401) and AI Studio (401) -> invalid
  const deadAqRes = await probeCredentialLive(
    makeCred({
      kind: 'vertex_api_key',
      provider_group: 'vertex',
      secret: `AQ.Ab8RN6${'DeadKey9876543210abcdef9876543210abcdef123456'}`,
    }),
    {
      zeroCostOnly: false,
      httpRequest: async () => mockResp(401, { error: { code: 401, message: 'API key not valid' } }),
    },
  );
  assert.equal(deadAqRes.probed, true);
  assert.equal(deadAqRes.tier, 'invalid');

  // 4. Phase3 extraction filters truncated AQ.Ab8... ellipsis previews, prefix fragments, and ellipsis-truncated SA JSONs
  const { privateKey: fullRsaPem } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const fullSa = JSON.stringify({
    type: 'service_account',
    project_id: 'clean-dedup-gcp',
    client_email: 'svc@clean-dedup-gcp.iam.gserviceaccount.com',
    private_key: fullRsaPem,
  });
  const ellipsisSa = JSON.stringify({
    type: 'service_account',
    project_id: 'clean-dedup-gcp',
    client_email: 'svc@clean-dedup-gcp.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC...\n-----END PRIVATE KEY-----\n',
  });
  const missingEndSa = JSON.stringify({
    type: 'service_account',
    project_id: 'broken-only-gcp',
    client_email: 'svc@broken-only-gcp.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj',
  });
  const corruptedDupSa = JSON.stringify({
    type: 'service_account',
    project_id: 'clean-dedup-gcp',
    client_email: 'svc@clean-dedup-gcp.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\nNOT_VALID_BASE64_ASN1_BODY\n-----END PRIVATE KEY-----\n',
  });
  const truncatedPrefix48 = aiStudioAqKey.slice(0, 48);

  const cleaned = extractCredentialsAndKeys(
    [],
    [
      {
        node_id: 'n1',
        node_name: 'n1',
        task_id: '20',
        session_key: 'main',
        intent_id: '',
        worker: 'w1',
        main_seg: 0,
        seq: 1,
        ts: '2026-12-14T00:00:00Z',
        kind: 'result',
        tool: 'bash',
        summary: `preview: ${aiStudioAqKey.slice(0, 44)}... and prefix ${truncatedPrefix48}`,
        detail: [fullSa, ellipsisSa, missingEndSa, corruptedDupSa, `full key: ${aiStudioAqKey}`].join('\n'),
        is_error: false,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: '2026-12-14T00:00:00Z',
      },
    ],
    [],
    [],
  );

  const aqExtracted = cleaned.filter((c) => c.kind === 'vertex_api_key');
  assert.equal(aqExtracted.length, 1, 'Must keep only the full 53-char AQ.Ab8 key and drop ellipsis/prefix fragments');
  assert.equal(aqExtracted[0].secret, aiStudioAqKey);

  const saExtracted = cleaned.filter((c) => c.kind === 'vertex_sa_json');
  assert.equal(saExtracted.length, 1, 'Must drop ellipsis, missing-END, and corrupted duplicate SA JSONs');
  assert.ok(saExtracted[0].secret.includes('clean-dedup-gcp'));
});

test('P0+P1 prober & extractor handle Azure Claude/APIM/Foundry/Responses, Anthropic OAuth/Admin, binary ABSK, and OpenAI missing scopes', async () => {
  const mockResp = (status: number, body: unknown, headers: Record<string, string> = {}): ProbeHttpResponse => ({
    status,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers,
  });
  const azHex = crypto.createHash('md5').update('p0-p1-az').digest('hex');

  // 1. Azure Claude: default flagship claude-fable-5-2 returns 404 -> automatically steps down to claude-sonnet-4-6
  const azClaudeModelsTried: string[] = [];
  const azClaudeStepDown = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://p0-az-claude.services.ai.azure.com/anthropic/v1/messages|${azHex}|v1`,
    }),
    {
      targetModels: { azure_claude: ['claude-fable-5-2'] },
      httpRequest: async (req) => {
        const b = JSON.parse(req.body || '{}') as { model?: string };
        azClaudeModelsTried.push(String(b.model || ''));
        if (b.model === 'claude-fable-5-2') {
          return mockResp(404, { error: { message: 'DeploymentNotFound' } });
        }
        return mockResp(200, { id: 'msg_az_step', content: [{ text: '1' }] });
      },
    },
  );
  assert.equal(azClaudeStepDown.tier, 'low_tier');
  assert.equal(azClaudeStepDown.sub_provider, 'Azure Claude');
  assert.deepEqual(azClaudeModelsTried, ['claude-fable-5-2', 'claude-sonnet-4-6']);

  // 2. Azure AI Foundry host with 404 on /openai/v1/models falls back automatically to /anthropic/v1/messages -> Azure Claude
  const foundryUrls: string[] = [];
  const foundryToClaude = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://foundry-claude-only.services.ai.azure.com|${azHex}|v1`,
    }),
    {
      httpRequest: async (req) => {
        foundryUrls.push(req.url);
        if (req.url.endsWith('/openai/v1/models')) return mockResp(404, { error: { code: 'NotFound' } });
        if (req.url === 'https://foundry-claude-only.services.ai.azure.com/anthropic/v1/messages') {
          return mockResp(200, { id: 'msg_fc', content: [{ text: '1' }] });
        }
        return mockResp(404, {});
      },
    },
  );
  assert.equal(foundryToClaude.tier, 'paid');
  assert.equal(foundryToClaude.sub_provider, 'Azure Claude');
  assert.ok(foundryUrls.some((u) => u.endsWith('/anthropic/v1/messages')));

  // 3. Azure APIM Ocp-Apim-Subscription-Key + APIM path prefix (/vurbo-aoai/openai/deployments/...)
  const apimRes = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://apim-demo.azure-api.net|${azHex}|2025-04-01-preview`,
      context_snippet: 'Ocp-Apim-Subscription-Key | /vurbo-aoai/openai/deployments/gpt-4o',
    }),
    {
      httpRequest: async (req) => {
        if (req.headers?.['Ocp-Apim-Subscription-Key'] !== azHex) {
          return mockResp(401, { statusCode: 401, message: 'Access denied due to missing subscription key' });
        }
        if (req.url.includes('/vurbo-aoai/openai/deployments/gpt-4o/chat/completions')) {
          return mockResp(200, { choices: [{ message: { content: '1' } }] });
        }
        return mockResp(404, {});
      },
    },
  );
  assert.equal(apimRes.tier, 'paid');
  assert.match(apimRes.summary, /Ocp-Apim/);

  // 4. Azure /openai/v1/responses fallback when /openai/v1/chat/completions returns 404
  const respFallback = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://resp-only.services.ai.azure.com/openai/v1|${azHex}|v1`,
    }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/openai/v1/models')) {
          return mockResp(200, { data: [{ id: 'gpt-5-codex' }] });
        }
        if (req.url.endsWith('/openai/v1/chat/completions')) {
          return mockResp(400, { error: { message: 'Responses API required' } });
        }
        if (req.url.endsWith('/openai/v1/responses')) {
          return mockResp(200, { id: 'resp_1', output_text: '1' });
        }
        return mockResp(404, {});
      },
    },
  );
  assert.equal(respFallback.tier, 'paid');
  assert.equal(respFallback.sub_provider, 'Azure OpenAI');

  // 5. Anthropic sk-ant-oat01-... uses Bearer + anthropic-beta (NO x-api-key), and sk-ant-admin01-... hits /v1/organizations/api_keys
  const oatToken = 'sk-ant-' + 'oat01-ValidOAuthMaxSubTokenK7m9P2q4R6t8V0w2X4y6Z8a1B3c5D7e9F1g3H5j7L9n1P2q4R6t8V0w2';
  const oatRes = await probeCredentialLive(
    makeCred({ kind: 'anthropic_key', provider_group: 'ant', secret: oatToken }),
    {
      httpRequest: async (req) => {
        assert.equal(req.headers?.['x-api-key'], undefined, 'Must not send x-api-key for sk-ant-oat tokens');
        assert.equal(req.headers?.Authorization, `Bearer ${oatToken}`);
        assert.equal(req.headers?.['anthropic-beta'], 'oauth-2025-04-20');
        if (req.url.endsWith('/v1/models')) return mockResp(200, { data: [{ id: 'claude-sonnet-4-6' }] });
        if (req.url.endsWith('/v1/messages')) return mockResp(200, { id: 'msg_oat', content: [{ text: '1' }] });
        return mockResp(404, {});
      },
    },
  );
  assert.equal(oatRes.tier, 'paid');
  assert.equal(oatRes.sub_provider, 'Anthropic');

  const adminToken = 'sk-' + 'ant-admin01-OrgMgmtAdminKeyM8n3B5v7C9x1Z2a4S6d8F0g2H4j6K8l0P2o4I6u8Y0t2R4e6W8q0';
  const adminRes = await probeCredentialLive(
    makeCred({ kind: 'anthropic_key', provider_group: 'ant', secret: adminToken }),
    {
      httpRequest: async (req) => {
        assert.ok(req.url.includes('/v1/organizations/api_keys?limit=1'));
        assert.equal(req.headers?.['x-api-key'], adminToken);
        return mockResp(200, { data: [] });
      },
    },
  );
  assert.equal(adminRes.tier, 'free');
  assert.equal(adminRes.sub_provider, 'Anthropic Admin');
  assert.equal(adminRes.summary, 'Anthropic Admin · 仅组织管理不可推理');

  // 6. OpenAI 401 Missing scopes on /v1/models falls through to /v1/chat/completions -> paid
  const oaiMissingScope = await probeCredentialLive(
    makeCred({
      kind: 'openai_key',
      provider_group: 'oai',
      secret: 'sk-' + 'proj-MissingScopeKey9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q4r',
    }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/v1/models')) {
          return mockResp(401, {
            error: { message: 'You have insufficient permissions for this operation. Missing scopes: api.model.read.' },
          });
        }
        if (req.url.endsWith('/v1/chat/completions')) {
          return mockResp(200, { choices: [{ message: { content: '1' } }] });
        }
        return mockResp(404, {});
      },
    },
  );
  assert.equal(oaiMissingScope.tier, 'paid');

  // 7. Extractor drops binary WASM ABSK strings & masked sk-ant-...-... previews while keeping real ABSK & sk-ant-admin01
  const fakeWasmAbsk = 'ABSK' + Buffer.from('not-a-bedrock-key-binary-wasm-chunk-Q7w9E2r4', 'utf8').toString('base64');
  const realAbsk = 'ABSK' + Buffer.from('BedrockAPIKey-prod99:RealSecretK8m2P4q6R8t0V2w4', 'utf8').toString('base64');
  const fullAntKey = 'sk-ant-api03-' + 'FullRealAntK7m9P2q4R6t8V0w2X4y6Z8a1B3c5D7e9F1g3H5j7L9n1P2q4R6t8V0w2X4y6Z8abcdAA';
  const ext = extractCredentialsAndKeys(
    [],
    [
      {
        node_id: 'n1',
        node_name: 'n1',
        task_id: '77',
        session_key: 'main',
        intent_id: '',
        worker: 'w1',
        main_seg: 0,
        seq: 1,
        ts: '2026-12-14T00:00:00Z',
        kind: 'result',
        tool: 'bash',
        summary: `masked=${fullAntKey.slice(0, 28)}-…-abcdAA and ${fakeWasmAbsk}`,
        detail: `real_absk=${realAbsk} region=us-west-2\nadmin=${adminToken}\nfull=${fullAntKey}\nprefix=${fullAntKey.slice(0, 50)}\napim=https://apim-demo.azure-api.net/vurbo-aoai/openai/deployments/gpt-4o/chat/completions`,
        is_error: false,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: '2026-12-14T00:00:00Z',
      },
    ],
    [],
    [],
  );
  assert.equal(ext.filter((c) => c.kind === 'aws_bedrock_key').length, 1);
  assert.ok(ext.some((c) => c.secret === `${realAbsk}|us-west-2`));
  assert.ok(!ext.some((c) => c.secret.includes(fakeWasmAbsk)), 'Fake WASM ABSK must be dropped');
  const antExt = ext.filter((c) => c.kind === 'anthropic_key');
  assert.equal(antExt.length, 2, 'Must keep full sk-ant-api03 and sk-ant-admin01 while dropping masked/prefix fragments');
  assert.ok(antExt.some((c) => c.secret === adminToken));
  assert.ok(antExt.some((c) => c.secret === fullAntKey));

  // 8. Gemini Stage 2 prioritizes fast-lite (3.5-flash-lite) before slow/hanging 3.8-flash / 3.7-flash
  const gemFastOrderCalls: string[] = [];
  const gemFastOrderRes = await probeCredentialLive(
    makeCred({
      kind: 'gemini_key',
      provider_group: 'gemini',
      secret: 'AI' + 'zaSyB9x7M5q3R1v8K2n4P6t0W2y4Z6a8C1e3G5j',
    }),
    {
      targetModels: { gemini: ['gemini-4-neon'] },
      httpRequest: async (req) => {
        if (req.url.includes('/v1beta/models?')) {
          return mockResp(200, {
            models: [
              { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-3.7-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
            ],
          });
        }
        gemFastOrderCalls.push(req.url);
        if (req.url.includes('gemini-4-neon:generateContent')) {
          return mockResp(429, { error: { code: 429, message: 'You exceeded your current quota' } });
        }
        if (req.url.includes('gemini-3.5-flash-lite:generateContent')) {
          return mockResp(200, { candidates: [{ content: { parts: [{ text: 'OK' }] } }] });
        }
        throw new Error(`Unexpected slow model probe: ${req.url}`);
      },
    },
  );
  assert.equal(gemFastOrderRes.tier, 'low_tier');
  assert.match(gemFastOrderRes.summary, /gemini-3\.5-flash-lit/);
  assert.equal(gemFastOrderCalls.length, 2);
  assert.ok(gemFastOrderCalls[1].includes('gemini-3.5-flash-lite:generateContent'));
  assert.ok(!gemFastOrderCalls.some((u) => u.includes('gemini-3.8-flash') || u.includes('gemini-3.7-flash')));
});

test('extracts and probes Google-Antigravity-Plan auth_json from native and CLIProxyAPI formats', async (t) => {
  const prevId = process.env.ANTIGRAVITY_OAUTH_CLIENT_ID;
  const prevSec = process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET;
  process.env.ANTIGRAVITY_OAUTH_CLIENT_ID = 'test-antigravity-client-id';
  process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET = 'test-antigravity-client-secret';
  t.after(() => {
    if (prevId === undefined) delete process.env.ANTIGRAVITY_OAUTH_CLIENT_ID;
    else process.env.ANTIGRAVITY_OAUTH_CLIENT_ID = prevId;
    if (prevSec === undefined) delete process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET;
    else process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET = prevSec;
  });
  const nativeJson = JSON.stringify({
    token: {
      access_token: 'ya29.a0NativeAccess123456',
      token_type: 'Bearer',
      refresh_token: '1//0gNativeRefreshToken1234567890abcdef',
      expiry: '2026-11-13T20:02:26Z',
    },
    auth_method: 'consumer',
    id_token_email: 'ops@darmist.com',
  });
  const cliproxyJson = JSON.stringify({
    access_token: 'ya29.a0CliProxyAccess123456',
    disabled: false,
    email: 'cliproxy@gmail.com',
    expired: '2026-12-11T09:08:34+08:00',
    expires_in: 3599,
    project_id: 'spiritual-ivy-0n8hz',
    refresh_token: '1//0gCliProxyRefreshToken1234567890abcdef',
    type: 'antigravity',
  });

  const extracted = extractCredentialsAndKeys(
    [],
    [
      {
        node_id: 'n1',
        node_name: '198.51.100.110',
        task_id: '13',
        seq: 1,
        ts: '2026-12-14T07:00:00Z',
        kind: 'tool_result',
        tool: 'Bash',
        summary: 'antigravity oauth tokens',
        detail: `1) ${nativeJson}\n2) ${cliproxyJson}`,
      } as any,
    ],
  );
  const agyCreds = extracted.filter((c) => c.kind === 'antigravity_auth_json');
  assert.equal(agyCreds.length, 2);
  assert.equal(agyCreds[0].provider_group, 'antigravity');

  const parsedCliProxy = JSON.parse(agyCreds[1].secret);
  assert.equal(parsedCliProxy.auth_method, 'consumer');
  assert.equal(parsedCliProxy.id_token_email, 'cliproxy@gmail.com');
  assert.equal(parsedCliProxy.token.refresh_token, '1//0gCliProxyRefreshToken1234567890abcdef');

  // 1. allowedTiers only -> free (must NOT false-positive as paid standard-tier)
  const freeOnlyRes = await probeCredentialLive(agyCreds[0], {
    zeroCostOnly: true,
    httpRequest: async (req) => {
      if (req.url === 'https://oauth2.googleapis.com/token') {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ access_token: 'ya29.freshToken', expires_in: 3599, token_type: 'Bearer' }),
        };
      }
      if (req.url === 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist') {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ allowedTiers: [{ id: 'standard-tier', isDefault: true }] }),
        };
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    },
  });
  assert.equal(freeOnlyRes.probed, true);
  assert.equal(freeOnlyRes.tier, 'free');
  assert.match(freeOnlyRes.summary, /Free.*ops@darmist\.com/);
  assert.equal(JSON.parse(freeOnlyRes.updated_secret || '{}')._plan_type, 'Free');

  // 2. paidTier g1-pro-tier -> AI Pro paid
  const proRes = await probeCredentialLive(agyCreds[0], {
    zeroCostOnly: true,
    httpRequest: async (req) => {
      if (req.url === 'https://oauth2.googleapis.com/token') {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ access_token: 'ya29.freshPro', expires_in: 3599, token_type: 'Bearer' }),
        };
      }
      if (req.url === 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist') {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            currentTier: { id: 'free-tier' },
            paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
          }),
        };
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    },
  });
  assert.equal(proRes.probed, true);
  assert.equal(proRes.tier, 'paid');
  assert.match(proRes.summary, /AI Pro.*ops@darmist\.com/);
  assert.equal(JSON.parse(proRes.updated_secret || '{}')._plan_type, 'AI Pro');

  // 3. paidTier g1-ultra-tier with ANTIGRAVITY 400 fallback to IDE_UNSPECIFIED -> AI Ultra paid
  let loadCalls = 0;
  const ultraRes = await probeCredentialLive(agyCreds[0], {
    zeroCostOnly: true,
    httpRequest: async (req) => {
      if (req.url === 'https://oauth2.googleapis.com/token') {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ access_token: 'ya29.freshUltra', expires_in: 3599, token_type: 'Bearer' }),
        };
      }
      if (req.url === 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist') {
        loadCalls += 1;
        if (loadCalls === 1) {
          return { status: 400, headers: {}, body: JSON.stringify({ error: { message: 'unsupported ideType' } }) };
        }
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            paidTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
          }),
        };
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    },
  });
  assert.equal(loadCalls, 2);
  assert.equal(ultraRes.probed, true);
  assert.equal(ultraRes.tier, 'paid');
  assert.match(ultraRes.summary, /AI Ultra.*ops@darmist\.com/);
  assert.equal(JSON.parse(ultraRes.updated_secret || '{}')._plan_type, 'AI Ultra');
});

test('probeCredentialLive classifies third-party relay 403 quota/disabled/WAF, 503 no-channel step-down, and 405/404 non-chat endpoints', async () => {
  const quota403 = await probeCredentialLive(
    makeCred({
      kind: 'relay_api_key',
      provider_group: 'other',
      secret: 'relay|https://quota403.relay.net/v1|sk-8Kp3mN9qR2vT5xW7zA1cD4fG6hJ0kL2pQ5sT8uV',
    }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/models')) return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'gpt-4o' }] }) };
        return {
          status: 403,
          headers: {},
          body: JSON.stringify({ error: { code: 'insufficient_user_quota', type: 'new_api_error', message: '用户额度不足, 剩余额度: $0.000000' } }),
        };
      },
    },
  );
  assert.equal(quota403.probed, true);
  assert.equal(quota403.tier, 'free');
  assert.match(quota403.summary, /零余额|欠费/);

  const step503 = await probeCredentialLive(
    makeCred({
      kind: 'relay_api_key',
      provider_group: 'other',
      secret: 'relay|https://step503.relay.net/v1|sk-9Lq4nP0sU3wX6yZ8bB2eF5gH7jK1mN3rS6vW9xY',
    }),
    {
      targetModels: { openai: ['gpt-6.3-astra'] },
      httpRequest: async (req) => {
        if (req.url.endsWith('/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-4o' }] }) };
        }
        const parsed = JSON.parse(req.body || '{}') as { model?: string };
        if (parsed.model === 'gpt-6.3-astra') {
          return {
            status: 503,
            headers: {},
            body: JSON.stringify({ error: { code: 'model_not_found', message: 'No available channel for model gpt-6.3-astra under group default' } }),
          };
        }
        return { status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) };
      },
    },
  );
  assert.equal(step503.probed, true);
  assert.equal(step503.tier, 'paid');

  const dead503 = await probeCredentialLive(
    makeCred({
      kind: 'relay_api_key',
      provider_group: 'other',
      secret: 'relay|https://dead503.relay.net/v1|sk-7Jm2lK8pQ1tV4wY6zC9dF3gH5jM8nP0rT4vX7yZ',
    }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/models')) return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'gpt-4o' }] }) };
        return {
          status: 503,
          headers: {},
          body: JSON.stringify({ error: { code: 'model_not_found', message: 'No available channel for model gpt-4o under group default' } }),
        };
      },
    },
  );
  assert.equal(dead503.probed, true);
  assert.equal(dead503.tier, 'invalid');
  assert.equal(dead503.summary, '实测503无可用渠道');

  const method405 = await probeCredentialLive(
    makeCred({
      kind: 'relay_api_key',
      provider_group: 'other',
      secret: 'relay|https://method405.relay.net/v1|sk-6Hk1jG7nM0sR3uW5yA8bE2fH4jL7pQ9sU3wZ6xB',
    }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/models')) return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'gpt-4o' }] }) };
        return { status: 405, headers: {}, body: JSON.stringify({ detail: 'Method Not Allowed' }) };
      },
    },
  );
  assert.equal(method405.probed, true);
  assert.equal(method405.tier, 'invalid');
  assert.equal(method405.summary, '实测405非标准对话接口');

  const waf403 = await probeCredentialLive(
    makeCred({
      kind: 'relay_api_key',
      provider_group: 'other',
      secret: 'relay|https://waf403.relay.net/v1|sk-5Gj0hF6mL9rQ2tV4xZ7aD1eG3hK6nP8rT2vY5wA',
    }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/models')) return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'gpt-4o' }] }) };
        return { status: 403, headers: {}, body: '<!DOCTYPE html><html><title>Just a moment...</title><body>Cloudflare</body></html>' };
      },
    },
  );
  assert.equal(waf403.probed, true);
  assert.equal(waf403.tier, 'unverified');

  const disabled403 = await probeCredentialLive(
    makeCred({
      kind: 'relay_api_key',
      provider_group: 'other',
      secret: 'relay|https://disabled403.relay.net/v1|sk-4Fi9gE5kK8qP1sU3wY6zC0dF2gJ5mN7qS1uX4vZ',
    }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/models')) return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'gpt-4o' }] }) };
        return { status: 403, headers: {}, body: JSON.stringify({ error: { message: '当前令牌已禁用' } }) };
      },
    },
  );
  assert.equal(disabled403.probed, true);
  assert.equal(disabled403.tier, 'invalid');

  const notfound404 = await probeCredentialLive(
    makeCred({
      kind: 'relay_api_key',
      provider_group: 'other',
      secret: 'relay|https://notfound404.relay.net/v1|sk-3Eh8fD4jJ7pN0rT2vX5yB9cE1fH4lM6pR0tW3uY',
    }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/models')) return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'gpt-4o' }] }) };
        return { status: 404, headers: {}, body: JSON.stringify({ detail: 'Not Found' }) };
      },
    },
  );
  assert.equal(notfound404.probed, true);
  assert.equal(notfound404.tier, 'invalid');
  assert.equal(notfound404.summary, '实测404无对话接口');

  // Public third-party ECONNREFUSED -> invalid & cached by host:port; official/private ECONNREFUSED stays unverified
  const ctx = createProbeBatchContext();
  let refusedCalls = 0;
  const refusedHttp: ProbeHttpRequestFn = async (req) => {
    if (req.url.includes('dead-port-relay.net:9000')) {
      refusedCalls += 1;
      const err = new Error('connect ECONNREFUSED 203.0.113.77:9000') as NodeJS.ErrnoException;
      err.code = 'ECONNREFUSED';
      throw err;
    }
    if (req.url.includes('10.20.30.40:8000') || req.url.includes('api.openai.com')) {
      const err = new Error('connect ECONNREFUSED') as NodeJS.ErrnoException;
      err.code = 'ECONNREFUSED';
      throw err;
    }
    throw new Error(`Unexpected URL: ${req.url}`);
  };
  const r1 = await probeCredentialLive(
    makeCred({
      kind: 'relay_api_key',
      provider_group: 'other',
      secret: 'relay|https://dead-port-relay.net:9000/v1|sk-2Dg7eC3iI6oM9qS1uW4xA8bD0eG3kL5oQ9sV2tX',
    }),
    { batchContext: ctx, httpRequest: refusedHttp },
  );
  assert.equal(r1.probed, true);
  assert.equal(r1.tier, 'invalid');
  assert.equal(r1.summary, '实测端口拒绝连接(已下线)');
  assert.equal(refusedCalls, 1);

  const r2 = await probeCredentialLive(
    makeCred({
      kind: 'relay_api_key',
      provider_group: 'other',
      secret: 'relay|https://dead-port-relay.net:9000/v1|sk-1Cf6dB2hH5nL8pR0tV3wZ7aC9dF2jK4nP8rU1sW',
    }),
    { batchContext: ctx, httpRequest: refusedHttp },
  );
  assert.equal(r2.probed, true);
  assert.equal(r2.tier, 'invalid');
  assert.equal(refusedCalls, 1, '2nd probe on same host:port must short-circuit with 0 HTTP calls');

  const officialRefused = await probeCredentialLive(
    makeCred({ kind: 'openai_key', provider_group: 'oai', secret: 'sk-' + 'proj-OfficialConnRefused9A8b7C6d5E4f3G2h1J0k9L8' }),
    { batchContext: ctx, httpRequest: refusedHttp },
  );
  assert.equal(officialRefused.probed, false);
  assert.equal(officialRefused.tier, 'unverified');

  const privateRefused = await probeCredentialLive(
    makeCred({
      kind: 'relay_api_key',
      provider_group: 'other',
      secret: 'relay|http://10.20.30.40:8000/v1|sk-0Be5cA1gG4mK7oQ9sU2vY6zB8cE1iJ3mO7qT0rV',
    }),
    { allowPrivateUrlForTest: true, batchContext: ctx, httpRequest: refusedHttp },
  );
  assert.equal(privateRefused.probed, false);
  assert.equal(privateRefused.tier, 'unverified');
});

test('Azure Claude on *.cognitiveservices.azure.com handles dirty 3rd segment, .services.ai.azure.com alias fallback, mixed OpenAI+Claude, and 401 invalid', async () => {
  const mockResp = (status: number, body: unknown, headers: Record<string, string> = {}): ProbeHttpResponse => ({
    status,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers,
  });
  const azKey = crypto.createHash('md5').update('az-claude-cog-live').digest('hex');
  const assertCleanApiVersions = (urls: string[]) => {
    for (const rawUrl of urls) {
      assert.ok(!rawUrl.includes('头') && !rawUrl.includes('%E5%A4%B4') && !rawUrl.includes('anthropic-version'), `Dirty 3rd segment leaked into URL: ${rawUrl}`);
      const parsed = new URL(rawUrl);
      const apiVer = parsed.searchParams.get('api-version');
      if (apiVer !== null) {
        assert.match(apiVer, /^(?:v1|202\d-\d{2}-\d{2}(?:-preview)?)$/i, `Invalid api-version query param: ${apiVer} in ${rawUrl}`);
      }
    }
  };

  // 1a. Exact reproduction with dirty 3rd segment -> matching target model claude-sonnet-5 -> paid
  const dirtyUrlsPaid: string[] = [];
  const dirtyPaid = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://azurec142757.cognitiveservices.azure.com|${azKey}|x-api-key + anthropic-version: 2023-06-01 (api-key 头会 401)`,
    }),
    {
      targetModels: { azure_claude: ['claude-sonnet-5'] },
      httpRequest: async (req) => {
        dirtyUrlsPaid.push(req.url);
        if (req.url === 'https://azurec142757.cognitiveservices.azure.com/anthropic/v1/messages') {
          if (req.headers?.['api-key']) {
            return mockResp(401, { error: { type: 'authentication_error', message: 'invalid api-key header' } });
          }
          const body = JSON.parse(req.body || '{}') as { model?: string };
          if (req.headers?.['x-api-key'] === azKey && req.headers?.['anthropic-version'] === '2023-06-01' && body.model === 'claude-sonnet-5') {
            return mockResp(200, { id: 'msg_cog_paid', type: 'message', model: 'claude-sonnet-5', content: [{ type: 'text', text: '1' }] });
          }
          return mockResp(404, { error: { message: 'DeploymentNotFound' } });
        }
        return mockResp(404, {});
      },
    },
  );
  assertCleanApiVersions(dirtyUrlsPaid);
  assert.equal(dirtyPaid.probed, true);
  assert.equal(dirtyPaid.tier, 'paid');
  assert.equal(dirtyPaid.sub_provider, 'Azure Claude');
  assert.equal(dirtyPaid.base_url, 'https://azurec142757.cognitiveservices.azure.com/anthropic/v1/messages');

  // 1b. Exact reproduction stepped down when target model is ['claude-opus-5-5'] -> low_tier
  const dirtyUrlsStep: string[] = [];
  const dirtyStepDown = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://azurec142757.cognitiveservices.azure.com|${azKey}|x-api-key + anthropic-version: 2023-06-01 (api-key 头会 401)`,
    }),
    {
      targetModels: { azure_claude: ['claude-opus-5-5'] },
      httpRequest: async (req) => {
        dirtyUrlsStep.push(req.url);
        if (req.url === 'https://azurec142757.cognitiveservices.azure.com/anthropic/v1/messages') {
          if (req.headers?.['api-key']) {
            return mockResp(401, { error: { type: 'authentication_error', message: 'invalid api-key header' } });
          }
          const body = JSON.parse(req.body || '{}') as { model?: string };
          if (body.model === 'claude-opus-5-5') {
            return mockResp(404, { error: { message: 'DeploymentNotFound' } });
          }
          if (req.headers?.['x-api-key'] === azKey && body.model === 'claude-sonnet-5') {
            return mockResp(200, { id: 'msg_cog_step', type: 'message', model: 'claude-sonnet-5', content: [{ type: 'text', text: '1' }] });
          }
          return mockResp(404, { error: { message: 'DeploymentNotFound' } });
        }
        return mockResp(404, {});
      },
    },
  );
  assertCleanApiVersions(dirtyUrlsStep);
  assert.equal(dirtyStepDown.probed, true);
  assert.equal(dirtyStepDown.tier, 'low_tier');
  assert.equal(dirtyStepDown.sub_provider, 'Azure Claude');
  assert.ok(dirtyStepDown.models_sample?.includes('claude-sonnet-5'));

  // 2. Clean *.cognitiveservices.azure.com|<key> with custom Claude deployment + 404 on .cognitiveservices/anthropic -> alias .services.ai.azure.com/anthropic 200
  const aliasHits: string[] = [];
  const aliasPaid = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://cog-alias-claude.cognitiveservices.azure.com|${azKey}`,
    }),
    {
      httpRequest: async (req) => {
        aliasHits.push(req.url);
        if (req.url.startsWith('https://cog-alias-claude.cognitiveservices.azure.com/openai/models?')) {
          return mockResp(200, { data: [{ id: 'gpt-4o' }] });
        }
        if (req.url.startsWith('https://cog-alias-claude.cognitiveservices.azure.com/openai/deployments?')) {
          return mockResp(200, {
            data: [{ id: 'my-claude-sonnet-5', model: 'claude-sonnet-5', status: 'succeeded' }],
          });
        }
        if (req.url === 'https://cog-alias-claude.cognitiveservices.azure.com/anthropic/v1/messages') {
          return mockResp(404, { error: { code: 'NotFound', message: 'Resource not found' } });
        }
        if (req.url === 'https://cog-alias-claude.services.ai.azure.com/anthropic/v1/messages') {
          const body = JSON.parse(req.body || '{}') as { model?: string };
          if (body.model === 'my-claude-sonnet-5' && req.headers?.['x-api-key'] === azKey) {
            return mockResp(200, { id: 'msg_alias_200', type: 'message', model: 'claude-sonnet-5', content: [{ type: 'text', text: '1' }] });
          }
          return mockResp(404, { error: { message: 'DeploymentNotFound' } });
        }
        return mockResp(404, {});
      },
    },
  );
  assert.equal(aliasPaid.probed, true);
  assert.equal(aliasPaid.tier, 'paid');
  assert.equal(aliasPaid.sub_provider, 'Azure Claude');
  assert.equal(aliasPaid.base_url, 'https://cog-alias-claude.services.ai.azure.com/anthropic/v1/messages');
  assert.ok(aliasHits.includes('https://cog-alias-claude.cognitiveservices.azure.com/anthropic/v1/messages'));
  assert.ok(aliasHits.includes('https://cog-alias-claude.services.ai.azure.com/anthropic/v1/messages'));
  assert.ok(aliasPaid.models_sample?.some((m) => m.includes('my-claude-sonnet-5')));

  const aliasSteppedDown = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://cog-alias-claude.cognitiveservices.azure.com|${azKey}`,
    }),
    {
      targetModels: { azure_openai: ['gpt-6.3-astra'], azure_claude: ['claude-opus-5-5'] },
      httpRequest: async (req) => {
        if (req.url.startsWith('https://cog-alias-claude.cognitiveservices.azure.com/openai/models?')) {
          return mockResp(200, { data: [{ id: 'gpt-4o' }] });
        }
        if (req.url.startsWith('https://cog-alias-claude.cognitiveservices.azure.com/openai/deployments?')) {
          return mockResp(200, {
            data: [{ id: 'my-claude-sonnet-5', model: 'claude-sonnet-5', status: 'succeeded' }],
          });
        }
        if (req.url === 'https://cog-alias-claude.cognitiveservices.azure.com/anthropic/v1/messages') {
          return mockResp(404, { error: { code: 'NotFound' } });
        }
        if (req.url === 'https://cog-alias-claude.services.ai.azure.com/anthropic/v1/messages') {
          const body = JSON.parse(req.body || '{}') as { model?: string };
          if (body.model === 'my-claude-sonnet-5') {
            return mockResp(200, { id: 'msg_alias_low', type: 'message', model: 'claude-sonnet-5', content: [{ type: 'text', text: '1' }] });
          }
          return mockResp(404, { error: { message: 'DeploymentNotFound' } });
        }
        return mockResp(404, { error: { code: 'DeploymentNotFound' } });
      },
    },
  );
  assert.equal(aliasSteppedDown.probed, true);
  assert.equal(aliasSteppedDown.tier, 'low_tier');
  assert.equal(aliasSteppedDown.sub_provider, 'Azure Claude');
  assert.equal(aliasSteppedDown.base_url, 'https://cog-alias-claude.services.ai.azure.com/anthropic/v1/messages');

  // 3. Mixed OpenAI (gpt-4o, low_tier) + Claude (claude-opus-5-5, paid) on *.cognitiveservices.azure.com -> Claude paid wins
  const mixedRes = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://cog-mixed-win.cognitiveservices.azure.com|${azKey}|2025-01-04-preview`,
    }),
    {
      targetModels: { azure_openai: ['gpt-6.3-astra'], azure_claude: ['claude-opus-5-5'] },
      httpRequest: async (req) => {
        if (req.url.startsWith('https://cog-mixed-win.cognitiveservices.azure.com/openai/models?')) {
          return mockResp(200, { data: [{ id: 'gpt-4o' }] });
        }
        if (req.url.startsWith('https://cog-mixed-win.cognitiveservices.azure.com/openai/deployments?')) {
          return mockResp(200, {
            data: [
              { id: 'gpt-4o', model: 'gpt-4o', status: 'succeeded' },
              { id: 'claude-opus-5-5', model: 'claude-opus-5-5', status: 'succeeded' },
            ],
          });
        }
        if (req.url.includes('/openai/deployments/gpt-4o/chat/completions')) {
          return mockResp(200, { id: 'chatcmpl_mixed', model: 'gpt-4o', choices: [{ message: { content: '1' } }] });
        }
        if (req.url === 'https://cog-mixed-win.cognitiveservices.azure.com/anthropic/v1/messages') {
          const body = JSON.parse(req.body || '{}') as { model?: string };
          if (body.model === 'claude-opus-5-5') {
            return mockResp(200, { id: 'msg_opus_win', type: 'message', model: 'claude-opus-5-5', content: [{ type: 'text', text: '1' }] });
          }
          return mockResp(404, { error: { message: 'DeploymentNotFound' } });
        }
        return mockResp(404, { error: { code: 'DeploymentNotFound' } });
      },
    },
  );
  assert.equal(mixedRes.probed, true);
  assert.equal(mixedRes.tier, 'paid');
  assert.equal(mixedRes.sub_provider, 'Azure Claude');
  assert.ok(mixedRes.models_sample?.includes('claude-opus-5-5'));
  assert.ok(mixedRes.models_sample?.includes('gpt-4o'));

  // 4. Invalid key (all 401) with dirty 3rd segment -> resolves to invalid and never leaks dirty string in api-version
  const deadUrls: string[] = [];
  const deadKey = crypto.createHash('md5').update('az-claude-cog-dead').digest('hex');
  const dirtyInvalid = await probeCredentialLive(
    makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://azurec142757.cognitiveservices.azure.com|${deadKey}|x-api-key + anthropic-version: 2023-06-01 (api-key 头会 401)`,
    }),
    {
      httpRequest: async (req) => {
        deadUrls.push(req.url);
        return mockResp(401, { error: { type: 'authentication_error', message: 'invalid_api_key' } });
      },
    },
  );
  assertCleanApiVersions(deadUrls);
  assert.ok(deadUrls.length >= 2);
  assert.equal(dirtyInvalid.probed, true);
  assert.equal(dirtyInvalid.tier, 'invalid');
  assert.equal(dirtyInvalid.http_status, 401);
});

test('probeCredentialLive strips failed Gemini Stage 1 models and classifies 3.8-flash / 4-hydrogen availability on low_tier keys', async () => {
  const jsonResp = (status: number, body: unknown) => ({
    status,
    headers: {},
    body: JSON.stringify(body),
  });
  const filler25 = Array.from({ length: 15 }, (_, i) => ({
    name: `models/gemini-2.5-flash-exp-${String(i + 1).padStart(2, '0')}`,
  }));
  const listedModels = [
    { name: 'models/gemini-4-neon' },
    { name: 'models/gemini-4-argon' },
    { name: 'models/gemini-4-carbon' },
    { name: 'models/gemini-4-hydrogen' },
    { name: 'models/gemini-3.8-flash' },
    { name: 'models/gemini-3.5-flash-lite' },
    ...filler25,
  ];
  const cred = makeCred({
    kind: 'gemini_key',
    provider_group: 'gemini',
    secret: 'AI' + 'zaSyGemLowTierOptimizeTest9876543210ab',
  });

  // 0. Routine mode (deepAudit omitted): strips failed Stage 1 models (4-neon/4-argon/4-carbon) WITHOUT probing slow 3.8-flash/4H
  const routinePosts: string[] = [];
  const routineRes = await probeCredentialLive(cred, {
    zeroCostOnly: false,
    targetModels: { gemini: ['gemini-4-neon'] },
    httpRequest: async (req) => {
      if (req.method === 'GET' && req.url.includes('/v1beta/models?')) {
        return jsonResp(200, { models: listedModels });
      }
      routinePosts.push(req.url);
      if (req.url.includes('gemini-4-neon:generateContent') || req.url.includes('gemini-4-carbon:generateContent')) {
        return jsonResp(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota' } });
      }
      if (req.url.includes('gemini-4-argon:generateContent')) {
        return jsonResp(404, { error: { code: 404, status: 'NOT_FOUND', message: 'model not available' } });
      }
      if (req.url.includes('gemini-3.5-flash-lite:generateContent')) {
        return jsonResp(200, { candidates: [{ content: { parts: [{ text: '1' }] } }] });
      }
      throw new Error(`Unexpected extra low-tier call in routine mode: ${req.url}`);
    },
  });
  assert.equal(routineRes.tier, 'low_tier');
  assert.match(routineRes.summary, /仅低阶可用\(无4-neon\)·gemini-3\.5-flash-lit/);
  assert.ok(!(routineRes.models_sample || []).includes('gemini-4-neon'));
  assert.ok(!(routineRes.models_sample || []).includes('gemini-4-argon'));
  assert.ok(!(routineRes.models_sample || []).includes('gemini-4-carbon'));
  assert.ok(routineRes.models_sample?.includes('gemini-3.8-flash'));
  assert.ok(routineRes.models_sample?.includes('gemini-4-hydrogen'));
  assert.ok(!routinePosts.some((u) => u.includes('gemini-3.8-flash') || u.includes('gemini-4-hydrogen')));

  // 1. deepAudit=true: Stage 1 (4-neon/4-carbon 429 quota-0, 4-argon 404) rejected & stripped; 3.5-flash-lite + 3.8-flash + 4-hydrogen 200
  const bothOk = await probeCredentialLive(cred, {
    zeroCostOnly: false,
    deepAudit: true,
    targetModels: { gemini: ['gemini-4-neon'] },
    httpRequest: async (req) => {
      if (req.method === 'GET' && req.url.includes('/v1beta/models?')) {
        return jsonResp(200, { models: listedModels });
      }
      if (req.url.includes('gemini-4-neon:generateContent') || req.url.includes('gemini-4-carbon:generateContent')) {
        return jsonResp(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota' } });
      }
      if (req.url.includes('gemini-4-argon:generateContent')) {
        return jsonResp(404, { error: { code: 404, status: 'NOT_FOUND', message: 'model not available' } });
      }
      if (
        req.url.includes('gemini-3.5-flash-lite:generateContent') ||
        req.url.includes('gemini-3.8-flash:generateContent') ||
        req.url.includes('gemini-4-hydrogen:generateContent')
      ) {
        return jsonResp(200, { candidates: [{ content: { parts: [{ text: '1' }] } }] });
      }
      return jsonResp(404, {});
    },
  });
  assert.equal(bothOk.tier, 'low_tier');
  assert.match(bothOk.summary, /仅低阶可用\(无4-neon\)·可跑3\.8-flash\+4H/);
  assert.ok(!(bothOk.models_sample || []).includes('gemini-4-neon'));
  assert.ok(!(bothOk.models_sample || []).includes('gemini-4-argon'));
  assert.ok(!(bothOk.models_sample || []).includes('gemini-4-carbon'));
  assert.ok(bothOk.models_sample?.includes('gemini-3.8-flash'));
  assert.ok(bothOk.models_sample?.includes('gemini-4-hydrogen'));

  // 2. deepAudit=true: Pure 3.5-flash-lite only (3.8-flash & 4-hydrogen also fail with quota-0 429)
  const liteOnly = await probeCredentialLive(cred, {
    zeroCostOnly: false,
    deepAudit: true,
    targetModels: { gemini: ['gemini-4-neon'] },
    httpRequest: async (req) => {
      if (req.method === 'GET' && req.url.includes('/v1beta/models?')) {
        return jsonResp(200, { models: listedModels });
      }
      if (req.url.includes('gemini-4-argon:generateContent')) {
        return jsonResp(404, { error: { code: 404, status: 'NOT_FOUND', message: 'not found' } });
      }
      if (req.url.includes('gemini-3.5-flash-lite:generateContent')) {
        return jsonResp(200, { candidates: [{ content: { parts: [{ text: '1' }] } }] });
      }
      return jsonResp(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota limit: 0' } });
    },
  });
  assert.equal(liteOnly.tier, 'low_tier');
  assert.match(liteOnly.summary, /仅低阶可用\(无4-neon\/3\.8-flash\/4H\)·gemini-3\.5-flash-lit/);
  for (const m of ['gemini-4-neon', 'gemini-4-argon', 'gemini-4-carbon', 'gemini-3.8-flash', 'gemini-4-hydrogen']) {
    assert.ok(!(liteOnly.models_sample || []).includes(m), `Expected ${m} to be stripped from models_sample`);
  }

  // 3. deepAudit=true: 3.8-flash returns 503 high demand + 4-hydrogen times out -> keeps both and notes busy
  const busyTimeout = await probeCredentialLive(cred, {
    zeroCostOnly: false,
    deepAudit: true,
    targetModels: { gemini: ['gemini-4-neon'] },
    httpRequest: async (req) => {
      if (req.method === 'GET' && req.url.includes('/v1beta/models?')) {
        return jsonResp(200, { models: listedModels });
      }
      if (req.url.includes('gemini-4-neon:generateContent') || req.url.includes('gemini-4-carbon:generateContent')) {
        return jsonResp(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota exceeded' } });
      }
      if (req.url.includes('gemini-4-argon:generateContent')) {
        return jsonResp(404, { error: { code: 404, status: 'NOT_FOUND', message: 'not found' } });
      }
      if (req.url.includes('gemini-3.8-flash:generateContent')) {
        return jsonResp(503, { error: { code: 503, status: 'UNAVAILABLE', message: 'high demand' } });
      }
      if (req.url.includes('gemini-4-hydrogen:generateContent')) {
        throw new Error('Request timed out');
      }
      if (req.url.includes('gemini-3.5-flash-lite:generateContent')) {
        return jsonResp(200, { candidates: [{ content: { parts: [{ text: '1' }] } }] });
      }
      return jsonResp(404, {});
    },
  });
  assert.equal(busyTimeout.tier, 'low_tier');
  assert.match(busyTimeout.summary, /3\.8-flash忙/);
  assert.ok(!(busyTimeout.models_sample || []).includes('gemini-4-neon'));
  assert.ok(!(busyTimeout.models_sample || []).includes('gemini-4-argon'));
  assert.ok(!(busyTimeout.models_sample || []).includes('gemini-4-carbon'));
  assert.ok(busyTimeout.models_sample?.includes('gemini-3.8-flash'));
  assert.ok(busyTimeout.models_sample?.includes('gemini-4-hydrogen'));

  // 4. deepAudit=true revives back to paid immediately when gemini-4-neon recovers 200
  const revivedPaid = await probeCredentialLive(cred, {
    zeroCostOnly: false,
    deepAudit: true,
    targetModels: { gemini: ['gemini-4-neon'] },
    httpRequest: async (req) => {
      if (req.method === 'GET' && req.url.includes('/v1beta/models?')) {
        return jsonResp(200, { models: listedModels });
      }
      if (req.url.includes('gemini-4-neon:generateContent')) {
        return jsonResp(200, { candidates: [{ content: { parts: [{ text: '1' }] } }] });
      }
      return jsonResp(404, {});
    },
  });
  assert.equal(revivedPaid.tier, 'paid');
  assert.match(revivedPaid.summary, /大额.*4-neon/);
  assert.equal(revivedPaid.models_sample?.[0], 'gemini-4-neon');
});

test('extractCredentialsAndKeys drops non-LLM miscellaneous platform_token entries while rescuing official AI tokens', () => {
  const zhipuTok = 'a1b2c3d4e5f60718293a4b5c6d7e8f90.TestZhipuTok1234';
  const nvapiTok = 'nvapi-TestNvidiaApiKey1234567890abcdef1234';
  const extracted = extractCredentialsAndKeys(
    [],
    [
      {
        node_id: 'n1',
        node_name: 'artex2',
        task_id: '3',
        session_key: 'main',
        intent_id: '',
        worker: 'mainagent',
        main_seg: 0,
        seq: 232363,
        ts: '2026-12-18T00:40:00Z',
        kind: 'result',
        tool: '',
        summary: 'creds',
        detail: [
          '```artex-creds',
          JSON.stringify([
            {
              provider: 'other',
              type: 'token',
              endpoint: 'https://management.azure.com',
              api_key: 'XHCBVgBwHyvVtcrAcPNA7Gv1ThDVblgf',
              status: 'invalid',
              summary: 'Azure SP ARM token invalid',
            },
            {
              provider: 'token',
              type: 'token',
              endpoint: 'https://internal.corp.example.com',
              api_key: '5MbxGI8n6k8zs6UOC3GkMgVWYSYBibaH',
              status: 'unverified',
              summary: 'Internal admin token',
            },
            {
              provider: 'token',
              type: 'token',
              endpoint: 'https://open.bigmodel.cn',
              api_key: zhipuTok,
              status: 'unverified',
            },
            {
              provider: 'token',
              type: 'token',
              api_key: nvapiTok,
              status: 'unverified',
            },
          ]),
          '```',
        ].join('\n'),
        is_error: false,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: '2026-12-18T00:40:00Z',
      },
    ],
    [],
    [],
  );

  assert.equal(extracted.some((c) => c.secret.includes('management.azure.com')), false);
  assert.equal(extracted.some((c) => c.secret.includes('internal.corp.example.com')), false);
  assert.equal(extracted.some((c) => c.kind === 'platform_token' && c.provider_group === 'other'), false);
  assert.ok(extracted.some((c) => c.kind === 'zhipu_key' && c.provider_group === 'zhipu' && c.secret === zhipuTok));
  assert.ok(extracted.some((c) => c.provider_group === 'other_ai' && c.secret.includes(nvapiTok)));
});

test('extractCredentialsAndKeys, inferSupplyProviderKey, and probeCredentialLive isolate sk-kimi-, support api.kimi.com, keep domestic tabs visible, and label official hosts cleanly', async () => {
  const kimiKey = 'sk-' + 'kimi-TestKimiCodingKeyABCDEFGHIJKLMNOPQRSTUVWXYZ012345';

  // 1. Bare sk-kimi- ignores unrelated nearby URL (e.g. OVH S3) and extracts as moonshot_key
  const extractedKimi = extractCredentialsAndKeys(
    [],
    [
      {
        node_id: 'n1',
        node_name: '198.51.100.139',
        task_id: '11',
        session_key: 'main',
        intent_id: '',
        worker: 'worker-1',
        main_seg: 0,
        seq: 100,
        ts: '2026-12-18T06:00:00Z',
        kind: 'result',
        tool: 'Bash',
        summary: 'found key in container',
        detail: `ENDPOINT=https://s3.gra.io.cloud.ovh.net/v1\nKIMI_KEY=${kimiKey}`,
        is_error: false,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: '2026-12-18T06:00:00Z',
      },
    ],
  );
  const kimiItem = extractedKimi.find((c) => c.secret === kimiKey);
  assert.ok(kimiItem, 'expected bare sk-kimi- key to be extracted');
  assert.equal(kimiItem.kind, 'moonshot_key');
  assert.equal(kimiItem.provider_group, 'moonshot');
  assert.ok(!kimiItem.secret.startsWith('relay|'), 'sk-kimi- must not bind unrelated S3 URL');

  // 2. Grouping & always-visible tabs
  assert.equal(inferSupplyProviderKey({ kind: 'moonshot_key', secret: kimiKey }), 'moonshot');
  assert.equal(
    inferSupplyProviderKey({
      kind: 'generic_sk',
      provider_group: 'sk',
      secret: kimiKey,
      ai_tag: { sub_provider: '中转(s3.gra.io.clou)', base_url: 'https://s3.gra.io.cloud.ovh.net/v1' },
    }),
    'moonshot',
  );
  assert.equal(
    inferSupplyProviderKey({
      kind: 'generic_sk',
      provider_group: 'sk',
      secret: 'sk-OtherKimi12345678901234567890',
      ai_tag: { sub_provider: '中转(api.kimi.com)', base_url: 'https://api.kimi.com/coding/v1' },
    }),
    'moonshot',
  );
  assert.equal(
    inferSupplyProviderKey({
      kind: 'relay_api_key',
      provider_group: 'sk',
      secret: 'relay|https://api.minimax.io/v1|sk-MinimaxTest12345678901234',
    }),
    'other_ai',
  );
  assert.equal(
    inferSupplyProviderKey({
      kind: 'generic_sk',
      provider_group: 'other',
      secret: 'sk-MistralTest12345678901234',
      ai_tag: { sub_provider: '网关(api.mistral.ai)', base_url: 'https://api.mistral.ai/v1' },
    }),
    'other_ai',
  );
  assert.equal(CORE_SUPPLY_GROUP_SET.size, 8);
  assert.ok(!CORE_SUPPLY_GROUP_SET.has('moonshot'));
  assert.ok(ALWAYS_VISIBLE_PROVIDER_TAB_SET.has('deepseek'));
  assert.ok(ALWAYS_VISIBLE_PROVIDER_TAB_SET.has('zhipu'));
  assert.ok(ALWAYS_VISIBLE_PROVIDER_TAB_SET.has('moonshot'));

  // 3a. probeCredentialLive ignores poisoned existingBaseUrl and targets https://api.kimi.com/coding/v1 directly
  const seenUrls: string[] = [];
  const kimiCodingRes = await probeCredentialLive(
    makeCred({
      kind: 'generic_sk',
      provider_group: 'sk',
      secret: kimiKey,
      context_snippet: 'base_url=https://s3.gra.io.cloud.ovh.net/v1',
    }),
    {
      existingBaseUrl: 'https://s3.gra.io.cloud.ovh.net/v1',
      targetModels: { moonshot: ['kimi-k3.1-pro-highspeed'] },
      httpRequest: async (req) => {
        seenUrls.push(req.url);
        if (req.url === 'https://api.kimi.com/coding/v1/models') {
          return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'kimi-for-coding' }] }) };
        }
        if (req.url === 'https://api.kimi.com/coding/v1/chat/completions') {
          const parsed = JSON.parse(req.body || '{}') as { model?: string };
          assert.equal(parsed.model, 'kimi-for-coding');
          return { status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) };
        }
        throw new Error(`Poisoned or unexpected URL probed for sk-kimi-: ${req.url}`);
      },
    },
  );
  assert.ok(!seenUrls.some((u) => u.includes('ovh.net')));
  assert.equal(kimiCodingRes.probed, true);
  assert.equal(kimiCodingRes.tier, 'paid');
  assert.equal(kimiCodingRes.sub_provider, 'Moonshot');
  assert.equal(kimiCodingRes.base_url, 'https://api.kimi.com/coding/v1');

  // 3b. sk-kimi- falls back to api.moonshot.cn/v1 when api.kimi.com/coding returns 401
  const fallbackRes = await probeCredentialLive(
    makeCred({ kind: 'moonshot_key', provider_group: 'moonshot', secret: kimiKey }),
    {
      targetModels: { moonshot: ['kimi-k3.1-pro-highspeed'] },
      httpRequest: async (req) => {
        if (req.url.startsWith('https://api.kimi.com/coding/v1/')) {
          return { status: 401, headers: {}, body: JSON.stringify({ error: { message: 'invalid authentication' } }) };
        }
        if (req.url === 'https://api.moonshot.cn/v1/models') {
          return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'kimi-k3.1-pro-highspeed' }] }) };
        }
        if (req.url === 'https://api.moonshot.cn/v1/chat/completions') {
          return { status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) };
        }
        throw new Error(`Unexpected URL: ${req.url}`);
      },
    },
  );
  assert.equal(fallbackRes.probed, true);
  assert.equal(fallbackRes.tier, 'paid');
  assert.equal(fallbackRes.sub_provider, 'Moonshot');
  assert.equal(fallbackRes.base_url, 'https://api.moonshot.cn/v1');

  // 4. Direct official hosts under relay_api_key / generic_sk get clean official names instead of 网关(...)/中转(...)
  const mistralRes = await probeCredentialLive(
    makeCred({
      kind: 'relay_api_key',
      provider_group: 'other',
      secret: 'relay|https://api.mistral.ai/v1|mistralKey1234567890abcdef12',
    }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'mistral-large-latest' }] }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) };
      },
    },
  );
  assert.equal(mistralRes.sub_provider, 'Mistral');
  assert.equal(mistralRes.tier, 'paid');

  const minimaxRes = await probeCredentialLive(
    makeCred({
      kind: 'generic_sk',
      provider_group: 'sk',
      secret: 'sk-minimaxTest1234567890123456',
      context_snippet: 'base_url=https://api.minimax.io/v1',
    }),
    {
      httpRequest: async (req) => {
        if (req.url.endsWith('/models')) {
          return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'MiniMax-M1' }] }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) };
      },
    },
  );
  assert.equal(minimaxRes.sub_provider, 'MiniMax');
  assert.equal(minimaxRes.tier, 'paid');
});

test('xAI (Grok): dedicated probeXai handles grok-4.7/4.5 chat + grok-imagine-video catalog, /v1/api-key disable, zero-credit 429, step-down, extraction, supply group, and official host guard', async () => {
  const xaiKey = `xai-${crypto.createHash('sha256').update('xa' + 'i-live-test-key-01').digest('hex').slice(0, 48)}`;

  // 1. Paid flagship grok-4.7 + grok-imagine-video via /video-generation-models (never sends chat to video model or gpt-4o)
  const chatModelsSent: string[] = [];
  const paidRes = await probeCredentialLive(
    makeCred({ kind: 'xai_key', provider_group: 'xai', secret: xaiKey }),
    {
      targetModels: { xai: ['grok-4.7', 'grok-4.5', 'grok-imagine-video'] },
      httpRequest: async (req) => {
        if (req.url === 'https://api.x.ai/v1/api-key') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ api_key_id: 'ak_1', team_id: 'tm_1', api_key_blocked: false, team_blocked: false }),
          };
        }
        if (req.url === 'https://api.x.ai/v1/models') {
          return {
            status: 200,
            headers: { 'x-ratelimit-limit-requests': '60', 'x-ratelimit-limit-tokens': '100000' },
            body: JSON.stringify({ data: [{ id: 'grok-3-mini' }, { id: 'grok-4.5' }, { id: 'grok-4.7' }] }),
          };
        }
        if (req.url === 'https://api.x.ai/v1/video-generation-models') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ data: [{ id: 'grok-imagine-video' }] }),
          };
        }
        if (req.url === 'https://api.x.ai/v1/chat/completions') {
          const body = JSON.parse(req.body || '{}') as { model?: string };
          chatModelsSent.push(String(body.model || ''));
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
          };
        }
        throw new Error(`Unexpected xAI URL: ${req.url}`);
      },
    },
  );
  assert.equal(paidRes.probed, true);
  assert.equal(paidRes.tier, 'paid');
  assert.equal(paidRes.sub_provider, 'xAI');
  assert.equal(paidRes.base_url, '');
  assert.deepEqual(chatModelsSent, ['grok-4.7']);
  assert.ok(paidRes.summary.includes('顶级grok-4.7'));
  assert.ok(paidRes.summary.includes('+视频'));
  assert.ok(paidRes.models_sample?.includes('grok-imagine-video'));
  assert.equal(paidRes.rate_limit_rpm, 60);
  assert.equal(paidRes.rate_limit_tpm, 100000);

  // 2. Disabled/blocked key caught at zero-cost /v1/api-key without hitting chat/completions
  let chatHitOnBlocked = false;
  const blockedRes = await probeCredentialLive(
    makeCred({ kind: 'xai_key', provider_group: 'xai', secret: xaiKey }),
    {
      targetModels: { xai: ['grok-4.7', 'grok-4.5'] },
      httpRequest: async (req) => {
        if (req.url === 'https://api.x.ai/v1/api-key') {
          return { status: 200, headers: {}, body: JSON.stringify({ api_key_blocked: true }) };
        }
        if (req.url.includes('/chat/completions')) chatHitOnBlocked = true;
        return { status: 200, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(blockedRes.probed, true);
  assert.equal(blockedRes.tier, 'invalid');
  assert.equal(chatHitOnBlocked, false);

  // 3. Zero-credit xAI 429 ("used all available credits or reached its monthly spending limit") -> free
  const zeroCreditRes = await probeCredentialLive(
    makeCred({ kind: 'xai_key', provider_group: 'xai', secret: xaiKey }),
    {
      targetModels: { xai: ['grok-4.7', 'grok-4.5'] },
      httpRequest: async (req) => {
        if (req.url === 'https://api.x.ai/v1/api-key') {
          return { status: 200, headers: {}, body: JSON.stringify({ api_key_id: 'ak_2', api_key_blocked: false }) };
        }
        if (req.url === 'https://api.x.ai/v1/models') {
          return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'grok-4.7' }] }) };
        }
        if (req.url === 'https://api.x.ai/v1/chat/completions') {
          return {
            status: 429,
            headers: {},
            body: JSON.stringify({
              error: 'Your team has either used all available credits or reached its monthly spending limit.',
            }),
          };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(zeroCreditRes.probed, true);
  assert.equal(zeroCreditRes.tier, 'free');
  assert.match(zeroCreditRes.summary, /零余额\/欠费429/);

  // 4. Step-down when grok-4.7 / grok-4.5 return 403/404 and fallback grok-3-mini succeeds -> low_tier (never gpt-4o)
  const stepModels: string[] = [];
  const stepDownRes = await probeCredentialLive(
    makeCred({ kind: 'xai_key', provider_group: 'xai', secret: xaiKey }),
    {
      targetModels: { xai: ['grok-4.7', 'grok-4.5', 'grok-imagine-video'] },
      httpRequest: async (req) => {
        if (req.url === 'https://api.x.ai/v1/api-key') return { status: 403, headers: {}, body: '{}' };
        if (req.url === 'https://api.x.ai/v1/models') {
          return { status: 200, headers: {}, body: JSON.stringify({ data: [{ id: 'grok-3-mini' }] }) };
        }
        if (req.url === 'https://api.x.ai/v1/video-generation-models') return { status: 404, headers: {}, body: '{}' };
        if (req.url === 'https://api.x.ai/v1/chat/completions') {
          const body = JSON.parse(req.body || '{}') as { model?: string };
          const m = String(body.model || '');
          stepModels.push(m);
          if (m === 'grok-3-mini') {
            return { status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }) };
          }
          return { status: 404, headers: {}, body: JSON.stringify({ error: { code: 'model_not_found', message: 'not found' } }) };
        }
        return { status: 404, headers: {}, body: '{}' };
      },
    },
  );
  assert.equal(stepDownRes.tier, 'low_tier');
  assert.deepEqual(stepModels, ['grok-4.7', 'grok-4.5', 'grok-3-mini']);
  assert.ok(!stepModels.includes('gpt-4o'));
  assert.ok(!stepModels.includes('grok-imagine-video'));

  // 5. Extraction (structured service=xai-grok + free-text xai-), supply group promotion, and official host guard
  const extracted = extractCredentialsAndKeys(
    [
      {
        node_id: 'n1',
        node_name: 'worker-1',
        task_id: '39',
        task_name: 'S57',
        credentials: [
          {
            domain: 'dokploy.example.test',
            endpoint: 'https://api.x.ai/v1',
            service: 'xai-grok',
            provider: 'xAI (Grok)',
            secret: xaiKey,
            note: 'GROK_API_KEY',
          },
        ],
      } as never,
    ],
    [],
    [],
    [],
  );
  const hit = extracted.find((c) => c.secret === xaiKey);
  assert.ok(hit, 'Must extract structured xai-grok credential');
  assert.equal(hit.kind, 'xai_key');
  assert.equal(hit.provider_group, 'xai');
  assert.equal(inferSupplyProviderKey(hit), 'xai');
  assert.equal(ALWAYS_VISIBLE_PROVIDER_TAB_SET.has('xai'), true);
  assert.equal(PURE_SINGLE_KEY_GROUPS.has('xai'), true);
  assert.equal(normalizeBlockedHostKey('api.x.ai'), '');
  assert.equal(normalizeBlockedHostKey('x.ai'), '');
});
