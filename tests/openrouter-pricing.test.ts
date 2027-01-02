import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../server/db.js';
import { OpenRouterCatalog, parseOpenRouterCatalog } from '../server/openrouter-pricing.js';
import { computeUsageCostUsd, resolvePrice } from '../server/pricing.js';
import { sendJson, startMock, startTestApp } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function makePayload() {
  const data: unknown[] = [
    { id: 'openai/gpt-4o', pricing: { prompt: '0.00000999', completion: '0.00001999', input_cache_read: '0.00000125' } },
    { id: 'openai/gpt-4o-mini', pricing: { prompt: '0.00000015', completion: '0.0000006', input_cache_read: '0.000000075' } },
    { id: 'openai/gpt-4o-2024-08-06', pricing: { prompt: '0.0000025', completion: '0.00001', input_cache_read: '0.00000125' } },
    { id: 'openai/gpt-4o:batch', pricing: { prompt: '0.00000125', completion: '0.000005' } },
    { id: 'openai/gpt-4o:free', pricing: { prompt: '0', completion: '0' } },
    { id: 'anthropic/claude-sonnet-4.5', pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '0.0000003', input_cache_write: '0.00000375' } },
    { id: '~google/gemini-pro-latest', pricing: { prompt: '0.000001', completion: '0.000005' } },
    { id: 'deepseek/deepseek-chat', pricing: { prompt: '0.0000002574', completion: '0.0000010287' } },
  ];
  // Pad to >= 50 models so sync() sanity guard passes.
  for (let i = 0; i < 60; i += 1) {
    data.push({ id: `vendor/dummy-${i}`, pricing: { prompt: '0.000001', completion: '0.000002' } });
  }
  return { data };
}

describe('OpenRouter pricing catalog (unit)', () => {
  it('converts per-token strings to per-1M prices and skips batch/free/alias entries', () => {
    const items = parseOpenRouterCatalog(makePayload());
    const ids = items.map((x) => x.id);
    expect(ids).toContain('openai/gpt-4o');
    expect(ids).not.toContain('openai/gpt-4o:batch');
    expect(ids).not.toContain('openai/gpt-4o:free');
    expect(ids).not.toContain('~google/gemini-pro-latest');

    const gpt = items.find((x) => x.id === 'openai/gpt-4o')!;
    expect(gpt.input).toBeCloseTo(9.99, 6);
    expect(gpt.output).toBeCloseTo(19.99, 6);
    expect(gpt.cacheRead).toBeCloseTo(1.25, 6);
    expect(gpt.cacheWrite).toBeNull();
  });

  it('matches normalized model names without confusing gpt-4o with mini or batch variants and persists cache in SQLite', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-or-catalog-'));
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new Store(path.join(dir, 'gateway.db'));

    const catalog = new OpenRouterCatalog(store);
    expect(catalog.syncedAt).toBeNull();
    catalog.fetchImpl = (async () => new Response(JSON.stringify(makePayload()), { status: 200 })) as typeof fetch;

    const res = await catalog.sync();
    expect(res.count).toBeGreaterThanOrEqual(50);

    // Exact bare names, never confusing gpt-4o with mini / batch / free.
    expect(catalog.lookup('gpt-4o')?.matchedId).toBe('openai/gpt-4o');
    expect(catalog.lookup('gpt-4o')?.item.input).toBeCloseTo(9.99, 6);
    expect(catalog.lookup('gpt-4o-mini')?.item.input).toBeCloseTo(0.15, 6);
    // Dated variant matches its exact dated entry first.
    expect(catalog.lookup('gpt-4o-2024-08-06')?.matchedId).toBe('openai/gpt-4o-2024-08-06');
    // Official hyphenated Claude version matches OpenRouter dotted ID.
    expect(catalog.lookup('claude-sonnet-4-5')?.matchedId).toBe('anthropic/claude-sonnet-4.5');
    expect(catalog.lookup('anthropic/claude-sonnet-4-5')?.matchedId).toBe('anthropic/claude-sonnet-4.5');
    // Date-stripped fallback works when exact dated ID absent.
    expect(catalog.lookup('claude-sonnet-4-5-20990101')?.matchedId).toBe('anthropic/claude-sonnet-4.5');
    expect(catalog.lookup('deepseek/deepseek-chat')?.item.input).toBeCloseTo(0.2574, 6);
    expect(catalog.lookup('nonexistent-model-xyz')).toBeNull();

    // Cache persists to SQLite and survives a new instance without network.
    const reopened = new OpenRouterCatalog(store);
    expect(reopened.syncedAt).not.toBeNull();
    expect(reopened.lookup('gpt-4o')?.matchedId).toBe('openai/gpt-4o');

    // Auto-sync flag defaults to true and persists.
    expect(reopened.autoSync).toBe(true);
    reopened.setAutoSync(false);
    expect(new OpenRouterCatalog(store).autoSync).toBe(false);
    store.close();
  });
});

