import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { isProbeableCredential, resolveCredentialProviderBypassKey } from '../credential-prober.js';
import { planCredentialChannelSpec } from '../credential-rotation-pool.js';
import { inferSupplyProviderKey, isNonAiMiscCredential } from '../credential-supply-format.js';
import {
  extractCredentialsAndKeys,
  extractGcpServiceAccountJsons,
  isPlausibleAbskBedrockKey,
} from '../phase3.js';
import type { SessionIndexRecord } from '../types.js';

function makeSession(creds: Array<Record<string, unknown>>): SessionIndexRecord {
  return {
    node_id: 'n1',
    task_id: '6',
    node_name: 'artex-test',
    task_name: 'T6',
    task_status: 'done',
    goal_preview: '',
    main_session_count: 1,
    current_main_seg: 0,
    worker_count: 1,
    active_worker_count: 0,
    failed_worker_count: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    last_activity_seq: 1,
    last_activity_ts: '',
    last_activity_summary: '',
    last_worker: '',
    has_pending_intercept: false,
    archived_count: 0,
    credentials: creds,
    collected_at: new Date().toISOString(),
    error: '',
  };
}

test('extracts IAM-user ABSK Bedrock keys and alphabetically sorted GCP Service Account JSONs from task_credentials', () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  // Alphabetically sorted GCP SA JSON (auth_provider_x509_cert_url + 1700-byte private_key BEFORE "type": "service_account")
  const sortedSaJson = JSON.stringify({
    auth_provider_x509_cert_url: 'https://www.googleapis.com/oauth2/v1/certs',
    auth_uri: 'https://accounts.google.com/o/oauth2/auth',
    client_email: 'app-config@ops-prod-998877.iam.gserviceaccount.com',
    client_id: '109876543210987654321',
    client_x509_cert_url: 'https://www.googleapis.com/robot/v1/metadata/x509/app-config%40ops-prod-998877.iam.gserviceaccount.com',
    private_key: privateKey,
    private_key_id: 'abcdef0123456789abcdef0123456789abcdef01',
    project_id: 'ops-prod-998877',
    token_uri: 'https://oauth2.googleapis.com/token',
    type: 'service_account',
    universe_domain: 'googleapis.com',
  });
  assert.ok(sortedSaJson.indexOf('"type"') > 1600, 'test fixture must have type > 1600 bytes into JSON');

  const directExtracted = extractGcpServiceAccountJsons(`sa payload:\n${sortedSaJson}`);
  assert.equal(directExtracted.length, 1);
  assert.equal(directExtracted[0]?.projectId, 'ops-prod-998877');
  assert.equal(directExtracted[0]?.clientEmail, 'app-config@ops-prod-998877.iam.gserviceaccount.com');

  // AWS IAM-user Bedrock key format: ABSK + base64("<iam-user>-at-<12-digit-account>:<60-char-secret>")
  const iamAbsk = `ABSK${Buffer.from('al.shkundia-at-548271326349:' + 'X'.repeat(60), 'utf8').toString('base64').replace(/=+$/, '')}`;
  assert.equal(isPlausibleAbskBedrockKey(iamAbsk), true);

  // Random binary ABSK prefix must still be rejected
  const fakeBinaryAbsk = `ABSK${Buffer.from('not-a-bedrock-key-binary-wasm-junk-000111222333', 'utf8').toString('base64')}`;
  assert.equal(isPlausibleAbskBedrockKey(fakeBinaryAbsk), false);

  const session = makeSession([
    {
      service: 'gcp-service-account',
      provider: 'gcp',
      endpoint: 'https://oauth2.googleapis.com/token',
      domain: 'ops-prod-998877',
      username: 'app-config@ops-prod-998877.iam.gserviceaccount.com',
      secret: sortedSaJson,
      note: 'service=gcp-service-account',
    },
    {
      service: 'aws-bedrock',
      provider: 'aws',
      endpoint: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/us.anthropic.claude-sonnet-4/invoke',
      domain: 'bedrock.us-east-1.amazonaws.com',
      username: 'al.shkundia-at-548271326349',
      secret: iamAbsk,
      note: 'region=us-east-1',
    },
  ]);

  const items = extractCredentialsAndKeys([session], [], [], []);
  const saItem = items.find((c) => c.kind === 'vertex_sa_json');
  assert.ok(saItem, 'sorted GCP SA JSON should be extracted as vertex_sa_json');
  assert.equal(saItem.provider_group, 'vertex');
  assert.equal(isProbeableCredential(saItem), true);
  assert.equal(inferSupplyProviderKey(saItem), 'vertex');
  assert.equal(isNonAiMiscCredential(saItem), false);

  const abskItem = items.find((c) => c.kind === 'aws_bedrock_key');
  assert.ok(abskItem, 'IAM-user ABSK should be extracted as aws_bedrock_key');
  assert.equal(abskItem.provider_group, 'aws');
  assert.equal(abskItem.secret, `${iamAbsk}|us-east-1`);
  assert.equal(isProbeableCredential(abskItem), true);
  assert.equal(inferSupplyProviderKey(abskItem), 'aws');
  assert.equal(isNonAiMiscCredential(abskItem), false);
});

