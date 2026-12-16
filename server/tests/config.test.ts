import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, resolveDefaultSkillsDir } from '../config.js';

test('resolveDefaultSkillsDir follows env -> fleetRoot/skills -> ../skills -> empty priority', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-config-skills-'));
  try {
    const fleetRoot = path.join(base, 'fleet');
    const localSkills = path.join(fleetRoot, 'skills');
    const parentSkills = path.join(base, 'skills');
    const customSkills = path.join(base, 'custom-skills');
    const missingSkills = path.join(base, 'missing-skills');
    fs.mkdirSync(fleetRoot, { recursive: true });

    // 1. None exist -> empty string
    assert.equal(resolveDefaultSkillsDir(fleetRoot, ''), '');
    assert.equal(resolveDefaultSkillsDir(fleetRoot, missingSkills), '');

    // 2. Fallback to ../skills when fleetRoot/skills does not exist
    fs.mkdirSync(parentSkills, { recursive: true });
    assert.equal(resolveDefaultSkillsDir(fleetRoot, ''), parentSkills);
    assert.equal(resolveDefaultSkillsDir(fleetRoot, missingSkills), parentSkills);

    // 3. Prefer fleetRoot/skills over ../skills when both exist
    fs.mkdirSync(localSkills, { recursive: true });
    assert.equal(resolveDefaultSkillsDir(fleetRoot, ''), localSkills);
    assert.equal(resolveDefaultSkillsDir(fleetRoot, missingSkills), localSkills);

    // 4. Prioritize explicit FLEET_DEFAULT_SKILLS_DIR over both
    fs.mkdirSync(customSkills, { recursive: true });
    assert.equal(resolveDefaultSkillsDir(fleetRoot, customSkills), customSkills);
    assert.equal(resolveDefaultSkillsDir(fleetRoot, `  ${customSkills}  `), customSkills);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('loadConfig uses repo-local skills by default, honors env override, and keeps ARTEX deploy defaults', () => {
  const saved = {
    skills: process.env.FLEET_DEFAULT_SKILLS_DIR,
    imagePrefix: process.env.FLEET_DEFAULT_IMAGE_PREFIX,
    gitRepo: process.env.FLEET_DEFAULT_GIT_REPO,
    gitBranch: process.env.FLEET_DEFAULT_GIT_BRANCH,
  };
  const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-env-skills-'));
  try {
    delete process.env.FLEET_DEFAULT_SKILLS_DIR;
    delete process.env.FLEET_DEFAULT_IMAGE_PREFIX;
    delete process.env.FLEET_DEFAULT_GIT_REPO;
    delete process.env.FLEET_DEFAULT_GIT_BRANCH;

    const cfg = loadConfig();
    assert.equal(cfg.defaultSkillsDir, path.join(cfg.fleetRoot, 'skills'));
    assert.equal(cfg.bundlesDir, path.join(cfg.dataDir, 'bundles'));
    assert.equal(cfg.defaultImagePrefix, 'autumn27/artex');
    assert.equal(cfg.defaultGitRepo, 'https://github.com/Hinln/ARTEX.git');
    assert.equal(cfg.defaultGitBranch, 'main');

    process.env.FLEET_DEFAULT_SKILLS_DIR = customDir;
    const overridden = loadConfig();
    assert.equal(overridden.defaultSkillsDir, customDir);
  } finally {
    fs.rmSync(customDir, { recursive: true, force: true });
    if (saved.skills === undefined) delete process.env.FLEET_DEFAULT_SKILLS_DIR;
    else process.env.FLEET_DEFAULT_SKILLS_DIR = saved.skills;
    if (saved.imagePrefix === undefined) delete process.env.FLEET_DEFAULT_IMAGE_PREFIX;
    else process.env.FLEET_DEFAULT_IMAGE_PREFIX = saved.imagePrefix;
    if (saved.gitRepo === undefined) delete process.env.FLEET_DEFAULT_GIT_REPO;
    else process.env.FLEET_DEFAULT_GIT_REPO = saved.gitRepo;
    if (saved.gitBranch === undefined) delete process.env.FLEET_DEFAULT_GIT_BRANCH;
    else process.env.FLEET_DEFAULT_GIT_BRANCH = saved.gitBranch;
  }
});
