import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UpdateManager } from '../server/update.js';
import { startTestApp, sleep, type TestApp } from './helpers.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: path.join(os.tmpdir(), 'prism-nonexistent-gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_TERMINAL_PROMPT: '0',
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).toString().trim();
}

function writePkg(dir: string, version: string): void {
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'prism-gateway',
        version,
        scripts: {
          // Fast deterministic fake build so pull jobs can be tested without tsc/vite.
          build: 'node -e "require(\'fs\').writeFileSync(\'BUILD_OK.txt\', \'built-' + version + '\')"',
        },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ name: 'prism-gateway', version, lockfileVersion: 3, packages: {} }, null, 2));
  fs.writeFileSync(path.join(dir, 'version.txt'), `release-${version}\n`);
}

function commitAndPush(dir: string, version: string): string {
  writePkg(dir, version);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', `release ${version}`]);
  git(dir, ['push', 'origin', 'main']);
  return git(dir, ['rev-parse', 'HEAD']);
}

async function makeGitFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-update-test-'));
  cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }));
  const origin = path.join(base, 'origin.git');
  fs.mkdirSync(origin);
  git(origin, ['init', '--bare', '--initial-branch=main']);

  const seed = path.join(base, 'seed');
  git(base, ['clone', origin, seed]);
  git(seed, ['config', 'user.name', 'Test']);
  git(seed, ['config', 'user.email', 'test@example.com']);
  commitAndPush(seed, '0.1.0');

  const appDir = path.join(base, 'app');
  git(base, ['clone', '--branch', 'main', origin, appDir]);
  git(appDir, ['config', 'user.name', 'Test']);
  git(appDir, ['config', 'user.email', 'test@example.com']);
  // Pretend dependencies exist so unchanged-lockfile updates skip npm ci.
  fs.mkdirSync(path.join(appDir, 'node_modules'), { recursive: true });

  const seedPush = async (version: string) => commitAndPush(seed, version);
  return { base, origin, seed, appDir, seedPush };
}

describe('UpdateManager with local git origin', () => {
  it('detects GitHub updates via git fetch, caches results, pulls and builds cleanly', async () => {
    const fx = await makeGitFixture();
    const manager = new UpdateManager({ rootDir: fx.appDir, branch: 'main', repo: 'local/test' });
    manager.minForceIntervalMs = 0;
    cleanups.push(() => manager.close());

    const first = await manager.checkStatus(true);
    expect(first.isGitRepo).toBe(true);
    expect(first.canPull).toBe(true);
    expect(first.source).toBe('git');
    expect(first.updateAvailable).toBe(false);
    expect(first.behindCount).toBe(0);
    expect(first.version).toBe('0.1.1');
    expect(first.currentCommit).toBe(first.latestCommit);

    // Push a new release to the "GitHub" origin.
    await fx.seedPush('0.2.0');

    // Non-force check within cache TTL returns the cached result (no extra remote round trip).
    const cached = await manager.checkStatus(false);
    expect(cached.checkedAt).toBe(first.checkedAt);
    expect(cached.updateAvailable).toBe(false);

    // Forced check sees the new commit.
    const fresh = await manager.checkStatus(true);
    expect(fresh.updateAvailable).toBe(true);
    expect(fresh.behindCount).toBe(1);
    expect(fresh.aheadCount).toBe(0);
    expect(fresh.latestVersion).toBe('0.2.2');
    expect(fresh.latestCommitMessage).toBe('release 0.2.0');

    // Run the pull + build job.
    const started = await manager.startPull();
    expect(started.state).toBe('running');

    let job = started;
    for (let i = 0; i < 100; i++) {
      await sleep(100);
      const st = await manager.checkStatus(false);
      job = st.job;
      if (job.state !== 'running') break;
    }
    expect(job.state).toBe('success');
    expect(job.restartRequired).toBe(true);
    expect(fs.readFileSync(path.join(fx.appDir, 'version.txt'), 'utf8').trim()).toBe('release-0.2.0');
    expect(fs.readFileSync(path.join(fx.appDir, 'BUILD_OK.txt'), 'utf8')).toBe('built-0.2.0');

    // After pulling, status reports up-to-date and new version.
    const after = await manager.checkStatus(true);
    expect(after.updateAvailable).toBe(false);
    expect(after.behindCount).toBe(0);
    expect(after.version).toBe('0.2.2');
  });

  it('refuses to overwrite local uncommitted changes', async () => {
    const fx = await makeGitFixture();
    const manager = new UpdateManager({ rootDir: fx.appDir, branch: 'main', repo: 'local/test' });
    manager.minForceIntervalMs = 0;
    cleanups.push(() => manager.close());

    fs.writeFileSync(path.join(fx.appDir, 'version.txt'), 'my-local-uncommitted-edit');
    await fx.seedPush('0.3.0');

    await expect(manager.startPull()).rejects.toMatchObject({ code: 'dirty_working_tree' });
    expect(fs.readFileSync(path.join(fx.appDir, 'version.txt'), 'utf8')).toBe('my-local-uncommitted-edit');
  });

  it('reports non-git directories as not pullable', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-notgit-'));
    cleanups.push(() => fs.rmSync(plain, { recursive: true, force: true }));
    writePkg(plain, '1.0.0');
    // Avoid external network in this test by pointing at an invalid branch fetch? Non-git uses GitHub API;
    // instead only test startPull rejection which needs no network.
    const manager = new UpdateManager({ rootDir: plain });
    cleanups.push(() => manager.close());
    await expect(manager.startPull()).rejects.toMatchObject({ code: 'not_git_repo' });
  });
});