test('stops leaking task_credentials account fallback garbage into main tabs and excludes AKIA/ASIA from AWS Bedrock', () => {
  const dirtyAccountCases = [
    {
      name: 'claude.ai web cookie sid01',
      item: {
        kind: 'account',
        source: 'task_credentials' as const,
        provider_group: 'other',
        secret: 'sk-ant-sid01-' + 'A'.repeat(48),
      },
    },
    {
      name: 'unexpanded placeholder path',
      item: {
        kind: 'account',
        source: 'task_credentials' as const,
        provider_group: 'other',
        secret: 'sk-ant-oat01-<FULL VALUE IN /app/data/tasks/3/i3831/out6.txt>',
      },
    },
    {
      name: '40-char malformed AIza',
      item: {
        kind: 'account',
        source: 'task_credentials' as const,
        provider_group: 'other',
        secret: 'AI' + 'zaSyA2KlwBX3mkFo30om9LUFYQhpqLoa_BNhEB', // 40 chars != 39
      },
    },
    {
      name: '109-char concatenated AIza',
      item: {
        kind: 'account',
        source: 'task_credentials' as const,
        provider_group: 'other',
        secret: 'AI' + 'zamiFAJLySNFjasKUZgo9UDalnQSQREmRFNcb' + 'x'.repeat(70),
      },
    },
    {
      name: 'incomplete GCP SA JSON without private_key',
      item: {
        kind: 'account',
        source: 'task_credentials' as const,
        provider_group: 'other',
        secret: JSON.stringify({ type: 'service_account', client_email: 'x@proj.iam.gserviceaccount.com' }),
      },
    },
    {
      name: 'bare AKIA',
      item: {
        kind: 'account',
        source: 'task_credentials' as const,
        provider_group: 'other',
        secret: 'AK' + 'IAQZBO3LL26ATRXN2Z',
      },
    },
  ];

  for (const tc of dirtyAccountCases) {
    assert.equal(inferSupplyProviderKey(tc.item), 'other', tc.name);
    assert.equal(isNonAiMiscCredential(tc.item), true, tc.name);
  }

  // Paired long-term AKIA|SK is probeable via Bedrock SigV4, stays folded in 'other' until verified paid/low_tier,
  // and promotes to 'aws' (AWS Bedrock tab) + rotation pool once confirmed paid/low_tier!
  const pairedAkiaUnverified = {
    kind: 'aws_ak',
    source: 'session_extract' as const,
    provider_group: 'other',
    secret: 'AK' + 'IAQ7W8E9R0T1Y2U3I4|wJalrX' + 'UtnFEMI/K7MDENG/bPxRfiCYz9Example9|us-east-1',
  };
  assert.equal(inferSupplyProviderKey(pairedAkiaUnverified), 'other');
  assert.equal(isNonAiMiscCredential(pairedAkiaUnverified), true);
  assert.equal(isProbeableCredential(pairedAkiaUnverified), true);
  assert.equal(resolveCredentialProviderBypassKey(pairedAkiaUnverified), 'aws');
  assert.throws(() => planCredentialChannelSpec(pairedAkiaUnverified), /AKIA|Bedrock/);

  const pairedAkiaFree = {
    ...pairedAkiaUnverified,
    ai_tag: { tier: 'free' as const, sub_provider: 'AWS Bedrock', summary: '实测AWS存活·无Bedrock权限(us-east-1)' },
  };
  assert.equal(inferSupplyProviderKey(pairedAkiaFree), 'other');
  assert.equal(isNonAiMiscCredential(pairedAkiaFree), true);
  assert.throws(() => planCredentialChannelSpec(pairedAkiaFree), /AKIA|Bedrock/);

  const pairedAkiaPaid = {
    ...pairedAkiaUnverified,
    ai_tag: { tier: 'paid' as const, sub_provider: 'AWS Bedrock', summary: '实测Bedrock可用·顶级claude-opus-4-6(us-west-2)·含CT' },
  };
  assert.equal(inferSupplyProviderKey(pairedAkiaPaid), 'aws');
  assert.equal(isNonAiMiscCredential(pairedAkiaPaid), false);
  const akiaPlan = planCredentialChannelSpec(pairedAkiaPaid);
  assert.equal(akiaPlan.poolFamily, 'claude');
  assert.equal(akiaPlan.channelInput.type, 33);
  assert.equal(akiaPlan.channelInput.other, 'us-west-2');

  // Temporary ASIA and secretless bare AKIA stay strictly unprobeable and folded in 'other'
  const tempAsia = {
    kind: 'aws_ak',
    source: 'session_extract' as const,
    provider_group: 'other',
    secret: 'AS' + 'IAQ7W8E9R0T1Y2U3I4|wJalrX' + 'UtnFEMI/K7MDENG/bPxRfiCYz9Example9|us-east-1|sessTok',
    ai_tag: { tier: 'paid' as const },
  };
  assert.equal(isProbeableCredential(tempAsia), false);
  assert.equal(resolveCredentialProviderBypassKey(tempAsia), null);
  assert.equal(inferSupplyProviderKey(tempAsia), 'other');
  assert.equal(isNonAiMiscCredential(tempAsia), true);
  assert.throws(() => planCredentialChannelSpec(tempAsia), /ASIA/);

  const bareAkia = {
    kind: 'aws_ak',
    source: 'session_extract' as const,
    provider_group: 'other',
    secret: 'AK' + 'IAQ7W8E9R0T1Y2U3I4',
  };
  assert.equal(isProbeableCredential(bareAkia), false);
  assert.equal(resolveCredentialProviderBypassKey(bareAkia), null);
  assert.equal(inferSupplyProviderKey(bareAkia), 'other');
  assert.equal(isNonAiMiscCredential(bareAkia), true);

  // Extracted AKIA+SK sessions get provider_group='other' instead of 'aws'
  const extracted = extractCredentialsAndKeys(
    [
      makeSession([
        {
          provider: 'aws',
          service: 'aws-iam',
          username: 'AK' + 'IAQ7W8E9R0T1Y2U3I4',
          secret: 'wJalrX' + 'UtnFEMI/K7MDENG/bPxRfiCYz9Example9',
          note: 'region=us-east-1',
        },
      ]),
    ],
    [],
    [],
    [],
  );
  const akItem = extracted.find((c) => c.kind === 'aws_ak');
  assert.ok(akItem);
  assert.equal(akItem.provider_group, 'other');
  assert.equal(inferSupplyProviderKey(akItem), 'other');
  assert.equal(isNonAiMiscCredential(akItem), true);
});
