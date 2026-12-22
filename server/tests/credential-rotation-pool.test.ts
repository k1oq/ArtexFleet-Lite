import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import { loadConfig } from '../config.js';
import {
  DEFAULT_ROTATION_POOL_GROUP,
  ROTATION_POOL_FAMILY_SPECS,
  addCredentialsToRotationPool,
  getCredentialRotationPoolState,
  pickBestChatModel,
  planCredentialChannelSpec,
  removeCredentialsFromRotationPool,
  syncCredentialRotationPoolFromGateway,
  type RotationGatewayOps,
} from '../credential-rotation-pool.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { createApiApp } from '../routes.js';
import { clearNewApiLoginCache, fetchSub2ApiOverviewInternal, type NewApiChannelSummary } from '../sub2api.js';
import { TunnelManager } from '../tunnel.js';

function mkHex(seed: string): string {
  return crypto.createHash('md5').update(seed).digest('hex');
}

function makeFakeGatewayOps(opts?: {
  onCreate?: (input: Parameters<RotationGatewayOps['createChannel']>[1]) => { failTest?: boolean };
}): {
  ops: RotationGatewayOps;
  channels: Map<number, NewApiChannelSummary & { payload: unknown }>;
  ensuredGroups: string[];
  deletedIds: number[];
} {
  let nextChId = 100;
  const channels = new Map<number, NewApiChannelSummary & { payload: unknown }>();
  const ensuredGroups: string[] = [];
  const deletedIds: number[] = [];

  const ops: RotationGatewayOps = {
    hasAdminCredentials: (secrets) => Boolean(secrets.admin_api_key.trim() || (secrets.email.trim() && secrets.password)),
    ensureIsolatedGroup: async (_secrets, groupName) => {
      if (!ensuredGroups.includes(groupName)) ensuredGroups.push(groupName);
      return { ensured: true };
    },
    ensureGroupToken: async (_secrets, groupName) => ({
      key_id: 'tok-pool-1',
      raw_key: `sk-${groupName}-token-${mkHex(groupName).slice(0, 12)}`,
      created: true,
    }),
    listChannels: async () => Array.from(channels.values()).map(({ payload: _p, ...summary }) => summary),
    createChannel: async (_secrets, input) => {
      const id = nextChId++;
      channels.set(id, {
        id,
        name: input.name,
        type: input.type,
        status: 1,
        priority: input.priority ?? 100,
        models: input.models,
        group: input.group,
        tag: input.tag || 'artex-pool',
        payload: input,
      });
      return { id, name: input.name, status: 1 };
    },
    testChannel: async (_secrets, channelId) => {
      const ch = channels.get(channelId);
      const hook = ch ? opts?.onCreate?.(ch.payload as Parameters<RotationGatewayOps['createChannel']>[1]) : undefined;
      if (hook?.failTest) {
        return { ok: false, error: 'HTTP 401: invalid_api_key' };
      }
      return { ok: true, latency_ms: 85 };
    },
    deleteChannel: async (_secrets, channelId) => {
      deletedIds.push(channelId);
      channels.delete(channelId);
      return { deleted: true };
    },
  };

  return { ops, channels, ensuredGroups, deletedIds };
}

