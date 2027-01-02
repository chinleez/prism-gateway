import type { Request, Response as ExpressResponse } from 'express';
import type { AppConfig } from '../config.js';
import type { SecretBox } from '../crypto.js';
import type { ApiKeyRow, EndpointKind, ModelRow, ProviderRow, RouteRow, Store } from '../db.js';
import {
  errorMessage,
  redactSecrets,
  sendOpenAIError,
  truncate,
  type OpenAIErrorInfo,
} from '../http.js';
import {
  isFailoverStatus,
  normalizeUpstreamError,
  prepareNativeAnthropicRequest,
  prepareUpstreamRequest,
  ProviderSecretError,
  resolveProvider,
  type PreparedUpstreamRequest,
  type ResolvedProvider,
} from './adapters.js';
import {
  anthropicResponseToOpenAI,
  anthropicStreamToOpenAI,
  createAnthropicStreamState,
} from './anthropic.js';
import type { HealthRegistry } from './health.js';
import {
  anthropicErrorSse,
  anthropicErrorTypeFromStatus,
  anthropicToOpenAIRequest,
  createAnthropicUsageTracker,
  extractAnthropicUsage,
  openAIResponseToAnthropic,
  openAIStreamToAnthropic,
  sendAnthropicError,
} from './openai-to-anthropic.js';
import type { AccountRecoveryManager } from './recovery.js';
import { effectiveProviderType, orderCandidates, type InflightTracker, type RouteCandidate, type RoundRobinCounters } from './router.js';
import { applyUpstreamSessionHeaders } from './session-headers.js';
import { headersToRecord } from './quota-limits.js';
import { extractOpenAIUsage, OpenAIStreamTracker, sseData, type Usage } from './sse.js';
import { computeUsageCostUsd, resolvePrice } from '../pricing.js';
import type { OpenRouterCatalog } from '../openrouter-pricing.js';
import { fallbackUpstreamFetch, type UpstreamFetch } from './http-agent.js';
import type { GatewayLookupCache } from './lookup-cache.js';

const MAX_ERROR_BODY = 64 * 1024;
const MAX_JSON_BODY = 32 * 1024 * 1024;

export interface GatewayDeps {
  store: Store;
  box: SecretBox | null;
  health: HealthRegistry;
  recovery: AccountRecoveryManager;
  roundRobin: RoundRobinCounters;
  affinity?: import('./router.js').SessionAffinityStore;
  inflight: InflightTracker;
  config: AppConfig;
  pricingCatalog?: OpenRouterCatalog;
  fetchUpstream?: UpstreamFetch;
  lookupCache?: GatewayLookupCache;
  statsVersion?: { value: number };
}

export interface ProxyContext {
  req: Request;
  res: ExpressResponse;
  endpoint: EndpointKind;
  model: ModelRow;
  stream: boolean;
  body: Record<string, unknown>;
  apiKey: ApiKeyRow;
  /** Client-facing protocol: OpenAI Chat/Embeddings or Anthropic Messages (/v1/messages). */
  clientFormat?: 'openai' | 'anthropic';
}

type AttemptResult =
  | {
      kind: 'success';
      status: number;
      usage: Usage | null;
      streamed: boolean;
      abortedByClient?: boolean;
      streamError?: string | null;
      upstreamLatencyMs: number;
      firstTokenMs: number | null;
    }
  | { kind: 'retry'; status: number | null; error: string; timeout?: boolean; rateHeaders?: Record<string, string> }
  | { kind: 'failure_response'; status: number; info: OpenAIErrorInfo; rateHeaders?: Record<string, string> }
  | { kind: 'client_abort' };

function describeFetchError(error: unknown): string {
  const err = error as { message?: string; cause?: { code?: string; message?: string } } | undefined;
  const code = err?.cause?.code;
  const detail = err?.cause?.message || err?.message || String(error);
  return code ? `${code}: ${detail}` : detail;
}

export function cleanError(message: string, max = 500): string {
  return truncate(redactSecrets(message), max);
}

function sendProxyError(
  ctx: ProxyContext,
  status: number,
  message: string,
  type: string,
  code: string | null,
  param: string | null = null,
): void {
  if (ctx.clientFormat === 'anthropic') {
    const mapped = type === 'permission_error' ? 'permission_error' : type === 'rate_limit_error' ? 'rate_limit_error' : anthropicErrorTypeFromStatus(status);
    sendAnthropicError(ctx.res, status, message, mapped);
    return;
  }
  sendOpenAIError(ctx.res, status, message, type, code, param);
}

