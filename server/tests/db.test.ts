import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FleetDB, classifyArchivedActivityCredSignal } from '../db.js';

test('FleetDB manages nodes, secrets encryption, templates, jobs, backups, and snapshots', () => {
  const key = crypto.randomBytes(32);
  const db = new FleetDB(':memory:', key);

  try {
    const node = db.createNode({
      name: 'edge-1',
      host: '1.2.3.4',
      ssh_port: 2222,
      ssh_user: 'ops',
      ssh_password: 'ssh-secret-password',
      use_sudo: true,
      sudo_password: 'sudo-secret-password',
      tags: ['hk', 'prod'],
    });

    assert.equal(node.name, 'edge-1');
    assert.equal(node.has_ssh_password, true);
    assert.equal((node as unknown as Record<string, unknown>).ssh_password, undefined);

    const secrets = db.getNodeSecrets(node.id)!;
    assert.equal(secrets.ssh_password, 'ssh-secret-password');
    assert.equal(secrets.sudo_password, 'sudo-secret-password');

    db.updateNodeRuntime(node.id, {
      status: 'running',
      artex_initialized: true,
      artex_password: 'artex-admin-password-123',
      artex_jwt: 'jwt.token.abc',
    });

    const updated = db.getNode(node.id)!;
    assert.equal(updated.status, 'running');
    assert.equal(updated.artex_initialized, true);
    assert.equal(updated.has_artex_password, true);

    const tpl = db.createLLMTemplate({
      name: 'claude-prod',
      format: 'anthropic',
      model: 'claude-sonnet-4-5',
      api_key: 'sk-' + 'ant-api03-secret-9999',
      is_default: true,
    });
    assert.equal(tpl.has_api_key, true);
    assert.equal(tpl.api_key_hint, 'sk-a...9999');

    const job = db.createJob('deploy', { deploy_mode: 'image' }, [
      {
        node_id: node.id,
        node_name: node.name,
        steps: [{ key: 'preflight', label: '环境预检', status: 'pending' }],
      },
      {
        node_id: 'missing-2',
        node_name: 'edge-2',
        steps: [{ key: 'preflight', label: '环境预检', status: 'pending' }],
      },
    ]);

    db.updateJobNode(job.id, node.id, { status: 'success' });
    db.appendJobNodeLog(job.id, node.id, 'step ok\n');
    db.updateJobNode(job.id, 'missing-2', { status: 'failed', error: 'timeout' });
    const recomputed = db.recomputeJobStatus(job.id)!;
    assert.equal(recomputed.status, 'partial');
    assert.equal(recomputed.succeeded_nodes, 1);
    assert.equal(recomputed.failed_nodes, 1);
    assert.equal(recomputed.nodes?.[0].log_text, 'step ok\n');

    const bkp = db.addBackup({
      node_id: node.id,
      node_name: node.name,
      file_path: '/tmp/bkp.tar.gz',
      file_name: 'bkp.tar.gz',
      size_bytes: 1024,
      sha256: 'deadbeef',
      includes_keys: true,
    });
    assert.equal(db.listBackups().length, 1);
    assert.equal(db.getBackup(bkp.id)?.includes_keys, true);

    db.upsertSnapshot({
      node_id: node.id,
      synced_at: new Date().toISOString(),
      stats: { engine_mode: 'idle' },
      tasks: [{ id: '1', status: 'done' }],
      findings: [{ finding_id: 1, severity: 'high' }],
      finding_stats: { total: 1 },
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });
    assert.equal(db.listSnapshots().length, 1);

    db.deleteNode(node.id);
    assert.equal(db.listNodes().length, 0);
    assert.equal(db.listSnapshots().length, 0);
  } finally {
    db.close();
  }
});

