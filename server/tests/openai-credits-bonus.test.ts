import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import { loadConfig } from '../config.js';
import { probeCredentialLive, type ProbeHttpRequestFn } from '../credential-prober.js';
import {
  assessOpenAiCreditsRisk,
  isOpenAiCreditsBonusHighRisk,
} from '../credential-supply-format.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { computeCredentialTagKey, extractCredentialsAndKeys, renderCredentialsExport } from '../phase3.js';
import { createApiApp } from '../routes.js';
import { TunnelManager } from '../tunnel.js';
import type { AggregatedCredentialItem } from '../types.js';

function makeOaiItem(secret: string, aiTag?: AggregatedCredentialItem['ai_tag']): AggregatedCredentialItem {
  return {
    id: `cred:${secret.slice(0, 12)}`,
    source: 'session_extract',
    kind: 'openai_key',
    provider_group: 'oai',
    label: 'OpenAI Key',
    domain: '',
    username: '',
    secret,
    note: '',
    sources: [{ node_id: 'n1', node_name: 'node-1', task_id: '1', task_name: 'S1' }],
    ai_tag: aiTag,
  };
}

test('assessOpenAiCreditsRisk classifies OpenAI tiers, sk-admin verdicts, and skips non-OpenAI providers', () => {
  const k = 'sk-proj-' + 'AlphaBetaGammaDelta1234567890ABCD';

  // Confirmed bonus via sk-admin
  const confirmedBonus = assessOpenAiCreditsRisk(
    makeOaiItem(k, {
      tier: 'free',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: '实锤赠金福利',
      credits_bonus_status: 'confirmed_bonus',
    }),
  );
  assert.equal(confirmedBonus?.level, 'confirmed_bonus');
  assert.equal(confirmedBonus?.isHighRiskOrConfirmed, true);

  // Confirmed real paid billing via sk-admin
  const confirmedPaid = assessOpenAiCreditsRisk(
    makeOaiItem(k, {
      tier: 'paid',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: 'AdminKey实测真付费',
      credits_bonus_status: 'confirmed_paid',
    }),
  );
  assert.equal(confirmedPaid?.level, 'confirmed_paid');
  assert.equal(confirmedPaid?.isHighRiskOrConfirmed, false);

  // OpenAI Tier 1 -> high risk
  const t1 = assessOpenAiCreditsRisk(
    makeOaiItem(k, {
      tier: 'paid',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: 'ok',
      rate_limit_tpm: 200_000,
      rate_limit_rpm: 500,
    }),
  );
  assert.equal(t1?.level, 'high_risk');
  assert.equal(t1?.isHighRiskOrConfirmed, true);
  assert.match(t1?.badge || '', /T1/);

  // OpenAI Tier 2 -> high risk
  const t2 = assessOpenAiCreditsRisk(
    makeOaiItem(k, {
      tier: 'paid',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: 'ok',
      rate_limit_tpm: 2_000_000,
      rate_limit_rpm: 2_000,
    }),
  );
  assert.equal(t2?.level, 'high_risk');
  assert.equal(t2?.isHighRiskOrConfirmed, true);

  // OpenAI Tier 3 -> unverifiable but not auto-filtered as high-risk
  const t3 = assessOpenAiCreditsRisk(
    makeOaiItem(k, {
      tier: 'paid',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: 'ok',
      rate_limit_tpm: 4_000_000,
      rate_limit_rpm: 3_500,
    }),
  );
  assert.equal(t3?.level, 'unverifiable');
  assert.equal(t3?.isHighRiskOrConfirmed, false);

  // OpenAI Tier 5 -> low risk
  const t5 = assessOpenAiCreditsRisk(
    makeOaiItem(k, {
      tier: 'paid',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: 'ok',
      rate_limit_tpm: 30_000_000,
      rate_limit_rpm: 10_000,
    }),
  );
  assert.equal(t5?.level, 'low_risk');
  assert.equal(t5?.isHighRiskOrConfirmed, false);

  // Unprobed OpenAI without rate-limit headers -> conservative high-risk
  const unprobed = assessOpenAiCreditsRisk(makeOaiItem(k));
  assert.equal(unprobed?.level, 'unverifiable');
  assert.equal(unprobed?.isHighRiskOrConfirmed, true);

  // Azure OpenAI is unaffected
  const azureRisk = assessOpenAiCreditsRisk({
    kind: 'azure_openai_key',
    provider_group: 'azure',
    secret: 'https://demo.cognitiveservices.azure.com|0123456789abcdef0123456789abcdef',
  });
  assert.equal(azureRisk, null);
});

