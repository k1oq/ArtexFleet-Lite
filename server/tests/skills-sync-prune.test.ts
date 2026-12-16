import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildPruneTopLevelCommand } from '../ssh.js';
import { renderV04BundleComposeYaml } from '../templates.js';

test('buildPruneTopLevelCommand enforces safety guards and emits exact keep case pattern', () => {
  assert.throws(() => buildPruneTopLevelCommand('/', ['api-recon']), /unsafe remote directory/);
  assert.throws(() => buildPruneTopLevelCommand('/opt/../etc', ['api-recon']), /unsafe remote directory/);
  assert.throws(() => buildPruneTopLevelCommand('relative/path', ['api-recon']), /unsafe remote directory/);
  assert.throws(() => buildPruneTopLevelCommand('/opt/artex/skills', []), /empty keep list/);

  const cmd = buildPruneTopLevelCommand('/opt/artex/skills/', ['api-recon', 'chains-meta', 'cloud-security']);
  assert.ok(cmd.includes("if [ -d '/opt/artex/skills' ]; then"));
  assert.ok(cmd.includes("'api-recon'|'chains-meta'|'cloud-security') ;;"));
  assert.ok(cmd.includes('PRUNED:%s'));
});

test('Active workspace skills directory holds exact curated 11 skills and archives the 6 removed skills', () => {
  const root = path.resolve(process.cwd());
  const activeSkills = fs
    .readdirSync(path.join(root, 'skills'))
    .filter((d) => fs.existsSync(path.join(root, 'skills', d, 'SKILL.md')))
    .sort();
  assert.deepEqual(activeSkills, [
    'ai-platform-fast-audit',
    'api-recon',
    'api-security',
    'chains-meta',
    'cloud-security',
    'codeaudit',
    'finding-evidence',
    'playwright-cli',
    'third-party-code-review',
    'triage-and-reconcile',
    'xlsx-fast-intake',
  ]);

  const archivedSkills = fs
    .readdirSync(path.join(root, 'skills-archive'))
    .filter((d) => fs.existsSync(path.join(root, 'skills-archive', d, 'SKILL.md')))
    .sort();
  assert.deepEqual(archivedSkills, [
    'bbot-recon',
    'edr-bypass-re',
    'ghidra',
    'patch-diff',
    'rea',
    'scopesentry',
  ]);
});

