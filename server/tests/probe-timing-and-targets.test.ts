import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { CredentialClassifierManager } from '../credential-classifier.js';
import { probeCredentialLive, type ProbeHttpResponse } from '../credential-prober.js';
import {
  DEFAULT_CREDENTIAL_PROBE_AUTO_TIMING,
  DEFAULT_CREDENTIAL_PROBE_TARGET_MODELS,
  FleetDB,
} from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { createApiApp } from '../routes.js';
import { TunnelManager } from '../tunnel.js';
import type { AggregatedCredentialItem } from '../types.js';

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-probe-timing-'));
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  return { dir, masterKey, db };
}

function makeCred(overrides: Partial<AggregatedCredentialItem> = {}): AggregatedCredentialItem {
  return {
    id: overrides.id || `cred-${Math.random().toString(36).slice(2, 8)}`,
    source: 'session_extract',
    kind: 'openai_key',
    provider_group: 'oai',
    label: 'OpenAI Key',
    domain: 'demo.example',
    username: '',
    secret: 'sk-' + 'proj-TestKey1234567890abcdefghijklmnopqrstuvwxyzABCD',
    note: '',
    sources: [],
    ...overrides,
  };
}

function mockResp(status: number, body: unknown, headers: Record<string, string> = {}): ProbeHttpResponse {
  return {
    status,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers,
  };
}