test('FleetDB seeds 10 tactical broadcast templates, auto-upgrades untouched legacy defaults & custom admin diff, and merges presets safely', () => {
  const key = crypto.randomBytes(32);
  const db = new FleetDB(':memory:', key);
  try {
    const initial = db.listBroadcastTemplates();
    assert.equal(initial.length, 10);
    assert.equal(initial[0].id, 'builtin-funnel-inspect');
    assert.equal(initial[0].category, 'inspect');
    assert.equal(initial[0].is_default, true);
    const roi = initial.find((t) => t.id === 'builtin-roi-verdict');
    assert.ok(roi);
    assert.equal(roi.category, 'inspect');
    assert.equal(roi.auto_collect_delay_sec, 0);
    assert.ok(roi.content.includes('page_size≤30'));
    const adminDiff = initial.find((t) => t.id === 'builtin-cred-admin-diff');
    assert.ok(adminDiff);
    assert.equal(adminDiff.name, 'LLM凭据管理员查漏用');
    assert.equal(adminDiff.category, 'harvest');
    assert.equal(adminDiff.auto_collect_delay_sec, 25);
    assert.ok(adminDiff.content.includes('NEW_KEYS: yes') && adminDiff.content.includes('artex-creds'));
    assert.ok(!adminDiff.content.includes('list_credentials'));
    assert.ok(!/zhipu|moonshot|智谱|kimi|11\s*大/i.test(adminDiff.content));
    const latestKeys = initial.find((t) => t.id === 'builtin-latest-paid-keys');
    assert.ok(latestKeys);
    assert.equal(latestKeys.category, 'harvest');
    assert.equal(latestKeys.auto_collect_delay_sec, 25);
    assert.ok(!latestKeys.content.includes('list_credentials'));
    assert.ok(latestKeys.content.includes('node_detail'));
    const harvest = initial.find((t) => t.id === 'builtin-harvest-creds');
    assert.ok(harvest);
    assert.equal(harvest.category, 'harvest');
    assert.equal(harvest.auto_collect_delay_sec, 25);
    assert.ok(!harvest.content.includes('list_credentials') && !harvest.content.includes('record_fact'));
    assert.ok(harvest.content.includes('node_detail'));
    const wrapup = initial.find((t) => t.id === 'builtin-wrapup-reload');
    assert.ok(wrapup);
    assert.equal(wrapup.name, '强制结单·转已完成');
    assert.equal(wrapup.auto_collect_delay_sec, 0);
    assert.ok(!wrapup.content.includes('record_fact'));
    assert.ok(wrapup.content.includes('cancel_intent'));
    assert.ok(wrapup.content.includes('kill_work'));
    assert.ok(wrapup.content.includes('prove_goal'));

    // Untouched legacy 3 defaults should auto-upgrade to the 8 tactical templates
    db.db
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('broadcast_templates', ?, ?)")
      .run(
        JSON.stringify([
          {
            id: 'builtin-progress',
            name: '阶段进度汇总',
            content: '请简要汇报当前任务的最新进展、已验证结论、当前阻塞原因以及需要人工确认的问题。',
            is_default: true,
            updated_at: '2026-12-01T00:00:00Z',
          },
          {
            id: 'builtin-wrapup',
            name: '收敛收口总结',
            content: '请停止低收益长尾支线探索，在 15 分钟内完成收尾并输出结构化阶段总结报告。',
            is_default: false,
            updated_at: '2026-12-01T00:00:00Z',
          },
          {
            id: 'builtin-findings',
            name: '有效成果清点',
            content: '请按类别清晰汇总本任务目前已确认有效的全部关键成果与对应验证状态。',
            is_default: false,
            updated_at: '2026-12-01T00:00:00Z',
          },
        ]),
        '2026-12-01T00:00:00Z',
      );
    const upgraded = db.listBroadcastTemplates();
    assert.equal(upgraded.length, 10);
    assert.ok(upgraded.some((t) => t.id === 'builtin-harvest-creds'));
    assert.ok(upgraded.some((t) => t.id === 'builtin-roi-verdict'));
    assert.ok(upgraded.some((t) => t.id === 'builtin-latest-paid-keys'));
    assert.ok(upgraded.some((t) => t.id === 'builtin-cred-admin-diff'));

    // Add custom template with category + delay, then merge presets -> custom preserved!
    const custom = db.upsertBroadcastTemplate({
      name: '我的专项指令',
      content: '重点扫 LiteLLM 代理',
      category: 'steer',
      auto_collect_delay_sec: 15,
      is_default: false,
    });
    assert.equal(custom.category, 'steer');
    assert.equal(custom.auto_collect_delay_sec, 15);

    db.deleteBroadcastTemplate('builtin-prune-focus');
    assert.equal(db.listBroadcastTemplates().length, 10);

    const merged = db.loadBroadcastTemplatePresets('merge');
    assert.equal(merged.length, 11);
    assert.ok(merged.some((t) => t.id === 'builtin-prune-focus'));
    assert.ok(merged.some((t) => t.id === custom.id && t.name === '我的专项指令'));

    // Untouched prior 8-platform harvest templates should auto-upgrade to 11-provider format
    db.db
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('broadcast_templates', ?, ?)")
      .run(
        JSON.stringify([
          {
            id: 'builtin-latest-paid-keys',
            name: '最新付费/可用 LLM Key 快报',
            content: '按 8 大平台汇总本任务目前拿到的全部真实 LLM / 云 AI 凭据\n```artex-creds\n[]\n```',
            category: 'harvest',
            is_default: false,
            updated_at: '2026-12-08T00:00:00Z',
          },
          {
            id: 'builtin-harvest-creds',
            name: '凭据与 Key 强制入池清点',
            content: '请立即清点本任务目前已获取的全部 8 大平台真实凭据与令牌\n```artex-creds\n[]\n```',
            category: 'harvest',
            is_default: false,
            updated_at: '2026-12-08T00:00:00Z',
          },
          {
            id: 'builtin-final-push-keys',
            name: '高危入口·临门一脚取 Key',
            content: '2. 目标优先覆盖 AWS Bedrock、Anthropic、OpenAI、Azure OpenAI、Google AI Studio、Vertex AI、OpenRouter；',
            category: 'steer',
            is_default: false,
            updated_at: '2026-12-08T00:00:00Z',
          },
          {
            id: 'user-custom-1',
            name: '用户自定义保留',
            content: '按 8 大平台汇总本任务目前拿到的全部真实 LLM，但这是用户改过的模板',
            category: 'custom',
            is_default: true,
            updated_at: '2026-12-08T00:00:00Z',
          },
        ]),
        '2026-12-08T00:00:00Z',
      );
    const upgraded11 = db.listBroadcastTemplates();
    const uLatest = upgraded11.find((t) => t.id === 'builtin-latest-paid-keys');
    const uHarvest = upgraded11.find((t) => t.id === 'builtin-harvest-creds');
    const uPush = upgraded11.find((t) => t.id === 'builtin-final-push-keys');
    const uCustom = upgraded11.find((t) => t.id === 'user-custom-1');
    assert.ok(uLatest?.content.includes('核心供货厂商') && uLatest.content.includes('AWS Bedrock') && uLatest.content.includes('service_account_json'));
    assert.ok(uLatest && !uLatest.content.includes('list_credentials') && uLatest.content.includes('node_detail'));
    assert.ok(uLatest && !/zhipu|moonshot|智谱|kimi|11\s*大/i.test(uLatest.content));
    assert.ok(uHarvest?.content.includes('核心供货厂商') && uHarvest.content.includes('azure_claude'));
    assert.ok(uHarvest && !uHarvest.content.includes('list_credentials') && !uHarvest.content.includes('record_fact'));
    assert.ok(uHarvest && !/zhipu|moonshot|智谱|kimi|11\s*大/i.test(uHarvest.content));
    assert.ok(uPush?.content.includes('Claude on AWS') && uPush.content.includes('OpenRouter'));
    assert.ok(uPush && !/zhipu|moonshot|智谱|kimi|11\s*大/i.test(uPush.content));
    assert.ok(uCustom?.content.includes('这是用户改过的模板'));

    // Untouched 0.3.15 templates referencing record_fact / list_credentials should auto-upgrade to 0.4.8 contracts
    db.db
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('broadcast_templates', ?, ?)")
      .run(
        JSON.stringify([
          {
            id: 'builtin-funnel-inspect',
            name: '战况与出 Key 漏斗',
            content: '请只做事实汇报（本次不要新增 Worker），按以下 Markdown 表格简洁输出当前战况：\n| 阶段指标 | 当前数值 / 明细 |',
            category: 'inspect',
            auto_collect_delay_sec: 20,
            is_default: true,
            updated_at: '2026-12-08T00:00:00Z',
          },
          {
            id: 'builtin-prune-focus',
            name: '剪枝止损·聚火肥肉',
            content: '请立即调用 set_constraints 与 add_hint 对 Planner 和后续 Worker 做盘中剪枝止损：\n1. 立刻停止',
            category: 'steer',
            auto_collect_delay_sec: 0,
            is_default: false,
            updated_at: '2026-12-08T00:00:00Z',
          },
          {
            id: 'builtin-latest-paid-keys',
            name: '最新付费/可用 LLM Key 快报',
            content: '请立即联合查询 list_findings、list_credentials、list_facts...按 11 大供货厂商汇总本任务目前拿到的全部真实 LLM',
            category: 'harvest',
            auto_collect_delay_sec: 25,
            is_default: false,
            updated_at: '2026-12-08T00:00:00Z',
          },
          {
            id: 'builtin-wrapup-reload',
            name: '强制结单·转已完成',
            content: '1. 调用 record_fact 写入一条正式结单事实节点，内容为...prove_goal',
            category: 'wrapup',
            auto_collect_delay_sec: 0,
            is_default: false,
            updated_at: '2026-12-08T00:00:00Z',
          },
        ]),
        '2026-12-08T00:00:00Z',
      );
    const upgraded048 = db.listBroadcastTemplates();
    const u048Funnel = upgraded048.find((t) => t.id === 'builtin-funnel-inspect');
    const u048Prune = upgraded048.find((t) => t.id === 'builtin-prune-focus');
    const u048Latest = upgraded048.find((t) => t.id === 'builtin-latest-paid-keys');
    const u048Wrapup = upgraded048.find((t) => t.id === 'builtin-wrapup-reload');
    assert.ok(u048Funnel?.content.includes('graph_overview'));
    assert.ok(u048Prune?.content.includes('cancel_intent') && u048Prune.content.includes('steer_work'));
    assert.ok(u048Latest && !u048Latest.content.includes('list_credentials') && u048Latest.content.includes('node_detail'));
    assert.ok(u048Wrapup && !u048Wrapup.content.includes('record_fact') && u048Wrapup.content.includes('cancel_intent'));

    const reset = db.loadBroadcastTemplatePresets('reset');
    assert.equal(reset.length, 10);
    assert.ok(!reset.some((t) => t.id === custom.id));

    // Legacy custom 'LLM凭据管理员查漏用' + pre-bounded ROI verdict upgrade cleanly without duplicates
    db.db
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('broadcast_templates', ?, ?)")
      .run(
        JSON.stringify([
          {
            id: 'builtin-roi-verdict',
            name: 'ROI 价值裁决·留机还是换批',
            category: 'inspect',
            auto_collect_delay_sec: 0,
            content: '请仅做只读态势评估，调用 graph_overview、list_untested_assets、list_findings 与 list_facts',
            is_default: true,
            updated_at: '2026-12-08T00:00:00Z',
          },
          {
            id: '71deb276-ef7c-4a11-8636-a7cbb4f5579d',
            name: 'LLM凭据管理员查漏用',
            category: 'custom',
            auto_collect_delay_sec: 20,
            content: '你是 LLM 凭据管理员。判断本次报告里有没有"还没登记过"的 LLM API Key\nNEW_KEYS: yes',
            is_default: false,
            updated_at: '2026-12-09T00:00:00Z',
          },
        ]),
        '2026-12-09T00:00:00Z',
      );
    const migratedCustom = db.listBroadcastTemplates();
    assert.equal(migratedCustom.length, 2);
    assert.ok(migratedCustom[0].content.includes('page_size≤30'));
    assert.equal(migratedCustom[1].id, 'builtin-cred-admin-diff');
    assert.equal(migratedCustom[1].category, 'harvest');
    assert.equal(migratedCustom[1].auto_collect_delay_sec, 25);
    assert.ok(migratedCustom[1].content.includes('az_claude') && migratedCustom[1].content.includes('artex-creds'));
  } finally {
    db.close();
  }
});

