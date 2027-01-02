import { afterEach, describe, expect, it } from 'vitest';
import { computeUsageCostUsd, findPresetPrice, resolvePrice } from '../server/pricing.js';
import { sendJson, startMock, startTestApp } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe('token cost pricing (unit)', () => {
  it('matches built-in presets by upstream model name before public name and computes cache-aware cost', () => {
    // Public alias "my-unified" has no preset, but upstream is claude-sonnet-4-5 -> matches preset.
    const p = resolvePrice(null, 'claude-sonnet-4-5', 'my-unified');
    expect(p).not.toBeNull();
    expect(p!.source).toBe('preset');
    expect(p!.input).toBe(3);
    expect(p!.output).toBe(15);
    expect(p!.cacheRead).toBeCloseTo(0.3, 6);
    expect(p!.cacheWrite).toBeCloseTo(3.75, 6);

    // Specific patterns take precedence over generic ones.
    expect(findPresetPrice('openai/gpt-4o-mini')?.price.input).toBe(0.15);
    expect(findPresetPrice('gpt-4o-2024-08-06')?.price.input).toBe(2.5);
    expect(findPresetPrice('claude-haiku-4-5')?.price.input).toBe(1);

    // Custom price overrides preset.
    const custom = resolvePrice(
      { price_input: 1, price_output: 2, price_cache_read: 0.2, price_cache_write: null },
      'gpt-4o',
      'gpt-4o',
    );
    expect(custom).toMatchObject({ source: 'custom', input: 1, output: 2, cacheRead: 0.2, cacheWrite: 1 });

    // Cost math: 1000 total prompt, 400 cached, 100 cache write -> uncached = 500.
    const cost = computeUsageCostUsd(
      { prompt_tokens: 1000, completion_tokens: 200, cached_tokens: 400, cache_write_tokens: 100 },
      { input: 10, output: 20, cacheRead: 1, cacheWrite: 12 },
    );
    // (500*10 + 400*1 + 100*12 + 200*20) / 1e6 = (5000 + 400 + 1200 + 4000)/1e6 = 10600/1e6 = 0.0106
    expect(cost).toBeCloseTo(0.0106, 10);
    // No price -> null (unpriced), not 0.
    expect(computeUsageCostUsd({ prompt_tokens: 100, completion_tokens: 10 }, null)).toBeNull();
  });
});

