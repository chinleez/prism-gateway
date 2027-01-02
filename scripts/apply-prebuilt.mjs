#!/usr/bin/env node
/**
 * Downloads the GitHub Actions prebuilt bundle for Prism Gateway and applies it atomically
 * WITHOUT running a local build (`tsc` / `vite`).
 *
 * Usage:
 *   node scripts/apply-prebuilt.mjs [--dir <projectDir>] [--repo <owner/repo>] [--force]
 *
 * Exit code 0 on success (or when already at the prebuilt commit unless --force).
 * Exit code non-zero when the prebuilt release cannot be downloaded/applied (caller may fall back to source build).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.resolve(arg('--dir', scriptRoot));
const force = process.argv.includes('--force');
let repo = arg('--repo', '');
if (!repo) {
  try {
    repo = process.env.PRISM_UPDATE_REPO || JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).repository?.url?.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/)?.[1] || 'chinleez/prism-gateway';
  } catch {
    repo = process.env.PRISM_UPDATE_REPO || 'chinleez/prism-gateway';
  }
}

const BASE_URL = process.env.PRISM_PREBUILT_BASE_URL || `https://github.com/${repo}/releases/latest/download`;

function log(msg) {
  console.log(`[prism-prebuilt] ${msg}`);
}

async function downloadToFile(url, dest, timeoutMs = 120_000) {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'prism-gateway-updater' } });
  if (!res.ok || !res.body) throw new Error(`下载失败 HTTP ${res.status}（${url}）`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(dest, buf);
  return buf.length;
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function runCmd(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return r.status ?? 1;
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(dir, '.prism-update-'));
  const cleanup = () => {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  try {
    const manifestPath = path.join(tmp, 'manifest.json');
    log(`正在获取预构建清单：${BASE_URL}/manifest.json`);
    await downloadToFile(`${BASE_URL}/manifest.json`, manifestPath, 20_000);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!manifest.commit || typeof manifest.version !== 'string') {
      throw new Error('预构建清单格式不正确');
    }

    // Current installed build commit (dist/build-info.json takes precedence over git HEAD).
    let currentBuildCommit = '';
    try {
      const info = JSON.parse(fs.readFileSync(path.join(dir, 'dist', 'build-info.json'), 'utf8'));
      currentBuildCommit = info.commit || '';
    } catch { /* first prebuilt install */ }

    if (!force && currentBuildCommit && currentBuildCommit === manifest.commit) {
      log(`当前已是 GitHub 预构建版本 ${manifest.shortCommit || manifest.commit.slice(0, 7)}（v${manifest.version}），无需重复应用。`);
      console.log(`PRISM_PREBUILT_RESULT=${JSON.stringify({ applied: false, upToDate: true, commit: manifest.commit, version: manifest.version })}`);
      cleanup();
      return;
    }

    const tarPath = path.join(tmp, 'prism-prebuilt.tar.gz');
    const sumPath = path.join(tmp, 'prism-prebuilt.tar.gz.sha256');
    log('正在下载预构建产物包（含编译好的 dist 与生产依赖）…');
    await downloadToFile(`${BASE_URL}/prism-prebuilt.tar.gz`, tarPath, 180_000);
    try {
      await downloadToFile(`${BASE_URL}/prism-prebuilt.tar.gz.sha256`, sumPath, 20_000);
      const expected = fs.readFileSync(sumPath, 'utf8').trim().split(/\s+/)[0];
      const actual = sha256Hex(fs.readFileSync(tarPath));
      if (expected && expected.toLowerCase() !== actual.toLowerCase()) {
        throw new Error(`SHA-256 校验不一致：期望 ${expected}，实际 ${actual}`);
      }
      log('SHA-256 校验通过。');
    } catch (error) {
      if (String(error.message || '').includes('SHA-256')) throw error;
      log('未获取到 sha256 校验文件，跳过哈希校验（不影响后续解包校验）。');
    }

    const extractDir = path.join(tmp, 'extract');
    fs.mkdirSync(extractDir);
    if (runCmd('tar', ['-xzf', tarPath, '-C', extractDir]) !== 0) {
      throw new Error('解压预构建包失败');
    }

    // Sanity-check extracted bundle.
    for (const rel of ['dist/server/index.js', 'dist/web/index.html', 'package.json']) {
      if (!fs.existsSync(path.join(extractDir, rel))) {
        throw new Error(`预构建包缺少关键文件：${rel}`);
      }
    }

    const isGitRepo = fs.existsSync(path.join(dir, '.git'));
    const oldLockHash = fs.existsSync(path.join(dir, 'package-lock.json')) ? sha256Hex(fs.readFileSync(path.join(dir, 'package-lock.json'))) : '';
    const newLockHash = fs.existsSync(path.join(extractDir, 'package-lock.json')) ? sha256Hex(fs.readFileSync(path.join(extractDir, 'package-lock.json'))) : '';
    const lockChanged = oldLockHash !== newLockHash;

    // Backup existing dist for rollback on error.
    const distPath = path.join(dir, 'dist');
    const distBackup = path.join(tmp, 'dist-backup');
    if (fs.existsSync(distPath)) fs.renameSync(distPath, distBackup);
    try {
      fs.renameSync(path.join(extractDir, 'dist'), distPath);

      // Copy package.json & lockfile.
      fs.copyFileSync(path.join(extractDir, 'package.json'), path.join(dir, 'package.json'));
      if (fs.existsSync(path.join(extractDir, 'package-lock.json'))) {
        fs.copyFileSync(path.join(extractDir, 'package-lock.json'), path.join(dir, 'package-lock.json'));
      }

      // Keep scripts used for restart/update fresh.
      fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
      for (const rel of ['scripts/restart-server.mjs', 'scripts/update.mjs', 'scripts/apply-prebuilt.mjs', 'scripts/write-build-info.mjs', 'scripts/version.mjs']) {
        const src = path.join(extractDir, rel);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dir, rel));
      }

      // Dependencies: prebuilt bundle ships pure-JS production node_modules.
      if (!isGitRepo) {
        // Standalone prebuilt install: swap whole node_modules atomically from bundle.
        const nmPath = path.join(dir, 'node_modules');
        const nmBackup = path.join(tmp, 'node_modules-backup');
        if (fs.existsSync(nmPath)) fs.renameSync(nmPath, nmBackup);
        fs.renameSync(path.join(extractDir, 'node_modules'), nmPath);
      } else if (lockChanged || !fs.existsSync(path.join(dir, 'node_modules'))) {
        log('依赖清单发生变化，执行一次依赖同步（git 克隆保留开发依赖）…');
        const npmArgs = fs.existsSync(path.join(dir, 'package-lock.json'))
          ? ['ci', '--no-audit', '--no-fund']
          : ['install', '--no-audit', '--no-fund'];
        if (runCmd('npm', npmArgs, dir) !== 0) {
          throw new Error('依赖同步失败');
        }
      } else {
        log('依赖未变化，跳过 npm install。');
      }

      // Always write dist/build-info.json with the prebuilt manifest commit.
      fs.writeFileSync(
        path.join(dir, 'dist', 'build-info.json'),
        JSON.stringify(
          {
            version: manifest.version,
            commit: manifest.commit,
            shortCommit: manifest.shortCommit || manifest.commit.slice(0, 7),
            builtAt: manifest.builtAt || new Date().toISOString(),
          },
          null,
          2,
        ) + '\n',
      );
    } catch (error) {
      // Roll back dist on failure.
      try {
        if (fs.existsSync(distPath)) fs.rmSync(distPath, { recursive: true, force: true });
        if (fs.existsSync(distBackup)) fs.renameSync(distBackup, distPath);
      } catch { /* ignore rollback error */ }
      throw error;
    }

    log(`预构建更新应用成功：v${manifest.version} (${manifest.shortCommit || manifest.commit.slice(0, 7)})，重启服务后生效。`);
    console.log(`PRISM_PREBUILT_RESULT=${JSON.stringify({ applied: true, upToDate: false, commit: manifest.commit, version: manifest.version })}`);
    cleanup();
  } catch (error) {
    cleanup();
    throw error;
  }
}

main().catch((error) => {
  console.error(`[prism-prebuilt] 应用预构建失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
