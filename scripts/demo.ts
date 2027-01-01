/**
 * Prism Gateway 演示脚本（npm run demo）
 *
 * 启动两个本地 Mock 上游（OpenAI 兼容 + Anthropic 原生）和一个使用临时数据目录的网关，
 * 自动完成：登录管理台 → 创建供应商 → 创建模型与线路 → 创建 API 密钥 → 调用 /v1 接口，
 * 并演示一次主线路 503 时自动故障转移到备用线路的过程。
 *
 * 演示结束后网关会继续运行，方便打开管理台查看；按 Ctrl+C 停止并清理临时数据。
 * 传入 --once 或设置 DEMO_ONCE=1 可在演示完成后直接退出（用于自动化验证）。
 */
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';

const ONCE = process.argv.includes('--once') || process.env.DEMO_ONCE === '1';
const OPENAI_KEY = 'demo-openai-key';
const ANTHROPIC_KEY = 'demo-anthropic-key';

const c = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  violet: '\x1b[38;5;141m',
  cyan: '\x1b[38;5;80m',
  green: '\x1b[38;5;78m',
  red: '\x1b[38;5;203m',
  amber: '\x1b[38;5;221m',
};

function section(title: string): void {
  console.log(`\n${c.violet}${c.bold}▍${title}${c.reset}`);
}

function info(message: string): void {
  console.log(`  ${c.dim}·${c.reset} ${message}`);
}

function ok(message: string): void {
  console.log(`  ${c.green}✓${c.reset} ${message}`);
}

function fail(message: string): never {
  console.error(`\n  ${c.red}✗ ${message}${c.reset}\n`);
  process.exitCode = 1;
  throw new Error(message);
}

// ---------------------------------------------------------------------------
// Minimal HTTP helpers
// ---------------------------------------------------------------------------

async function readJsonBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function sseChunk(event: string | null, data: unknown): string {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return `${event ? `event: ${event}\n` : ''}data: ${payload}\n\n`;
}

