import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import { loadConfig } from '../config.js';
import {
  addCredentialsToRotationPool,
  autoEnlistDeepSeekFuelToRotationPool,
  computeDeepSeekFuelPriority,
  planCredentialChannelSpec,
  removeCredentialsFromRotationPool,
  syncCredentialRotationPoolFromGateway,
  type RotationGatewayOps,
} from '../credential-rotation-pool.js';
import {
  assessDeepSeekFuelCredential,
  isDeepSeekFuelDisplayCandidate,
} from '../credential-supply-format.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { computeCredentialTagKey } from '../phase3.js';
import { createApiApp } from '../routes.js';
import type { NewApiChannelSummary } from '../sub2api.js';
import { TunnelManager } from '../tunnel.js';
import {
  DEFAULT_DEEPSEEK_AUTO_POOL_CONFIG,
  type AggregatedCredentialItem,
} from '../types.js';

function mkHex(seed: string): string {
  return crypto.createHash('md5').update(seed).digest('hex');
}

function makeCred(overrides: Partial<AggregatedCredentialItem> = {}): AggregatedCredentialItem {
  return {
    id: overrides.id || mkHex(overrides.secret || 'ds-cred').slice(0, 16),
    source: 'session_extract',
    kind: overrides.kind || 'generic_sk',
    provider_group: overrides.provider_group || 'sk',
    label: overrides.label || 'API Key',
    domain: overrides.domain || '',
    username: overrides.username || '',
    secret: overrides.secret || '',
    note: overrides.note || '',
    sources: overrides.sources || [{ node_id: 'n1', node_name: 'node-1', task_id: '1' }],
    ai_tag: overrides.ai_tag,
  };
}

function createFakeGateway() {
  let nextId = 100;
  const channels = new Map<number, NewApiChannelSummary & { key: string; model_mapping?: string; groups?: string[] }>();
  const ensuredGroups: string[] = [];
  const deletedIds: number[] = [];

  const ops: RotationGatewayOps = {
    hasAdminCredentials: (s) => Boolean(s.admin_api_key.trim() || (s.email.trim() && s.password)),
    ensureIsolatedGroup: async (_s, grp) => {
      if (!ensuredGroups.includes(grp)) ensuredGroups.push(grp);
      return { ensured: true };
    },
    ensureGroupToken: async (_s, grp) => ({
      key_id: `tok-${grp}`,
      raw_key: `sk-${grp}-${mkHex(grp).slice(0, 10)}`,
      created: true,
    }),
    listChannels: async () => Array.from(channels.values()).map((c) => ({ ...c })),
    createChannel: async (_s, input) => {
      const id = nextId++;
      channels.set(id, {
        id,
        name: input.name,
        type: input.type,
        status: 1,
        priority: input.priority ?? 100,
        models: input.models,
        group: input.group,
        tag: input.tag || 'artex-pool',
        base_url: input.base_url || '',
        other_info: '',
        key: input.key,
        model_mapping: input.model_mapping,
        groups: input.group.split(',').map((x) => x.trim()).filter(Boolean),
      });
      return { id, name: input.name, status: 1 };
    },
    testChannel: async () => ({ ok: true, latency_ms: 120 }),
    deleteChannel: async (_s, id) => {
      deletedIds.push(id);
      channels.delete(id);
      return { deleted: true };
    },
  };
  return { ops, channels, ensuredGroups, deletedIds };
}