export async function readBodyText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`响应体超过 ${Math.round(maxBytes / 1024 / 1024) || 1}MB 上限`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // already released / cancelled
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Writes to the client response and resolves false if the client goes away while waiting for drain. */
export function writeChunk(res: ExpressResponse, data: string | Uint8Array): Promise<boolean> {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  if (res.write(data)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      res.off('drain', onDrain);
      res.off('close', onClose);
      resolve(value);
    };
    const onDrain = () => finish(true);
    const onClose = () => finish(false);
    res.on('drain', onDrain);
    res.on('close', onClose);
  });
}

async function runAttempt(
  deps: GatewayDeps,
  ctx: ProxyContext,
  candidate: RouteCandidate,
  payload: PreparedUpstreamRequest,
): Promise<AttemptResult> {
  const { res } = ctx;
  const attemptStart = Date.now();
  const providerType = effectiveProviderType(candidate.route, candidate.provider);
  const timeoutMs = candidate.provider.timeout_ms || deps.config.upstreamTimeoutMs;
  const clientAnthropic = ctx.clientFormat === 'anthropic';
  const useStream = ctx.stream && ctx.endpoint !== 'embeddings';
  const includeUsage = Boolean(
    ctx.body.stream_options &&
      typeof ctx.body.stream_options === 'object' &&
      (ctx.body.stream_options as Record<string, unknown>).include_usage === true,
  );

  const controller = new AbortController();
  let timer: NodeJS.Timeout | null = null;
  let abortReason: 'client' | 'timeout' | null = null;

  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      abortReason = 'timeout';
      controller.abort();
    }, timeoutMs);
  };
  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const onClose = () => {
    if (!res.writableEnded) {
      abortReason = 'client';
      controller.abort();
    }
  };
  res.on('close', onClose);

  try {
    let upstream: Response;
    arm();
    try {
      const sessionHeaders = applyUpstreamSessionHeaders(payload.url, payload.headers, payload.body, ctx.req.headers, ctx.apiKey?.id ?? '');
      upstream = await (deps.fetchUpstream ?? fallbackUpstreamFetch)(payload.url, {
        method: 'POST',
        headers: sessionHeaders,
        body: payload.body && typeof payload.body === 'object' ? stringifyAttemptBody(payload.body as Record<string, unknown>, ctx.body) : JSON.stringify(payload.body),
        signal: controller.signal,
      });
    } catch (error) {
      clearTimer();
      if (abortReason === 'client') return { kind: 'client_abort' };
      if (abortReason === 'timeout') {
        return { kind: 'retry', status: null, timeout: true, error: `上游响应超时（${timeoutMs}ms）` };
      }
      return { kind: 'retry', status: null, error: `网络请求失败：${cleanError(describeFetchError(error), 300)}` };
    }
    clearTimer();
    const rateHeaders = headersToRecord(upstream.headers);
    deps.recovery.observeUpstreamResponse(candidate.provider.id, upstream.status, rateHeaders);

    if (!upstream.ok) {
      arm();
      let text = '';
      try {
        text = await readBodyText(upstream, MAX_ERROR_BODY);
      } catch {
        // If the error body cannot be read we still know the status code.
      }
      clearTimer();
      if (abortReason === 'client') return { kind: 'client_abort' };
      if (abortReason === 'timeout') {
        return { kind: 'retry', status: null, timeout: true, error: `读取上游错误响应超时（${timeoutMs}ms）`, rateHeaders };
      }
      const info = normalizeUpstreamError(providerType, upstream.status, text);
      if (!isFailoverStatus(upstream.status)) {
        return { kind: 'failure_response', status: upstream.status, info, rateHeaders };
      }
      return { kind: 'retry', status: upstream.status, rateHeaders, error: `HTTP ${upstream.status}：${info.message}` };
    }

    const contentType = (upstream.headers.get('content-type') ?? '').toLowerCase();
    const treatAsStream = useStream && (providerType === 'anthropic' || !contentType.includes('json'));

    if (treatAsStream) {
      if (!upstream.body) {
        return { kind: 'retry', status: upstream.status, rateHeaders, error: '上游返回了空的流式响应' };
      }

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      let usage: Usage | null = null;
      let streamError: string | null = null;
      let aborted = false;
      let firstTokenMs: number | null = null;

      arm();
      try {
        if (clientAnthropic === (providerType === 'anthropic')) {
          // Same protocol on both ends: native byte-for-byte SSE passthrough.
          const anthropicTracker = clientAnthropic ? createAnthropicUsageTracker() : null;
          const openaiTracker = clientAnthropic ? null : new OpenAIStreamTracker();
          const reader = upstream.body.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              arm();
              if (!value) continue;
              if (firstTokenMs === null) firstTokenMs = Date.now() - attemptStart;
              anthropicTracker?.push(value);
              openaiTracker?.push(value);
              const ok = await writeChunk(res, value);
              if (!ok) {
                aborted = true;
                abortReason = 'client';
                controller.abort();
                break;
              }
            }
          } finally {
            try {
              reader.releaseLock();
            } catch {
              // ignore
            }
          }
          if (anthropicTracker) usage = anthropicTracker.usage();
          if (openaiTracker) {
            openaiTracker.end();
            usage = openaiTracker.usage;
            if (openaiTracker.error) streamError = `上游流式错误：${openaiTracker.error}`;
          }
        } else if (clientAnthropic) {
          // Anthropic client -> OpenAI upstream: convert OpenAI SSE to Anthropic SSE.
          const state = { usage: null as Usage | null, finished: false };
          for await (const event of openAIStreamToAnthropic(upstream.body, ctx.model.name, state)) {
            if (firstTokenMs === null) firstTokenMs = Date.now() - attemptStart;
            arm();
            const ok = await writeChunk(res, event);
            if (!ok) {
              aborted = true;
              abortReason = 'client';
              controller.abort();
              break;
            }
          }
          usage = state.usage;
        } else {
          // OpenAI client -> Anthropic upstream: convert Anthropic SSE to OpenAI SSE.
          const state = createAnthropicStreamState(candidate.route.upstream_model, includeUsage);
          for await (const event of anthropicStreamToOpenAI(upstream.body, state)) {
            if (firstTokenMs === null) firstTokenMs = Date.now() - attemptStart;
            arm();
            const ok = await writeChunk(res, event);
            if (!ok) {
              aborted = true;
              abortReason = 'client';
              controller.abort();
              break;
            }
          }
          usage = state.usage;
        }
      } catch (error) {
        if (abortReason === 'client' || res.destroyed) {
          aborted = true;
        } else {
          streamError =
            abortReason === 'timeout'
              ? `流式响应超时（${timeoutMs}ms 内没有收到新数据）`
              : `流式响应中断：${cleanError(errorMessage(error), 300)}`;
          try {
            if (clientAnthropic) {
              await writeChunk(res, anthropicErrorSse(cleanError(streamError, 400), 'api_error'));
            } else {
              await writeChunk(
                res,
                sseData({ error: { message: streamError, type: 'api_error', code: 'upstream_stream_error', param: null } }),
              );
              await writeChunk(res, sseData('[DONE]'));
            }
          } catch {
            // client already gone
          }
        }
      }
      clearTimer();

      const upstreamLatencyMs = Date.now() - attemptStart;
      if (aborted || res.destroyed) {
        return {
          kind: 'success',
          status: 499,
          usage,
          streamed: true,
          abortedByClient: true,
          streamError: null,
          upstreamLatencyMs,
          firstTokenMs,
        };
      }
      if (!res.writableEnded) res.end();
      if (streamError) {
        return {
          kind: 'success',
          status: 502,
          usage,
          streamed: true,
          streamError: cleanError(streamError),
          upstreamLatencyMs,
          firstTokenMs,
        };
      }
      return { kind: 'success', status: 200, usage, streamed: true, streamError: null, upstreamLatencyMs, firstTokenMs };
    }

    // Non-streaming JSON response (also used if an upstream ignores stream:true and returns JSON).
    arm();
    let text: string;
    try {
      text = await readBodyText(upstream, MAX_JSON_BODY);
    } catch (error) {
      clearTimer();
      if (abortReason === 'client') return { kind: 'client_abort' };
      if (abortReason === 'timeout') {
        return { kind: 'retry', status: null, timeout: true, error: `读取上游响应超时（${timeoutMs}ms）` };
      }
      return { kind: 'retry', status: upstream.status, rateHeaders, error: `读取上游响应失败：${cleanError(errorMessage(error), 300)}` };
    }
    clearTimer();
    if (abortReason === 'client') return { kind: 'client_abort' };

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { kind: 'retry', status: upstream.status, rateHeaders, error: '上游返回了无法解析的非 JSON 响应' };
    }

    if (
      json &&
      typeof json === 'object' &&
      (json as Record<string, unknown>).error &&
      !(json as Record<string, unknown>).choices &&
      !(json as Record<string, unknown>).data
    ) {
      const info = normalizeUpstreamError(providerType, upstream.status || 502, text);
      return { kind: 'retry', status: upstream.status || 502, rateHeaders, error: `上游在响应体中返回错误：${info.message}` };
    }

    if (clientAnthropic) {
      let anthroOutput: unknown = json;
      if (providerType === 'openai') {
        try {
          anthroOutput = openAIResponseToAnthropic(json, ctx.model.name);
        } catch (error) {
          return { kind: 'retry', status: upstream.status, rateHeaders, error: `响应转换为 Anthropic 格式失败：${cleanError(errorMessage(error), 300)}` };
        }
      }
      const anthroUsage = providerType === 'anthropic' ? extractAnthropicUsage(json) : extractOpenAIUsage(json);
      if (!res.destroyed && !res.headersSent) res.status(200).json(anthroOutput);
      return {
        kind: 'success',
        status: 200,
        usage: anthroUsage,
        streamed: false,
        upstreamLatencyMs: Date.now() - attemptStart,
        firstTokenMs: null,
      };
    }

    let output = json;
    if (providerType === 'anthropic' && ctx.endpoint === 'chat.completions') {
      try {
        output = anthropicResponseToOpenAI(json, candidate.route.upstream_model);
      } catch (error) {
        return { kind: 'retry', status: upstream.status, rateHeaders, error: `上游响应转换失败：${cleanError(errorMessage(error), 300)}` };
      }
    }

    if (!res.destroyed && !res.headersSent) {
      res.status(200).json(output);
    }
    return {
      kind: 'success',
      status: 200,
      usage: extractOpenAIUsage(output),
      streamed: false,
      upstreamLatencyMs: Date.now() - attemptStart,
      firstTokenMs: null,
    };
  } finally {
    clearTimer();
    res.off('close', onClose);
  }
}

