import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ArtexClient } from './artex-client.js';
import { AssetHubSyncService } from './asset-hub-sync.js';
import { loadConfig } from './config.js';
import { loadOrCreateMasterKey } from './crypto.js';
import { FleetDB } from './db.js';
import { FleetOrchestrator } from './deployer.js';
import { FleetKBSyncService, seedCuratedFleetKB } from './kb-sync.js';
import { EgressProxyBridge } from './egress-proxy-bridge.js';
import { ProbeEgressRouter } from './probe-egress-router.js';
import { createApiApp } from './routes.js';
import { AutoSyncScheduler } from './scheduler.js';
import { TaskCleanupManager } from './task-cleanup.js';
import { TunnelManager } from './tunnel.js';
import { NodeProxyManager } from './node-proxy.js';

function main(): void {
  const config = loadConfig();
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.backupsDir, { recursive: true });
  fs.mkdirSync(config.attachmentsDir, { recursive: true });
  fs.mkdirSync(config.bundlesDir || path.join(config.dataDir, 'bundles'), { recursive: true });

  const masterKey = loadOrCreateMasterKey(config.dataDir, config.masterKey);
  const dbPath = path.join(config.dataDir, 'fleet.db');
  const db = new FleetDB(dbPath, masterKey);
  const kbSeedRes = seedCuratedFleetKB(db, config.fleetRoot);
  if (kbSeedRes.inserted > 0) {
    console.log(
      `[ArtexFleet Lite] Seeded ${kbSeedRes.inserted} curated generic KB entries from seeds/fleet-kb-approved.json (skipped=${kbSeedRes.skipped})`,
    );
  }
  const tplSeedRes = db.seedDefaultTaskTemplates();
  if (tplSeedRes.inserted > 0 || tplSeedRes.upgraded > 0) {
    console.log(
      `[ArtexFleet Lite] Task template preset ready (inserted=${tplSeedRes.inserted}, upgraded=${tplSeedRes.upgraded})`,
    );
  }
  const tunnels = new TunnelManager(db);
  const proxyCookieSecret = crypto
    .createHmac('sha256', masterKey)
    .update('artex-fleet-node-proxy-v1')
    .digest('hex');
  const nodeProxies = new NodeProxyManager(config.host, proxyCookieSecret);
  const artexClient = new ArtexClient(db, tunnels);
  const assetHub = new AssetHubSyncService(db, config);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient, { assetHub });
  const probeEgressRouter = new ProbeEgressRouter(db, tunnels);
  const egressProxyBridge = new EgressProxyBridge(probeEgressRouter);
  const kbSync = new FleetKBSyncService(db, artexClient);
  const taskCleanup = new TaskCleanupManager(db, artexClient);
  orchestrator.setTaskCleanup(taskCleanup);
  const scheduler = new AutoSyncScheduler(db, orchestrator, { kbSync, taskCleanup, assetHub });

  const app = createApiApp({
    config,
    db,
    masterKey,
    tunnels,
    nodeProxies,
    artexClient,
    orchestrator,
    scheduler,
    kbSync,
    taskCleanup,
    probeEgressRouter,
    egressProxyBridge,
    assetHub,
  });

  const server = app.listen(config.port, config.host, () => {
    const displayHost = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;
    console.log(`[ArtexFleet Lite] Console listening on http://${displayHost}:${config.port} (bind=${config.host})`);
    console.log(`[ArtexFleet Lite] Data dir: ${config.dataDir}`);
    if (config.probeServiceUrl) {
      console.log(`[ArtexFleet Lite] Probe microservice: ${config.probeServiceUrl} (with private child-egress bridge & builtin fallback)`);
    }
    if (assetHub.isEnabled()) {
      console.log(`[ArtexFleet Lite] Mutual asset hub sync: ENABLED (${config.assetHubUrl}, mode=${config.assetHubMatchMode}, interval=${config.assetHubSyncIntervalSec}s)`);
    }
    if (config.adminPassword) {
      console.log('[ArtexFleet Lite] Panel admin password gate: ENABLED');
    }
    scheduler.start();
  });

  nodeProxies.attachUpgradeHandler(server);

  const shutdown = () => {
    console.log('\n[ArtexFleet Lite] Shutting down...');
    scheduler.stop();
    egressProxyBridge.close();
    probeEgressRouter.closeAll();
    nodeProxies.closeAll();
    tunnels.closeAll();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => {
      db.close();
      process.exit(0);
    }, 3000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
