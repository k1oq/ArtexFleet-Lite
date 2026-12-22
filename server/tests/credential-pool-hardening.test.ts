import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CredentialClassifierManager, isSlackTokenCredential } from '../credential-classifier.js';
import {
  extractRelayBaseUrlFromText,
  isProbeableCredential,
  isSafePublicProbeUrl,
  probeCredentialLive,
} from '../credential-prober.js';
import { isNonAiMiscCredential } from '../credential-supply-format.js';
import { addCredentialsToRotationPool, removeCredentialsFromRotationPool } from '../credential-rotation-pool.js';
import { FleetDB } from '../db.js';
import { computeCredentialTagKey, isDeterministicMockCredential } from '../phase3.js';
import { parseRemoteTaskDiskScanOutput } from '../task-cleanup.js';
import type { AggregatedCredentialItem } from '../types.js';

function createTempDb(): { db: FleetDB; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artex-pool-harden-'));
  const dbPath = path.join(dir, 'fleet.db');
  const masterKey = Buffer.alloc(32, 0x42);
  const db = new FleetDB(dbPath, masterKey);
  return {
    db,
    cleanup: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeCred(overrides: Partial<AggregatedCredentialItem> & { secret: string }): AggregatedCredentialItem {
  const h = computeCredentialTagKey({ secret: overrides.secret });
  return {
    id: `cred:${h.slice(0, 12)}`,
    source: 'session_extract',
    kind: 'openai_key',
    provider_group: 'oai',
    label: 'OpenAI Key',
    domain: '',
    username: '',
    note: '',
    context_snippet: '',
    is_harvested: false,
    sources: [{ node_id: 'n1', node_name: 'node-1', task_id: '10', task_name: 'task-10' }],
    ...overrides,
  };
}

test('P0-1: Slack tokens never enter LLM classification queue or pending count', async () => {
  const { db, cleanup } = createTempDb();
  try {
    let llmCalls = 0;
    const classifier = new CredentialClassifierManager(
      db,
      async () => {
        llmCalls += 1;
        return JSON.stringify([{ idx: 0, tier: 'unverified', sub_provider: 'Slack', base_url: '', summary: 'slack' }]);
      },
      null,
    );
    const slackItem = makeCred({
      kind: 'slack_token',
      provider_group: 'other',
      label: 'Slack Token',
      secret: 'xox' + 'b-991827364510-7712938471203-AbCdEfGhIjKlMnOpQrStUvWx',
      context_snippet: 'SLACK_BOT_TOKEN=xox' + 'b-991827364510-7712938471203-AbCdEfGhIjKlMnOpQrStUvWx',
    });

    assert.equal(isSlackTokenCredential(slackItem), true);
    assert.equal(classifier.needsClassification(slackItem, undefined, false, 'all'), false);
    assert.equal(classifier.needsClassification(slackItem, undefined, true, 'ai_only'), false);

    await classifier.classifyCredentials([slackItem], { force: true, mode: 'all' });
    await classifier.classifyTargetedCredentials([slackItem], { force: true, mode: 'ai_only' });
    assert.equal(llmCalls, 0, 'Slack token must never trigger external LLM chat');
  } finally {
    cleanup();
  }
});

test('P0-2: purged=1 tombstone cannot be resurrected by ordinary dismissCredentials', () => {
  const { db, cleanup } = createTempDb();
  try {
    const sk = 'sk-' + 'proj-Z9xY8wV7uT6sR5qP4oN3mL2kJ1hG0fE9dC8bA7zY6xW5vU4tS3rQ2';
    const item = makeCred({ secret: sk });
    db.dismissCredentials([item], { purgeOnly: false });
    assert.equal(db.listArchivedCredentials().length, 1);

    db.dismissCredentials([item], { purgeOnly: true });
    assert.equal(db.listArchivedCredentials().length, 0);
    assert.equal(db.countArchivedCredentialStats().purged_tombstones, 1);

    // Ordinary dismiss (e.g. from later auto-archive or bulk dismiss) MUST NOT revive purged=1 tombstone
    db.dismissCredentials([item], { purgeOnly: false });
    assert.equal(db.listArchivedCredentials().length, 0, 'purged tombstone must stay hidden from archived list');
    assert.equal(db.countArchivedCredentialStats().purged_tombstones, 1);
  } finally {
    cleanup();
  }
});

test('P1-3: disk rescue deduplicates relay|url|sk, claudeAiOauth field drift, and Azure api_version drift', () => {
  const bareSk = 'sk-ant-' + 'api03-8kLmNoPqRsTuVwXyZ0123456789AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGhIjKlMnOpQrStUvW-AA';
  const relayKnown = `relay|https://relay.custom-hub.io/v1|${bareSk}`;
  const oauthKnown = JSON.stringify({
    claudeAiOauth: {
      accessToken: 'sk-ant-' + 'oat01-9xYzAbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGhIjKlMnOpQrStUvWx',
      refreshToken: 'sk-ant-' + 'ort01-7mNpQrStUvWxYz0123456789AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGhIjKlMn',
      email: 'ops@corp.net',
      subscriptionType: 'max',
    },
  });
  const azureKey = '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d';
  const azureKnown = `https://prod-east.openai.azure.com|${azureKey}|2024-02-01`;

  const oauthVariant = JSON.stringify({
    claudeAiOauth: {
      accessToken: 'sk-ant-' + 'oat01-9xYzAbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGhIjKlMnOpQrStUvWx',
      refreshToken: 'sk-ant-' + 'ort01-7mNpQrStUvWxYz0123456789AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGhIjKlMn',
    },
  });

  const scanStdout = JSON.stringify({
    disk_bytes: 1024,
    files_scanned: 3,
    snippets: [
      { file: 'tasks/10/.env', text: `ANTHROPIC_API_KEY=${bareSk}` },
      { file: 'transcripts/conv-1.jsonl', text: oauthVariant },
      {
        file: 'tasks/10/azure.env',
        text: `AZURE_OPENAI_ENDPOINT=https://prod-east.openai.azure.com\nAZURE_OPENAI_API_KEY=${azureKey}\nOPENAI_API_VERSION=2025-01-04-preview`,
      },
    ],
  });

  const knownHashes = new Set<string>([
    computeCredentialTagKey({ secret: relayKnown }),
    computeCredentialTagKey({ secret: oauthKnown }),
    computeCredentialTagKey({ secret: azureKnown }),
  ]);

  const parsed = parseRemoteTaskDiskScanOutput(scanStdout, {
    nodeId: 'n1',
    nodeName: 'node-1',
    taskId: '10',
    taskName: 'task-10',
    knownCredHashes: knownHashes,
    knownFullSecrets: [relayKnown, oauthKnown, azureKnown],
  });

  assert.equal(parsed.rescued.length, 0, `expected 0 variant resurrections, got: ${JSON.stringify(parsed.rescued)}`);
});

test('P1-4: concurrent classifyCredentials does not drop 2nd batch and stale probe cannot overwrite newer result or manual restore', async () => {
  const { db, cleanup } = createTempDb();
  try {
    const keyA = makeCred({ secret: 'sk-' + 'proj-Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9Jj0Kk1Ll2Mm3Nn4Oo5Pp6Qq7' });
    const keyB = makeCred({ secret: 'sk-' + 'proj-Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp9Oo8Nn7Mm6Ll5Kk4Jj3' });
    const hashA = computeCredentialTagKey(keyA);
    const hashB = computeCredentialTagKey(keyB);

    let releaseSlowA!: () => void;
    const slowAGate = new Promise<void>((resolve) => {
      releaseSlowA = resolve;
    });
    let callCountA = 0;

    const classifier = new CredentialClassifierManager(db, undefined, async (item) => {
      if (item.secret === keyA.secret) {
        callCountA += 1;
        if (callCountA === 1) {
          await slowAGate;
          return {
            probed: true,
            tier: 'paid',
            sub_provider: 'OpenAI',
            base_url: '',
            summary: 'slow-paid',
            probe_mode: 'deep',
            http_status: 200,
          };
        }
        return {
          probed: true,
          tier: 'invalid',
          sub_provider: 'OpenAI',
          base_url: '',
          summary: 'fresh-401',
          probe_mode: 'deep',
          http_status: 401,
        };
      }
      return {
        probed: true,
        tier: 'paid',
        sub_provider: 'OpenAI',
        base_url: '',
        summary: 'keyB-paid',
        probe_mode: 'deep',
        http_status: 200,
      };
    });

    // Launch batch A (slow) and concurrently batch B (different key) + targeted re-probe on keyA
    const pBatchA = classifier.classifyCredentials([keyA], { force: true, mode: 'probe_only' });
    await new Promise((r) => setTimeout(r, 15));
    const pBatchB = classifier.classifyCredentials([keyB], { force: true, mode: 'probe_only' });
    const pFreshA = classifier.classifyTargetedCredentials([keyA], {
      force: true,
      mode: 'probe_only',
      autoArchiveInvalid: false,
    });
    await pFreshA;
    assert.equal(db.getCredentialAiTagsMap().get(hashA)?.tier, 'invalid');

    // Now release the older slow probe for keyA; it must NOT overwrite newer 'invalid' with stale 'paid'
    releaseSlowA();
    await Promise.all([pBatchA, pBatchB]);

    assert.equal(db.getCredentialAiTagsMap().get(hashA)?.tier, 'invalid', 'stale slow probe must not overwrite newer tag');
    assert.equal(db.getCredentialAiTagsMap().get(hashB)?.tier, 'paid', 'second batch with different key must not be dropped');

    // Also verify in-flight invalid probe cannot re-archive a key restored via upsertManualCredentials mid-flight
    const keyC = makeCred({ secret: 'sk-' + 'proj-Cc1Dd2Ee3Ff4Gg5Hh6Ii7Jj8Kk9Ll0Mm1Nn2Oo3Pp4Qq5Rr6Ss7' });
    let releaseC!: () => void;
    const gateC = new Promise<void>((resolve) => {
      releaseC = resolve;
    });
    const classifier2 = new CredentialClassifierManager(db, undefined, async () => {
      await gateC;
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'OpenAI',
        base_url: '',
        summary: '401',
        probe_mode: 'deep',
        http_status: 401,
      };
    });
    const pC = classifier2.classifyTargetedCredentials([keyC], {
      force: true,
      mode: 'probe_only',
      autoArchiveInvalid: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    db.upsertManualCredentials([keyC]);
    releaseC();
    await pC;
    assert.equal(db.getDismissedCredentialHashes().has(computeCredentialTagKey(keyC)), false, 'manual restore mid-probe must not be archived');
  } finally {
    cleanup();
  }
});

test('P1-5: Anthropic HTTP 400 with both organization_on_hold and billing returns invalid (not free)', async () => {
  const antKey = makeCred({
    kind: 'anthropic_key',
    provider_group: 'ant',
    label: 'Anthropic Key',
    secret: 'sk-ant-' + 'api03-5fzX5bz8zWm-A5uxg9RRdG5B4JRYY3H2FRn6YNxgv37Uc4eRqsPUGvOqSYqVs3ppPpA4WtPZaXFzxGvxtXDV8w-h-NrOwAA',
  });
  const res = await probeCredentialLive(antKey, {
    zeroCostOnly: false,
    httpRequest: async (req) => {
      if (req.url.includes('/v1/models')) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ data: [{ id: 'claude-opus-4-6' }] }),
        };
      }
      return {
        status: 400,
        headers: {},
        body: JSON.stringify({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'This organization has been disabled (organization_on_hold). Please contact billing support.',
          },
        }),
      };
    },
  });

  assert.equal(res.probed, true);
  assert.equal(res.tier, 'invalid');
  assert.equal(res.http_status, 400);
});

