#!/usr/bin/env node
/** Writes dist/build-info.json after a local or CI build so running instances can report their build commit. */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

let commit = process.env.BUILD_COMMIT || process.env.GITHUB_SHA || '';
if (!commit) {
  try {
    commit = execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    commit = 'unknown';
  }
}

const info = {
  version: pkg.version || '0.0.0',
  commit: commit || 'unknown',
  shortCommit: commit && commit !== 'unknown' ? commit.slice(0, 7) : 'unknown',
  builtAt: new Date().toISOString(),
};

fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
fs.writeFileSync(path.join(root, 'dist', 'build-info.json'), JSON.stringify(info, null, 2) + '\n');
