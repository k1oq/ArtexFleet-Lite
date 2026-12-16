import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { FleetDB, normalizeInterceptAutoPolicy } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { isFleetExclusiveApiPath } from '../node-proxy.js';
import { createApiApp } from '../routes.js';
import { AutoSyncScheduler } from '../scheduler.js';
import { TunnelManager } from '../tunnel.js';

function createTestConfig(dir: string): FleetConfig {
  fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'attachments'), { recursive: true });
  return {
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
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

test('isFleetExclusiveApiPath treats /api/intercepts/auto-policy as Fleet exclusive', () => {
  assert.equal(isFleetExclusiveApiPath('/api/intercepts/auto-policy'), true);
  assert.equal(isFleetExclusiveApiPath('/api/intercepts/pending'), true);
  assert.equal(isFleetExclusiveApiPath('/api/guard/auto-allow'), false);
});

test('FleetDB persists intercept_auto_policy with manual default and normalizes invalid inputs', () => {
  assert.equal(normalizeInterceptAutoPolicy(undefined), 'manual');
  assert.equal(normalizeInterceptAutoPolicy('ALLOW_ALL'), 'allow_all');
  assert.equal(normalizeInterceptAutoPolicy('deny_all'), 'deny_all');
  assert.equal(normalizeInterceptAutoPolicy('unexpected_mode'), 'manual');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-intercept-db-'));
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  try {
    assert.equal(db.getFleetSettings().intercept_auto_policy, 'manual');

    const savedAllow = db.saveFleetSettings({ intercept_auto_policy: 'allow_all' });
    assert.equal(savedAllow.intercept_auto_policy, 'allow_all');

    const savedDeny = db.saveFleetSettings({ intercept_auto_policy: 'deny_all' });
    assert.equal(savedDeny.intercept_auto_policy, 'deny_all');

    const savedInvalid = db.saveFleetSettings({
      intercept_auto_policy: 'bogus' as 'manual',
    });
    assert.equal(savedInvalid.intercept_auto_policy, 'manual');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ArtexClient getGuardAutoAllow/setGuardAutoAllow supports 0.4.8 API and 404 fallback on legacy nodes', async () => {
  const receivedBodies: Array<{ method: string; body: Record<string, unknown> }> = [];
  let guardState = { enabled: false, expires_at: 0, remaining_seconds: 0 };

  const modernServer = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-modern' }));
      return;
    }
    if (pathname === '/api/guard/auto-allow' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(guardState));
      return;
    }
    if (pathname === '/api/guard/auto-allow' && req.method === 'PUT') {
      const body = await readJsonBody(req);
      receivedBodies.push({ method: 'PUT', body });
      const enabled = Boolean(body.enabled);
      const hours = Number(body.hours || 0);
      guardState = enabled
        ? { enabled: true, expires_at: 1_900_000_000, remaining_seconds: hours * 3600 }
        : { enabled: false, expires_at: 0, remaining_seconds: 0 };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(guardState));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  const legacyServer = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-legacy' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: '404 page not found' }));
  });

  await new Promise<void>((r) => modernServer.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => legacyServer.listen(0, '127.0.0.1', r));
  const modernAddr = modernServer.address();
  const legacyAddr = legacyServer.address();
  assert.ok(modernAddr && typeof modernAddr !== 'string');
  assert.ok(legacyAddr && typeof legacyAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-intercept-client-'));
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);

  try {
    const modernNode = db.createNode({
      name: 'modern-048',
      host: '127.0.0.1',
      ssh_port: 2221,
      ssh_user: 'root',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${modernAddr.port}`,
      artex_password: 'pw',
    });
    const legacyNode = db.createNode({
      name: 'legacy-0315',
      host: '127.0.0.1',
      ssh_port: 2222,
      ssh_user: 'root',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${legacyAddr.port}`,
      artex_password: 'pw',
    });

    const initStatus = await artexClient.getGuardAutoAllow(modernNode);
    assert.deepEqual(initStatus, {
      supported: true,
      enabled: false,
      expires_at: 0,
      remaining_seconds: 0,
    });

    // Should clamp hours=24 down to 8 to match ARTEX 0.4.8 [2,4,8] bounds
    const enabledStatus = await artexClient.setGuardAutoAllow(modernNode, true, 24);
    assert.equal(enabledStatus.supported, true);
    assert.equal(enabledStatus.enabled, true);
    assert.equal(enabledStatus.remaining_seconds, 8 * 3600);
    assert.deepEqual(receivedBodies[0].body, { enabled: true, hours: 8 });

    const disabledStatus = await artexClient.setGuardAutoAllow(modernNode, false, 8);
    assert.equal(disabledStatus.supported, true);
    assert.equal(disabledStatus.enabled, false);
    assert.deepEqual(receivedBodies[1].body, { enabled: false, hours: 0 });

    const legacyGet = await artexClient.getGuardAutoAllow(legacyNode);
    assert.equal(legacyGet.supported, false);
    assert.equal(legacyGet.enabled, false);

    const legacySet = await artexClient.setGuardAutoAllow(legacyNode, true, 8);
    assert.equal(legacySet.supported, false);
    assert.equal(legacySet.enabled, false);
  } finally {
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => modernServer.close(() => r()));
    await new Promise<void>((r) => legacyServer.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PUT /api/intercepts/auto-policy syncs guard auto-allow, drains pending, and scheduler enforces allow_all/deny_all/manual', async () => {
  let modernAutoAllowCalls: Array<{ enabled: boolean; hours: number }> = [];
  let modernPending: Array<Record<string, unknown>> = [
    { id: 101, task_id: '1', agent_name: 'worker-1', tool_name: 'bash', tool_input: { command: 'curl example.com' } },
  ];
  let legacyPending: Array<Record<string, unknown>> = [
    { id: 201, task_id: '2', agent_name: 'worker-2', tool_name: 'nmap', tool_input: { command: 'nmap 10.0.0.1' } },
  ];
  const decidedLog: Array<{ node: string; ids: number[]; decision: string }> = [];

  const modernServer = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-modern' }));
      return;
    }
    if (pathname === '/api/guard/auto-allow' && req.method === 'PUT') {
      const body = await readJsonBody(req);
      const enabled = Boolean(body.enabled);
      const hours = Number(body.hours || 0);
      modernAutoAllowCalls.push({ enabled, hours });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          enabled,
          expires_at: enabled ? 1_900_000_000 : 0,
          remaining_seconds: enabled ? hours * 3600 : 0,
        }),
      );
      return;
    }
    if (pathname === '/api/intercept/pending' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ pending: modernPending }));
      return;
    }
    if (pathname === '/api/intercept/pending/batch-decide' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(Number) : [];
      const decision = String(body.decision || '');
      decidedLog.push({ node: 'modern', ids, decision });
      const decidedSet = new Set(ids);
      modernPending = modernPending.filter((item) => !decidedSet.has(Number(item.id)));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, decided: ids.length }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  const legacyServer = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-legacy' }));
      return;
    }
    if (pathname === '/api/intercept/pending' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ pending: legacyPending }));
      return;
    }
    if (pathname === '/api/intercept/pending/batch-decide' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(Number) : [];
      const decision = String(body.decision || '');
      decidedLog.push({ node: 'legacy', ids, decision });
      const decidedSet = new Set(ids);
      legacyPending = legacyPending.filter((item) => !decidedSet.has(Number(item.id)));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, decided: ids.length }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise<void>((r) => modernServer.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => legacyServer.listen(0, '127.0.0.1', r));
  const modernAddr = modernServer.address();
  const legacyAddr = legacyServer.address();
  assert.ok(modernAddr && typeof modernAddr !== 'string');
  assert.ok(legacyAddr && typeof legacyAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-intercept-api-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const scheduler = new AutoSyncScheduler(db, orchestrator);
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator, scheduler });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const modernNode = db.createNode({
      name: 'node-048',
      host: '127.0.0.1',
      ssh_port: 2221,
      ssh_user: 'root',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${modernAddr.port}`,
      artex_password: 'pw',
    });
    const legacyNode = db.createNode({
      name: 'node-legacy',
      host: '127.0.0.1',
      ssh_port: 2222,
      ssh_user: 'root',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${legacyAddr.port}`,
      artex_password: 'pw',
    });
    db.updateNodeRuntime(modernNode.id, { status: 'running', artex_initialized: true });
    db.updateNodeRuntime(legacyNode.id, { status: 'running', artex_initialized: true });

    // Seed cached snapshots with pending intercepts so we verify immediate snapshot cache eviction
    db.upsertSnapshot({
      node_id: modernNode.id,
      synced_at: new Date().toISOString(),
      stats: {},
      tasks: [],
      findings: [],
      finding_stats: {},
      pending_intercepts: modernPending,
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });
    db.upsertSnapshot({
      node_id: legacyNode.id,
      synced_at: new Date().toISOString(),
      stats: {},
      tasks: [],
      findings: [],
      finding_stats: {},
      pending_intercepts: legacyPending,
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });

    // Reject invalid policy
    const badRes = await fetch(`${baseUrl}/api/intercepts/auto-policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy: 'invalid' }),
    });
    assert.equal(badRes.status, 400);

    // 1. Switch to allow_all -> enables guard/auto-allow on 0.4.8 node, degrades cleanly on legacy node, drains pending
    const allowRes = await fetch(`${baseUrl}/api/intercepts/auto-policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy: 'allow_all' }),
    });
    assert.equal(allowRes.status, 200);
    const allowJson = (await allowRes.json()) as {
      ok: boolean;
      policy: string;
      drained_count: number;
      guard_sync_nodes: Array<{ node_id: string; ok: boolean; supported: boolean; enabled: boolean }>;
      recent_auto_logs: Array<{ category: string; title: string }>;
    };
    assert.equal(allowJson.ok, true);
    assert.equal(allowJson.policy, 'allow_all');
    assert.equal(allowJson.drained_count, 2);
    assert.deepEqual(modernAutoAllowCalls, [{ enabled: true, hours: 8 }]);
    const modernSync = allowJson.guard_sync_nodes.find((n) => n.node_id === modernNode.id);
    const legacySync = allowJson.guard_sync_nodes.find((n) => n.node_id === legacyNode.id);
    assert.ok(modernSync && modernSync.ok && modernSync.supported && modernSync.enabled);
    assert.ok(legacySync && legacySync.ok && !legacySync.supported && !legacySync.enabled);
    assert.equal(modernPending.length, 0);
    assert.equal(legacyPending.length, 0);
    assert.ok(decidedLog.some((d) => d.node === 'modern' && d.decision === 'allowed' && d.ids[0] === 101));
    assert.ok(decidedLog.some((d) => d.node === 'legacy' && d.decision === 'allowed' && d.ids[0] === 201));
    assert.ok(allowJson.recent_auto_logs.some((ev) => ev.category === 'intercept'));

    // Cached snapshots and /api/intercepts/pending must now be empty immediately
    const pendingAfterAllow = (await (await fetch(`${baseUrl}/api/intercepts/pending`)).json()) as {
      pending: unknown[];
      auto_policy: string;
      auto_policy_status: { auto_handled_count: number } | null;
      recent_auto_logs: unknown[];
    };
    assert.equal(pendingAfterAllow.pending.length, 0);
    assert.equal(pendingAfterAllow.auto_policy, 'allow_all');
    assert.equal(pendingAfterAllow.auto_policy_status?.auto_handled_count, 2);
    assert.ok(pendingAfterAllow.recent_auto_logs.length >= 1);

    // 2. Switch to deny_all -> disables guard/auto-allow, scheduler tick denies newly arriving intercepts
    modernAutoAllowCalls = [];
    const denyRes = await fetch(`${baseUrl}/api/intercepts/auto-policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy: 'deny_all' }),
    });
    assert.equal(denyRes.status, 200);
    assert.deepEqual(modernAutoAllowCalls, [{ enabled: false, hours: 0 }]);

    modernPending = [
      { id: 102, task_id: '1', agent_name: 'worker-1', tool_name: 'bash', tool_input: { command: 'rm -rf /' } },
    ];
    const deniedCount = await scheduler.tickInterceptAutoPolicy();
    assert.equal(deniedCount, 1);
    assert.equal(modernPending.length, 0);
    assert.ok(decidedLog.some((d) => d.node === 'modern' && d.decision === 'denied' && d.ids[0] === 102));

    // 3. Switch back to manual -> disables guard/auto-allow, scheduler tick leaves new pending untouched
    modernAutoAllowCalls = [];
    const manualRes = await fetch(`${baseUrl}/api/intercepts/auto-policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy: 'manual' }),
    });
    assert.equal(manualRes.status, 200);
    assert.deepEqual(modernAutoAllowCalls, [{ enabled: false, hours: 0 }]);

    modernPending = [
      { id: 103, task_id: '1', agent_name: 'worker-1', tool_name: 'bash', tool_input: { command: 'whois example.org' } },
    ];
    const manualCount = await scheduler.tickInterceptAutoPolicy();
    assert.equal(manualCount, 0);
    assert.equal(modernPending.length, 1);
  } finally {
    scheduler.stop();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    await new Promise<void>((r) => modernServer.close(() => r()));
    await new Promise<void>((r) => legacyServer.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
