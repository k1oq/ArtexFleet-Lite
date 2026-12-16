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
import { createApiApp } from '../routes.js';
import { TunnelManager } from '../tunnel.js';

async function listen(server: http.Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

test('archived pool re-probe refreshes live ai_tags, supports recoverable vs all filter, and revives paid keys back to active pool', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-archived-reprobe-'));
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

  const keyRevived = 'sk-proj-' + 'k9Qm7xR2pL4vN8wT5cB1yH6jD3fA0zE9gU2mW4nP8qK';
  const keyStillInvalid = 'sk-proj-' + 'w4Tn8rV6mK2bQ9yL7xC3pF5hD1jS0zE8aR4vG6uM9nB';
  const keyActiveOnly = 'sk-proj-' + 'p7Hx3cL9wQ5vM2nK8tR4yB6jF1dS0zG9eA3uW7mC5qN';

  const probedSecrets: string[] = [];
  const credentialClassifier = new CredentialClassifierManager(db, undefined, async (item) => {
    probedSecrets.push(item.secret);
    if (item.secret === keyRevived) {
      return {
        probed: true,
        probe_mode: 'deep',
        tier: 'paid',
        sub_provider: 'OpenAI',
        base_url: 'https://api.openai.com/v1',
        summary: '实测付费可用(已充值恢复)',
        models_sample: ['gpt-4o', 'gpt-4.1-mini'],
      };
    }
    if (item.secret === keyStillInvalid) {
      return {
        probed: true,
        probe_mode: 'deep',
        tier: 'invalid',
        sub_provider: 'OpenAI',
        base_url: 'https://api.openai.com/v1',
        summary: '401 Key已吊销',
      };
    }
    return {
      probed: true,
      probe_mode: 'deep',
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
    tunnels.closeAll();
    panel.closeAllConnections();
    await new Promise<void>((r) => panel.close(() => r()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Seed 3 manual credentials so they appear in active pool before archiving
  db.upsertManualCredentials([
    {
      secret: keyRevived,
      kind: 'openai_key',
      label: 'OpenAI Recharged Key',
      domain: 'alpha.example.org',
      sources: [{ node_id: 'node-1', node_name: 'worker-1', task_id: 't1' }],
    },
    {
      secret: keyStillInvalid,
      kind: 'openai_key',
      label: 'OpenAI Dead Key',
      domain: 'beta.example.org',
      sources: [{ node_id: 'node-1', node_name: 'worker-1', task_id: 't2' }],
    },
    {
      secret: keyActiveOnly,
      kind: 'openai_key',
      label: 'OpenAI Active Key',
      domain: 'gamma.example.org',
      sources: [{ node_id: 'node-1', node_name: 'worker-1', task_id: 't3' }],
    },
  ]);

  // Archive keyRevived (with frozen old 'free' snapshot) and keyStillInvalid (with frozen old 'invalid' snapshot)
  db.dismissCredentials([
    {
      secret: keyRevived,
      kind: 'openai_key',
      label: 'OpenAI Recharged Key',
      domain: 'alpha.example.org',
      ai_tag: {
        tier: 'free',
        sub_provider: 'OpenAI',
        base_url: '',
        summary: '旧快照: 零余额429',
        model_used: 'probe',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      sources: [{ node_id: 'node-1', node_name: 'worker-1', task_id: 't1' }],
    },
    {
      secret: keyStillInvalid,
      kind: 'openai_key',
      label: 'OpenAI Dead Key',
      domain: 'beta.example.org',
      ai_tag: {
        tier: 'invalid',
        sub_provider: 'OpenAI',
        base_url: '',
        summary: '旧快照: 401失效',
        model_used: 'probe',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      sources: [{ node_id: 'node-1', node_name: 'worker-1', task_id: 't2' }],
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

  // 1) Default active re-probe MUST NOT touch archived keys
  probedSecrets.length = 0;
  const activeRes = await fetch(`${panelUrl}/api/sessions/credentials/ai-classify`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ force: true, mode: 'probe_only', sync: true }),
  });
  assert.equal(activeRes.status, 200);
  assert.deepEqual(probedSecrets, [keyActiveOnly]);

  // 2) Archived recoverable re-probe probes ONLY non-invalid archived key (keyRevived), skipping keyStillInvalid
  probedSecrets.length = 0;
  const archRecRes = await fetch(`${panelUrl}/api/sessions/credentials/ai-classify`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      scope: 'archived',
      archived_filter: 'recoverable',
      force: true,
      mode: 'probe_only',
      sync: true,
    }),
  });
  assert.equal(archRecRes.status, 200);
  const archRecBody = (await archRecRes.json()) as { ok: boolean; revived_paid_count: number };
  assert.equal(archRecBody.ok, true);
  assert.equal(archRecBody.revived_paid_count, 1);
  assert.deepEqual(probedSecrets, [keyRevived]);

  // 3) GET /api/sessions/credentials/archived MUST return the fresh live 'paid' ai_tag, overriding old frozen 'free' snapshot
  const archListRes = await fetch(`${panelUrl}/api/sessions/credentials/archived`, { headers });
  assert.equal(archListRes.status, 200);
  const archListBody = (await archListRes.json()) as {
    items: Array<{ secret: string; ai_tag?: { tier: string; summary: string } }>;
  };
  const revivedInArchive = archListBody.items.find((x) => x.secret === keyRevived);
  assert.ok(revivedInArchive);
  assert.equal(revivedInArchive.ai_tag?.tier, 'paid');
  assert.match(revivedInArchive.ai_tag?.summary || '', /已充值恢复/);

  // 4) Archived full re-probe ('all') probes BOTH keyRevived and keyStillInvalid
  probedSecrets.length = 0;
  const archAllRes = await fetch(`${panelUrl}/api/sessions/credentials/ai-classify`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      scope: 'archived',
      archived_filter: 'all',
      force: true,
      mode: 'probe_only',
      sync: true,
    }),
  });
  assert.equal(archAllRes.status, 200);
  assert.deepEqual(probedSecrets.slice().sort(), [keyRevived, keyStillInvalid].sort());

  // 5) Revive ONLY the paid key back to active pool; keyStillInvalid remains archived
  const reviveRes = await fetch(`${panelUrl}/api/sessions/credentials/restore-dismissed`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      items: [{ secret: keyRevived, domain: 'alpha.example.org', username: '' }],
    }),
  });
  assert.equal(reviveRes.status, 200);
  const reviveBody = (await reviveRes.json()) as { ok: boolean; restored: number };
  assert.equal(reviveBody.restored, 1);

  const afterArchRes = await fetch(`${panelUrl}/api/sessions/credentials/archived`, { headers });
  const afterArchBody = (await afterArchRes.json()) as { items: Array<{ secret: string }> };
  assert.deepEqual(
    afterArchBody.items.map((x) => x.secret),
    [keyStillInvalid],
  );
});