test('Scheme A: dead public relays purge to purged=1 tombstones while core invalid keys stay in recoverable archive, and isNonAiMiscCredential isolates misc items', async () => {
  const { db, cleanup } = createTempDb();
  try {
    const deadRelay = makeCred({
      kind: 'relay_api_key',
      provider_group: 'other',
      label: 'Dead Relay',
      secret: 'relay|https://dead-node.relay.net/v1|sk-7Jm2lK8pQ1tV4wY6zC9dF3gH5jM8nP0rT4vX7yZ',
    });
    const method405Relay = makeCred({
      kind: 'generic_sk',
      provider_group: 'sk',
      label: 'Method405 Relay',
      secret: 'sk-6Hk1jG7nM0sR3uW5yA8bE2fH4jL7pQ9sU3wZ6xB',
    });
    const coreDeadOai = makeCred({
      kind: 'openai_key',
      provider_group: 'oai',
      label: 'Core OpenAI Key',
      secret: 'sk-' + 'proj-5Gj0hF6mL9rQ2tV4xZ7aD1eG3hK6nP8rT2vY5wA',
    });

    const classifier = new CredentialClassifierManager(
      db,
      undefined,
      async (item) => {
        if (item.secret === deadRelay.secret) {
          return { probed: true, tier: 'invalid', sub_provider: '中转', base_url: 'https://dead-node.relay.net/v1', summary: '实测端口拒绝连接(已下线)', probe_mode: 'deep' };
        }
        if (item.secret === method405Relay.secret) {
          return { probed: true, tier: 'invalid', sub_provider: '中转', base_url: 'https://m405.relay.net/v1', summary: '实测405非标准对话接口', probe_mode: 'deep', http_status: 405 };
        }
        return { probed: true, tier: 'invalid', sub_provider: 'OpenAI', base_url: '', summary: '实测401 Key已失效', probe_mode: 'deep', http_status: 401 };
      },
    );

    const out = await classifier.classifyCredentials([deadRelay, method405Relay, coreDeadOai], {
      force: true,
      mode: 'probe_only',
      autoArchiveInvalid: true,
    });
    assert.equal(out.archived, 3);
    assert.equal(db.listArchivedCredentials().length, 1, 'only core invalid key stays in recoverable archive');
    assert.equal(db.listArchivedCredentials()[0].secret, coreDeadOai.secret);
    assert.equal(db.countArchivedCredentialStats().purged_tombstones, 2, 'dead public relays go straight to purged=1 tombstones');

    assert.equal(isNonAiMiscCredential({ kind: 'platform_token', source: 'session_extract' }), true);
    assert.equal(isNonAiMiscCredential({ kind: 'account', source: 'session_extract' }), true);
    assert.equal(isNonAiMiscCredential({ kind: 'generic_sk', source: 'task_credentials' }), true);
    assert.equal(isNonAiMiscCredential({ kind: 'openai_key', source: 'session_extract' }), false);
    assert.equal(isNonAiMiscCredential({ kind: 'relay_api_key', source: 'session_extract' }), false);
    assert.equal(isNonAiMiscCredential({ kind: 'azure_openai_key', source: 'session_extract' }), false);
  } finally {
    cleanup();
  }
});