test('FleetDB.seedDefaultTaskTemplates inserts 收割LLM凭据 on fresh DB and upgrades legacy row preserving UUID', () => {
  const db = new FleetDB(':memory:', crypto.randomBytes(32));
  try {
    assert.equal(db.listTaskTemplates().length, 0);
    const first = db.seedDefaultTaskTemplates();
    assert.deepEqual(first, { inserted: 1, upgraded: 0 });
    const list1 = db.listTaskTemplates();
    assert.equal(list1.length, 1);
    assert.equal(list1[0].name, '收割LLM凭据');
    assert.equal(list1[0].category, 'LLM 凭据收割');
    assert.ok(list1[0].description.includes('add_credential') && list1[0].description.includes('Canary'));
    assert.deepEqual(db.seedDefaultTaskTemplates(), { inserted: 0, upgraded: 0 });

    // Simulate Master's pre-upgrade row with fixed UUID -> must preserve exact id
    const fixedId = '79f393d7-f112-4114-987c-b04130cb15e9';
    db.db.prepare('DELETE FROM task_templates').run();
    db.db
      .prepare(
        `INSERT INTO task_templates (
          id, name, category, name_template, description, goal,
          intercept_rules_json, credentials_json, linked_task_hint,
          scope_mode, timeout_seconds, plan_heartbeat_seconds, target_gate, target_gate_mode,
          seed_first_intent, llm_rotate, coverage_enabled, llm_template_ids_json, created_at, updated_at
        ) VALUES (?, '收割LLM凭据', '', '{target}', ?, '旧版goal', '[]', '[]', '', 'auto', 0, 600, 0, 'off', 0, 1, 1, '["tpl-a"]', '2026-12-06T00:00:00Z', '2026-12-15T00:00:00Z')`,
      )
      .run(fixedId, '1. 重点查看「实例明细_新批」\n5. 立即调用 report_finding 登记完整未脱敏明文');
    const up = db.seedDefaultTaskTemplates();
    assert.deepEqual(up, { inserted: 0, upgraded: 1 });
    const upgradedTpl = db.getTaskTemplate(fixedId);
    assert.ok(upgradedTpl);
    assert.equal(upgradedTpl.id, fixedId);
    assert.equal(upgradedTpl.category, 'LLM 凭据收割');
    assert.deepEqual(upgradedTpl.llm_template_ids, ['tpl-a']);
    assert.ok(
      upgradedTpl.description.includes('add_credential') &&
        upgradedTpl.description.includes('Canary') &&
        upgradedTpl.description.includes('大锅饭') &&
        upgradedTpl.description.includes('同机 AI 伴生栈关联核查') &&
        upgradedTpl.description.includes('云配置多项目只读关联盘点'),
    );
    assert.ok(upgradedTpl.goal.includes('api.deepseek.com'));
    assert.ok(!/zhipu|moonshot|智谱|kimi|11\s*大/i.test(upgradedTpl.goal));
    assert.deepEqual(db.seedDefaultTaskTemplates(), { inserted: 0, upgraded: 0 });
  } finally {
    db.close();
  }
});

