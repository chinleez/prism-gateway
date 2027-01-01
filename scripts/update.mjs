#!/usr/bin/env node
/**
 * Terminal updater for Prism Gateway.
 * Default: downloads GitHub Actions prebuilt bundle (no local build needed).
 * Fallback: git pull --ff-only + npm install (if needed) + npm run build.
 *
 * Usage:
 *   npm run update                 # apply prebuilt release (fallback to source build)
 *   npm run update -- --source     # force git pull + local build
 *   npm run update -- --restart    # restart launchd / systemd managed service afterwards
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const forceSource = args.includes('--source');
const shouldRestartService = args.includes('--restart');
const launchdLabel = process.env.PRISM_LAUNCHD_LABEL || process.env.PRISM_SERVICE_LABEL || 'com.prism-gateway';
const systemdUnit = process.env.PRISM_SYSTEMD_UNIT || process.env.PRISM_SERVICE_LABEL || 'prism-gateway';

function run(cmd, cmdArgs, capture = false) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd: root,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    shell: false,
  });
  return { code: res.status ?? 1, out: (res.stdout || '').trim() };
}

function log(msg) {
  console.log(`\n[prism-update] ${msg}`);
}

function restartManagedService() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  if (process.platform === 'darwin') {
    const target = `gui/${uid}/${launchdLabel}`;
    if (run('launchctl', ['print', target], true).code === 0) {
      log(`重启 launchd 服务 ${launchdLabel}…`);
      return run('launchctl', ['kickstart', '-k', target], true).code === 0;
    }
  }
  if (process.platform === 'linux') {
    if (run('systemctl', ['is-active', `${systemdUnit}.service`], true).code === 0) {
      log(`重启 systemd 服务 ${systemdUnit}…`);
      if (run('systemctl', ['restart', `${systemdUnit}.service`], true).code === 0) return true;
      run('sudo', ['systemctl', 'restart', `${systemdUnit}.service`]);
    }
  }
  return false;
}

function sourceUpdate() {
  if (!fs.existsSync(path.join(root, '.git'))) {
    console.error('[prism-update] 当前目录不是 Git 克隆，无法执行源码更新。');
    process.exit(1);
  }
  const dirty = run('git', ['status', '--porcelain', '--untracked-files=no'], true);
  if (dirty.out) {
    console.error('[prism-update] 本地源码存在未提交的修改，已停止更新以免覆盖你的改动：');
    console.error(dirty.out);
    process.exit(1);
  }
  const before = run('git', ['rev-parse', 'HEAD'], true).out;
  log(`从 GitHub 拉取源码（当前 ${before.slice(0, 7)}）…`);
  if (run('git', ['fetch', '--no-tags', 'origin', 'main']).code !== 0) {
    console.error('[prism-update] git fetch 失败。');
    process.exit(1);
  }
  if (run('git', ['merge', '--ff-only', 'FETCH_HEAD']).code !== 0) {
    console.error('[prism-update] 快进合并失败，已中止。');
    process.exit(1);
  }
  const after = run('git', ['rev-parse', 'HEAD'], true).out;
  const changed = before !== after ? run('git', ['diff', '--name-only', before, after], true).out : '';
  const depsChanged = changed.includes('package.json') || changed.includes('package-lock.json');
  if (depsChanged || !fs.existsSync(path.join(root, 'node_modules'))) {
    const npmArgs = fs.existsSync(path.join(root, 'package-lock.json')) ? ['ci', '--no-audit', '--no-fund'] : ['install', '--no-audit', '--no-fund'];
    log(`安装依赖：npm ${npmArgs.join(' ')}`);
    if (run('npm', npmArgs).code !== 0) process.exit(1);
  }
  log('本地构建 npm run build…');
  if (run('npm', ['run', 'build']).code !== 0) process.exit(1);
}

function main() {
  const prebuiltScript = path.join(root, 'scripts', 'apply-prebuilt.mjs');
  let updatedViaPrebuilt = false;
  if (!forceSource && fs.existsSync(prebuiltScript)) {
    log('正在应用 GitHub Actions 预构建包（无需本地编译）…');
    if (run(process.execPath, [prebuiltScript, '--dir', root]).code === 0) {
      updatedViaPrebuilt = true;
    } else {
      log('预构建更新暂不可用，回退到 git pull + 本地构建…');
    }
  }

  if (!updatedViaPrebuilt) {
    sourceUpdate();
  }

  if (shouldRestartService) {
    if (!restartManagedService()) {
      log('未检测到 launchd / systemd 托管的服务，请手动重启运行中的网关。');
    }
  } else {
    log('更新完成！如服务正在运行，重启后生效（也可在管理台「版本与更新」中点立即重启）。');
  }
}

main();
