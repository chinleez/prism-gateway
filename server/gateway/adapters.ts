import type { EndpointKind, ProviderRow, RouteRow } from '../db.js';
import type { SecretBox } from '../crypto.js';
import { HttpError, redactSecrets, truncate, type OpenAIErrorInfo } from '../http.js';
import { openAIToAnthropic } from './anthropic.js';

export interface ResolvedProvider {
  row: ProviderRow;
  apiKey: string;
  extraHeaders: Record<string, string>;
}

export class ProviderSecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderSecretError';
  }
}

/**
 * Resolves provider credentials from plain-text SQLite columns (`api_key` / `extra_headers`).
 * A `box` is only used as a fallback for unmigrated legacy rows. Never expose the returned object via APIs.
 */
export function resolveProvider(row: ProviderRow, box?: SecretBox | null): ResolvedProvider {
  let apiKey = '';
  let extraHeaders: Record<string, string> = {};
  try {
    if (row.api_key !== null && row.api_key !== undefined) {
      apiKey = row.api_key;
    } else if (row.api_key_enc && box) {
      apiKey = box.decrypt(row.api_key_enc);
    }
    if (row.extra_headers) {
      const parsed = JSON.parse(row.extra_headers) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === 'string') extraHeaders[key] = value;
        }
      }
    } else if (row.extra_headers_enc && box) {
      const parsed = JSON.parse(box.decrypt(row.extra_headers_enc)) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === 'string') extraHeaders[key] = value;
        }
      }
    }
  } catch {
    throw new ProviderSecretError('读取供应商密钥配置失败（格式不正确）');
  }
  return { row, apiKey, extraHeaders };
}

export function openAIBase(baseUrl: string): string {
  return baseUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(chat\/completions|embeddings|responses)$/i, '');
}

function anthropicRoot(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  return trimmed.replace(/\/v1$/i, '');
}

export function anthropicMessagesUrl(baseUrl: string): string {
  return `${anthropicRoot(baseUrl)}/v1/messages`;
}

export function openAIChatUrl(baseUrl: string): string {
  return `${openAIBase(baseUrl)}/chat/completions`;
}

export function openAIEmbeddingsUrl(baseUrl: string): string {
  return `${openAIBase(baseUrl)}/embeddings`;
}

/** Header names are lower-cased so auth headers can safely override user-supplied extras. */
function buildHeaders(
  provider: ProviderRow,
  apiKey: string,
  extraHeaders: Record<string, string>,
  accept: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(extraHeaders)) {
    const name = key.trim().toLowerCase();
    if (name.length > 0) headers[name] = value;
  }
  headers['content-type'] = 'application/json';
  headers['accept'] = accept;
  if (provider.type === 'openai') {
    if (apiKey.length > 0) headers['authorization'] = `Bearer ${apiKey}`;
  } else {
    if (apiKey.length > 0) headers['x-api-key'] = apiKey;
    if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';
  }
  return headers;
}