test('listCredentialCandidateActivities recovers ASIA and JQQJ99 Azure Foundry historical records', () => {
  const db = new FleetDB(':memory:', crypto.randomBytes(32));
  try {
    const node = db.createNode({ name: 'node-1', host: '10.0.0.1' });
    const asiaTag = 'ASIA' + 'CANDIDATE1234567';
    const foundryTag = 'DemoPrefix1234567890' + 'JQQJ99' + 'Suffix123456';
    const baseAct = {
      node_id: node.id,
      node_name: node.name,
      task_id: '1',
      session_key: 'intent:1',
      intent_id: '1',
      worker: 'worker',
      main_seg: 0,
      seq: 1,
      ts: '2026-12-08T01:00:00Z',
      kind: 'tool_result',
      tool: 'Bash',
      summary: 'cred check',
      detail: '',
      is_error: false,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      raw_json: '{}',
      archived_at: '2026-12-08T01:00:00Z',
    };
    db.upsertArchivedActivities([
      { ...baseAct, seq: 1, detail: `AccessKeyId=${asiaTag}` },
      { ...baseAct, seq: 2, ts: '2026-12-08T01:01:00Z', detail: `apiKey=${foundryTag}` },
    ]);
    const candidates = db.listCredentialCandidateActivities();
    assert.ok(candidates.some((c) => c.detail.includes(asiaTag)));
    assert.ok(candidates.some((c) => c.detail.includes(foundryTag)));
  } finally {
    db.close();
  }
});

