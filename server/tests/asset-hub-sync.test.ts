import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AssetHubSyncService } from '../asset-hub-sync.js';
import type { FleetConfig } from '../config.js';
import { FleetDB } from '../db.js';

function createTempFleetDB(): { db: FleetDB; dir: string; config: FleetConfig } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artex-fleet-hub-test-'));
  const dbPath = path.join(dir, 'fleet.db');
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(dbPath, masterKey);
  const config: FleetConfig = {
    host: '127.0.0.1',
    port: 9090,
    fleetRoot: dir,
    webDistDir: path.join(dir, 'web', 'dist'),
    dataDir: dir,
    backupsDir: path.join(dir, 'backups'),
    attachmentsDir: path.join(dir, 'attachments'),
    masterKey: '',
    adminPassword: '',
    defaultSkillsDir: '',
    defaultImagePrefix: 'autumn27/artex',
    defaultGitRepo: '',
    defaultGitBranch: 'main',
    assetHubMatchMode: 'exact',
    assetHubTtlDays: 30,
  };
  return { db, dir, config };
}

test('AssetHubSyncService: exact URL/subdomain mutual dedup and 30-day local expiry', async () => {
  let seq = 0;
  const targets = new Map<
    string,
    {
      target_key: string;
      root_key: string;
      display_value: string;
      status: string;
      owner_client_id: string;
      owner_label: string;
      source_file: string;
      batch_id: string;
      first_seen_at: string;
      expires_at: string;
      updated_at: string;
      seq: number;
    }
  >();

  const server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const clientId = auth === 'tok-a' ? 'fleet-a' : 'fleet-b';
    const clientLabel = auth === 'tok-a' ? 'AliceFleet' : 'BobFleet';
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && urlObj.pathname === '/v1/me') {
        res.end(JSON.stringify({
          ok: true,
          client: { id: clientId, label: clientLabel, enabled: true, last_seen_at: '', last_pull_seq: 0 },
          is_admin: false,
          server_seq: seq,
          default_match_mode: 'exact',
        }));
        return;
      }

      if (req.method === 'POST' && urlObj.pathname === '/v1/targets/claim') {
        const accepted: unknown[] = [];
        const conflicts: unknown[] = [];
        const nowMs = Date.now();
        const now = new Date(nowMs).toISOString();
        const ttlDays = Number(body.ttl_days ?? 30);
        const expiresAt = ttlDays > 0 ? new Date(nowMs + ttlDays * 24 * 3600 * 1000).toISOString() : '';

        for (const item of body.targets || []) {
          const exactKey = String(item.target_key);
          const rk = item.root_key || exactKey;
          const existing = targets.get(exactKey);
          if (
            existing &&
            existing.status !== 'released' &&
            (!existing.expires_at || existing.expires_at > now) &&
            !(existing.owner_client_id === clientId && existing.batch_id === body.batch_id)
          ) {
            conflicts.push({
              input_key: exactKey,
              target_key: exactKey,
              root_key: rk,
              matched_key: existing.target_key,
              matched_by: 'target_key',
              status: existing.status,
              owner_client_id: existing.owner_client_id,
              owner_label: existing.owner_label,
              source_file: existing.source_file,
              first_seen_at: existing.first_seen_at,
              lease_expires_at: '',
            });
          } else {
            seq++;
            targets.set(exactKey, {
              target_key: exactKey,
              root_key: rk,
              display_value: item.display_value || exactKey,
              status: body.mode || 'claimed',
              owner_client_id: clientId,
              owner_label: clientLabel,
              source_file: item.source_file || body.source_file || '',
              batch_id: body.batch_id || '',
              first_seen_at: now,
              expires_at: expiresAt,
              updated_at: now,
              seq,
            });
            accepted.push({
              input_key: exactKey,
              target_key: exactKey,
              root_key: rk,
              display_value: item.display_value || exactKey,
              status: body.mode || 'claimed',
              seq,
            });
          }
        }
        res.end(JSON.stringify({
          ok: true,
          mode: body.mode || 'claimed',
          match_mode: 'exact',
          total: accepted.length + conflicts.length,
          accepted,
          conflicts,
          invalid: [],
          server_seq: seq,
        }));
        return;
      }

      if (req.method === 'POST' && urlObj.pathname === '/v1/sync/push') {
        res.end(JSON.stringify({
          ok: true,
          inserted_targets: 0,
          skipped_conflicts: 0,
          released_targets: 0,
          upserted_host_profiles: 0,
          server_seq: seq,
        }));
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/v1/sync/pull') {
        const since = Number(urlObj.searchParams.get('since_seq') || '0');
        const items = Array.from(targets.values())
          .filter((t) => t.seq > since)
          .sort((a, b) => a.seq - b.seq);
        res.end(JSON.stringify({
          ok: true,
          since_seq: since,
          next_seq: seq,
          server_seq: seq,
          has_more: false,
          targets: items,
          host_profiles: [],
        }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const hubUrl = `http://127.0.0.1:${port}`;

  const a = createTempFleetDB();
  const b = createTempFleetDB();

  try {
    const syncA = new AssetHubSyncService(a.db, { ...a.config, assetHubUrl: hubUrl, assetHubToken: 'tok-a' });
    const syncB = new AssetHubSyncService(b.db, { ...b.config, assetHubUrl: hubUrl, assetHubToken: 'tok-b' });
    assert.equal(syncA.getMatchMode(), 'exact');
    assert.equal(syncA.getTtlDays(), 30);

    // Fleet A claims exact URL https://a.example.com
    const claimA = await syncA.claimAcquiredTargets(
      [{ target_key: 'url:https://a.example.com', display_value: 'https://a.example.com' }],
      { batchId: 'b-a', sourceFile: 'a.xlsx' },
    );
    assert.equal(claimA.usedRemote, true);
    assert.equal(claimA.acceptedKeys.has('url:https://a.example.com'), true);

    // Fleet B gets conflict on identical URL, but sibling subdomain https://b.example.com is ACCEPTED!
    const claimB = await syncB.claimAcquiredTargets(
      [
        { target_key: 'url:https://a.example.com', display_value: 'https://a.example.com' },
        { target_key: 'url:https://b.example.com', display_value: 'https://b.example.com' },
      ],
      { batchId: 'b-b', sourceFile: 'b.xlsx' },
    );
    assert.equal(claimB.usedRemote, true);
    assert.equal(claimB.conflictKeys.has('url:https://a.example.com'), true);
    assert.equal(claimB.conflictDetails.get('url:https://a.example.com')?.owner_label, 'AliceFleet');
    assert.equal(claimB.acceptedKeys.has('url:https://b.example.com'), true);

    // Fleet A pulls sync -> locally mirrors exact URL only (does NOT pollute root domain:example.com)
    await syncA.tickSync();
    const localA = a.db.findExistingAssetTargets(['url:https://b.example.com', 'domain:example.com']);
    assert.equal(localA.has('url:https://b.example.com'), true);
    assert.equal(localA.has('domain:example.com'), false);

    // Verify normalizeAssetRegistryInPlace in exact mode does NOT collapse URLs/IPs or strip expires_at
    a.db.recordAssetTargets(
      [
        {
          target_key: 'url:https://sub1.keep.example:8443/app',
          display_value: 'https://sub1.keep.example:8443/app',
          scope_kind: 'subdomain',
          source_file: 'exact.xlsx',
          batch_id: 'b-exact',
          item_id: 'i-exact',
        },
        {
          target_key: 'ip:203.0.113.10',
          display_value: '203.0.113.10',
          scope_kind: 'ip',
          source_file: 'exact.xlsx',
          batch_id: 'b-exact',
          item_id: 'i-exact',
        },
      ],
      { ttlDays: 30 },
    );
    a.db.normalizeAssetRegistryInPlace({ includeFileBatches: true, mode: 'exact' });
    const exactQuery = a.db.queryAssetRegistryRootItems(100, '', { mode: 'exact' });
    const exactKeys = new Set(exactQuery.items.map((x) => x.target_key));
    assert.equal(exactKeys.has('url:https://sub1.keep.example:8443/app'), true);
    assert.equal(exactKeys.has('ip:203.0.113.10'), true);
    assert.equal(exactKeys.has('domain:keep.example'), false);

    // Verify encrypted UI config update & reload
    const updatedCfg = syncA.updateConfig({
      enabled: true,
      url: hubUrl,
      token: 'tok-a',
      match_mode: 'exact',
      ttl_days: 30,
      sync_interval_sec: 15,
    });
    assert.equal(updatedCfg.config.source, 'ui');
    assert.equal(updatedCfg.config.has_token, true);
    assert.equal(updatedCfg.config.sync_interval_sec, 15);
    const reloaded = new AssetHubSyncService(a.db, a.config);
    assert.equal(reloaded.getPublicConfig().url, hubUrl);
    assert.equal(reloaded.getPublicConfig().has_token, true);

    // Simulate 31 days later -> local pruning expires old records so re-scanning is allowed
    const day31Iso = new Date(Date.now() + 31 * 24 * 3600 * 1000).toISOString();
    const pruned = a.db.pruneExpiredAssetTargets(30, day31Iso);
    assert.ok(pruned >= 1);
    const localAfterExpiry = a.db.findExistingAssetTargets(['url:https://b.example.com']);
    assert.equal(localAfterExpiry.has('url:https://b.example.com'), false);
  } finally {
    a.db.close();
    b.db.close();
    fs.rmSync(a.dir, { recursive: true, force: true });
    fs.rmSync(b.dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
