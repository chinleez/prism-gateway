import type { EndpointKind, RouteRow } from '../db.js';
import { errorMessage, sendOpenAIError, type OpenAIErrorInfo } from '../http.js';
import {
  isFailoverStatus,
  normalizeUpstreamError,
  prepareUpstreamRequest,
  ProviderSecretError,
  resolveProvider,
  type ResolvedProvider,
} from './adapters.js';
import { anthropicResponseToOpenAI, anthropicStreamToOpenAI, createAnthropicStreamState } from './anthropic.js';
import {
  cleanError,
  readBodyText,
  writeChunk,
  writeLog,
  type GatewayDeps,
  type LogInput,
  type ProxyContext,
} from './proxy.js';
import { effectiveProviderType, type RouteCandidate } from './router.js';
import { applyUpstreamSessionHeaders } from './session-headers.js';
import { headersToRecord } from './quota-limits.js';
import { extractOpenAIUsage, type Usage } from './sse.js';
import {
  chatChunksToResponsesSse,
  chatToResponsesObject,
  createResponsesStreamTracker,
  extractResponsesUsageFromResponse,
  openAIChatChunksFromSSE,
  responsesToChatRequest,
  type ResponsesBridgeContext,
} from './responses.js';

const MAX_JSON_BODY = 32 * 1024 * 1024;
const MAX_ERROR_BODY = 64 * 1024;

interface AttemptOutcome {
  statusCode: number;
  success: boolean;
  usage: Usage | null;
  error: string | null;
  upstreamLatencyMs: number;
  firstTokenMs: number | null;
  streamError?: string | null;
  /** True when client response has already been written/finished and dispatcher can stop. */
  clientHandled: boolean;
  rateHeaders?: Record<string, string>;
}

function buildOpenAIHeaders(provider: ResolvedProvider, accept: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(provider.extraHeaders)) {
    const name = k.trim().toLowerCase();
    if (name && name !== 'host' && name !== 'content-length' && name !== 'authorization') headers[name] = v;
  }
  headers['content-type'] = 'application/json';
  headers['accept'] = accept;
  if (provider.apiKey) headers['authorization'] = `Bearer ${provider.apiKey}`;
  return headers;
}

function logCommon(deps: GatewayDeps, ctx: ProxyContext, base: { startedAt: number; attempts: number; requestId: string; candidate: RouteCandidate | null }, outcome: { statusCode: number; success: boolean; usage: Usage | null; error: string | null; upstreamLatencyMs: number | null; firstTokenMs: number | null }): void {
  writeLog(deps, {
    providerId: base.candidate?.provider.id ?? null,
    providerName: base.candidate?.provider.name ?? null,
    routeId: base.candidate?.route.id ?? null,
    upstreamModel: base.candidate?.route.upstream_model ?? null,
    statusCode: outcome.statusCode,
    success: outcome.success,
    latencyMs: Date.now() - base.startedAt,
    upstreamLatencyMs: outcome.upstreamLatencyMs,
    firstTokenMs: outcome.firstTokenMs,
    usage: outcome.usage,
    cachedTokens: outcome.usage?.cached_tokens ?? null,
    cacheWriteTokens: outcome.usage?.cache_write_tokens ?? null,
    streamed: ctx.stream,
    attempts: base.attempts,
    error: outcome.error,
    endpoint: ctx.endpoint as EndpointKind,
    modelName: ctx.model.name,
    streamRequested: ctx.stream,
    apiKey: ctx.apiKey ? { id: ctx.apiKey.id, name: ctx.apiKey.name } : null,
    requestId: ctx.req.requestId,
  } satisfies LogInput);
}

function tapFirstChunk<T>(iter: AsyncIterable<T>, onFirst: () => void): AsyncGenerator<T> {
  return (async function* () {
    let first = true;
    for await (const item of iter) {
      if (first) {
        first = false;
        onFirst();
      }
      yield item;
    }
  })();
}

function stringsToChunks(lines: AsyncIterable<string>): AsyncGenerator<Record<string, unknown>> {
  return (async function* () {
    for await (const s of lines) {
      const trimmed = s.trim();
      if (!trimmed.startsWith('data:')) continue;
      const raw = trimmed.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      try {
        yield JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // ignore
      }
    }
  })();
}