describe('token cost billing & aggregation (integration)', () => {
  it('bills per request at write time, separates custom vs preset vs unpriced, and aggregates cost stats & per-key cost', async () => {
    const mock = await startMock((req, res) => {
      const model = String(req.body?.model ?? '');
      const usage =
        model === 'gpt-4o'
          ? { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, prompt_tokens_details: { cached_tokens: 400 } }
          : model === 'unknown-free-model'
            ? { prompt_tokens: 500, completion_tokens: 50, total_tokens: 550 }
            : { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 };
      sendJson(res, 200, {
        id: 'c1', object: 'chat.completion', created: 1, model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage,
      });
    });
    cleanups.push(() => mock.close());

    const app = await startTestApp();
    cleanups.push(() => app.close());
    await app.login();

    const provider = await app.createProvider({ name: 'CostMock', type: 'openai', baseUrl: mock.url, apiKey: 'k' });
    const makeModel = async (name: string, upstreamModel: string, price?: { priceInput: number; priceOutput: number; priceCacheRead?: number }) => {
      const m = await app.admin('POST', '/models', { name, ...(price ?? {}) });
      expect(m.status).toBe(201);
      await app.admin('POST', `/models/${m.data.id}/routes`, { providerId: provider.id, upstreamModel });
      const list = (await app.admin('GET', '/models')).data;
      return list.find((x: any) => x.id === m.data.id);
    };

    // Model 1: public name has no preset, upstream is gpt-4o -> auto preset ($2.5 in / $10 out / $1.25 cacheRead).
    const autoGpt = await makeModel('my-auto-alias', 'gpt-4o');
    expect(autoGpt.priceInput).toBeNull();
    expect(autoGpt.effectivePrice).toMatchObject({ source: 'preset', input: 2.5, output: 10 });

    // Model 2: custom cheap price ($1 in / $2 out).
    const cheap = await makeModel('cheap-custom', 'gpt-4o', { priceInput: 1, priceOutput: 2, priceCacheRead: 0.5 });
    expect(cheap.effectivePrice).toMatchObject({ source: 'custom', input: 1, output: 2, cacheRead: 0.5 });

    // Model 3: unknown model with no custom price -> unpriced (cost null, unpricedRequests +1).
    await makeModel('mystery-model', 'unknown-free-model');

    // Validate price pair rule: input only -> 400.
    const bad = await app.admin('PATCH', `/models/${cheap.id}`, { priceInput: 5, priceOutput: null });
    expect(bad.status).toBe(400);

    const { key: keyA, item: itemA } = await app.createKey({ name: 'key-A' });
    const { key: keyB } = await app.createKey({ name: 'key-B' });

    // r1 on autoGpt (preset): prompt=1000 (cached=400 -> uncached=600), completion=200.
    // cost = (600*2.5 + 400*1.25 + 200*10)/1e6 = (1500 + 500 + 2000)/1e6 = 4000/1e6 = 0.004 USD.
    const r1 = await app.v1('POST', '/chat/completions', { key: keyA, body: { model: 'my-auto-alias', messages: [{ role: 'user', content: 'hi' }] } });
    expect(r1.status).toBe(200);

    // r2 on cheap-custom: uncached=600, cached=400 @ 0.5, output=200 @ 2 -> (600*1 + 400*0.5 + 200*2)/1e6 = (600+200+400)/1e6 = 0.0012 USD.
    const r2 = await app.v1('POST', '/chat/completions', { key: keyA, body: { model: 'cheap-custom', messages: [{ role: 'user', content: 'hi' }] } });
    expect(r2.status).toBe(200);

    // r3 on mystery-model with keyB -> unpriced.
    await app.v1('POST', '/chat/completions', { key: keyB, body: { model: 'mystery-model', messages: [{ role: 'user', content: 'hi' }] } });

    const stats = (await app.admin('GET', '/stats?range=24h')).data;
    expect(stats.totals.costUsd).toBeCloseTo(0.0052, 10);
    expect(stats.totals.unpricedRequests).toBe(1);
    expect(stats.series.reduce((sum: number, p: any) => sum + p.costUsd, 0)).toBeCloseTo(0.0052, 10);

    const byModel = Object.fromEntries(stats.models.map((m: any) => [m.model, m.costUsd]));
    expect(byModel['my-auto-alias']).toBeCloseTo(0.004, 10);
    expect(byModel['cheap-custom']).toBeCloseTo(0.0012, 10);
    expect(byModel['mystery-model']).toBe(0);

    const provStats = stats.providers.find((p: any) => p.providerId === provider.id);
    expect(provStats.costUsd).toBeCloseTo(0.0052, 10);

    // Logs carry per-request costUsd.
    const logs = (await app.admin('GET', '/logs?limit=10')).data.items;
    const logAuto = logs.find((l: any) => l.model === 'my-auto-alias');
    expect(logAuto.costUsd).toBeCloseTo(0.004, 10);
    const logMystery = logs.find((l: any) => l.model === 'mystery-model');
    expect(logMystery.costUsd).toBeNull();

    // Per-key costs: keyA spent 0.0052, keyB spent 0 on priced (1 unpriced).
    const keys = (await app.admin('GET', '/api-keys')).data;
    expect(keys.find((k: any) => k.id === itemA.id).cost24h).toBeCloseTo(0.0052, 10);
    expect(keys.find((k: any) => k.id === itemA.id).totalCost).toBeCloseTo(0.0052, 10);

    // Historical cost is NOT rewritten when model price changes afterwards.
    await app.admin('PATCH', `/models/${autoGpt.id}`, { priceInput: 100, priceOutput: 200 });
    const statsAfterPriceChange = (await app.admin('GET', '/stats?range=24h')).data;
    expect(statsAfterPriceChange.totals.costUsd).toBeCloseTo(0.0052, 10);

    // New request uses new custom price: uncached=600*100 + 400*100 (cacheRead null -> input 100) + 200*200 = 60000+40000+40000=140000/1e6=0.14.
    await app.v1('POST', '/chat/completions', { key: keyB, body: { model: 'my-auto-alias', messages: [{ role: 'user', content: 'hi' }] } });
    const statsAfterNew = (await app.admin('GET', '/stats?range=24h')).data;
    expect(statsAfterNew.totals.costUsd).toBeCloseTo(0.0052 + 0.14, 8);

    // Pricing lookup endpoint works for modal preset fill.
    const lookup = await app.admin('GET', '/pricing/lookup?name=mystery-model&upstream=deepseek-chat');
    expect(lookup.data.match.price.input).toBe(0.28);
  });
});

