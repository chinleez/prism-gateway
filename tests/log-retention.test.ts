import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { createApp } from '../server/app.js';
import { startTestApp } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe('request log retention (no auto-pruning)', () => {
  it('keeps all logs beyond legacy maxLogs on write and after restart', async () => {
    const app = await startTestApp({ maxLogs: 50 });
    await app.login();
    cleanups.push(async () => {});

    // Insert 130 log rows directly (well above legacy maxLogs=50 and old batch prune size).
    for (let i = 0; i < 130; i += 1) {
      app.instance.store.insertLog({
        request_id: `req_${i}`,
        created_at: Date.now() - (130 - i) * 1000,
        model: 'retention-model',
        endpoint: 'chat.completions',
        provider_id: null,
        provider_name: null,
        route_id: null,
        upstream_model: 'retention-model',
        status_code: 200,
        success: 1,
        latency_ms: 10,
        upstream_latency_ms: 10,
        first_token_ms: null,
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        cached_tokens: null,
        cache_write_tokens: null,
        cost_usd: 0.0001,
        stream: 0,
        attempts: 1,
        error: null,
        api_key_id: null,
        api_key_name: null,
      });
    }

    const countNow = app.instance.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM request_logs')!.n;
    expect(countNow).toBe(130);
    // Even calling old periodic interval path (absent now) / stats reflects all rows in window.
    const stats = (await app.admin('GET', '/stats?range=24h')).data;
    expect(stats.totals.requests).toBe(130);

    // Restart a fresh AppInstance on the SAME dataDir (used to prune on startup too).
    const dataDir = app.instance.config.dataDir;
    (app as any).server.closeAllConnections();
    await new Promise<void>((resolve) => (app as any).server.close(() => resolve()));
    app.instance.close();

    const reopened = createApp({ dataDir, adminUsername: 'admin', adminPassword: 'admin123' });
    const countAfterRestart = reopened.store.get<{ n: number }>('SELECT COUNT(*) AS n FROM request_logs')!.n;
    expect(countAfterRestart).toBe(130);
    reopened.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});
