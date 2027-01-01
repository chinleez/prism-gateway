import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createApp, type AppInstance } from '../server/app.js';

export interface JsonResult<T = any> {
  status: number;
  data: T;
  text: string;
  headers: Headers;
}

export async function startTestApp(overrides: Partial<AppInstance['config']> = {}): Promise<TestApp> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-gateway-test-'));
  const instance = createApp({
    dataDir,
    adminUsername: 'admin',
    adminPassword: 'admin123',
    encryptionKey: 'unit-test-master-key',
    breakerThreshold: 3,
    breakerCooldownMs: 150,
    recoveryProbeInitialMs: 60_000,
    recoveryProbeMaxMs: 120_000,
    upstreamTimeoutMs: 5000,
    maxLogs: 500,
    ...overrides,
  });
  const server = instance.app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  return new TestApp(instance, server, baseUrl, dataDir);
}

export class TestApp {
  cookie: string | null = null;

  constructor(
    readonly instance: AppInstance,
    private readonly server: http.Server,
    readonly baseUrl: string,
    private readonly dataDir: string,
  ) {}

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.instance.close();
    fs.rmSync(this.dataDir, { recursive: true, force: true });
  }

  async request(url: string, init: RequestInit = {}): Promise<{ res: Response; text: string }> {
    const res = await fetch(url, init);
    const text = await res.text();
    return { res, text };
  }

  async login(username = 'admin', password = 'admin123'): Promise<JsonResult> {
    const result = await this.admin('POST', '/auth/login', { username, password });
    if (result.status === 200) {
      const setCookie = result.headers.get('set-cookie');
      this.cookie = setCookie ? setCookie.split(';')[0] : null;
    }
    return result;
  }

  async admin(method: string, pathname: string, body?: unknown): Promise<JsonResult> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (this.cookie) headers.Cookie = this.cookie;
    const { res, text } = await this.request(`${this.baseUrl}/api/admin${pathname}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const first = setCookie.split(';')[0];
      this.cookie = first.endsWith('=') ? null : first;
    }
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, data, text, headers: res.headers };
  }

  async v1(method: string, pathname: string, init: { key?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<JsonResult> {
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    if (init.key) headers.Authorization = `Bearer ${init.key}`;
    const { res, text } = await this.request(`${this.baseUrl}/v1${pathname}`, {
      method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, data, text, headers: res.headers };
  }

  async createProvider(input: Record<string, unknown>): Promise<any> {
    const result = await this.admin('POST', '/providers', input);
    if (result.status !== 201) throw new Error(`createProvider failed: ${result.status} ${result.text}`);
    return result.data;
  }

  async createModel(input: Record<string, unknown>): Promise<any> {
    const result = await this.admin('POST', '/models', input);
    if (result.status !== 201) throw new Error(`createModel failed: ${result.status} ${result.text}`);
    return result.data;
  }

  async addRoute(modelId: string, input: Record<string, unknown>): Promise<any> {
    const result = await this.admin('POST', `/models/${modelId}/routes`, input);
    if (result.status !== 201) throw new Error(`addRoute failed: ${result.status} ${result.text}`);
    return result.data;
  }

  async createKey(input: Record<string, unknown>): Promise<{ key: string; item: any }> {
    const result = await this.admin('POST', '/api-keys', input);
    if (result.status !== 201) throw new Error(`createKey failed: ${result.status} ${result.text}`);
    return result.data;
  }
}

// ---------------------------------------------------------------------------
// Mock upstream server
// ---------------------------------------------------------------------------

export interface MockRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  rawBody: string;
  body: any;
  callIndex: number;
}

export type MockHandler = (req: MockRequest, res: http.ServerResponse) => void | Promise<void>;

export interface MockUpstream {
  url: string;
  requests: MockRequest[];
  close: () => Promise<void>;
}

export function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.writableEnded) return;
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(payload);
}

export function sendSse(
  res: http.ServerResponse,
  chunks: Array<string | { data: string; delayMs?: number; raw?: boolean }>,
  options: { status?: number; end?: boolean; delayMs?: number } = {},
): void {
  res.writeHead(options.status ?? 200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  let index = 0;
  const writeNext = () => {
    if (res.writableEnded || res.destroyed) return;
    if (index >= chunks.length) {
      if (options.end !== false) res.end();
      return;
    }
    const chunk = chunks[index++];
    const text = typeof chunk === 'string' ? chunk : chunk.data;
    res.write(text);
    const delay = (typeof chunk === 'string' ? undefined : chunk.delayMs) ?? options.delayMs ?? 0;
    if (delay > 0) setTimeout(writeNext, delay);
    else writeNext();
  };
  writeNext();
}

export function sseChunk(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

export async function startMock(handler: MockHandler): Promise<MockUpstream> {
  const requests: MockRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body: any = null;
      try {
        body = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        body = null;
      }
      const entry: MockRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        rawBody,
        body,
        callIndex: requests.length + 1,
      };
      requests.push(entry);
      Promise.resolve()
        .then(() => handler(entry, res))
        .catch((error) => {
          if (!res.headersSent) sendJson(res, 500, { error: { message: String(error) } });
          else if (!res.writableEnded) res.end();
        });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function chatCompletion(content: string, usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }): Record<string, unknown> {
  return {
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    created: 1_700_000_000,
    model: 'mock-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage,
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
