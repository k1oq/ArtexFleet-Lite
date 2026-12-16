import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { CredentialClassifierManager } from '../credential-classifier.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { NodeProxyManager } from '../node-proxy.js';
import { createApiApp } from '../routes.js';
import { TunnelManager } from '../tunnel.js';

test('Global end-to-end acceptance gate (Lite): auth -> removed recon/auto-feeder 404 -> credential AI semantic classification & CSV export', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-lite-global-gate-'));
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const config: FleetConfig = {
    host: '127.0.0.1',
    port: 0,
    fleetRoot: dir,
    webDistDir: path.join(dir, 'nonexistent-dist'),
    dataDir: dir,
    backupsDir: path.join(dir, 'backups'),
    attachmentsDir: path.join(dir, 'attachments'),
    masterKey: '',
    adminPassword: 'gate-admin-pass-2026',
    defaultSkillsDir: '',
    defaultImagePrefix: 'ghcr.io/qwqcool/artex',
    defaultGitRepo: 'https://github.com/QWQcool/ARTEX.git',
    defaultGitBranch: 'main',
  };
  fs.mkdirSync(config.attachmentsDir, { recursive: true });

  const tunnels = new TunnelManager(db);
  const proxySecret = crypto.createHmac('sha256', masterKey).update('global-gate-proxy').digest('hex');
  const nodeProxies = new NodeProxyManager('127.0.0.1', proxySecret);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);

  const capturedClassifierPrompts: string[] = [];
  const credentialClassifier = new CredentialClassifierManager(db, async (_sys, userPrompt) => {
    capturedClassifierPrompts.push(userPrompt);
    const jsonIdx = userPrompt.indexOf('[');
    const items = JSON.parse(userPrompt.slice(jsonIdx)) as Array<{
      idx: number;
      group: string;
      context: string;
    }>;
    const out = items.map((it) => {
      const ctx = it.context || '';
      const clauses = ctx.split(/[；;|]/);
      const targetClause =
        clauses.find((cl) => cl.includes('<<TARGET_KEY>>') || (!cl.includes('<OTHER_KEY>') && /实测|复测/.test(cl))) ||
        ctx;
      if (/Tier\s*3|付费可用/i.test(targetClause)) {
        const m = /(https?:\/\/[A-Za-z0-9.-]+\/v1)/.exec(ctx);
        return {
          idx: it.idx,
          tier: 'paid',
          sub_provider: m ? 'NewAPI中转' : 'OpenAI',
          base_url: m ? m[1] : '',
          summary: 'Tier3付费可用',
        };
      }
      if (/is_free_tier|免费层|insufficient_quota/i.test(targetClause)) {
        return {
          idx: it.idx,
          tier: 'free',
          sub_provider: it.group === 'or' ? 'OpenRouter' : 'OpenAI',
          base_url: '',
          summary: 'Free层零余额受限',
        };
      }
      if (/401|invalid_api_key|已失效/i.test(targetClause)) {
        return {
          idx: it.idx,
          tier: 'invalid',
          sub_provider: 'OpenAI',
          base_url: '',
          summary: '401已吊销失效',
        };
      }
      return {
        idx: it.idx,
        tier: 'unverified',
        sub_provider: '通用中转',
        base_url: '',
        summary: '仅配置提取待测',
      };
    });
    return JSON.stringify(out);
  });
  db.setCredentialAiAutoEnabled(false);

  const app = createApiApp({
    config,
    db,
    masterKey,
    tunnels,
    nodeProxies,
    artexClient,
    orchestrator,
    credentialClassifier,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    // Step 1: Unauthenticated API access must be rejected
    const unauthNodes = await fetch(`${baseUrl}/api/nodes`, {
      headers: { 'X-Fleet-API': '1' },
    });
    assert.equal(unauthNodes.status, 401);

    // Step 2: Panel admin login
    const loginRes = await fetch(`${baseUrl}/api/panel-auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ password: 'gate-admin-pass-2026' }),
    });
    assert.equal(loginRes.status, 200);
    const { token } = (await loginRes.json()) as { token: string };
    assert.ok(token);
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'X-Fleet-API': '1',
    };

    // Step 3: Verify ReconForge & Auto-Feeder routes are physically removed in Lite edition
    for (const removedPath of ['/api/recon/presets', '/api/recon/config', '/api/recon/stack', '/api/recon/runs', '/api/dispatch/auto-feeder']) {
      const r = await fetch(`${baseUrl}${removedPath}`, { headers: authHeaders });
      assert.equal(r.status, 404, `Expected 404 for removed route ${removedPath}`);
    }

    // Step 4: Credential Pool AI Semantic Classification (paid/free/invalid/unverified + relay base_url + secret redaction + CSV exclude_invalid)
    const paidRelaySecret = 'sk-9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q4r';
    const freeOrSecret = 'sk-or-v1-' + 'ab12cd34'.repeat(6);
    const deadOaiSecret = 'sk-proj-' + 'Z9y8X7w6V5u4T3s2R1q0P9o8DEAD';
    const unverifiedSecret = 'sk-11223344556677889900AaBbCcDdUNVR';
    const nowTs = new Date().toISOString();

    const credNode = db.createNode({
      name: 'cred-node-1',
      host: '127.0.0.1',
      ssh_user: 'root',
    });

    db.upsertSessionIndex({
      node_id: credNode.id,
      task_id: '88',
      node_name: '203.0.113.54',
      task_name: 'S8-cred-check',
      task_status: 'done',
      goal_preview: 'audit',
      main_session_count: 1,
      current_main_seg: 0,
      worker_count: 1,
      active_worker_count: 0,
      failed_worker_count: 0,
      input_tokens: 100,
      output_tokens: 50,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      last_activity_seq: 4,
      last_activity_ts: nowTs,
      last_activity_summary: 'done',
      last_worker: 'mainagent',
      has_pending_intercept: false,
      archived_count: 4,
      credentials: [],
      milestones: [],
      collected_at: nowTs,
      error: '',
    });

    db.upsertArchivedActivities([
      {
        node_id: credNode.id,
        task_id: '88',
        seq: 1,
        node_name: '203.0.113.54',
        session_key: 'main:0',
        intent_id: '',
        worker: 'mainagent',
        main_seg: 0,
        ts: nowTs,
        kind: 'tool_result',
        tool: 'Bash',
        is_error: false,
        summary: '读取配置',
        detail: `OPENAI_BASE_URL=https://relay-alpha.org/v1\nOPENAI_API_KEY=${paidRelaySecret}\nBACKUP_KEY=${unverifiedSecret}`,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: nowTs,
      },
      {
        node_id: credNode.id,
        task_id: '88',
        seq: 2,
        node_name: '203.0.113.54',
        session_key: 'main:0',
        intent_id: '',
        worker: 'mainagent',
        main_seg: 0,
        ts: nowTs,
        kind: 'text',
        tool: '',
        is_error: false,
        summary: '验活中转 Key',
        detail: '实测 sk-9A8b...5Q4r 为 Tier 3 付费可用，gpt-4o 正常响应。',
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: nowTs,
      },
      {
        node_id: credNode.id,
        task_id: '88',
        seq: 3,
        node_name: '203.0.113.54',
        session_key: 'main:0',
        intent_id: '',
        worker: 'mainagent',
        main_seg: 0,
        ts: nowTs,
        kind: 'text',
        tool: '',
        is_error: false,
        summary: 'OpenRouter 与 OpenAI 结论',
        detail: `发现 ${freeOrSecret} 实测 is_free_tier=true 属于免费层；另外 ${deadOaiSecret} 返回 401 invalid_api_key 已失效。`,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: nowTs,
      },
    ]);

    const clsRes = await fetch(`${baseUrl}/api/sessions/credentials/ai-classify`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sync: true }),
    });
    assert.equal(clsRes.status, 200);

    assert.equal(capturedClassifierPrompts.length, 1);
    assert.ok(!capturedClassifierPrompts[0].includes(paidRelaySecret), 'Raw secret must be redacted as [KEY] before LLM call');
    assert.ok(!capturedClassifierPrompts[0].includes(freeOrSecret), 'Raw secret must be redacted as [KEY] before LLM call');

    const hlCredRes = (await (
      await fetch(`${baseUrl}/api/sessions/highlights?node_id=${encodeURIComponent(credNode.id)}`, { headers: authHeaders })
    ).json()) as {
      credentials: Array<{
        secret: string;
        ai_tag?: { tier: string; sub_provider: string; base_url: string; summary: string };
      }>;
    };
    const bySecret = new Map(hlCredRes.credentials.map((c) => [c.secret, c.ai_tag]));
    assert.equal(bySecret.get(paidRelaySecret)?.tier, 'paid');
    assert.equal(bySecret.get(paidRelaySecret)?.sub_provider, 'NewAPI中转');
    assert.equal(bySecret.get(paidRelaySecret)?.base_url, 'https://relay-alpha.org/v1');
    assert.equal(bySecret.get(freeOrSecret)?.tier, 'free');
    assert.equal(bySecret.get(deadOaiSecret)?.tier, 'invalid');
    assert.equal(bySecret.get(unverifiedSecret)?.tier, 'unverified');

    const csvText = await (
      await fetch(
        `${baseUrl}/api/sessions/credentials/export?format=csv&exclude_invalid=1&node_id=${encodeURIComponent(credNode.id)}`,
        { headers: authHeaders },
      )
    ).text();
    assert.ok(csvText.includes(paidRelaySecret));
    assert.ok(csvText.includes('https://relay-alpha.org/v1'));
    assert.ok(csvText.includes(freeOrSecret));
    assert.ok(!csvText.includes(deadOaiSecret), 'CSV export with exclude_invalid=1 must omit invalid keys');

    db.upsertArchivedActivities([
      {
        node_id: credNode.id,
        task_id: '88',
        seq: 5,
        node_name: '203.0.113.54',
        session_key: 'main:0',
        intent_id: '',
        worker: 'mainagent',
        main_seg: 0,
        ts: nowTs,
        kind: 'text',
        tool: '',
        is_error: false,
        summary: '补充复测',
        detail: `复测 sk-1122...UNVR 返回 401 invalid_api_key 已失效`,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: nowTs,
      },
    ]);
    await fetch(`${baseUrl}/api/sessions/credentials/ai-classify`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sync: true, force: false }),
    });
    const hlAfterUpgrade = (await (
      await fetch(`${baseUrl}/api/sessions/highlights?node_id=${encodeURIComponent(credNode.id)}`, { headers: authHeaders })
    ).json()) as { credentials: Array<{ secret: string; ai_tag?: { tier: string } }> };
    assert.equal(
      hlAfterUpgrade.credentials.find((c) => c.secret === unverifiedSecret)?.ai_tag?.tier,
      'invalid',
      'Incremental classify should re-evaluate unverified item once new session verdict arrives',
    );
  } finally {
    nodeProxies.closeAll();
    tunnels.closeAll();
    server.close();
    server.closeAllConnections?.();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