async function listen(server: http.Server, port: number, host: string): Promise<number> {
  server.listen(port, host);
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

// ---------------------------------------------------------------------------
// Mock upstream: OpenAI compatible
// ---------------------------------------------------------------------------

interface MockUpstream {
  url: string;
  failChat: boolean;
  close: () => Promise<void>;
}

interface OpenAIMock extends MockUpstream {
  rateLimit: boolean;
  readonly bizChatCount: number;
}

function isProbePayload(body: any): boolean {
  return Boolean(
    body &&
      Array.isArray(body.messages) &&
      body.messages.length === 1 &&
      body.messages[0]?.content === 'ping',
  );
}

async function startOpenAIMock(): Promise<OpenAIMock> {
  const state = { failChat: false, rateLimit: false, bizChatCount: 0 };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    if (url.pathname === '/v1/models' && req.method === 'GET') {
      if (req.headers.authorization !== `Bearer ${OPENAI_KEY}`) {
        sendJson(res, 401, { error: { message: 'Invalid API key', type: 'invalid_request_error' } });
        return;
      }
      sendJson(res, 200, {
        object: 'list',
        data: [
          { id: 'mock-gpt', object: 'model', owned_by: 'mock-openai' },
          { id: 'mock-embed', object: 'model', owned_by: 'mock-openai' },
        ],
      });
      return;
    }

    if (req.method !== 'POST') {
      sendJson(res, 404, { error: { message: 'Not found' } });
      return;
    }

    const body = await readJsonBody(req);
    if (req.headers.authorization !== `Bearer ${OPENAI_KEY}`) {
      sendJson(res, 401, { error: { message: 'Invalid API key', type: 'invalid_request_error' } });
      return;
    }

    if (url.pathname === '/v1/embeddings') {
      const input = Array.isArray(body.input) ? body.input.join(' ') : String(body.input ?? '');
      const tokens = Math.max(1, Math.ceil(input.length / 4));
      const embedding = Array.from({ length: 8 }, (_, index) => Number((Math.sin(input.length + index) * 0.5).toFixed(4)));
      sendJson(res, 200, {
        object: 'list',
        data: [{ object: 'embedding', index: 0, embedding }],
        model: body.model ?? 'mock-embed',
        usage: { prompt_tokens: tokens, total_tokens: tokens },
      });
      return;
    }

    if (url.pathname === '/v1/chat/completions') {
      if (!isProbePayload(body)) state.bizChatCount += 1;
      if (state.rateLimit) {
        sendJson(res, 429, {
          error: { message: 'Mock account rate limit exceeded (演示限流)', type: 'rate_limit_error' },
        });
        return;
      }
      if (state.failChat) {
        sendJson(res, 503, {
          error: { message: 'Mock OpenAI upstream is temporarily unavailable', type: 'server_error', code: 'overloaded' },
        });
        return;
      }
      const messages: Array<{ role: string; content: unknown }> = Array.isArray(body.messages) ? body.messages : [];
      const lastUser = [...messages].reverse().find((message) => message.role === 'user');
      const promptText = typeof lastUser?.content === 'string' ? lastUser.content : '（空消息）';
      const model = typeof body.model === 'string' ? body.model : 'mock-gpt';
      const content = `你好！我是来自 ${c.cyan}OpenAI 兼容 Mock 上游${c.reset}的回复，已收到你的消息：「${promptText.slice(0, 60)}」。`;
      const usage = { prompt_tokens: Math.max(8, Math.ceil(promptText.length * 1.5)), completion_tokens: 26, total_tokens: 0 };
      usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;

      if (body.stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const id = `chatcmpl-mock-${Date.now()}`;
        const created = Math.floor(Date.now() / 1000);
        const base = { id, object: 'chat.completion.chunk', created, model };
        const pieces = content.match(/.{1,8}/gs) ?? [content];
        res.write(sseChunk(null, { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }));
        for (const piece of pieces) {
          res.write(sseChunk(null, { ...base, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] }));
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        res.write(sseChunk(null, { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
        res.write(
          sseChunk(null, {
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [],
            usage,
          }),
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      sendJson(res, 200, {
        id: `chatcmpl-mock-${Date.now()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage,
      });
      return;
    }

    sendJson(res, 404, { error: { message: 'Not found' } });
  });

  const port = await listen(server, 0, '127.0.0.1');
  return {
    url: `http://127.0.0.1:${port}`,
    get failChat() {
      return state.failChat;
    },
    set failChat(value: boolean) {
      state.failChat = value;
    },
    get rateLimit() {
      return state.rateLimit;
    },
    set rateLimit(value: boolean) {
      state.rateLimit = value;
    },
    get bizChatCount() {
      return state.bizChatCount;
    },
    close: () => closeServer(server),
  };
}

// ---------------------------------------------------------------------------
// Mock upstream: Anthropic native
// ---------------------------------------------------------------------------

async function startAnthropicMock(): Promise<MockUpstream> {
  let failChat = false;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    const authorized =
      req.headers['x-api-key'] === ANTHROPIC_KEY && typeof req.headers['anthropic-version'] === 'string';

    if (url.pathname === '/v1/models' && req.method === 'GET') {
      if (!authorized) {
        sendJson(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'Invalid API key' } });
        return;
      }
      sendJson(res, 200, {
        data: [
          { id: 'mock-claude', type: 'model', display_name: 'Mock Claude' },
          { id: 'mock-claude-haiku', type: 'model', display_name: 'Mock Claude Haiku' },
        ],
        has_more: false,
        first_id: 'mock-claude',
        last_id: 'mock-claude-haiku',
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/messages') {
      const body = await readJsonBody(req);
      if (!authorized) {
        sendJson(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'Invalid API key' } });
        return;
      }
      if (failChat) {
        sendJson(res, 529, { type: 'error', error: { type: 'overloaded_error', message: 'Mock Anthropic overloaded' } });
        return;
      }
      const messages: Array<{ role: string; content: unknown }> = Array.isArray(body.messages) ? body.messages : [];
      const last = messages[messages.length - 1];
      let promptText = '';
      if (last && typeof last.content === 'string') promptText = last.content;
      else if (last && Array.isArray(last.content)) {
        promptText = last.content
          .map((block: any) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
          .join(' ');
      }
      const model = typeof body.model === 'string' ? body.model : 'mock-claude';
      const content = `你好！我是来自 ${c.amber}Anthropic 原生 Mock 上游${c.reset}的备用线路回复，已收到你的消息：「${promptText.slice(0, 60)}」。`;
      const inputTokens = Math.max(10, Math.ceil(promptText.length * 1.5));
      const outputTokens = 28;
      const id = `msg_mock_${Date.now()}`;

      if (body.stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(
          sseChunk('message_start', {
            type: 'message_start',
            message: {
              id,
              type: 'message',
              role: 'assistant',
              model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: inputTokens, output_tokens: 0 },
            },
          }),
        );
        res.write(sseChunk('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
        for (const piece of content.match(/.{1,6}/gs) ?? [content]) {
          res.write(sseChunk('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } }));
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        res.write(sseChunk('content_block_stop', { type: 'content_block_stop', index: 0 }));
        res.write(
          sseChunk('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: outputTokens },
          }),
        );
        res.write(sseChunk('message_stop', { type: 'message_stop' }));
        res.end();
        return;
      }

      sendJson(res, 200, {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: content }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: outputTokens },
      });
      return;
    }

    sendJson(res, 404, { type: 'error', error: { type: 'not_found_error', message: 'Not found' } });
  });

  const port = await listen(server, 0, '127.0.0.1');
  return {
    url: `http://127.0.0.1:${port}`,
    get failChat() {
      return failChat;
    },
    set failChat(value: boolean) {
      failChat = value;
    },
    close: () => closeServer(server),
  };
}

// ---------------------------------------------------------------------------
// Admin API client for the demo script
// ---------------------------------------------------------------------------

class AdminClient {
  cookie: string | null = null;

  constructor(private readonly baseUrl: string) {}

  async call(method: string, pathname: string, body?: unknown): Promise<any> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (this.cookie) headers.Cookie = this.cookie;
    const res = await fetch(`${this.baseUrl}/api/admin${pathname}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const first = setCookie.split(';')[0];
      this.cookie = first.endsWith('=') ? null : first;
    }
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      fail(`${method} ${pathname} 失败（HTTP ${res.status}）：${data?.error?.message ?? text.slice(0, 200)}`);
    }
    return data;
  }
}

async function v1Request(
  baseUrl: string,
  apiKey: string,
  pathname: string,
  body: unknown,
): Promise<{ status: number; text: string; json: any }> {
  const res = await fetch(`${baseUrl}/v1${pathname}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log(`\n${c.violet}${c.bold}  ◆ Prism Gateway 演示${c.reset}`);
  console.log(`  ${c.dim}两个本地 Mock 上游 + 临时数据目录的网关实例；不会动到你真实的 data 目录。${c.reset}`);

  const openaiMock = await startOpenAIMock();
  const anthropicMock = await startAnthropicMock();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-demo-'));

  const preferredPort = Number.parseInt(process.env.DEMO_PORT ?? process.env.PORT ?? '8787', 10) || 8787;
  const instance = createApp({
    dataDir,
    port: preferredPort,
    host: '127.0.0.1',
    adminUsername: 'admin',
    adminPassword: 'admin123',
    encryptionKey: 'prism-demo-master-key',
    breakerThreshold: 3,
    breakerCooldownMs: 30_000,
    recoveryProbeInitialMs: 3_000,
    recoveryProbeMaxMs: 10_000,
    upstreamTimeoutMs: 20_000,
    maxLogs: 500,
    production: false,
  });
  const server = instance.app.createServer ? instance.app.createServer() : http.createServer(instance.app);

  let port: number;
  try {
    port = await listen(server, preferredPort, '127.0.0.1');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    console.log(`  ${c.amber}!${c.reset} 端口 ${preferredPort} 已被占用，演示网关改用随机端口。`);
    port = await listen(server, 0, '127.0.0.1');
  }
  const baseUrl = `http://127.0.0.1:${port}`;

  let cleanedUp = false;
  const cleanup = async (): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;
    await closeServer(server).catch(() => undefined);
    await Promise.allSettled([openaiMock.close(), anthropicMock.close()]);
    try {
      instance.close();
    } catch {
      // ignore
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  };

  const stopAndExit = (): void => {
    void cleanup().finally(() => process.exit(process.exitCode ?? 0));
  };
  process.once('SIGINT', stopAndExit);
  process.once('SIGTERM', stopAndExit);

  try {
    // -----------------------------------------------------------------------
    // 1. 登录管理台
    // -----------------------------------------------------------------------
    section('1. 登录管理台');
    const admin = new AdminClient(baseUrl);
    const me = await admin.call('POST', '/auth/login', { username: 'admin', password: 'admin123' });
    ok(`已使用默认管理员账号登录：${me.username}（usingDefaultPassword = ${me.usingDefaultPassword}）`);

    // -----------------------------------------------------------------------
    // 2. 创建供应商
    // -----------------------------------------------------------------------
    section('2. 添加供应商');
    const openaiProvider = await admin.call('POST', '/providers', {
      name: 'Mock OpenAI 兼容上游',
      type: 'openai',
      baseUrl: `${openaiMock.url}/v1`,
      apiKey: OPENAI_KEY,
      timeoutMs: 15_000,
    });
    ok(`已创建「${openaiProvider.name}」 → ${openaiProvider.baseUrl}，密钥提示 ${openaiProvider.apiKeyHint}`);
    const anthropicProvider = await admin.call('POST', '/providers', {
      name: 'Mock Anthropic 上游',
      type: 'anthropic',
      baseUrl: anthropicMock.url,
      apiKey: ANTHROPIC_KEY,
      timeoutMs: 15_000,
    });
    ok(`已创建「${anthropicProvider.name}」 → ${anthropicProvider.baseUrl}，密钥提示 ${anthropicProvider.apiKeyHint}`);

    const testOpenAI = await admin.call('POST', `/providers/${openaiProvider.id}/test`);
    const testAnthropic = await admin.call('POST', `/providers/${anthropicProvider.id}/test`);
    ok(`连接测试：OpenAI 兼容 Mock ${testOpenAI.ok ? '通过' : '失败'}（发现 ${testOpenAI.modelCount} 个模型，${testOpenAI.latencyMs}ms）`);
    ok(`连接测试：Anthropic Mock ${testAnthropic.ok ? '通过' : '失败'}（发现 ${testAnthropic.modelCount} 个模型，${testAnthropic.latencyMs}ms）`);

    // -----------------------------------------------------------------------
    // 3. 创建模型与线路
    // -----------------------------------------------------------------------
    section('3. 创建模型与线路');
    const chatModel = await admin.call('POST', '/models', {
      name: 'demo-chat',
      displayName: '演示对话模型',
      description: '主线路走 OpenAI 兼容 Mock，失败时自动切换到 Anthropic 备用线路。',
      strategy: 'priority',
    });
    await admin.call('POST', `/models/${chatModel.id}/routes`, {
      providerId: openaiProvider.id,
      upstreamModel: 'mock-gpt',
      priority: 1,
      weight: 1,
    });
    await admin.call('POST', `/models/${chatModel.id}/routes`, {
      providerId: anthropicProvider.id,
      upstreamModel: 'mock-claude',
      priority: 2,
      weight: 1,
    });
    ok('模型 demo-chat：优先级 1 → OpenAI 兼容 Mock / mock-gpt；优先级 2 → Anthropic Mock / mock-claude');

    const embedModel = await admin.call('POST', '/models', {
      name: 'demo-embed',
      displayName: '演示向量模型',
      strategy: 'priority',
    });
    await admin.call('POST', `/models/${embedModel.id}/routes`, {
      providerId: openaiProvider.id,
      upstreamModel: 'mock-embed',
      priority: 1,
      weight: 1,
    });
    ok('模型 demo-embed：OpenAI 兼容 Mock / mock-embed');

    // -----------------------------------------------------------------------
    // 4. 创建 API 密钥
    // -----------------------------------------------------------------------
    section('4. 创建 API 密钥');
    const createdKey = await admin.call('POST', '/api-keys', {
      name: '演示密钥',
      allowedModels: ['demo-chat', 'demo-embed'],
      expiresInDays: 7,
    });
    const apiKey: string = createdKey.key;
    ok(`已生成密钥 ${createdKey.item.keyPrefix}…（完整密钥只在创建时返回一次）`);

    // -----------------------------------------------------------------------
    // 5. 调用 /v1 接口
    // -----------------------------------------------------------------------
    section('5. 通过 OpenAI 兼容接口调用');
    const modelsRes = await fetch(`${baseUrl}/v1/models`, { headers: { Authorization: `Bearer ${apiKey}` } });
    const modelsJson: any = await modelsRes.json();
    ok(`GET /v1/models → ${modelsJson.data.map((item: any) => item.id).join('、')}`);

    const chat = await v1Request(baseUrl, apiKey, '/chat/completions', {
      model: 'demo-chat',
      messages: [{ role: 'user', content: '你好，Prism Gateway！' }],
    });
    if (chat.status !== 200) fail(`非流式对话失败：HTTP ${chat.status} ${chat.text.slice(0, 200)}`);
    info(`非流式对话（model=demo-chat，tokens=${chat.json.usage.total_tokens}）：`);
    console.log(`    ${stripAnsi(chat.json.choices[0].message.content)}`);

    const stream = await v1Request(baseUrl, apiKey, '/chat/completions', {
      model: 'demo-chat',
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: '请用一句话介绍流式输出。' }],
    });
    if (stream.status !== 200) fail(`流式对话失败：HTTP ${stream.status} ${stream.text.slice(0, 200)}`);
    let streamed = '';
    let sawDone = false;
    let streamUsage: any = null;
    for (const line of stream.text.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      const payload = line.slice(6).trim();
      if (payload === '[DONE]') {
        sawDone = true;
        continue;
      }
      try {
        const chunk = JSON.parse(payload);
        const delta = chunk.choices?.[0]?.delta?.content;
        if (typeof delta === 'string') streamed += delta;
        if (chunk.usage) streamUsage = chunk.usage;
      } catch {
        // ignore non-JSON lines
      }
    }
    if (!sawDone || !streamed) fail('流式响应不完整（未收到内容或 [DONE]）。');
    info(`流式对话（收到 ${stream.text.split('data: ').length - 2} 个数据块，以 [DONE] 结束${streamUsage ? `，tokens=${streamUsage.total_tokens}` : ''}）：`);
    console.log(`    ${stripAnsi(streamed)}`);

    const embeddings = await v1Request(baseUrl, apiKey, '/embeddings', {
      model: 'demo-embed',
      input: 'Prism Gateway 把多个模型供应商聚合在一个接口后面',
    });
    if (embeddings.status !== 200) fail(`Embeddings 失败：HTTP ${embeddings.status} ${embeddings.text.slice(0, 200)}`);
    const vector: number[] = embeddings.json.data[0].embedding;
    ok(`POST /v1/embeddings → 向量维度 ${vector.length}，tokens=${embeddings.json.usage.total_tokens}`);

    // -----------------------------------------------------------------------
    // 6. 故障转移演示
    // -----------------------------------------------------------------------
    section('6. 故障转移演示');
    openaiMock.failChat = true;
    info('已让主线路（OpenAI 兼容 Mock）对对话请求返回 HTTP 503 …');
    const failover = await v1Request(baseUrl, apiKey, '/chat/completions', {
      model: 'demo-chat',
      messages: [{ role: 'user', content: '主线路挂了吗？' }],
    });
    openaiMock.failChat = false;
    if (failover.status !== 200) fail(`故障转移失败：HTTP ${failover.status} ${failover.text.slice(0, 200)}`);
    const failoverContent = stripAnsi(failover.json.choices[0].message.content);
    if (!failoverContent.includes('Anthropic')) fail('故障转移后的响应不是来自备用 Anthropic 线路。');
    ok('客户端仍然收到 200，响应来自备用线路（Anthropic 原生 → OpenAI 格式转换）：');
    console.log(`    ${failoverContent}`);

    const logs = await admin.call('GET', '/logs?limit=6');
    info('最近的请求日志（GET /api/admin/logs）：');
    for (const log of [...logs.items].reverse()) {
      const provider = log.providerName ?? '—';
      const badge = log.success ? `${c.green}${log.statusCode}${c.reset}` : `${c.red}${log.statusCode}${c.reset}`;
      console.log(
        `    ${badge}  ${log.endpoint.padEnd(16)} ${log.model.padEnd(11)} → ${provider} / ${log.upstreamModel ?? '—'}  ${log.latencyMs}ms  尝试 ${log.attempts} 次${log.stream ? '  [流式]' : ''}`,
      );
    }

    const stats = await admin.call('GET', '/stats?range=24h');
    ok(
      `统计：共 ${stats.totals.requests} 次请求，成功 ${stats.totals.successes} 次，成功率 ${(stats.totals.successRate * 100).toFixed(1)}%，平均延迟 ${Math.round(stats.totals.avgLatencyMs)}ms`,
    );

    // -----------------------------------------------------------------------
    // 7. 账号降级与循环探活恢复演示
    // -----------------------------------------------------------------------
    section('7. 账号自动降级 + 循环探活恢复');
    info('开启主账号（OpenAI 兼容 Mock）的限流模式（HTTP 429）…');
    const bizBefore = openaiMock.bizChatCount;
    openaiMock.rateLimit = true;
    const duringLimit = await v1Request(baseUrl, apiKey, '/chat/completions', {
      model: 'demo-chat',
      messages: [{ role: 'user', content: '限流后请求去了哪里？' }],
    });
    openaiMock.rateLimit = true; // keep limit on until probes test it
    if (duringLimit.status !== 200) fail(`降级期间请求应转移到备用账号：HTTP ${duringLimit.status}`);

    const providersDuring = await admin.call('GET', '/providers');
    const openaiDuring = providersDuring.find((item: any) => item.id === openaiProvider.id);
    if (!openaiDuring?.degradation?.degraded) fail('429 后账号未进入降级保护状态。');
    ok('429 触发账号级降级：主账号已暂停调度，本次请求自动由备用 Anthropic 账号完成。');
    info(`降级原因：${openaiDuring.degradation.reason}`);
    info(`后台循环探活已启动（首次 3 秒后检测，未恢复按 3s → 6s → 10s 退避持续检测）。`);

    // Fire a couple of requests while still rate-limited to prove it is never scheduled.
    await v1Request(baseUrl, apiKey, '/chat/completions', {
      model: 'demo-chat',
      messages: [{ role: 'user', content: '再试一次，不应打到被降级账号' }],
    });
    ok(
      `降级期间又发起请求验证：业务流量打到降级账号的次数为 ${openaiMock.bizChatCount - bizBefore - 1} 次（0 表示完全不再调度它，只有探活请求会发给它）。`,
    );

    info('现在模拟限流恢复，关闭主账号的限流模式，等待后台探活自动发现…');
    openaiMock.rateLimit = false;
    let recoveredAuto = false;
    for (let i = 0; i < 24; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const list = await admin.call('GET', '/providers');
      const row = list.find((item: any) => item.id === openaiProvider.id);
      if (!row.degradation.degraded) {
        recoveredAuto = true;
        info(`探活记录：${row.degradation.lastProbeResult}（累计恢复 ${row.degradation.recoveryCount} 次）`);
        break;
      }
    }
    if (!recoveredAuto) fail('主账号在预期时间内未被循环探活自动恢复。');
    ok('后台探活确认恢复，主账号已被自动提回正常调度（熔断计数同步清零）！');

    const afterRecover = await v1Request(baseUrl, apiKey, '/chat/completions', {
      model: 'demo-chat',
      messages: [{ role: 'user', content: '主账号已经恢复了吗？' }],
    });
    if (afterRecover.status !== 200) fail('恢复后调用失败。');
    ok('恢复后的下一次请求重新优先命中主线路（OpenAI 兼容 Mock）：');
    console.log(`    ${stripAnsi(afterRecover.json.choices[0].message.content)}`);

    // -----------------------------------------------------------------------
    // 8. 保持运行以查看管理台
    // -----------------------------------------------------------------------
    section('演示完成');
    console.log(`  管理台      ${c.cyan}${baseUrl}${c.reset}`);
    console.log(`  管理员账号  ${c.bold}admin${c.reset} / 默认密码 ${c.bold}admin123${c.reset} ${c.dim}（登录后可在左下角修改）${c.reset}`);
    console.log(`  OpenAI API  ${baseUrl}/v1`);
    console.log(`  演示密钥    ${c.cyan}${apiKey}${c.reset} ${c.dim}（仅本次演示有效，保存在临时数据目录中）${c.reset}`);
    console.log('');
    console.log(`  ${c.dim}自己用 curl 试一下：${c.reset}`);
    console.log(
      `  ${c.dim}curl ${baseUrl}/v1/chat/completions \\\n    -H "Authorization: Bearer ${apiKey}" \\\n    -H "Content-Type: application/json" \\\n    -d '{"model":"demo-chat","messages":[{"role":"user","content":"你好"}]}'${c.reset}`,
    );

    if (ONCE) {
      ok('--once 模式：演示完成后退出并清理临时数据。');
      await cleanup();
      return;
    }

    console.log(`\n  ${c.dim}演示网关仍在运行（数据目录为临时目录，按 Ctrl+C 停止并清理）。${c.reset}\n`);
    await new Promise<void>((resolve) => {
      process.once('SIGINT', () => resolve());
      process.once('SIGTERM', () => resolve());
    });
    await cleanup();
  } catch (error) {
    await cleanup();
    if (process.exitCode !== 1) {
      console.error(`\n  ${c.red}✗ 演示失败：${error instanceof Error ? error.stack ?? error.message : String(error)}${c.reset}\n`);
      process.exitCode = 1;
    }
  }
}

void main();