test('probeCredentialLive detects OpenAI sk-admin zero-cost bonus vs paid billing and extracts sk-admin keys', async () => {
  const adminKey = 'sk-admin-LiveOrgAuditKey1234567890abcdefXYZ';

  // Verify extraction recognizes sk-admin- as openai_key without duplicating into generic_sk
  const extracted = extractCredentialsAndKeys(
    [],
    [
      {
        node_id: 'n1',
        node_name: 'node-1',
        task_id: '1',
        seq: 1,
        session_key: 'main',
        intent_id: '',
        worker: 'mainagent',
        main_seg: 0,
        ts: new Date().toISOString(),
        kind: 'tool_result',
        tool: 'bash',
        is_error: false,
        summary: `OPENAI_ADMIN_KEY=${adminKey}`,
        detail: `OPENAI_ADMIN_KEY=${adminKey}`,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: new Date().toISOString(),
      },
    ],
  );
  assert.equal(extracted.filter((c) => c.secret === adminKey).length, 1);
  assert.equal(extracted.find((c) => c.secret === adminKey)?.kind, 'openai_key');

  // Case A: 7-day tokens > 0 with $0 costs -> confirmed_bonus
  const bonusHttp: ProbeHttpRequestFn = async ({ url }) => {
    if (url.includes('/organization/usage/completions')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ data: [{ results: [{ input_tokens: 180_000, output_tokens: 45_000 }] }] }),
      };
    }
    if (url.includes('/organization/costs')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ data: [{ results: [{ amount: { value: 0, currency: 'usd' } }] }] }),
      };
    }
    return { status: 404, headers: {}, body: '{}' };
  };
  const bonusRes = await probeCredentialLive(makeOaiItem(adminKey), { httpRequest: bonusHttp });
  assert.equal(bonusRes.probed, true);
  assert.equal(bonusRes.tier, 'free');
  assert.equal(bonusRes.credits_bonus_status, 'confirmed_bonus');
  assert.match(bonusRes.summary, /实锤赠金福利/);

  // Case B: 7-day real USD billing > 0 -> confirmed_paid
  const paidHttp: ProbeHttpRequestFn = async ({ url }) => {
    if (url.includes('/organization/usage/completions')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ data: [{ results: [{ input_tokens: 500_000, output_tokens: 120_000 }] }] }),
      };
    }
    if (url.includes('/organization/costs')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ data: [{ results: [{ amount: { value: 18.42, currency: 'usd' } }] }] }),
      };
    }
    return { status: 404, headers: {}, body: '{}' };
  };
  const paidRes = await probeCredentialLive(makeOaiItem(adminKey), { httpRequest: paidHttp });
  assert.equal(paidRes.probed, true);
  assert.equal(paidRes.tier, 'paid');
  assert.equal(paidRes.credits_bonus_status, 'confirmed_paid');
  assert.match(paidRes.summary, /\$18\.42/);

  // Case C: 401 -> invalid
  const deadHttp: ProbeHttpRequestFn = async () => ({
    status: 401,
    headers: {},
    body: JSON.stringify({ error: { message: 'Incorrect API key provided' } }),
  });
  const deadRes = await probeCredentialLive(makeOaiItem(adminKey), { httpRequest: deadHttp });
  assert.equal(deadRes.probed, true);
  assert.equal(deadRes.tier, 'invalid');
});

