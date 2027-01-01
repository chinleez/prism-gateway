import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  chatCompletion,
  sendJson,
  sendSse,
  sleep,
  sseChunk,
  startMock,
  startTestApp,
  type MockRequest,
  type MockUpstream,
  type TestApp,
} from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()!;
    await cleanup();
  }
});

async function setup(overrides: Parameters<typeof startTestApp>[0] = {}): Promise<{ app: TestApp; mock: (handler: Parameters<typeof startMock>[0]) => Promise<MockUpstream> }> {
  const app = await startTestApp(overrides);
  cleanups.push(() => app.close());
  return {
    app,
    mock: async (handler) => {
      const upstream = await startMock(handler);
      cleanups.push(() => upstream.close());
      return upstream;
    },
  };
}

function okUpstream(content = 'ok'): Parameters<typeof startMock>[0] {
  return (req, res) => {
    sendJson(res, 200, chatCompletion(`${content}:${req.body?.model ?? 'unknown'}`));
  };
}

describe('admin auth & provider secret handling', () => {
  it('requires login, masks provider secrets, preserves them on partial updates and rotates password', async () => {
    const { app, mock } = await setup();
    const upstream = await mock(okUpstream('alpha'));

    expect((await app.admin('GET', '/providers')).status).toBe(401);
    expect((await app.login('admin', 'wrong')).status).toBe(401);
    const login = await app.login();
    expect(login.status).toBe(200);
    expect(login.data).toEqual({ username: 'admin', usingDefaultPassword: true });
    expect(login.headers.get('set-cookie')).toContain('HttpOnly');
    expect(login.headers.get('set-cookie')).toContain('SameSite=Strict');
    expect((await app.admin('GET', '/auth/me')).data.usingDefaultPassword).toBe(true);

    const secret = 'sk-upstream-super-secret-5678';
    const created = await app.admin('POST', '/providers', {
      name: 'Alpha',
      type: 'openai',
      baseUrl: `${upstream.url}/v1/`,
      apiKey: secret,
      extraHeaders: { 'HTTP-Referer': 'https://example.test', 'X-Title': 'Prism' },
    });
    expect(created.status).toBe(201);
    expect(created.text).not.toContain(secret);
    expect(created.data.apiKeySet).toBe(true);
    expect(created.data.apiKeyHint).toBe('••••5678');
    expect(created.data.baseUrl).toBe(`${upstream.url}/v1`);
    expect(created.data.extraHeaderNames.sort()).toEqual(['http-referer', 'x-title']);
    expect(created.data.apiKeyEnc).toBeUndefined();

    const row = app.instance.store.get<any>('SELECT * FROM providers WHERE id = ?', created.data.id);
    expect(row.api_key).toBe(secret);
    expect(row.api_key_enc).toBeNull();
    expect(JSON.parse(row.extra_headers)).toEqual({ 'http-referer': 'https://example.test', 'x-title': 'Prism' });
    // Database encryption is disabled: no master.key should be generated.
    expect(fs.existsSync(path.join(app.dataDir, 'master.key'))).toBe(false);
    const list = await app.admin('GET', '/providers');
    expect(list.text).not.toContain(secret);

    // Partial updates that omit apiKey / extraHeaders keep the stored plain-text values.
    const renamed = await app.admin('PATCH', `/providers/${created.data.id}`, { name: 'Alpha Renamed' });
    expect(renamed.status).toBe(200);
    expect(renamed.data.apiKeySet).toBe(true);
    expect(renamed.data.apiKeyHint).toBe('••••5678');
    let updatedRow = app.instance.store.get<any>('SELECT * FROM providers WHERE id = ?', created.data.id);
    expect(updatedRow.api_key).toBe(secret);

    const moved = await app.admin('PATCH', `/providers/${created.data.id}`, { baseUrl: `${upstream.url}/v1/other` });
    expect(moved.status).toBe(200);
    expect(moved.data.extraHeaderNames.sort()).toEqual(['http-referer', 'x-title']);
    updatedRow = app.instance.store.get<any>('SELECT * FROM providers WHERE id = ?', created.data.id);
    expect(updatedRow.api_key).toBe(secret);

    const clearedHeaders = await app.admin('PATCH', `/providers/${created.data.id}`, { extraHeaders: {} });
    expect(clearedHeaders.data.extraHeaderNames).toEqual([]);
    updatedRow = app.instance.store.get<any>('SELECT * FROM providers WHERE id = ?', created.data.id);
    expect(updatedRow.api_key).toBe(secret);
    expect(updatedRow.extra_headers).toBeNull();

    const clearedKey = await app.admin('PATCH', `/providers/${created.data.id}`, { apiKey: '' });
    expect(clearedKey.data.apiKeySet).toBe(false);
    expect(clearedKey.data.apiKeyHint).toBeNull();

    // Validation & duplicate handling
    expect((await app.admin('POST', '/providers', { name: 'Bad', type: 'openai', baseUrl: 'ftp://x.test' })).status).toBe(400);
    expect(
      (
        await app.admin('POST', '/providers', {
          name: 'alpha renamed',
          type: 'openai',
          baseUrl: `${upstream.url}/v1`,
        })
      ).status,
    ).toBe(409);

    // Password change rotates the session cookie
    const oldCookie = app.cookie!;
    expect((await app.admin('POST', '/auth/change-password', { currentPassword: 'nope', newPassword: 'new-password-1' })).status).toBe(400);
    expect((await app.admin('POST', '/auth/change-password', { currentPassword: 'admin123', newPassword: 'short' })).status).toBe(400);
    const changed = await app.admin('POST', '/auth/change-password', { currentPassword: 'admin123', newPassword: 'new-password-1' });
    expect(changed.status).toBe(200);
    expect(changed.data.usingDefaultPassword).toBe(false);
    expect(app.cookie).not.toBe(oldCookie);
    const oldMe = await fetch(`${app.baseUrl}/api/admin/auth/me`, { headers: { Cookie: oldCookie } });
    expect(oldMe.status).toBe(401);
    expect((await app.admin('GET', '/auth/me')).data.usingDefaultPassword).toBe(false);
    expect((await app.login('admin', 'admin123')).status).toBe(401);
    expect((await app.login('admin', 'new-password-1')).status).toBe(200);
  });
});

