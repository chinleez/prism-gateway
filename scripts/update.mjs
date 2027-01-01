#!/usr/bin/env node
/**
 * Terminal updater: pulls the latest code from GitHub, installs dependencies if
 * they changed, and rebuilds the project.
 *
 * Usage:
 *   npm run update
 *   node scripts/update.mjs --restart     # also restarts a systemd / launchd managed service afterwards
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const shouldRestartService = args.includes('--restart');
const branchIndex = args.indexOf('--branch');
const branch = branchIndex !== -1 && args[branchIndex + 1] ? args[branchIndex + 1] : 'main';
const launchdLabel = process.env.PRISM_LAUNCHD_LABEL || 'com.prism-gateway';
const systemdUnit = process.env.PRISM_SYSTEMD_UNIT || 'prism-gateway';

function run(cmd, cmdArgs, capture = false) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd: root,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
    },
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
    const check = run('launchctl', ['print', target], true);
    if (check.code === 0) {
      log(`重启 launchd 服务 ${launchdLabel}…`);
      const r = run('launchctl', ['kickstart', '-k', target], true);
      return r.code === 0;
    }
  }
  if (process.platform === 'linux') {
    const sysCheck = run('systemctl', ['is-active', `${systemdUnit}.service`], true);
    if (sysCheck.code === 0) {
      log(`重启 systemd 服务 ${systemdUnit}…`);
      const r = run('systemctl', ['restart', `${systemdUnit}.service`], true);
      if (r.code === 0) return true;
      run('sudo', ['systemctl', 'restart', `${systemdUnit}.service`]);
    }
  }
  return false;
}

function main() {
  if (!fs.existsSync(path.join(root, '.git'))) {
    console.error('[prism-update] 当前目录不是 Git 克隆，无法执行 git pull。请使用 install.sh 安装或重新克隆仓库。');
    process.exit(1);
  }

  const dirty = run('git', ['status', '--porcelain', '--untracked-files=no'], true);
  if (dirty.out) {
    console.error('[prism-update] 本地源码存在未提交的修改，已停止更新以免覆盖你的改动：');
    console.error(dirty.out);
    process.exit(1);
  }

  const before = run('git', ['rev-parse', 'HEAD'], true).out;
  log(`当前提交 ${before.slice(0, 7)}，从 GitHub 拉取 ${branch}…`);
  if (run('git', ['fetch', '--no-tags', 'origin', branch]).code !== 0) {
    console.error('[prism-update] git fetch 失败，请检查网络或 GitHub 访问。');
    process.exit(1);
  }
  if (run('git', ['merge', '--ff-only', 'FETCH_HEAD']).code !== 0) {
    console.error('[prism-update] 快进合并失败（本地存在分叉提交），已中止更新。');
    process.exit(1);
  }

  const after = run('git', ['rev-parse', 'HEAD'], true).out;
  log(`代码版本：${before.slice(0, 7)} → ${after.slice(0, 7)}`);

  const changed =
    before !== after ? new Set(run('git', ['diff', '--name-only', before, after], true).out.split('\n')) : new Set();
  const depsChanged = changed.has('package.json') || changed.has('package-lock.json');
  const needDeps = depsChanged || !fs.existsSync(path.join(root, 'node_modules'));

  if (needDeps) {
    const npmArgs = fs.existsSync(path.join(root, 'package-lock.json'))
      ? ['ci', '--no-audit', '--no-fund']
      : ['install', '--no-audit', '--no-fund'];
    log(`安装依赖：npm ${npmArgs.join(' ')}`);
    if (run('npm', npmArgs).code !== 0) {
      console.error('[prism-update] 依赖安装失败。');
      process.exit(1);
    }
  } else {
    log('依赖未变化，跳过安装。');
  }

  log('构建前后端 npm run build…');
  if (run('npm', ['run', 'build']).code !== 0) {
    console.error('[prism-update] 构建失败，请查看上方错误信息。');
    process.exit(1);
  }

  if (shouldRestartService) {
    if (!restartManagedService()) {
      log('未检测到由 launchd / systemd 托管的服务，请手动重启正在运行的网关进程。');
    }
  } else {
    console.log('\n[prism-update] 更新并构建完成！如果服务正在运行，请重启它以运行新版本：');
    console.log(`  lsof -ti tcp:${process.env.PORT || 8787} | xargs kill`);
    console.log('  npm start');
  }
}

main();
