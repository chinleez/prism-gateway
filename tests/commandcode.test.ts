import { afterEach, describe, expect, it } from 'vitest';
import { applyUpstreamSessionHeaders } from '../server/gateway/session-headers.js';
import { sendJson, sendSse, startMock, startTestApp } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe('Command Code session header rules (unit)', () => {
  it('injects only on commandcode.ai session endpoints with stable per-conversation IDs', () => {
    const ccUrl = 'https://api.commandcode.ai/provider/v1/chat/completions';
    // Non-commandcode untouched.
    expect(applyUpstreamSessionHeaders('https://api.openai.com/v1/chat/completions', { accept: 'application/json' }, {}, undefined)).toEqual({
      accept: 'application/json',
    });
    // /models untouched.
    expect(applyUpstreamSessionHeaders('https://api.commandcode.ai/provider/v1/models', {}, null, undefined)['CommandCode-Session-Id']).toBeUndefined();

    // Codex session-id forwarded verbatim.
    const codex = applyUpstreamSessionHeaders(ccUrl, {}, {}, { 'session-id': 'codex-sess-123' });
    expect(codex['CommandCode-Session-Id']).toBe('codex-sess-123');

    // OpenCode x-session-id forwarded.
    const oc = applyUpstreamSessionHeaders(ccUrl, {}, {}, { 'x-session-id': 'oc-sess-9' });
    expect(oc['CommandCode-Session-Id']).toBe('oc-sess-9');

    // Non-ASCII session header sanitized into printable ASCII <=256.
    const nonAscii = applyUpstreamSessionHeaders(ccUrl, {}, {}, { 'session-id': '中文会话-id' })['CommandCode-Session-Id'];
    expect(nonAscii).toMatch(/^[\x20-\x7E]{1,256}$/);

    // No client header: same conversation across turns shares stable ID, different conversation gets different ID.
    const turn1 = { model: 'm', messages: [{ role: 'user', content: 'first prompt' }] };
    const turn2 = { model: 'm', messages: [{ role: 'user', content: 'first prompt' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'second prompt' }] };
    const id1 = applyUpstreamSessionHeaders(ccUrl, {}, turn1, undefined)['CommandCode-Session-Id'];
    const id2 = applyUpstreamSessionHeaders(ccUrl, {}, turn2, undefined)['CommandCode-Session-Id'];
    expect(id1).toBe(id2);
    const otherConv = applyUpstreamSessionHeaders(ccUrl, {}, { model: 'm', messages: [{ role: 'user', content: 'another opener' }] }, undefined)['CommandCode-Session-Id'];
    expect(otherConv).not.toBe(id1);

    // Explicit extraHeaders respected when client sends nothing; client header wins when present.
    const explicit = applyUpstreamSessionHeaders(ccUrl, { 'commandcode-session-id': 'explicit-fixed' }, turn1, undefined);
    expect(explicit['CommandCode-Session-Id']).toBe('explicit-fixed');
    const clientWins = applyUpstreamSessionHeaders(ccUrl, { 'commandcode-session-id': 'explicit-fixed' }, turn1, { 'session-id': 'from-client' });
    expect(clientWins['CommandCode-Session-Id']).toBe('from-client');
  });
});