describe('historical cost backfill on startup', () => {
  it('backfills cost_usd for legacy NULL rows on reopen and keeps truly unpriced models null', async () => {
    const mock = await startMock((req, res) => {
      sendJson(res, 200, {
        id: 'c1', object: 'chat.completion', created: 1, model: 'gpt-4o',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, prompt_tokens_details: { cached_tokens: 400 } },
      });
    });
    cleanups.push(() => mock.close());

    const app = await startTestApp();
    cleanups.push(async () => {});
    await app.login();
    const provider = await app.createProvider({ name: 'BackfillP', type: 'openai', baseUrl: mock.url, apiKey: 'k' });
    const m = await app.admin('POST', '/models', { name: 'gpt-4o' });
    await app.admin('POST', `/models/${m.data.id}/routes`, { providerId: provider.id, upstreamModel: 'gpt-4o' });
    const { key } = await app.createKey({ name: 'k' });

    const r = await app.v1('POST', '/chat/completions', { key, body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] } });
    expect(r.status).toBe(200);

    // Simulate a pre-upgrade log row with cost_usd NULL and an unpriceable legacy row.
    app.instance.store.run(
      `INSERT INTO request_logs (request_id, created_at, model, endpoint, upstream_model, status_code, success, latency_ms, prompt_tokens, completion_tokens, total_tokens, cached_tokens, stream, attempts)
       VALUES ('legacy-1', ?, 'gpt-4o', 'chat.completions', 'gpt-4o', 200, 1, 10, 1000, 200, 1200, 400, 0, 1)`,
      Date.now(),
    );
    app.instance.store.run(
      `INSERT INTO request_logs (request_id, created_at, model, endpoint, upstream_model, status_code, success, latency_ms, prompt_tokens, completion_tokens, total_tokens, stream, attempts)
       VALUES ('legacy-unknown', ?, 'totally-unknown-xyz', 'chat.completions', 'totally-unknown-xyz', 200, 1, 10, 1000, 200, 1200, 0, 1)`,
      Date.now(),
    );

    (app as any).server.closeAllConnections();
    await new Promise<void>((resolve) => (app as any).server.close(() => resolve()));
    app.instance.close();
    const { Store } = await import('../server/db.js');
    const fs = await import('node:fs');
    const path = await import('node:path');
    const dataDir = app.dataDir;
    const reopened = new Store(path.join(dataDir, 'gateway.db'));
    const legacy = reopened.get<{ cost_usd: number | null }>("SELECT cost_usd FROM request_logs WHERE request_id = 'legacy-1'");
    const unknown = reopened.get<{ cost_usd: number | null }>("SELECT cost_usd FROM request_logs WHERE request_id = 'legacy-unknown'");
    expect(legacy?.cost_usd).toBeCloseTo(0.004, 10);
    expect(unknown?.cost_usd).toBeNull();
    reopened.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});