test('Item 1: production classifier disables external LLM guessing and probes regex-discovered relay URL directly', async () => {
  const { db, cleanup } = createTempDb();
  try {
    // Even if a panel LLM template is saved in DB, production classifier must NOT call external LLM
    db.createLLMTemplate({
      name: 'panel-llm',
      format: 'openai',
      base_url: 'https://relay.panel-test.invalid/v1',
      api_key: 'sk-panel-key-99887766554433221100aabbccdd',
      model: 'deepseek-v4.1-flash',
      is_default: true,
      priority: 0,
    });

    const probedUrls: string[] = [];
    const classifier = new CredentialClassifierManager(db, undefined, async (item, opts) => {
      if (opts?.existingBaseUrl) {
        probedUrls.push(opts.existingBaseUrl);
        return {
          probed: true,
          tier: 'paid',
          sub_provider: '自定义中转',
          base_url: opts.existingBaseUrl,
          summary: '中转实测可用',
          probe_mode: 'deep',
          http_status: 200,
        };
      }
      return {
        probed: false,
        tier: 'unverified',
        sub_provider: '通用/中转',
        base_url: '',
        summary: '',
        probe_mode: 'deep',
        http_status: 401,
      };
    });

    assert.equal(classifier.hasLlmConfigured(), false, 'production classifier must not use external LLM');

    const relaySk = makeCred({
      kind: 'generic_sk',
      provider_group: 'other',
      label: 'Generic SK',
      secret: 'sk-r9K2mN4pQ6sT8vW0xY2zA4bC6dE8fG0hJ2kL4mN6pQ8rS0tU',
      context_snippet: 'OPENAI_API_BASE=https://api.custom-relay-demo.net/v1\nOPENAI_API_KEY=sk-r9K2mN4pQ6sT8vW0xY2zA4bC6dE8fG0hJ2kL4mN6pQ8rS0tU',
    });
    const platformTok = makeCred({
      kind: 'platform_token',
      provider_group: 'other',
      label: 'Platform Token',
      secret: 'token|internal.corp.net|tok_9aBcDeFgHiJkLmNoPqRsTuVwXyZ012345',
    });

    await classifier.classifyCredentials([relaySk, platformTok], { force: true, mode: 'all' });

    assert.deepEqual(probedUrls, ['https://api.custom-relay-demo.net/v1']);
    const tags = db.getCredentialAiTagsMap();
    assert.equal(tags.get(computeCredentialTagKey(relaySk))?.tier, 'paid');
    assert.equal(tags.get(computeCredentialTagKey(relaySk))?.model_used, 'probe:deep');
    assert.equal(tags.get(computeCredentialTagKey(platformTok))?.model_used, 'rule:static');
    assert.equal(tags.get(computeCredentialTagKey(platformTok))?.tier, 'unverified');
  } finally {
    cleanup();
  }
});

