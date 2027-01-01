import { afterEach, describe, expect, it } from 'vitest';
import { sendJson, sleep, startMock, startTestApp, type TestApp } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function setup() {
  const app: TestApp = await startTestApp();
  cleanups.push(() => app.close());
  await app.login();
  return app;
}

describe('1-to-many model pools, configurable load balancing and model merging', () => {
  it('adaptive least_inflight balances concurrent requests across heterogeneous 1-to-many routes (OpenAI + Anthropic)', async () => {
    const app = await setup();
    const hitCounts = { A: 0, B: 0, C: 0 };
    const makeUpstream = (label: keyof typeof hitCounts, dialect: 'openai' | 'anthropic') =>
      startMock(async (req, res) => {
        await sleep(70);
        hitCounts[label] += 1;
        if (dialect === 'anthropic') {
          return sendJson(res, 200, {
            id: 'm1', type: 'message', role: 'assistant', model: req.body.model,
            content: [{ type: 'text', text: `from-${label}` }],
            stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 3 },
          });
        }
        return sendJson(res, 200, {
          id: 'c1', object: 'chat.completion', created: 1, model: req.body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: `from-${label}` }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        });
      });

    const upA = await makeUpstream('A', 'openai');
    const upB = await makeUpstream('B', 'openai');
    const upC = await makeUpstream('C', 'anthropic');
    cleanups.push(() => upA.close(), () => upB.close(), () => upC.close());

    const pA = await app.createProvider({ name: 'LB A', type: 'openai', baseUrl: `${upA.url}/v1`, apiKey: 'k' });
    const pB = await app.createProvider({ name: 'LB B', type: 'openai', baseUrl: `${upB.url}/v1`, apiKey: 'k' });
    const pC = await app.createProvider({ name: 'LB C Anthro', type: 'anthropic', baseUrl: upC.url, apiKey: 'k' });

    // One logical model -> 3 heterogeneous upstream bindings with different upstream model names.
    const model = await app.createModel({ name: 'unified-pool', balanceMode: 'least_inflight' });
    expect(model.balanceMode).toBe('least_inflight');
    await app.addRoute(model.id, { providerId: pA.id, upstreamModel: 'upstream-model-A', priority: 1, weight: 1 });
    await app.addRoute(model.id, { providerId: pB.id, upstreamModel: 'upstream-model-B', priority: 5, weight: 1 });
    await app.addRoute(model.id, { providerId: pC.id, upstreamModel: 'claude-upstream-C', priority: 10, weight: 1 });
    const { key } = await app.createKey({ name: 'lb-key' });

    // Fire 18 concurrent requests: pool mode ignores priority tiers and spreads by least-in-flight.
    const results = await Promise.all(
      Array.from({ length: 18 }, () =>
        app.v1('POST', '/chat/completions', {
          key,
          body: { model: 'unified-pool', messages: [{ role: 'user', content: 'hello' }] },
        }),
      ),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    console.log('least_inflight concurrent distribution (A/B/C):', hitCounts);

    // All three providers must receive a meaningful share (pool balancing, cross-protocol C included).
    expect(hitCounts.A).toBeGreaterThanOrEqual(3);
    expect(hitCounts.B).toBeGreaterThanOrEqual(3);
    expect(hitCounts.C).toBeGreaterThanOrEqual(3);
    expect(hitCounts.A + hitCounts.B + hitCounts.C).toBe(18);

    // Every response is in OpenAI format for the OpenAI client even when served by Anthropic C.
    for (const r of results) {
      expect(Array.isArray(r.data.choices)).toBe(true);
    }

    // After completion in-flight counters drop back to zero.
    await sleep(100);
    const models = (await app.admin('GET', '/models')).data;
    const pool = models.find((m: any) => m.name === 'unified-pool');
    expect(pool.routes.every((r: any) => r.inflight === 0)).toBe(true);
  });

  it('balanceMode "weighted" overrides priority primary-backup while balanceMode null respects priority tiers', async () => {
    const app = await setup();
    let aHits = 0;
    let bHits = 0;
    const upA = await startMock((_req, res) => {
      aHits += 1;
      sendJson(res, 200, { id: '1', object: 'chat.completion', created: 1, model: 'a', choices: [{ index: 0, message: { role: 'assistant', content: 'A' }, finish_reason: 'stop' }] });
    });
    const upB = await startMock((_req, res) => {
      bHits += 1;
      sendJson(res, 200, { id: '1', object: 'chat.completion', created: 1, model: 'b', choices: [{ index: 0, message: { role: 'assistant', content: 'B' }, finish_reason: 'stop' }] });
    });
    cleanups.push(() => upA.close(), () => upB.close());

    const pA = await app.createProvider({ name: 'WA', type: 'openai', baseUrl: `${upA.url}/v1`, apiKey: 'k' });
    const pB = await app.createProvider({ name: 'WB', type: 'openai', baseUrl: `${upB.url}/v1`, apiKey: 'k' });
    const model = await app.createModel({ name: 'weighted-pool', strategy: 'priority' });
    await app.addRoute(model.id, { providerId: pA.id, upstreamModel: 'a', priority: 1, weight: 1 });
    await app.addRoute(model.id, { providerId: pB.id, upstreamModel: 'b', priority: 50, weight: 1 });
    const { key } = await app.createKey({ name: 'k' });

    // Default (balanceMode null) = priority primary: all 6 go to priority 1 provider A.
    for (let i = 0; i < 6; i++) {
      await app.v1('POST', '/chat/completions', { key, body: { model: 'weighted-pool', messages: [{ role: 'user', content: 'x' }] } });
    }
    expect(aHits).toBe(6);
    expect(bHits).toBe(0);

    // Enable pool weighted load balancing -> priority tiers no longer restrict traffic to A only.
    await app.admin('PATCH', `/models/${model.id}`, { balanceMode: 'weighted' });
    aHits = 0;
    bHits = 0;
    for (let i = 0; i < 40; i++) {
      await app.v1('POST', '/chat/completions', { key, body: { model: 'weighted-pool', messages: [{ role: 'user', content: 'x' }] } });
    }
    expect(aHits + bHits).toBe(40);
    expect(aHits).toBeGreaterThan(8);
    expect(bHits).toBeGreaterThan(8);

    // Disable balanceMode -> back to priority primary.
    await app.admin('PATCH', `/models/${model.id}`, { balanceMode: null });
    aHits = 0;
    bHits = 0;
    for (let i = 0; i < 4; i++) {
      await app.v1('POST', '/chat/completions', { key, body: { model: 'weighted-pool', messages: [{ role: 'user', content: 'x' }] } });
    }
    expect(aHits).toBe(4);
    expect(bHits).toBe(0);
  });

  it('configures explicit 1-to-many relations: batch add routes, move route modelId, and merge models with dedup & key sync', async () => {
    const app = await setup();
    const p1 = await app.createProvider({ name: 'P1', type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k1' });
    const p2 = await app.createProvider({ name: 'P2', type: 'openai', baseUrl: 'http://127.0.0.1:2/v1', apiKey: 'k2' });

    const m1 = await app.createModel({ name: 'logical-main' });
    const m2 = await app.createModel({ name: 'logical-secondary' });

    const rSingle = await app.admin('POST', `/models/${m1.id}/routes`, { providerId: p1.id, upstreamModel: 'up-only-a' });
    await app.addRoute(m2.id, { providerId: p1.id, upstreamModel: 'up-shared' });
    await app.addRoute(m2.id, { providerId: p2.id, upstreamModel: 'up-only-b' });

    const createdKeyObj = await app.createKey({ name: 'restricted', allowedModels: ['logical-secondary'] });

    // Batch add routes under m1 (one new, one duplicate).
    const batch = await app.admin('POST', `/models/${m1.id}/routes/batch`, {
      routes: [
        { providerId: p2.id, upstreamModel: 'up-from-batch', priority: 1, weight: 2 },
        { providerId: p1.id, upstreamModel: 'up-only-a', priority: 1, weight: 1 }, // duplicate on m1
      ],
    });
    expect(batch.status).toBe(201);
    expect(batch.data.added).toBe(1);
    expect(batch.data.skipped).toBe(1);

    // Move rSingle to another model via PATCH modelId, then move back.
    const move = await app.admin('PATCH', `/routes/${rSingle.data.id}`, { modelId: m2.id });
    expect(move.status).toBe(200);
    expect(move.data.modelId).toBe(m2.id);
    const m2AfterMove = (await app.admin('GET', '/models')).data.find((m: any) => m.id === m2.id);
    expect(m2AfterMove.routes.some((r: any) => r.id === rSingle.data.id)).toBe(true);
    const back = await app.admin('PATCH', `/routes/${rSingle.data.id}`, { modelId: m1.id });
    expect(back.status).toBe(200);

    // Add a route on m2 that also exists on m1 to verify merge deduplicates across models.
    await app.addRoute(m2.id, { providerId: p1.id, upstreamModel: 'up-only-a' });

    // Merge m2 into m1 with least_inflight load balancing.
    const merge = await app.admin('POST', '/models/merge', {
      sourceModelIds: [m1.id, m2.id],
      targetModelId: m1.id,
      balanceMode: 'least_inflight',
    });
    expect(merge.status).toBe(200);
    expect(merge.data.removedModels).toBe(1);
    expect(merge.data.target.balanceMode).toBe('least_inflight');

    const models = (await app.admin('GET', '/models')).data;
    expect(models.some((m: any) => m.id === m2.id)).toBe(false);
    const target = models.find((m: any) => m.id === m1.id);
    // m1 had (up-only-a, up-from-batch), m2 contributed unique (up-shared, up-only-b); duplicate up-only-a deduped -> 4 routes.
    expect(target.routes).toHaveLength(4);

    // API key allowlist synced from m2 name to m1 name.
    const keys = (await app.admin('GET', '/api-keys')).data;
    const updatedKey = keys.find((k: any) => k.id === createdKeyObj.item.id);
    expect(updatedKey.allowedModels).toEqual(['logical-main']);

    // Merge into a brand-new model name via newModelName.
    const m3 = await app.createModel({ name: 'third-model' });
    await app.addRoute(m3.id, { providerId: p2.id, upstreamModel: 'third-up' });
    const merge2 = await app.admin('POST', '/models/merge', {
      sourceModelIds: [target.id, m3.id],
      newModelName: 'my-merged-pool',
      balanceMode: 'round_robin',
    });
    expect(merge2.status).toBe(200);
    expect(merge2.data.target.name).toBe('my-merged-pool');
    expect(merge2.data.target.balanceMode).toBe('round_robin');
    expect(merge2.data.target.routes).toHaveLength(5);
  });
});