test('planCredentialChannelSpec maps all providers into Mode A families and picks best chat model', () => {
  const oaiKey = ['sk-proj-', 'RotPlanOpenAi1234567890'].join('');
  const antKey = ['sk-ant-api03-', 'RotPlanClaude1234567890'].join('');
  const orKey = ['sk-or-v1-', mkHex('rot-or-1'), mkHex('rot-or-2')].join('');
  const geminiKey = ['AIza', 'SyRotPlanGeminiKey12345678901234'].join('');
  const azHex = mkHex('rot-az');
  const abskKey = ['ABSK', 'RotPlanAwsAbskToken1234567890'].join('');
  const akiaKey = ['AKIA', 'ROTPLANKEY123456'].join('');
  const awsSk = ['AbCdEfGhIj', 'KlMnOpQrStUvWxYz0123456789+/'].join('');
  const zhipuKey = `${mkHex('rot-zp')}.${mkHex('rot-zp-s').slice(0, 16)}`;

  // OpenAI skips embedding/whisper and picks flagship gpt-4.1
  const oaiPlan = planCredentialChannelSpec({
    kind: 'openai_key',
    provider_group: 'oai',
    secret: oaiKey,
    ai_tag: {
      tier: 'paid',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: 'paid',
      models_sample: ['text-embedding-3-large', 'whisper-1', 'gpt-4o-mini', 'gpt-4.1'],
    },
  });
  assert.equal(oaiPlan.poolFamily, 'oai');
  assert.equal(oaiPlan.aliasModel, 'pool-oai');
  assert.equal(oaiPlan.upstreamModel, 'gpt-4.1');
  assert.equal(oaiPlan.channelInput.type, 1);
  assert.equal(oaiPlan.channelInput.group, DEFAULT_ROTATION_POOL_GROUP);
  assert.equal(oaiPlan.channelInput.model_mapping, JSON.stringify({ 'pool-oai': 'gpt-4.1' }));
  assert.equal(oaiPlan.channelInput.models, 'pool-oai,gpt-4.1');

  // Azure OpenAI -> type 3, family oai, origin base_url, apiVersion in other
  const azOaiPlan = planCredentialChannelSpec({
    kind: 'azure_openai_key',
    provider_group: 'azure',
    secret: `https://my-az.cognitiveservices.azure.com/openai/v1|${azHex}|2025-01-04-preview`,
  });
  assert.equal(azOaiPlan.poolFamily, 'oai');
  assert.equal(azOaiPlan.channelInput.type, 3);
  assert.equal(azOaiPlan.channelInput.base_url, 'https://my-az.cognitiveservices.azure.com');
  assert.equal(azOaiPlan.channelInput.other, '2025-01-04-preview');
  assert.equal(azOaiPlan.channelInput.key, azHex);

  // OpenRouter -> type 20, family oai
  const orPlan = planCredentialChannelSpec({
    kind: 'openrouter_key',
    provider_group: 'or',
    secret: orKey,
  });
  assert.equal(orPlan.poolFamily, 'oai');
  assert.equal(orPlan.channelInput.type, 20);

  // Anthropic -> type 14, family claude
  const antPlan = planCredentialChannelSpec({
    kind: 'anthropic_key',
    provider_group: 'ant',
    secret: antKey,
    ai_tag: { models_sample: ['claude-3-5-haiku-20241022', 'claude-sonnet-4-5-20250929'] },
  });
  assert.equal(antPlan.poolFamily, 'claude');
  assert.equal(antPlan.aliasModel, 'pool-claude');
  assert.equal(antPlan.upstreamModel, 'claude-sonnet-4-5-20250929');
  assert.equal(antPlan.channelInput.type, 14);

  // Azure Claude -> type 14, family claude, strips /v1/messages
  const azClaudePlan = planCredentialChannelSpec({
    kind: 'azure_openai_key',
    provider_group: 'azure',
    secret: `https://foundry.services.ai.azure.com/anthropic/v1/messages|${azHex}|v1`,
    ai_tag: { sub_provider: 'Azure Claude', base_url: 'https://foundry.services.ai.azure.com/anthropic/v1/messages' },
  });
  assert.equal(azClaudePlan.poolFamily, 'claude');
  assert.equal(azClaudePlan.channelInput.type, 14);
  assert.equal(azClaudePlan.channelInput.base_url, 'https://foundry.services.ai.azure.com/anthropic');
  assert.equal(azClaudePlan.channelInput.key, azHex);

  // AWS Bedrock ABSK -> type 33, family claude; AKIA & ASIA excluded from AWS Bedrock
  const abskPlan = planCredentialChannelSpec({
    kind: 'aws_bedrock_key',
    provider_group: 'aws',
    secret: `${abskKey}|eu-central-1`,
  });
  assert.equal(abskPlan.poolFamily, 'claude');
  assert.equal(abskPlan.channelInput.type, 33);
  assert.equal(abskPlan.channelInput.key, `${abskKey}|eu-central-1`);

  // Unverified AKIA|SK, temp ASIA, and secretless AKIA are rejected; paid Bedrock AKIA|SK maps to type 33
  assert.throws(
    () =>
      planCredentialChannelSpec({
        kind: 'aws_ak',
        provider_group: 'other',
        secret: `${akiaKey}|${awsSk}|us-west-2`,
      }),
    /AKIA|Bedrock/,
  );
  const akiaPaidPlan = planCredentialChannelSpec({
    kind: 'aws_ak',
    provider_group: 'other',
    secret: `${akiaKey}|${awsSk}|us-west-2`,
    ai_tag: { tier: 'paid', sub_provider: 'AWS Bedrock', summary: '实测Bedrock可用·顶级claude-opus-4-6(us-west-2)·含CT' },
  });
  assert.equal(akiaPaidPlan.poolFamily, 'claude');
  assert.equal(akiaPaidPlan.channelInput.type, 33);
  assert.equal(akiaPaidPlan.channelInput.key, `${akiaKey}|${awsSk}|us-west-2`);
  assert.equal(akiaPaidPlan.channelInput.other, 'us-west-2');
  assert.throws(
    () =>
      planCredentialChannelSpec({
        kind: 'aws_ak',
        provider_group: 'aws',
        secret: `${['ASIA', 'TEMP123456789012'].join('')}|${awsSk}|us-east-1|sessTok`,
        ai_tag: { tier: 'paid' },
      }),
    /AKIA|ASIA|Bedrock/,
  );
  assert.throws(
    () =>
      planCredentialChannelSpec({
        kind: 'aws_ak',
        provider_group: 'aws',
        secret: `${akiaKey}||us-east-1`,
        ai_tag: { tier: 'paid' },
      }),
    /AKIA|SecretAccessKey|Bedrock/,
  );

  // Gemini & Vertex (ADC JSON + API key) -> types 24 / 41, family gemini
  const gemPlan = planCredentialChannelSpec({
    kind: 'gemini_key',
    provider_group: 'gemini',
    secret: geminiKey,
    ai_tag: { models_sample: ['text-embedding-004', 'gemini-2.5-flash', 'gemini-2.5-pro'] },
  });
  assert.equal(gemPlan.poolFamily, 'gemini');
  assert.equal(gemPlan.upstreamModel, 'gemini-2.5-pro');
  assert.equal(gemPlan.channelInput.type, 24);

  const saJson = JSON.stringify({
    type: 'service_account',
    project_id: 'rot-proj',
    client_email: 'bot@rot-proj.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n',
  });
  const vxSaPlan = planCredentialChannelSpec({
    kind: 'vertex_sa_json',
    provider_group: 'vertex',
    secret: saJson,
  });
  assert.equal(vxSaPlan.poolFamily, 'gemini');
  assert.equal(vxSaPlan.channelInput.type, 41);
  assert.equal(vxSaPlan.channelInput.other, 'us-central1');
  assert.equal(vxSaPlan.channelInput.key, saJson);

  const vxKeyPlan = planCredentialChannelSpec({
    kind: 'vertex_api_key',
    provider_group: 'vertex',
    secret: ['AQ.Ab8', 'VertexRotTest1234567890abcdef'].join(''),
  });
  assert.equal(vxKeyPlan.poolFamily, 'gemini');
  assert.equal(vxKeyPlan.channelInput.type, 41);
  assert.equal(vxKeyPlan.channelInput.other, 'global');

  // Zhipu / Moonshot still supported when explicitly added by operator
  assert.equal(
    planCredentialChannelSpec({ kind: 'zhipu_key', provider_group: 'zhipu', secret: zhipuKey }).channelInput.type,
    16,
  );
  assert.equal(
    planCredentialChannelSpec({
      kind: 'generic_sk',
      provider_group: 'moonshot',
      secret: ['sk-', 'MoonshotRot123456789012'].join(''),
      ai_tag: { sub_provider: 'Moonshot', base_url: 'https://api.moonshot.cn/v1' },
    }).channelInput.type,
    25,
  );

  // Relay sk requires base_url; strips /v1 suffix
  const relayPlan = planCredentialChannelSpec({
    kind: 'generic_sk',
    provider_group: 'sk',
    secret: ['sk-', 'RelayCustomKey1234567890'].join(''),
    ai_tag: { base_url: 'https://relay.example.org/v1/chat/completions' },
  });
  assert.equal(relayPlan.channelInput.type, 1);
  assert.equal(relayPlan.channelInput.base_url, 'https://relay.example.org');

  assert.throws(
    () =>
      planCredentialChannelSpec({
        kind: 'generic_sk',
        provider_group: 'sk',
        secret: ['sk-', 'OrphanKeyNoUrl1234567890'].join(''),
      }),
    /base_url/,
  );

  // Mock tier blocked
  assert.throws(
    () =>
      planCredentialChannelSpec({
        kind: 'openai_key',
        provider_group: 'oai',
        secret: oaiKey,
        ai_tag: { tier: 'mock' },
      }),
    /Mock/,
  );

  assert.equal(pickBestChatModel('oai', ['dall-e-3', 'whisper-1']), 'gpt-4o');
});