export interface LogInput {
  providerId: string | null;
  providerName: string | null;
  routeId: string | null;
  upstreamModel: string | null;
  statusCode: number;
  success: boolean;
  latencyMs: number;
  upstreamLatencyMs: number | null;
  firstTokenMs: number | null;
  usage: Usage | null;
  cachedTokens?: number | null;
  cacheWriteTokens?: number | null;
  streamed: boolean;
  attempts: number;
  error: string | null;
  endpoint: EndpointKind;
  modelName: string;
  streamRequested: boolean;
  apiKey: { id: string; name: string } | null;
  requestId: string;
}


/**
 * Serializes per-attempt body; when non-model keys (including their exact order and shallow
 * Object.is values) match the previous template, reuses it via exact quoted-token replacement.
 * Output is byte-identical to JSON.stringify(body).
 */
const bodyTemplateCache = new WeakMap<object, { sample: Record<string, unknown>; keys: string[]; token: string; template: string }>();

export function stringifyAttemptBody(body: Record<string, unknown>, cacheKey: object): string {
  const cached = bodyTemplateCache.get(cacheKey);
  if (cached && Object.prototype.hasOwnProperty.call(body, 'model')) {
    const a = cached.sample;
    const bKeys = Object.keys(body);
    let same = bKeys.length === cached.keys.length;
    if (same) {
      for (let idx = 0; idx < bKeys.length; idx += 1) {
        const k = bKeys[idx];
        if (k === 'model') continue;
        if (cached.keys[idx] !== k || !Object.is(a[k], body[k])) {
          same = false;
          break;
        }
      }
    }
    if (same) {
      return cached.template.replace(cached.token, JSON.stringify(body.model ?? null));
    }
  }

  const out = JSON.stringify(body);
  if (body && typeof body === 'object' && typeof body.model === 'string') {
    const token = `"prism_model_slot_${Math.random().toString(36).slice(2)}_${Date.now()}"`;
    const modelJson = JSON.stringify(body.model);
    const modelPos = findTopLevelModelValuePos(out);
    if (modelPos !== -1 && !out.includes(token)) {
      const template = out.slice(0, modelPos) + token + out.slice(modelPos + modelJson.length);
      bodyTemplateCache.set(cacheKey, { sample: { ...body }, keys: Object.keys(body), token, template });
    }
  }
  return out;
}

