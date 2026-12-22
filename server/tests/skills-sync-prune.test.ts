import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildPruneNestedFilesCommand, buildPruneTopLevelCommand } from '../ssh.js';
import { buildSkillVisibilitySyncCommand, CURATED_SKILL_VISIBILITY_V2 } from '../deployer.js';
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

  assert.throws(() => buildPruneNestedFilesCommand('/', ['a/SKILL.md']), /unsafe remote directory/);
  assert.throws(() => buildPruneNestedFilesCommand('/opt/artex/skills', []), /empty file keep list/);
  const nestedCmd = buildPruneNestedFilesCommand('/opt/artex/skills/', [
    'playwright-cli/SKILL.md',
    'playwright-cli/references/session-management.md',
  ]);
  assert.ok(nestedCmd.includes("root='/opt/artex/skills'"));
  assert.ok(nestedCmd.includes("'playwright-cli/SKILL.md'|'playwright-cli/references/session-management.md') ;;"));
  assert.ok(nestedCmd.includes('PRUNED:%s'));
});

test('Lite edition ships empty skills directory by default and preserves customer skill visibility rows', () => {
  const root = path.resolve(process.cwd());
  const activeSkills = fs
    .readdirSync(path.join(root, 'skills'))
    .filter((d) => {
      const full = path.join(root, 'skills', d);
      return fs.statSync(full).isDirectory() && fs.existsSync(path.join(full, 'SKILL.md'));
    })
    .sort();
  assert.deepEqual(activeSkills, []);
  assert.deepEqual(Object.keys(CURATED_SKILL_VISIBILITY_V2), []);

  const visCmd = buildSkillVisibilitySyncCommand();
  assert.ok(visCmd.includes('artexstar_skill_visibility_v2'));
  assert.ok(!visCmd.includes('NOT IN ()'));
  assert.ok(visCmd.includes("'api-recon'") && visCmd.includes("'api-security'"));
  assert.equal(fs.existsSync(path.join(root, 'skills-archive')), false);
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

  assert.ok(ep.includes('export PATH="/app/data/tools:/opt/artex-venv/python313/bin:'));
  assert.ok(ep.includes('/opt/artex-venv/python313/bin/py-httpx'));
  assert.ok(ep.includes('ln -sfn /app/data/tools/httpx /usr/local/bin/pd-httpx'));
  assert.ok(ep.includes('/root/.playwright/cli.config.json'));
  assert.ok(ep.includes('--no-sandbox') && ep.includes('--no-proxy-server') && ep.includes('"idle": 180000'));
  assert.ok(ep.includes('/app/data/tools/playwright-cli') && ep.includes('/usr/local/bin/playwright-cli'));

  assert.ok(compose.includes('PATH: /app/data/tools:/opt/artex-venv/python313/bin:'));
  assert.ok(compose.includes('NODE_PATH: /opt/node20/lib/node_modules'));
  assert.ok(compose.includes('NO_UPDATE_NOTIFIER: "1"'));
  assert.ok(compose.includes('PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1"'));
  assert.ok(compose.includes('PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: /usr/bin/chromium'));
});