test('assessDeepSeekFuelCredential enforces balance, self-loop, toy-model, provider, and flagship toggle rules', () => {
  const gw = 'https://203.0.113.47:3027';

  const dsLowUsd = makeCred({
    secret: `sk-${mkHex('ds-low-usd')}`,
    ai_tag: { tier: 'paid', sub_provider: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', summary: '实测DeepSeek可用(余$1.50)', model_used: 'probe:deep', updated_at: '' },
  });
  const dsMidUsd = makeCred({
    secret: `sk-${mkHex('ds-mid-usd')}`,
    ai_tag: { tier: 'paid', sub_provider: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', summary: '实测DeepSeek可用(余$12.00)', model_used: 'probe:deep', updated_at: '' },
  });
  const dsBigCny = makeCred({
    secret: `sk-${mkHex('ds-big-cny')}`,
    ai_tag: { tier: 'paid', sub_provider: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', summary: '实测DeepSeek可用(余¥50688.36)', model_used: 'probe:deep', updated_at: '' },
  });
  const dsLowCny = makeCred({
    secret: `sk-${mkHex('ds-low-cny')}`,
    ai_tag: { tier: 'paid', sub_provider: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', summary: '实测DeepSeek可用(余¥10.00)', model_used: 'probe:deep', updated_at: '' },
  });
  const dsFree = makeCred({
    secret: `sk-${mkHex('ds-free')}`,
    ai_tag: { tier: 'free', sub_provider: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', summary: '实测DeepSeek余额为0($0.00)', model_used: 'probe:deep', updated_at: '' },
  });
  const dsAnthropicCompat = makeCred({
    secret: `sk-${mkHex('ds-anth-compat')}`,
    ai_tag: { tier: 'paid', sub_provider: 'DeepSeek', base_url: 'https://api.deepseek.com/anthropic/v1', summary: '实测付费可用·claude-sonnet-4', model_used: 'probe:deep', updated_at: '' },
  });
  const selfLoopRelay = makeCred({
    secret: `relay|https://203.0.113.47:3027/v1|sk-${mkHex('self-loop')}`,
    ai_tag: { tier: 'paid', sub_provider: '中转(203.0.113.47)', base_url: 'https://203.0.113.47:3027/v1', summary: '实测付费可用·deepseek-v4.1-flash', models_sample: ['deepseek-v4.1-flash'], model_used: 'probe:deep', updated_at: '' },
  });
  const privRelay = makeCred({
    secret: `relay|http://10.0.0.5:8000/v1|sk-${mkHex('priv-loop')}`,
    ai_tag: { tier: 'paid', sub_provider: '中转(10.0.0.5)', base_url: 'http://10.0.0.5:8000/v1', summary: 'ok', models_sample: ['deepseek-flash'], model_used: 'probe:deep', updated_at: '' },
  });
  const toyGgufRelay = makeCred({
    secret: `relay|http://mail.joni.my:8080/v1|sk-${mkHex('toy-gguf')}`,
    ai_tag: { tier: 'paid', sub_provider: '中转(mail.joni.my)', base_url: 'http://mail.joni.my:8080/v1', summary: 'ok', models_sample: ['DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic.Q6_K.gguf'], model_used: 'probe:deep', updated_at: '' },
  });
  const pureDsRelay = makeCred({
    kind: 'relay_api_key',
    secret: `relay|https://api.eronx.cz/v1|sk-${mkHex('pure-ds')}`,
    ai_tag: { tier: 'paid', sub_provider: '网关(api.eronx.cz)', base_url: 'https://api.eronx.cz/v1', summary: 'ok', models_sample: ['deepseek-v4-pro', 'deepseek-v4.1-flash'], model_used: 'probe:deep', updated_at: '' },
  });
  const flagshipRelay = makeCred({
    secret: `relay|https://llm-gateway.speediance.com/v1|sk-${mkHex('flagship-ds')}`,
    ai_tag: { tier: 'paid', sub_provider: '中转(llm-gateway.sp)', base_url: 'https://llm-gateway.speediance.com/v1', summary: 'ok', models_sample: ['claude-opus-5-5', 'gpt-6.3-astra', 'deepseek-v4-flash'], model_used: 'probe:deep', updated_at: '' },
  });
  const miniMaxCred = makeCred({
    secret: `sk-${mkHex('minimax')}`,
    ai_tag: { tier: 'paid', sub_provider: 'MiniMax', base_url: 'https://api.minimax.io/v1', summary: 'ok', models_sample: ['MiniMax-M4', 'DeepSeek-Flash'], model_used: 'probe:deep', updated_at: '' },
  });
  const azureCred = makeCred({
    kind: 'azure_openai_key',
    provider_group: 'azure',
    secret: `https://pastilulus-foundry.openai.azure.com|${mkHex('az-ds')}|2025-01-04-preview`,
    ai_tag: { tier: 'paid', sub_provider: 'Azure OpenAI', base_url: 'https://pastilulus-foundry.openai.azure.com', summary: 'ok', models_sample: ['gpt-6-astra', 'DeepSeek-V4.1-Flash-1017'], model_used: 'probe:deep', updated_at: '' },
  });
  const pollinationsRelay = makeCred({
    kind: 'relay_api_key',
    secret: `relay|https://gen.pollinations.ai/v1|sk-${mkHex('pollinations')}`,
    ai_tag: { tier: 'paid', sub_provider: '中转(gen.pollinations)', base_url: 'https://gen.pollinations.ai/v1', summary: 'ok', models_sample: ['deepseek-v4.1-flash'], model_used: 'probe:deep', updated_at: '' },
  });

  assert.equal(DEFAULT_DEEPSEEK_AUTO_POOL_CONFIG.include_ds_relays, false);
  assert.equal(DEFAULT_DEEPSEEK_AUTO_POOL_CONFIG.include_flagship_relays, false);

  assert.equal(assessDeepSeekFuelCredential(dsLowUsd, { gatewayBaseUrl: gw }).eligible, false);
  assert.equal(assessDeepSeekFuelCredential(dsLowCny, { gatewayBaseUrl: gw }).eligible, false);
  assert.equal(assessDeepSeekFuelCredential(dsFree, { gatewayBaseUrl: gw }).eligible, false);
  assert.equal(assessDeepSeekFuelCredential(selfLoopRelay, { gatewayBaseUrl: gw }).eligible, false);
  assert.equal(assessDeepSeekFuelCredential(privRelay, { gatewayBaseUrl: gw }).eligible, false);
  assert.equal(assessDeepSeekFuelCredential(toyGgufRelay, { gatewayBaseUrl: gw }).eligible, false);
  assert.equal(assessDeepSeekFuelCredential(miniMaxCred, { gatewayBaseUrl: gw }).eligible, false);
  assert.equal(assessDeepSeekFuelCredential(azureCred, { gatewayBaseUrl: gw }).eligible, false);
  assert.equal(
    assessDeepSeekFuelCredential(pollinationsRelay, {
      gatewayBaseUrl: gw,
      includeDsRelays: true,
      includeFlagshipRelays: true,
    }).eligible,
    false,
  );

  const midAssess = assessDeepSeekFuelCredential(dsMidUsd, { gatewayBaseUrl: gw });
  assert.equal(midAssess.eligible, true);
  assert.equal(computeDeepSeekFuelPriority(midAssess, DEFAULT_DEEPSEEK_AUTO_POOL_CONFIG), 110);

  const bigAssess = assessDeepSeekFuelCredential(dsBigCny, { gatewayBaseUrl: gw });
  assert.equal(bigAssess.eligible, true);
  assert.equal(computeDeepSeekFuelPriority(bigAssess, DEFAULT_DEEPSEEK_AUTO_POOL_CONFIG), 100);

  assert.equal(assessDeepSeekFuelCredential(dsAnthropicCompat, { gatewayBaseUrl: gw }).eligible, true);
  const compatPlan = planCredentialChannelSpec(dsAnthropicCompat, {
    group: 'fleet-pool,default',
    pool_family: 'oai',
    upstream_model: 'deepseek-flash',
    extra_alias_models: ['deepseek-v4.1-flash'],
    priority: 110,
  });
  assert.equal(compatPlan.channelInput.base_url, 'https://api.deepseek.com');
  assert.equal(compatPlan.channelInput.priority, 110);
  assert.equal(compatPlan.channelInput.group, 'fleet-pool,default');
  assert.deepEqual(JSON.parse(compatPlan.channelInput.model_mapping || '{}'), {
    'pool-oai': 'deepseek-flash',
    'deepseek-v4.1-flash': 'deepseek-flash',
  });

  // All relays are unconditionally excluded from auto-enlistment even if legacy callers pass true
  assert.equal(
    assessDeepSeekFuelCredential(pureDsRelay, {
      gatewayBaseUrl: gw,
      includeDsRelays: true,
      includeFlagshipRelays: true,
    }).eligible,
    false,
  );
  assert.equal(
    assessDeepSeekFuelCredential(pureDsRelay, { gatewayBaseUrl: gw, includeDsRelays: false }).eligible,
    false,
  );
  assert.equal(
    assessDeepSeekFuelCredential(flagshipRelay, {
      gatewayBaseUrl: gw,
      includeDsRelays: true,
      includeFlagshipRelays: true,
    }).eligible,
    false,
  );
  assert.equal(
    assessDeepSeekFuelCredential(flagshipRelay, { gatewayBaseUrl: gw, includeFlagshipRelays: false }).eligible,
    false,
  );

  // Unified DS Fuel display candidate excludes self-loop, toy GGUF, MiniMax, Azure
  assert.equal(isDeepSeekFuelDisplayCandidate(dsMidUsd, gw).match, true);
  assert.equal(isDeepSeekFuelDisplayCandidate(pureDsRelay, gw).match, true);
  assert.equal(isDeepSeekFuelDisplayCandidate(flagshipRelay, gw).match, true);
  assert.equal(isDeepSeekFuelDisplayCandidate(selfLoopRelay, gw).match, false);
  assert.equal(isDeepSeekFuelDisplayCandidate(toyGgufRelay, gw).match, false);
  assert.equal(isDeepSeekFuelDisplayCandidate(miniMaxCred, gw).match, false);
  assert.equal(isDeepSeekFuelDisplayCandidate(azureCred, gw).match, false);
});

test('autoEnlist respects opt-out, prioritizes 120>110>100, and sync cleans status=3 properly while leaving status=2 untouched', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-ds-autopool-'));
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  const gw = createFakeGateway();
  try {
    db.saveSub2ApiConfig({
      gateway_type: 'new-api',
      base_url: 'https://203.0.113.47:3027',
      admin_api_key: 'adm-secret',
      user_id: '1',
    });

    const dsOfficial = makeCred({
      secret: `sk-${mkHex('auto-official-mid')}`,
      ai_tag: { tier: 'paid', sub_provider: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', summary: '实测DeepSeek可用(余$25.00)', model_used: 'probe:deep', updated_at: '' },
    });
    const dsBig = makeCred({
      secret: `sk-${mkHex('auto-official-big')}`,
      ai_tag: { tier: 'paid', sub_provider: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', summary: '实测DeepSeek可用(余$500.00)', model_used: 'probe:deep', updated_at: '' },
    });
    const dsRelay = makeCred({
      kind: 'relay_api_key',
      secret: `relay|https://relay-ds.example.com/v1|sk-${mkHex('auto-relay')}`,
      ai_tag: { tier: 'paid', sub_provider: '网关(relay-ds)', base_url: 'https://relay-ds.example.com/v1', summary: 'ok', models_sample: ['deepseek-v4.1-flash'], model_used: 'probe:deep', updated_at: '' },
    });
    const flagRelay = makeCred({
      secret: `relay|https://flag-ds.example.com/v1|sk-${mkHex('auto-flag')}`,
      ai_tag: { tier: 'paid', sub_provider: '中转(flag-ds)', base_url: 'https://flag-ds.example.com/v1', summary: 'ok', models_sample: ['claude-opus-5-5', 'deepseek-v4-flash'], model_used: 'probe:deep', updated_at: '' },
    });
    const creds = [dsBig, dsOfficial, dsRelay, flagRelay];
    db.upsertCredentialAiTags(
      creds.map((c) => ({
        ...c.ai_tag!,
        cred_key_hash: computeCredentialTagKey(c),
        context_hash: '',
        model_used: c.ai_tag?.model_used || 'probe:deep',
        updated_at: new Date().toISOString(),
      })),
    );

    // Default config disables relays: only the 2 official DeepSeek keys enlist (110 -> 100)
    const enlistDefault = await autoEnlistDeepSeekFuelToRotationPool(db, creds, undefined, gw.ops);
    assert.equal(enlistDefault.added.length, 2);
    assert.equal(gw.ensuredGroups.includes('fleet-pool'), true);
    assert.equal(gw.ensuredGroups.includes('default'), false);
    assert.deepEqual(
      enlistDefault.added.map((e) => gw.channels.get(e.new_api_channel_id)?.priority),
      [110, 100],
    );

    // Even if callers try to opt relays back in, config hard-pins them off and autoEnlist adds 0 relays
    const forcedCfg = db.setDeepSeekAutoPoolConfig({ include_ds_relays: true, include_flagship_relays: true });
    assert.equal(forcedCfg.include_ds_relays, false);
    assert.equal(forcedCfg.include_flagship_relays, false);
    const enlistRelays = await autoEnlistDeepSeekFuelToRotationPool(db, creds, undefined, gw.ops);
    assert.equal(enlistRelays.added.length, 0);

    // Manual enlistment of relays still works normally
    const manualRelays = await addCredentialsToRotationPool(db, { items: [dsRelay, flagRelay] }, gw.ops);
    assert.equal(manualRelays.added.length, 2);

    // Manual remove sets auto_opt_out and prevents auto re-enlist
    const bigHash = computeCredentialTagKey(dsBig);
    await removeCredentialsFromRotationPool(db, { cred_key_hashes: [bigHash] }, gw.ops);
    assert.equal(db.getRotationAutoOptOutHashes().has(bigHash), true);
    const enlist2 = await autoEnlistDeepSeekFuelToRotationPool(db, creds, undefined, gw.ops);
    assert.equal(enlist2.added.length, 0);

    // Manual add clears auto_opt_out
    await addCredentialsToRotationPool(db, { items: [dsBig] }, gw.ops);
    assert.equal(db.getRotationAutoOptOutHashes().has(bigHash), false);

    // Exhaustion cleanup test:
    // 1. Official DeepSeek -> status=3 (402 insufficient balance) -> deleted + invalidated + archived
    const officialHash = computeCredentialTagKey(dsOfficial);
    const officialChId = db.getCredentialRotationEntriesMap().get(officialHash)!.new_api_channel_id;
    gw.channels.get(officialChId)!.status = 3;
    gw.channels.get(officialChId)!.other_info = JSON.stringify({ status_reason: 'status_code=402 insufficient balance' });

    // 2. Flagship relay -> status=3 (503 no available channel for model) -> deleted + opted out, tag STAYS paid!
    const flagHash = computeCredentialTagKey(flagRelay);
    const flagChId = db.getCredentialRotationEntriesMap().get(flagHash)!.new_api_channel_id;
    gw.channels.get(flagChId)!.status = 3;
    gw.channels.get(flagChId)!.other_info = JSON.stringify({ status_reason: 'status_code=503 No available channel for model deepseek-v4-flash' });

    // 3. Pure DS relay -> status=2 (manual disable) -> marked disabled ONLY, NOT deleted or invalidated!
    const relayHash = computeCredentialTagKey(dsRelay);
    const relayChId = db.getCredentialRotationEntriesMap().get(relayHash)!.new_api_channel_id;
    gw.channels.get(relayChId)!.status = 2;

    const activeMap = new Map(creds.map((c) => [computeCredentialTagKey(c), c]));
    const syncRes = await syncCredentialRotationPoolFromGateway(db, gw.ops, 'fleet-pool', {
      activeCredentialsByHash: activeMap,
    });
    assert.equal(syncRes.cleaned_exhausted, 2);
    assert.equal(syncRes.invalidated, 1);
    assert.equal(syncRes.archived, 1);
    assert.equal(syncRes.disabled, 1);

    assert.equal(gw.channels.has(officialChId), false);
    assert.equal(db.getCredentialAiTagsMap().get(officialHash)?.tier, 'invalid');
    assert.equal(db.getDismissedCredentialHashes().has(officialHash), true);

    assert.equal(gw.channels.has(flagChId), false);
    assert.equal(db.getCredentialAiTagsMap().get(flagHash)?.tier, 'paid');
    assert.equal(db.getDismissedCredentialHashes().has(flagHash), false);
    assert.equal(db.getRotationAutoOptOutHashes().has(flagHash), true);

    assert.equal(gw.channels.has(relayChId), true);
    assert.equal(db.getCredentialRotationEntriesMap().get(relayHash)?.status, 'disabled');
    assert.equal(db.getCredentialAiTagsMap().get(relayHash)?.tier, 'paid');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Express auto-config and auto-enlist routes persist config and enlist via New API HTTP mock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-ds-routes-'));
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

  const mockChannels: Array<Record<string, unknown>> = [];
  const mockTokens: Array<Record<string, unknown>> = [];
  let nextId = 50;
  const mockNewApi = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
    const url = req.url || '/';
    res.setHeader('Content-Type', 'application/json');
    if (url.startsWith('/api/option/') && req.method === 'GET') {
      res.end(JSON.stringify({ success: true, data: [{ key: 'GroupRatio', value: '{"default":1}' }, { key: 'UserUsableGroups', value: '{"default":"Default"}' }] }));
      return;
    }
    if (url.startsWith('/api/option/') && req.method === 'PUT') {
      res.end(JSON.stringify({ success: true }));
      return;
    }
    if (url.startsWith('/api/token/') && req.method === 'GET') {
      res.end(JSON.stringify({ success: true, data: { items: mockTokens } }));
      return;
    }
    if (url === '/api/token/' && req.method === 'POST') {
      const tok = { id: 1, name: body.name, group: body.group, key: 'sk-mock-fleet-pool-tok-123456', status: 1 };
      mockTokens.push(tok);
      res.end(JSON.stringify({ success: true, data: tok }));
      return;
    }
    if (url.includes('/api/token/') && url.endsWith('/key')) {
      res.end(JSON.stringify({ success: true, data: 'sk-mock-fleet-pool-tok-123456' }));
      return;
    }
    if (url.startsWith('/api/channel/') && req.method === 'GET' && !url.includes('/test/')) {
      res.end(JSON.stringify({ success: true, data: { items: mockChannels } }));
      return;
    }
    if (url === '/api/channel/' && req.method === 'POST') {
      const ch = (body.channel || {}) as Record<string, unknown>;
      const saved = { id: nextId++, status: 1, ...ch };
      mockChannels.push(saved);
      res.end(JSON.stringify({ success: true, data: saved }));
      return;
    }
    if (url.includes('/api/channel/test/')) {
      res.end(JSON.stringify({ success: true, time: 0.25 }));
      return;
    }
    res.end(JSON.stringify({ success: true, data: {} }));
  });
  await new Promise<void>((r) => mockNewApi.listen(0, '127.0.0.1', r));
  const naAddr = mockNewApi.address();
  assert.ok(naAddr && typeof naAddr !== 'string');

  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator });
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}/api`;

  try {
    const login = (await (await fetch(`${base}/panel-auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: config.adminPassword }),
    })).json()) as { token: string };
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` };

    db.saveSub2ApiConfig({
      gateway_type: 'new-api',
      base_url: `http://127.0.0.1:${naAddr.port}`,
      admin_api_key: 'nap-mock-admin',
      user_id: '1',
    });

    const cfgOnRes = (await (await fetch(`${base}/sessions/credentials/rotation-pool/auto-config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ include_ds_relays: true, include_flagship_relays: true, min_balance_usd: 5 }),
    })).json()) as {
      auto_pool_config?: { include_ds_relays: boolean; include_flagship_relays: boolean; min_balance_usd: number };
    };
    assert.equal(cfgOnRes.auto_pool_config?.include_ds_relays, false);
    assert.equal(cfgOnRes.auto_pool_config?.include_flagship_relays, false);
    assert.equal(cfgOnRes.auto_pool_config?.min_balance_usd, 5);

    const cfgRes = (await (await fetch(`${base}/sessions/credentials/rotation-pool/auto-config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ include_flagship_relays: false, min_balance_usd: 5 }),
    })).json()) as { auto_pool_config?: { include_flagship_relays: boolean; min_balance_usd: number } };
    assert.equal(cfgRes.auto_pool_config?.include_flagship_relays, false);
    assert.equal(cfgRes.auto_pool_config?.min_balance_usd, 5);

    const dsKey = `sk-${mkHex('route-ds-ok')}`;
    const cred = makeCred({ secret: dsKey, label: 'DeepSeek Key' });
    db.upsertManualCredentials([cred]);
    db.upsertCredentialAiTags([
      {
        cred_key_hash: computeCredentialTagKey(cred),
        tier: 'paid',
        sub_provider: 'DeepSeek',
        base_url: 'https://api.deepseek.com/v1',
        summary: '实测DeepSeek可用(余$20.00)',
        context_hash: '',
        model_used: 'probe:deep',
        updated_at: new Date().toISOString(),
      },
    ]);

    const enlistRes = (await (await fetch(`${base}/sessions/credentials/rotation-pool/auto-enlist`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })).json()) as { added: Array<{ new_api_group: string }> };
    assert.equal(enlistRes.added.length, 1);
    assert.equal(enlistRes.added[0].new_api_group, 'fleet-pool,default');
    assert.equal(mockChannels.length, 1);
    assert.deepEqual(mockChannels[0].groups, ['fleet-pool', 'default']);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    await new Promise<void>((r) => mockNewApi.close(() => r()));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