/** Finds offset of top-level "model" string value in JSON text (string-escape aware). */
function findTopLevelModelValuePos(serialized: string): number {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < serialized.length; i += 1) {
    const ch = serialized[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      if (depth === 1 && serialized.startsWith('"model":', i)) {
        const j = i + '"model":'.length;
        return serialized[j] === '"' ? j : -1;
      }
      inStr = true;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth -= 1;
  }
  return -1;
}

export function writeLog(deps: GatewayDeps, input: LogInput): void {
  try {
    let costUsd: number | null = null;
    if (input.success && input.usage) {
      const modelRow = deps.lookupCache
        ? deps.lookupCache.getModelByName(deps.store, input.modelName)
        : deps.store.get<{
            price_input: number | null;
            price_output: number | null;
            price_cache_read: number | null;
            price_cache_write: number | null;
          }>(
            'SELECT price_input, price_output, price_cache_read, price_cache_write FROM models WHERE name = ?',
            input.modelName,
          );
      const price = resolvePrice(modelRow, input.upstreamModel, input.modelName, deps.pricingCatalog);
      costUsd = computeUsageCostUsd(input.usage, price);
    }
    deps.store.insertLog({
      request_id: input.requestId,
      created_at: Date.now(),
      model: input.modelName,
      endpoint: input.endpoint,
      provider_id: input.providerId,
      provider_name: input.providerName,
      route_id: input.routeId,
      upstream_model: input.upstreamModel,
      status_code: input.statusCode,
      success: input.success ? 1 : 0,
      latency_ms: Math.max(0, Math.round(input.latencyMs)),
      upstream_latency_ms: input.upstreamLatencyMs !== null ? Math.max(0, Math.round(input.upstreamLatencyMs)) : null,
      first_token_ms: input.firstTokenMs !== null ? Math.max(0, Math.round(input.firstTokenMs)) : null,
      prompt_tokens: input.usage ? input.usage.prompt_tokens : null,
      completion_tokens: input.usage ? input.usage.completion_tokens : null,
      total_tokens: input.usage ? input.usage.total_tokens : null,
      cached_tokens: input.cachedTokens ?? null,
      cache_write_tokens: input.cacheWriteTokens ?? null,
      cost_usd: costUsd,
      stream: input.streamed ? 1 : 0,
      attempts: input.attempts,
      error: input.error ? truncate(redactSecrets(input.error), 600) : null,
      api_key_id: input.apiKey?.id ?? null,
      api_key_name: input.apiKey?.name ?? null,
    });
    if (deps.statsVersion) deps.statsVersion.value += 1;
  } catch (error) {
    console.error('[prism] failed to write request log:', errorMessage(error));
  }
}

