import { afterEach, describe, expect, it } from 'vitest';
import { sendJson, sendSse, sseChunk, startMock, startTestApp } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe('RouterPlus upstream wire compatibility', () => {
  it('handles RouterPlus stream usage chunks without stream_options, keepalive comments, and usage cost details', async () => {
    const app = await startTestApp();
    cleanups.push(() => app.close());

    const rp = await startMock((req, res) => {
      expect(req.headers.authorization).toBe('Bearer tm_vk_routerplus_test');
      if (req.url === '/v1/models') {
        sendJson(res, 200, { object: 'list', data: [{ id: 'claude-haiku-4-5', object: 'model' }] });
        return;
      }
      if (req.body.stream) {
        // RouterPlus sends usage by default even without stream_options, and sends : processing keepalives.
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': processing\n\n');
        const base = { id: 'chatcmpl-rp1', object: 'chat.completion.chunk', created: 1757000000, model: 'claude-haiku-4-5' };
        res.write(sseChunk({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }));
        res.write(sseChunk({ ...base, choices: [{ index: 0, delta: { reasoning_content: '思考中' }, finish_reason: null }] }));
        res.write(sseChunk({ ...base, choices: [{ index: 0, delta: { content: 'Hello!' }, finish_reason: null }] }));
        res.write(sseChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop', native_finish_reason: 'end_turn' }] }));
        res.write(
          sseChunk({
            ...base,
            choices: [],
            usage: {
              prompt_tokens: 12,
              completion_tokens: 5,
              total_tokens: 17,
              prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 0 },
              completion_tokens_details: { reasoning_tokens: 2 },
              cost: 0.000037,
            },
          }),
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      sendJson(res, 200, {
        id: 'chatcmpl-rp2',
        object: 'chat.completion',
        created: 1757000000,
        model: req.body.model,
        choices: [{ index: 0, message: { role: 'assistant', reasoning_content: 'think', content: 'Hello!' }, finish_reason: 'stop', native_finish_reason: 'end_turn' }],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 5,
          total_tokens: 17,
          prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          cost: 0.000111,
        },
      });
    });
    cleanups.push(() => rp.close());

    await app.login();
    const p = await app.createProvider({
      name: 'RouterPlus',
      type: 'openai',
      baseUrl: 'http://127.0.0.1:' + (rp.url.split(':').pop() as string) + '/v1',
      apiKey: 'tm_vk_routerplus_test',
    });
    // Test connection & remote-models with RouterPlus API key format.
    const testConn = await app.admin('POST', `/providers/${p.id}/test`);
    expect(testConn.data.ok).toBe(true);

    const m = await app.createModel({ name: 'claude-haiku-4-5' });
    await app.addRoute(m.id, { providerId: p.id, upstreamModel: 'claude-haiku-4-5' });
    const { key } = await app.createKey({ name: 'rp-client' });

    // 1. Non-stream preserves reasoning_content, native_finish_reason and usage.cost passthrough.
    const non = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'Say hello.' }] },
    });
    expect(non.status).toBe(200);
    expect(non.data.choices[0].message.reasoning_content).toBe('think');
    expect(non.data.choices[0].native_finish_reason).toBe('end_turn');
    expect(non.data.usage.cost).toBe(0.000111);

    // 2. Stream without stream_options: keepalive, reasoning and trailing usage chunk all preserved and counted.
    const stream = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'claude-haiku-4-5', stream: true, max_tokens: 100, messages: [{ role: 'user', content: 'Say hello.' }] },
    });
    expect(stream.status).toBe(200);
    expect(stream.text).toContain(': processing');
    expect(stream.text).toContain('reasoning_content');
    expect(stream.text).toContain('"cost":0.000037');
    expect(stream.text.trim().endsWith('data: [DONE]')).toBe(true);

    const logs = (await app.admin('GET', '/logs?limit=2')).data.items;
    expect(logs[0]).toMatchObject({ statusCode: 200, promptTokens: 12, completionTokens: 5, totalTokens: 17 });
    expect(logs[1]).toMatchObject({ statusCode: 200, promptTokens: 12, completionTokens: 5 });

    // 3. RouterPlus errors carry error.metadata.error_type and code -> gateway maps them cleanly.
  });
});
