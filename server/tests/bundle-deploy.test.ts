import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { ArtexClient } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator, listLocalBundles, resolveBundlePath } from '../deployer.js';
import { isFleetExclusiveApiPath } from '../node-proxy.js';
import { createApiApp } from '../routes.js';
import { AutoSyncScheduler } from '../scheduler.js';
import {
  inferVersionFromBundleFilename,
  renderArtexEnv,
  renderSelinuxOverlayYaml,
  renderV04BundleComposeYaml,
  resolveDeployResources,
  sanitizeBundleFilename,
} from '../templates.js';
import { TunnelManager } from '../tunnel.js';

function createTestConfig(dir: string): FleetConfig {
  fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'attachments'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'bundles'), { recursive: true });
  return {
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
}

function buildMiniTarGz(entries: Array<{ name: string; content: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content, 'utf8');
    const header = Buffer.alloc(512, 0);
    Buffer.from(entry.name, 'utf8').copy(header, 0, 0, 100);
    Buffer.from('0000644\0', 'ascii').copy(header, 100);
    Buffer.from('0000000\0', 'ascii').copy(header, 108);
    Buffer.from('0000000\0', 'ascii').copy(header, 116);
    Buffer.from(`${data.length.toString(8).padStart(11, '0')}\0`, 'ascii').copy(header, 124);
    Buffer.from('00000000000\0', 'ascii').copy(header, 136);
    header.fill(0x20, 148, 156);
    header[156] = '0'.charCodeAt(0);
    Buffer.from('ustar\0', 'ascii').copy(header, 257);
    Buffer.from('00', 'ascii').copy(header, 263);
    let cksum = 0;
    for (let i = 0; i < 512; i++) cksum += header[i];
    Buffer.from(`${cksum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(header, 148);
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

test('sanitizeBundleFilename, inferVersionFromBundleFilename, and bundle SELinux overlay work cleanly', () => {
  assert.equal(sanitizeBundleFilename('ARTEX-0.4.8-linux-x64.tar.gz'), 'ARTEX-0.4.8-linux-x64.tar.gz');
  assert.equal(sanitizeBundleFilename('artex_v0.5.0.tgz'), 'artex_v0.5.0.tgz');
  assert.throws(() => sanitizeBundleFilename('../evil.tar.gz'));
  assert.throws(() => sanitizeBundleFilename('/tmp/evil.tar.gz'));
  assert.throws(() => sanitizeBundleFilename('.hidden.tar.gz'));
  assert.throws(() => sanitizeBundleFilename('bad;name.tar.gz'));
  assert.throws(() => sanitizeBundleFilename('not-tarball.zip'));

  assert.equal(inferVersionFromBundleFilename('ARTEX-0.4.8-linux-x64.tar.gz'), '0.4.8');
  assert.equal(inferVersionFromBundleFilename('artex-v0.5.1-rc1.tgz'), '0.5.1-rc1');
  assert.equal(inferVersionFromBundleFilename('custom-bundle.tar.gz'), '0.4.x');

  const selinux = renderSelinuxOverlayYaml('v03_lite', 'bundle');
  assert.ok(selinux.includes('./bundle/artex:/app/artex:ro,Z'));
  assert.ok(selinux.includes('./bundle/start.sh:/app/start.sh:ro,Z'));
  assert.ok(selinux.includes('./keys/jwt.key:/app/jwt.key:Z'));
  assert.ok(selinux.includes('./data:/app/data:Z'));

  assert.equal(isFleetExclusiveApiPath('/api/deploy/bundles'), true);
  assert.equal(isFleetExclusiveApiPath('/api/deploy/bundles/upload'), true);
});

test('FleetDB defaults custom_deploy_mode to bundle and persists encrypted license code with masked hint', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-bundle-db-'));
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const syntheticLicense = 'SYNTHETIC-LICENSE-TOKEN-000011112222333344445555-END';
  try {
    const initial = db.getFleetSettings();
    assert.equal(initial.custom_deploy_mode, 'bundle');
    assert.equal(initial.custom_bundle_file, '');
    assert.equal(initial.has_artex_license_code, false);
    assert.equal(initial.artex_license_code_hint, '');

    const saved = db.saveFleetSettings({
      custom_deploy_mode: 'bundle',
      custom_bundle_file: 'ARTEX-0.4.8-linux-x64.tar.gz',
      artex_license_code: syntheticLicense,
    });
    assert.equal(saved.custom_deploy_mode, 'bundle');
    assert.equal(saved.custom_bundle_file, 'ARTEX-0.4.8-linux-x64.tar.gz');
    assert.equal(saved.has_artex_license_code, true);
    assert.ok(saved.artex_license_code_hint?.includes('...'));
    assert.ok(!saved.artex_license_code_hint?.includes('000011112222'));
    assert.equal((saved as unknown as Record<string, unknown>).artex_license_code, undefined);

    const secrets = db.getFleetCustomSourceSecrets();
    assert.equal(secrets.artex_license_code, syntheticLicense);

    const cleared = db.saveFleetSettings({ artex_license_code: '' });
    assert.equal(cleared.has_artex_license_code, false);
    assert.equal(cleared.artex_license_code_hint, '');
    assert.equal(db.getFleetCustomSourceSecrets().artex_license_code, '');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ArtexClient activateLicense & getLicenseStatus support 0.4.8 API, fallback on 404, and redact license code in errors', async () => {
  let activatedCode = '';
  let activeState = false;
  const syntheticLicense = 'SYNTHETIC-LIC-SECRET-998877665544';

  const v04Server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-048' }));
      return;
    }
    if (pathname === '/api/license/status' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          activeState
            ? { active: true, licensee: 'UnitTester', expires_at: '2036-11-05' }
            : { active: false },
        ),
      );
      return;
    }
    if (pathname === '/api/license/activate' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const code = String(body.code || '');
      if (code === 'invalid-code') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid signature' }));
        return;
      }
      activatedCode = code;
      activeState = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ active: true, licensee: 'UnitTester', expires_at: '2036-11-05' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  const legacyServer = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-legacy' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: '404' }));
  });

  await new Promise<void>((r) => v04Server.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => legacyServer.listen(0, '127.0.0.1', r));
  const v04Addr = v04Server.address();
  const legAddr = legacyServer.address();
  assert.ok(v04Addr && typeof v04Addr !== 'string');
  assert.ok(legAddr && typeof legAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-license-client-'));
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  const tunnels = new TunnelManager(db);
  const client = new ArtexClient(db, tunnels);

  try {
    const n04 = db.createNode({
      name: 'n048',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${v04Addr.port}`,
      artex_password: 'pw',
    });
    const nLeg = db.createNode({
      name: 'n0315',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${legAddr.port}`,
      artex_password: 'pw',
    });

    const before = await client.getLicenseStatus(n04);
    assert.equal(before.supported, true);
    assert.equal(before.active, false);

    await assert.rejects(
      () => client.activateLicense(n04, 'invalid-code'),
      (err: Error) => !err.message.includes('invalid-code') && err.message.includes('invalid signature'),
    );

    const after = await client.activateLicense(n04, syntheticLicense);
    assert.equal(activatedCode, syntheticLicense);
    assert.equal(after.supported, true);
    assert.equal(after.active, true);
    assert.equal(after.licensee, 'UnitTester');
    assert.equal(after.expires_at, '2036-11-05');

    const legStatus = await client.getLicenseStatus(nLeg);
    assert.equal(legStatus.supported, false);
    assert.equal(legStatus.active, true);

    const legActivate = await client.activateLicense(nLeg, syntheticLicense);
    assert.equal(legActivate.supported, false);
    assert.equal(legActivate.active, true);
  } finally {
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => v04Server.close(() => r()));
    await new Promise<void>((r) => legacyServer.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Bundle streaming upload, listing, preview (bundle & Hinln source), validation, and delete routes work end-to-end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-bundle-routes-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const scheduler = new AutoSyncScheduler(db, orchestrator);
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator, scheduler });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const node = db.createNode({
      name: 'fresh-vps',
      host: '198.51.100.10',
      ssh_port: 22,
      ssh_user: 'root',
      ssh_password: 'pw',
    });

    // Reject deploy when bundle mode has no local bundle available
    const emptyDeployRes = await fetch(`${baseUrl}/api/jobs/deploy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ node_ids: [node.id], deploy_mode: 'bundle' }),
    });
    assert.equal(emptyDeployRes.status, 400);

    // Reject path traversal filename
    const badNameRes = await fetch(`${baseUrl}/api/deploy/bundles/upload?filename=${encodeURIComponent('../bad.tar.gz')}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: zlib.gzipSync(Buffer.from('ok')),
    });
    assert.equal(badNameRes.status, 400);

    // Reject non-gzip payload
    const badGzipRes = await fetch(`${baseUrl}/api/deploy/bundles/upload?filename=ARTEX-0.4.8-linux-x64.tar.gz`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('not a gzip archive at all'),
    });
    assert.equal(badGzipRes.status, 400);

    // Stream valid .tar.gz payload
    const fakeTarGz = zlib.gzipSync(Buffer.from('mock-artex-0.4.8-bundle-content'));
    const upRes = await fetch(`${baseUrl}/api/deploy/bundles/upload?filename=ARTEX-0.4.8-linux-x64.tar.gz`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(fakeTarGz),
    });
    assert.equal(upRes.status, 201);
    const upJson = (await upRes.json()) as {
      bundle: { filename: string; version: string; size_bytes: number; sha256: string };
    };
    assert.equal(upJson.bundle.filename, 'ARTEX-0.4.8-linux-x64.tar.gz');
    assert.equal(upJson.bundle.version, '0.4.8');
    assert.equal(upJson.bundle.size_bytes, fakeTarGz.length);
    assert.equal(upJson.bundle.sha256.length, 64);

    // Must not leave temp .uploading-* files behind
    const bundlesFiles = fs.readdirSync(config.bundlesDir!);
    assert.ok(!bundlesFiles.some((f) => f.startsWith('.uploading-')));
    assert.ok(bundlesFiles.includes('ARTEX-0.4.8-linux-x64.tar.gz'));
    assert.equal(listLocalBundles(config.bundlesDir!).length, 1);
    assert.equal(resolveBundlePath(config.bundlesDir!).version, '0.4.8');

    // Health exposes bundle defaults + Hinln repo + autumn27 image prefix
    const healthJson = (await (await fetch(`${baseUrl}/api/health`)).json()) as {
      defaults: {
        default_deploy_mode: string;
        default_bundle_file: string;
        git_repo: string;
        image_prefix: string;
      };
    };
    assert.equal(healthJson.defaults.default_deploy_mode, 'bundle');
    assert.equal(healthJson.defaults.default_bundle_file, 'ARTEX-0.4.8-linux-x64.tar.gz');
    assert.equal(healthJson.defaults.git_repo, 'https://github.com/Hinln/ARTEX.git');
    assert.equal(healthJson.defaults.image_prefix, 'autumn27/artex');

    // Bundle deploy preview
    const bundlePreview = (await (
      await fetch(`${baseUrl}/api/deploy/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deploy_mode: 'bundle' }),
      })
    ).json()) as { env_preview: string; compose_preview: string; selinux_overlay: string };
    assert.ok(bundlePreview.env_preview.includes('ARTEX_VERSION=0.4.8'));
    assert.ok(bundlePreview.env_preview.includes('ARTEX_RUNTIME_IMAGE=artex-fleet-runtime:v1'));
    assert.ok(bundlePreview.compose_preview.includes('./bundle/artex:/app/artex:ro'));
    assert.ok(bundlePreview.compose_preview.includes('./keys/jwt.key:/app/jwt.key'));
    assert.ok(bundlePreview.selinux_overlay.includes('./bundle/artex:/app/artex:ro,Z'));

    // Git source preview defaults to Hinln/ARTEX main
    const sourcePreview = (await (
      await fetch(`${baseUrl}/api/deploy/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deploy_mode: 'source' }),
      })
    ).json()) as { compose_preview: string };
    assert.ok(sourcePreview.compose_preview.includes('https://github.com/Hinln/ARTEX.git (main)'));

    // Delete bundle cleans up file, sidecar metadata & custom_bundle_file pointer
    const delRes = await fetch(`${baseUrl}/api/deploy/bundles/ARTEX-0.4.8-linux-x64.tar.gz`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    assert.equal(listLocalBundles(config.bundlesDir!).length, 0);
    assert.ok(!fs.existsSync(path.join(config.bundlesDir!, '.meta-ARTEX-0.4.8-linux-x64.tar.gz.json')));
    assert.equal(db.getFleetSettings().custom_bundle_file, '');
  } finally {
    scheduler.stop();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDeployResources handles 2c4g, 4c8g sweetspot, 8c16g, unlimited, and custom profiles', () => {
  const def = resolveDeployResources();
  assert.equal(def.profile, '4c8g');
  assert.equal(def.unlimitedMemory, false);
  assert.equal(def.artexMemLimit, '6963m');
  assert.equal(def.postgresMemLimit, '1536m');
  assert.equal(def.workers, 6);

  const low = resolveDeployResources({ resource_profile: '2c4g' });
  assert.equal(low.artexMemLimit, '3072m');
  assert.equal(low.postgresMemLimit, '384m');
  assert.equal(low.workers, 3);

  const high = resolveDeployResources({ resource_profile: '8c16g' });
  assert.equal(high.artexMemLimit, '13312m');
  assert.equal(high.postgresMemLimit, '2048m');
  assert.equal(high.workers, 10);

  const unlimited = resolveDeployResources({ resource_profile: 'unlimited' });
  assert.equal(unlimited.unlimitedMemory, true);
  assert.equal(unlimited.artexMemLimit, '');
  assert.equal(unlimited.workers, 6);

  const custom = resolveDeployResources({
    resource_profile: 'custom',
    artex_mem_mb: 5120,
    postgres_mem_mb: 384,
    artex_workers: 5,
  });
  assert.equal(custom.artexMemLimit, '5120m');
  assert.equal(custom.artexMemSwapLimit, '5376m');
  assert.equal(custom.postgresMemLimit, '384m');
  assert.equal(custom.workers, 5);

  const limitedYaml = renderV04BundleComposeYaml();
  assert.ok(limitedYaml.includes('${ARTEX_MEM_LIMIT:-6963m}'));
  assert.ok(limitedYaml.includes('${POSTGRES_MEM_LIMIT:-1536m}'));

  const unlimitedYaml = renderV04BundleComposeYaml({ unlimitedMemory: true });
  assert.ok(!unlimitedYaml.includes('mem_limit:'));
  assert.ok(!unlimitedYaml.includes('memswap_limit:'));

  const customEnv = renderArtexEnv({
    postgresPassword: 'pw',
    runnerToken: 'tok',
    deployArch: 'v03_lite',
    artexMemLimit: custom.artexMemLimit,
    artexMemSwapLimit: custom.artexMemSwapLimit,
    postgresMemLimit: custom.postgresMemLimit,
    postgresMemSwapLimit: custom.postgresMemSwapLimit,
  });
  assert.ok(customEnv.includes('ARTEX_MEM_LIMIT=5120m'));
  assert.ok(customEnv.includes('POSTGRES_MEM_LIMIT=384m'));
});

test('bundle archive upload extracts armor presets cache and preview reflects profile and optional preset', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artex-bundle-presets-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const scheduler = new AutoSyncScheduler(db, orchestrator);
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator, scheduler });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const defaultsPayload = JSON.stringify({
      armor: {
        enabled: true,
        presets: [
          { name: '老杨预设', text: 'alpha-prompt-1234' },
          { name: '大将军预设', text: 'beta-prompt-56' },
        ],
      },
    });
    const realTarGz = buildMiniTarGz([
      { name: 'ARTEX-0.4.8/README.txt', content: 'hello' },
      { name: 'ARTEX-0.4.8/data/deploy-defaults.json', content: defaultsPayload },
    ]);

    const upRes = await fetch(`${baseUrl}/api/deploy/bundles/upload?filename=ARTEX-0.4.8-linux-x64.tar.gz`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(realTarGz),
    });
    assert.equal(upRes.status, 201);
    const upJson = (await upRes.json()) as {
      bundle: { filename: string; armor_presets?: Array<{ name: string; chars: number }> };
    };
    assert.deepEqual(upJson.bundle.armor_presets, [
      { name: '老杨预设', chars: 'alpha-prompt-1234'.length },
      { name: '大将军预设', chars: 'beta-prompt-56'.length },
    ]);
    assert.ok(fs.existsSync(path.join(config.bundlesDir!, '.meta-ARTEX-0.4.8-linux-x64.tar.gz.json')));

    const listJson = (await (await fetch(`${baseUrl}/api/deploy/bundles`)).json()) as {
      bundles: Array<{ filename: string; armor_presets?: Array<{ name: string; chars: number }> }>;
    };
    assert.equal(listJson.bundles.length, 1);
    assert.equal(listJson.bundles[0].armor_presets?.length, 2);

    const presetPreview = (await (
      await fetch(`${baseUrl}/api/deploy/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deploy_mode: 'bundle',
          resource_profile: '4c8g',
          armor_preset: '老杨预设',
        }),
      })
    ).json()) as { env_preview: string; compose_preview: string };
    assert.ok(presetPreview.env_preview.includes('ARTEX_MEM_LIMIT=6963m'));
    assert.ok(presetPreview.env_preview.includes('POSTGRES_MEM_LIMIT=1536m'));
    assert.ok(presetPreview.compose_preview.includes('破甲预设: 老杨预设'));

    const unlimitedPreview = (await (
      await fetch(`${baseUrl}/api/deploy/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deploy_mode: 'bundle',
          resource_profile: 'unlimited',
        }),
      })
    ).json()) as { env_preview: string; compose_preview: string };
    assert.ok(!unlimitedPreview.env_preview.includes('ARTEX_MEM_LIMIT='));
    assert.ok(!unlimitedPreview.compose_preview.includes('mem_limit:'));
    assert.ok(unlimitedPreview.compose_preview.includes('破甲预设: 不启用'));

    const customPreview = (await (
      await fetch(`${baseUrl}/api/deploy/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deploy_mode: 'bundle',
          resource_profile: 'custom',
          artex_mem_mb: 4096,
          postgres_mem_mb: 384,
          artex_workers: 4,
        }),
      })
    ).json()) as { env_preview: string; compose_preview: string };
    assert.ok(customPreview.env_preview.includes('ARTEX_MEM_LIMIT=4096m'));
    assert.ok(customPreview.env_preview.includes('POSTGRES_MEM_LIMIT=384m'));
    assert.ok(customPreview.compose_preview.includes('并发 4'));

    const delRes = await fetch(`${baseUrl}/api/deploy/bundles/ARTEX-0.4.8-linux-x64.tar.gz`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    assert.ok(!fs.existsSync(path.join(config.bundlesDir!, '.meta-ARTEX-0.4.8-linux-x64.tar.gz.json')));
  } finally {
    scheduler.stop();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