test('FleetDB persists auto_probe_timing (default realtime) and per-provider target_probe_models', () => {
  const { dir, db } = createTempDb();
  try {
    assert.equal(db.getCredentialProbeAutoTiming(), DEFAULT_CREDENTIAL_PROBE_AUTO_TIMING);
    assert.equal(db.getCredentialProbeAutoTiming(), 'realtime');
    assert.equal(db.setCredentialProbeAutoTiming('after_task_done'), 'after_task_done');
    assert.equal(db.getCredentialProbeAutoTiming(), 'after_task_done');
    assert.equal(db.setCredentialProbeAutoTiming('realtime'), 'realtime');
    assert.equal(db.getCredentialProbeAutoTiming(), 'realtime');

    const defaults = db.getCredentialProbeTargetModels();
    assert.deepEqual(defaults, DEFAULT_CREDENTIAL_PROBE_TARGET_MODELS);
    assert.deepEqual(defaults.openai, ['gpt-6.3-astra']);
    assert.deepEqual(defaults.anthropic, ['claude-fable-5-2', 'claude-opus-5-5']);
    assert.deepEqual(defaults.gemini, ['gemini-4-neon']);
    assert.deepEqual(defaults.vertex, ['gemini-4-neon']);
    assert.deepEqual(defaults.zhipu, ['glm-5.4']);
    assert.deepEqual(defaults.moonshot, ['kimi-k3.1-pro-highspeed']);
    assert.deepEqual(defaults.deepseek, ['deepseek-flash']);

    const updated = db.setCredentialProbeTargetModels({
      openai: 'gpt-6.3-astra, gpt-6.2-astra, gpt-6.3-astra',
      anthropic: ['claude-fable-5-2', 'claude-opus-5-5'],
      zhipu: '',
    });
    assert.deepEqual(updated.openai, ['gpt-6.3-astra', 'gpt-6.2-astra']);
    assert.deepEqual(updated.zhipu, []);
    assert.deepEqual(updated.gemini, ['gemini-4-neon']);

    const reset = db.resetCredentialProbeTargetModels();
    assert.deepEqual(reset.openai, ['gpt-6.3-astra']);
    assert.deepEqual(reset.zhipu, ['glm-5.4']);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('probeCredentialLive prioritizes configured flagship models, fixes gpt-6 max_completion_tokens, and distinguishes flagship vs regular keys', async () => {
  // 1. OpenAI flagship hit on gpt-6.3-astra uses max_completion_tokens (1 POST early-exit)
  const oaiPayloads: Array<Record<string, unknown>> = [];
  const oaiFlagship = await probeCredentialLive(makeCred(), {
    targetModels: { openai: ['gpt-6.3-astra'] },
    httpRequest: async (req) => {
      if (req.url.endsWith('/v1/models')) {
        return mockResp(200, { data: [{ id: 'gpt-4o' }, { id: 'gpt-6-luna' }, { id: 'gpt-6.3-astra' }] });
      }
      const parsed = JSON.parse(req.body || '{}') as Record<string, unknown>;
      oaiPayloads.push(parsed);
      return mockResp(200, { choices: [{ message: { content: '1' } }] });
    },
  });
  assert.equal(oaiFlagship.tier, 'paid');
  assert.equal(oaiPayloads.length, 1);
  assert.equal(oaiPayloads[0].model, 'gpt-6.3-astra');
  assert.equal(oaiPayloads[0].max_completion_tokens, 16);
  assert.equal(oaiPayloads[0].max_tokens, undefined);
  assert.match(oaiFlagship.summary, /顶级.*gpt-6\.3-astra/);
  assert.equal(oaiFlagship.models_sample?.[0], 'gpt-6.3-astra');

  // 2. OpenAI flagship 403 model-not-allowed -> steps down once to gpt-6-luna and labels regular (无gpt-6.3-astra)
  const oaiTried: string[] = [];
  const oaiRegular = await probeCredentialLive(makeCred({ secret: 'sk-' + 'proj-RegularKey9876543210abcdefghijklmnopqrstuvwxyz' }), {
    targetModels: { openai: ['gpt-6.3-astra'] },
    httpRequest: async (req) => {
      if (req.url.endsWith('/v1/models')) {
        return mockResp(200, { data: [{ id: 'gpt-4o' }, { id: 'gpt-6-luna' }] });
      }
      const parsed = JSON.parse(req.body || '{}') as { model?: string; max_completion_tokens?: number };
      oaiTried.push(String(parsed.model || ''));
      if (parsed.model === 'gpt-6.3-astra') {
        return mockResp(403, { error: { message: "You do not have access to model 'gpt-6.3-astra'." } });
      }
      assert.equal(parsed.max_completion_tokens, 16);
      return mockResp(200, { choices: [{ message: { content: '1' } }] });
    },
  });
  assert.equal(oaiRegular.tier, 'low_tier');
  assert.deepEqual(oaiTried, ['gpt-6.3-astra', 'gpt-6-luna']);
  assert.match(oaiRegular.summary, /低阶可用.*gpt-6-luna.*无gpt-6\.3-astra/);

  // 3. Custom OpenAI model name without gpt-5/6 prefix auto-retries with max_completion_tokens on 400 unsupported_parameter
  let astraAttempts = 0;
  const oaiCustomParamRetry = await probeCredentialLive(
    makeCred({ secret: 'sk-' + 'proj-CustomAstra1234567890abcdefghijklmnopqrstuvwxyz' }),
    {
      targetModels: { openai: ['astra6.3'] },
      httpRequest: async (req) => {
        if (req.url.endsWith('/v1/models')) {
          return mockResp(200, { data: [{ id: 'astra6.3' }] });
        }
        astraAttempts++;
        const parsed = JSON.parse(req.body || '{}') as { max_tokens?: number; max_completion_tokens?: number };
        if (parsed.max_tokens !== undefined) {
          return mockResp(400, {
            error: { code: 'unsupported_parameter', message: "Unsupported parameter: 'max_tokens' is not supported. Use 'max_completion_tokens'." },
          });
        }
        assert.equal(parsed.max_completion_tokens, 16);
        return mockResp(200, { choices: [{ message: { content: '1' } }] });
      },
    },
  );
  assert.equal(oaiCustomParamRetry.tier, 'paid');
  assert.equal(astraAttempts, 2);
  assert.match(oaiCustomParamRetry.summary, /顶级.*astra6\.3/);

  // 4. Anthropic tries claude-fable-5-2 then claude-opus-5-5 -> hit marks flagship; both 404 -> regular fallback
  const antTried1: string[] = [];
  const antHitSecond = await probeCredentialLive(
    makeCred({
      kind: 'anthropic_key',
      provider_group: 'ant',
      secret: 'sk-ant-' + 'api03-FlagshipTest9876543210abcdefghijklmnopqrstuv',
    }),
    {
      targetModels: { anthropic: ['claude-fable-5-2', 'claude-opus-5-5'] },
      httpRequest: async (req) => {
        if (req.url.endsWith('/v1/models')) {
          return mockResp(200, { data: [{ id: 'claude-sonnet-4-6' }, { id: 'claude-opus-5-5' }] });
        }
        const m = String((JSON.parse(req.body || '{}') as { model?: string }).model || '');
        antTried1.push(m);
        if (m === 'claude-fable-5-2') {
          return mockResp(404, { error: { type: 'not_found_error', message: 'model: claude-fable-5-2' } });
        }
        return mockResp(200, { id: 'msg_1', type: 'message', content: [{ type: 'text', text: '1' }] });
      },
    },
  );
  assert.equal(antHitSecond.tier, 'paid');
  assert.deepEqual(antTried1, ['claude-fable-5-2', 'claude-opus-5-5']);
  assert.match(antHitSecond.summary, /顶级.*claude-opus-5-5/);
  assert.equal(antHitSecond.models_sample?.[0], 'claude-opus-5-5');

  const antTried2: string[] = [];
  const antDowngrade = await probeCredentialLive(
    makeCred({
      kind: 'anthropic_key',
      provider_group: 'ant',
      secret: 'sk-ant-' + 'api03-RegularAnt9876543210abcdefghijklmnopqrstuvwx',
    }),
    {
      targetModels: { anthropic: ['claude-fable-5-2', 'claude-opus-5-5'] },
      httpRequest: async (req) => {
        if (req.url.endsWith('/v1/models')) {
          return mockResp(200, { data: [{ id: 'claude-sonnet-4-6' }] });
        }
        const m = String((JSON.parse(req.body || '{}') as { model?: string }).model || '');
        antTried2.push(m);
        if (m === 'claude-fable-5-2' || m === 'claude-opus-5-5') {
          return mockResp(404, { error: { type: 'not_found_error', message: 'not found' } });
        }
        return mockResp(200, { id: 'msg_2', type: 'message', content: [{ type: 'text', text: '1' }] });
      },
    },
  );
  assert.equal(antDowngrade.tier, 'low_tier');
  assert.deepEqual(antTried2, ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-4-6']);
  assert.match(antDowngrade.summary, /低阶可用.*claude-sonnet-4-6.*无claude-fable-5-2/);

  // 5. AWS Bedrock ABSK highlights configured flagship model via real Converse inference
  const bedrockRes = await probeCredentialLive(
    makeCred({
      kind: 'aws_bedrock_key',
      provider_group: 'aws',
      secret: 'ABSKTestToken1234567890abcdefghijklmnop|us-east-1',
    }),
    {
      targetModels: { aws_bedrock: ['anthropic.claude-opus-5-5', 'openai.gpt-6.2-astra'] },
      httpRequest: async (req) => {
        if (req.url.includes('/foundation-models')) {
          return mockResp(200, {
            modelSummaries: [
              { modelId: 'anthropic.claude-haiku-4-5-20251001-v1:0' },
              { modelId: 'anthropic.claude-opus-5-5' },
              { modelId: 'openai.gpt-6.2-astra' },
            ],
          });
        }
        if (req.url.includes('/model/anthropic.claude-opus-5-5/converse')) {
          return mockResp(200, {
            output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
            usage: { inputTokens: 1, outputTokens: 1 },
          });
        }
        if (req.url.endsWith('/count-tokens')) {
          return mockResp(200, { inputTokens: 1 });
        }
        return mockResp(404, {});
      },
    },
  );
  assert.equal(bedrockRes.tier, 'paid');
  assert.match(bedrockRes.summary, /顶级.*claude-opus-5-5/);
  assert.equal(bedrockRes.models_sample?.[0], 'anthropic.claude-opus-5-5');
});

test('Scheme B (after_task_done) defers running-task keys until task finishes while probing done/manual keys and allowing realtime switch', async () => {
  const { dir, masterKey, db } = createTempDb();
  const probedSecrets: string[] = [];
  const probeCallsTargetSnapshots: Array<string[] | undefined> = [];

  const mgr = new CredentialClassifierManager(
    db,
    undefined,
    async (item, opts) => {
      probedSecrets.push(item.secret);
      probeCallsTargetSnapshots.push(opts?.targetModels?.openai);
      return {
        probed: true,
        tier: 'paid',
        sub_provider: 'OpenAI',
        base_url: '',
        summary: '实测付费可用·顶级gpt-6.3-astra',
        probe_mode: 'deep',
        http_status: 200,
      };
    },
  );

  try {
    db.setCredentialProbeAutoTiming('after_task_done');
    db.setCredentialProbeSkipProviders([]);
    const node = db.createNode({
      name: 'node-scheme-b',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: 'http://127.0.0.1:18080',
      artex_password: 'pw',
    });

    const upsertSession = (taskId: string, status: string) => {
      db.upsertSessionIndex({
        node_id: node.id,
        node_name: node.name,
        task_id: taskId,
        task_name: `Task-${taskId}`,
        task_status: status,
        goal_preview: '',
        main_session_count: 1,
        current_main_seg: 0,
        worker_count: 1,
        active_worker_count: status === 'running' ? 1 : 0,
        failed_worker_count: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        last_activity_seq: 10,
        last_activity_ts: new Date().toISOString(),
        last_activity_summary: '',
        last_worker: 'mainagent',
        has_pending_intercept: false,
        archived_count: 1,
        task_created_at: new Date().toISOString(),
        task_started_at: new Date().toISOString(),
        task_finished_at: status === 'done' ? new Date().toISOString() : '',
        milestones: [],
        credentials: [],
        collected_at: new Date().toISOString(),
        error: '',
      });
    };

    upsertSession('1', 'running');
    upsertSession('2', 'done');

    const keyRunning = makeCred({
      secret: 'sk-' + 'proj-RunKey9aB2cD4eF6gH8jK0mN3pQ5rS7tU9vW1xY3zA5bC7dE',
      sources: [{ node_id: node.id, node_name: node.name, task_id: '1', task_name: 'Task-1' }],
    });
    const keyDone = makeCred({
      secret: 'sk-' + 'proj-DoneKy7mP4qR8sT2uV6wX0yZ3aB5cD9eF1gH4jK6lM8nP0qR',
      sources: [{ node_id: node.id, node_name: node.name, task_id: '2', task_name: 'Task-2' }],
    });
    const keyManual = makeCred({
      secret: 'sk-' + 'proj-ManKey5kL9mN3pQ7rS1tU5vW9xY2zA4bC6dE8fG0hJ2kL4mN',
      sources: [],
    });

    // Under default Scheme B (after_task_done), annotateCredentials reports 1 deferred running-task item
    const ann1 = mgr.annotateCredentials([keyRunning, keyDone, keyManual]);
    assert.equal(ann1.pendingCount, 3);
    assert.equal(ann1.deferredRunningCount, 1);

    // maybeAutoClassify MUST probe done + manual keys immediately and skip running-task key!
    mgr.maybeAutoClassify([keyRunning, keyDone, keyManual]);
    for (let i = 0; i < 40; i++) {
      if (probedSecrets.length >= 2 && !mgr.getStatus(0).running) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(probedSecrets.sort(), [keyDone.secret, keyManual.secret].sort());
    assert.deepEqual(probeCallsTargetSnapshots[0], ['gpt-6.3-astra']);

    // Even if a stale snapshot still says Task #1 is 'running', once session_index marks Task #1 'done',
    // maybeAutoClassify immediately probes Task #1's key!
    db.upsertSnapshot({
      node_id: node.id,
      synced_at: new Date().toISOString(),
      stats: {},
      tasks: [{ id: 1, name: 'Task-1', status: 'running' }],
      findings: [],
      finding_stats: {},
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });
    upsertSession('1', 'done');
    mgr.maybeAutoClassify([keyRunning, keyDone, keyManual]);
    for (let i = 0; i < 40; i++) {
      if (probedSecrets.includes(keyRunning.secret) && !mgr.getStatus(0).running) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(probedSecrets.includes(keyRunning.secret), true);

    // HTTP API settings round-trip: switch timing + update/reset target_probe_models
    fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'attachments'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'bundles'), { recursive: true });
    const config: FleetConfig = {
      host: '127.0.0.1',
      port: 0,
      fleetRoot: dir,
      webDistDir: path.join(dir, 'nonexistent-web-dist'),
      dataDir: dir,
      backupsDir: path.join(dir, 'backups'),
      attachmentsDir: path.join(dir, 'attachments'),
      bundlesDir: path.join(dir, 'bundles'),
      masterKey: '',
      adminPassword: '',
      defaultSkillsDir: '',
      defaultImagePrefix: 'autumn27/artex',
      defaultGitRepo: 'https://github.com/Hinln/ARTEX.git',
      defaultGitBranch: 'main',
    };
    const tunnels = new TunnelManager(db);
    const artexClient = new ArtexClient(db, tunnels);
    const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
    const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator, credentialClassifier: mgr });
    const srv = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => srv.once('listening', r));
    const addr = srv.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const r1 = await fetch(`${baseUrl}/api/sessions/credentials/ai-classify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          auto_probe_timing: 'realtime',
          target_probe_models: { openai: 'gpt-6.3-astra, gpt-6.2-astra' },
        }),
      });
      assert.equal(r1.status, 200);
      const j1 = (await r1.json()) as {
        status: { auto_probe_timing: string; target_probe_models: Record<string, string[]> };
      };
      assert.equal(j1.status.auto_probe_timing, 'realtime');
      assert.deepEqual(j1.status.target_probe_models.openai, ['gpt-6.3-astra', 'gpt-6.2-astra']);

      const r2 = await fetch(`${baseUrl}/api/sessions/credentials/ai-classify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reset_target_probe_models: true, auto_probe_timing: 'after_task_done' }),
      });
      assert.equal(r2.status, 200);
      const j2 = (await r2.json()) as {
        status: { auto_probe_timing: string; target_probe_models: Record<string, string[]> };
      };
      assert.equal(j2.status.auto_probe_timing, 'after_task_done');
      assert.deepEqual(j2.status.target_probe_models.openai, ['gpt-6.3-astra']);
    } finally {
      tunnels.closeAll();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