export interface PreparedUpstreamRequest {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Builds the concrete upstream HTTP request for chat completions or embeddings. */
export function prepareUpstreamRequest(
  endpoint: EndpointKind,
  provider: ResolvedProvider,
  route: RouteRow,
  body: Record<string, unknown>,
  stream: boolean,
): PreparedUpstreamRequest {
  const row = provider.row;

  if (endpoint === 'embeddings') {
    if (row.type === 'anthropic') {
      throw new HttpError(400, 'Anthropic 线路不支持 Embeddings 接口', 'unsupported_endpoint');
    }
    return {
      url: openAIEmbeddingsUrl(row.base_url),
      headers: buildHeaders(row, provider.apiKey, provider.extraHeaders, 'application/json'),
      body: { ...body, model: route.upstream_model },
    };
  }

  if (row.type === 'anthropic') {
    return {
      url: anthropicMessagesUrl(row.base_url),
      headers: buildHeaders(row, provider.apiKey, provider.extraHeaders, stream ? 'text/event-stream' : 'application/json'),
      body: openAIToAnthropic(body, route.upstream_model, stream),
    };
  }

  const forwarded: Record<string, unknown> = { ...body, model: route.upstream_model, stream };
  if (!stream) delete forwarded.stream_options;
  return {
    url: openAIChatUrl(row.base_url),
    headers: buildHeaders(row, provider.apiKey, provider.extraHeaders, stream ? 'text/event-stream' : 'application/json'),
    body: forwarded,
  };
}

/** Native Anthropic Messages passthrough (for Anthropic clients routed to Anthropic upstreams). */
export function prepareNativeAnthropicRequest(
  provider: ResolvedProvider,
  route: RouteRow,
  body: Record<string, unknown>,
  stream: boolean,
  clientHeaders?: Record<string, string | string[] | undefined>,
): PreparedUpstreamRequest {
  const row = provider.row;
  const headers = buildHeaders(row, provider.apiKey, provider.extraHeaders, stream ? 'text/event-stream' : 'application/json');
  const version = clientHeaders?.['anthropic-version'];
  if (typeof version === 'string' && version.trim()) headers['anthropic-version'] = version.trim();
  const beta = clientHeaders?.['anthropic-beta'];
  if (typeof beta === 'string' && beta.trim()) headers['anthropic-beta'] = beta.trim();
  return {
    url: anthropicMessagesUrl(row.base_url),
    headers,
    body: { ...body, model: route.upstream_model, stream },
  };
}

export interface ProviderProbe {
  url: string;
  headers: Record<string, string>;
}

/** Request used by "test connection" and "fetch remote models". */
export function buildProviderProbe(provider: ResolvedProvider): ProviderProbe {
  const row = provider.row;
  if (row.type === 'anthropic') {
    return {
      url: `${anthropicRoot(row.base_url)}/v1/models?limit=1000`,
      headers: buildHeaders(row, provider.apiKey, provider.extraHeaders, 'application/json'),
    };
  }
  return {
    url: `${openAIBase(row.base_url)}/models`,
    headers: buildHeaders(row, provider.apiKey, provider.extraHeaders, 'application/json'),
  };
}

export function extractRemoteModelIds(payload: unknown): string[] {
  const data = payload && typeof payload === 'object' ? (payload as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) return [];
  const ids = new Set<string>();
  for (const item of data) {
    if (typeof item === 'string') ids.add(item);
    else if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
      ids.add((item as { id: string }).id);
    }
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

/** Extracts `supported_endpoints` arrays per model id when the upstream /models payload provides them. */
export function extractSupportedEndpointsMap(payload: unknown): Record<string, string[]> {
  const data = payload && typeof payload === 'object' ? (payload as { data?: unknown }).data : undefined;
  const out: Record<string, string[]> = {};
  if (!Array.isArray(data)) return out;
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { id?: unknown; supported_endpoints?: unknown };
    if (typeof rec.id !== 'string' || !Array.isArray(rec.supported_endpoints)) continue;
    const eps = rec.supported_endpoints.filter((e): e is string => typeof e === 'string').map((e) => e.trim().toLowerCase());
    if (eps.length > 0) out[rec.id] = [...new Set(eps)];
  }
  return out;
}

export function isFailoverStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 404 || status === 408 || status === 409 || status === 429 || status >= 500;
}

function defaultErrorType(status: number): string {
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'api_error';
  return 'invalid_request_error';
}

/** Normalizes OpenAI and Anthropic error bodies into an OpenAI-style error object. */
export function normalizeUpstreamError(providerType: ProviderRow['type'], status: number, rawText: string): OpenAIErrorInfo {
  let message = '';
  let type = defaultErrorType(status);
  let code: string | null = null;
  let param: string | null = null;

  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (parsed && typeof parsed === 'object') {
      const root = parsed as Record<string, unknown>;
      const err = root.error;
      if (err && typeof err === 'object') {
        const e = err as Record<string, unknown>;
        if (typeof e.message === 'string') message = e.message;
        if (typeof e.type === 'string' && e.type.length > 0) type = e.type;
        if (typeof e.code === 'string' && e.code.length > 0) code = e.code;
        else if (typeof e.code === 'number') code = String(e.code);
        if (typeof e.param === 'string') param = e.param;
        if (providerType === 'anthropic' && code === null && typeof e.type === 'string') code = e.type;
      } else if (typeof err === 'string') {
        message = err;
      }
      if (!message && typeof root.message === 'string') message = root.message;
      if (!message && typeof root.detail === 'string') message = root.detail;
    }
  } catch {
    // Not JSON; fall back to text below.
  }

  if (providerType === 'anthropic' && type === 'overloaded_error') type = 'api_error';
  if (!message) {
    const plain = truncate(redactSecrets(rawText.replace(/<[^>]+>/g, ' ')), 280);
    message = plain || `上游返回 HTTP ${status}`;
  } else {
    message = truncate(redactSecrets(message), 500);
  }
  return { message, type, code, param };
}

/** Extracts a useful error message from a failed probe response. */
export function probeErrorMessage(status: number, rawText: string): string {
  const info = normalizeUpstreamError('openai', status, rawText);
  if (status === 401 || status === 403) return `鉴权失败（HTTP ${status}）：${info.message}`;
  if (status === 404) return `接口不存在（HTTP 404），请检查 Base URL 是否正确：${info.message}`;
  return `HTTP ${status}：${info.message}`;
}
