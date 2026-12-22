#!/usr/bin/env node
import fs from 'node:fs';
import type { ProbeServiceItemResult } from './types.js';

function printHelp(): void {
  console.log(`probe-key - Artex Probe Service 命令行验活工具 (零落盘 / 无状态)

用法:
  probe-key <key1> [key2 ...]
  cat keys.txt | probe-key [选项]
  probe-key --file keys.txt [选项]

选项:
  --url <url>                服务地址 (默认: $PROBE_SERVICE_URL 或 http://127.0.0.1:9099)
  --token <tok>              API Token (可选，默认读 $PROBE_SERVICE_TOKEN)
  --file <path>              从文本文件读取待验活凭据（每行一个，或整份 Vertex SA JSON）
  --zero-cost                仅零消费探活 (/models / /auth/key)
  --deep-audit               深度审计 (Vertex 账单/区域/Claude)
  --proxy <proxy_url>        可选出口代理 (如 http://127.0.0.1:7890)
  --target-openai <models>   覆写 OpenAI 优先顶级模型 (逗号分隔，如 gpt-6.3-astra)
  --target-claude <models>   覆写 Anthropic 优先顶级模型 (如 claude-fable-5-2,claude-opus-5-5)
  --target-gemini <models>   覆写 Gemini/Vertex 优先顶级模型 (如 gemini-4-neon)
  --paid-only                仅输出付费可用项
  --json                     输出原始 JSON
  -h, --help                 显示帮助
`);
}

async function readStdinIfPiped(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function formatNum(n?: number): string {
  if (!n) return '-';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let baseUrl = (process.env.PROBE_SERVICE_URL || 'http://127.0.0.1:9099').replace(/\/+$/, '');
  let token = (process.env.PROBE_SERVICE_TOKEN || '').trim();
  let filePath = '';
  let zeroCostOnly = false;
  let deepAudit = false;
  let proxyUrl = '';
  let jsonOut = false;
  let paidOnly = false;
  const targetModels: Record<string, string> = {};
  const directKeys: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') {
      printHelp();
      return;
    }
    if (a === '--zero-cost') {
      zeroCostOnly = true;
    } else if (a === '--deep-audit') {
      deepAudit = true;
    } else if (a === '--json') {
      jsonOut = true;
    } else if (a === '--paid-only') {
      paidOnly = true;
    } else if (a === '--url' && args[i + 1]) {
      baseUrl = args[++i].replace(/\/+$/, '');
    } else if (a === '--token' && args[i + 1]) {
      token = args[++i];
    } else if ((a === '--file' || a === '-f') && args[i + 1]) {
      filePath = args[++i];
    } else if (a === '--proxy' && args[i + 1]) {
      proxyUrl = args[++i];
    } else if (a === '--target-openai' && args[i + 1]) {
      targetModels.openai = args[++i];
    } else if (a === '--target-claude' && args[i + 1]) {
      targetModels.anthropic = args[++i];
    } else if (a === '--target-gemini' && args[i + 1]) {
      const v = args[++i];
      targetModels.gemini = v;
      targetModels.vertex = v;
    } else if (!a.startsWith('-')) {
      directKeys.push(a);
    } else {
      console.error(`未知参数: ${a}（使用 --help 查看用法）`);
      process.exit(2);
    }
  }

  let rawText = '';
  if (filePath) {
    rawText = fs.readFileSync(filePath, 'utf8');
  } else if (directKeys.length === 0) {
    rawText = await readStdinIfPiped();
  }

  if (directKeys.length === 0 && !rawText.trim()) {
    printHelp();
    process.exit(1);
  }

  const payload: Record<string, unknown> = {
    zero_cost_only: zeroCostOnly,
    deep_audit: deepAudit,
  };
  if (directKeys.length > 0) payload.keys = directKeys;
  if (rawText.trim()) payload.text = rawText;
  if (proxyUrl) payload.proxy_url = proxyUrl;
  if (Object.keys(targetModels).length > 0) payload.target_models = targetModels;

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${baseUrl}/v1/probe`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120_000),
  });
  const data = (await res.json()) as {
    ok?: boolean;
    error?: string;
    duration_ms?: number;
    counts?: Record<string, number>;
    results?: ProbeServiceItemResult[];
  };
  if (!res.ok || !data.ok) {
    console.error(`请求失败 (${res.status}): ${data.error || JSON.stringify(data)}`);
    process.exit(1);
  }

  const results = (data.results || []).filter((r) => !paidOnly || r.tier === 'paid');
  if (jsonOut) {
    console.log(JSON.stringify({ ...data, results }, null, 2));
    return;
  }

  const useColor = Boolean(process.stdout.isTTY);
  const paint = (tier: string, text: string) => {
    if (!useColor) return text;
    if (tier === 'paid') return `\x1b[32m${text}\x1b[0m`;
    if (tier === 'low_tier') return `\x1b[36m${text}\x1b[0m`;
    if (tier === 'free') return `\x1b[33m${text}\x1b[0m`;
    if (tier === 'invalid') return `\x1b[31m${text}\x1b[0m`;
    return `\x1b[36m${text}\x1b[0m`;
  };
  const tierZh: Record<string, string> = {
    paid: '付费可用',
    low_tier: '仅低阶  ',
    free: '零余/受限',
    invalid: '已失效  ',
    mock: '假Key   ',
    unverified: '待核验  ',
  };

  for (const r of results) {
    const tag = paint(r.tier, `[${tierZh[r.tier] || r.tier}]`);
    const lim =
      r.rate_limit_tpm || r.rate_limit_rpm
        ? ` | TPM ${formatNum(r.rate_limit_tpm)} / RPM ${formatNum(r.rate_limit_rpm)}`
        : '';
    const mods = r.models_sample?.length ? ` | top=${r.models_sample.slice(0, 3).join(',')}` : '';
    const bonus = r.credits_bonus_status === 'confirmed_bonus' ? ' [赠金风险]' : '';
    console.log(
      `${String(r.index + 1).padStart(2, ' ')}. ${tag} ${(r.sub_provider || r.detected_kind).padEnd(14, ' ')} ${r.masked_secret.padEnd(20, ' ')} :: ${r.summary || r.error || '-'}${bonus}${lim}${mods} (${r.latency_ms}ms)`,
    );
  }

  const c = data.counts || {};
  console.log(
    `\n共 ${data.results?.length || 0} 条 (${data.duration_ms || 0}ms) · 付费=${c.paid || 0} 零余/受限=${c.free || 0} 失效=${c.invalid || 0} 假Key=${c.mock || 0} 待核验=${c.unverified || 0}`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
