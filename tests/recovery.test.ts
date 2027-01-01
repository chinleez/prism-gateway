import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';
import {
  chatCompletion,
  sendJson,
  sleep,
  startMock,
  startTestApp,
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

async function setup(overrides: Parameters<typeof startTestApp>[0] = {}) {
  const app = await startTestApp({
    recoveryProbeInitialMs: 60_000,
    recoveryProbeMaxMs: 120_000,
    ...overrides,
  });
  cleanups.push(() => app.close());
  const mocks: MockUpstream[] = [];
  return {
    app,
    mock: async (handler: Parameters<typeof startMock>[0]) => {
      const upstream = await startMock(handler);
      mocks.push(upstream);
      cleanups.push(() => upstream.close());
      return upstream;
    },
  };
}

async function bootstrap(app: TestApp) {
  await app.login();
  return app.createKey({ name: 'tester' });
}

function userRequest(model: string, text = 'real-user-question') {
  return { model, messages: [{ role: 'user', content: text }] };
}

function isProbeBody(body: any): boolean {
  return Boolean(
    body &&
      Array.isArray(body.messages) &&
      body.messages.length === 1 &&
      body.messages[0]?.content === 'ping',
  );
}

describe('account auto-degradation and loop recovery', () => {
  it('degrades an account on 429, fails over to other accounts, and NEVER schedules the degraded account until recovery', async () => {
    const { app, mock } = await setup({ accountRateLimitThreshold: 1 });
    const bad = await mock((_req, res) =>
      sendJson(res, 429, { error: { message: 'quota exceeded', type: 'rate_limit_error' } }),
    );
    const good = await mock((_req, res) => sendJson(res, 200, chatCompletion('from-backup')));
    await bootstrap(app);
    const pBad = await app.createProvider({ name: 'Limited', type: 'openai', baseUrl: `${bad.url}/v1`, apiKey: 'k1' });
    const pGood = await app.createProvider({ name: 'Healthy', type: 'openai', baseUrl: `${good.url}/v1`, apiKey: 'k2' });
    const model = await app.createModel({ name: 'multi-account' });
    await app.addRoute(model.id, { providerId: pBad.id, upstreamModel: 'up-a', priority: 1 });
    await app.addRoute(model.id, { providerId: pGood.id, upstreamModel: 'up-b', priority: 2 });
    const { key } = await app.createKey({ name: 'tester' });

    // First call hits A (429 -> degraded) and fails over to B.
    const first = await app.v1('POST', '/chat/completions', { key, body: userRequest('multi-account') });
    expect(first.status).toBe(200);
    expect(first.data.choices[0].message.content).toBe('from-backup');
    expect(bad.requests).toHaveLength(1);

    // Subsequent calls must NEVER touch A again, not even after its old 150ms route cooldown passes.
    await sleep(250);
    for (let i = 0; i < 3; i++) {
      const res = await app.v1('POST', '/chat/completions', { key, body: userRequest('multi-account') });
      expect(res.status).toBe(200);
      expect(res.data.choices[0].message.content).toBe('from-backup');
      expect(res.data.choices[0].message.content).not.toBe('from-backup-not-called');
    }
    expect(bad.requests).toHaveLength(1);

    // Providers DTO exposes structured degradation state with next probe time.
    const providers = (await app.admin('GET', '/providers')).data;
    const degradedP = providers.find((p: any) => p.id === pBad.id);
    expect(degradedP.degradation).toMatchObject({ degraded: true, kind: 'rate_limit', probeFailures: 0 });
    expect(degradedP.degradation.reason).toContain('429');
    expect(degradedP.degradation.nextProbeAt).toEqual(expect.any(String));
    expect(providers.find((p: any) => p.id === pGood.id).degradation.degraded).toBe(false);

    // Routes DTO marks routes of a degraded provider so they are not counted as routable.
    const models = (await app.admin('GET', '/models')).data;
    const routeA = models[0].routes.find((r: any) => r.providerId === pBad.id);
    expect(routeA.providerDegraded).toBe(true);

    // Network failures degrade an account only after `breakerThreshold` (3) consecutive failures.
    // A is degraded so it must not be retried even while B keeps failing network requests.
    await good.close();
    for (let i = 1; i <= 2; i++) {
      const netRes = await app.v1('POST', '/chat/completions', { key, body: userRequest('multi-account') });
      expect(netRes.status).toBe(502);
      expect(netRes.data.error.message).toContain('已尝试 1 条');
      expect(bad.requests).toHaveLength(1);
    }
    const third = await app.v1('POST', '/chat/completions', { key, body: userRequest('multi-account') });
    expect(third.status).toBe(502); // 3rd failure degrades B at the end of this request

    const pListAfterB = (await app.admin('GET', '/providers')).data;
    expect(pListAfterB.find((p: any) => p.id === pGood.id).degradation.degraded).toBe(true);

    // Now BOTH accounts are degraded: gateway refuses with a clear 503 without calling either one.
    const res = await app.v1('POST', '/chat/completions', { key, body: userRequest('multi-account') });
    expect(res.status).toBe(503);
    expect(res.data.error.code).toBe('no_available_route');
    expect(res.data.error.message).toContain('降级保护');
    expect(bad.requests).toHaveLength(1);
    // Model with no non-degraded candidates at all:
    const modelOnlyBad = await app.createModel({ name: 'only-bad' });
    await app.addRoute(modelOnlyBad.id, { providerId: pBad.id, upstreamModel: 'up-a', priority: 1 });
    const onlyBadRes = await app.v1('POST', '/chat/completions', { key, body: userRequest('only-bad') });
    expect(onlyBadRes.status).toBe(503);
    expect(onlyBadRes.data.error.message).toContain('循环探活');
    expect(bad.requests).toHaveLength(1);
  });

  it('loops probes with backoff, ignores /models-style false positives, and promotes the account once chat stops returning 429', async () => {
    const { app, mock } = await setup({
      accountRateLimitThreshold: 1,
      recoveryProbeInitialMs: 120,
      recoveryProbeMaxMs: 500,
    });
    let upstreamHealthy = false;
    const flaky = await mock((req, res) => {
      // Even when limited, /models stays 200 — recovery must rely on real generation probes.
      if (req.url?.startsWith('/v1/models')) {
        sendJson(res, 200, { object: 'list', data: [{ id: 'm1' }] });
        return;
      }
      if (!upstreamHealthy) {
        sendJson(res, 429, { error: { message: 'still rate limited', type: 'rate_limit_error' } });
      } else {
        sendJson(res, 200, chatCompletion(isProbeBody(req.body) ? 'probe-ok' : 'primary-recovered'));
      }
    });
    const backup = await mock((_req, res) => sendJson(res, 200, chatCompletion('from-backup')));
    await bootstrap(app);
    const pFlaky = await app.createProvider({ name: 'Flaky', type: 'openai', baseUrl: `${flaky.url}/v1`, apiKey: 'k' });
    const pBackup = await app.createProvider({ name: 'Backup', type: 'openai', baseUrl: `${backup.url}/v1`, apiKey: 'k' });
    const model = await app.createModel({ name: 'probe-loop-model' });
    await app.addRoute(model.id, { providerId: pFlaky.id, upstreamModel: 'flaky-upstream', priority: 1 });
    await app.addRoute(model.id, { providerId: pBackup.id, upstreamModel: 'backup-upstream', priority: 2 });
    const { key } = await app.createKey({ name: 'tester' });

    await app.v1('POST', '/chat/completions', { key, body: userRequest('probe-loop-model') });
    expect(flaky.requests).toHaveLength(1); // 1 business request, now degraded

    // Wait through at least two failed probes (~120ms + ~240ms).
    await sleep(600);
    const providersDuring = (await app.admin('GET', '/providers')).data;
    const degradedInfo = providersDuring.find((p: any) => p.id === pFlaky.id).degradation;
    expect(degradedInfo.degraded).toBe(true);
    expect(degradedInfo.probeFailures).toBeGreaterThanOrEqual(2);
    expect(degradedInfo.lastProbeResult).toContain('限流');
    expect(flaky.requests.length).toBeGreaterThanOrEqual(3); // business + failed probes

    // No real user traffic was sent to the flaky account after degradation.
    const businessHits = flaky.requests.filter((r) => !isProbeBody(r.body)).length;
    expect(businessHits).toBe(1);

    // Now upstream recovers: background probe should promote it back without any admin action.
    upstreamHealthy = true;
    let recovered = false;
    for (let i = 0; i < 25; i++) {
      await sleep(120);
      const list = (await app.admin('GET', '/providers')).data;
      const row = list.find((p: any) => p.id === pFlaky.id);
      if (!row.degradation.degraded) {
        recovered = true;
        expect(row.degradation.recoveryCount).toBe(1);
        expect(row.degradation.lastRecoveredAt).toEqual(expect.any(String));
        break;
      }
    }
    expect(recovered).toBe(true);

    // Routing immediately prefers the recovered priority-1 route again, with reset breaker state.
    const res = await app.v1('POST', '/chat/completions', { key, body: userRequest('probe-loop-model') });
    expect(res.status).toBe(200);
    expect(res.data.choices[0].message.content).toBe('primary-recovered');
  });

  it('keeps probing forever and never schedules a permanently broken account', async () => {
    const { app, mock } = await setup({
      accountRateLimitThreshold: 1,
      breakerThreshold: 2,
      recoveryProbeInitialMs: 80,
      recoveryProbeMaxMs: 160,
    });
    const broken = await mock((_req, res) =>
      sendJson(res, 429, { error: { message: 'permanent quota exhaustion', type: 'rate_limit_error' } }),
    );
    const healthy = await mock((_req, res) => sendJson(res, 200, chatCompletion('only-backup')));
    await bootstrap(app);
    const pBroken = await app.createProvider({ name: 'PermanentlyBroken', type: 'openai', baseUrl: `${broken.url}/v1`, apiKey: 'k' });
    await app.createProvider({ name: 'AlwaysHealthy', type: 'openai', baseUrl: `${healthy.url}/v1`, apiKey: 'k' });
    const model = await app.createModel({ name: 'perma-model' });
    await app.addRoute(model.id, { providerId: pBroken.id, upstreamModel: 'up1', priority: 1 });
    const pHealthyRow = (await app.admin('GET', '/providers')).data.find((p: any) => p.name === 'AlwaysHealthy');
    await app.addRoute(model.id, { providerId: pHealthyRow.id, upstreamModel: 'up2', priority: 2 });
    const { key } = await app.createKey({ name: 'tester' });

    await app.v1('POST', '/chat/completions', { key, body: userRequest('perma-model') });
    expect(broken.requests).toHaveLength(1);

    // Let several probe rounds run (> 1s, covering capped backoff multiple times).
    await sleep(1100);
    const after = (await app.admin('GET', '/providers')).data.find((p: any) => p.id === pBroken.id).degradation;
    expect(after.degraded).toBe(true);
    expect(after.probeFailures).toBeGreaterThanOrEqual(5);
    expect(after.lastProbeResult).toContain('仍未恢复');

    // Business traffic never touches the broken account (only the initial failure), all served by healthy backup.
    for (let i = 0; i < 3; i++) {
      const res = await app.v1('POST', '/chat/completions', { key, body: userRequest('perma-model') });
      expect(res.status).toBe(200);
      expect(res.data.choices[0].message.content).toBe('only-backup');
    }
    expect(broken.requests.filter((r) => !isProbeBody(r.body))).toHaveLength(1);
    expect(broken.requests.length).toBeGreaterThan(after.probeFailures);
  });

  it('degrades on 401 auth failures, probes via /models without burning generation tokens, and restores once valid', async () => {
    const { app, mock } = await setup({ accountAuthThreshold: 1, recoveryProbeInitialMs: 120, recoveryProbeMaxMs: 400 });
    let acceptConfiguredKey = false;
    const upstream = await mock((req, res) => {
      if (req.url?.startsWith('/v1/models')) {
        if (!acceptConfiguredKey) sendJson(res, 401, { error: { message: 'invalid key' } });
        else sendJson(res, 200, { object: 'list', data: [{ id: 'up' }] });
        return;
      }
      if (!acceptConfiguredKey) {
        sendJson(res, 401, { error: { message: 'invalid key' } });
        return;
      }
      sendJson(res, 200, chatCompletion('authed-reply'));
    });
    await app.login();
    const p = await app.createProvider({ name: 'AuthAccount', type: 'openai', baseUrl: `${upstream.url}/v1`, apiKey: 'configured-key' });
    const model = await app.createModel({ name: 'auth-model' });
    await app.addRoute(model.id, { providerId: p.id, upstreamModel: 'up', priority: 1 });
    const { key } = await app.createKey({ name: 'k' });

    await app.v1('POST', '/chat/completions', { key, body: userRequest('auth-model') });
    const info = (await app.admin('GET', '/providers')).data[0].degradation;
    expect(info.degraded).toBe(true);
    expect(info.kind).toBe('auth');
    expect(upstream.requests.filter((r) => r.method === 'POST')).toHaveLength(1);

    // Upstream accepts the configured key again; background /models probes pass without chat calls.
    acceptConfiguredKey = true;
    let recovered = false;
    for (let i = 0; i < 25; i++) {
      await sleep(100);
      const row = (await app.admin('GET', '/providers')).data[0];
      if (!row.degradation.degraded) {
        recovered = true;
        break;
      }
    }
    expect(recovered).toBe(true);
    expect(upstream.requests.filter((r) => r.method === 'GET' && r.url?.startsWith('/v1/models')).length).toBeGreaterThanOrEqual(1);
    expect(upstream.requests.filter((r) => r.method === 'POST')).toHaveLength(1); // no extra chat requests sent to probe!

    const res = await app.v1('POST', '/chat/completions', { key, body: userRequest('auth-model') });
    expect(res.status).toBe(200);
    expect(res.data.choices[0].message.content).toBe('authed-reply');
  });

  it('clears degradation automatically when rotating API keys', async () => {
    const { app, mock } = await setup({ accountAuthThreshold: 1, recoveryProbeInitialMs: 60_000 });
    const upstream = await mock((req, res) => {
      if (req.headers.authorization !== 'Bearer new-key') {
        sendJson(res, 401, { error: { message: 'bad key' } });
        return;
      }
      sendJson(res, 200, chatCompletion('rotated-ok'));
    });
    await app.login();
    const p = await app.createProvider({ name: 'Rotator', type: 'openai', baseUrl: `${upstream.url}/v1`, apiKey: 'old-key' });
    const model = await app.createModel({ name: 'rotate-model' });
    await app.addRoute(model.id, { providerId: p.id, upstreamModel: 'up' });
    const { key } = await app.createKey({ name: 'k' });

    await app.v1('POST', '/chat/completions', { key, body: userRequest('rotate-model') });
    expect((await app.admin('GET', '/providers')).data[0].degradation.degraded).toBe(true);

    await app.admin('PATCH', `/providers/${p.id}`, { apiKey: 'new-key' });
    expect((await app.admin('GET', '/providers')).data[0].degradation.degraded).toBe(false);
    const res = await app.v1('POST', '/chat/completions', { key, body: userRequest('rotate-model') });
    expect(res.data.choices[0].message.content).toBe('rotated-ok');
  });

  it('supports manual probe endpoint, manual recover/degrade, and keeps degradation persisted across restarts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-recovery-persist-'));
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));

    let ok = false;
    const upstream = await startMock((_req, res) => {
      if (ok) sendJson(res, 200, chatCompletion('persisted-ok'));
      else sendJson(res, 429, { error: { message: 'limited', type: 'rate_limit_error' } });
    });
    cleanups.push(() => upstream.close());

    const config = {
      dataDir: dir,
      adminUsername: 'admin',
      adminPassword: 'admin123',
      encryptionKey: 'persist-key',
      recoveryProbeInitialMs: 5_000,
      recoveryProbeMaxMs: 20_000,
    };
    const instance1 = createApp(config);
    const server1 = instance1.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server1.once('listening', () => resolve()));
    const base1 = `http://127.0.0.1:${(server1.address() as any).port}`;

    const call = async (base: string, method: string, pathname: string, body?: unknown, cookie?: string) => {
      const res = await fetch(`${base}${pathname}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { res, text: await res.text(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
    };

    const login1 = await call(base1, 'POST', '/api/admin/auth/login', { username: 'admin', password: 'admin123' });
    const cookie1 = login1.cookie!;
    const pRes = await call(base1, 'POST', '/api/admin/providers', {
      name: 'PersistProvider',
      type: 'openai',
      baseUrl: `${upstream.url}/v1`,
      apiKey: 'k',
    }, cookie1);
    const provider = JSON.parse(pRes.text);
    await call(base1, 'POST', '/api/admin/models', { name: 'persist-model' }, cookie1);
    const modelsRes = await call(base1, 'GET', '/api/admin/models', undefined, cookie1);
    const model = JSON.parse(modelsRes.text)[0];
    await call(base1, 'POST', `/api/admin/models/${model.id}/routes`, { providerId: provider.id, upstreamModel: 'u1' }, cookie1);
    const keysRes = await call(base1, 'POST', '/api/admin/api-keys', { name: 'k2' }, cookie1);
    const apiKey = JSON.parse(keysRes.text).key;

    await fetch(`${base1}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(userRequest('persist-model')),
    });

    await new Promise<void>((resolve) => server1.close(() => resolve()));
    instance1.close();

    // Restart against the same SQLite data dir.
    const instance2 = createApp(config);
    const server2 = instance2.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server2.once('listening', () => resolve()));
    const base2 = `http://127.0.0.1:${(server2.address() as any).port}`;
    cleanups.push(async () => {
      instance2.close();
      await new Promise<void>((resolve) => server2.close(() => resolve()));
    });

    const login2 = await call(base2, 'POST', '/api/admin/auth/login', { username: 'admin', password: 'admin123' });
    const cookie2 = login2.cookie!;
    const providersRes = await call(base2, 'GET', '/api/admin/providers', undefined, cookie2);
    const restartedProvider = JSON.parse(providersRes.text)[0];
    expect(restartedProvider.degradation.degraded).toBe(true);
    expect(restartedProvider.degradation.kind).toBe('rate_limit');

    // While broken, manual probe reports not recovered and keeps it degraded (does not reset next probe into the past).
    const probeFail = await call(base2, 'POST', `/api/admin/providers/${provider.id}/probe`, undefined, cookie2);
    const probeFailBody = JSON.parse(probeFail.text);
    expect(probeFailBody.ok).toBe(false);
    expect(probeFailBody.recovered).toBe(false);
    expect(probeFailBody.provider.degradation.degraded).toBe(true);

    // Once upstream recovers, a manual probe immediately promotes it.
    ok = true;
    const probeOk = await call(base2, 'POST', `/api/admin/providers/${provider.id}/probe`, undefined, cookie2);
    const probeOkBody = JSON.parse(probeOk.text);
    expect(probeOkBody.ok).toBe(true);
    expect(probeOkBody.recovered).toBe(true);
    expect(probeOkBody.provider.degradation.degraded).toBe(false);

    // Manual recover endpoint works on an already degraded account.
    await call(base2, 'POST', `/api/admin/providers/${provider.id}/degrade`, undefined, cookie2);
    const rec = await call(base2, 'POST', `/api/admin/providers/${provider.id}/recover`, undefined, cookie2);
    expect(JSON.parse(rec.text).degradation.degraded).toBe(false);
  });
});