/** Creates a fetch runner with idle timeout that can be re-armed while streaming. */
function makeTimedFetch(
  timeoutMs: number,
  fetchImpl?: import('./http-agent.js').UpstreamFetch,
  clientHeaders?: Record<string, string | string[] | undefined>,
  sessionSalt?: string,
  onResponseHeaders?: (status: number, headers: Record<string, string>) => void,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  };
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  return {
    arm,
    clear,
    signal: controller.signal,
    timedOut: () => timedOut,
    controller,
    async fetch(url: string, headers: Record<string, string>, body: unknown): Promise<Response> {
      arm();
      try {
        const doFetch = fetchImpl ?? fetch;
        const finalHeaders = applyUpstreamSessionHeaders(url, headers, body, clientHeaders, sessionSalt ?? '');
        const res = await doFetch(url, { method: 'POST', headers: finalHeaders, body: JSON.stringify(body), signal: controller.signal });
        onResponseHeaders?.(res.status, headersToRecord(res.headers));
        return res;
      } catch (error) {
        clear();
        throw error;
      }
    },
  };
}

function isEventStreamResponse(res: Response, wantsStream: boolean): boolean {
  if (!wantsStream) return false;
  const ct = (res.headers.get('content-type') ?? '').toLowerCase();
  return ct.includes('text/event-stream') || !ct.includes('json');
}

/** Sends an error to an OpenAI client and returns the loggable outcome info. */
function openAIErrorInfo(status: number, info: OpenAIErrorInfo): { code: string | null; type: string; message: string } {
  return { code: info.code ?? null, type: info.type || 'api_error', message: info.message };
}

// ---------------------------------------------------------------------------
// POST /v1/responses & /v1/responses/compact
// ---------------------------------------------------------------------------