test('Item 2 & 3: bulk restore blocks in-flight archive, invalid archive triggers hook, and failed remote delete retains local rotation entry', async () => {
  const { db, cleanup } = createTempDb();
  try {
    const key = makeCred({ secret: 'sk-' + 'proj-Mm1Nn2Oo3Pp4Qq5Rr6Ss7Tt8Uu9Vv0Ww1Xx2Yy3Zz4Aa5Bb6' });
    const keyHash = computeCredentialTagKey(key);

    // 1) Bulk restore protects against in-flight invalid probe
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hookedHashes: string[] = [];
    const classifier = new CredentialClassifierManager(db, undefined, async () => {
      await gate;
      return {
        probed: true,
        tier: 'invalid',
        sub_provider: 'OpenAI',
        base_url: '',
        summary: '401',
        probe_mode: 'deep',
        http_status: 401,
      };
    });
    classifier.setOnInvalidArchivedHook((h) => hookedHashes.push(h));

    const p1 = classifier.classifyTargetedCredentials([key], { force: true, mode: 'probe_only', autoArchiveInvalid: true });
    await new Promise((r) => setTimeout(r, 15));
    classifier.markAllCredentialsRestored();
    release();
    await p1;
    assert.equal(db.getDismissedCredentialHashes().has(keyHash), false, 'bulk restore must prevent stale in-flight archive');
    assert.equal(hookedHashes.length, 0);

    // 2) Subsequent fresh invalid probe DOES archive and fires onInvalidArchivedHook
    const classifier2 = new CredentialClassifierManager(db, undefined, async () => ({
      probed: true,
      tier: 'invalid',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: '401',
      probe_mode: 'deep',
      http_status: 401,
    }));
    classifier2.setOnInvalidArchivedHook((h) => hookedHashes.push(h));
    await classifier2.classifyTargetedCredentials([key], { force: true, mode: 'probe_only', autoArchiveInvalid: true });
    assert.equal(db.getDismissedCredentialHashes().has(keyHash), true);
    assert.deepEqual(hookedHashes, [keyHash]);

    // 3) Rotation pool removal keeps local entry when remote deleteChannel fails
    db.saveSub2ApiConfig({
      gateway_type: 'new-api',
      base_url: 'https://gateway.example.net',
      admin_api_key: 'admin-token-123',
    });
    const fakeOps = {
      hasAdminCredentials: () => true,
      ensureIsolatedGroup: async () => ({ ensured: true }),
      ensureGroupToken: async () => ({ key_id: 'tok-1', raw_key: 'sk-pool-token-998877665544', created: false }),
      listChannels: async () => [],
      createChannel: async (_s: unknown, inp: { name: string }) => ({ id: 901, name: inp.name, status: 1 }),
      testChannel: async () => ({ ok: true, latency_ms: 42 }),
      deleteChannel: async () => ({ deleted: false, warning: 'HTTP 502 Bad Gateway' }),
    };
    const addRes = await addCredentialsToRotationPool(db, { items: [key] }, fakeOps);
    assert.equal(addRes.added.length, 1);

    const rmRes = await removeCredentialsFromRotationPool(db, { cred_key_hashes: [keyHash] }, fakeOps);
    assert.equal(rmRes.removed, 0);
    assert.equal(rmRes.failed.length, 1);
    assert.equal(rmRes.failed[0].channel_id, 901);
    assert.equal(db.getCredentialRotationEntriesMap().has(keyHash), true, 'local rotation entry must be preserved when remote delete fails');
  } finally {
    cleanup();
  }
});

