import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import { loadConfig } from '../config.js';
import { CredentialClassifierManager } from '../credential-classifier.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { computeCredentialTagKey } from '../phase3.js';
import { createApiApp } from '../routes.js';
import { TunnelManager } from '../tunnel.js';
import type { AggregatedCredentialItem } from '../types.js';

async function listen(server: http.Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

function makeItem(secret: string, domain = 'pool.example.com'): AggregatedCredentialItem {
  return {
    id: computeCredentialTagKey({ secret }),
    source: 'session_extract',
    kind: 'openai_key',
    provider_group: 'oai',
    label: `OpenAI Key ${secret.slice(-4)}`,
    domain,
    username: '',
    secret,
    note: '',
    sources: [{ node_id: 'node-1', node_name: 'worker-1', task_id: 't1' }],
  };
}

test('targeted re-probe supports single item, multi-item group, zeroCostOnly inheritance, archived invalid revival, and concurrency isolation', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-targeted-reprobe-'));
  const masterKey = randomBytes(32);
  const db = new FleetDB(':memory:', masterKey);

  const adminPassword = randomBytes(16).toString('hex');
  const config = {
    ...loadConfig(),
    dataDir: tmpDir,
    attachmentsDir: path.join(tmpDir, 'attachments'),
    backupsDir: path.join(tmpDir, 'backups'),
    adminPassword,
  };
  fs.mkdirSync(config.attachmentsDir, { recursive: true });

  const keyA = 'sk-proj-' + 'aA11bB22cC33dD44eE55fF66gG77hH88iI99jJ00kK11';
  const keyB = 'sk-proj-' + 'bB22cC33dD44eE55fF66gG77hH88iI99jJ00kK11lL22';
  const keyC = 'sk-proj-' + 'cC33dD44eE55fF66gG77hH88iI99jJ00kK11lL22mM33';
  const keyBulkSlow = 'sk-proj-' + 'dD44eE55fF66gG77hH88iI99jJ00kK11lL22mM33nN44';
  const keyArchivedInvalid = 'sk-proj-' + 'eE55fF66gG77hH88iI99jJ00kK11lL22mM33nN44oO55';

  const probeCalls: Array<{ secret: string; zeroCostOnly: boolean }> = [];
  let keyATurnRevoked = false;
  let releaseBulkProbe: () => void = () => {};
  let bulkProbeStartedResolve: () => void = () => {};
  const bulkProbeStarted = new Promise<void>((resolve) => {
    bulkProbeStartedResolve = resolve;
  });

  const credentialClassifier = new CredentialClassifierManager(db, undefined, async (item, opts) => {
    probeCalls.push({ secret: item.secret, zeroCostOnly: Boolean(opts?.zeroCostOnly) });

    if (item.secret === keyBulkSlow) {
      bulkProbeStartedResolve();
      await new Promise<void>((resolve) => {
        releaseBulkProbe = resolve;
      });
      return {
        probed: true,
        probe_mode: opts?.zeroCostOnly ? 'zero_cost' : 'deep',
        tier: 'paid',
        sub_provider: 'OpenAI',
        base_url: 'https://api.openai.com/v1',
        summary: '慢速全量完成',
      };
    }

    if (item.secret === keyA) {
      return keyATurnRevoked
        ? {
            probed: true,
            probe_mode: opts?.zeroCostOnly ? 'zero_cost' : 'deep',
            tier: 'invalid',
            sub_provider: 'OpenAI',
            base_url: 'https://api.openai.com/v1',
            summary: '401 Key已吊销',
          }
        : {
            probed: true,
            probe_mode: opts?.zeroCostOnly ? 'zero_cost' : 'deep',
            tier: 'paid',
            sub_provider: 'OpenAI',
            base_url: 'https://api.openai.com/v1',
            summary: '实测付费可用',
          };
    }

    if (item.secret === keyB) {
      return {
        probed: true,
        probe_mode: opts?.zeroCostOnly ? 'zero_cost' : 'deep',
        tier: 'free',
        sub_provider: 'OpenAI',
        base_url: 'https://api.openai.com/v1',
        summary: '实测零余额受限429',
      };
    }

    if (item.secret === keyArchivedInvalid) {
      return {
        probed: true,
        probe_mode: opts?.zeroCostOnly ? 'zero_cost' : 'deep',
        tier: 'paid',
        sub_provider: 'OpenAI',
        base_url: 'https://api.openai.com/v1',
        summary: '重测已恢复付费可用',
      };
    }

    return {
      probed: true,
      probe_mode: opts?.zeroCostOnly ? 'zero_cost' : 'deep',
      tier: 'paid',
      sub_provider: 'OpenAI',
      base_url: 'https://api.openai.com/v1',
      summary: '实测付费可用',
    };
  });

  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const panel = http.createServer(
    createApiApp({
      config,
      db,
      masterKey,
      tunnels,
      artexClient,
      orchestrator,
      credentialClassifier,
    }),
  );
  const panelUrl = await listen(panel);

  t.after(async () => {
    releaseBulkProbe();
    tunnels.closeAll();
    panel.closeAllConnections();
    await new Promise<void>((r) => panel.close(() => r()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  db.upsertManualCredentials([
    { secret: keyA, kind: 'openai_key', label: 'Key A', domain: 'a.example.com', sources: [{ node_id: 'n1', node_name: 'worker-1', task_id: '1' }] },
    { secret: keyB, kind: 'openai_key', label: 'Key B', domain: 'b.example.com', sources: [{ node_id: 'n1', node_name: 'worker-1', task_id: '1' }] },
    { secret: keyC, kind: 'openai_key', label: 'Key C', domain: 'c.example.com', sources: [{ node_id: 'n1', node_name: 'worker-1', task_id: '1' }] },
    { secret: keyArchivedInvalid, kind: 'openai_key', label: 'Archived Invalid', domain: 'arch.example.com', sources: [{ node_id: 'n1', node_name: 'worker-1', task_id: '2' }] },
  ]);

  db.dismissCredentials([
    {
      secret: keyArchivedInvalid,
      kind: 'openai_key',
      label: 'Archived Invalid',
      domain: 'arch.example.com',
      ai_tag: {
        tier: 'invalid',
        sub_provider: 'OpenAI',
        base_url: '',
        summary: '旧快照: 401失效',
        model_used: 'probe',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      sources: [{ node_id: 'n1', node_name: 'worker-1', task_id: '2' }],
    },
  ]);

  // Pre-seed keyA as 'paid' so we verify targeted re-probe forces fresh verification
  db.upsertCredentialAiTags([
    {
      cred_key_hash: computeCredentialTagKey({ secret: keyA }),
      tier: 'paid',
      sub_provider: 'OpenAI',
      base_url: 'https://api.openai.com/v1',
      summary: '旧缓存: 付费可用',
      context_hash: 'old-ctx',
      model_used: 'probe:deep',
      updated_at: '2026-12-01T00:00:00.000Z',
    },
  ]);

  const loginRes = await fetch(`${panelUrl}/api/panel-auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: adminPassword }),
  });
  assert.equal(loginRes.status, 200);
  const { token } = (await loginRes.json()) as { token: string };
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  // 1) Single-item targeted re-probe forces re-check of ONLY keyA even though it already had a cached 'paid' tag
  keyATurnRevoked = true;
  probeCalls.length = 0;
  const singleRes = await fetch(`${panelUrl}/api/sessions/credentials/ai-classify`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      items: [{ secret: keyA, domain: 'a.example.com', username: '' }],
    }),
  });
  assert.equal(singleRes.status, 200);
  const singleBody = (await singleRes.json()) as {
    ok: boolean;
    targeted: boolean;
    completed: boolean;
    started: boolean;
    probed: number;
    processed: number;
    tier_counts: Record<string, number>;
    results: Array<{ tier: string; summary: string }>;
  };
  assert.equal(singleBody.ok, true);
  assert.equal(singleBody.targeted, true);
  assert.equal(singleBody.completed, true);
  assert.equal(singleBody.started, true);
  assert.equal(singleBody.probed, 1);
  assert.equal(singleBody.processed, 1);
  assert.equal(singleBody.tier_counts.invalid, 1);
  assert.equal(singleBody.results.length, 1);
  assert.equal(singleBody.results[0].tier, 'invalid');
  assert.deepEqual(probeCalls, [{ secret: keyA, zeroCostOnly: false }]);
  // Auto-archive invalid key by default, then restore it before testing multi-item active group re-probe
  assert.equal(db.listArchivedCredentials().some((c) => c.secret === keyA), true);
  db.restoreDismissedCredentials([{ secret: keyA, domain: 'a.example.com', username: '' }]);

  // 2) Enable persistent zero_cost_only setting and verify multi-item group targeted re-probe via secrets inherits it and skips untouched keyC
  const zeroToggleRes = await fetch(`${panelUrl}/api/sessions/credentials/ai-classify`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ zero_cost_only: true }),
  });
  assert.equal(zeroToggleRes.status, 200);

  keyATurnRevoked = false;
  probeCalls.length = 0;
  const groupRes = await fetch(`${panelUrl}/api/sessions/credentials/ai-classify`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      secrets: [keyA, keyB],
    }),
  });
  assert.equal(groupRes.status, 200);
  const groupBody = (await groupRes.json()) as {
    targeted: boolean;
    processed: number;
    tier_counts: Record<string, number>;
  };
  assert.equal(groupBody.targeted, true);
  assert.equal(groupBody.processed, 2);
  assert.equal(groupBody.tier_counts.paid, 1);
  assert.equal(groupBody.tier_counts.free, 1);
  assert.deepEqual(
    probeCalls.slice().sort((x, y) => x.secret.localeCompare(y.secret)),
    [
      { secret: keyA, zeroCostOnly: true },
      { secret: keyB, zeroCostOnly: true },
    ].sort((x, y) => x.secret.localeCompare(y.secret)),
  );

  // Restore zero_cost_only back to false
  await fetch(`${panelUrl}/api/sessions/credentials/ai-classify`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ zero_cost_only: false }),
  });

  // 3) Archived targeted re-probe works even on an archived 'invalid' key (must NOT drop it)
  probeCalls.length = 0;
  const archTargetedRes = await fetch(`${panelUrl}/api/sessions/credentials/ai-classify`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      scope: 'archived',
      items: [{ secret: keyArchivedInvalid, domain: 'arch.example.com', username: '' }],
    }),
  });
  assert.equal(archTargetedRes.status, 200);
  const archTargetedBody = (await archTargetedRes.json()) as {
    targeted: boolean;
    completed: boolean;
    revived_paid_count: number;
    results: Array<{ tier: string }>;
  };
  assert.equal(archTargetedBody.targeted, true);
  assert.equal(archTargetedBody.completed, true);
  assert.equal(archTargetedBody.revived_paid_count, 1);
  assert.equal(archTargetedBody.results[0]?.tier, 'paid');
  assert.deepEqual(probeCalls, [{ secret: keyArchivedInvalid, zeroCostOnly: false }]);

  // 4) Concurrency isolation: start a slow bulk scan, verify targeted re-probe completes immediately without waiting on or clobbering bulk state
  const bulkPromise = credentialClassifier.classifyCredentials([makeItem(keyBulkSlow)], {
    force: true,
    mode: 'probe_only',
  });
  await bulkProbeStarted;
  const runningStatusBefore = credentialClassifier.getStatus();
  assert.equal(runningStatusBefore.running, true);
  assert.equal(runningStatusBefore.total, 1);
  assert.equal(runningStatusBefore.processed, 0);

  probeCalls.length = 0;
  const concurrentTargetedRes = await fetch(`${panelUrl}/api/sessions/credentials/ai-classify`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      items: [{ secret: keyC, domain: 'c.example.com', username: '' }],
    }),
  });
  assert.equal(concurrentTargetedRes.status, 200);
  const concurrentBody = (await concurrentTargetedRes.json()) as {
    targeted: boolean;
    completed: boolean;
    status: { running: boolean; total: number; processed: number };
    results: Array<{ tier: string }>;
  };
  assert.equal(concurrentBody.targeted, true);
  assert.equal(concurrentBody.completed, true);
  assert.equal(concurrentBody.results[0]?.tier, 'paid');
  // Bulk status MUST stay intact while bulk is still paused
  assert.equal(concurrentBody.status.running, true);
  assert.equal(concurrentBody.status.total, 1);
  assert.equal(concurrentBody.status.processed, 0);
  assert.deepEqual(probeCalls, [{ secret: keyC, zeroCostOnly: false }]);

  releaseBulkProbe();
  const bulkDone = await bulkPromise;
  assert.equal(bulkDone.processed, 1);
  assert.equal(credentialClassifier.getStatus().running, false);
});

test('maybeAutoClassify (60s auto-sync) does NOT re-probe already-classified credentials (paid/free/invalid/mock)', async (t) => {
  const db = new FleetDB(':memory:', randomBytes(32));
  t.after(() => db.close());
  const autoProbedSecrets: string[] = [];
  const manager = new CredentialClassifierManager(db, undefined, async (item) => {
    autoProbedSecrets.push(item.secret);
    return {
      probed: true,
      probe_mode: 'deep',
      tier: 'paid',
      sub_provider: 'OpenAI',
      base_url: 'https://api.openai.com/v1',
      summary: '首次入池实测',
    };
  });

  const paidKey = 'sk-proj-' + 'pP11qQ22rR33sS44tT55uU66vV77wW88xX99yY00zZ11';
  const freeKey = 'sk-proj-' + 'fF22gG33hH44iI55jJ66kK77lL88mM99nN00oO11pP22';
  const invalidKey = 'sk-proj-' + 'iI33jJ44kK55lL66mM77nN88oO99pP00qQ11rR22sS33';
  const mockKey = 'sk-proj-' + 'FAKE00000000000000000000000000000000000000000000000';
  const brandNewKey = 'sk-proj-' + 'nN44oO55pP66qQ77rR88sS99tT00uU11vV22wW33xX44';

  const existingItems = [
    makeItem(paidKey),
    makeItem(freeKey),
    makeItem(invalidKey),
    makeItem(mockKey),
  ];

  db.upsertCredentialAiTags([
    {
      cred_key_hash: computeCredentialTagKey({ secret: paidKey }),
      tier: 'paid',
      sub_provider: 'OpenAI',
      base_url: 'https://api.openai.com/v1',
      summary: '已验paid',
      context_hash: manager.computeContextHash(existingItems[0]),
      model_used: 'probe:deep',
      updated_at: '2026-12-10T00:00:00.000Z',
    },
    {
      cred_key_hash: computeCredentialTagKey({ secret: freeKey }),
      tier: 'free',
      sub_provider: 'OpenAI',
      base_url: 'https://api.openai.com/v1',
      summary: '已验free',
      context_hash: manager.computeContextHash(existingItems[1]),
      model_used: 'probe:deep',
      updated_at: '2026-12-10T00:00:00.000Z',
    },
    {
      cred_key_hash: computeCredentialTagKey({ secret: invalidKey }),
      tier: 'invalid',
      sub_provider: 'OpenAI',
      base_url: 'https://api.openai.com/v1',
      summary: '已验invalid',
      context_hash: manager.computeContextHash(existingItems[2]),
      model_used: 'probe:deep',
      updated_at: '2026-12-10T00:00:00.000Z',
    },
    {
      cred_key_hash: computeCredentialTagKey({ secret: mockKey }),
      tier: 'mock',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: '假Key',
      context_hash: manager.computeContextHash(existingItems[3]),
      model_used: 'rule',
      updated_at: '2026-12-10T00:00:00.000Z',
    },
  ]);

  // Calling maybeAutoClassify on already-classified items MUST fire 0 probes
  manager.maybeAutoClassify(existingItems);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(autoProbedSecrets, []);

  // Adding a brand-new key only probes that brand-new key, still skipping the existing 4
  manager.maybeAutoClassify([...existingItems, makeItem(brandNewKey)]);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(autoProbedSecrets, [brandNewKey]);
});