test('DB persistence, CSV export columns, and exclude_openai_bonus_risk=1 export filter work end-to-end', async (t) => {
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(':memory:', masterKey);
  const config = { ...loadConfig(), adminPassword: 'test-admin-password' };
  const tunnels = new TunnelManager(db);
  const client = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, client);
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient: client, orchestrator });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  t.after(async () => {
    tunnels.closeAll();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
  });

  const kLowTier = 'sk-proj-' + 'TierOneBonusRisk9X8m7Q6w5R4t3Y2u';
  const kHighTier = 'sk-proj-' + 'TierFiveEnterprise7K5j3H9g2F4d6S8a';
  const kConfirmedBonus = 'sk-admin-ConfirmedBonusOrg8M4n6B2v9C7x5Z3q';
  const kAzure = 'https://prod-demo.cognitiveservices.azure.com|9f8e7d6c5b4a39281726354453627180';

  const items: AggregatedCredentialItem[] = [
    makeOaiItem(kLowTier),
    makeOaiItem(kHighTier),
    makeOaiItem(kConfirmedBonus),
    {
      id: 'cred:azure',
      source: 'session_extract',
      kind: 'azure_openai_key',
      provider_group: 'azure',
      label: 'Azure OpenAI',
      domain: 'prod-demo.cognitiveservices.azure.com',
      username: '',
      secret: kAzure,
      note: '',
      sources: [{ node_id: 'manual', node_name: '手动入库', task_id: 'manual', task_name: '手动补录' }],
    },
  ];
  db.upsertManualCredentials(items);

  db.upsertCredentialAiTags([
    {
      cred_key_hash: computeCredentialTagKey(items[0]),
      tier: 'paid',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: '实测付费可用·gpt-4o-mini',
      context_hash: 'h1',
      model_used: 'probe:deep',
      rate_limit_tpm: 200_000,
      rate_limit_rpm: 500,
      updated_at: new Date().toISOString(),
    },
    {
      cred_key_hash: computeCredentialTagKey(items[1]),
      tier: 'paid',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: '实测付费可用·gpt-5',
      context_hash: 'h2',
      model_used: 'probe:deep',
      rate_limit_tpm: 30_000_000,
      rate_limit_rpm: 10_000,
      updated_at: new Date().toISOString(),
    },
    {
      cred_key_hash: computeCredentialTagKey(items[2]),
      tier: 'free',
      sub_provider: 'OpenAI',
      base_url: '',
      summary: '实锤赠金福利(7日225ktok/$0扣费)',
      context_hash: 'h3',
      model_used: 'probe:deep',
      credits_bonus_status: 'confirmed_bonus',
      updated_at: new Date().toISOString(),
    },
  ]);

  // Verify DB round-trip of credits_bonus_status
  const tagMap = db.getCredentialAiTagsMap();
  assert.equal(tagMap.get(computeCredentialTagKey(items[2]))?.credits_bonus_status, 'confirmed_bonus');

  // Verify CSV columns include openai_tier and openai_credits_risk
  const csvAll = renderCredentialsExport(db.listManualCredentials(), 'csv');
  assert.match(csvAll.split('\n')[0], /openai_tier,openai_credits_risk$/);
  assert.match(csvAll, /confirmed_bonus/);
  assert.match(csvAll, /约 Tier 5/);

  // Verify HTTP export filter exclude_openai_bonus_risk=1
  const loginRes = await fetch(`${baseUrl}/api/panel-auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: config.adminPassword }),
  });
  const { token } = (await loginRes.json()) as { token: string };
  const expRes = await fetch(
    `${baseUrl}/api/sessions/credentials/export?format=csv&exclude_openai_bonus_risk=1`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  assert.equal(expRes.status, 200);
  const expCsv = await expRes.text();
  assert.equal(expCsv.includes(kLowTier), false, 'Tier 1 OpenAI should be excluded');
  assert.equal(expCsv.includes(kConfirmedBonus), false, 'Confirmed bonus sk-admin should be excluded');
  assert.equal(expCsv.includes(kHighTier), true, 'Tier 5 OpenAI should be kept');
  assert.equal(expCsv.includes(kAzure), true, 'Azure OpenAI should be kept');
  assert.equal(isOpenAiCreditsBonusHighRisk(items[3]), false);
});