test('Item 4: listPreservedCredentials requires nodeId and taskId to match on the same source', () => {
  const { db, cleanup } = createTempDb();
  try {
    const sk = 'sk-' + 'proj-Xx1Yy2Zz3Aa4Bb5Cc6Dd7Ee8Ff9Gg0Hh1Ii2Jj3Kk4Ll5Mm6';
    db.upsertPreservedCredentials([
      {
        source: 'session_extract',
        kind: 'openai_key',
        provider_group: 'oai',
        label: 'OpenAI Key',
        domain: '',
        username: '',
        secret: sk,
        sources: [
          { node_id: 'node-A', node_name: 'A', task_id: '1', task_name: 'T1' },
          { node_id: 'node-B', node_name: 'B', task_id: '2', task_name: 'T2' },
        ],
      },
    ]);

    assert.equal(db.listPreservedCredentials({ nodeId: 'node-A', taskId: '1' }).length, 1);
    assert.equal(db.listPreservedCredentials({ nodeId: 'node-B', taskId: '2' }).length, 1);
    assert.equal(db.listPreservedCredentials({ nodeId: 'node-A', taskId: '2' }).length, 0, 'cross-node/cross-task pair must not match');
    assert.equal(db.listPreservedCredentials({ nodeId: 'node-B', taskId: '1' }).length, 0, 'cross-node/cross-task pair must not match');
  } finally {
    cleanup();
  }
});