test('addCredentialsToRotationPool, sync, and remove maintain isolated group, Mode A chains, and fallback intact', async () => {
  const db = new FleetDB(':memory:', crypto.randomBytes(32));
  try {
    const deepseekTpl = db.createLLMTemplate({
      name: 'deepseek',
      format: 'openai',
      base_url: 'https://gw.example.test/v1',
      model: 'deepseek-v4.1-flash',
      api_key: ['sk-', 'FallbackDeepseek1234567890'].join(''),
      is_default: true,
      priority: 0,
    });
    const taskTpl = db.createTaskTemplate({
      name: '收割LLM凭据',
      description: 'desc',
      goal: 'goal',
      llm_template_ids: [deepseekTpl.id],
      llm_rotate: false,
    });

    const gateway = makeFakeGatewayOps();
    db.saveSub2ApiConfig({
      gateway_type: 'new-api',
      base_url: 'https://203.0.113.47:3027',
      client_api_key: ['sk-', 'DefaultClient1234567890'].join(''),
    });

    const oaiItem = {
      kind: 'openai_key',
      provider_group: 'oai',
      secret: ['sk-proj-', 'LifeOpenAiAlpha1234567890'].join(''),
    };
    const antItem = {
      kind: 'anthropic_key',
      provider_group: 'ant',
      secret: ['sk-ant-api03-', 'LifeClaudeAlpha1234567890'].join(''),
    };
    const gemItem = {
      kind: 'gemini_key',
      provider_group: 'gemini',
      secret: ['AIza', 'SyLifeGeminiAlpha12345678901234'].join(''),
    };

    // Missing admin auth fails clearly
    await assert.rejects(
      () => addCredentialsToRotationPool(db, { items: [oaiItem] }, gateway.ops),
      /NEW_API_ADMIN_AUTH_REQUIRED/,
    );

    // Configure admin access token
    db.saveSub2ApiConfig({ admin_api_key: 'adm-token-xyz', user_id: '1' });

    const add1 = await addCredentialsToRotationPool(
      db,
      { items: [oaiItem, antItem, gemItem] },
      gateway.ops,
    );
    assert.equal(add1.added.length, 3);
    assert.equal(add1.skipped.length, 0);
    assert.equal(add1.failed.length, 0);
    assert.deepEqual(gateway.ensuredGroups, ['fleet-pool']);
    assert.equal(add1.status.summary.active, 3);
    assert.deepEqual(add1.status.summary.by_family, { oai: 1, claude: 1, gemini: 1 });
    assert.deepEqual(
      add1.status.templates.map((t) => [t.name, t.model, t.priority]),
      [
        [ROTATION_POOL_FAMILY_SPECS.oai.templateName, 'pool-oai', 100],
        [ROTATION_POOL_FAMILY_SPECS.claude.templateName, 'pool-claude', 90],
        [ROTATION_POOL_FAMILY_SPECS.gemini.templateName, 'pool-gemini', 80],
      ],
    );

    // Task template now has [pool-oai, pool-claude, pool-gemini, deepseek] with llm_rotate=true
    const updatedTask1 = db.getTaskTemplate(taskTpl.id)!;
    assert.equal(updatedTask1.llm_rotate, true);
    assert.deepEqual(
      updatedTask1.llm_template_ids.map((id) => db.getLLMTemplate(id)?.name),
      ['new-api/pool-oai', 'new-api/pool-claude', 'new-api/pool-gemini', 'deepseek'],
    );
    // Fallback template keeps its own is_default=true untouched
    assert.equal(db.getLLMTemplate(deepseekTpl.id)?.is_default, true);

    // Duplicate add skips already-active channel
    const addDup = await addCredentialsToRotationPool(db, { items: [oaiItem] }, gateway.ops);
    assert.equal(addDup.added.length, 0);
    assert.equal(addDup.skipped.length, 1);

    // Simulate New API auto-banning Claude channel (status = 2) -> sync removes pool-claude
    const claudeEntry = add1.added.find((e) => e.pool_family === 'claude')!;
    gateway.channels.get(claudeEntry.new_api_channel_id)!.status = 2;

    const synced = await syncCredentialRotationPoolFromGateway(db, gateway.ops);
    assert.equal(synced.active, 2);
    assert.equal(synced.disabled, 1);
    const updatedTask2 = db.getTaskTemplate(taskTpl.id)!;
    assert.equal(updatedTask2.llm_rotate, true);
    assert.deepEqual(
      updatedTask2.llm_template_ids.map((id) => db.getLLMTemplate(id)?.name),
      ['new-api/pool-oai', 'new-api/pool-gemini', 'deepseek'],
    );

    // Remove remaining entries -> cleans up all pool templates and restores [deepseek]
    const rmRes = await removeCredentialsFromRotationPool(
      db,
      { cred_key_hashes: add1.added.map((e) => e.cred_key_hash) },
      gateway.ops,
    );
    assert.equal(rmRes.removed, 3);
    assert.equal(rmRes.status.summary.total, 0);
    assert.equal(rmRes.status.templates.length, 0);
    const updatedTask3 = db.getTaskTemplate(taskTpl.id)!;
    assert.deepEqual(updatedTask3.llm_template_ids, [deepseekTpl.id]);
    assert.equal(updatedTask3.llm_rotate, false);
    assert.equal(getCredentialRotationPoolState(db).admin_auth_ready, true);
  } finally {
    db.close();
  }
});

