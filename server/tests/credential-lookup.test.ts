import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { NodeProxyManager } from '../node-proxy.js';
import { createApiApp } from '../routes.js';
import { TunnelManager } from '../tunnel.js';

test('Full-vault credential lookup, batch Markdown table reconciliation, manual ingest, and tunnel->artex_url self-healing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-cred-lookup-'));
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  db.setCredentialAiAutoEnabled(false);

  const config: FleetConfig = {
    host: '127.0.0.1',
    port: 0,
    fleetRoot: dir,
    webDistDir: path.join(dir, 'nonexistent-dist'),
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
  fs.mkdirSync(config.attachmentsDir, { recursive: true });

  // Mock worker ARTEX HTTP server behind single-segment Nginx gate cookie `artex_gate=gate99x`
  const mockArtex = http.createServer((req, res) => {
    const cookie = req.headers.cookie || '';
    const u = req.url || '/';
    if (u.startsWith('/gate99x/')) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    if (!cookie.includes('artex_gate=gate99x')) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (u === '/api/health') {
      res.end(JSON.stringify({ ok: true, version: 'v0.3.15' }));
      return;
    }
    if (u === '/api/auth/login') {
      res.end(JSON.stringify({ token: 'jwt-ok-123' }));
      return;
    }
    if (u.startsWith('/api/stats') || u.startsWith('/api/findings/stats') || u.startsWith('/api/tokens') || u.startsWith('/api/llm/pool')) {
      res.end(JSON.stringify({}));
      return;
    }
    if (u.startsWith('/api/tasks') || u.startsWith('/api/findings') || u.startsWith('/api/intercepts/pending')) {
      res.end(JSON.stringify({ items: [] }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => mockArtex.listen(0, '127.0.0.1', () => resolve()));
  const mockArtexPort = (mockArtex.address() as { port: number }).port;

  // Create a tunnel-mode node with dead SSH port (1) + valid port-80 style artex_url gate fallback, marked `error`
  const node = db.createNode({
    name: '198.51.100.135',
    host: '127.0.0.1',
    ssh_port: 1,
    ssh_user: 'root',
    auth_type: 'password',
    ssh_password: 'unused-ssh-pass',
    access_mode: 'tunnel',
    artex_url: `http://127.0.0.1:${mockArtexPort}/gate99x`,
    artex_port: 8787,
    artex_password: 'artex-admin-pw',
    deploy_mode: 'image',
    deploy_arch: 'v03_lite',
  });
  db.updateNodeRuntime(node.id, { status: 'error', artex_initialized: true, last_error: 'SSH handshake timeout' });

  // Seed 1 active Azure composite credential + 1 active OpenAI key via archived activities
  const activeOai = 'sk-proj-' + 'F7aKacLjXBSf9k9a83XXqE1nRltHyPRxJyZX111M4zqQQ1';
  const activeAzureHex = '2ae558db9caf497fa17d8ce2d685a7a9';
  const archivedOai = 'sk-proj-' + 'JcLSFYuqvKn6lc8uHfssa1KJVKVC09sE2cIImQ8h68HtYEEh';
  const purgedSk = 'sk-PurgedOldKey99887766554433221100aabbccddeeff';
  const missingAnt = 'sk-ant-' + 'api03-BrandNewMissedKey99887766554433221100ZyXwVuTsRq';

  db.upsertTaskReport({
    node_id: node.id,
    task_id: '5',
    node_name: node.name,
    task_name: 'S6_Batch',
    task_status: 'done',
    findings_count: 2,
    markdown: [
      `OpenAI: ${activeOai}`,
      `Azure: POST https://eastus-gpt4n.openai.azure.com/openai/deployments/gpt-4o-mini/chat/completions?api-version=2024-12-01-preview -H "api-key: ${activeAzureHex}" -> HTTP 200`,
    ].join('\n'),
    fetched_at: new Date().toISOString(),
    error: '',
  });

  // Seed 1 archived credential & 1 purged tombstone
  db.dismissCredentials(
    [
      {
        secret: archivedOai,
        kind: 'openai_key',
        provider_group: 'oai',
        label: 'OpenAI API Key',
        sources: [{ node_id: node.id, node_name: node.name, task_id: '2', task_name: 'S3' }],
      },
    ],
    { purgeOnly: false },
  );
  db.dismissCredentials([purgedSk], { purgeOnly: true });

  const tunnels = new TunnelManager(db);
  const nodeProxies = new NodeProxyManager('127.0.0.1', 'cookie-secret');
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);

  const app = createApiApp({
    config,
    db,
    masterKey,
    tunnels,
    nodeProxies,
    artexClient,
    orchestrator,
  });
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const apiPort = (srv.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${apiPort}`;

  try {
    // 1. Verify tunnel->artex_url gate fallback + automatic status self-healing from 'error' -> 'running'
    await orchestrator.syncClusterQuiet([node.id]);
    const healedNode = db.getNode(node.id);
    assert.equal(healedNode?.status, 'running', 'Node status should self-heal to running when artex_url responds');
    assert.equal(healedNode?.last_error, '');

    // 2. Lookup bare 32-char Azure hex key + short prefix on 2 lines -> matches both without concatenating lines!
    const bareHexRes = await fetch(`${baseUrl}/api/sessions/credentials/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `${activeAzureHex}\nJcLSFY` }),
    }).then((r) => r.json());
    assert.equal(bareHexRes.summary.total, 2);
    assert.equal(bareHexRes.summary.active, 1);
    assert.equal(bareHexRes.summary.archived, 1);
    assert.ok(bareHexRes.entries[0].matches[0].item.secret.includes('eastus-gpt4n.openai.azure.com'));

    // 3. Batch reconciliation of a pasted multi-row Markdown summary table covering all 4 states
    const tablePaste = [
      '| 平台 | Endpoint | Key |',
      '| :--- | :--- | :--- |',
      `| OpenAI | https://api.openai.com/v1 | \`${activeOai.slice(0, 22)}\n${activeOai.slice(22)}\` |`,
      `| OpenAI | https://api.openai.com/v1 | \`${archivedOai}\` |`,
      `| Relay | https://relay.example.com | \`${purgedSk}\` |`,
      `| Anthropic | https://api.anthropic.com | \`${missingAnt}\` |`,
    ].join('\n');

    const batchRes = await fetch(`${baseUrl}/api/sessions/credentials/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: tablePaste }),
    }).then((r) => r.json());

    assert.equal(batchRes.summary.total, 4);
    assert.equal(batchRes.summary.active, 1);
    assert.equal(batchRes.summary.archived, 1);
    assert.equal(batchRes.summary.purged, 1);
    assert.equal(batchRes.summary.missing, 1);

    // 4. Manual 1-click ingest of the missing Anthropic key + a bare custom Azure key with endpoint
    const addAntRes = await fetch(`${baseUrl}/api/sessions/credentials/manual-add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: missingAnt }),
    }).then((r) => r.json());
    assert.equal(addAntRes.ok, true);

    const newAzureHex = '99887766554433221100aabbccddeeff';
    const addAzRes = await fetch(`${baseUrl}/api/sessions/credentials/manual-add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret: newAzureHex,
        endpoint: 'https://westus-prod.openai.azure.com',
      }),
    }).then((r) => r.json());
    assert.equal(addAzRes.ok, true);
    assert.equal(
      addAzRes.added.secret,
      `https://westus-prod.openai.azure.com|${newAzureHex}|2024-12-01-preview`,
    );

    // Re-run lookup -> missingAnt is now active!
    const recheckRes = await fetch(`${baseUrl}/api/sessions/credentials/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `${missingAnt}\n${newAzureHex}` }),
    }).then((r) => r.json());
    assert.equal(recheckRes.summary.active, 2);
    assert.equal(recheckRes.summary.missing, 0);

    // 5. Bare AWS AKIA is rejected on manual-add, while composite AK|SK|region is preserved intact
    const sampleAk = 'AKIA' + 'Z9Y8X7W6V5U4T3S2';
    const sampleSk = 'AbCdEfGhIjKlMnOpQrSt' + '9876543210+/ZyXwVuTs';
    const bareAwsRes = await fetch(`${baseUrl}/api/sessions/credentials/manual-add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: sampleAk }),
    });
    assert.equal(bareAwsRes.status, 400);

    const pairedAwsInput = `${sampleAk}|${sampleSk}|us-west-2`;
    const pairedAwsRes = await fetch(`${baseUrl}/api/sessions/credentials/manual-add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: pairedAwsInput }),
    }).then((r) => r.json());
    assert.equal(pairedAwsRes.ok, true);
    assert.equal(pairedAwsRes.added.secret, pairedAwsInput);
    assert.equal(pairedAwsRes.added.kind, 'aws_ak');
  } finally {
    srv.close();
    mockArtex.close();
    tunnels.closeAll();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