test('Bundle runtime Dockerfile, entrypoint, and compose template put /app/data/tools ahead of python venv to unblock Go httpx & CLI tools', () => {
  const root = path.resolve(process.cwd());
  const df = fs.readFileSync(path.join(root, 'docker', 'Dockerfile.artex-runtime'), 'utf8');
  const ep = fs.readFileSync(path.join(root, 'docker', 'artex-bundle-entrypoint.sh'), 'utf8');
  const compose = renderV04BundleComposeYaml();

  assert.ok(df.includes('PATH="/app/data/tools:/opt/artex-venv/python313/bin:'));
  assert.ok(df.includes('NODE_PATH="/opt/node20/lib/node_modules"'));
  assert.ok(df.includes('NO_UPDATE_NOTIFIER="1"'));
  assert.ok(df.includes('PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="1"'));
  assert.ok(df.includes('PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="/usr/bin/chromium"'));
  assert.ok(df.includes('PUPPETEER_SKIP_DOWNLOAD="1"') && df.includes('PUPPETEER_SKIP_CHROMIUM_DOWNLOAD="1"'));
  for (const pkg of ['xxd', 'binutils', 'bc', 'sqlite3', 'iproute2']) {
    assert.ok(df.includes(pkg), `Dockerfile missing apt pkg ${pkg}`);
  }
  assert.ok(df.includes('@playwright/cli@0.1.26') && df.includes(' ws ') && df.includes('puppeteer-core'));
  for (const pyPkg of [
    'websocket-client',
    'websockets',
    'requests',
    'playwright',
    'openpyxl',
    'cryptography',
    'PyJWT',
    'protobuf',
    'PyYAML',
    'pymysql',
    'psycopg2-binary',
    'paramiko',
    'itsdangerous',
  ]) {
    assert.ok(df.includes(pyPkg), `Dockerfile missing pip pkg ${pyPkg}`);
  }

  assert.ok(ep.includes('export PATH="/app/data/tools:/opt/artex-venv/python313/bin:'));
  assert.ok(ep.includes('/opt/artex-venv/python313/bin/py-httpx'));
  assert.ok(ep.includes('ln -sfn /app/data/tools/httpx /usr/local/bin/pd-httpx'));
  assert.ok(ep.includes('/opt/wordlists/api.txt'));
  assert.ok(ep.includes('/root/.playwright/cli.config.json'));
  assert.ok(ep.includes('--no-sandbox') && ep.includes('--no-proxy-server') && ep.includes('"idle": 180000'));
  assert.ok(ep.includes('/app/data/tools/playwright-cli') && ep.includes('/usr/local/bin/playwright-cli'));
  assert.ok(ep.includes('ln -sfn /app/data/tools/playwright-cli /opt/node20/bin/playwright-cli'));
  assert.ok(ep.includes('exec /opt/node20/bin/node'));
  assert.ok(!ep.includes('exec /opt/node20/bin/playwright-cli'));
  assert.ok(ep.includes('/app/data/tools/artex-chromium-reaper.sh'));

  assert.ok(compose.includes('PATH: /app/data/tools:/opt/artex-venv/python313/bin:'));
  assert.ok(compose.includes('NODE_PATH: /opt/node20/lib/node_modules'));
  assert.ok(compose.includes('NO_UPDATE_NOTIFIER: "1"'));
  assert.ok(compose.includes('PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1"'));
  assert.ok(compose.includes('PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: /usr/bin/chromium'));

  const pwSkill = fs.readFileSync(path.join(root, 'skills', 'playwright-cli', 'SKILL.md'), 'utf8');
  assert.ok(pwSkill.includes('ARTEX 沙箱使用与内存防护约束'));
  assert.ok(pwSkill.includes('websocket-client'));
  assert.ok(pwSkill.includes('playwright-cli -s=i<intent_id> close'));
  assert.ok(pwSkill.includes('/opt/node20/bin/playwright-cli'));

  const apiReconSkill = fs.readFileSync(path.join(root, 'skills', 'api-recon', 'SKILL.md'), 'utf8');
  assert.ok(apiReconSkill.split(/\r?\n/).length <= 200, 'api-recon SKILL.md should stay condensed');
  assert.ok(apiReconSkill.includes('puppeteer-core'));

  for (const relScript of [
    path.join('skills', 'api-recon', 'scripts', 'runtime_harvest.js'),
    path.join('skills', 'api-recon', 'scripts', 'harvest_static.py'),
    path.join('skills', 'api-recon', 'scripts', 'spider_mpa.py'),
  ]) {
    const src = fs.readFileSync(path.join(root, relScript), 'utf8');
    assert.ok(src.includes('18788'), `${relScript} must strip dead 127.0.0.1:18788 proxy`);
  }

  const apiSecSkill = fs.readFileSync(path.join(root, 'skills', 'api-security', 'SKILL.md'), 'utf8');
  assert.ok(apiSecSkill.includes('PyJWT'));
  assert.ok(apiSecSkill.includes('/opt/wordlists/api.txt'));
  assert.ok(!apiSecSkill.includes('jwt_tool -C'));
  assert.ok(!apiSecSkill.includes('kiterunner'));

  const fastAuditSkill = fs.readFileSync(path.join(root, 'skills', 'ai-platform-fast-audit', 'SKILL.md'), 'utf8');
  assert.ok(fastAuditSkill.includes('Debian Linux x64'));
  assert.ok(fastAuditSkill.includes('playwright-cli'));
  assert.ok(fastAuditSkill.includes('protobuf'));

  const triageSkill = fs.readFileSync(path.join(root, 'skills', 'triage-and-reconcile', 'SKILL.md'), 'utf8');
  assert.ok(triageSkill.includes('Linux Debian x64'));
});
