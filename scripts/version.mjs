import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Unified auto-incrementing version rule:
 * major.minor come from package.json; patch = max(pkgPatch, git commit count of ref).
 * Every commit on main increments the patch number by 1, locally and in CI alike.
 */
export function computeAutoVersion(rootDir, ref = 'HEAD') {
  let pkgVersion = '0.0.0';
  try {
    pkgVersion = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    // ignore
  }
  const [maj = '0', min = '0', pat = '0'] = String(pkgVersion).split('.');
  const basePatch = Number.parseInt(pat, 10) || 0;
  let count = 0;
  try {
    count =
      Number.parseInt(
        execFileSync('git', ['rev-list', '--count', ref], {
          cwd: rootDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim(),
        10,
      ) || 0;
  } catch {
    count = 0;
  }
  const patch = count > 0 ? Math.max(basePatch, count) : basePatch;
  return `${Number.parseInt(maj, 10) || 0}.${Number.parseInt(min, 10) || 0}.${patch}`;
}
