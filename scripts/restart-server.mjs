#!/usr/bin/env node
/**
 * Detached restart helper: waits for the old server process to exit, then spawns
 * `node dist/server/index.js` detached with the same environment and working directory.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index !== -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const pid = Number(arg('--pid', '0'));
const cwd = path.resolve(arg('--cwd', process.cwd()));
const logFile = path.resolve(arg('--log', path.join(cwd, 'data', 'server.log')));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(p) {
  if (!p || p <= 0) return false;
  try {
    process.kill(p, 0);
    return true;
  } catch (error) {
    return error && error.code !== 'ESRCH';
  }
}

async function main() {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });

  for (let i = 0; i < 50; i += 1) {
    if (!isAlive(pid)) break;
    await sleep(200);
  }
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
    await sleep(400);
  }
  await sleep(300);

  const fd = fs.openSync(logFile, 'a');
  try {
    fs.writeSync(fd, `\n[prism-restart] ${new Date().toISOString()} restarting Prism Gateway (from PID ${pid})...\n`);
  } catch {
    // ignore log write failure
  }
  const child = spawn(process.execPath, [path.join(cwd, 'dist', 'server', 'index.js')], {
    cwd,
    env: process.env,
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  fs.closeSync(fd);
  child.unref();
}

main().catch((error) => {
  console.error('[prism-restart] failed:', error);
  process.exit(1);
});