export async function dispatchResponses(
  deps: GatewayDeps,
  ctx: ProxyContext,
  candidates: RouteCandidate[],
  options: { compact?: boolean } = {},
): Promise<void> {
  const startedAt = Date.now();
  const compact = Boolean(options.compact);

  if (candidates.length === 0) {
    const message = compact
      ? `模型 ${ctx.model.name} 暂无支持 Responses compact 的 OpenAI 兼容线路`
      : `模型 ${ctx.model.name} 暂无可用线路`;
    sendOpenAIError(ctx.res, 503, message, 'api_error', 'no_available_route');
    writeLog(deps, {
      providerId: null,
      providerName: null,
      routeId: null,
      upstreamModel: null,
      statusCode: 503,
      success: false,
      latencyMs: 0,
      upstreamLatencyMs: null,
      firstTokenMs: null,
      usage: null,
      streamed: ctx.stream,
      attempts: 0,
      error: message,
      endpoint: 'responses',
      modelName: ctx.model.name,
      streamRequested: ctx.stream,
      apiKey: ctx.apiKey ? { id: ctx.apiKey.id, name: ctx.apiKey.name } : null,
      requestId: ctx.req.requestId,
    });
    return;
  }

  let attempts = 0;
  let lastCandidate: RouteCandidate | null = null;
  let lastError: { status: number; message: string; type: string; code: string | null; timeout?: boolean } | null = null;
  const degradedProviders = new Set<string>();

  let concurrencySkipped = 0;
  for (const candidate of candidates) {
    if (ctx.res.destroyed) break;
    if (degradedProviders.has(candidate.provider.id)) continue;
    const wireType = effectiveProviderType(candidate.route, candidate.provider);
    if (compact && wireType !== 'openai') continue;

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
        lastError = {
          status: 502,
          message: error instanceof ProviderSecretError ? error.message : errorMessage(error),
          type: 'api_error',
          code: 'upstream_unavailable',
        };
        deps.health.recordFailure(candidate.route.id, lastError.message);
        continue;
      }

      const timeoutMs = candidate.provider.timeout_ms || deps.config.upstreamTimeoutMs;
      const timer = makeTimedFetch(timeoutMs, deps.fetchUpstream, ctx.req.headers, ctx.apiKey?.id ?? '', (st, hdrs) => deps.recovery.observeUpstreamResponse(candidate.provider.id, st, hdrs));
      const onClose = () => {
        if (!ctx.res.writableEnded) timer.controller.abort();
      };
      ctx.res.on('close', onClose);

      try {
        const modes: Array<'native' | 'bridge'> =
          !compact && wireType === 'openai' ? ['native', 'bridge'] : ['bridge'];
        const resolvedWire: ResolvedProvider = { ...resolved, row: { ...resolved.row, type: wireType } };

        for (const mode of modes) {
          try {
            const outcome = await runResponsesMode(deps, ctx, candidate, resolvedWire, timer, mode, compact);
            timer.clear();
            if (outcome.statusCode === 404 && mode === 'native' && modes.includes('bridge')) {
              // /responses missing on upstream -> try chat bridge on same provider without logging an intermediate failure.
              continue;
            }

            if (outcome.clientHandled) {
              const ok = outcome.statusCode >= 200 && outcome.statusCode < 300 && outcome.success;
              if (ok) deps.health.recordSuccess(candidate.route.id);
              else deps.health.recordFailure(candidate.route.id, outcome.error ?? 'stream error');
              logCommon(deps, ctx, { startedAt, attempts, requestId: ctx.req.requestId, candidate }, { ...outcome, statusCode: outcome.statusCode, error: ok ? null : outcome.error });
              return;
            }

            // Non-stream error response (status >= 400, clientHandled=false).
            const msg = outcome.error ?? `HTTP ${outcome.statusCode}`;
            if (!isFailoverStatus(outcome.statusCode)) {
              logCommon(deps, ctx, { startedAt, attempts, requestId: ctx.req.requestId, candidate }, { ...outcome, statusCode: outcome.statusCode, error: msg });
              sendOpenAIError(ctx.res, outcome.statusCode, msg.replace(/^HTTP \d+：/, ''), 'invalid_request_error', 'invalid_request');
              return;
            }

            deps.health.recordFailure(candidate.route.id, msg);
            const consecutive = deps.health.snapshot(candidate.route.id).failures;
            const degraded = deps.recovery.recordUpstreamFailure(candidate.provider.id, outcome.statusCode, msg, consecutive, outcome.rateHeaders);
            if (degraded) degradedProviders.add(candidate.provider.id);
            lastError = {
              status: outcome.statusCode,
              message: msg,
              type: outcome.statusCode === 429 ? 'rate_limit_error' : 'api_error',
              code: outcome.statusCode === 429 ? 'upstream_rate_limited' : 'upstream_unavailable',
            };
            break;
          } catch (error) {
            timer.clear();
            const timedOut = timer.timedOut();
            if (ctx.res.destroyed || ctx.res.writableEnded) {
              logCommon(deps, ctx, { startedAt, attempts, requestId: ctx.req.requestId, candidate }, { statusCode: ctx.res.writableEnded ? 200 : 499, success: ctx.res.writableEnded, usage: null, error: ctx.res.writableEnded ? null : '客户端提前断开连接', upstreamLatencyMs: null, firstTokenMs: null });
              return;
            }
            const msg = timedOut ? `上游响应超时（${timeoutMs}ms）` : `网络请求失败：${cleanError(errorMessage(error), 300)}`;
            deps.health.recordFailure(candidate.route.id, msg);
            const consecutive = deps.health.snapshot(candidate.route.id).failures;
            const degraded = deps.recovery.recordUpstreamFailure(candidate.provider.id, null, msg, consecutive);
            if (degraded) degradedProviders.add(candidate.provider.id);
            lastError = { status: timedOut ? 504 : 502, message: msg, type: 'api_error', code: timedOut ? 'upstream_timeout' : 'upstream_unavailable' };
            break;
          }
        }
      } finally {
        timer.clear();
        ctx.res.off('close', onClose);
      }
    } finally {
      deps.inflight.release(candidate.route.id);
    }
  }
  if (ctx.res.destroyed) {
    writeLog(deps, {
      providerId: lastCandidate?.provider.id ?? null,
      providerName: lastCandidate?.provider.name ?? null,
      routeId: lastCandidate?.route.id ?? null,
      upstreamModel: lastCandidate?.route.upstream_model ?? null,
      statusCode: 499,
      success: false,
      latencyMs: Date.now() - startedAt,
      upstreamLatencyMs: null,
      firstTokenMs: null,
      usage: null,
      cachedTokens: null,
      cacheWriteTokens: null,
      streamed: ctx.stream,
      attempts,
      error: '客户端提前断开连接',
      endpoint: 'responses',
      modelName: ctx.model.name,
      streamRequested: ctx.stream,
      apiKey: ctx.apiKey ? { id: ctx.apiKey.id, name: ctx.apiKey.name } : null,
      requestId: ctx.req.requestId,
    });
    return;
  }

  const allFull = attempts === 0 && concurrencySkipped > 0;
  const rStatus = allFull ? 429 : (lastError?.status ?? 502);
  if (allFull) ctx.res.setHeader('Retry-After', '1');
  const rMessage = allFull
    ? `该模型所有可用线路均已达到最大并发限制（${concurrencySkipped} 条线路满员），请稍后重试`
    : `所有上游线路均请求失败（已尝试 ${attempts} 条）：${lastError?.message ?? '未知错误'}`;
  sendOpenAIError(ctx.res, rStatus, cleanError(rMessage, 700), allFull || lastError?.status === 429 ? 'rate_limit_error' : (lastError?.type ?? 'api_error'), allFull ? 'concurrency_limit_exceeded' : (lastError?.code ?? 'upstream_unavailable'));
  writeLog(deps, {
    providerId: lastCandidate?.provider.id ?? null,
    providerName: lastCandidate?.provider.name ?? null,
    routeId: lastCandidate?.route.id ?? null,
    upstreamModel: lastCandidate?.route.upstream_model ?? null,
    statusCode: rStatus,
    success: false,
    latencyMs: Date.now() - startedAt,
    upstreamLatencyMs: null,
    firstTokenMs: null,
    usage: null,
    cachedTokens: null,
    cacheWriteTokens: null,
    streamed: ctx.stream,
    attempts,
    error: allFull ? rMessage : (lastError?.message ?? rMessage),
    endpoint: 'responses',
    modelName: ctx.model.name,
    streamRequested: ctx.stream,
    apiKey: ctx.apiKey ? { id: ctx.apiKey.id, name: ctx.apiKey.name } : null,
    requestId: ctx.req.requestId,
  });
}