test('Rotation pool Express routes + real HTTP New API integration + highlights annotation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-rot-pool-'));
  const masterKey = crypto.randomBytes(32);
  const config = {
    ...loadConfig(),
    fleetRoot: dir,
    dataDir: dir,
    attachmentsDir: path.join(dir, 'attachments'),
    adminPassword: crypto.randomUUID(),
  };
  fs.mkdirSync(config.attachmentsDir, { recursive: true });

  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  db.setCredentialAiAutoEnabled(false);

  const remoteState = {
    groupRatio: '{"default":1}',
    usableGroup: '{"default":"默认"}',
    tokens: [] as Array<Record<string, unknown>>,
    channels: [] as Array<Record<string, unknown>>,
    nextChannelId: 11,
  };

  const mockNewApi = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf-8');
    const urlPath = (req.url || '/').split('?')[0];
    res.setHeader('Content-Type', 'application/json');

    if (urlPath === '/api/status') {
      res.end(JSON.stringify({ success: true, data: { system_name: 'MockNewAPI', version: '1.0.0', quota_per_unit: 500000 } }));
      return;
    }
    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer root-admin-token') {
      res.statusCode = 401;
      res.end(JSON.stringify({ success: false, message: 'unauthorized' }));
      return;
    }
    if (urlPath === '/api/option/' && req.method === 'GET') {
      res.end(
        JSON.stringify({
          success: true,
          data: [
            { key: 'GroupRatio', value: remoteState.groupRatio },
            { key: 'UsableGroup', value: remoteState.usableGroup },
          ],
        }),
      );
      return;
    }
    if (urlPath === '/api/option/' && req.method === 'PUT') {
      const parsed = JSON.parse(bodyText) as { key?: string; value?: string };
      if (parsed.key === 'GroupRatio' && typeof parsed.value === 'string') remoteState.groupRatio = parsed.value;
      if (parsed.key === 'UsableGroup' && typeof parsed.value === 'string') remoteState.usableGroup = parsed.value;
      res.end(JSON.stringify({ success: true }));
      return;
    }
    if (urlPath === '/api/token/' && req.method === 'GET') {
      res.end(JSON.stringify({ success: true, data: { items: remoteState.tokens } }));
      return;
    }
    if (urlPath === '/api/token/' && req.method === 'POST') {
      const parsed = JSON.parse(bodyText) as { name?: string; group?: string };
      remoteState.tokens.push({
        id: remoteState.tokens.length + 1,
        name: parsed.name || 'token',
        key: `sk-${parsed.group || 'default'}-${mkHex(String(parsed.name)).slice(0, 20)}`,
        group: parsed.group || 'default',
        status: 1,
      });
      res.end(JSON.stringify({ success: true }));
      return;
    }
    if (urlPath === '/api/channel/' && req.method === 'GET') {
      res.end(JSON.stringify({ success: true, data: { items: remoteState.channels } }));
      return;
    }
    if (urlPath === '/api/channel/' && req.method === 'POST') {
      const parsed = JSON.parse(bodyText) as { channel?: Record<string, unknown> };
      const ch = { id: remoteState.nextChannelId++, status: 1, ...(parsed.channel || {}) };
      remoteState.channels.push(ch);
      res.end(JSON.stringify({ success: true, data: { id: ch.id, status: 1 } }));
      return;
    }
    if (urlPath.startsWith('/api/channel/test/') && req.method === 'GET') {
      res.end(JSON.stringify({ success: true, time: 0.12 }));
      return;
    }
    if (urlPath.startsWith('/api/channel/') && req.method === 'DELETE') {
      const delId = Number(urlPath.split('/').pop());
      remoteState.channels = remoteState.channels.filter((c) => Number(c.id) !== delId);
      res.end(JSON.stringify({ success: true }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ success: false, message: 'not found' }));
  });

  await new Promise<void>((resolve) => mockNewApi.listen(0, '127.0.0.1', () => resolve()));
  const mockAddr = mockNewApi.address() as { port: number };
  const mockOrigin = `http://127.0.0.1:${mockAddr.port}`;

  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator });
  const server = app.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    const api = `http://127.0.0.1:${addr.port}/api`;
    const login = await fetch(api + '/panel-auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: config.adminPassword }),
    });
    const tok = ((await login.json()) as { token: string }).token;
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` };

    const deepseekTpl = db.createLLMTemplate({
      name: 'deepseek',
      format: 'openai',
      base_url: `${mockOrigin}/v1`,
      model: 'deepseek-v4.1-flash',
      api_key: ['sk-', 'HttpTestDeepseek1234567890'].join(''),
      is_default: true,
      priority: 0,
    });
    const taskTpl = db.createTaskTemplate({
      name: '收割LLM凭据',
      description: 'desc',
      goal: 'goal',
      llm_template_ids: [deepseekTpl.id],
      llm_rotate: false,
    });

    const oaiSecret = ['sk-proj-', 'HttpRouteOpenAiAlpha1234567890'].join('');
    await fetch(api + '/sessions/credentials/manual-add', {
      method: 'POST',
      headers,
      body: JSON.stringify({ secret: oaiSecret, kind: 'openai_key', provider_group: 'oai' }),
    });

    db.saveSub2ApiConfig({ gateway_type: 'new-api', base_url: mockOrigin });

    // Before admin auth -> admin_auth_ready is false and POST add returns 400 with NEW_API_ADMIN_AUTH_REQUIRED
    const st0 = (await (await fetch(api + '/sessions/credentials/rotation-pool', { headers })).json()) as {
      group: string;
      admin_auth_ready: boolean;
    };
    assert.equal(st0.group, 'fleet-pool');
    assert.equal(st0.admin_auth_ready, false);

    const failAdd = await fetch(api + '/sessions/credentials/rotation-pool/add', {
      method: 'POST',
      headers,
      body: JSON.stringify({ items: [{ kind: 'openai_key', provider_group: 'oai', secret: oaiSecret }] }),
    });
    assert.equal(failAdd.status, 400);
    const failJson = (await failAdd.json()) as { code?: string };
    assert.equal(failJson.code, 'NEW_API_ADMIN_AUTH_REQUIRED');

    // Add admin token -> POST add succeeds over real HTTP, creates fleet-pool group/token/channel
    db.saveSub2ApiConfig({ admin_api_key: 'root-admin-token', user_id: '1' });
    const okAdd = await fetch(api + '/sessions/credentials/rotation-pool/add', {
      method: 'POST',
      headers,
      body: JSON.stringify({ items: [{ kind: 'openai_key', provider_group: 'oai', secret: oaiSecret }] }),
    });
    assert.equal(okAdd.status, 200);
    const okJson = (await okAdd.json()) as {
      added: Array<{ new_api_channel_id: number; alias_model: string }>;
      status: { summary: { active: number }; templates: Array<{ name: string }> };
    };
    assert.equal(okJson.added.length, 1);
    assert.equal(okJson.added[0].alias_model, 'pool-oai');
    assert.equal(okJson.status.summary.active, 1);
    assert.equal(remoteState.channels.length, 1);
    assert.equal(remoteState.channels[0].group, 'fleet-pool');
    assert.ok('fleet-pool' in JSON.parse(remoteState.groupRatio));
    assert.ok('fleet-pool' in JSON.parse(remoteState.usableGroup));

    // /api/sessions/highlights attaches rotation_entry onto the matching credential
    const hlRes = (await (await fetch(api + '/sessions/highlights', { headers })).json()) as {
      credentials: Array<{ secret: string; rotation_entry?: { alias_model: string; new_api_channel_id: number } }>;
    };
    const matched = hlRes.credentials.find((c) => c.secret === oaiSecret);
    assert.ok(matched?.rotation_entry);
    assert.equal(matched?.rotation_entry?.alias_model, 'pool-oai');
    assert.equal(matched?.rotation_entry?.new_api_channel_id, 11);

    // Task template updated with [pool-oai, deepseek]
    assert.deepEqual(
      db.getTaskTemplate(taskTpl.id)?.llm_template_ids.map((id) => db.getLLMTemplate(id)?.name),
      ['new-api/pool-oai', 'deepseek'],
    );

    // Remove via HTTP endpoint deletes remote channel and restores task template
    const rmRes = await fetch(api + '/sessions/credentials/rotation-pool/remove', {
      method: 'POST',
      headers,
      body: JSON.stringify({ items: [{ secret: oaiSecret }] }),
    });
    assert.equal(rmRes.status, 200);
    assert.equal(remoteState.channels.length, 0);
    assert.deepEqual(db.getTaskTemplate(taskTpl.id)?.llm_template_ids, [deepseekTpl.id]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => mockNewApi.close(() => resolve()));
    tunnels.closeAll();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('New API v1.0.0-rc.52: Bearer login caching, UserUsableGroups, masked token key reveal, and 401 eviction', async () => {
  clearNewApiLoginCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-newapi-v1-'));
  const masterKey = crypto.randomBytes(32);
  const config = {
    ...loadConfig(),
    fleetRoot: dir,
    dataDir: dir,
    attachmentsDir: path.join(dir, 'attachments'),
    adminPassword: crypto.randomUUID(),
  };
  fs.mkdirSync(config.attachmentsDir, { recursive: true });

  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  db.setCredentialAiAutoEnabled(false);

  let loginCount = 0;
  let revealCount = 0;
  let activeJwt = 'v1-jwt-tok-1';
  let nextTokId = 1;
  let nextChId = 21;

  const state = {
    groupRatio: '{"default":1}',
    userUsableGroups: '{"default":"Default group"}',
    tokens: [] as Array<{ id: number; name: string; masked: string; raw: string; group: string; status: number }>,
    channels: [] as Array<Record<string, unknown>>,
  };

  const mockV1Server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf-8');
    const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
    const urlPath = (req.url || '/').split('?')[0];
    res.setHeader('Content-Type', 'application/json');

    if (urlPath === '/api/status') {
      res.end(
        JSON.stringify({
          success: true,
          data: { system_name: 'New API', version: 'v1.0.0-rc.52', quota_per_unit: 500000 },
        }),
      );
      return;
    }

    if (urlPath === '/api/pricing' && req.method === 'GET') {
      res.end(
        JSON.stringify({
          success: true,
          auto_groups: ['default'],
          group_ratio: JSON.parse(state.groupRatio),
          usable_group: JSON.parse(state.userUsableGroups),
          data: [{ model_name: 'gpt-4o', owner_by: 'openai', supported_endpoint_types: ['openai'] }],
        }),
      );
      return;
    }

    if (urlPath === '/api/user/login' && req.method === 'POST') {
      loginCount++;
      if (body.username !== 'admin' || body.password !== 'v1-pass') {
        res.end(JSON.stringify({ success: false, message: 'invalid credentials' }));
        return;
      }
      res.setHeader('Set-Cookie', 'new_api_refresh=refresh-only-not-auth; Path=/; HttpOnly');
      res.end(
        JSON.stringify({
          success: true,
          message: '',
          data: {
            access_expires_at: Math.floor(Date.now() / 1000) + 3600,
            access_token: activeJwt,
            token_type: 'Bearer',
            user: { id: 1, username: 'admin', role: 100, quota: 5000000, used_quota: 0, status: 1 },
          },
        }),
      );
      return;
    }

    if (urlPath === '/v1/models') {
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-4o', owned_by: 'openai' }] }));
      return;
    }

    // Strict v1.0 check: Cookie alone MUST be rejected; only matching Bearer + New-Api-User succeeds
    const authHdr = String(req.headers.authorization || '');
    const userHdr = String(req.headers['new-api-user'] || '');
    if (authHdr !== `Bearer ${activeJwt}` || userHdr !== '1') {
      res.statusCode = 401;
      res.end(JSON.stringify({ success: false, message: 'Unauthorized, invalid access token' }));
      return;
    }

    if (urlPath === '/api/user/self' && req.method === 'GET') {
      res.end(
        JSON.stringify({
          success: true,
          data: { id: 1, username: 'admin', role: 100, group: 'default', quota: 5000000, used_quota: 0, status: 1 },
        }),
      );
      return;
    }

    if (urlPath === '/api/option/' && req.method === 'GET') {
      res.end(
        JSON.stringify({
          success: true,
          data: [
            { key: 'GroupRatio', value: state.groupRatio },
            { key: 'UserUsableGroups', value: state.userUsableGroups },
          ],
        }),
      );
      return;
    }

    if (urlPath === '/api/option/' && req.method === 'PUT') {
      if (body.key === 'GroupRatio' && typeof body.value === 'string') state.groupRatio = body.value;
      if (body.key === 'UserUsableGroups' && typeof body.value === 'string') state.userUsableGroups = body.value;
      res.end(JSON.stringify({ success: true }));
      return;
    }

    if (urlPath === '/api/token/' && req.method === 'GET') {
      res.end(
        JSON.stringify({
          success: true,
          data: {
            items: state.tokens.map((t) => ({
              id: t.id,
              name: t.name,
              key: t.masked,
              group: t.group,
              status: t.status,
              remain_quota: 0,
              used_quota: 0,
              unlimited_quota: true,
            })),
          },
        }),
      );
      return;
    }

    if (urlPath === '/api/token/' && req.method === 'POST') {
      const tok = {
        id: nextTokId++,
        name: String(body.name || 'artex-fleet-pool'),
        masked: 'pool****7890',
        raw: 'poolv1revealedkey1234567890',
        group: String(body.group || 'default'),
        status: 1,
      };
      state.tokens.push(tok);
      res.end(JSON.stringify({ success: true, data: { id: tok.id } }));
      return;
    }

    const revealMatch = /^\/api\/token\/(\d+)\/key$/.exec(urlPath);
    if (revealMatch && req.method === 'POST') {
      revealCount++;
      const found = state.tokens.find((t) => t.id === Number(revealMatch[1]));
      if (!found) {
        res.statusCode = 404;
        res.end(JSON.stringify({ success: false, message: 'not found' }));
        return;
      }
      res.end(JSON.stringify({ success: true, data: { key: found.raw } }));
      return;
    }

    if (urlPath === '/api/channel/' && req.method === 'GET') {
      res.end(JSON.stringify({ success: true, data: { items: state.channels, total: state.channels.length } }));
      return;
    }

    if (urlPath === '/api/channel/' && req.method === 'POST') {
      const ch = { id: nextChId++, status: 1, ...((body.channel as Record<string, unknown>) || {}) };
      state.channels.push(ch);
      res.end(JSON.stringify({ success: true, data: { id: ch.id, status: 1 } }));
      return;
    }

    if (urlPath.startsWith('/api/channel/test/') && req.method === 'GET') {
      res.end(JSON.stringify({ success: true, time: 0.08 }));
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ success: false, message: `not found: ${urlPath}` }));
  });

  await new Promise<void>((resolve) => mockV1Server.listen(0, '127.0.0.1', () => resolve()));
  const addr = mockV1Server.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;

  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator });
  const server = app.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const apiAddr = server.address() as { port: number };
    const api = `http://127.0.0.1:${apiAddr.port}/api`;
    const loginRes = await fetch(api + '/panel-auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: config.adminPassword }),
    });
    const tok = ((await loginRes.json()) as { token: string }).token;
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` };

    db.saveSub2ApiConfig({
      gateway_type: 'new-api',
      base_url: origin,
      email: 'admin',
      password: 'v1-pass',
      user_id: '1',
      enabled: true,
    });

    // 1. Fetch overview using v1.0 Bearer access_token -> nested user -> role: 'root'
    const { overview } = await fetchSub2ApiOverviewInternal(db.getSub2ApiSecrets());
    assert.equal(overview.mode, 'jwt_admin');
    assert.equal(overview.profile?.username, 'admin');
    assert.equal(overview.profile?.role, 'root');
    assert.equal(loginCount, 1);

    // 2. First credential added to fleet-pool: writes GroupRatio + UserUsableGroups and reveals masked token key
    const oaiSecret = ['sk-proj-', 'V1OpenAiAlpha1234567890'].join('');
    const add1 = await fetch(api + '/sessions/credentials/rotation-pool/add', {
      method: 'POST',
      headers,
      body: JSON.stringify({ items: [{ kind: 'openai_key', provider_group: 'oai', secret: oaiSecret }] }),
    });
    assert.equal(add1.status, 200);
    assert.equal(loginCount, 1, 'session cache must prevent repeated /api/user/login calls');
    assert.equal(state.tokens.length, 1);
    assert.equal(revealCount, 1);
    assert.ok('fleet-pool' in JSON.parse(state.groupRatio));
    assert.ok('fleet-pool' in JSON.parse(state.userUsableGroups));

    // 3. Second credential reuses revealed artex-fleet-pool token without creating duplicate tokens or re-logging in
    const antSecret = ['sk-ant-api03-', 'V1ClaudeBeta1234567890'].join('');
    const add2 = await fetch(api + '/sessions/credentials/rotation-pool/add', {
      method: 'POST',
      headers,
      body: JSON.stringify({ items: [{ kind: 'anthropic_key', provider_group: 'claude', secret: antSecret }] }),
    });
    assert.equal(add2.status, 200);
    assert.equal(state.tokens.length, 1, 'must reuse revealed token instead of creating a duplicate');
    assert.equal(revealCount, 2);
    assert.equal(loginCount, 1);

    // 4. Token rotation/401 on upstream clears login cache cleanly on retry
    activeJwt = 'v1-jwt-tok-2';
    const failOv = await fetchSub2ApiOverviewInternal(db.getSub2ApiSecrets());
    assert.ok(failOv.overview.warnings.some((w) => w.includes('401')));
    const recoveredOv = await fetchSub2ApiOverviewInternal(db.getSub2ApiSecrets());
    assert.equal(recoveredOv.overview.mode, 'jwt_admin');
    assert.equal(recoveredOv.overview.profile?.username, 'admin');
    assert.equal(loginCount, 2);
  } finally {
    clearNewApiLoginCache();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => mockV1Server.close(() => resolve()));
    tunnels.closeAll();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