test('classifyArchivedActivityCredSignal, cred_signal v2 partial index, main highlights index, legacy backfill, and version bumps work accurately', () => {
  assert.equal(classifyArchivedActivityCredSignal('thinking', 'sk-proj-ignored', 'sk-proj-ignored'), 0);
  assert.equal(classifyArchivedActivityCredSignal('tool_result', '', 'class="sk-image-color sk-btn-primary"'), 0);
  assert.equal(classifyArchivedActivityCredSignal('tool_result', '', 'status=task-123 ok'), 0);
  assert.equal(classifyArchivedActivityCredSignal('tool_result', '', 'Timezone Asia/Shanghai and lowercase aiza prose akia'), 0);
  assert.equal(classifyArchivedActivityCredSignal('tool_result', '', 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig'), 0);
  assert.equal(classifyArchivedActivityCredSignal('tool_result', '', 'KEY=sk-AbCdEfGhIjKlMnOpQrStUvWxYz123456'), 1);
  assert.equal(
    classifyArchivedActivityCredSignal(
      'result',
      '',
      '| endpoint | key |\n| --- | --- |\n| https://gw.example.com/v1 | custom-tok-1234567890 |',
    ),
    1,
  );
  assert.equal(
    classifyArchivedActivityCredSignal('tool_use', 'report_finding', 'OPENAI_API_KEY=sk-' + 'proj-AlphaBeta1234567890'),
    2,
  );
  assert.equal(classifyArchivedActivityCredSignal('tool_result', '', 'AWS_ACCESS_KEY_ID=AK' + 'IAIOSFODNN7EXAMPLE'), 2);
  assert.equal(classifyArchivedActivityCredSignal('tool_result', '', 'AWS_ACCESS_KEY_ID=AS' + 'IACANDIDATE1234567'), 2);
  assert.equal(classifyArchivedActivityCredSignal('tool_result', '', 'AI' + 'zaSyDummyKeyValue1234567890ABCDEFGHIJ'), 2);
  assert.equal(classifyArchivedActivityCredSignal('text', '', 'https://demo.openai.azure.com/openai/v1'), 2);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-cred-signal-'));
  const dbPath = path.join(dir, 'fleet.db');
  const masterKey = crypto.randomBytes(32);
  let db = new FleetDB(dbPath, masterKey);
  try {
    const node = db.createNode({ name: 'node-idx', host: '10.0.0.9' });
    const hiKey = 'sk-proj-' + 'IndexedKeyValue1234567890ABCD';
    const loSk = 'KEY=sk-' + 'AbCdEfGhIjKlMnOpQrStUvWxYz123456';
    const base = {
      node_id: node.id,
      node_name: node.name,
      task_id: '1',
      session_key: 'intent:1',
      intent_id: '1',
      worker: 'worker',
      main_seg: 0,
      kind: 'tool_result',
      tool: 'Bash',
      is_error: false,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      raw_json: '{"big":"blob"}',
      archived_at: '2026-12-09T01:00:00Z',
    };
    const ver0 = db.getCredentialExtractVersion();
    db.upsertArchivedActivities([
      { ...base, seq: 1, ts: '2026-12-09T01:00:00Z', summary: 'noise', detail: 'Timezone Asia/Shanghai sk-image-color' },
    ]);
    assert.equal(
      db.getCredentialExtractVersion(),
      ver0,
      'Non-credential tool_result rows must not invalidate rawExtractedCache version',
    );

    db.upsertArchivedActivities([
      { ...base, seq: 2, ts: '2026-12-09T01:01:00Z', summary: 'hi', detail: `OPENAI_API_KEY=${hiKey}` },
      { ...base, seq: 3, ts: '2026-12-09T01:02:00Z', summary: 'generic sk', detail: loSk },
      { ...base, session_key: 'main:0', intent_id: '', worker: 'mainagent', kind: 'text', seq: 4, ts: '2026-12-09T01:03:00Z', summary: 'main text', detail: 'main summary output' },
    ]);
    const ver1 = db.getCredentialExtractVersion();
    assert.ok(ver1 > ver0, 'Inserting cred_signal>0 activities bumps extract version');

    // Re-upserting with empty detail must preserve existing cred_signal=2
    db.upsertArchivedActivities([
      { ...base, seq: 2, ts: '2026-12-09T01:01:00Z', summary: 'hi', detail: '' },
    ]);

    const candidates = db.listCredentialCandidateActivities();
    assert.deepEqual(
      candidates.map((c) => c.seq),
      [2, 3],
      'Expected high-signal seq 2 before generic sk seq 3 and zero noise seq 1',
    );
    assert.equal(candidates[0].raw_json, '{}', 'Candidate read must omit persisted raw_json blob');

    const recent = db.listRecentActivitiesForIntel({ limit: 10 });
    assert.equal(recent.length, 4);
    assert.equal(recent[0].raw_json, '{}', 'Intel read must omit persisted raw_json blob');

    const mainHl = db.listMainActivitiesForHighlights();
    assert.deepEqual(mainHl.map((m) => m.seq), [4], 'Must return only main/main:* text/result rows');

    // Verify SQLite query planner uses partial indexes instead of full table SCAN
    const credPlan = (
      db.db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT node_id FROM archived_activities WHERE cred_signal > 0 ORDER BY cred_signal DESC, ts DESC, seq DESC LIMIT 100`,
        )
        .all() as Array<{ detail?: string }>
    )
      .map((r) => String(r.detail || ''))
      .join(' | ');
    assert.ok(credPlan.includes('idx_archived_act_cred_signal'), `Unexpected query plan: ${credPlan}`);
    assert.ok(!credPlan.includes('SCAN archived_activities'), `Must not full-scan archived_activities: ${credPlan}`);

    const hlPlan = (
      db.db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT node_id FROM archived_activities WHERE (session_key = 'main' OR session_key LIKE 'main:%') AND kind IN ('text', 'result') ORDER BY ts DESC, seq DESC LIMIT 100`,
        )
        .all() as Array<{ detail?: string }>
    )
      .map((r) => String(r.detail || ''))
      .join(' | ');
    assert.ok(
      hlPlan.includes('USING INDEX idx_archived_act_main_highlights') && !hlPlan.includes('USE TEMP B-TREE'),
      `Highlights must use partial index without temp B-tree: ${hlPlan}`,
    );

    // Unchanged snapshot & session_index credentials must keep version constant; real changes must bump it
    const verBeforeSnap = db.getCredentialExtractVersion();
    db.upsertSnapshot({
      node_id: node.id,
      synced_at: '2026-12-09T01:05:00Z',
      stats: {},
      tasks: [],
      findings: [{ id: 1, detail: 'initial' }],
      finding_stats: {},
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });
    const verAfterSnap1 = db.getCredentialExtractVersion();
    assert.ok(verAfterSnap1 > verBeforeSnap);
    db.upsertSnapshot({
      node_id: node.id,
      synced_at: '2026-12-09T01:06:00Z',
      stats: { changed: true },
      tasks: [],
      findings: [{ id: 1, detail: 'initial' }],
      finding_stats: {},
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });
    assert.equal(db.getCredentialExtractVersion(), verAfterSnap1, 'Unchanged findings should not bump extract version');

    db.upsertSessionIndex({
      node_id: node.id,
      task_id: '1',
      node_name: node.name,
      task_name: 'T1',
      task_status: 'running',
      goal_preview: '',
      main_session_count: 1,
      current_main_seg: 0,
      worker_count: 1,
      active_worker_count: 1,
      failed_worker_count: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      last_activity_seq: 3,
      last_activity_ts: '2026-12-09T01:02:00Z',
      last_activity_summary: '',
      last_worker: 'worker',
      has_pending_intercept: false,
      archived_count: 3,
      credentials: [],
      milestones: [],
      collected_at: '2026-12-09T01:05:00Z',
      error: '',
    });
    const verAfterSess1 = db.getCredentialExtractVersion();
    db.upsertSessionIndex({
      node_id: node.id,
      task_id: '1',
      node_name: node.name,
      task_name: 'T1',
      task_status: 'running',
      goal_preview: '',
      main_session_count: 1,
      current_main_seg: 0,
      worker_count: 1,
      active_worker_count: 1,
      failed_worker_count: 0,
      input_tokens: 100,
      output_tokens: 50,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      last_activity_seq: 3,
      last_activity_ts: '2026-12-09T01:02:00Z',
      last_activity_summary: 'moved',
      last_worker: 'worker',
      has_pending_intercept: false,
      archived_count: 3,
      credentials: [],
      milestones: [],
      collected_at: '2026-12-09T01:06:00Z',
      error: '',
    });
    assert.equal(db.getCredentialExtractVersion(), verAfterSess1, 'Unchanged session credentials should not bump extract version');

    db.upsertTaskReport({
      node_id: node.id,
      task_id: '1',
      node_name: node.name,
      task_name: 'T1',
      task_status: 'done',
      findings_count: 1,
      markdown: '# final report',
      fetched_at: '2026-12-09T01:07:00Z',
      error: '',
    });
    assert.ok(db.getCredentialExtractVersion() > verAfterSess1, 'Non-empty report must bump extract version');

    // Simulate v1 DB upgrade -> v2 triggers automatic resetAll backfill and clears old v1 false positives
    db.db.exec('UPDATE archived_activities SET cred_signal = 1 WHERE seq = 1');
    db.db.exec("UPDATE settings SET value = '1' WHERE key = 'archived_cred_signal_version'");
    db.close();

    db = new FleetDB(dbPath, masterKey);
    const backfilled = db.listCredentialCandidateActivities();
    assert.deepEqual(
      backfilled.map((c) => c.seq),
      [2, 3],
      'Startup v1->v2 migration must reset stale signals and keep only real v2 candidates',
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