async function runResponsesMode(
  deps: GatewayDeps,
  ctx: ProxyContext,
  candidate: RouteCandidate,
  resolved: ResolvedProvider,
  timer: ReturnType<typeof makeTimedFetch>,
  mode: 'native' | 'bridge',
  compact: boolean,
): Promise<AttemptOutcome> {
  const started = Date.now();
  const row = { ...candidate.provider, type: resolved.row.type };
  const upstreamBase = resolved.row.base_url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(chat\/completions|embeddings|responses)$/i, '');

  let url: string;
  let headers: Record<string, string>;
  let payload: Record<string, unknown>;
  let bridgeCtx: ResponsesBridgeContext | null = null;

  if (mode === 'native') {
    url = `${upstreamBase}/responses${compact ? '/compact' : ''}`;
    headers = buildOpenAIHeaders(resolved, ctx.stream && !compact ? 'text/event-stream' : 'application/json');
    payload = { ...ctx.body, model: candidate.route.upstream_model };
  } else {
    const built = responsesToChatRequest(ctx.body, candidate.route.upstream_model, ctx.stream);
    bridgeCtx = { customToolNames: built.customToolNames };
    const prepared = prepareUpstreamRequest('chat.completions', resolved, candidate.route as RouteRow, built.chatBody, ctx.stream);
    url = prepared.url;
    headers = prepared.headers;
    payload = prepared.body as Record<string, unknown>;
  }

  const res = await timer.fetch(url, headers, payload);
  timer.arm();

  const baseOut = { clientHandled: false };

  if (!res.ok) {
    const text = await readBodyText(res, MAX_ERROR_BODY).catch(() => '');
    timer.clear();
    const info = normalizeUpstreamError(row.type, res.status, text);
    // Models that only serve /chat/completions reject /responses with 400/404/405 endpoint mismatch -> bridge automatically.
    const wrongEndpoint =
      res.status === 404 ||
      res.status === 405 ||
      (res.status === 400 && /(endpoint|\/chat\/completions|\/messages|\/responses|only.*support|not support)/i.test(info.message));
    if (mode === 'native' && wrongEndpoint) {
      // Signal caller to bridge without retry error formatting or failure penalty.
      return { ...baseOut, statusCode: 404, success: false, usage: null, error: info.message, upstreamLatencyMs: Date.now() - started, firstTokenMs: null };
    }
    return { ...baseOut, statusCode: res.status, rateHeaders: headersToRecord(res.headers), success: false, usage: null, error: `HTTP ${res.status}：${info.message}`, upstreamLatencyMs: Date.now() - started, firstTokenMs: null };
  }

  const wantsStream = ctx.stream && !compact;

  if (mode === 'native') {
    if (isEventStreamResponse(res, wantsStream)) {
      if (!res.body) return { ...baseOut, statusCode: 502, success: false, usage: null, error: '上游返回了空的流式响应', upstreamLatencyMs: Date.now() - started, firstTokenMs: null };
      ctx.res.status(200);
      ctx.res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      ctx.res.setHeader('Cache-Control', 'no-cache, no-transform');
      ctx.res.setHeader('Connection', 'keep-alive');
      ctx.res.setHeader('X-Accel-Buffering', 'no');
      ctx.res.flushHeaders();

      const tracker = createResponsesStreamTracker();
      const reader = res.body.getReader();
      let firstTokenMs: number | null = null;
      let aborted = false;
      let streamError: string | null = null;
      timer.arm();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          timer.arm();
          if (!value) continue;
          if (firstTokenMs === null) firstTokenMs = Date.now() - started;
          tracker.push(value);
          const ok = await writeChunk(ctx.res, value);
          if (!ok) {
            aborted = true;
            break;
          }
        }
        streamError = tracker.failed();
      } catch (error) {
        if (ctx.res.destroyed) aborted = true;
        else streamError = timer.timedOut() ? '流式响应超时' : `流式响应中断：${cleanError(errorMessage(error), 300)}`;
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
      timer.clear();
      if (aborted || ctx.res.destroyed) {
        return { clientHandled: true, statusCode: 499, success: false, usage: tracker.usage(), error: '客户端提前断开连接', upstreamLatencyMs: Date.now() - started, firstTokenMs, streamError: null };
      }
      if (!ctx.res.writableEnded) ctx.res.end();
      return {
        clientHandled: true,
        statusCode: streamError ? 502 : 200,
        success: !streamError,
        usage: tracker.usage(),
        error: streamError ? cleanError(streamError) : null,
        upstreamLatencyMs: Date.now() - started,
        firstTokenMs,
        streamError: streamError ? cleanError(streamError) : null,
      };
    }

    const text = await readBodyText(res, MAX_JSON_BODY);
    timer.clear();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { ...baseOut, statusCode: 502, success: false, usage: null, error: '上游返回了无法解析的非 JSON 响应', upstreamLatencyMs: Date.now() - started, firstTokenMs: null };
    }
    if (!ctx.res.destroyed && !ctx.res.headersSent) ctx.res.status(200).json(json);
    return { clientHandled: true, statusCode: 200, success: true, usage: extractResponsesUsageFromResponse(json), error: null, upstreamLatencyMs: Date.now() - started, firstTokenMs: null };
  }

  // Bridge mode: upstream is a chat dialect, convert into Responses format.
  const includeUsage = true;
  if (isEventStreamResponse(res, wantsStream)) {
    if (!res.body) return { ...baseOut, statusCode: 502, success: false, usage: null, error: '上游返回了空的流式响应', upstreamLatencyMs: Date.now() - started, firstTokenMs: null };
    ctx.res.status(200);
    ctx.res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    ctx.res.setHeader('Cache-Control', 'no-cache, no-transform');
    ctx.res.setHeader('Connection', 'keep-alive');
    ctx.res.setHeader('X-Accel-Buffering', 'no');
    ctx.res.flushHeaders();

    const chatChunks: AsyncIterable<unknown> =
      row.type === 'anthropic'
        ? stringsToChunks(anthropicStreamToOpenAI(res.body, createAnthropicStreamState(candidate.route.upstream_model, includeUsage)))
        : openAIChatChunksFromSSE(res.body);

    let firstTokenMs: number | null = null;
    const tapped = tapFirstChunk(chatChunks, () => {
      firstTokenMs = Date.now() - started;
      timer.arm();
    });
    // Re-arm idle timeout on each yielded Responses event too.
    const withTimer = (async function* () {
      for await (const item of tapped) {
        timer.arm();
        yield item;
      }
    })();
    const state = { usage: null as Usage | null };
    let streamError: string | null = null;
    let aborted = false;
    try {
      for await (const event of chatChunksToResponsesSse(withTimer, ctx.model.name, bridgeCtx ?? { customToolNames: new Set() }, state)) {
        timer.arm();
        const ok = await writeChunk(ctx.res, event);
        if (!ok) {
          aborted = true;
          break;
        }
      }
    } catch (error) {
      if (ctx.res.destroyed) aborted = true;
      else {
        streamError = timer.timedOut() ? `流式响应超时（${timeoutMsOf(candidate, deps)}ms 内没有收到新数据）` : `流式响应中断：${cleanError(errorMessage(error), 300)}`;
        // Emit response.failed as documented for Responses clients (Codex retries on response.failed).
        await writeChunk(
          ctx.res,
          `event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { id: `resp_failed`, object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'failed', error: { code: 'server_error', message: cleanError(streamError, 300) } }, sequence_number: 999999 })}\n\n`,
        ).catch(() => undefined);
      }
    }
    timer.clear();
    if (aborted || ctx.res.destroyed) {
      return { clientHandled: true, statusCode: 499, success: false, usage: state.usage, error: '客户端提前断开连接', upstreamLatencyMs: Date.now() - started, firstTokenMs, streamError: null };
    }
    if (!ctx.res.writableEnded) ctx.res.end();
    return {
      clientHandled: true,
      statusCode: streamError ? 502 : 200,
      success: !streamError,
      usage: state.usage,
      error: streamError ? cleanError(streamError) : null,
      upstreamLatencyMs: Date.now() - started,
      firstTokenMs,
      streamError: streamError ? cleanError(streamError) : null,
    };
  }

  const text = await readBodyText(res, MAX_JSON_BODY);
  timer.clear();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ...baseOut, statusCode: 502, success: false, usage: null, error: '上游返回了无法解析的非 JSON 响应', upstreamLatencyMs: Date.now() - started, firstTokenMs: null };
  }

  let chatJson = json;
  if (row.type === 'anthropic') {
    try {
      chatJson = anthropicResponseToOpenAI(json, candidate.route.upstream_model);
    } catch (error) {
      return { ...baseOut, statusCode: 502, success: false, usage: null, error: `上游响应转换失败：${cleanError(errorMessage(error), 300)}`, upstreamLatencyMs: Date.now() - started, firstTokenMs: null };
    }
  }

  const responseObj = chatToResponsesObject(chatJson, ctx.model.name, bridgeCtx ?? { customToolNames: new Set() });
  if (!ctx.res.destroyed && !ctx.res.headersSent) ctx.res.status(200).json(responseObj);
  return { clientHandled: true, statusCode: 200, success: true, usage: extractOpenAIUsage(chatJson), error: null, upstreamLatencyMs: Date.now() - started, firstTokenMs: null };
}

