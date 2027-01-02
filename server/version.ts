import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Combines package.json major.minor with an auto-incrementing build/commit count. */
export function versionFromBaseAndCount(baseVersion: string | undefined | null, commitCount: number): string {
  const [maj = '0', min = '0', pat = '0'] = String(baseVersion || '0.0.0').split('.');
  const major = Number.parseInt(maj, 10) || 0;
  const minor = Number.parseInt(min, 10) || 0;
  const basePatch = Number.parseInt(pat, 10) || 0;
  const safeCount = Number.isFinite(commitCount) && commitCount > 0 ? Math.floor(commitCount) : 0;
  return `${major}.${minor}.${Math.max(basePatch, safeCount)}`;
}

/** Computes unified auto-incrementing version from git commit count of ref in dir. */
export function computeAutoVersionFromGit(dir: string, ref = 'HEAD'): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version?: string };
    const out = execFileSync('git', ['rev-list', '--count', ref], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const count = Number.parseInt(out, 10);
    if (!Number.isFinite(count) || count <= 0) return null;
    return versionFromBaseAndCount(pkg.version, count);
  } catch {
    return null;
  }
}

/** Extracts total commit count from GitHub REST List Commits `Link` header (rel="last" page when per_page=1). */
export function parseCommitCountFromLink(link: string | null): number | null {
  if (!link) return null;
  const m = link.match(/<([^>]+)>\s*;\s*rel="last"/);
  if (!m) return null;
  try {
    const u = new URL(m[1]);
    const page = Number.parseInt(u.searchParams.get('page') || '', 10);
    return Number.isFinite(page) && page > 0 ? page : null;
  } catch {
    return null;
  }
}