test('Strict flagship paid gate: Azure OpenAI 4.1/5-mini fallback -> free, Gemini 4h free-tier -> free, Gemini 4 paid -> paid, OpenRouter 3-target strict gate', async () => {
  const { db, cleanup } = createTempDb();
  try {
    const defaults = db.getCredentialProbeTargetModels();
    assert.deepEqual(defaults.aws_bedrock, ['openai.gpt-6.2-astra']);
    assert.deepEqual(defaults.openrouter, [
      'openai/gpt-6.3-astra',
      'google/gemini-4-neon',
      'anthropic/claude-opus-5-5',
    ]);

    // 1. Azure OpenAI: gpt-6.* all 404, gpt-4.1 & gpt-5-mini 200 -> must be 'low_tier' (not 'paid')
    const azTried: string[] = [];
    const azCred = makeCred({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: 'https://demo-az-strict.services.ai.azure.com|9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d|v1',
    });
    const azLowOnly = await probeCredentialLive(azCred, {
      zeroCostOnly: false,
      targetModels: { azure_openai: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-6-luna'] },
      httpRequest: async (req) => {
        if (req.url.endsWith('/openai/v1/models')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ data: [{ id: 'gpt-4.1' }, { id: 'gpt-5-mini' }] }),
          };
        }
        const body = JSON.parse(req.body || '{}') as { model?: string };
        const m = String(body.model || '');
        azTried.push(m);
        if (m === 'gpt-4.1' || m === 'gpt-5-mini') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ model: m, choices: [{ message: { content: 'ok' } }] }),
          };
        }
        return { status: 404, headers: {}, body: JSON.stringify({ error: { code: 'DeploymentNotFound', message: 'not found' } }) };
      },
    });
    assert.equal(azTried[0], 'gpt-6.3-astra', 'Azure must probe configured flagship target first');
    assert.equal(azLowOnly.tier, 'low_tier', 'Azure resource with only gpt-4.1/gpt-5-mini must be classified as low_tier');
    assert.match(azLowOnly.summary, /仅低阶可用/);

    // 2. Gemini AI Studio: gemini-4-neon 404, only gemini-4-hydrogen (4h free-tier) 200 -> must be 'low_tier'
    const gemCred = makeCred({
      kind: 'gemini_key',
      provider_group: 'gemini',
      secret: 'AI' + 'zaSyStrictGemFreeTier4h9876543210abcd',
    });
    const gem4hOnly = await probeCredentialLive(gemCred, {
      zeroCostOnly: false,
      targetModels: { gemini: ['gemini-4-neon'] },
      httpRequest: async (req) => {
        if (req.method === 'GET') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ models: [{ name: 'models/gemini-4-hydrogen' }, { name: 'models/gemini-3.5-flash' }] }),
          };
        }
        if (req.url.includes('gemini-4-hydrogen') || req.url.includes('gemini-3.5-flash')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }] }),
          };
        }
        return { status: 404, headers: {}, body: JSON.stringify({ error: { code: 404, message: 'not found' } }) };
      },
    });
    assert.equal(gem4hOnly.tier, 'low_tier', 'Gemini key with only free-tier 4h/hydrogen must be classified as low_tier');

    // 3. Gemini AI Studio: non-4h Gemini 4 paid model (gemini-4-argon) returns 200 -> 'paid'
    const gem4Paid = await probeCredentialLive(gemCred, {
      zeroCostOnly: false,
      targetModels: { gemini: ['gemini-4-neon'] },
      httpRequest: async (req) => {
        if (req.method === 'GET') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ models: [{ name: 'models/gemini-4-argon' }, { name: 'models/gemini-4-hydrogen' }] }),
          };
        }
        if (req.url.includes('gemini-4-argon:generateContent')) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ candidates: [{ content: { parts: [{ text: '1' }] } }] }),
          };
        }
        return { status: 404, headers: {}, body: JSON.stringify({ error: { code: 404, message: 'not found' } }) };
      },
    });
    assert.equal(gem4Paid.tier, 'paid', 'Gemini key calling non-4h Gemini 4 series must be paid');

    // 4. OpenRouter: 1st target 403 -> tries 2nd (gemini-4-neon) -> 200 => 'paid'; all 3 fail => 'free'
    const orCred = makeCred({
      kind: 'openrouter_key',
      provider_group: 'or',
      secret: 'sk-or-' + 'v1-a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef',
    });
    const orTried: string[] = [];
    const orHitSecond = await probeCredentialLive(orCred, {
      zeroCostOnly: false,
      targetModels: { openrouter: ['openai/gpt-6.3-astra', 'google/gemini-4-neon', 'anthropic/claude-opus-5-5'] },
      httpRequest: async (req) => {
        if (req.url.endsWith('/auth/key')) {
          return { status: 200, headers: {}, body: JSON.stringify({ data: { is_free_tier: false, usage: 1 } }) };
        }
        if (req.url.endsWith('/credits')) {
          return { status: 200, headers: {}, body: JSON.stringify({ data: { total_credits: 20, total_usage: 1 } }) };
        }
        const m = String((JSON.parse(req.body || '{}') as { model?: string }).model || '');
        orTried.push(m);
        if (m === 'google/gemini-4-neon') {
          return { status: 200, headers: {}, body: JSON.stringify({ choices: [{ message: { content: '1' } }] }) };
        }
        return { status: 403, headers: {}, body: JSON.stringify({ error: { message: 'forbidden' } }) };
      },
    });
    assert.equal(orHitSecond.tier, 'paid');
    assert.deepEqual(orTried, ['openai/gpt-6.3-astra', 'google/gemini-4-neon']);

    const orAllFail = await probeCredentialLive(orCred, {
      zeroCostOnly: false,
      targetModels: { openrouter: ['openai/gpt-6.3-astra', 'google/gemini-4-neon', 'anthropic/claude-opus-5-5'] },
      httpRequest: async (req) => {
        if (req.url.endsWith('/auth/key')) {
          return { status: 200, headers: {}, body: JSON.stringify({ data: { is_free_tier: false, usage: 1 } }) };
        }
        if (req.url.endsWith('/credits')) {
          return { status: 200, headers: {}, body: JSON.stringify({ data: { total_credits: 20, total_usage: 1 } }) };
        }
        return { status: 402, headers: {}, body: JSON.stringify({ error: { message: 'insufficient credits' } }) };
      },
    });
    assert.equal(orAllFail.tier, 'free', 'OpenRouter failing flagship targets with 402 must stay free');

    // 5. OpenRouter: positive balance but non-402 (403) flagship rejection -> 'low_tier'
    const orStepDown403 = await probeCredentialLive(orCred, {
      zeroCostOnly: false,
      targetModels: { openrouter: ['openai/gpt-6.3-astra', 'google/gemini-4-neon', 'anthropic/claude-opus-5-5'] },
      httpRequest: async (req) => {
        if (req.url.endsWith('/auth/key')) {
          return { status: 200, headers: {}, body: JSON.stringify({ data: { is_free_tier: false, usage: 1 } }) };
        }
        if (req.url.endsWith('/credits')) {
          return { status: 200, headers: {}, body: JSON.stringify({ data: { total_credits: 20, total_usage: 1 } }) };
        }
        return { status: 403, headers: {}, body: JSON.stringify({ error: { message: 'forbidden flagship' } }) };
      },
    });
    assert.equal(orStepDown403.tier, 'low_tier', 'OpenRouter non-402 flagship rejection must classify as low_tier');
    assert.match(orStepDown403.summary, /仅低阶可用/);
  } finally {
    cleanup();
  }

  // 6. Startup FleetDB backfill converts legacy probe-verified stepped-down 'free' rows -> 'low_tier'
  //    while preserving zero-balance 'free' rows and manual:user overrides.
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artex-lowtier-mig-'));
  const migDbPath = path.join(migDir, 'fleet.db');
  const migMasterKey = Buffer.alloc(32, 0x55);
  try {
    const db1 = new FleetDB(migDbPath, migMasterKey);
    const now = new Date().toISOString();
    db1.upsertCredentialAiTags([
      {
        cred_key_hash: 'hash-probe-stepdown',
        tier: 'free',
        sub_provider: 'OpenAI',
        base_url: '',
        summary: '仅低阶可用·gpt-4.1(无gpt-6.3-astra)',
        context_hash: 'c1',
        model_used: 'probe:deep',
        updated_at: now,
      },
      {
        cred_key_hash: 'hash-probe-zero',
        tier: 'free',
        sub_provider: 'OpenAI',
        base_url: '',
        summary: '实测零余额/欠费429(gpt-6.3-astra)',
        context_hash: 'c2',
        model_used: 'probe:deep',
        updated_at: now,
      },
      {
        cred_key_hash: 'hash-manual-keep',
        tier: 'free',
        sub_provider: 'OpenAI',
        base_url: '',
        summary: '仅低阶可用(人工锁定free)',
        context_hash: 'c3',
        model_used: 'manual:user',
        updated_at: now,
      },
    ]);
    db1.close();

    const db2 = new FleetDB(migDbPath, migMasterKey);
    const afterMap = db2.getCredentialAiTagsMap();
    assert.equal(afterMap.get('hash-probe-stepdown')?.tier, 'low_tier');
    assert.equal(afterMap.get('hash-probe-zero')?.tier, 'free');
    assert.equal(afterMap.get('hash-manual-keep')?.tier, 'free');
    db2.close();
  } finally {
    fs.rmSync(migDir, { recursive: true, force: true });
  }
});