function timeoutMsOf(candidate: RouteCandidate, deps: GatewayDeps): number {
  return candidate.provider.timeout_ms || deps.config.upstreamTimeoutMs;
}

// ---------------------------------------------------------------------------
// POST /v1/images/generations
// ---------------------------------------------------------------------------

function createImagesUsageTracker(): { push: (c: Uint8Array) => void; usage: () => Usage | null } {
  const decoder = new TextDecoder();
  let buf = '';
  let usage: Usage | null = null;
  const inspect = (line: string) => {
    const s = line.trim();
    if (!s.startsWith('data:')) return;
    try {
      const j = JSON.parse(s.slice(5)) as { usage?: Record<string, unknown> };
      if (j && j.usage) usage = extractOpenAIUsage({ usage: j.usage }) ?? null;
    } catch {
      // ignore
    }
  };
  return {
    push(c) {
      buf += decoder.decode(c, { stream: true }).replace(/\r\n/g, '\n');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const l of lines) inspect(l);
    },
    usage() {
      if (buf) inspect(buf);
      return usage;
    },
  };
}

function imageUsageFromJson(json: unknown): Usage | null {
  if (!json || typeof json !== 'object') return null;
  const u = (json as Record<string, unknown>).usage;
  if (!u || typeof u !== 'object') return null;
  const rec = u as Record<string, unknown>;
  const prompt = typeof rec.prompt_tokens === 'number' ? rec.prompt_tokens : typeof rec.input_tokens === 'number' ? rec.input_tokens : 0;
  const completion = typeof rec.completion_tokens === 'number' ? rec.completion_tokens : typeof rec.output_tokens === 'number' ? rec.output_tokens : 0;
  const total = typeof rec.total_tokens === 'number' ? rec.total_tokens : prompt + completion;
  if (!(total > 0 || prompt > 0 || completion > 0)) return null;
  const details = (rec.input_tokens_details ?? rec.prompt_tokens_details) as Record<string, unknown> | undefined;
  const cached = details && typeof details.cached_tokens === 'number' ? Math.round(details.cached_tokens) : undefined;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    ...(cached !== undefined ? { cached_tokens: cached } : {}),
  };
}

