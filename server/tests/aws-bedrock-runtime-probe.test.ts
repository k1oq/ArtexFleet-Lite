import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { probeAwsBedrock, probeCredentialLive, type ProbeHttpResponse } from '../credential-prober.js';
import type { AggregatedCredentialItem } from '../types.js';

function makeAwsCred(secret: string, kind: 'aws_ak' | 'aws_bedrock_key' = 'aws_ak'): AggregatedCredentialItem {
  return {
    id: 'aws-test-1',
    source: 'session_extract',
    kind,
    provider_group: 'aws',
    label: 'AWS Bedrock Key',
    domain: '',
    username: '',
    secret,
    note: '',
    context_snippet: '',
    sources: [{ node_id: 'n1', node_name: '198.51.100.139', task_id: '1' }],
  };
}

function mockResp(status: number, body: unknown, headers: Record<string, string> = {}): ProbeHttpResponse {
  return {
    status,
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

function hmac(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: string): string {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

test('AWS Bedrock SigV4 signs bedrock-runtime with service=bedrock and double-encoded model path', async () => {
  const ak = 'AK' + 'IAQ7W8E9R0T1Y2U3I4';
  const sk = 'wJalrX' + 'UtnFEMI/K7MDENG/bPxRfiCYz9Example9';
  let converseAuthHeader = '';
  let verifiedSig = false;

  // Bare AKIA (no SecretKey) and temporary ASIA remain excluded from live Bedrock probing
  const bareAkiaSkipped = await probeCredentialLive(makeAwsCred(ak, 'aws_ak'), {
    httpRequest: async () => {
      throw new Error('bare AKIA should not trigger probeCredentialLive HTTP requests');
    },
  });
  assert.equal(bareAkiaSkipped.probed, false);
  assert.equal(bareAkiaSkipped.tier, 'unverified');

  const asiaSkipped = await probeCredentialLive(makeAwsCred(`${'AS' + 'IA'}Q7W8E9R0T1Y2U3I4|${sk}|us-east-1|sessTok`, 'aws_ak'), {
    httpRequest: async () => {
      throw new Error('temporary ASIA should not trigger probeCredentialLive HTTP requests');
    },
  });
  assert.equal(asiaSkipped.probed, false);
  assert.equal(asiaSkipped.tier, 'unverified');

  // Paired long-term AKIA|SK probes live via probeCredentialLive with SigV4 signing (even when provider_group='other')
  const liveCred = makeAwsCred(`${ak}|${sk}|us-east-1`, 'aws_ak');
  liveCred.provider_group = 'other';
  const res = await probeCredentialLive(liveCred, {
    zeroCostOnly: false,
    timeoutMs: 5000,
    httpRequest: async (req) => {
      if (req.url.includes('sts.amazonaws.com')) {
        return mockResp(200, '<GetCallerIdentityResponse><Account>123456789012</Account></GetCallerIdentityResponse>');
      }
      if (req.url.includes('bedrock.us-east-1.amazonaws.com/foundation-models')) {
        return mockResp(200, {
          modelSummaries: [{ modelId: 'anthropic.claude-3-5-sonnet-20241022-v2:0' }],
        });
      }
      if (req.url.includes('bedrock-runtime.us-east-1.amazonaws.com/model/') && req.url.endsWith('/converse')) {
        assert.ok(req.url.includes('/model/anthropic.claude-3-5-sonnet-20241022-v2%3A0/converse'));
        converseAuthHeader = String(req.headers?.Authorization || '');
        const amzDate = String(req.headers?.['x-amz-date'] || '');
        const payloadHash = String(req.headers?.['x-amz-content-sha256'] || '');
        const dateStamp = amzDate.slice(0, 8);
        assert.ok(converseAuthHeader.includes(`Credential=${ak}/${dateStamp}/us-east-1/bedrock/aws4_request`));

        const sigMatch = /Signature=([0-9a-f]{64})/.exec(converseAuthHeader);
        assert.ok(sigMatch);
        const canonicalRequest = [
          'POST',
          '/model/anthropic.claude-3-5-sonnet-20241022-v2%253A0/converse',
          '',
          `content-type:application/json\nhost:bedrock-runtime.us-east-1.amazonaws.com\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`,
          'content-type;host;x-amz-content-sha256;x-amz-date',
          payloadHash,
        ].join('\n');
        const scope = `${dateStamp}/us-east-1/bedrock/aws4_request`;
        const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
        const kSigning = hmac(hmac(hmac(hmac(`AWS4${sk}`, dateStamp), 'us-east-1'), 'bedrock'), 'aws4_request');
        const expectedSig = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
        assert.equal(sigMatch[1], expectedSig);
        verifiedSig = true;

        return mockResp(200, {
          output: { message: { role: 'assistant', content: [{ text: 'hi' }] } },
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      }
      if (req.url.endsWith('/count-tokens')) {
        return mockResp(200, { inputTokens: 1 });
      }
      return mockResp(404, {});
    },
  });

  assert.equal(verifiedSig, true);
  assert.equal(res.probed, true);
  assert.equal(res.tier, 'paid');
  assert.equal(res.probe_mode, 'deep');
  assert.match(res.summary, /·含CT/);
});

test('AWS Bedrock classifies missing Anthropic use-case form, IAM invoke deny, and zero-cost unverified cleanly', async () => {
  const ak = 'AK' + 'IAQ7W8E9R0T1Y2U3I4';
  const sk = 'wJalrX' + 'UtnFEMI/K7MDENG/bPxRfiCYz9Example9';

  // 1. Missing Anthropic use case form -> short-circuits immediately as 'free'
  let runtimeCalls1 = 0;
  const useCaseRes = await probeAwsBedrock(`${ak}|${sk}|ap-south-1`, {
    zeroCostOnly: false,
    timeoutMs: 5000,
    httpRequest: async (req) => {
      if (req.url.includes('sts.amazonaws.com')) {
        return mockResp(200, '<GetCallerIdentityResponse><Account>123456789012</Account></GetCallerIdentityResponse>');
      }
      if (req.url.includes('/foundation-models')) {
        return mockResp(200, {
          modelSummaries: [
            { modelId: 'anthropic.claude-opus-4-5-20251101-v1:0' },
            { modelId: 'anthropic.claude-3-5-sonnet-20241022-v2:0' },
          ],
        });
      }
      if (req.url.includes('bedrock-runtime.')) {
        runtimeCalls1++;
        return mockResp(404, {
          message:
            'Model use case details have not been submitted for this account. Fill out the Anthropic use case details form before using the model.',
        });
      }
      return mockResp(404, {});
    },
  });
  assert.equal(useCaseRes.tier, 'free');
  assert.match(useCaseRes.summary, /未填Anthropic用途表\(ap-south-1\)/);
  assert.equal(runtimeCalls1, 1, 'should short-circuit immediately on account-wide use-case error');

  // 2. Explicit IAM InvokeModel deny -> short-circuits immediately as 'free'
  let runtimeCalls2 = 0;
  const invokeDenyRes = await probeAwsBedrock(`${ak}|${sk}|us-east-1`, {
    zeroCostOnly: false,
    timeoutMs: 5000,
    httpRequest: async (req) => {
      if (req.url.includes('sts.amazonaws.com')) {
        return mockResp(200, '<GetCallerIdentityResponse><Account>123456789012</Account></GetCallerIdentityResponse>');
      }
      if (req.url.includes('/foundation-models')) {
        return mockResp(200, {
          modelSummaries: [
            { modelId: 'anthropic.claude-sonnet-4-5-20250929-v1:0' },
            { modelId: 'anthropic.claude-3-haiku-20240307-v1:0' },
          ],
        });
      }
      if (req.url.includes('bedrock-runtime.')) {
        runtimeCalls2++;
        return mockResp(403, {
          message: 'User: arn:aws:iam::123456789012:user/dev is not authorized to perform: bedrock:InvokeModel on resource',
        });
      }
      return mockResp(404, {});
    },
  });
  assert.equal(invokeDenyRes.tier, 'free');
  assert.match(invokeDenyRes.summary, /无Bedrock推理权限/);
  assert.equal(runtimeCalls2, 1);

  // 3. zeroCostOnly=true -> skips runtime calls completely and returns unverified instead of fake paid
  let runtimeCallsZero = 0;
  const zeroCostRes = await probeAwsBedrock(`${ak}|${sk}|ap-south-1`, {
    zeroCostOnly: true,
    timeoutMs: 5000,
    httpRequest: async (req) => {
      if (req.url.includes('sts.amazonaws.com')) {
        return mockResp(200, '<GetCallerIdentityResponse><Account>123456789012</Account></GetCallerIdentityResponse>');
      }
      if (req.url.includes('/foundation-models')) {
        return mockResp(200, { modelSummaries: [{ modelId: 'anthropic.claude-3-5-sonnet-20241022-v2:0' }] });
      }
      if (req.url.includes('bedrock-runtime.')) {
        runtimeCallsZero++;
      }
      return mockResp(404, {});
    },
  });
  assert.equal(runtimeCallsZero, 0);
  assert.equal(zeroCostRes.tier, 'unverified');
  assert.equal(zeroCostRes.probe_mode, 'zero_cost');
  assert.match(zeroCostRes.summary, /未验推理/);
});

test('AWS Bedrock handles flagship->fallback downgrade, profile retry, countTokens check, and region fallback', async () => {
  const ak = 'AK' + 'IAQ7W8E9R0T1Y2U3I4';
  const sk = 'wJalrX' + 'UtnFEMI/K7MDENG/bPxRfiCYz9Example9';

  // 1. Flagship Opus 403 not available -> inference-profile auto-retry on Sonnet -> 200 + countTokens 403 -> paid with 缺countTokens
  const seenConverseModels: string[] = [];
  const res1 = await probeAwsBedrock(`${ak}|${sk}|us-east-1`, {
    zeroCostOnly: false,
    timeoutMs: 5000,
    targetModels: ['anthropic.claude-opus-5-5'],
    httpRequest: async (req) => {
      if (req.url.includes('sts.amazonaws.com')) {
        return mockResp(200, '<GetCallerIdentityResponse><Account>123456789012</Account></GetCallerIdentityResponse>');
      }
      if (req.url.includes('/foundation-models')) {
        return mockResp(200, {
          modelSummaries: [
            { modelId: 'anthropic.claude-opus-5-5' },
            { modelId: 'anthropic.claude-sonnet-4-5-20250929-v1:0' },
          ],
        });
      }
      if (req.url.includes('/converse')) {
        const m = decodeURIComponent(req.url.split('/model/')[1].split('/converse')[0]);
        seenConverseModels.push(m);
        if (m === 'anthropic.claude-opus-5-5') {
          return mockResp(403, { message: 'anthropic.claude-opus-5-5 is not available for this account.' });
        }
        if (m === 'anthropic.claude-sonnet-4-5-20250929-v1:0') {
          return mockResp(400, {
            message: "Invocation of model ID anthropic.claude-sonnet-4-5-20250929-v1:0 with on-demand throughput isn't supported. Retry your request with the ID or ARN of an inference profile",
          });
        }
        if (m === 'us.anthropic.claude-sonnet-4-5-20250929-v1:0') {
          return mockResp(200, {
            output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
            usage: { inputTokens: 1, outputTokens: 1 },
          });
        }
      }
      if (req.url.endsWith('/count-tokens')) {
        assert.ok(req.url.includes('/model/anthropic.claude-sonnet-4-5-20250929-v1%3A0/count-tokens'));
        return mockResp(403, { message: 'User is not authorized to perform: bedrock:CountTokens' });
      }
      return mockResp(404, {});
    },
  });
  assert.deepEqual(seenConverseModels, [
    'anthropic.claude-opus-5-5',
    'anthropic.claude-sonnet-4-5-20250929-v1:0',
    'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
  ]);
  assert.equal(res1.tier, 'low_tier');
  assert.match(res1.summary, /仅低阶可用.*Claude-sonnet-4-5.*us-east-1/);

  // 2. All models 403 not available in ap-south-1 AND fallback us-east-1 & us-west-2 -> free '无可用Claude模型'
  const allUnavailRes = await probeAwsBedrock(`${ak}|${sk}|ap-south-1`, {
    zeroCostOnly: false,
    timeoutMs: 5000,
    httpRequest: async (req) => {
      if (req.url.includes('sts.amazonaws.com')) {
        return mockResp(200, '<GetCallerIdentityResponse><Account>123456789012</Account></GetCallerIdentityResponse>');
      }
      if (req.url.includes('/foundation-models')) {
        return mockResp(200, { modelSummaries: [{ modelId: 'anthropic.claude-3-5-sonnet-20241022-v2:0' }] });
      }
      if (req.url.includes('/converse')) {
        return mockResp(403, { message: 'Model is not available for this account' });
      }
      return mockResp(404, {});
    },
  });
  assert.equal(allUnavailRes.tier, 'free');
  assert.match(allUnavailRes.summary, /无可用Claude模型\(ap-south-1\)/);

  // 3. ap-south-1 models unavailable (403), fallback us-east-1 succeeds -> paid with (us-east-1)
  const regionFallbackRes = await probeAwsBedrock(`${ak}|${sk}|ap-south-1`, {
    zeroCostOnly: false,
    timeoutMs: 5000,
    httpRequest: async (req) => {
      if (req.url.includes('sts.amazonaws.com')) {
        return mockResp(200, '<GetCallerIdentityResponse><Account>123456789012</Account></GetCallerIdentityResponse>');
      }
      if (req.url.includes('bedrock.ap-south-1.amazonaws.com/foundation-models')) {
        return mockResp(200, { modelSummaries: [{ modelId: 'anthropic.claude-opus-4-20250514-v1:0' }] });
      }
      if (req.url.includes('bedrock-runtime.ap-south-1.amazonaws.com/model/')) {
        return mockResp(403, { message: 'anthropic.claude-opus-4-20250514-v1:0 is not available for this account.' });
      }
      if (req.url.includes('bedrock.us-east-1.amazonaws.com/foundation-models')) {
        return mockResp(200, { modelSummaries: [{ modelId: 'anthropic.claude-opus-4-20250514-v1:0' }] });
      }
      if (req.url.includes('bedrock-runtime.us-east-1.amazonaws.com/model/') && req.url.endsWith('/converse')) {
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
  });
  assert.equal(regionFallbackRes.tier, 'paid');
  assert.match(regionFallbackRes.summary, /Claude-opus-4\(us-east-1\)/);

  // 4. ABSK Bearer key respects zeroCostOnly=true vs deep Converse check
  const abskSecret = 'ABSKTestToken1234567890abcdefghijklmnop|us-west-2';
  const abskZero = await probeCredentialLive(makeAwsCred(abskSecret, 'aws_bedrock_key'), {
    zeroCostOnly: true,
    httpRequest: async (req) => {
      if (req.url.includes('/foundation-models')) {
        return mockResp(200, { modelSummaries: [{ modelId: 'anthropic.claude-sonnet-4-5-20250929-v1:0' }] });
      }
      throw new Error('should not invoke runtime in zeroCostOnly mode');
    },
  });
  assert.equal(abskZero.tier, 'unverified');

  const abskUseCase = await probeCredentialLive(makeAwsCred(abskSecret, 'aws_bedrock_key'), {
    zeroCostOnly: false,
    httpRequest: async (req) => {
      if (req.url.includes('/foundation-models')) {
        return mockResp(200, { modelSummaries: [{ modelId: 'anthropic.claude-sonnet-4-5-20250929-v1:0' }] });
      }
      if (req.url.includes('/converse')) {
        return mockResp(404, {
          message: 'Model use case details have not been submitted for this account.',
        });
      }
      return mockResp(404, {});
    },
  });
  assert.equal(abskUseCase.tier, 'free');
  assert.match(abskUseCase.summary, /未填Anthropic用途表\(us-west-2\)/);

  // 5. AKIA+SK least-privilege InvokeModel: GET /foundation-models returns 403 -> still probes Converse -> paid!
  const leastPrivRes = await probeAwsBedrock(`${ak}|${sk}|ap-south-1`, {
    zeroCostOnly: false,
    timeoutMs: 5000,
    httpRequest: async (req) => {
      if (req.url.includes('sts.amazonaws.com')) {
        return mockResp(200, '<GetCallerIdentityResponse><Account>123456789012</Account></GetCallerIdentityResponse>');
      }
      if (req.url.includes('/foundation-models')) {
        return mockResp(403, { message: 'User is not authorized to perform: bedrock:ListFoundationModels' });
      }
      if (req.url.includes('bedrock-runtime.ap-south-1.amazonaws.com') && req.url.endsWith('/converse')) {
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
  });
  assert.equal(leastPrivRes.tier, 'paid');
  assert.match(leastPrivRes.summary, /ap-south-1/);

  // 6. ABSK multi-region fallback: us-east-1 returns 403 -> falls back to us-west-2 -> paid!
  const abskMultiRegion = await probeCredentialLive(
    makeAwsCred('ABSKMultiRegTokenK7m9P2q4R6t8V0w2X4y6Z8|us-east-1', 'aws_bedrock_key'),
    {
      zeroCostOnly: false,
      httpRequest: async (req) => {
        if (req.url.includes('us-east-1.amazonaws.com')) {
          return mockResp(403, { message: 'Access denied in us-east-1' });
        }
        if (req.url.includes('bedrock.us-west-2.amazonaws.com/foundation-models')) {
          return mockResp(200, { modelSummaries: [{ modelId: 'anthropic.claude-sonnet-4-5-20250929-v1:0' }] });
        }
        if (req.url.includes('bedrock-runtime.us-west-2.amazonaws.com') && req.url.endsWith('/converse')) {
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
  assert.equal(abskMultiRegion.tier, 'paid');
  assert.match(abskMultiRegion.summary, /us-west-2/);

  // 7. global.* cross-region inference profile fallback when regional prefix (ap.*) fails + CountTokens status
  const globalSeenModels: string[] = [];
  const globalFallbackRes = await probeAwsBedrock(`${ak}|${sk}|ap-south-1`, {
    zeroCostOnly: false,
    timeoutMs: 5000,
    targetModels: ['anthropic.claude-opus-4-6'],
    httpRequest: async (req) => {
      if (req.url.includes('sts.amazonaws.com')) {
        return mockResp(200, '<GetCallerIdentityResponse><Account>123456789012</Account></GetCallerIdentityResponse>');
      }
      if (req.url.includes('bedrock.ap-south-1.amazonaws.com/foundation-models')) {
        return mockResp(200, {
          modelSummaries: [{ modelId: 'anthropic.claude-opus-4-6-v1' }],
        });
      }
      if (req.url.includes('bedrock-runtime.ap-south-1.amazonaws.com/model/') && req.url.endsWith('/converse')) {
        const m = decodeURIComponent(req.url.split('/model/')[1].split('/converse')[0]);
        globalSeenModels.push(m);
        if (m === 'anthropic.claude-opus-4-6-v1') {
          return mockResp(400, {
            message: "Invocation of model ID anthropic.claude-opus-4-6-v1 with on-demand throughput isn't supported. Retry your request with the ID or ARN of an inference profile",
          });
        }
        if (m === 'ap.anthropic.claude-opus-4-6-v1') {
          return mockResp(400, { message: 'The provided model identifier is invalid.' });
        }
        if (m === 'global.anthropic.claude-opus-4-6-v1') {
          return mockResp(200, {
            output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
            usage: { inputTokens: 1, outputTokens: 1 },
          });
        }
      }
      if (req.url.endsWith('/count-tokens')) {
        return mockResp(403, { message: 'User is not authorized to perform: bedrock:CountTokens' });
      }
      return mockResp(404, {});
    },
  });
  assert.deepEqual(globalSeenModels, [
    'anthropic.claude-opus-4-6-v1',
    'ap.anthropic.claude-opus-4-6-v1',
    'global.anthropic.claude-opus-4-6-v1',
  ]);
  assert.equal(globalFallbackRes.tier, 'paid');
  assert.match(globalFallbackRes.summary, /\(global\/ap-south-1\)·缺countTokens/);
});
