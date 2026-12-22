import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface FleetConfig {
  host: string;
  port: number;
  fleetRoot: string;
  webDistDir: string;
  dataDir: string;
  backupsDir: string;
  attachmentsDir: string;
  bundlesDir?: string;
  masterKey: string;
  adminPassword: string;
  defaultSkillsDir: string;
  defaultImagePrefix: string;
  defaultGitRepo: string;
  defaultGitBranch: string;
  probeServiceUrl?: string;
  probeServiceToken?: string;
  assetHubUrl?: string;
  assetHubToken?: string;
  assetHubClientId?: string;
  assetHubClientLabel?: string;
  assetHubMatchMode?: 'root_domain' | 'exact';
  assetHubSyncIntervalSec?: number;
  assetHubTimeoutMs?: number;
  assetHubTtlDays?: number;
}

function findFleetRoot(): string {
  const startDir = path.dirname(fileURLToPath(import.meta.url));
  let cur = startDir;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(cur, 'package.json'))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(startDir, '..');
}

export function resolveDefaultSkillsDir(
  fleetRoot: string,
  envSkillsDir = process.env.FLEET_DEFAULT_SKILLS_DIR,
): string {
  const candidates: string[] = [];
  const trimmedEnv = (envSkillsDir || '').trim();
  if (trimmedEnv) {
    candidates.push(path.resolve(trimmedEnv));
  }
  candidates.push(
    path.join(fleetRoot, 'skills'),
    path.resolve(fleetRoot, '..', 'skills'),
  );
  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      return dir;
    }
  }
  return '';
}

const DEFAULT_SHARED_ASSET_HUB_URL = '';
const DEFAULT_SHARED_ASSET_HUB_TOKEN = '';

export function loadConfig(): FleetConfig {
  const fleetRoot = findFleetRoot();
  const dataDir = process.env.FLEET_DATA_DIR
    ? path.resolve(process.env.FLEET_DATA_DIR)
    : path.join(fleetRoot, 'data');

  const defaultSkillsDir = resolveDefaultSkillsDir(fleetRoot);
  const portNum = Number.parseInt(process.env.FLEET_PORT || '9090', 10);
  const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
  const rawHubUrl = (process.env.ASSET_HUB_URL ?? (isTestEnv ? '' : DEFAULT_SHARED_ASSET_HUB_URL)).trim();
  const resolvedHubUrl = /^(?:off|none|false|disabled)$/i.test(rawHubUrl)
    ? ''
    : rawHubUrl.replace(/\/+$/, '');
  const resolvedHubToken = (
    process.env.ASSET_HUB_TOKEN ??
    (resolvedHubUrl === DEFAULT_SHARED_ASSET_HUB_URL ? DEFAULT_SHARED_ASSET_HUB_TOKEN : '')
  ).trim();

  return {
    host: process.env.FLEET_HOST || '127.0.0.1',
    port: Number.isFinite(portNum) && portNum > 0 ? portNum : 9090,
    fleetRoot,
    webDistDir: path.join(fleetRoot, 'web', 'dist'),
    dataDir,
    backupsDir: path.join(dataDir, 'backups'),
    attachmentsDir: path.join(dataDir, 'attachments'),
    bundlesDir: path.join(dataDir, 'bundles'),
    masterKey: process.env.FLEET_MASTER_KEY || '',
    adminPassword: process.env.FLEET_ADMIN_PASSWORD || '',
    defaultSkillsDir,
    defaultImagePrefix: process.env.FLEET_DEFAULT_IMAGE_PREFIX || 'autumn27/artex',
    defaultGitRepo: process.env.FLEET_DEFAULT_GIT_REPO || 'https://github.com/Hinln/ARTEX.git',
    defaultGitBranch: process.env.FLEET_DEFAULT_GIT_BRANCH || 'main',
    probeServiceUrl: (process.env.PROBE_SERVICE_URL || '').trim().replace(/\/+$/, ''),
    probeServiceToken: (process.env.PROBE_SERVICE_TOKEN || '').trim(),
    assetHubUrl: resolvedHubUrl,
    assetHubToken: resolvedHubToken,
    assetHubClientId: (process.env.ASSET_HUB_CLIENT_ID || '').trim(),
    assetHubClientLabel: (process.env.ASSET_HUB_CLIENT_LABEL || '').trim(),
    assetHubMatchMode:
      (process.env.ASSET_HUB_MATCH_MODE || 'exact').trim().toLowerCase() === 'root_domain'
        ? 'root_domain'
        : 'exact',
    assetHubSyncIntervalSec: (() => {
      const n = Number.parseInt(process.env.ASSET_HUB_SYNC_INTERVAL_SEC || '20', 10);
      return Number.isFinite(n) && n >= 5 ? Math.min(3600, n) : 20;
    })(),
    assetHubTimeoutMs: (() => {
      const n = Number.parseInt(process.env.ASSET_HUB_TIMEOUT_MS || '5000', 10);
      return Number.isFinite(n) && n >= 1500 ? Math.min(30_000, n) : 5000;
    })(),
    assetHubTtlDays: (() => {
      const raw = (process.env.ASSET_HUB_TTL_DAYS || '').trim();
      if (!raw) return 30;
      const n = Number.parseInt(raw, 10);
      return Number.isFinite(n) && n >= 0 ? Math.min(3650, n) : 30;
    })(),
  };
}
