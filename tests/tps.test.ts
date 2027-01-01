import { afterEach, describe, expect, it } from 'vitest';
import { chatCompletion, sendJson, sendSse, sleep, sseChunk, startMock, startTestApp, type MockUpstream, type TestApp } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('provider TPS metrics', () => {
  it('computes non-stream and streaming TPS excluding TTFT and failed attempts, and exposes them on providers and stats', async () => {
    const app = await startTestApp({ breakerCooldownMs: 10_000 });
    cleanups.push(() => app.close());
    const mocks: MockUpstream[] = [];
    const mock = async (handler: Parameters<typeof startMock>[0]) => {
      const u = await startMock(handler);
      mocks.push(u);
      cleanups.push(() => u.close());
      return u;
    };

    // Non-stream: takes ~100ms total, outputs 40 completion tokens.
    const nonStreamUpstream = await mock(async (_req, res) => {
      await sleep(100);
      sendJson(res, 200, chatCompletion('non-stream-answer', { prompt_tokens: 10, completion_tokens: 40, total_tokens: 50 }));
    });

    // Stream: TTFT ~250ms, then 3 content chunks spaced ~120ms apart (generation window ~240ms), 60 output tokens.
    // Excluding TTFT should yield ~250 tok/s; including TTFT would give ~120 tok/s.
    const streamUpstream = await mock((_req, res) => {
      setTimeout(() => {
        const base = { id: 's1', object: 'chat.completion.chunk', created: 1, model: 'up' };
        sendSse(res, [
          { data: sseChunk({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'a' }, finish_reason: null }] }), delayMs: 120 },
          { data: sseChunk({ ...base, choices: [{ index: 0, delta: { content: 'b' }, finish_reason: null }] }), delayMs: 120 },
          { data: sseChunk({ ...base, choices: [{ index: 0, delta: { content: 'c' }, finish_reason: null }] }), delayMs: 0 },
          { data: sseChunk({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 60, total_tokens: 70 } }), delayMs: 0 },
          { data: 'data: [DONE]\n\n' },
        ]);
      }, 250);
    });

    // Fails twice with 503 on single-route model, then succeeds: failures must not inflate TPS samples.
    let flakyCalls = 0;
    const flakyUpstream = await mock(async (_req, res) => {
      flakyCalls += 1;
      if (flakyCalls <= 2) {
        sendJson(res, 503, { error: { message: 'temporary down' } });
        return;
      }
      sendJson(res, 200, chatCompletion('ok-now', { prompt_tokens: 5, completion_tokens: 20, total_tokens: 25 }));
    });

    await app.login();
    const pNon = await app.createProvider({ name: 'NonStreamAccount', type: 'openai', baseUrl: `${nonStreamUpstream.url}/v1`, apiKey: 'k' });
    const pStream = await app.createProvider({ name: 'StreamAccount', type: 'openai', baseUrl: `${streamUpstream.url}/v1`, apiKey: 'k' });
    const pFlaky = await app.createProvider({ name: 'FlakyTPSAccount', type: 'openai', baseUrl: `${flakyUpstream.url}/v1`, apiKey: 'k' });
    const pEmpty = await app.createProvider({ name: 'NeverCalled', type: 'openai', baseUrl: `${nonStreamUpstream.url}/v1`, apiKey: 'k2' });

    const mNon = await app.createModel({ name: 'non-stream-tps' });
    await app.addRoute(mNon.id, { providerId: pNon.id, upstreamModel: 'up' });
    const mStream = await app.createModel({ name: 'stream-tps' });
    await app.addRoute(mStream.id, { providerId: pStream.id, upstreamModel: 'up' });
    const mFlaky = await app.createModel({ name: 'flaky-tps' });
    await app.addRoute(mFlaky.id, { providerId: pFlaky.id, upstreamModel: 'up' });

    const { key } = await app.createKey({ name: 'tps-key' });

    const rNon = await app.v1('POST', '/chat/completions', { key, body: { model: 'non-stream-tps', messages: [{ role: 'user', content: 'hi' }] } });
    expect(rNon.status).toBe(200);

    const rStream = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'stream-tps', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(rStream.status).toBe(200);

    await app.v1('POST', '/chat/completions', { key, body: { model: 'flaky-tps', messages: [{ role: 'user', content: '1' }] } });
    await app.v1('POST', '/chat/completions', { key, body: { model: 'flaky-tps', messages: [{ role: 'user', content: '2' }] } });
    await app.v1('POST', '/chat/completions', { key, body: { model: 'flaky-tps', messages: [{ role: 'user', content: '3' }] } });

    const stats = (await app.admin('GET', '/stats?range=24h')).data;
    const nonStat = stats.providers.find((p: any) => p.providerId === pNon.id);
    const streamStat = stats.providers.find((p: any) => p.providerId === pStream.id);
    const flakyStat = stats.providers.find((p: any) => p.providerId === pFlaky.id);

    expect(nonStat.tpsSamples).toBe(1);
    expect(nonStat.tps).toBeGreaterThan(200);
    expect(nonStat.tps).toBeLessThan(1000);

    // Streaming excludes the 250ms TTFT: 60 tokens in ~240ms -> ~200-350 tps (well above ~120 if TTFT included).
    expect(streamStat.tpsSamples).toBe(1);
    expect(streamStat.tps).toBeGreaterThan(165);
    expect(streamStat.tps).toBeLessThan(900);
    expect(streamStat.avgTtftMs).toBeGreaterThan(200);
    expect(streamStat.avgTtftMs).toBeLessThan(450);

    // Two failed requests must NOT be counted into TPS samples; only the 1 successful one counts.
    expect(flakyStat.tpsSamples).toBe(1);
    expect(flakyStat.requests).toBe(3);

    // Stats also surfaces logs with per-attempt timing columns.
    const logs = (await app.admin('GET', '/logs?limit=20')).data.items;
    const streamLog = logs.find((l: any) => l.model === 'stream-tps');
    expect(streamLog.firstTokenMs).toBeGreaterThan(200);
    expect(streamLog.upstreamLatencyMs).toBeGreaterThanOrEqual(streamLog.firstTokenMs);

    // Provider DTOs expose 24h TPS directly (including providers with zero calls).
    const providers = (await app.admin('GET', '/providers')).data;
    expect(providers.find((p: any) => p.id === pNon.id).tps24h).toBe(nonStat.tps);
    expect(providers.find((p: any) => p.id === pNon.id).tpsSamples24h).toBe(1);
    expect(providers.find((p: any) => p.id === pEmpty.id)).toMatchObject({ tps24h: null, tpsSamples24h: 0, avgTtftMs24h: null });
  });

  it('measures upstream latency of the winning attempt without including failed failover routes', async () => {
    const app = await startTestApp();
    cleanups.push(() => app.close());
    const slowFail = await startMock(async (_req, res) => {
      await sleep(350);
      sendJson(res, 503, { error: { message: 'slow failure' } });
    });
    const fastOk = await startMock(async (_req, res) => {
      await sleep(100);
      sendJson(res, 200, chatCompletion('win', { prompt_tokens: 5, completion_tokens: 30, total_tokens: 35 }));
    });
    cleanups.push(() => slowFail.close(), () => fastOk.close());

    await app.login();
    const p1 = await app.createProvider({ name: 'SlowFail', type: 'openai', baseUrl: `${slowFail.url}/v1`, apiKey: 'k' });
    const p2 = await app.createProvider({ name: 'FastWin', type: 'openai', baseUrl: `${fastOk.url}/v1`, apiKey: 'k' });
    const model = await app.createModel({ name: 'failover-tps' });
    await app.addRoute(model.id, { providerId: p1.id, upstreamModel: 'up1', priority: 1 });
    await app.addRoute(model.id, { providerId: p2.id, upstreamModel: 'up2', priority: 2 });
    const { key } = await app.createKey({ name: 'k' });

    await app.v1('POST', '/chat/completions', { key, body: { model: 'failover-tps', messages: [{ role: 'user', content: 'hi' }] } });

    const log = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    // Total latency ~450ms includes slowFail (350ms); upstreamLatencyMs is only fastOk (~100ms).
    expect(log.latencyMs).toBeGreaterThan(400);
    expect(log.upstreamLatencyMs).toBeLessThan(300);

    const stats = (await app.admin('GET', '/stats?range=24h')).data;
    const fastStat = stats.providers.find((p: any) => p.providerId === p2.id);
    // 30 tokens in ~100ms => ~300 tps (not ~65 tps if 450ms total were used).
    expect(fastStat.tps).toBeGreaterThan(150);
  });
});
