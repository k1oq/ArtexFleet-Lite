import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import { loadConfig } from '../config.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { TunnelManager } from '../tunnel.js';

test('startLLMPoolResetJob resets node LLM breakers and chain_exhausted running/paused + latest 5 done tasks', async () => {
  let poolResetCalls = 0;
  const taskLlmUpdates: Array<{ taskId: string; body: Record<string, unknown> }> = [];
  const tasks = [
    { id: 101, name: 'run-exh', status: 'running', llm_profile_ids: [2, 1], llm_failover_state: 'chain_exhausted' },
    { id: 102, name: 'pause-exh', status: 'paused', llm_profile_ids: [3, 2], llm_failover_state: 'chain_exhausted' },
    { id: 103, name: 'run-ready', status: 'running', llm_profile_ids: [2, 1], llm_failover_state: 'ready' },
    { id: 104, name: 'run-empty', status: 'running', llm_profile_ids: [], llm_failover_state: 'chain_exhausted' },
    { id: 10, name: 'done-10', status: 'done', llm_profile_ids: [2, 1], llm_failover_state: 'chain_exhausted' },
    { id: 11, name: 'done-11', status: 'done', llm_profile_ids: [2, 1], llm_failover_state: 'chain_exhausted' },
    { id: 12, name: 'done-12', status: 'done', llm_profile_ids: [2, 1], llm_failover_state: 'chain_exhausted' },
    { id: 13, name: 'done-13', status: 'done', llm_profile_ids: [2, 1], llm_failover_state: 'chain_exhausted' },
    { id: 14, name: 'done-14', status: 'done', llm_profile_ids: [2, 1], llm_failover_state: 'chain_exhausted' },
    { id: 15, name: 'done-15', status: 'done', llm_profile_ids: [2, 1], llm_failover_state: 'chain_exhausted' },
    { id: 16, name: 'done-16', status: 'done', llm_profile_ids: [2, 1], llm_failover_state: 'chain_exhausted' },
  ];

  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const sendJson = (code: number, obj: unknown) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (url === '/api/auth/login') {
        sendJson(200, { token: 'mock-jwt' });
        return;
      }
      if (url === '/api/llm/pool/reset' && req.method === 'POST') {
        poolResetCalls += 1;
        sendJson(200, { ok: true });
        return;
      }
      if (url === '/api/tasks' && req.method === 'GET') {
        sendJson(200, { tasks });
        return;
      }
      const m = /^\/api\/tasks\/(\d+)\/llm$/.exec(url);
      if (m && req.method === 'PUT') {
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        taskLlmUpdates.push({ taskId: m[1], body });
        sendJson(200, {
          id: Number(m[1]),
          llm_profile_ids: body.llm_profile_ids,
          active_llm_profile_id: body.active_llm_profile_id,
          llm_failover_state: 'ready',
        });
        return;
      }
      if (url === '/api/health') {
        sendJson(200, { ok: true });
        return;
      }
      sendJson(200, {});
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-llm-reset-'));
  const config = { ...loadConfig(), dataDir: tmpDir };
  const key = crypto.randomBytes(32);
  const db = new FleetDB(path.join(tmpDir, 'fleet.db'), key);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);

  try {
    const node = db.createNode({
      name: 'mock-node',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${port}`,
      artex_password: 'pw',
      ssh_user: 'root',
    });
    db.updateNodeRuntime(node.id, { status: 'running', artex_initialized: true });

    const job = orchestrator.startLLMPoolResetJob([node.id]);
    const deadline = Date.now() + 8000;
    let cur = db.getJob(job.id);
    while (cur && cur.status === 'running' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      cur = db.getJob(job.id);
    }
    assert.equal(cur?.status, 'completed');
    assert.equal(poolResetCalls, 1);
    const updatedIds = taskLlmUpdates.map((x) => x.taskId).sort();
    assert.deepEqual(updatedIds, ['101', '102', '12', '13', '14', '15', '16']);
    const pausedUpdate = taskLlmUpdates.find((x) => x.taskId === '102');
    assert.deepEqual(pausedUpdate?.body, { llm_profile_ids: [3, 2], active_llm_profile_id: 3 });
  } finally {
    tunnels.closeAll();
    db.close();
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