describe('API keys, model listing and access control', () => {
  it('authenticates gateway keys, enforces model restrictions and rate limits', async () => {
    const { app, mock } = await setup();
    const upstreamA = await mock(okUpstream('alpha'));
    const upstreamB = await mock(okUpstream('bravo'));
    await app.login();

    const providerA = await app.createProvider({ name: 'Alpha', type: 'openai', baseUrl: `${upstreamA.url}/v1`, apiKey: 'sk-upstream-key-alpha' });
    const providerB = await app.createProvider({ name: 'Bravo', type: 'openai', baseUrl: `${upstreamB.url}/v1`, apiKey: 'sk-upstream-key-bravo' });

    const publicModel = await app.createModel({ name: 'gpt-public', displayName: 'Public Model', strategy: 'priority' });
    const secondModel = await app.createModel({ name: 'gpt-second', strategy: 'weighted' });
    const noRouteModel = await app.createModel({ name: 'no-route' });
    const disabledModel = await app.createModel({ name: 'disabled-model', enabled: false });
    await app.addRoute(publicModel.id, { providerId: providerA.id, upstreamModel: 'upstream-public', priority: 1 });
    await app.addRoute(secondModel.id, { providerId: providerB.id, upstreamModel: 'upstream-second', priority: 1, weight: 2 });
    await app.addRoute(disabledModel.id, { providerId: providerA.id, upstreamModel: 'upstream-disabled', priority: 1 });

    // Unauthenticated / invalid key errors use OpenAI format
    const missing = await app.v1('GET', '/models');
    expect(missing.status).toBe(401);
    expect(missing.data.error.code).toBe('missing_api_key');
    expect(missing.data.error.type).toBe('authentication_error');
    expect(missing.headers.get('x-request-id')).toMatch(/^req_/);
    const invalid = await app.v1('GET', '/models', { key: 'sk-prism-not-a-real-key' });
    expect(invalid.status).toBe(401);
    expect(invalid.data.error.code).toBe('invalid_api_key');

    // Create an unrestricted key; raw secret is only returned on creation and stored hashed.
    const created = await app.createKey({ name: 'Default key' });
    expect(created.key).toMatch(/^sk-prism-/);
    expect(created.item.keyPrefix.endsWith('…')).toBe(true);
    expect(created.item.allowedModels).toEqual([]);
    expect(JSON.stringify(created.item)).not.toContain(created.key);
    const keyRow = app.instance.store.get<any>('SELECT * FROM api_keys WHERE id = ?', created.item.id);
    expect(keyRow.key_hash).not.toContain(created.key);
    expect(keyRow.key_hash).toHaveLength(64);
    const keyList = await app.admin('GET', '/api-keys');
    expect(keyList.text).not.toContain(created.key);

    const models = await app.v1('GET', '/models', { key: created.key });
    expect(models.status).toBe(200);
    expect(models.data.object).toBe('list');
    expect(models.data.data.map((m: any) => m.id)).toEqual(['gpt-public', 'gpt-second']);
    expect(models.data.data[0]).toMatchObject({ id: 'gpt-public', object: 'model', owned_by: 'prism-gateway' });
    expect((await app.v1('GET', '/models/gpt-public', { key: created.key })).status).toBe(200);
    expect((await app.v1('GET', '/models/no-route', { key: created.key })).status).toBe(404);

    // Valid chat request: upstream receives upstream model name and decrypted provider key.
    const chat = await app.v1('POST', '/chat/completions', {
      key: created.key,
      body: { model: 'gpt-public', messages: [{ role: 'user', content: 'hi' }], temperature: 0.3 },
    });
    expect(chat.status).toBe(200);
    expect(chat.data.choices[0].message.content).toBe('alpha:upstream-public');
    expect(upstreamA.requests).toHaveLength(1);
    expect(upstreamA.requests[0].url).toBe('/v1/chat/completions');
    expect(upstreamA.requests[0].headers.authorization).toBe('Bearer sk-upstream-key-alpha');
    expect(upstreamA.requests[0].body).toMatchObject({
      model: 'upstream-public',
      stream: false,
      temperature: 0.3,
      messages: [{ role: 'user', content: 'hi' }],
    });
    // x-api-key header is also accepted as a fallback auth style.
    const altAuth = await app.v1('GET', '/models', { headers: { 'x-api-key': created.key } });
    expect(altAuth.status).toBe(200);

    // Request validation
    expect((await app.v1('POST', '/chat/completions', { key: created.key, body: { messages: [] } })).status).toBe(400);
    expect((await app.v1('POST', '/chat/completions', { key: created.key, body: { model: 'gpt-public', messages: [] } })).status).toBe(400);
    expect((await app.v1('POST', '/chat/completions', { key: created.key, body: { model: 'gpt-public', messages: [{ role: 'user', content: 'x' }], stream: 'yes' } })).status).toBe(400);
    expect((await app.v1('POST', '/chat/completions', { key: created.key, body: { model: 'disabled-model', messages: [{ role: 'user', content: 'x' }] } })).status).toBe(404);
    const noRoute = await app.v1('POST', '/chat/completions', { key: created.key, body: { model: 'no-route', messages: [{ role: 'user', content: 'x' }] } });
    expect(noRoute.status).toBe(503);
    expect(noRoute.data.error.code).toBe('no_available_route');
    expect((await app.v1('GET', '/unknown', { key: created.key })).status).toBe(404);

    // Rate limit: 2 requests per minute
    const limited = await app.createKey({ name: 'Limited', rpmLimit: 2 });
    const first = await app.v1('GET', '/models', { key: limited.key });
    expect(first.status).toBe(200);
    expect(first.headers.get('x-ratelimit-limit-requests')).toBe('2');
    expect(first.headers.get('x-ratelimit-remaining-requests')).toBe('1');
    const second = await app.v1('GET', '/models', { key: limited.key });
    expect(second.headers.get('x-ratelimit-remaining-requests')).toBe('0');
    const third = await app.v1('GET', '/models', { key: limited.key });
    expect(third.status).toBe(429);
    expect(third.data.error.code).toBe('rate_limit_exceeded');
    expect(third.headers.get('retry-after')).toMatch(/^\d+$/);
    // Other keys are unaffected by one key's limit.
    expect((await app.v1('GET', '/models', { key: created.key })).status).toBe(200);

    // Restricted key: only listed models are visible and callable.
    expect((await app.admin('POST', '/api-keys', { name: 'Bad scope', allowedModels: ['does-not-exist'] })).status).toBe(400);
    const restricted = await app.createKey({ name: 'Scoped', allowedModels: ['gpt-public'] });
    const scopedModels = await app.v1('GET', '/models', { key: restricted.key });
    expect(scopedModels.data.data.map((m: any) => m.id)).toEqual(['gpt-public']);
    const denied = await app.v1('POST', '/chat/completions', {
      key: restricted.key,
      body: { model: 'gpt-second', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(denied.status).toBe(403);
    expect(denied.data.error.code).toBe('model_not_allowed');
    expect(upstreamB.requests).toHaveLength(0);
    expect((await app.v1('POST', '/chat/completions', { key: restricted.key, body: { model: 'gpt-public', messages: [{ role: 'user', content: 'hi' }] } })).status).toBe(200);

    // Disable then delete key
    expect((await app.admin('PATCH', `/api-keys/${restricted.item.id}`, { enabled: false })).status).toBe(200);
    const disabled = await app.v1('GET', '/models', { key: restricted.key });
    expect(disabled.status).toBe(401);
    expect(disabled.data.error.code).toBe('api_key_disabled');
    expect((await app.admin('POST', '/api-keys', { name: 'Expiring', expiresInDays: 1 })).status).toBe(201);
    expect((await app.admin('DELETE', `/api-keys/${restricted.item.id}`)).status).toBe(200);
    expect((await app.v1('GET', '/models', { key: restricted.key })).data.error.code).toBe('invalid_api_key');

    // Expired key
    const expiring = await app.createKey({ name: 'Already expired', expiresInDays: 1 });
    app.instance.store.run('UPDATE api_keys SET expires_at = ? WHERE id = ?', Date.now() - 1000, expiring.item.id);
    const expired = await app.v1('GET', '/models', { key: expiring.key });
    expect(expired.status).toBe(401);
    expect(expired.data.error.code).toBe('api_key_expired');
  });

  it('hides models whose route or provider is disabled', async () => {
    const { app, mock } = await setup();
    const upstream = await mock(okUpstream('x'));
    await app.login();
    const provider = await app.createProvider({ name: 'P', type: 'openai', baseUrl: `${upstream.url}/v1`, apiKey: 'k' });
    const model = await app.createModel({ name: 'visible-model' });
    const route = await app.addRoute(model.id, { providerId: provider.id, upstreamModel: 'up' });
    const { key } = await app.createKey({ name: 'k' });

    expect((await app.v1('GET', '/models', { key })).data.data.map((m: any) => m.id)).toEqual(['visible-model']);
    await app.admin('PATCH', `/routes/${route.id}`, { enabled: false });
    expect((await app.v1('GET', '/models', { key })).data.data).toEqual([]);
    const noRoute = await app.v1('POST', '/chat/completions', { key, body: { model: 'visible-model', messages: [{ role: 'user', content: 'x' }] } });
    expect(noRoute.status).toBe(503);
    expect(noRoute.data.error.code).toBe('no_available_route');

    await app.admin('PATCH', `/routes/${route.id}`, { enabled: true });
    await app.admin('PATCH', `/providers/${provider.id}`, { enabled: false });
    expect((await app.v1('GET', '/models', { key })).data.data).toEqual([]);
    await app.admin('PATCH', `/providers/${provider.id}`, { enabled: true });
    await app.admin('PATCH', `/models/${model.id}`, { enabled: false });
    expect((await app.v1('GET', '/models', { key })).data.data).toEqual([]);
  });
});

describe('routing, failover and circuit breaker', () => {
  it('opens the circuit for a single route after repeated model-level 404s without degrading the account and recovers after cooldown', async () => {
    const { app, mock } = await setup({ breakerCooldownMs: 400 });
    const upstreamA = await mock((req, res) => {
      if (req.callIndex <= 3) sendJson(res, 404, { error: { message: 'model missing on A', type: 'invalid_request_error' } });
      else sendJson(res, 200, chatCompletion('from-a'));
    });
    const upstreamB = await mock((_req, res) => sendJson(res, 200, chatCompletion('from-b')));
    await app.login();
    const providerA = await app.createProvider({ name: 'Alpha', type: 'openai', baseUrl: `${upstreamA.url}/v1`, apiKey: 'key-a' });
    const providerB = await app.createProvider({ name: 'Bravo', type: 'openai', baseUrl: `${upstreamB.url}/v1`, apiKey: 'key-b' });
    const model = await app.createModel({ name: 'resilient-model', strategy: 'priority' });
    await app.addRoute(model.id, { providerId: providerA.id, upstreamModel: 'upstream-a', priority: 1, weight: 1 });
    await app.addRoute(model.id, { providerId: providerB.id, upstreamModel: 'upstream-b', priority: 2, weight: 1 });
    const { key } = await app.createKey({ name: 'tester' });

    const body = { model: 'resilient-model', messages: [{ role: 'user', content: 'hello' }] };
    for (let i = 0; i < 4; i += 1) {
      const result = await app.v1('POST', '/chat/completions', { key, body });
      expect(result.status).toBe(200);
      expect(result.data.choices[0].message.content).toBe('from-b');
    }
    expect(upstreamA.requests).toHaveLength(3);
    expect(upstreamB.requests).toHaveLength(4);
    expect(upstreamA.requests[0].body.model).toBe('upstream-a');
    expect(upstreamB.requests[0].body.model).toBe('upstream-b');
    expect(upstreamA.requests[0].headers.authorization).toBe('Bearer key-a');
    expect(upstreamB.requests[0].headers.authorization).toBe('Bearer key-b');

    const logs = await app.admin('GET', '/logs?limit=10');
    expect(logs.data.items).toHaveLength(4);
    const newest = logs.data.items[0];
    expect(newest).toMatchObject({ statusCode: 200, success: true, providerName: 'Bravo', attempts: 1, model: 'resilient-model' });
    expect(logs.data.items[3]).toMatchObject({ statusCode: 200, success: true, providerName: 'Bravo', attempts: 2 });

    const modelsBefore = (await app.admin('GET', '/models')).data;
    const alphaRoute = modelsBefore[0].routes.find((r: any) => r.providerName === 'Alpha');
    const bravoRoute = modelsBefore[0].routes.find((r: any) => r.providerName === 'Bravo');
    expect(alphaRoute.health.status).toBe('cooldown');
    expect(alphaRoute.health.failures).toBe(3);
    expect(alphaRoute.health.openUntil).toEqual(expect.any(String));
    expect(bravoRoute.health.status).toBe('healthy');
    const providers = (await app.admin('GET', '/providers')).data;
    expect(providers.find((p: any) => p.name === 'Alpha').health).toMatchObject({ status: 'degraded', cooldownRoutes: 1, totalRoutes: 1 });
    expect(providers.find((p: any) => p.name === 'Alpha').degradation.degraded).toBe(false);

    // After cooldown Alpha becomes eligible again; a success resets its breaker.
    await sleep(450);
    const recovered = await app.v1('POST', '/chat/completions', { key, body });
    expect(recovered.status).toBe(200);
    expect(recovered.data.choices[0].message.content).toBe('from-a');
    expect(upstreamA.requests).toHaveLength(4);
    expect(upstreamB.requests).toHaveLength(4);
    const latestLog = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(latestLog).toMatchObject({ providerName: 'Alpha', attempts: 1, statusCode: 200 });
    const alphaAfter = (await app.admin('GET', '/models')).data[0].routes.find((r: any) => r.providerName === 'Alpha');
    expect(alphaAfter.health.status).toBe('healthy');
    expect(alphaAfter.health.failures).toBe(0);
  });

  it('does not retry non-retryable 400 errors and returns upstream error details', async () => {
    const { app, mock } = await setup();
    const bad = await mock((_req, res) =>
      sendJson(res, 400, { error: { message: 'bad parameter foo', type: 'invalid_request_error', code: 'bad_param', param: 'foo' } }),
    );
    const backup = await mock((_req, res) => sendJson(res, 200, chatCompletion('should-not-be-called')));
    await app.login();
    const p1 = await app.createProvider({ name: 'Bad', type: 'openai', baseUrl: `${bad.url}/v1`, apiKey: 'k1' });
    const p2 = await app.createProvider({ name: 'Backup', type: 'openai', baseUrl: `${backup.url}/v1`, apiKey: 'k2' });
    const model = await app.createModel({ name: 'strict-model' });
    await app.addRoute(model.id, { providerId: p1.id, upstreamModel: 'up-1', priority: 1 });
    await app.addRoute(model.id, { providerId: p2.id, upstreamModel: 'up-2', priority: 2 });
    const { key } = await app.createKey({ name: 'k' });

    const response = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'strict-model', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(response.status).toBe(400);
    expect(response.data.error).toMatchObject({ message: 'bad parameter foo', type: 'invalid_request_error', code: 'bad_param', param: 'foo' });
    expect(bad.requests).toHaveLength(1);
    expect(backup.requests).toHaveLength(0);
    const log = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(log).toMatchObject({ statusCode: 400, success: false, providerName: 'Bad', attempts: 1 });
    expect(log.error).toContain('bad parameter foo');
  });

  it('maps exhausted upstream failures to clear gateway errors (429 / 502 / 504)', async () => {
    const { app, mock } = await setup();
    const limitedA = await mock((_req, res) => sendJson(res, 429, { error: { message: 'rate limited A', type: 'rate_limit_error' } }));
    const limitedB = await mock((_req, res) => sendJson(res, 429, { error: { message: 'rate limited B', type: 'rate_limit_error' } }));
    const broken = await mock((_req, res) => sendJson(res, 500, { error: { message: 'boom' } }));
    const slow = await mock(async (_req, res) => {
      await sleep(300);
      if (!res.writableEnded) sendJson(res, 200, chatCompletion('too-late'));
    });
    await app.login();
    const pA = await app.createProvider({ name: 'Limited A', type: 'openai', baseUrl: `${limitedA.url}/v1`, apiKey: 'k' });
    const pB = await app.createProvider({ name: 'Limited B', type: 'openai', baseUrl: `${limitedB.url}/v1`, apiKey: 'k' });
    const pBroken = await app.createProvider({ name: 'Broken', type: 'openai', baseUrl: `${broken.url}/v1`, apiKey: 'k' });
    const pSlow = await app.createProvider({ name: 'Slow', type: 'openai', baseUrl: `${slow.url}/v1`, apiKey: 'k' });
    app.instance.store.run('UPDATE providers SET timeout_ms = 60 WHERE id = ?', pSlow.id);

    const m429 = await app.createModel({ name: 'all-limited' });
    await app.addRoute(m429.id, { providerId: pA.id, upstreamModel: 'a', priority: 1 });
    await app.addRoute(m429.id, { providerId: pB.id, upstreamModel: 'b', priority: 2 });
    const m500 = await app.createModel({ name: 'all-broken' });
    await app.addRoute(m500.id, { providerId: pBroken.id, upstreamModel: 'c', priority: 1 });
    const mTimeout = await app.createModel({ name: 'all-slow' });
    await app.addRoute(mTimeout.id, { providerId: pSlow.id, upstreamModel: 'd', priority: 1 });
    const { key } = await app.createKey({ name: 'k' });
    const messages = [{ role: 'user', content: 'hi' }];

    const r429 = await app.v1('POST', '/chat/completions', { key, body: { model: 'all-limited', messages } });
    expect(r429.status).toBe(429);
    expect(r429.data.error.code).toBe('upstream_rate_limited');
    expect(r429.data.error.message).toContain('已尝试 2 条');
    expect(limitedA.requests).toHaveLength(1);
    expect(limitedB.requests).toHaveLength(1);

    const r500 = await app.v1('POST', '/chat/completions', { key, body: { model: 'all-broken', messages } });
    expect(r500.status).toBe(502);
    expect(r500.data.error.code).toBe('upstream_unavailable');
    expect(r500.data.error.message).toContain('boom');

    const rTimeout = await app.v1('POST', '/chat/completions', { key, body: { model: 'all-slow', messages } });
    expect(rTimeout.status).toBe(504);
    expect(rTimeout.data.error.code).toBe('upstream_timeout');

    const logs = (await app.admin('GET', '/logs?limit=10')).data.items;
    expect(logs[0]).toMatchObject({ model: 'all-slow', statusCode: 504, success: false, attempts: 1 });
    expect(logs[1]).toMatchObject({ model: 'all-broken', statusCode: 502, success: false, attempts: 1 });
    expect(logs[2]).toMatchObject({ model: 'all-limited', statusCode: 429, success: false, attempts: 2 });
  });

  it('fails over to the next route when an upstream times out', async () => {
    const { app, mock } = await setup();
    const slow = await mock(async (_req, res) => {
      await sleep(250);
      if (!res.writableEnded) sendJson(res, 200, chatCompletion('slow'));
    });
    const fast = await mock((_req, res) => sendJson(res, 200, chatCompletion('fast')));
    await app.login();
    const pSlow = await app.createProvider({ name: 'Slow', type: 'openai', baseUrl: `${slow.url}/v1`, apiKey: 'k' });
    const pFast = await app.createProvider({ name: 'Fast', type: 'openai', baseUrl: `${fast.url}/v1`, apiKey: 'k' });
    app.instance.store.run('UPDATE providers SET timeout_ms = 60 WHERE id = ?', pSlow.id);
    const model = await app.createModel({ name: 'timeout-model' });
    await app.addRoute(model.id, { providerId: pSlow.id, upstreamModel: 'slow-up', priority: 1 });
    await app.addRoute(model.id, { providerId: pFast.id, upstreamModel: 'fast-up', priority: 2 });
    const { key } = await app.createKey({ name: 'k' });

    const result = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'timeout-model', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(result.status).toBe(200);
    expect(result.data.choices[0].message.content).toBe('fast');
    expect(slow.requests).toHaveLength(1);
    expect(fast.requests).toHaveLength(1);
    const log = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(log).toMatchObject({ providerName: 'Fast', attempts: 2, success: true });
  });

  it('round robin spreads requests across routes', async () => {
    const { app, mock } = await setup();
    const upstreamA = await mock((_req, res) => sendJson(res, 200, chatCompletion('A')));
    const upstreamB = await mock((_req, res) => sendJson(res, 200, chatCompletion('B')));
    await app.login();
    const pA = await app.createProvider({ name: 'A', type: 'openai', baseUrl: `${upstreamA.url}/v1`, apiKey: 'k' });
    const pB = await app.createProvider({ name: 'B', type: 'openai', baseUrl: `${upstreamB.url}/v1`, apiKey: 'k' });
    const model = await app.createModel({ name: 'rr-model', strategy: 'round_robin' });
    await app.addRoute(model.id, { providerId: pA.id, upstreamModel: 'up-a', priority: 1 });
    await app.addRoute(model.id, { providerId: pB.id, upstreamModel: 'up-b', priority: 2 });
    const { key } = await app.createKey({ name: 'k' });

    const seen: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const result = await app.v1('POST', '/chat/completions', {
        key,
        body: { model: 'rr-model', messages: [{ role: 'user', content: String(i) }] },
      });
      seen.push(result.data.choices[0].message.content);
    }
    expect(seen).toEqual(['A', 'B', 'A', 'B']);
    expect(upstreamA.requests).toHaveLength(2);
    expect(upstreamB.requests).toHaveLength(2);
  });
});

describe('streaming responses', () => {
  function streamHandler(label: string): Parameters<typeof startMock>[0] {
    return (_req, res) => {
      sendSse(res, [
        sseChunk({ id: `chatcmpl-${label}`, object: 'chat.completion.chunk', created: 1, model: label, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }),
        { data: sseChunk({ id: `chatcmpl-${label}`, object: 'chat.completion.chunk', created: 1, model: label, choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: null }] }), delayMs: 5 },
        sseChunk({ id: `chatcmpl-${label}`, object: 'chat.completion.chunk', created: 1, model: label, choices: [{ index: 0, delta: { content: ' world' }, finish_reason: null }] }),
        sseChunk({ id: `chatcmpl-${label}`, object: 'chat.completion.chunk', created: 1, model: label, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        sseChunk({ id: `chatcmpl-${label}`, object: 'chat.completion.chunk', created: 1, model: label, choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }),
        'data: [DONE]\n\n',
      ]);
    };
  }

  it('streams OpenAI-compatible SSE through and records usage from the stream', async () => {
    const { app, mock } = await setup();
    const upstream = await mock(streamHandler('stream-a'));
    await app.login();
    const provider = await app.createProvider({ name: 'Streamer', type: 'openai', baseUrl: `${upstream.url}/v1`, apiKey: 'sk-stream' });
    const model = await app.createModel({ name: 'stream-model' });
    await app.addRoute(model.id, { providerId: provider.id, upstreamModel: 'upstream-stream' });
    const { key } = await app.createKey({ name: 'stream-key' });

    const response = await app.v1('POST', '/chat/completions', {
      key,
      body: {
        model: 'stream-model',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        stream_options: { include_usage: true },
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get('cache-control')).toContain('no-cache');
    expect(response.text).toContain('"content":"Hello"');
    expect(response.text).toContain('"content":" world"');
    expect(response.text).toContain('"total_tokens":10');
    expect(response.text.trim().endsWith('data: [DONE]')).toBe(true);

    const upstreamBody = upstream.requests[0].body;
    expect(upstreamBody).toMatchObject({ model: 'upstream-stream', stream: true, stream_options: { include_usage: true } });

    const log = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(log).toMatchObject({
      model: 'stream-model',
      providerName: 'Streamer',
      statusCode: 200,
      success: true,
      stream: true,
      attempts: 1,
      promptTokens: 7,
      completionTokens: 3,
      totalTokens: 10,
    });
  });

  it('fails over to a second streaming route when the first returns 503 before any bytes are sent', async () => {
    const { app, mock } = await setup();
    const failing = await mock((_req, res) => sendJson(res, 503, { error: { message: 'unavailable' } }));
    const healthy = await mock(streamHandler('stream-b'));
    await app.login();
    const p1 = await app.createProvider({ name: 'Failing', type: 'openai', baseUrl: `${failing.url}/v1`, apiKey: 'k' });
    const p2 = await app.createProvider({ name: 'Healthy', type: 'openai', baseUrl: `${healthy.url}/v1`, apiKey: 'k' });
    const model = await app.createModel({ name: 'stream-failover' });
    await app.addRoute(model.id, { providerId: p1.id, upstreamModel: 'bad', priority: 1 });
    await app.addRoute(model.id, { providerId: p2.id, upstreamModel: 'good', priority: 2 });
    const { key } = await app.createKey({ name: 'k' });

    const response = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'stream-failover', messages: [{ role: 'user', content: 'hi' }], stream: true },
    });
    expect(response.status).toBe(200);
    expect(response.text).toContain('chatcmpl-stream-b');
    expect(response.text.trim().endsWith('data: [DONE]')).toBe(true);
    const log = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(log).toMatchObject({ providerName: 'Healthy', attempts: 2, success: true, stream: true, statusCode: 200 });
  });

  it('emits an SSE error event and logs a failure when the upstream breaks mid-stream', async () => {
    const { app, mock } = await setup();
    const broken = await mock((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(
        sseChunk({ id: 'chatcmpl-broken', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }] }),
      );
      setTimeout(() => res.destroy(), 15);
    });
    await app.login();
    const provider = await app.createProvider({ name: 'Broken Stream', type: 'openai', baseUrl: `${broken.url}/v1`, apiKey: 'k' });
    const model = await app.createModel({ name: 'broken-stream-model' });
    await app.addRoute(model.id, { providerId: provider.id, upstreamModel: 'up' });
    const { key } = await app.createKey({ name: 'k' });

    const response = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'broken-stream-model', messages: [{ role: 'user', content: 'hi' }], stream: true },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.text).toContain('partial');
    expect(response.text).toContain('upstream_stream_error');
    expect(response.text.trim().endsWith('data: [DONE]')).toBe(true);

    const log = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(log).toMatchObject({ success: false, statusCode: 502, stream: true, providerName: 'Broken Stream' });
    expect(log.error).toContain('流式');
  });
});