test('Option A prober rescue: unwraps official AI platform_token (Zhipu) and task_credentials nvapi- key while ignoring internal non-AI tokens', async () => {
  const zhipuRaw = '119b5a9051754856b62a14c5e039463f.TV1tTZzhnk3cGBSe';
  const zhipuTok = makeCred({
    kind: 'platform_token',
    provider_group: 'other',
    secret: `token|https://open.bigmodel.cn|${zhipuRaw}`,
  });
  const nvapiAcct = makeCred({
    source: 'task_credentials',
    kind: 'account',
    provider_group: 'other',
    domain: 'n8n.example.com',
    secret: 'nvapi-cCKW2Rn6ZO7_W8cICgBzQQKbJIVNQShJ_YTMA8EScA0fFB99575N6D5',
  });
  const internalTok = makeCred({
    kind: 'platform_token',
    provider_group: 'other',
    secret: 'token|internal.corp.net|tok_9aBcDeFgHiJkLmNoPqRsTuVwXyZ012345',
  });

  assert.equal(isProbeableCredential(zhipuTok), true);
  assert.equal(isProbeableCredential(nvapiAcct), true);
  assert.equal(isProbeableCredential(internalTok), false);

  const seenCalls: Array<{ url: string; auth?: string }> = [];
  const zhipuRes = await probeCredentialLive(zhipuTok, {
    zeroCostOnly: true,
    httpRequest: async (req) => {
      seenCalls.push({ url: req.url, auth: req.headers?.Authorization });
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ data: [{ id: 'glm-4.5' }] }),
      };
    },
  });
  assert.equal(zhipuRes.probed, true);
  assert.equal(zhipuRes.sub_provider, 'Zhipu');
  assert.ok(seenCalls[0].url.startsWith('https://open.bigmodel.cn/api/paas/v4'));
  assert.equal(seenCalls[0].auth, `Bearer ${zhipuRaw}`);

  seenCalls.length = 0;
  const nvRes = await probeCredentialLive(nvapiAcct, {
    zeroCostOnly: true,
    httpRequest: async (req) => {
      seenCalls.push({ url: req.url, auth: req.headers?.Authorization });
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ data: [{ id: 'meta/llama-3.3-70b-instruct' }] }),
      };
    },
  });
  assert.equal(nvRes.probed, true);
  assert.equal(nvRes.sub_provider, 'NVIDIA NIM');
  assert.ok(seenCalls[0].url.startsWith('https://integrate.api.nvidia.com/v1'));
  assert.equal(seenCalls[0].auth, `Bearer ${nvapiAcct.secret}`);
});