describe('Admin update HTTP endpoints', () => {
  it('serves status, blocks unauthenticated access, and runs pull jobs over HTTP', async () => {
    const fx = await makeGitFixture();
    const app: TestApp = await startTestApp({ adminPassword: 'admin123' });
    cleanups.push(() => app.close());

    // Point the app's UpdateManager at our isolated local repo before any calls.
    app.instance.updates.rootDir = fx.appDir;
    app.instance.updates.branch = 'main';
    app.instance.updates.minForceIntervalMs = 0;

    // Unauthenticated -> 401.
    const unauth = await app.request(`${app.baseUrl}/api/admin/update/status`);
    expect(unauth.res.status).toBe(401);

    await app.login();
    const st = await app.admin('GET', '/update/status?force=1');
    expect(st.status).toBe(200);
    expect(st.data).toMatchObject({ isGitRepo: true, canPull: true, updateAvailable: false, version: '0.1.1' });
    expect(st.data.job.state).toBe('idle');

    await fx.seedPush('0.4.0');
    await app.admin('POST', '/update/check');
    const afterCheck = await app.admin('GET', '/update/status');
    expect(afterCheck.data.updateAvailable).toBe(true);
    expect(afterCheck.data.behindCount).toBe(1);

    const pull = await app.admin('POST', '/update/pull');
    expect(pull.status).toBe(202);
    expect(pull.data.state).toBe('running');

    // Concurrent second pull must be rejected with 409 while running.
    const conflict = await app.admin('POST', '/update/pull');
    expect(conflict.status).toBe(409);

    let jobState = 'running';
    for (let i = 0; i < 100; i++) {
      await sleep(100);
      const res = await app.admin('GET', '/update/status');
      jobState = res.data.job.state;
      if (jobState !== 'running') break;
    }
    expect(jobState).toBe('success');
    expect(fs.existsSync(path.join(fx.appDir, 'BUILD_OK.txt'))).toBe(true);

    // Restart endpoint must refuse safely in vitest process (never kills test runner).
    const restart = await app.admin('POST', '/update/restart');
    expect(restart.status).toBe(400);
    expect(restart.data.error.code).toBe('restart_unsupported');
  });
});