describe('embeddings, logs and stats', () => {
  it('routes embeddings only to compatible providers and logs the request', async () => {
    const { app, mock } = await setup();
    const openai = await mock((req, res) => {
      if (req.url === '/v1/embeddings') {
        sendJson(res, 200, {
          object: 'list',
          data: [{ object: 'embedding', embedding: [0.1, 0.2, 0.3], index: 0 }],
          model: req.body.model,
          usage: { prompt_tokens: 3, total_tokens: 3 },
        });
      } else {
        sendJson(res, 200, chatCompletion('from-openai'));
      }
    });
    const anthropic = await mock((_req, res) => {
      sendJson(res, 200, {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-upstream',
        content: [{ type: 'text', text: 'from-anthropic' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 4, output_tokens: 2 },
      });
    });
    await app.login();
    const pOpenAI = await app.createProvider({ name: 'OpenAI-like', type: 'openai', baseUrl: `${openai.url}/v1`, apiKey: 'sk-o' });
    const pAnthropic = await app.createProvider({ name: 'Anthropic-like', type: 'anthropic', baseUrl: anthropic.url, apiKey: 'sk-ant-x' });

    const multi = await app.createModel({ name: 'multi-model', strategy: 'priority' });
    await app.addRoute(multi.id, { providerId: pAnthropic.id, upstreamModel: 'claude-upstream', priority: 1 });
    await app.addRoute(multi.id, { providerId: pOpenAI.id, upstreamModel: 'embed-model', priority: 2 });
    const claudeOnly = await app.createModel({ name: 'claude-only' });
    await app.addRoute(claudeOnly.id, { providerId: pAnthropic.id, upstreamModel: 'claude-upstream', priority: 1 });
    const { key } = await app.createKey({ name: 'embed-key' });

    // Chat uses the highest priority route (Anthropic adapter)
    const chat = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'multi-model', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(chat.status).toBe(200);
    expect(chat.data.choices[0].message.content).toBe('from-anthropic');
    expect(anthropic.requests).toHaveLength(1);
    expect(openai.requests).toHaveLength(0);

    // Embeddings skip the Anthropic route even though it has higher priority.
    const embedding = await app.v1('POST', '/embeddings', { key, body: { model: 'multi-model', input: 'hello world' } });
    expect(embedding.status).toBe(200);
    expect(embedding.data.data[0].embedding).toEqual([0.1, 0.2, 0.3]);
    expect(openai.requests).toHaveLength(1);
    expect(openai.requests[0].url).toBe('/v1/embeddings');
    expect(openai.requests[0].body).toEqual({ model: 'embed-model', input: 'hello world' });
    expect(anthropic.requests).toHaveLength(1);

    const embedLog = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(embedLog).toMatchObject({
      endpoint: 'embeddings',
      model: 'multi-model',
      providerName: 'OpenAI-like',
      statusCode: 200,
      success: true,
      promptTokens: 3,
      completionTokens: 0,
      totalTokens: 3,
    });

    // Anthropic-only models reject embeddings without calling the upstream.
    const unsupported = await app.v1('POST', '/embeddings', { key, body: { model: 'claude-only', input: 'x' } });
    expect(unsupported.status).toBe(400);
    expect(unsupported.data.error.code).toBe('unsupported_endpoint');
    expect(anthropic.requests).toHaveLength(1);
    const unsupportedLog = (await app.admin('GET', '/logs?limit=1')).data.items[0];
    expect(unsupportedLog).toMatchObject({ endpoint: 'embeddings', statusCode: 400, success: false, attempts: 0 });

    expect((await app.v1('POST', '/embeddings', { key, body: { model: 'multi-model' } })).status).toBe(400);
  });

  it('paginates and filters logs, and aggregates stats', async () => {
    const { app, mock } = await setup();
    let counter = 0;
    const upstreamA = await mock((req, res) => {
      counter += 1;
      if (req.body?.model === 'fail-please' || counter === 2) {
        sendJson(res, 500, { error: { message: 'synthetic failure' } });
      } else {
        sendJson(res, 200, chatCompletion('ok', { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }));
      }
    });
    const upstreamB = await mock((_req, res) => sendJson(res, 200, chatCompletion('backup', { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 })));
    await app.login();
    const pA = await app.createProvider({ name: 'Primary', type: 'openai', baseUrl: `${upstreamA.url}/v1`, apiKey: 'k' });
    const pB = await app.createProvider({ name: 'Secondary', type: 'openai', baseUrl: `${upstreamB.url}/v1`, apiKey: 'k' });
    const model = await app.createModel({ name: 'stats-model' });
    await app.addRoute(model.id, { providerId: pA.id, upstreamModel: 'up-a', priority: 1 });
    await app.addRoute(model.id, { providerId: pB.id, upstreamModel: 'up-b', priority: 2 });
    const failModel = await app.createModel({ name: 'fail-model' });
    await app.addRoute(failModel.id, { providerId: pA.id, upstreamModel: 'fail-please', priority: 1 });
    const { key } = await app.createKey({ name: 'stats-key' });
    const messages = [{ role: 'user', content: 'hi' }];

    // 1: success on primary, 2: primary 500 -> fails over to secondary, 3: success on primary, 4: fail-model fails everywhere? (only one route => 502)
    const r1 = await app.v1('POST', '/chat/completions', { key, body: { model: 'stats-model', messages } });
    const r2 = await app.v1('POST', '/chat/completions', { key, body: { model: 'stats-model', messages } });
    const r3 = await app.v1('POST', '/chat/completions', { key, body: { model: 'stats-model', messages } });
    const r4 = await app.v1('POST', '/chat/completions', { key, body: { model: 'fail-model', messages } });
    expect(r1.status).toBe(200);
    expect(r2.data.choices[0].message.content).toBe('backup');
    expect(r3.status).toBe(200);
    expect(r4.status).toBe(502);

    // log order (newest first): r4 error, r3 Primary, r2 Secondary, r1 Primary
    const page1 = await app.admin('GET', '/logs?limit=2');
    expect(page1.status).toBe(200);
    expect(page1.data.items).toHaveLength(2);
    expect(page1.data.items[0]).toMatchObject({ model: 'fail-model', success: false, statusCode: 502 });
    expect(page1.data.items[1]).toMatchObject({ model: 'stats-model', providerName: 'Primary', success: true });
    expect(page1.data.nextCursor).toEqual(expect.any(String));
    const page2 = await app.admin('GET', `/logs?limit=2&cursor=${page1.data.nextCursor}`);
    expect(page2.data.items).toHaveLength(2);
    expect(page2.data.items[0]).toMatchObject({ providerName: 'Secondary', attempts: 2, success: true });
    expect(page2.data.items[1]).toMatchObject({ providerName: 'Primary', attempts: 1 });
    expect(page2.data.nextCursor).toBeNull();
    expect(new Set([...page1.data.items, ...page2.data.items].map((l: any) => l.id)).size).toBe(4);

    const errors = await app.admin('GET', '/logs?status=error');
    expect(errors.data.items.map((l: any) => l.model)).toEqual(['fail-model']);
    const byModel = await app.admin('GET', '/logs?model=stats-model');
    expect(byModel.data.items).toHaveLength(3);
    const byProvider = await app.admin('GET', `/logs?providerId=${pB.id}`);
    expect(byProvider.data.items).toHaveLength(1);
    expect(byProvider.data.items[0].providerName).toBe('Secondary');
    const search = await app.admin('GET', '/logs?q=Secondary');
    expect(search.data.items).toHaveLength(1);
    const none = await app.admin('GET', '/logs?q=no-such-term');
    expect(none.data.items).toEqual([]);

    const stats = await app.admin('GET', '/stats?range=24h');
    expect(stats.status).toBe(200);
    expect(stats.data.range).toBe('24h');
    expect(stats.data.totals).toMatchObject({ requests: 4, successes: 3, errors: 1, totalTokens: 19, promptTokens: 14, completionTokens: 5 });
    expect(stats.data.totals.successRate).toBeCloseTo(0.75, 5);
    expect(stats.data.series).toHaveLength(24);
    expect(stats.data.series.reduce((sum: number, point: any) => sum + point.requests, 0)).toBe(4);
    expect(stats.data.series.reduce((sum: number, point: any) => sum + point.errors, 0)).toBe(1);
    expect(stats.data.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ model: 'stats-model', requests: 3, errors: 0 }),
        expect.objectContaining({ model: 'fail-model', requests: 1, errors: 1 }),
      ]),
    );
    expect(stats.data.providers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ providerName: 'Primary', requests: 3, errors: 1 }),
        expect.objectContaining({ providerName: 'Secondary', requests: 1, errors: 0 }),
      ]),
    );
    expect(stats.data.counts).toMatchObject({ providers: 2, enabledProviders: 2, models: 2, enabledModels: 2, routes: 3, apiKeys: 1, enabledApiKeys: 1 });
    const stats7d = await app.admin('GET', '/stats?range=7d');
    expect(stats7d.data.series).toHaveLength(7);
    expect((await app.admin('GET', '/stats?range=bogus')).data.range).toBe('24h');
  });
});