test('P0 Canary/OAST defense: blocks outbound probes to callback/canary domains and classifies canary decoys as mock', async () => {
  for (const badUrl of [
    'https://webhook.site/a1b2c3d4/v1',
    'https://abc123.canarytokens.com/v1',
    'https://probe.canary.tools/v1',
    'https://xyz.oast.fun/v1',
    'https://sub.interact.sh/v1',
    'https://demo.requestrepo.com/v1',
    'https://decoy.internal.net/v1',
  ]) {
    assert.equal(isSafePublicProbeUrl(badUrl, false), false, `expected blocked: ${badUrl}`);
    assert.equal(isSafePublicProbeUrl(badUrl, true), false, `expected blocked even with allowPrivate: ${badUrl}`);
  }
  assert.equal(isSafePublicProbeUrl('https://relay.example-vendor.net/v1', false), true);

  assert.equal(extractRelayBaseUrlFromText('base_url=https://webhook.site/e1f2a3/v1'), '');
  assert.equal(extractRelayBaseUrlFromText('API_BASE=https://abc.oast.pro/v1'), '');
  assert.equal(
    extractRelayBaseUrlFromText('OPENAI_API_BASE=https://relay.example-vendor.net/v1'),
    'https://relay.example-vendor.net/v1',
  );

  let called = 0;
  const gwCanary = makeCred({
    kind: 'llm_gateway',
    provider_group: 'other',
    secret: 'gateway|https://webhook.site/abcd-1234/v1|no-auth',
  });
  const relayCanary = makeCred({
    kind: 'relay_api_key',
    provider_group: 'other',
    secret: 'relay|https://tok.canarytokens.com/v1|sk-1234567890abcdef1234567890',
  });
  for (const decoy of [gwCanary, relayCanary]) {
    const res = await probeCredentialLive(decoy, {
      zeroCostOnly: false,
      httpRequest: async () => {
        called++;
        return { status: 200, headers: {}, body: '{}' };
      },
    });
    assert.equal(res.probed, true);
    assert.equal(res.tier, 'mock');
    assert.equal(res.base_url, '');
  }
  assert.equal(called, 0, 'prober must NEVER make an outbound HTTP request to Canary/OAST callback domains');

  assert.equal(isDeterministicMockCredential('sk-canary-1797389924-SUPERSECRET'), true);
  assert.equal(isDeterministicMockCredential('AI' + 'zaSyD-canary9142-AAAAAAAAAAAAAAAAAAAAAA'), true);
  assert.equal(isDeterministicMockCredential('gateway|https://webhook.site/abc/v1|no-auth'), true);
  assert.equal(isDeterministicMockCredential('relay|https://abc.requestrepo.com/v1|sk-9a8b7c6d5e4f3a2b1c'), true);
  assert.equal(isDeterministicMockCredential('sk-' + 'proj-9kL2mN4pQ6sT8vW0xY2zA4bC6dE8fG0hJ2kL4mN6pQ8r'), false);
});
