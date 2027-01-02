import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { stringifyAttemptBody } from '../server/gateway/proxy.js';
import { startTestApp } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('performance optimizations correctness', () => {
  it('reuses upstream keep-alive TCP connections across 4.5s gaps through real gateway requests', async () => {
    let tcpConnections = 0;
    const upstreamServer = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'c1', object: 'chat.completion', created: 1, model: 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        }));
      });
    });
    // Upstream allows 30s idle keep-alive; default Node fetch closes client socket after ~4s, ours should keep it open.
    upstreamServer.keepAliveTimeout = 30_000;
    upstreamServer.headersTimeout = 40_000;
    upstreamServer.on('connection', () => { tcpConnections += 1; });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
    cleanups.push(async () => {
      upstreamServer.closeAllConnections();
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    });
    const upstreamPort = (upstreamServer.address() as { port: number }).port;

    const app = await startTestApp();
    cleanups.push(() => app.close());
    await app.login();
    const provider = await app.createProvider({ name: 'KA-Upstream', type: 'openai', baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKey: 'k' });
    const m = await app.admin('POST', '/models', { name: 'm-keepalive' });
    await app.admin('POST', `/models/${m.data.id}/routes`, { providerId: provider.id, upstreamModel: 'm' });
    const { key } = await app.createKey({ name: 'k' });

    for (let round = 0; round < 2; round += 1) {
      const res = await app.v1('POST', '/chat/completions', { key, body: { model: 'm-keepalive', messages: [{ role: 'user', content: 'hi' }] } });
      expect(res.status).toBe(200);
      if (round === 0) await sleep(4_500);
    }

    expect(tcpConnections).toBe(1);
  }, 15_000);

  it('invalidates API key, model price and route caches immediately on admin mutations, and never serves stale stats', async () => {
    let hits = 0;
    const { sendJson, startMock } = await import('./helpers.js');
    const mock = await startMock((_req, res) => {
      hits += 1;
      sendJson(res, 200, {
        id: 'c1', object: 'chat.completion', created: 1, model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 },
      });
    });
    cleanups.push(() => mock.close());

    const app = await startTestApp();
    cleanups.push(() => app.close());
    await app.login();
    const p = await app.createProvider({ name: 'CacheP', type: 'openai', baseUrl: mock.url, apiKey: 'k' });
    const m = await app.admin('POST', '/models', { name: 'm-cache', priceInput: 1, priceOutput: 2 });
    const routeRes = await app.admin('POST', `/models/${m.data.id}/routes`, { providerId: p.id, upstreamModel: 'm' });
    const routeId = routeRes.data.id;
    const keyObj = await app.createKey({ name: 'k-cache' });
    const apiKeyId = keyObj.item.id;

    // 1. Prime caches with a first request.
    const r1 = await app.v1('POST', '/chat/completions', { key: keyObj.key, body: { model: 'm-cache', messages: [{ role: 'user', content: 'hi' }] } });
    expect(r1.status).toBe(200);
    // Cost = (1000*1 + 200*2)/1e6 = 0.0014
    let logs = (await app.admin('GET', '/logs?limit=1')).data.items;
    expect(logs[0].costUsd).toBeCloseTo(0.0014, 10);

    // 2. Stats cache reflects new log immediately (no stale 2s cache on writeLog).
    const st1 = (await app.admin('GET', '/stats?range=24h')).data;
    expect(st1.totals.requests).toBe(1);
    const stCached = (await app.admin('GET', '/stats?range=24h')).data;
    expect(stCached.totals.requests).toBe(1);

    // 3. Change price -> next request billed at new price immediately.
    await app.admin('PATCH', `/models/${m.data.id}`, { priceInput: 10, priceOutput: 20 });
    await app.v1('POST', '/chat/completions', { key: keyObj.key, body: { model: 'm-cache', messages: [{ role: 'user', content: 'hi' }] } });
    logs = (await app.admin('GET', '/logs?limit=1')).data.items;
    // (1000*10 + 200*20)/1e6 = 0.014
    expect(logs[0].costUsd).toBeCloseTo(0.014, 10);

    // Stats must include the second logged request immediately.
    const st2 = (await app.admin('GET', '/stats?range=24h')).data;
    expect(st2.totals.requests).toBe(2);

    // 4. Disable API key -> next request is 401 immediately despite prior cached key row.
    await app.admin('PATCH', `/api-keys/${apiKeyId}`, { enabled: false });
    const rDisabled = await app.v1('POST', '/chat/completions', { key: keyObj.key, body: { model: 'm-cache', messages: [{ role: 'user', content: 'hi' }] } });
    expect(rDisabled.status).toBe(401);
    await app.admin('PATCH', `/api-keys/${apiKeyId}`, { enabled: true });
    const rEnabled = await app.v1('POST', '/chat/completions', { key: keyObj.key, body: { model: 'm-cache', messages: [{ role: 'user', content: 'hi' }] } });
    expect(rEnabled.status).toBe(200);

    // 5. Disable route -> /providers batch routeCount still 1, but routing does not use disabled route.
    await app.admin('PATCH', `/routes/${routeId}`, { enabled: false });
    const rNoRoute = await app.v1('POST', '/chat/completions', { key: keyObj.key, body: { model: 'm-cache', messages: [{ role: 'user', content: 'hi' }] } });
    expect(rNoRoute.status).toBe(503);
    const providersDto = (await app.admin('GET', '/providers')).data;
    expect(providersDto[0].routeCount).toBe(1);
    expect(providersDto[0].health.totalRoutes).toBe(1);
    expect(providersDto[0].tpsSamples24h).toBeGreaterThanOrEqual(1);
  });

  it('stringifyAttemptBody produces byte-identical JSON to JSON.stringify across cached variants', () => {
    const base = { messages: [{ role: 'user', content: 'hi "model" : 123' }], temperature: 0.7 };
    const sharedBaseKey = { original: true };
    for (const m of ['gpt-4o', 'a"b\\c', '模型-中文-😀', 'line\nbreak', 'openai/gpt-5.2']) {
      const body = { ...base, model: m, stream: true };
      expect(stringifyAttemptBody(body, sharedBaseKey)).toBe(JSON.stringify(body));
      const body2 = { ...base, model: m, stream: false };
      expect(stringifyAttemptBody(body2, sharedBaseKey)).toBe(JSON.stringify(body2));
    }
    // Non-model key changed by same reference / different reference: must still match exactly.
    const other1 = { ...base, temperature: 0.9, model: 'gpt-4o' };
    expect(stringifyAttemptBody(other1, sharedBaseKey)).toBe(JSON.stringify(other1));
  });
});
