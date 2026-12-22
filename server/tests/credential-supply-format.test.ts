import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  CORE_SUPPLY_GROUP_SET,
  SUPPLY_ONLY_GROUP_SET,
  SUPPLY_PROVIDER_ORDER,
  buildSupplyBatchPayload,
  estimateProviderTierAdvice,
  formatCompactRateLimit,
  formatSupplyLine,
  inferSupplyProviderKey,
  isNonAiMiscCredential,
  parseAwsCredential,
  parseAzureCredential,
  parseVertexCredential,
  type SupplyCredentialLike,
} from '../credential-supply-format.js';

function mkHex(seed: string): string {
  return crypto.createHash('md5').update(seed).digest('hex');
}

function makeItem(overrides: Partial<SupplyCredentialLike> & { secret: string }): SupplyCredentialLike {
  return {
    id: 'cred-1',
    source: 'session_extract',
    kind: 'generic_sk',
    label: 'Key',
    domain: '',
    username: '',
    ...overrides,
  };
}

test('inferSupplyProviderKey maps all 15 provider groups matching supply form & Option A pool visibility', () => {
  const oaiKey = ['sk-proj-', 'SupplyTestOpenAi1234567890'].join('');
  const legacyOai = ['sk-', 'LegacyOpenAiToken1234567890'].join('');
  const relaySk = ['sk-', 'ThirdPartyRelay1234567890'].join('');
  const deepseekSk = ['sk-', 'DeepSeekLiveToken1234567890'].join('');
  const moonshotSk = ['sk-', 'MoonshotLiveToken1234567890'].join('');
  const xaiKey = ['xai-', 'XaiGrokSupplyTestKey1234567890abcd'].join('');
  const antKey = ['sk-ant-api03-', 'AnthropicSupply1234567890'].join('');
  const orKey = ['sk-or-v1-', mkHex('openrouter-1'), mkHex('openrouter-2')].join('');
  const geminiKey = ['AIza', 'SyDemoSupplyTestKey123456789012345'].join('');
  const zhipuKey = `${mkHex('zhipu-id')}.${mkHex('zhipu-sec').slice(0, 16)}`;
  const azHex = mkHex('az-key');
  const abskKey = ['ABSK', 'SampleTokenValue1234567890abcdef'].join('');
  const vertexKey = ['AQ.Ab8', 'VertexExpressSupply1234567890abcde'].join('');

  assert.deepEqual(
    [...SUPPLY_PROVIDER_ORDER],
    [
      'aws',
      'ant',
      'oai',
      'azure_oai',
      'azure_claude',
      'gemini',
      'vertex',
      'or',
      'deepseek',
      'zhipu',
      'moonshot',
      'xai',
      'other_ai',
      'sk',
      'other',
    ],
  );
  assert.equal(CORE_SUPPLY_GROUP_SET.size, 8);
  for (const core of ['aws', 'ant', 'oai', 'azure_oai', 'azure_claude', 'gemini', 'vertex', 'or'] as const) {
    assert.equal(CORE_SUPPLY_GROUP_SET.has(core), true);
  }
  for (const secondary of ['deepseek', 'zhipu', 'moonshot', 'xai', 'other_ai', 'sk', 'other'] as const) {
    assert.equal(CORE_SUPPLY_GROUP_SET.has(secondary), false);
  }
  assert.equal(SUPPLY_ONLY_GROUP_SET.size, 12);
  assert.equal(SUPPLY_ONLY_GROUP_SET.has('deepseek'), true);
  assert.equal(SUPPLY_ONLY_GROUP_SET.has('zhipu'), true);
  assert.equal(SUPPLY_ONLY_GROUP_SET.has('moonshot'), true);
  assert.equal(SUPPLY_ONLY_GROUP_SET.has('xai'), true);

  assert.equal(inferSupplyProviderKey(makeItem({ kind: 'openai_key', provider_group: 'oai', secret: oaiKey })), 'oai');
  assert.equal(
    inferSupplyProviderKey(
      makeItem({
        kind: 'generic_sk',
        provider_group: 'sk',
        secret: legacyOai,
        ai_tag: { tier: 'paid', sub_provider: 'OpenAI', base_url: '', summary: '实测付费可用' },
      }),
    ),
    'oai',
  );
  assert.equal(inferSupplyProviderKey(makeItem({ kind: 'gemini_key', provider_group: 'gemini', secret: geminiKey })), 'gemini');
  assert.equal(inferSupplyProviderKey(makeItem({ kind: 'anthropic_key', provider_group: 'ant', secret: antKey })), 'ant');
  assert.equal(inferSupplyProviderKey(makeItem({ kind: 'openrouter_key', provider_group: 'or', secret: orKey })), 'or');
  assert.equal(
    inferSupplyProviderKey(
      makeItem({
        kind: 'generic_sk',
        provider_group: 'sk',
        secret: deepseekSk,
        ai_tag: { tier: 'paid', sub_provider: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', summary: '实测DeepSeek可用' },
      }),
    ),
    'deepseek',
  );
  assert.equal(inferSupplyProviderKey(makeItem({ kind: 'zhipu_key', provider_group: 'zhipu', secret: zhipuKey })), 'zhipu');
  assert.equal(
    inferSupplyProviderKey(
      makeItem({
        kind: 'generic_sk',
        provider_group: 'sk',
        secret: moonshotSk,
        ai_tag: { tier: 'paid', sub_provider: 'Moonshot', base_url: 'https://api.moonshot.cn/v1', summary: '可用' },
      }),
    ),
    'moonshot',
  );
  assert.equal(inferSupplyProviderKey(makeItem({ kind: 'xai_key', provider_group: 'xai', secret: xaiKey })), 'xai');
  assert.equal(
    inferSupplyProviderKey(makeItem({ source: 'task_credentials', kind: 'account', provider_group: 'other', secret: xaiKey })),
    'xai',
  );
  assert.equal(
    inferSupplyProviderKey(
      makeItem({
        kind: 'azure_openai_key',
        provider_group: 'azure',
        secret: `https://demo-oai.cognitiveservices.azure.com|${azHex}|v1`,
      }),
    ),
    'azure_oai',
  );
  assert.equal(
    inferSupplyProviderKey(
      makeItem({
        kind: 'azure_openai_key',
        provider_group: 'azure',
        secret: `https://demo-foundry.services.ai.azure.com/anthropic/v1/messages|${azHex}|v1`,
        ai_tag: { sub_provider: 'Azure Claude', base_url: 'https://demo-foundry.services.ai.azure.com/anthropic/v1/messages' },
      }),
    ),
    'azure_claude',
  );
  assert.equal(
    inferSupplyProviderKey(makeItem({ kind: 'aws_bedrock_key', provider_group: 'aws', secret: `${abskKey}|us-east-1` })),
    'aws',
  );
  assert.equal(
    inferSupplyProviderKey(makeItem({ kind: 'vertex_api_key', provider_group: 'vertex', secret: vertexKey })),
    'vertex',
  );
  assert.equal(
    inferSupplyProviderKey(
      makeItem({
        kind: 'generic_sk',
        provider_group: 'sk',
        secret: relaySk,
        ai_tag: { tier: 'paid', sub_provider: 'NewAPI中转', base_url: 'https://relay.example.org/v1', summary: '可用' },
      }),
    ),
    'sk',
  );
  assert.equal(
    inferSupplyProviderKey(
      makeItem({
        kind: 'relay_api_key',
        provider_group: 'other',
        secret: `relay|https://relay.example.org/v1|${relaySk}`,
        ai_tag: { tier: 'paid', sub_provider: '中转(relay.example.org)', base_url: 'https://relay.example.org/v1' },
      }),
    ),
    'sk',
  );
  assert.equal(
    inferSupplyProviderKey(
      makeItem({ kind: 'groq_key', provider_group: 'other', secret: ['gsk_', 'GroqTestKey12345678901234'].join('') }),
    ),
    'other_ai',
  );
});

test('Option A: rescues official AI platform_token/task_credentials, keeps Key+URL relays & paid gateways visible, and folds weak gateways + URL-less orphan sk', () => {
  const zhipuKey = `${mkHex('zhipu-tok')}.${mkHex('zhipu-tok-s').slice(0, 16)}`;
  const zhipuPlatformTok = makeItem({
    kind: 'platform_token',
    provider_group: 'other',
    secret: `token|https://open.bigmodel.cn|${zhipuKey}`,
  });
  assert.equal(inferSupplyProviderKey(zhipuPlatformTok), 'zhipu');
  assert.equal(isNonAiMiscCredential(zhipuPlatformTok), false);
  assert.equal(formatSupplyLine(zhipuPlatformTok, { strictSupply: true }), zhipuKey);

  const zaiPlatformTok = makeItem({
    kind: 'platform_token',
    provider_group: 'other',
    secret: `token|https://api.z.ai|${mkHex('zai-key')}`,
  });
  assert.equal(inferSupplyProviderKey(zaiPlatformTok), 'zhipu');
  assert.equal(isNonAiMiscCredential(zaiPlatformTok), false);

  const nvapiFromTaskCreds = makeItem({
    source: 'task_credentials',
    kind: 'account',
    domain: 'n8n.example.com',
    secret: ['nvapi-', 'TestNvidiaNimKey1234567890abcdef1234567890'].join(''),
  });
  assert.equal(inferSupplyProviderKey(nvapiFromTaskCreds), 'other_ai');
  assert.equal(isNonAiMiscCredential(nvapiFromTaskCreds), false);

  const mistralKey = makeItem({
    kind: 'generic_sk',
    secret: ['ms-', 'MistralTestKey1234567890abcdef'].join(''),
    ai_tag: { tier: 'paid', sub_provider: 'Mistral', base_url: 'https://api.mistral.ai/v1' },
  });
  assert.equal(inferSupplyProviderKey(mistralKey), 'other_ai');
  assert.equal(isNonAiMiscCredential(mistralKey), false);

  const paidGateway = makeItem({
    kind: 'llm_gateway',
    provider_group: 'other',
    secret: 'gateway|http://203.0.113.10:8080/v1|no-auth',
    ai_tag: { tier: 'paid', sub_provider: '免密网关', base_url: 'http://203.0.113.10:8080/v1', summary: 'gpt-6.3-astra可用' },
  });
  assert.equal(inferSupplyProviderKey(paidGateway), 'sk');
  assert.equal(isNonAiMiscCredential(paidGateway), false);

  const freeGateway = makeItem({
    kind: 'llm_gateway',
    provider_group: 'other',
    secret: 'gateway|http://203.0.113.11:11434/v1|no-auth',
    ai_tag: { tier: 'free', sub_provider: '免密网关', base_url: 'http://203.0.113.11:11434/v1', summary: '仅开源小模型' },
  });
  assert.equal(inferSupplyProviderKey(freeGateway), 'other');
  assert.equal(isNonAiMiscCredential(freeGateway), true);

  const urlLessOrphanSk = makeItem({
    kind: 'generic_sk',
    provider_group: 'sk',
    secret: ['sk-', 'OrphanNoUrlKey1234567890abcdef'].join(''),
    ai_tag: { tier: 'unverified', sub_provider: '通用/中转', base_url: '' },
  });
  assert.equal(inferSupplyProviderKey(urlLessOrphanSk), 'sk');
  assert.equal(isNonAiMiscCredential(urlLessOrphanSk), true);

  const urlPairedSk = makeItem({
    kind: 'generic_sk',
    provider_group: 'sk',
    secret: ['sk-', 'PairedRelayKey1234567890abcdef'].join(''),
    ai_tag: { tier: 'unverified', sub_provider: '中转', base_url: 'https://relay.example.net/v1' },
  });
  assert.equal(inferSupplyProviderKey(urlPairedSk), 'sk');
  assert.equal(isNonAiMiscCredential(urlPairedSk), false);

  const siteLoginAcct = makeItem({
    source: 'task_credentials',
    kind: 'account',
    domain: 'https://api.deepseek.com',
    secret: 'admin:secretpass123',
  });
  assert.equal(inferSupplyProviderKey(siteLoginAcct), 'other');
  assert.equal(isNonAiMiscCredential(siteLoginAcct), true);

  const nonAiPlatformTok = makeItem({
    kind: 'platform_token',
    secret: 'token|https://whatcrm.example.com|tok_nonai1234567890abcdef',
  });
  assert.equal(inferSupplyProviderKey(nonAiPlatformTok), 'other');
  assert.equal(isNonAiMiscCredential(nonAiPlatformTok), true);
});

test('buildSupplyBatchPayload outputs pure deduplicated keys with zero headers/remarks/domains', () => {
  const k1 = ['sk-proj-', 'PureBatchAlpha1234567890'].join('');
  const k2 = ['sk-proj-', 'PureBatchBeta0987654321'].join('');
  const items: SupplyCredentialLike[] = [
    makeItem({
      id: '1',
      kind: 'openai_key',
      provider_group: 'oai',
      domain: 'https://leaked-source.example.com',
      username: 'env',
      secret: k1,
      ai_tag: { tier: 'paid', sub_provider: 'OpenAI', base_url: '', summary: '实测付费可用·gpt-4o' },
    }),
    makeItem({
      id: '2',
      kind: 'openai_key',
      provider_group: 'oai',
      secret: k1, // duplicate key
    }),
    makeItem({
      id: '3',
      kind: 'openai_key',
      provider_group: 'oai',
      secret: k2,
      ai_tag: { tier: 'free', sub_provider: 'OpenAI', base_url: '', summary: '零余额429' },
    }),
  ];

  const supplyOut = buildSupplyBatchPayload(items, {
    mode: 'supply',
    strictSupply: true,
    withGroupHeaders: true,
    withMeta: true,
  });
  assert.equal(supplyOut.text, `${k1}\n${k2}`);
  assert.equal(supplyOut.includedCount, 2);
  assert.equal(supplyOut.text.includes('oai:'), false);
  assert.equal(supplyOut.text.includes('付费'), false);
  assert.equal(supplyOut.text.includes('leaked-source'), false);

  const auditOut = buildSupplyBatchPayload(
    [
      makeItem({
        id: '5',
        kind: 'zhipu_key',
        provider_group: 'zhipu',
        secret: `${mkHex('audit-zp')}.${mkHex('audit-zp-s').slice(0, 16)}`,
        ai_tag: { tier: 'paid', sub_provider: 'Zhipu', base_url: '', summary: '可用' },
      }),
      ...items,
      makeItem({
        id: '4',
        kind: 'gemini_key',
        provider_group: 'gemini',
        secret: ['AIza', 'AuditTestKey12345678901234567890123'].join(''),
        ai_tag: { tier: 'paid', sub_provider: 'Gemini', base_url: '', summary: '可用' },
      }),
      makeItem({
        id: '6',
        kind: 'aws_bedrock_key',
        provider_group: 'aws',
        secret: `${['ABSK', 'AuditPriority1234567890abcdef'].join('')}|us-east-1`,
        ai_tag: { tier: 'paid', sub_provider: 'AWS Bedrock', base_url: '', summary: '可用' },
      }),
    ],
    { mode: 'audit', withGroupHeaders: true, withMeta: true },
  );
  assert.ok(auditOut.text.includes('oai:\n'));
  assert.ok(auditOut.text.includes('付费/可用'));
  const awsPos = auditOut.text.indexOf('aws:\n');
  const oaiPos = auditOut.text.indexOf('oai:\n');
  const gemPos = auditOut.text.indexOf('gemini:\n');
  const zhipuPos = auditOut.text.indexOf('zhipu:\n');
  assert.ok(awsPos !== -1 && awsPos < oaiPos && oaiPos < gemPos && gemPos < zhipuPos);
});

test('parseAzureCredential handles compliant URLs, legacy openai.azure.com rejection, Claude path, and TPM/RPM formatting', () => {
  const azKey = mkHex('azure-supply-key');

  const cogFull = parseAzureCredential(
    makeItem({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://my-res.cognitiveservices.azure.com/openai/v1|${azKey}|v1`,
      ai_tag: {
        tier: 'paid',
        sub_provider: 'Azure OpenAI',
        rate_limit_tpm: 10000000,
        rate_limit_rpm: 10000,
      },
    }),
  );
  assert.equal(cogFull.urlStatus, 'ok');
  assert.equal(cogFull.formUrl, 'https://my-res.cognitiveservices.azure.com');
  assert.equal(cogFull.batchLine, `${azKey} https://my-res.cognitiveservices.azure.com 10000000 10000`);

  // Partial TPM without RPM must NOT emit trailing single number (form requires both together)
  const partialRate = parseAzureCredential(
    makeItem({
      kind: 'azure_openai_key',
      provider_group: 'azure',
      secret: `https://my-res.services.ai.azure.com/openai/v1|${azKey}|v1`,
      ai_tag: { rate_limit_tpm: 500000 },
    }),
  );
  assert.equal(partialRate.batchLine, `${azKey} https://my-res.services.ai.azure.com`);

  // Legacy *.openai.azure.com without verified cognitive upgrade -> rejected in strictSupply batch
  const legacyItem = makeItem({
    kind: 'azure_openai_key',
    provider_group: 'azure',
    secret: `https://old-oai.openai.azure.com|${azKey}|2025-01-04-preview`,
  });
  const parsedLegacy = parseAzureCredential(legacyItem);
  assert.equal(parsedLegacy.urlStatus, 'legacy_openai_only');
  assert.equal(parsedLegacy.inferredCognitiveUrl, 'https://old-oai.cognitiveservices.azure.com');
  assert.equal(formatSupplyLine(legacyItem, { strictSupply: true }), null);

  // Legacy *.openai.azure.com WITH verified cognitive base_url from prober -> compliant!
  const upgradedItem = makeItem({
    kind: 'azure_openai_key',
    provider_group: 'azure',
    secret: `https://old-oai.openai.azure.com|${azKey}|2025-01-04-preview`,
    ai_tag: { base_url: 'https://old-oai.cognitiveservices.azure.com' },
  });
  const parsedUpgraded = parseAzureCredential(upgradedItem);
  assert.equal(parsedUpgraded.urlStatus, 'ok');
  assert.equal(parsedUpgraded.formUrl, 'https://old-oai.cognitiveservices.azure.com');
  assert.equal(
    formatSupplyLine(upgradedItem, { strictSupply: true }),
    `${azKey} https://old-oai.cognitiveservices.azure.com`,
  );

  // Azure Claude preserves /anthropic/v1/messages
  const claudeItem = makeItem({
    kind: 'azure_openai_key',
    provider_group: 'azure',
    secret: `https://foundry-claude.services.ai.azure.com/anthropic/v1/messages|${azKey}|v1`,
    ai_tag: { sub_provider: 'Azure Claude', base_url: 'https://foundry-claude.services.ai.azure.com/anthropic/v1/messages' },
  });
  const parsedClaude = parseAzureCredential(claudeItem);
  assert.equal(parsedClaude.urlStatus, 'ok');
  assert.equal(parsedClaude.formGroup, 'azure_claude');
  assert.equal(parsedClaude.batchLine, `${azKey} https://foundry-claude.services.ai.azure.com/anthropic/v1/messages`);
});

test('parseAwsCredential and parseVertexCredential separate ABSK, AKIA, unsupported ASIA, ADC JSON, and Vertex Key', () => {
  const abskVal = ['ABSK', 'SampleToken1234567890abcdef123456'].join('');
  const abskItem = makeItem({
    kind: 'aws_bedrock_key',
    provider_group: 'aws',
    secret: `${abskVal}|us-west-2`,
  });
  const abskParsed = parseAwsCredential(abskItem);
  assert.equal(abskParsed.subtype, 'absk');
  assert.equal(abskParsed.accessKey, abskVal);
  assert.equal(abskParsed.region, 'us-west-2');
  assert.equal(abskParsed.formSupported, true);
  assert.equal(formatSupplyLine(abskItem, { strictSupply: true }), abskVal);

  const akiaVal = ['AKIA', 'SUPPLYTEST123456'].join('');
  const awsSk = ['AbCdEfGhIj', 'KlMnOpQrStUvWxYz0123456789+/'].join('');
  const akiaItem = makeItem({
    kind: 'aws_ak',
    provider_group: 'aws',
    secret: `${akiaVal}|${awsSk}|us-east-1`,
  });
  const akiaParsed = parseAwsCredential(akiaItem);
  assert.equal(akiaParsed.subtype, 'akia');
  assert.equal(akiaParsed.accessKey, akiaVal);
  assert.equal(akiaParsed.secretKey, awsSk);
  assert.equal(akiaParsed.formSupported, true);
  assert.equal(inferSupplyProviderKey(akiaItem), 'other');
  assert.equal(isNonAiMiscCredential(akiaItem), true);
  assert.equal(formatSupplyLine(akiaItem, { strictSupply: true }), null);

  const paidAkiaItem = makeItem({
    kind: 'aws_ak',
    provider_group: 'other',
    secret: `${akiaVal}|${awsSk}|us-east-1`,
    ai_tag: {
      tier: 'paid',
      sub_provider: 'AWS Bedrock',
      summary: '实测Bedrock可用·顶级claude-opus-4-6(global/us-west-2)·含CT',
    },
  });
  assert.equal(inferSupplyProviderKey(paidAkiaItem), 'aws');
  assert.equal(isNonAiMiscCredential(paidAkiaItem), false);
  assert.equal(parseAwsCredential(paidAkiaItem).region, 'us-west-2');
  assert.equal(formatSupplyLine(paidAkiaItem, { strictSupply: true }), null);
  assert.equal(formatSupplyLine(paidAkiaItem, { strictSupply: false }), `${akiaVal}|${awsSk}|us-west-2`);

  const asiaItem = makeItem({
    kind: 'aws_ak',
    provider_group: 'aws',
    secret: `${['ASIA', 'TEMP123456789012'].join('')}|${awsSk}|us-east-1|SessionTok123`,
  });
  assert.equal(parseAwsCredential(asiaItem).formSupported, false);
  assert.equal(formatSupplyLine(asiaItem, { strictSupply: true }), null);

  const saItem = makeItem({
    id: 'sa-12345',
    kind: 'vertex_sa_json',
    provider_group: 'vertex',
    secret: JSON.stringify({
      type: 'service_account',
      project_id: 'My-Vertex_Prod',
      client_email: 'bot@my-vertex-prod.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n',
    }),
  });
  const vxSa = parseVertexCredential(saItem);
  assert.equal(vxSa.subtype, 'adc_json');
  assert.equal(vxSa.valid, true);
  assert.equal(vxSa.projectId, 'My-Vertex_Prod');
  assert.match(vxSa.fileName, /^my-vertex_prod-sa1234\.json$/);

  assert.equal(formatCompactRateLimit(100_000, 60), 'TPM 100k · RPM 60');
  assert.equal(formatCompactRateLimit(10_000_000, 10_000), 'TPM 10M · RPM 10k');

  assert.equal(estimateProviderTierAdvice('oai', 30_000_000, 10_000)?.tierBadge, '约 Tier 5');
  assert.equal(estimateProviderTierAdvice('oai', 10_000_000, 5_000)?.tierBadge, '约 Tier 4');
  assert.equal(estimateProviderTierAdvice('oai', 4_000_000, 3_500)?.tierBadge, '约 Tier 3');
  assert.equal(estimateProviderTierAdvice('oai', 2_000_000, 5_000)?.tierBadge, '约 Tier 4');
  assert.equal(estimateProviderTierAdvice('oai', 200_000, 500)?.tierBadge, '约 Tier 1');
  assert.equal(estimateProviderTierAdvice('ant', 400_000, 2_000)?.tierBadge, '约 Tier 3');
  assert.equal(estimateProviderTierAdvice('azure_claude', 80_000, 50)?.tierBadge, '约 Tier 1');
  assert.equal(estimateProviderTierAdvice('azure_oai', 2_897_000, 28_970)?.tierBadge, '高配额部署');
  assert.equal(estimateProviderTierAdvice('or', 100_000, 60), null);

  // AQ.Ab8 key verified against Google AI Studio (sub_provider = Gemini) maps to 'gemini' supply group, while Vertex Express stays 'vertex'
  const aqSecret = ['AQ.Ab8RN6', 'AiStudioDualKey1234567890abcdef1234567890123'].join('');
  assert.equal(
    inferSupplyProviderKey(
      makeItem({
        kind: 'vertex_api_key',
        provider_group: 'vertex',
        secret: aqSecret,
        ai_tag: { tier: 'paid', sub_provider: 'Gemini', base_url: '', summary: '实测Gemini小额可用' },
      }),
    ),
    'gemini',
  );
  assert.equal(
    inferSupplyProviderKey(
      makeItem({
        kind: 'vertex_api_key',
        provider_group: 'vertex',
        secret: aqSecret,
        ai_tag: { tier: 'paid', sub_provider: 'Vertex AI', base_url: '', summary: '实测Vertex大额可用' },
      }),
    ),
    'vertex',
  );

  const antAdminSecret = 'sk-' + 'ant-admin01-OrgAdminTestKeyOnly1234567890abcdefghijkl';
  const antAdminItem = makeItem({
    kind: 'anthropic_key',
    provider_group: 'ant',
    secret: antAdminSecret,
    ai_tag: {
      tier: 'free',
      sub_provider: 'Anthropic Admin',
      base_url: '',
      summary: 'Anthropic Admin · 仅组织管理不可推理',
    },
  });
  assert.equal(formatSupplyLine(antAdminItem, { strictSupply: true }), null);
  assert.equal(formatSupplyLine(antAdminItem, { strictSupply: false }), antAdminSecret);
});