/** Logs a failure that never reached an upstream (for example: no active route for a model). */
export function logUnroutedFailure(
  deps: GatewayDeps,
  req: Request,
  endpoint: EndpointKind,
  modelName: string,
  stream: boolean,
  statusCode: number,
  error: string,
): void {
  writeLog(deps, {
    providerId: null,
    providerName: null,
    routeId: null,
    upstreamModel: null,
    statusCode,
    success: false,
    latencyMs: 0,
    upstreamLatencyMs: null,
    firstTokenMs: null,
    usage: null,
    cachedTokens: null,
    cacheWriteTokens: null,
    streamed: false,
    attempts: 0,
    error,
    endpoint,
    modelName,
    streamRequested: stream,
    apiKey: req.apiKey ? { id: req.apiKey.id, name: req.apiKey.name } : null,
    requestId: req.requestId,
  });
}

function candidateLogFields(candidate: RouteCandidate | null): {
  providerId: string | null;
  providerName: string | null;
  routeId: string | null;
  upstreamModel: string | null;
} {
  if (!candidate) return { providerId: null, providerName: null, routeId: null, upstreamModel: null };
  return {
    providerId: candidate.provider.id,
    providerName: candidate.provider.name,
    routeId: candidate.route.id,
    upstreamModel: candidate.route.upstream_model,
  };
}

