import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { computeAutoVersionFromGit, parseCommitCountFromLink, versionFromBaseAndCount } from '../server/version.js';
import { computeAutoVersion } from '../scripts/version.mjs';

describe('unified auto-incrementing version', () => {
  it('combines package major.minor with monotonically increasing commit count', () => {
    expect(versionFromBaseAndCount('0.2.0', 18)).toBe('0.2.18');
    expect(versionFromBaseAndCount('0.2.0', 19)).toBe('0.2.19');
    expect(versionFromBaseAndCount('1.3.25', 10)).toBe('1.3.25');
    expect(versionFromBaseAndCount(undefined, 5)).toBe('0.0.5');
  });

  it('produces identical version strings in build script (vite/build-info) and server runtime', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const scriptVersion = computeAutoVersion(root);
    const serverVersion = computeAutoVersionFromGit(root, 'HEAD');
    expect(scriptVersion).toBe(serverVersion);
    expect(scriptVersion).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('parses GitHub Link header last page for total commit count', () => {
    const link = '<https://api.github.com/repositories/123/commits?per_page=1&page=42>; rel="last", <https://api.github.com/repositories/123/commits?per_page=1&page=2>; rel="next"';
    expect(parseCommitCountFromLink(link)).toBe(42);
    expect(parseCommitCountFromLink(null)).toBeNull();
    expect(parseCommitCountFromLink('<https://api.github.com/commits?page=2>; rel="next"')).toBeNull();
  });
});