describe('Command Code end-to-end gateway integration (simulated upstream)', () => {
  it('supports one OpenAI provider entry for all models: Claude /messages override, session header, responses bridge and streaming', async () => {
    // Simulator implementing Command Code rules strictly.
    const mock = await startMock((req, res) => {
      const url = req.url ?? '';
      const headers = req.headers;
      const sessionId = headers['commandcode-session-id'];
      const body = (req.body ?? {}) as Record<string, unknown>;

      if (req.method === 'GET' && url.startsWith('/provider/v1/models')) {
        sendJson(res, 200, {
          object: 'list',
          data: [
            { id: 'claude-sonnet-4-6', object: 'model', supported_endpoints: ['/messages'] },
            { id: 'gpt-6-sol', object: 'model', supported_endpoints: ['/chat/completions', '/responses'] },
            { id: 'chat-only-m', object: 'model', supported_endpoints: ['/chat/completions'] },
          ],
        });
        return;
      }

      if (url === '/provider/v1/chat/completions') {
        if (!sessionId) {
          sendJson(res, 400, { error: { message: 'Session ID required', type: 'invalid_request_error', code: 'session_id_required' } });
          return;
        }
        if (String(body.model).startsWith('claude')) {
          sendJson(res, 400, { error: { message: 'Claude models use /messages only (wrong endpoint)', type: 'invalid_request_error', code: 'invalid_request_error' } });
          return;
        }
        if (body.stream) {
          sendSse(res, [
            `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'stream-' + body.model }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 } })}\n\n`,
            'data: [DONE]\n\n',
          ]);
          return;
        }
        sendJson(res, 200, {
          id: 'c1', object: 'chat.completion', created: 1, model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: `oai:${body.model}` }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        });
        return;
      }

      if (url === '/provider/v1/responses') {
        if (!sessionId) {
          sendJson(res, 400, { error: { message: 'Session ID required', code: 'session_id_required' } });
          return;
        }
        // Simulate models that do NOT support /responses (chat-only or Claude).
        if (body.model !== 'gpt-6-sol') {
          sendJson(res, 400, { error: { message: 'Wrong endpoint for the model. Use /chat/completions or /messages instead', type: 'invalid_request_error', code: 'invalid_request_error' } });
          return;
        }
        sendJson(res, 200, {
          id: 'resp_1', object: 'response', created_at: 1, model: body.model, status: 'completed',
          output: [{ type: 'message', id: 'msg_1', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'native-responses-ok', annotations: [] }] }],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        });
        return;
      }

      if (url === '/provider/v1/messages') {
        if (!sessionId) {
          sendJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', code: 'session_id_required', message: 'session_id_required' } });
          return;
        }
        if (body.stream) {
          const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
          sendSse(res, [
            ev('message_start', { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: body.model, content: [], usage: { input_tokens: 20, output_tokens: 1 } } }),
            ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
            ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'claude-stream-ok' } }),
            ev('content_block_stop', { type: 'content_block_stop', index: 0 }),
            ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 6 } }),
            ev('message_stop', { type: 'message_stop' }),
          ]);
          return;
        }
        sendJson(res, 200, {
          id: 'msg_1', type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'text', text: `anthro:${body.model}` }], stop_reason: 'end_turn',
          usage: { input_tokens: 20, output_tokens: 8 },
        });
        return;
      }

      sendJson(res, 404, { error: { message: 'unexpected ' + url } });
    });
    cleanups.push(() => mock.close());

    const app = await startTestApp();
    cleanups.push(() => app.close());
    await app.login();

    // Route commandcode.ai requests through our simulator while preserving headers/body.
    const realFetch = globalThis.fetch.bind(globalThis);
    app.instance.upstreamHttp.fetch = (url, init) => {
      const rewritten = String(url).replace('https://api.commandcode.ai', mock.url);
      return realFetch(rewritten, init) as Promise<Response>;
    };

    const provider = await app.createProvider({
      name: 'CommandCode',
      type: 'openai',
      baseUrl: 'https://api.commandcode.ai/provider/v1',
      apiKey: 'cmd-key-123',
    });

    // Import without passing modelEndpoints -> backend auto-fetches supported_endpoints from simulator.
    const imp = await app.admin('POST', `/providers/${provider.id}/import-models`, {
      upstreamModels: ['claude-sonnet-4-6', 'gpt-6-sol', 'chat-only-m'],
    });
    expect(imp.status).toBe(200);
    expect(imp.data.counts.imported).toBe(3);

    const models = (await app.admin('GET', '/models')).data;
    const claudeModel = models.find((m: any) => m.name === 'claude-sonnet-4-6');
    const gptModel = models.find((m: any) => m.name === 'gpt-6-sol');
    expect(claudeModel.routes[0].upstreamFormat).toBe('anthropic');
    expect(gptModel.routes[0].upstreamFormat).toBe('openai');

    const { key } = await app.createKey({ name: 'gw-key' });

    // 1. OpenAI client calls Claude model -> automatically goes to /provider/v1/messages and converts back to OpenAI JSON.
    const rClaude = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'claude-sonnet-4-6', max_tokens: 100, messages: [{ role: 'user', content: 'say hi' }] },
    });
    expect(rClaude.status).toBe(200);
    expect(rClaude.data.choices[0].message.content).toBe('anthro:claude-sonnet-4-6');

    // 2. Multi-turn same conversation keeps same CommandCode-Session-Id on upstream.
    const claudeMsgsCalls1 = mock.requests.filter((r) => r.url === '/provider/v1/messages').length;
    await app.v1('POST', '/chat/completions', {
      key,
      body: {
        model: 'claude-sonnet-4-6', max_tokens: 100,
        messages: [{ role: 'user', content: 'say hi' }, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'again' }],
      },
    });
    const claudeMsgReqs = mock.requests.filter((r) => r.url === '/provider/v1/messages');
    expect(claudeMsgReqs.length).toBe(claudeMsgsCalls1 + 1);
    const sidA = claudeMsgReqs[0].headers['commandcode-session-id'];
    const sidB = claudeMsgReqs[1].headers['commandcode-session-id'];
    expect(typeof sidA).toBe('string');
    expect(sidA.length).toBeGreaterThan(0);
    expect(sidA).toBe(sidB);

    // 3. Streaming Claude via OpenAI chat -> SSE OpenAI chunks bridged from Anthropic /messages stream.
    const rStream = await fetch(`${app.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'stream now' }] }),
    });
    expect(rStream.status).toBe(200);
    const sseText = await rStream.text();
    expect(sseText).toContain('claude-stream-ok');
    expect(sseText).toContain('[DONE]');

    // 4. Codex /responses to chat-only model -> native /responses 400 wrong endpoint -> auto-bridge to /chat/completions -> 200 Responses JSON.
    const rResponses = await app.v1('POST', '/responses', {
      key,
      body: { model: 'chat-only-m', input: 'hello codex' },
    });
    expect(rResponses.status).toBe(200);
    expect(rResponses.data.object).toBe('response');
    expect(JSON.stringify(rResponses.data)).toContain('oai:chat-only-m');

    // And native /responses for gpt-6-sol (which supports /responses) works natively with session header.
    const rNativeResp = await app.v1('POST', '/responses', { key, body: { model: 'gpt-6-sol', input: 'hi' } });
    expect(rNativeResp.status).toBe(200);
    expect(JSON.stringify(rNativeResp.data)).toContain('native-responses-ok');
    const respCalls = mock.requests.filter((r) => r.url === '/provider/v1/responses');
    expect(respCalls.every((r) => typeof r.headers['commandcode-session-id'] === 'string')).toBe(true);

    // 4b. Anthropic /v1/messages client -> openai model via chat/completions, x-claude-code-session-id forwarded.
    const rClaudeClient = await fetch(`${app.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'x-claude-code-session-id': 'claude-sess-xyz', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6-sol', max_tokens: 50, messages: [{ role: 'user', content: 'hi from claude code' }] }),
    });
    expect(rClaudeClient.status).toBe(200);
    const ccBody = await rClaudeClient.json();
    expect(ccBody.type).toBe('message');
    const gptChatCalls = mock.requests.filter((r) => r.url === '/provider/v1/chat/completions' && (r.body as any)?.model === 'gpt-6-sol');
    expect(gptChatCalls.length).toBeGreaterThan(0);
    expect(gptChatCalls[gptChatCalls.length - 1].headers['commandcode-session-id']).toBe('claude-sess-xyz');

    // 5. Manual route protocol override via PATCH (e.g. force an openai-format model to anthropic or back).
    const gptRouteId = gptModel.routes[0].id;
    const patched = await app.admin('PATCH', `/routes/${gptRouteId}`, { upstreamFormat: 'anthropic' });
    expect(patched.status).toBe(200);
    expect(patched.data.upstreamFormat).toBe('anthropic');
    // Reset back to follow provider (null)
    const patchedNull = await app.admin('PATCH', `/routes/${gptRouteId}`, { upstreamFormat: null });
    expect(patchedNull.data.upstreamFormat).toBeNull();
  });
});