export async function dispatchImagesGenerations(
  deps: GatewayDeps,
  ctx: ProxyContext,
  candidates: RouteCandidate[],
): Promise<void> {
  const startedAt = Date.now();
  let attempts = 0;
  let lastCandidate: RouteCandidate | null = null;
  let lastError: { status: number; message: string } | null = null;
  const degradedProviders = new Set<string>();

  let concurrencySkipped = 0;
  for (const candidate of candidates) {
    if (ctx.res.destroyed) break;
    if (effectiveProviderType(candidate.route, candidate.provider) !== 'openai' || degradedProviders.has(candidate.provider.id)) continue;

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
        lastError = { status: 502, message: errorMessage(error) };
        deps.health.recordFailure(candidate.route.id, lastError.message);
        continue;
      }

      const timeoutMs = candidate.provider.timeout_ms || deps.config.upstreamTimeoutMs;
      const timer = makeTimedFetch(timeoutMs, deps.fetchUpstream, ctx.req.headers, ctx.apiKey?.id ?? '', (st, hdrs) => deps.recovery.observeUpstreamResponse(candidate.provider.id, st, hdrs));
      const baseUrl = resolved.row.base_url
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/(chat\/completions|embeddings|images\/generations)$/i, '');
      const url = `${baseUrl}/images/generations`;
      const payload = { ...ctx.body, model: candidate.route.upstream_model };
      const wantsStream = ctx.body.stream === true;

      try {
        const res = await timer.fetch(url, buildOpenAIHeaders(resolved, wantsStream ? 'text/event-stream' : 'application/json'), payload);
        timer.arm();

        if (!res.ok) {
          const text = await readBodyText(res, MAX_ERROR_BODY).catch(() => '');
          timer.clear();
          const info = normalizeUpstreamError('openai', res.status, text);
          const msg = `HTTP ${res.status}：${info.message}`;
          deps.health.recordFailure(candidate.route.id, msg);
          const consecutive = deps.health.snapshot(candidate.route.id).failures;
          if (deps.recovery.recordUpstreamFailure(candidate.provider.id, res.status, msg, consecutive, headersToRecord(res.headers))) {
            degradedProviders.add(candidate.provider.id);
          }
          lastError = { status: res.status, message: info.message };
          if (!isFailoverStatus(res.status)) {
            writeLog(deps, {
              providerId: candidate.provider.id,
              providerName: candidate.provider.name,
              routeId: candidate.route.id,
              upstreamModel: candidate.route.upstream_model,
              statusCode: res.status,
              success: false,
              latencyMs: Date.now() - startedAt,
              upstreamLatencyMs: Date.now() - startedAt,
              firstTokenMs: null,
              usage: null,
              cachedTokens: null,
              cacheWriteTokens: null,
              streamed: wantsStream,
              attempts,
              error: msg,
              endpoint: 'images.generations',
              modelName: ctx.model.name,
              streamRequested: ctx.stream,
              apiKey: ctx.apiKey ? { id: ctx.apiKey.id, name: ctx.apiKey.name } : null,
              requestId: ctx.req.requestId,
            });
            sendOpenAIError(ctx.res, res.status, info.message, info.type, info.code, info.param ?? null);
            return;
          }
          continue;
        }

        if (isEventStreamResponse(res, wantsStream) && res.body) {
          ctx.res.status(200);
          ctx.res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
          ctx.res.setHeader('Cache-Control', 'no-cache, no-transform');
          ctx.res.setHeader('Connection', 'keep-alive');
          ctx.res.flushHeaders();
          const tracker = createImagesUsageTracker();
          const reader = res.body.getReader();
          let firstTokenMs: number | null = null;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              timer.arm();
              if (!value) continue;
              if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
              tracker.push(value);
              const ok = await writeChunk(ctx.res, value);
              if (!ok) break;
            }
          } finally {
            try { reader.releaseLock(); } catch { /* ignore */ }
            timer.clear();
            if (!ctx.res.writableEnded && !ctx.res.destroyed) ctx.res.end();
          }
          deps.health.recordSuccess(candidate.route.id);
          writeLog(deps, {
            providerId: candidate.provider.id,
            providerName: candidate.provider.name,
            routeId: candidate.route.id,
            upstreamModel: candidate.route.upstream_model,
            statusCode: 200,
            success: true,
            latencyMs: Date.now() - startedAt,
            upstreamLatencyMs: Date.now() - startedAt,
            firstTokenMs,
            usage: tracker.usage(),
            cachedTokens: tracker.usage()?.cached_tokens ?? null,
            cacheWriteTokens: tracker.usage()?.cache_write_tokens ?? null,
            streamed: true,
            attempts,
            error: null,
            endpoint: 'images.generations',
            modelName: ctx.model.name,
            streamRequested: true,
            apiKey: ctx.apiKey ? { id: ctx.apiKey.id, name: ctx.apiKey.name } : null,
            requestId: ctx.req.requestId,
          });
          return;
        }

        const text = await readBodyText(res, MAX_JSON_BODY);
        timer.clear();
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          lastError = { status: 502, message: '上游图像接口返回了无法解析的非 JSON 响应' };
          deps.health.recordFailure(candidate.route.id, lastError.message);
          continue;
        }
        if (!ctx.res.destroyed && !ctx.res.headersSent) ctx.res.status(200).json(json);
        deps.health.recordSuccess(candidate.route.id);
        writeLog(deps, {
          providerId: candidate.provider.id,
          providerName: candidate.provider.name,
          routeId: candidate.route.id,
          upstreamModel: candidate.route.upstream_model,
          statusCode: 200,
          success: true,
          latencyMs: Date.now() - startedAt,
          upstreamLatencyMs: Date.now() - startedAt,
          firstTokenMs: null,
          usage: imageUsageFromJson(json),
          cachedTokens: imageUsageFromJson(json)?.cached_tokens ?? null,
          cacheWriteTokens: imageUsageFromJson(json)?.cache_write_tokens ?? null,
          streamed: false,
          attempts,
          error: null,
          endpoint: 'images.generations',
          modelName: ctx.model.name,
          streamRequested: ctx.stream,
          apiKey: ctx.apiKey ? { id: ctx.apiKey.id, name: ctx.apiKey.name } : null,
          requestId: ctx.req.requestId,
        });
        return;
      } catch (error) {
        timer.clear();
        if (ctx.res.destroyed) return;
        const timedOut = timer.timedOut();
        const msg = timedOut ? `上游图像请求超时（${timeoutMs}ms）` : `网络请求失败：${cleanError(errorMessage(error), 300)}`;
        deps.health.recordFailure(candidate.route.id, msg);
        const consecutive = deps.health.snapshot(candidate.route.id).failures;
        if (deps.recovery.recordUpstreamFailure(candidate.provider.id, null, msg, consecutive)) {
          degradedProviders.add(candidate.provider.id);
        }
        lastError = { status: timedOut ? 504 : 502, message: msg };
      }
    } finally {
      deps.inflight.release(candidate.route.id);
    }
  }
  if (ctx.res.destroyed) {
    writeLog(deps, {
      providerId: lastCandidate?.provider.id ?? null,
      providerName: lastCandidate?.provider.name ?? null,
      routeId: lastCandidate?.route.id ?? null,
      upstreamModel: lastCandidate?.route.upstream_model ?? null,
      statusCode: 499,
      success: false,
      latencyMs: Date.now() - startedAt,
      upstreamLatencyMs: null,
      firstTokenMs: null,
      usage: null,
      cachedTokens: null,
      cacheWriteTokens: null,
      streamed: ctx.body.stream === true,
      attempts,
      error: '客户端提前断开连接',
      endpoint: 'images.generations',
      modelName: ctx.model.name,
      streamRequested: ctx.stream,
      apiKey: ctx.apiKey ? { id: ctx.apiKey.id, name: ctx.apiKey.name } : null,
      requestId: ctx.req.requestId,
    });
    return;
  }
  const imgAllFull = attempts === 0 && concurrencySkipped > 0;
  const finalStatus = imgAllFull ? 429 : (lastError?.status ?? 503);
  if (imgAllFull) ctx.res.setHeader('Retry-After', '1');
  const message = imgAllFull
    ? `该模型所有可用图像线路均已达到最大并发限制（${concurrencySkipped} 条满员），请稍后重试`
    : lastError ? `所有图像线路均请求失败（已尝试 ${attempts} 条）：${lastError.message}` : `模型 ${ctx.model.name} 暂无可用图像线路`;
  writeLog(deps, {
    providerId: lastCandidate?.provider.id ?? null,
    providerName: lastCandidate?.provider.name ?? null,
    routeId: lastCandidate?.route.id ?? null,
    upstreamModel: lastCandidate?.route.upstream_model ?? null,
    statusCode: finalStatus,
    success: false,
    latencyMs: Date.now() - startedAt,
    upstreamLatencyMs: null,
    firstTokenMs: null,
    usage: null,
    cachedTokens: null,
    cacheWriteTokens: null,
    streamed: ctx.body.stream === true,
    attempts,
    error: attempts > 1 ? `已尝试 ${attempts} 条线路；最后错误：${lastError?.message ?? message}` : lastError?.message ?? message,
    endpoint: 'images.generations',
    modelName: ctx.model.name,
    streamRequested: ctx.stream,
    apiKey: ctx.apiKey ? { id: ctx.apiKey.id, name: ctx.apiKey.name } : null,
    requestId: ctx.req.requestId,
  });
  sendOpenAIError(
    ctx.res,
    finalStatus,
    message,
    finalStatus === 429 ? 'rate_limit_error' : 'api_error',
    imgAllFull ? 'concurrency_limit_exceeded' : finalStatus === 429 ? 'upstream_rate_limited' : 'upstream_unavailable',
  );
}
