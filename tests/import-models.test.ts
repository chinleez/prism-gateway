import { afterEach, describe, expect, it } from 'vitest';
import { startMock, startTestApp } from './helpers.js';
import { sendJson } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe('bulk import models for a provider', () => {
  it('imports selected upstream models into new models & routes with dedup and multi-provider aggregation', async () => {
    const app = await startTestApp();
    cleanups.push(() => app.close());
    const upstreamA = await startMock((req, res) => {
      if (req.url?.startsWith('/v1/models')) {
        return sendJson(res, 200, { object: 'list', data: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }, { id: 'text-embedding-3-small' }, { id: 'bad model name!' }] });
      }
      sendJson(res, 200, {});
    });
    const upstreamB = await startMock((req, res) => {
      if (req.url?.startsWith('/v1/models')) {
        return sendJson(res, 200, { data: [{ id: 'gpt-4o' }, { id: 'claude-sonnet' }] });
      }
      sendJson(res, 200, {});
    });
    cleanups.push(() => upstreamA.close(), () => upstreamB.close());

    await app.login();
    const pA = await app.createProvider({ name: 'Provider A', type: 'openai', baseUrl: `${upstreamA.url}/v1`, apiKey: 'key-a' });
    const pB = await app.createProvider({ name: 'Provider B', type: 'openai', baseUrl: `${upstreamB.url}/v1`, apiKey: 'key-b' });

    // Remote models fetch works for multi-select UI.
    const remoteA = await app.admin('GET', `/providers/${pA.id}/remote-models`);
    expect(remoteA.status).toBe(200);
    expect(remoteA.data.models).toContain('gpt-4o');

    // 1. Import selected models from Provider A.
    const r1 = await app.admin('POST', `/providers/${pA.id}/import-models`, {
      upstreamModels: ['gpt-4o', 'gpt-4o-mini', 'gpt-4o', 'bad model name!'],
      attachToExisting: true,
      modelStrategy: 'priority',
      priority: 2,
      weight: 3,
      namePrefix: '',
    });
    expect(r1.status).toBe(200);
    expect(r1.data.counts).toMatchObject({ imported: 2, created: 2, appended: 0, skipped: 0, failed: 1 });
    expect(r1.data.failed[0].model).toBe('bad model name!');

    let models = (await app.admin('GET', '/models')).data;
    expect(models.map((m: any) => m.name).sort()).toEqual(['gpt-4o', 'gpt-4o-mini']);
    const mGpt = models.find((m: any) => m.name === 'gpt-4o');
    expect(mGpt.routes).toHaveLength(1);
    expect(mGpt.routes[0]).toMatchObject({ providerId: pA.id, upstreamModel: 'gpt-4o', priority: 2, weight: 3, enabled: true });

    // 2. Import from Provider B: overlapping 'gpt-4o' appends a route to the SAME public model.
    const r2 = await app.admin('POST', `/providers/${pB.id}/import-models`, {
      upstreamModels: ['gpt-4o', 'claude-sonnet'],
      attachToExisting: true,
    });
    expect(r2.data.counts).toMatchObject({ imported: 2, created: 1, appended: 1, failed: 0 });

    models = (await app.admin('GET', '/models')).data;
    expect(models).toHaveLength(3);
    const mGptAfter = models.find((m: any) => m.name === 'gpt-4o');
    expect(mGptAfter.routes).toHaveLength(2);
    expect(mGptAfter.routes.map((r: any) => r.providerId).sort()).toEqual([pA.id, pB.id].sort());

    // 3. Re-import same from B: idempotent, routes land in skipped.
    const r3 = await app.admin('POST', `/providers/${pB.id}/import-models`, {
      upstreamModels: ['gpt-4o', 'claude-sonnet'],
    });
    expect(r3.data.counts).toMatchObject({ imported: 0, skipped: 2 });
    expect(r3.data.skipped[0].reason).toContain('已存在');

    // 4. attachToExisting: false skips models that already exist.
    const r4 = await app.admin('POST', `/providers/${pB.id}/import-models`, {
      upstreamModels: ['gpt-4o', 'deepseek-chat'],
      attachToExisting: false,
    });
    expect(r4.data.counts).toMatchObject({ imported: 1, created: 1, skipped: 1 });
    expect(r4.data.skipped[0].model).toBe('gpt-4o');

    // 5. namePrefix applied.
    const r5 = await app.admin('POST', `/providers/${pB.id}/import-models`, {
      upstreamModels: ['claude-sonnet'],
      namePrefix: 'b-',
    });
    expect(r5.data.imported[0].model).toBe('b-claude-sonnet');

    // Unauthenticated call -> 401.
    const unauth = await app.request(`${app.baseUrl}/api/admin/providers/${pB.id}/import-models`, { method: 'POST' });
    expect(unauth.res.status).toBe(401);
  });
});

describe('import into one unified model (configurable 1-to-many)', () => {
  it('maps multiple upstream models into ONE unified public model with 1-to-many routes and load balancing', async () => {
    const app = await startTestApp();
    cleanups.push(() => app.close());
    await app.login();
    const pA = await app.createProvider({ name: 'MultiInA', type: 'openai', baseUrl: 'http://127.0.0.1:9001/v1', apiKey: 'k' });
    const pB = await app.createProvider({ name: 'MultiInB', type: 'openai', baseUrl: 'http://127.0.0.1:9002/v1', apiKey: 'k' });

    const rA = await app.admin('POST', `/providers/${pA.id}/import-models`, {
      upstreamModels: ['gpt-4o', 'claude-sonnet-4-5'],
      targetModelName: 'my-unified-model',
      balanceMode: 'least_inflight',
      attachToExisting: true,
    });
    expect(rA.data.counts).toMatchObject({ imported: 2, created: 1, appended: 1 });

    const rB = await app.admin('POST', `/providers/${pB.id}/import-models`, {
      upstreamModels: ['openai/gpt-4o'],
      targetModelName: 'my-unified-model',
      attachToExisting: true,
    });
    expect(rB.data.counts).toMatchObject({ imported: 1, appended: 1 });

    const models = (await app.admin('GET', '/models')).data;
    const pool = models.find((m: any) => m.name === 'my-unified-model');
    expect(pool).toBeTruthy();
    expect(pool.balanceMode).toBe('least_inflight');
    expect(pool.routes).toHaveLength(3);
    expect(pool.routes.map((r: any) => r.upstreamModel).sort()).toEqual(['claude-sonnet-4-5', 'gpt-4o', 'openai/gpt-4o']);
  });
});
