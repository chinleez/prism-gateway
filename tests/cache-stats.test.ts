import { afterEach, describe, expect, it } from 'vitest';
import { sendJson, sendSse, startMock, startTestApp } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe('cache token & cache hit rate statistics', () => {
  it('records OpenAI / DeepSeek / Anthropic cache usage and computes weighted hit rate excluding unreported requests', async () => {
    const openai = await startMock((req, res) => {
      const model = String(req.body?.model ?? '');
      if (model === 'up-nocache') {
        sendJson(res, 200, {
          id: 'c1', object: 'chat.completion', created: 1, model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 500, completion_tokens: 10, total_tokens: 510 },
        });
        return;
      }
      if (model === 'up-zerocache') {
        sendJson(res, 200, {
          id: 'c2', object: 'chat.completion', created: 1, model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 500, completion_tokens: 10, total_tokens: 510, prompt_tokens_details: { cached_tokens: 0 } },
        });
        return;
      }
      if (model === 'up-deepseek') {
        sendJson(res, 200, {
          id: 'c3', object: 'chat.completion', created: 1, model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_cache_hit_tokens: 300, prompt_cache_miss_tokens: 100, completion_tokens: 10, total_tokens: 410 },
        });
        return;
      }
      sendJson(res, 200, {
        id: 'c0', object: 'chat.completion', created: 1, model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020, prompt_tokens_details: { cached_tokens: 800 } },
      });
    });
    cleanups.push(() => openai.close());

    const anthropic = await startMock((req, res) => {
      if (req.body?.stream) {
        const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
        sendSse(res, [
          ev('message_start', { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'claude-x', content: [], usage: { input_tokens: 50, cache_read_input_tokens: 120, cache_creation_input_tokens: 30, output_tokens: 1 } } }),
          ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
          ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } }),
          ev('content_block_stop', { type: 'content_block_stop', index: 0 }),
          ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }),
          ev('message_stop', { type: 'message_stop' }),
        ]);
        return;
      }
      sendJson(res, 200, {
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-x',
        content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn',
        usage: { input_tokens: 200, cache_read_input_tokens: 150, cache_creation_input_tokens: 50, output_tokens: 12 },
      });
    });
    cleanups.push(() => anthropic.close());

    const app = await startTestApp();
    cleanups.push(() => app.close());
    await app.login();

    const pOpenai = await app.createProvider({ name: 'OpenAI-Cache', type: 'openai', baseUrl: openai.url, apiKey: 'sk-o' });
    const pAnth = await app.createProvider({ name: 'Anth-Cache', type: 'anthropic', baseUrl: anthropic.url, apiKey: 'sk-a' });

    const bind = async (name: string, providerId: string, upstreamModel: string) => {
      const m = await app.admin('POST', '/models', { name });
      await app.admin('POST', `/models/${m.data.id}/routes`, { providerId, upstreamModel });
      return name;
    };

    const mNormal = await bind('m-normal', pOpenai.id, 'up-openai');
    const mNoCache = await bind('m-nocache', pOpenai.id, 'up-nocache');
    const mZero = await bind('m-zero', pOpenai.id, 'up-zerocache');
    const mDs = await bind('m-ds', pOpenai.id, 'up-deepseek');
    const mAnt = await bind('m-ant', pAnth.id, 'claude-x');

    const { key } = await app.createKey({ name: 'cache-key' });

    // 1. OpenAI upstream with cached_tokens: 800 / 1000
    const r1 = await app.v1('POST', '/chat/completions', { key, body: { model: mNormal, messages: [{ role: 'user', content: 'hi' }] } });
    expect(r1.status).toBe(200);
    expect(r1.data.usage.prompt_tokens_details.cached_tokens).toBe(800);

    // 2. OpenAI upstream without cache fields (must NOT dilute hit rate denominator)
    await app.v1('POST', '/chat/completions', { key, body: { model: mNoCache, messages: [{ role: 'user', content: 'hi' }] } });

    // 3. OpenAI upstream explicit cached_tokens: 0 (DOES count in denominator)
    await app.v1('POST', '/chat/completions', { key, body: { model: mZero, messages: [{ role: 'user', content: 'hi' }] } });

    // 4. DeepSeek-style prompt_cache_hit_tokens / miss_tokens
    await app.v1('POST', '/chat/completions', { key, body: { model: mDs, messages: [{ role: 'user', content: 'hi' }] } });

    // 5. Anthropic non-stream via OpenAI endpoint: prompt = 200 + 50 + 150 = 400, cached = 150, write = 50
    const rAntChat = await app.v1('POST', '/chat/completions', { key, body: { model: mAnt, messages: [{ role: 'user', content: 'hi' }] } });
    expect(rAntChat.status).toBe(200);
    expect(rAntChat.data.usage.prompt_tokens).toBe(400);
    expect(rAntChat.data.usage.prompt_tokens_details.cached_tokens).toBe(150);
    expect(rAntChat.data.usage.prompt_tokens_details.cache_write_tokens).toBe(50);

    // 6. Anthropic native /v1/messages non-stream
    const rMsg = await app.v1('POST', '/messages', {
      key,
      headers: { 'anthropic-version': '2023-06-01' },
      body: { model: mAnt, max_tokens: 50, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(rMsg.status).toBe(200);
    expect(rMsg.data.usage.cache_read_input_tokens).toBe(150);

    // 7. Anthropic stream via /v1/chat/completions: cached=120, prompt = 50+30+120 = 200
    const rStream = await fetch(`${app.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: mAnt, stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(rStream.status).toBe(200);
    const sseText = await rStream.text();
    expect(sseText).toContain('"cached_tokens":120');

    const statsRes = await app.admin('GET', '/stats?range=24h');
    expect(statsRes.status).toBe(200);
    const t = statsRes.data.totals;
    // cached sum = 800 (r1) + 0 (r3) + 300 (r4) + 150 (r5) + 150 (r6) + 120 (r7) = 1520
    expect(t.cachedTokens).toBe(1520);
    // cache_write sum = 50 (r5) + 50 (r6) + 30 (r7) = 130
    expect(t.cacheWriteTokens).toBe(130);
    // eligible prompt sum = 1000 (r1) + 500 (r3, explicit 0) + 400 (r4) + 400 (r5) + 400 (r6) + 200 (r7) = 2900
    // r2 (no cache reported, prompt 500) excluded from denominator!
    expect(t.cacheMeasuredRequests).toBe(6);
    expect(t.cacheHitRate).toBeCloseTo(1520 / 2900, 6);

    // Per-model stats
    const byModel = Object.fromEntries(statsRes.data.models.map((m: any) => [m.model, m]));
    expect(byModel[mNormal].cacheHitRate).toBeCloseTo(0.8, 6);
    expect(byModel[mNormal].cachedTokens).toBe(800);
    expect(byModel[mNoCache].cacheHitRate).toBeNull();
    expect(byModel[mZero].cacheHitRate).toBe(0);
    expect(byModel[mDs].cachedTokens).toBe(300);
    expect(byModel[mDs].cacheHitRate).toBeCloseTo(300 / 400, 6);
    expect(byModel[mAnt].cachedTokens).toBe(150 + 150 + 120);

    // Per-provider stats (range-scoped) & provider DTO 24h fields
    const provStatOpenAI = statsRes.data.providers.find((p: any) => p.providerId === pOpenai.id);
    // OpenAI provider: cached = 800+0+300 = 1100; eligible = 1000+500+400 = 1900
    expect(provStatOpenAI.cachedTokens).toBe(1100);
    expect(provStatOpenAI.cacheHitRate).toBeCloseTo(1100 / 1900, 6);

    const providers = (await app.admin('GET', '/providers')).data;
    const pAntDto = providers.find((p: any) => p.id === pAnth.id);
    expect(pAntDto.cachedTokens24h).toBe(420);
    expect(pAntDto.cacheWriteTokens24h).toBe(130);
    // Anthropic provider eligible prompt = 400 + 400 + 200 = 1000
    expect(pAntDto.cacheHitRate24h).toBeCloseTo(420 / 1000, 6);

    // Request logs list & detail DTO
    const logs = (await app.admin('GET', '/logs?limit=50')).data;
    const items = Array.isArray(logs) ? logs : logs.items ?? logs.logs;
    const log1 = items.find((l: any) => l.model === mNormal);
    expect(log1.cachedTokens).toBe(800);
    expect(log1.cacheHitRate).toBeCloseTo(0.8, 6);
    const logNoCache = items.find((l: any) => l.model === mNoCache);
    expect(logNoCache.cachedTokens).toBeNull();
    expect(logNoCache.cacheHitRate).toBeNull();
    const logAnt = items.find((l: any) => l.model === mAnt && !l.stream);
    expect(logAnt.cachedTokens).toBe(150);
    expect(logAnt.cacheWriteTokens).toBe(50);

    // Direct DB column check (plaintext columns present)
    const dbRow = app.instance.store.get<{ cached_tokens: number; cache_write_tokens: number }>(
      'SELECT cached_tokens, cache_write_tokens FROM request_logs WHERE model = ? ORDER BY id LIMIT 1',
      mDs,
    );
    expect(dbRow).toMatchObject({ cached_tokens: 300 });
  });
});
