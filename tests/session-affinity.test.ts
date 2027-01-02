import { afterEach, describe, expect, it } from 'vitest';
import {
  SessionAffinityStore,
  applySessionAffinity,
  orderCandidates,
  type RouteCandidate,
} from '../server/gateway/router.js';
import { deriveSessionKey } from '../server/gateway/session-headers.js';
import { sendJson, startMock, startTestApp, type TestApp } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const chatOk = (label: string) => ({
  id: `c-${label}`,
  object: 'chat.completion',
  created: 1,
  model: 'm',
  choices: [{ index: 0, message: { role: 'assistant', content: `from-${label}` }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});

const anthOk = (label: string) => ({
  id: `m-${label}`,
  type: 'message',
  role: 'assistant',
  model: 'claude-x',
  content: [{ type: 'text', text: `from-${label}` }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 10, output_tokens: 5 },
});

describe('sticky routing unit helpers', () => {
  it('derives a stable session key only from explicit conversation identities (headers, prompt_cache_key, previous_response_id, metadata.user_id, user)', () => {
    expect(deriveSessionKey({ model: 'm', messages: [] }, { 'session-id': 'abc' }, 'k')).toBe('h:abc');
    expect(deriveSessionKey({ model: 'm', messages: [], prompt_cache_key: 'pc-1' }, {}, 'k')).toBe('k:pc-1');
    expect(deriveSessionKey({ model: 'm', input: 'hi', previous_response_id: 'resp_1' }, {}, 'k')).toBe('r:resp_1');
    expect(deriveSessionKey({ model: 'm', messages: [], metadata: { user_id: 'user-7' } }, {}, 'k')).toBe('u:user-7');
    expect(deriveSessionKey({ model: 'm', messages: [], user: 'u-2' }, {}, 'k')).toBe('u:u-2');
    // Anonymous requests (no explicit session identity) never get affinity, even with identical prompts.
    expect(deriveSessionKey({ model: 'm', messages: [{ role: 'user', content: 'same first message' }] }, {}, 'k')).toBeNull();
    expect(deriveSessionKey({}, {})).toBeNull();
  });

  it('applySessionAffinity promotes only an eligible healthy sticky route and leaves order otherwise untouched', () => {
    const candidate = (id: string, cooling = false) =>
      ({ route: { id }, coolingDown: cooling, cooldownUntil: 0 }) as unknown as RouteCandidate;
    const list = [candidate('A'), candidate('B'), candidate('C')];
    expect(applySessionAffinity(list, null).map((c) => c.route.id)).toEqual(['A', 'B', 'C']);
    expect(applySessionAffinity(list, 'B').map((c) => c.route.id)).toEqual(['B', 'A', 'C']);
    expect(applySessionAffinity(list, 'A').map((c) => c.route.id)).toEqual(['A', 'B', 'C']);
    // Missing sticky route => unchanged order.
    expect(applySessionAffinity(list, 'GONE').map((c) => c.route.id)).toEqual(['A', 'B', 'C']);
    // Cooling-down sticky route is not promoted.
    const withCooling = [candidate('A'), candidate('B', true), candidate('C')];
    expect(applySessionAffinity(withCooling, 'B').map((c) => c.route.id)).toEqual(['A', 'B', 'C']);
  });

  it('SessionAffinityStore expires entries after TTL and stays bounded', () => {
    const store = new SessionAffinityStore(100);
    store.set('k1', 'r1', 1_000);
    expect(store.get('k1', 1_050)).toBe('r1');
    expect(store.get('k1', 1_200)).toBeNull();
    for (let i = 0; i < 25_000; i++) store.set(`key-${i}`, 'r', 1_000);
    expect(store.get('key-24999', 1_000)).toBe('r');
  });
});

describe('sticky routing end-to-end', () => {
  async function setupPool(strategy: 'round_robin' | 'least_inflight' | 'weighted', count = 3) {
    const hits: Record<string, number> = {};
    const mocks = [];
    for (const label of ['A', 'B', 'C'].slice(0, count)) {
      hits[label] = 0;
      mocks.push(
        await startMock((_req, res) => {
          hits[label] += 1;
          sendJson(res, 200, chatOk(label));
        }),
      );
    }
    cleanups.push(...mocks.map((m) => () => m.close()));
    const app: TestApp = await startTestApp({ breakerCooldownMs: 150 });
    cleanups.push(() => app.close());
    await app.login();
    const providers = [];
    for (let i = 0; i < count; i++) {
      providers.push(
        await app.createProvider({
          name: `STICKY-${'ABC'[i]}`,
          type: 'openai',
          baseUrl: `${mocks[i].url}/v1`,
          apiKey: `k${i}`,
        }),
      );
    }
    const model = await app.createModel({ name: 'sticky-model', balanceMode: strategy });
    for (let i = 0; i < count; i++) {
      await app.addRoute(model.id, { providerId: providers[i].id, upstreamModel: `up-${'i' + i}`, priority: i + 1, weight: 1 });
    }
    const { key } = await app.createKey({ name: 'k' });
    return { app, hits, providers, model, key };
  }

  it('round-robin model: same session sticks to one account while different sessions still spread out', async () => {
    const { app, hits, key, model } = await setupPool('round_robin');
    const call = (content: string, session?: string) =>
      app.v1('POST', '/chat/completions', {
        key,
        headers: session ? { 'session-id': session } : {},
        body: { model: 'sticky-model', messages: [{ role: 'user', content }] },
      });

    // A 5-request conversation with the same session header should all land on ONE account even in round-robin mode.
    const first = await call('session-one', 'conv-one');
    const label = first.data.choices[0].message.content.replace('from-', '');
    for (let i = 0; i < 4; i++) {
      const r = await call(`turn-${i}`, 'conv-one');
      expect(r.data.choices[0].message.content).toBe(`from-${label}`);
    }
    expect(hits[label]).toBe(5);

    // Different sessions (and anonymous requests without session ids) still rotate across accounts.
    for (let i = 0; i < 6; i++) await call(`other-conversation-${i}`, `conv-other-${i}`);
    for (let i = 0; i < 6; i++) await call('anonymous-same-prompt');
    const used = Object.values(hits).filter((n) => n > 0).length;
    expect(used).toBe(3);

    // Disable the sticky account's route via the admin API: the same conversation must fall back to other accounts.
    const stickyLabel = label;
    const modelDto = (await app.admin('GET', '/models')).data.find((item: any) => item.id === model.id);
    const route = modelDto.routes.find((r: any) => r.providerName === `STICKY-${stickyLabel}`);
    expect(route).toBeTruthy();
    await app.admin('PATCH', `/routes/${route.id}`, { enabled: false });
    const afterDisable = await call('session-one', 'conv-one');
    expect(afterDisable.data.choices[0].message.content).not.toBe(`from-${stickyLabel}`);
    // Re-enable: affinity entry was dropped on route edit, so the conversation simply follows normal balancing again.
    await app.admin('PATCH', `/routes/${route.id}`, { enabled: true });
  });

  it('sticky routing works with OpenAI and Anthropic clients, prompt_cache_key takes precedence, and falls back when sticky account is degraded', async () => {
    let failA = false;
    let aHits = 0;
    let bHits = 0;
    const mockA = await startMock((req, res) => {
      aHits += 1;
      if (failA) return sendJson(res, 503, { error: { message: 'overloaded' } });
      const isAnth = req.url?.includes('/messages');
      isAnth ? sendJson(res, 200, anthOk('A')) : sendJson(res, 200, chatOk('A'));
    });
    const mockB = await startMock((req, res) => {
      bHits += 1;
      sendJson(res, 200, req.url?.includes('/messages') ? anthOk('B') : chatOk('B'));
    });
    cleanups.push(() => mockA.close(), () => mockB.close());
    const app = await startTestApp({ breakerThreshold: 2, breakerCooldownMs: 600_000, recoveryProbeInitialMs: 600_000 });
    cleanups.push(() => app.close());
    await app.login();

    const pA = await app.createProvider({ name: '混-A', type: 'anthropic', baseUrl: mockA.url, apiKey: 'kA' });
    const pB = await app.createProvider({ name: '混-B', type: 'anthropic', baseUrl: mockB.url, apiKey: 'kB' });
    const model = await app.createModel({ name: 'claude-sticky', balanceMode: 'round_robin' });
    await app.addRoute(model.id, { providerId: pA.id, upstreamModel: 'claude-sonnet', priority: 1, weight: 1 });
    await app.addRoute(model.id, { providerId: pB.id, upstreamModel: 'claude-sonnet', priority: 2, weight: 1 });
    const { key } = await app.createKey({ name: 'k' });

    const anthCall = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
      app.v1('POST', '/messages?beta=true', { key, headers, body: { model: 'claude-sticky', max_tokens: 64, ...body } });

    // Anthropic client + same previous_response_id-like stable identity (session header) stays on the same account.
    const r1 = await anthCall({ messages: [{ role: 'user', content: 'hi' }] }, { 'session-id': 'conv-99' });
    const label = r1.data.content[0].text.replace('from-', '');
    for (let i = 0; i < 3; i++) {
      const r = await anthCall({ messages: [{ role: 'user', content: `turn ${i}` }] }, { 'session-id': 'conv-99' });
      expect(r.data.content[0].text).toBe(`from-${label}`);
    }

    // prompt_cache_key behaves like an explicit session identity (different key can pick another account via RR).
    const pcKey = 'cache-key-42';
    const p1 = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'claude-sticky', prompt_cache_key: pcKey, messages: [{ role: 'user', content: 'x' }] },
    });
    const pcLabel = p1.data.choices[0].message.content.replace('from-', '');
    for (let i = 0; i < 2; i++) {
      const r = await app.v1('POST', '/chat/completions', {
        key,
        body: { model: 'claude-sticky', prompt_cache_key: pcKey, messages: [{ role: 'user', content: `next ${i}` }] },
      });
      expect(r.data.choices[0].message.content).toBe(`from-${pcLabel}`);
    }

    // Fail whichever account is sticky for conv-200: request must fall back to the healthy account, and the
    // next request for that session must then stick to the new (healthy) route.
    const first = await anthCall({ messages: [{ role: 'user', content: 'failover first' }] }, { 'session-id': 'conv-200' });
    const stickyLabel = first.data.content[0].text.replace('from-', '');
    failA = stickyLabel === 'A';
    await anthCall({ messages: [{ role: 'user', content: 'failover 2' }] }, { 'session-id': 'conv-200' });
    // Once degraded, traffic for this session lands on the other account.
    failA = false;
    const rAfter = await anthCall({ messages: [{ role: 'user', content: 'failover 3' }] }, { 'session-id': 'conv-200' });
    expect(rAfter.data.content[0].text).toBe('from-B');
    expect(aHits).toBeGreaterThan(0);
    expect(bHits).toBeGreaterThan(0);
  });

  it('priority mode stays priority-first: a past failover to backup does not pin the session there after the primary recovers', async () => {
    let failA = true;
    let aHits = 0;
    let bHits = 0;
    const mockA = await startMock((_req, res) => {
      aHits += 1;
      if (failA) return sendJson(res, 503, { error: { message: 'down' } });
      sendJson(res, 200, chatOk('A'));
    });
    const mockB = await startMock((_req, res) => {
      bHits += 1;
      sendJson(res, 200, chatOk('B'));
    });
    cleanups.push(() => mockA.close(), () => mockB.close());
    const app = await startTestApp({ breakerThreshold: 2, breakerCooldownMs: 60 });
    cleanups.push(() => app.close());
    await app.login();
    const pA = await app.createProvider({ name: 'PRI-A', type: 'openai', baseUrl: `${mockA.url}/v1`, apiKey: 'kA' });
    const pB = await app.createProvider({ name: 'PRI-B', type: 'openai', baseUrl: `${mockB.url}/v1`, apiKey: 'kB' });
    const model = await app.createModel({ name: 'priority-model' }); // default strategy: priority
    await app.addRoute(model.id, { providerId: pA.id, upstreamModel: 'up-a', priority: 1, weight: 1 });
    await app.addRoute(model.id, { providerId: pB.id, upstreamModel: 'up-b', priority: 2, weight: 1 });
    const { key } = await app.createKey({ name: 'k' });

    const call = () =>
      app.v1('POST', '/chat/completions', {
        key,
        headers: { 'session-id': 'priority-conv' },
        body: { model: 'priority-model', messages: [{ role: 'user', content: 'priority conversation' }] },
      });
    // Request 1: A fails -> fails over to B.
    const r1 = await call();
    expect(r1.data.choices[0].message.content).toBe('from-B');
    expect(bHits).toBe(1);
    // A recovers after cooldown; the next request must go back to primary A (priority order untouched by affinity).
    failA = false;
    await new Promise((r) => setTimeout(r, 90));
    const r2 = await call();
    expect(r2.data.choices[0].message.content).toBe('from-A');
    expect(aHits).toBe(2);
  });

  it('least_inflight model: a running conversation sticks to one account even though new sessions spread by least load', async () => {
    const { app, hits, key } = await setupPool('least_inflight');
    const call = (content: string, session?: string) =>
      app.v1('POST', '/chat/completions', {
        key,
        headers: session ? { 'session-id': session } : {},
        body: { model: 'sticky-model', messages: [{ role: 'user', content }] },
      });

    // 24 fresh sessions -> least_inflight distributes them across all 3 accounts (tie-break is random, so use enough draws).
    for (let i = 0; i < 24; i++) await call(`fresh-${i}`, `fresh-session-${i}`);
    expect(Object.values(hits).every((n) => n > 0)).toBe(true);

    // One conversation of 5 turns stays on a single account.
    const before = { ...hits };
    const first = await call('one-long-conversation', 'long-session');
    const label = first.data.choices[0].message.content.replace('from-', '');
    for (let i = 0; i < 4; i++) {
      const r = await call(`turn ${i}`, 'long-session');
      expect(r.data.choices[0].message.content).toBe(`from-${label}`);
    }
    // Exactly one account received all 5 requests of this conversation.
    const deltas = Object.keys(hits).map((k) => hits[k] - before[k]);
    expect(deltas.sort((a, b) => b - a)).toEqual([5, 0, 0]);
  });
});
