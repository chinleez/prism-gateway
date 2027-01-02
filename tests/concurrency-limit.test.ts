import { afterEach, describe, expect, it } from 'vitest';
import { sendJson, startMock, startTestApp } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await sleep(20);
  }
}

function chatBody(tag: string) {
  return {
    id: 'c_' + tag, object: 'chat.completion', created: 1, model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content: `from-${tag}` }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

describe('per-route concurrency limits (provider+upstream model)', () => {
  it('validates CRUD and defaults concurrencyLimit to 0 (unlimited)', async () => {
    const app = await startTestApp();
    cleanups.push(() => app.close());
    await app.login();
    const p = await app.createProvider({ name: 'P', type: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k' });
    const m = await app.admin('POST', '/models', { name: 'm-crud' });

    const rDefault = await app.admin('POST', `/models/${m.data.id}/routes`, { providerId: p.id, upstreamModel: 'u1' });
    expect(rDefault.status).toBe(201);
    expect(rDefault.data.concurrencyLimit).toBe(0);

    const rSet = await app.admin('POST', `/models/${m.data.id}/routes`, { providerId: p.id, upstreamModel: 'u2', concurrencyLimit: 3 });
    expect(rSet.data.concurrencyLimit).toBe(3);

    const rPatch = await app.admin('PATCH', `/routes/${rSet.data.id}`, { concurrencyLimit: 7 });
    expect(rPatch.data.concurrencyLimit).toBe(7);

    const rNeg = await app.admin('PATCH', `/routes/${rSet.data.id}`, { concurrencyLimit: -1 });
    expect(rNeg.status).toBe(400);
    const rFloat = await app.admin('PATCH', `/routes/${rSet.data.id}`, { concurrencyLimit: 1.5 });
    expect(rFloat.status).toBe(400);

    // Batch add supports concurrencyLimit
    const rb = await app.admin('POST', `/models/${m.data.id}/routes/batch`, {
      routes: [{ providerId: p.id, upstreamModel: 'u3', concurrencyLimit: 4 }],
    });
    expect(rb.status).toBe(201);
    const u3 = rb.data.model.routes.find((x: any) => x.upstreamModel === 'u3');
    expect(u3.concurrencyLimit).toBe(4);
  });

  it('spills over when route is at cap, returns 429 on all protocols when pool is full, never degrades accounts, and releases slots', async () => {
    let holdA = true;
    let holdB = true;
    const pendingA: Array<() => void> = [];
    const pendingB: Array<() => void> = [];

    const mockA = await startMock(async (req, res) => {
      const anthropicNative = req.url?.includes('/v1/messages');
      const respond = () => {
        if (anthropicNative) {
          sendJson(res, 200, { id: 'mA', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'from-A' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } });
        } else {
          sendJson(res, 200, chatBody('A'));
        }
      };
      if (holdA) pendingA.push(respond);
      else respond();
    });
    const mockB = await startMock((_req, res) => {
      const respond = () => sendJson(res, 200, chatBody('B'));
      if (holdB) pendingB.push(respond);
      else respond();
    });
    cleanups.push(async () => {
      // Flush any still-held responses so sockets close cleanly.
      for (const fn of pendingA.splice(0)) fn();
      for (const fn of pendingB.splice(0)) fn();
      await mockA.close();
      await mockB.close();
    });

    const app = await startTestApp();
    cleanups.push(() => app.close());
    await app.login();

    const pA = await app.createProvider({ name: 'ProvA', type: 'openai', baseUrl: mockA.url, apiKey: 'ka' });
    const pB = await app.createProvider({ name: 'ProvB', type: 'openai', baseUrl: mockB.url, apiKey: 'kb' });
    const m = await app.admin('POST', '/models', { name: 'm-conc', strategy: 'priority' });
    await app.admin('POST', `/models/${m.data.id}/routes`, { providerId: pA.id, upstreamModel: 'up-a', priority: 1, concurrencyLimit: 1 });
    await app.admin('POST', `/models/${m.data.id}/routes`, { providerId: pB.id, upstreamModel: 'up-b', priority: 2, concurrencyLimit: 1 });
    const { key } = await app.createKey({ name: 'k' });

    const postChat = () =>
      fetch(`${app.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'm-conc', messages: [{ role: 'user', content: 'hi' }] }),
      });

    // R1 occupies route A (limit 1).
    const r1Promise = postChat();
    await waitFor(() => pendingA.length === 1);
    expect(mockA.requests).toHaveLength(1);
    expect(mockB.requests).toHaveLength(0);

    // Verify live in-flight = 1 on route A.
    const modelsMid = (await app.admin('GET', '/models')).data;
    const poolMid = modelsMid.find((x: any) => x.id === m.data.id);
    const rADto = poolMid.routes.find((x: any) => x.upstreamModel === 'up-a');
    expect(rADto.inflight).toBe(1);
    expect(rADto.concurrencyLimit).toBe(1);

    // R2: route A full -> must spill over to route B even though B has lower priority.
    const r2Promise = postChat();
    await waitFor(() => pendingB.length === 1);
    expect(mockA.requests).toHaveLength(1); // A NOT hit again!
    expect(mockB.requests).toHaveLength(1);

    // Both A and B now at cap (1/1). Any further request must be rejected 429 locally without hitting upstream.
    const r3 = await postChat();
    expect(r3.status).toBe(429);
    expect(r3.headers.get('retry-after')).toBe('1');
    const r3Json = await r3.json();
    expect(r3Json.error.type).toBe('rate_limit_error');
    expect(r3Json.error.code).toBe('concurrency_limit_exceeded');
    expect(mockA.requests).toHaveLength(1);
    expect(mockB.requests).toHaveLength(1);

    // Anthropic /v1/messages format while full -> Anthropic error shape with rate_limit_error.
    const rMsg = await fetch(`${app.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'm-conc', max_tokens: 50, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(rMsg.status).toBe(429);
    const msgJson = await rMsg.json();
    expect(msgJson.type).toBe('error');
    expect(msgJson.error.type).toBe('rate_limit_error');

    // /v1/responses and /v1/images/generations while full -> 429.
    const rResp = await fetch(`${app.baseUrl}/v1/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'm-conc', input: 'hi' }),
    });
    expect(rResp.status).toBe(429);

    const rImg = await fetch(`${app.baseUrl}/v1/images/generations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'm-conc', prompt: 'cat' }),
    });
    expect(rImg.status).toBe(429);

    // Accounts were NOT degraded by local 429s.
    const providersDto = (await app.admin('GET', '/providers')).data;
    expect(providersDto.every((p: any) => !p.degradation.degraded)).toBe(true);

    // Release A's gate -> R1 completes, in-flight returns to 0, new requests can acquire A's slot again.
    holdA = false;
    pendingA.shift()!();
    const r1 = await r1Promise;
    expect(r1.status).toBe(200);
    expect((await r1.json()).choices[0].message.content).toBe('from-A');

    await waitFor(() => {
      // release B too so R2 finishes cleanly
      return true;
    });
    holdB = false;
    for (const fn of pendingB.splice(0)) fn();
    const r2 = await r2Promise;
    expect(r2.status).toBe(200);
    expect((await r2.json()).choices[0].message.content).toBe('from-B');

    await sleep(30);
    const modelsAfter = (await app.admin('GET', '/models')).data;
    const poolAfter = modelsAfter.find((x: any) => x.id === m.data.id);
    expect(poolAfter.routes.every((r: any) => r.inflight === 0)).toBe(true);

    // New request now succeeds on preferred route A (slot free).
    const r4 = await postChat();
    expect(r4.status).toBe(200);
    expect((await r4.json()).choices[0].message.content).toBe('from-A');

    // Log for local rejections records attempts = 0 and status 429.
    const logs = (await app.admin('GET', '/logs?limit=50')).data.items;
    const rejected = logs.filter((l: any) => l.statusCode === 429);
    expect(rejected.length).toBeGreaterThanOrEqual(4);
    expect(rejected.every((l: any) => l.attempts === 0)).toBe(true);
  });
});