/**
 * Tries ordered candidate routes until one succeeds, logging exactly one request_logs row.
 * Response body/headers may already have been written when this resolves.
 */
export async function dispatchRequest(
  deps: GatewayDeps,
  ctx: ProxyContext,
  candidates: RouteCandidate[],
): Promise<void> {
  const startedAt = Date.now();
  const baseLog = {
    endpoint: ctx.endpoint,
    modelName: ctx.model.name,
    streamRequested: ctx.stream,
    apiKey: { id: ctx.apiKey.id, name: ctx.apiKey.name },
    requestId: ctx.req.requestId,
  };

  if (candidates.length === 0) {
    const message = `模型 ${ctx.model.name} 暂无可用线路`;
    sendProxyError(ctx, 503, message, 'api_error', 'no_available_route');
    logUnroutedFailure(deps, ctx.req, ctx.endpoint, ctx.model.name, ctx.stream, 503, message);
    return;
  }

  let attempts = 0;
  let lastCandidate: RouteCandidate | null = null;
  let lastResult: AttemptResult | null = null;
  const degradedProviders = new Set<string>();
  let concurrencySkipped = 0;

  for (const candidate of candidates) {
    if (ctx.res.destroyed) break;
    // If this account was degraded by an earlier route in this very request, never route to it again.
    if (degradedProviders.has(candidate.provider.id)) continue;

    if (!deps.inflight.tryAcquire(candidate.route.id, candidate.route.concurrency_limit ?? 0)) {
      concurrencySkipped += 1;
      continue;
    }
    try {
      attempts += 1;
      lastCandidate = candidate;

      let resolved: ResolvedProvider;
      try {
        resolved = resolveProvider(candidate.provider, deps.box);
      } catch (error) {
        const message = error instanceof ProviderSecretError ? error.message : `读取供应商配置失败：${errorMessage(error)}`;
        lastResult = { kind: 'retry', status: null, error: message };
        deps.health.recordFailure(candidate.route.id, message);
        continue;
      }

      let payload: PreparedUpstreamRequest;
      const wireType = effectiveProviderType(candidate.route, candidate.provider);
      const resolvedWire: ResolvedProvider = { ...resolved, row: { ...resolved.row, type: wireType } };
      try {
        if (ctx.endpoint === 'messages') {
          if (wireType === 'anthropic') {
            payload = prepareNativeAnthropicRequest(
              resolvedWire,
              candidate.route,
              ctx.body,
              ctx.stream,
              ctx.req.headers,
            );
          } else {
            const converted = anthropicToOpenAIRequest(ctx.body, candidate.route.upstream_model, ctx.stream);
            payload = prepareUpstreamRequest('chat.completions', resolvedWire, candidate.route, converted, ctx.stream);
          }
        } else {
          payload = prepareUpstreamRequest(
            ctx.endpoint,
            resolvedWire,
            candidate.route,
            ctx.body,
            ctx.stream && ctx.endpoint !== 'embeddings',
          );
        }
      } catch (error) {
        lastResult = {
          kind: 'failure_response',
          status: 400,
          info: {
            message: errorMessage(error),
            type: 'invalid_request_error',
            code: 'invalid_request',
            param: null,
          },
        };
        break;
      }

      const result = await runAttempt(deps, ctx, candidate, payload);
      lastResult = result;
      const fields = candidateLogFields(candidate);
      const latencyMs = Date.now() - startedAt;

      if (result.kind === 'success') {
        if (result.streamError) deps.health.recordFailure(candidate.route.id, result.streamError);
        else if (!result.abortedByClient) deps.health.recordSuccess(candidate.route.id);

        const aborted = Boolean(result.abortedByClient);
        writeLog(deps, {
          ...baseLog,
          ...fields,
          statusCode: result.status,
          success: !aborted && !result.streamError,
          latencyMs,
          upstreamLatencyMs: result.upstreamLatencyMs,
          firstTokenMs: result.firstTokenMs,
          usage: result.usage,
          cachedTokens: result.usage?.cached_tokens ?? null,
          cacheWriteTokens: result.usage?.cache_write_tokens ?? null,
          streamed: result.streamed,
          attempts,
          error: result.streamError ?? (aborted ? '客户端提前断开连接' : null),
        });
        return;
      }

      if (result.kind === 'client_abort') {
        writeLog(deps, {
          ...baseLog,
          ...fields,
          statusCode: 499,
          success: false,
          latencyMs,
          upstreamLatencyMs: null,
          firstTokenMs: null,
          usage: null,
          cachedTokens: null,
          cacheWriteTokens: null,
          streamed: false,
          attempts,
          error: '客户端提前断开连接',
        });
        return;
      }

      if (result.kind === 'failure_response') {
        sendProxyError(ctx, result.status, result.info.message, result.info.type, result.info.code, result.info.param ?? null);
        writeLog(deps, {
          ...baseLog,
          ...fields,
          statusCode: result.status,
          success: false,
          latencyMs,
          upstreamLatencyMs: null,
          firstTokenMs: null,
          usage: null,
          cachedTokens: null,
          cacheWriteTokens: null,
          streamed: false,
          attempts,
          error: `HTTP ${result.status}：${result.info.message}`,
        });
        return;
      }

      // retryable failure: update breaker, maybe degrade the account, and continue with the next candidate
      deps.health.recordFailure(candidate.route.id, result.error);
      const consecutive = deps.health.snapshot(candidate.route.id).failures;
      const degraded = deps.recovery.recordUpstreamFailure(
        candidate.provider.id,
        result.status,
        result.error,
        consecutive,
        result.rateHeaders,
      );
      if (degraded) degradedProviders.add(candidate.provider.id);
    } finally {
      deps.inflight.release(candidate.route.id);
    }
  }

  const latencyMs = Date.now() - startedAt;
  const fields = candidateLogFields(lastCandidate);

  if (ctx.res.destroyed) {
    writeLog(deps, {
      ...baseLog,
      ...fields,
      statusCode: 499,
      success: false,
      latencyMs,
      upstreamLatencyMs: null,
      firstTokenMs: null,
      usage: null,
      cachedTokens: null,
      cacheWriteTokens: null,
      streamed: false,
      attempts,
      error: '客户端提前断开连接',
    });
    return;
  }

  if (attempts === 0 && concurrencySkipped > 0) {
    const message = `该模型所有可用线路均已达到最大并发限制（${concurrencySkipped} 条线路满员），请稍后重试或调高线路并发上限。`;
    ctx.res.setHeader('Retry-After', '1');
    sendProxyError(ctx, 429, message, 'rate_limit_error', 'concurrency_limit_exceeded');
    writeLog(deps, {
      ...baseLog,
      ...fields,
      statusCode: 429,
      success: false,
      latencyMs,
      upstreamLatencyMs: null,
      firstTokenMs: null,
      usage: null,
      cachedTokens: null,
      cacheWriteTokens: null,
      streamed: false,
      attempts: 0,
      error: message,
    });
    return;
  }

  if (lastResult && lastResult.kind === 'failure_response') {
    sendProxyError(
      ctx,
      lastResult.status,
      lastResult.info.message,
      lastResult.info.type,
      lastResult.info.code,
      lastResult.info.param ?? null,
    );
    writeLog(deps, {
      ...baseLog,
      ...fields,
      statusCode: lastResult.status,
      success: false,
      latencyMs,
      upstreamLatencyMs: null,
      firstTokenMs: null,
      usage: null,
      cachedTokens: null,
      cacheWriteTokens: null,
      streamed: false,
      attempts,
      error: `HTTP ${lastResult.status}：${lastResult.info.message}`,
    });
    return;
  }

  let status = 502;
  let code = 'upstream_unavailable';
  let type = 'api_error';
  let reason = '未知错误';
  if (lastResult && lastResult.kind === 'retry') {
    reason = lastResult.error;
    if (lastResult.timeout) {
      status = 504;
      code = 'upstream_timeout';
    } else if (lastResult.status === 429) {
      status = 429;
      code = 'upstream_rate_limited';
      type = 'rate_limit_error';
    }
  }

  const message = `所有上游线路均请求失败（已尝试 ${attempts} 条）：${reason}`;
  sendProxyError(ctx, status, cleanError(message, 700), type, code);
  writeLog(deps, {
    ...baseLog,
    ...fields,
    statusCode: status,
    success: false,
    latencyMs,
    upstreamLatencyMs: null,
    firstTokenMs: null,
    usage: null,
    cachedTokens: null,
    cacheWriteTokens: null,
    streamed: false,
    attempts,
    error: attempts > 1 ? `已尝试 ${attempts} 条线路；最后错误：${reason}` : reason,
  });
}

export { orderCandidates };
