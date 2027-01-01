import 'dotenv/config';
import os from 'node:os';
import { createApp } from './app.js';

const instance = createApp();
const { config, store } = instance;

const server = instance.app.listen(config.port, config.host, () => {
  const shownHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const adminUrl = `http://${shownHost}:${config.port}`;
  console.log('');
  console.log('  ◆ Prism Gateway');
  console.log(`  管理台      ${adminUrl}`);
  console.log(`  OpenAI API  ${adminUrl}/v1`);
  if (config.host === '0.0.0.0' || config.host === '::') {
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const addr of addrs ?? []) {
        if (addr.family === 'IPv4' && !addr.internal) {
          console.log(`  局域网访问  http://${addr.address}:${config.port}`);
          break;
        }
      }
    }
  }
  console.log(`  数据目录    ${config.dataDir}`);
  console.log(`  管理员账号  ${store.getSetting('admin_username') ?? config.adminUsername}`);
  if (store.getSetting('using_default_password') === '1') {
    console.log('  ⚠ 当前仍在使用默认密码 admin123，请登录后尽快修改。');
  }
  console.log('');
});

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`[prism] 端口 ${config.port} 已被占用，请设置 PORT 环境变量后重试。`);
  } else {
    console.error('[prism] 服务启动失败：', error.message);
  }
  instance.close();
  process.exit(1);
});

const pruneTimer = setInterval(() => {
  try {
    store.pruneLogs(config.maxLogs);
  } catch (error) {
    console.error('[prism] 清理请求日志失败：', error);
  }
}, 10 * 60 * 1000);
pruneTimer.unref();

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(pruneTimer);
  server.close(() => {
    instance.close();
    process.exit(0);
  });
  setTimeout(() => {
    try {
      instance.close();
    } catch {
      // ignore
    }
    process.exit(0);
  }, 5000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