describe('OpenRouter billing integration', () => {
  it('syncs via admin API, bills requests at OpenRouter prices and honors manual override priority', async () => {
    const upstream = await startMock((_req, res) => {
      sendJson(res, 200, {
        id: 'c1', object: 'chat.completion', created: 1, model: 'gpt-4o',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, prompt_tokens_details: { cached_tokens: 200 } },
      });
    });
    cleanups.push(() => upstream.close());

    const app = await startTestApp();
    cleanups.push(() => app.close());
    await app.login();

    // Before sync, model without custom price falls back to preset.
    const p = await app.createProvider({ name: 'OR-P', type: 'openai', baseUrl: upstream.url, apiKey: 'k' });
    const m = await app.admin('POST', '/models', { name: 'pool-gpt' });
    await app.admin('POST', `/models/${m.data.id}/routes`, { providerId: p.id, upstreamModel: 'gpt-4o' });

    // Inject mock fetcher into app's catalog and call real sync HTTP endpoint.
    app.instance.pricingCatalog.fetchImpl = (async () => new Response(JSON.stringify(makePayload()), { status: 200 })) as typeof fetch;
    const sync = await app.admin('POST', '/pricing/openrouter/sync');
    expect(sync.status).toBe(200);
    expect(sync.data.ok).toBe(true);
    expect(sync.data.matchedModels).toBe(1);

    const modelsAfterSync = (await app.admin('GET', '/models')).data;
    const pool = modelsAfterSync.find((x: any) => x.id === m.data.id);
    expect(pool.effectivePrice.source).toBe('openrouter');
    expect(pool.effectivePrice.matchedBy).toBe('openai/gpt-4o');
    expect(pool.effectivePrice.input).toBeCloseTo(9.99, 6);

    // Call via OpenAI protocol -> billed with OpenRouter prices:
    // uncached = 800, cached = 200, output = 100 -> (800*9.99 + 200*1.25 + 100*19.99)/1e6 = (7992 + 250 + 1999)/1e6 = 10241/1e6 = 0.010241
    const { key } = await app.createKey({ name: 'k' });
    const r = await app.v1('POST', '/chat/completions', { key, body: { model: 'pool-gpt', messages: [{ role: 'user', content: 'hi' }] } });
    expect(r.status).toBe(200);
    const log1 = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(log1.costUsd).toBeCloseTo(0.010241, 10);

    // Manual custom price overrides OpenRouter price.
    await app.admin('PATCH', `/models/${m.data.id}`, { priceInput: 1, priceOutput: 2, priceCacheRead: 0.5 });
    await app.v1('POST', '/chat/completions', { key, body: { model: 'pool-gpt', messages: [{ role: 'user', content: 'hi' }] } });
    const log2 = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    // (800*1 + 200*0.5 + 100*2)/1e6 = 1100/1e6 = 0.0011
    expect(log2.costUsd).toBeCloseTo(0.0011, 10);
    expect(resolvePrice({ price_input: 1, price_output: 2, price_cache_read: 0.5, price_cache_write: null }, 'gpt-4o', 'pool-gpt', app.instance.pricingCatalog)?.source).toBe('custom');

    // Clearing custom price restores OpenRouter automatic price.
    await app.admin('PATCH', `/models/${m.data.id}`, { priceInput: null, priceOutput: null, priceCacheRead: null, priceCacheWrite: null });
    await app.v1('POST', '/chat/completions', { key, body: { model: 'pool-gpt', messages: [{ role: 'user', content: 'hi' }] } });
    const log3 = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(log3.costUsd).toBeCloseTo(0.010241, 10);

    // Auto-sync toggle endpoint persists.
    const toggled = await app.admin('PATCH', '/pricing/openrouter/auto-sync', { autoSync: false });
    expect(toggled.status).toBe(200);
    expect(toggled.data.autoSync).toBe(false);
    expect(app.instance.pricingCatalog.autoSync).toBe(false);

    // Unmatched model returns fallback preset and unit cost handles missing cacheWrite fallback.
    expect(computeUsageCostUsd({ prompt_tokens: 1000, completion_tokens: 0, cached_tokens: 200 }, { input: 10, output: 20, cacheRead: null, cacheWrite: null })).toBeCloseTo(0.01, 10);
  });
});
