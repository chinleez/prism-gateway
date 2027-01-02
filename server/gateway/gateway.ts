import { Router, type Request, type Response } from 'express';
import { sha256Hex } from '../crypto.js';
import type { ApiKeyRow, ModelRow, Store } from '../db.js';
import { errorMessage, sendOpenAIError } from '../http.js';
import { dispatchRequest, logUnroutedFailure, type GatewayDeps } from './proxy.js';
import { dispatchImagesGenerations, dispatchResponses } from './extra-endpoints.js';
import { anthropicErrorTypeFromStatus, sendAnthropicError } from './openai-to-anthropic.js';
import { applySessionAffinity, effectiveStrategy, loadCandidates, orderCandidates, type RouteCandidate } from './router.js';
import { deriveSessionKey } from './session-headers.js';

const RATE_WINDOW_MS = 60_000;

function countDegradedLines(store: Store, modelId: string, providerType?: 'openai'): number {
  const typeFilter = providerType ? ' AND p.type = ?' : '';
  const params: Array<string> = providerType ? [modelId, providerType] : [modelId];
  const row = store.get<{ count: number }>(
    `SELECT COUNT(*) AS count
       FROM routes r JOIN providers p ON p.id = r.provider_id
      WHERE r.model_id = ? AND r.enabled = 1 AND p.enabled = 1 AND p.degraded_at IS NOT NULL${typeFilter}`,
    ...params,
  );
  return row?.count ?? 0;
}

function degradedNoRouteMessage(modelName: string, count: number): string {
  return `模型 ${modelName} 可用的上游账号均处于降级保护状态（${count} 个账号异常或限流），已暂停向其调度请求；后台正在循环探活检测，恢复后将自动重新上线。`;
}

/** Applies sticky routing (session->route affinity) on top of the load-balanced order and remembers the chosen route. */
function applyAffinity(
  deps: GatewayDeps,
  req: Request,
  apiKey: ApiKeyRow,
  model: ModelRow,
  body: Record<string, unknown>,
  ordered: RouteCandidate[],
): RouteCandidate[] {
  const store = deps.affinity;
  if (!store || ordered.length === 0) return ordered;
  // Priority mode is already sticky to the primary route; don't let a past failover pin traffic to a backup account.
  if (effectiveStrategy(model) === 'priority') return ordered;
  const key = deriveSessionKey(body, req.headers, apiKey.id);
  if (!key) return ordered;
  const mapKey = `${apiKey.id}:${model.id}:${key}`;
  const reordered = applySessionAffinity(ordered, store.get(mapKey));
  store.set(mapKey, reordered[0].route.id);
  return reordered;
}

export function parseAllowedModels(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function extractApiKey(req: Request): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match && match[1].trim().length > 0) return match[1].trim();
  }
  const alt = req.headers['x-api-key'];
  if (typeof alt === 'string' && alt.trim().length > 0) return alt.trim();
  return null;
}

function sendGatewayError(
  res: Response,
  status: number,
  message: string,
  type: string,
  code: string | null,
  param: string | null = null,
): void {
  if (res.locals.anthropicFormat) {
    const explicitType =
      type === 'permission_error' || type === 'rate_limit_error' || type === 'authentication_error' || type === 'not_found_error'
        ? type
        : anthropicErrorTypeFromStatus(status);
    sendAnthropicError(res, status, message, explicitType);
    return;
  }
  sendOpenAIError(res, status, message, type, code, param);
}

function estimateAnthropicTokens(value: unknown): number {
  if (typeof value === 'string') {
    let nonAscii = 0;
    let ascii = 0;
    for (const ch of value) {
      if (ch.charCodeAt(0) > 127) nonAscii += 1;
      else ascii += 1;
    }
    return Math.ceil(nonAscii * 0.9 + ascii / 4);
  }
  if (Array.isArray(value)) {
    return value.reduce<number>((sum, item) => sum + estimateAnthropicTokens(item), 0);
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    let sum = 0;
    let matched = false;
    for (const key of ['content', 'text', 'thinking', 'input', 'system', 'input_schema', 'description']) {
      if (record[key] !== undefined) {
        matched = true;
        sum += estimateAnthropicTokens(record[key]);
      }
    }
    if (!matched) sum += estimateAnthropicTokens(JSON.stringify(record));
    return sum;
  }
  return 0;
}

export function createGatewayRouter(deps: GatewayDeps): Router {
  const router = Router();
  const rateState = new Map<string, { windowStart: number; count: number }>();

  // CORS for /v1/* (configurable, disabled by default)
  router.use((req, res, next) => {
    res.locals.anthropicFormat =
      req.originalUrl.startsWith('/v1/messages') || Boolean(req.headers['anthropic-version']);
    res.setHeader('request-id', req.requestId);
    const origin = req.headers.origin;
    const allowed = deps.config.corsOrigins;
    if (origin && (allowed === '*' || (Array.isArray(allowed) && allowed.includes(origin)))) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-API-Key, Anthropic-Version, Anthropic-Beta');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // API key authentication + optional per-key request-per-minute limit
  router.use((req: Request, res: Response, next) => {
    const token = extractApiKey(req);
    if (!token) {
      sendGatewayError(
        res,
        401,
        '缺少 API Key。请在请求头中发送 Authorization: Bearer <key>。',
        'authentication_error',
        'missing_api_key',
      );
      return;
    }

    const row = deps.lookupCache
      ? deps.lookupCache.getApiKeyByHash(deps.store, sha256Hex(token))
      : deps.store.get<ApiKeyRow>('SELECT * FROM api_keys WHERE key_hash = ?', sha256Hex(token));
    if (!row) {
      sendGatewayError(res, 401, 'API Key 无效或已被删除。', 'authentication_error', 'invalid_api_key');
      return;
    }
    if (!row.enabled) {
      sendGatewayError(res, 401, 'API Key 已被停用。', 'authentication_error', 'api_key_disabled');
      return;
    }
    const now = Date.now();
    if (row.expires_at !== null && row.expires_at <= now) {
      sendGatewayError(res, 401, 'API Key 已过期。', 'authentication_error', 'api_key_expired');
      return;
    }

    const limit = row.rpm_limit ?? 0;
    if (limit > 0) {
      let state = rateState.get(row.id);
      if (!state || now - state.windowStart >= RATE_WINDOW_MS) {
        state = { windowStart: now, count: 0 };
      }
      const resetSeconds = Math.max(1, Math.ceil((state.windowStart + RATE_WINDOW_MS - now) / 1000));
      res.setHeader('X-RateLimit-Limit-Requests', String(limit));
      res.setHeader('X-RateLimit-Remaining-Requests', String(Math.max(0, limit - state.count - 1)));
      res.setHeader('X-RateLimit-Reset-Requests', `${resetSeconds}s`);
      if (state.count >= limit) {
        res.setHeader('Retry-After', String(resetSeconds));
        sendGatewayError(
          res,
          429,
          `请求过于频繁：该 API Key 每分钟最多 ${limit} 次请求，请在 ${resetSeconds} 秒后重试。`,
          'rate_limit_error',
          'rate_limit_exceeded',
        );
        return;
      }
      state.count += 1;
      rateState.set(row.id, state);
      if (rateState.size > 2000) {
        for (const [id, item] of rateState) {
          if (now - item.windowStart >= RATE_WINDOW_MS) rateState.delete(id);
        }
      }
    }

    if (row.last_used_at === null || now - row.last_used_at > 5000) {
      deps.store.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', now, row.id);
    }

    req.apiKey = row;
    req.apiKeyName = row.name;
    next();
  });

  const activeModels = (): ModelRow[] =>
    deps.store.all<ModelRow>(
      `SELECT m.* FROM models m
        WHERE m.enabled = 1
          AND EXISTS (
            SELECT 1 FROM routes r JOIN providers p ON p.id = r.provider_id
             WHERE r.model_id = m.id AND r.enabled = 1 AND p.enabled = 1
          )
        ORDER BY m.name COLLATE NOCASE ASC`,
    );

  const isAllowed = (apiKey: ApiKeyRow, modelName: string): boolean => {
    const allowed = parseAllowedModels(apiKey.allowed_models);
    return allowed.length === 0 || allowed.includes(modelName);
  };

  const denyDisallowedModel = (res: Response, modelName: string): boolean => {
    // Callers check isAllowed first; this helper only sends the standard error.
    sendGatewayError(
      res,
      403,
      `当前 API Key 无权访问模型 ${modelName}。`,
      'permission_error',
      'model_not_allowed',
      'model',
    );
    return false;
  };

  router.get('/models', (req, res) => {
    const apiKey = req.apiKey!;
    const models = activeModels().filter((model) => isAllowed(apiKey, model.name));
    if (req.headers['anthropic-version']) {
      const data = models.map((model) => ({
        type: 'model' as const,
        id: model.name,
        display_name: model.display_name ?? model.name,
        created_at: new Date(model.created_at).toISOString(),
      }));
      res.json({
        data,
        has_more: false,
        first_id: data[0]?.id ?? null,
        last_id: data[data.length - 1]?.id ?? null,
      });
      return;
    }
    const data = models.map((model) => ({
      id: model.name,
      object: 'model' as const,
      created: Math.floor(model.created_at / 1000),
      owned_by: 'prism-gateway',
    }));
    res.json({ object: 'list', data });
  });

  router.get('/models/:model', (req, res) => {
    const apiKey = req.apiKey!;
    const requested = String(req.params.model ?? '');
    if (!isAllowed(apiKey, requested)) {
      denyDisallowedModel(res, requested);
      return;
    }
    const model = activeModels().find((item) => item.name.toLowerCase() === requested.toLowerCase());
    if (!model) {
      sendGatewayError(
        res,
        404,
        `模型 ${requested} 不存在或当前不可用。`,
        'invalid_request_error',
        'model_not_found',
        'model',
      );
      return;
    }
    res.json({
      id: model.name,
      object: 'model',
      created: Math.floor(model.created_at / 1000),
      owned_by: 'prism-gateway',
    });
  });

  const requireModel = (
    res: Response,
    apiKey: ApiKeyRow,
    modelName: string,
  ): { model: ModelRow } | { denied: true } | { missing: true } => {
    if (!isAllowed(apiKey, modelName)) {
      denyDisallowedModel(res, modelName);
      return { denied: true };
    }
    const model = deps.lookupCache
      ? deps.lookupCache.getModelByName(deps.store, modelName)
      : deps.store.get<ModelRow>('SELECT * FROM models WHERE name = ? AND enabled = 1', modelName);
    if (!model || !model.enabled) {
      sendGatewayError(
        res,
        404,
        `模型 ${modelName} 不存在或当前不可用。`,
        'invalid_request_error',
        'model_not_found',
        'model',
      );
      return { missing: true };
    }
    return { model };
  };

  router.post('/chat/completions', async (req, res) => {
    const apiKey = req.apiKey!;
    const body = req.body as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendGatewayError(res, 400, '请求体必须是一个 JSON 对象。', 'invalid_request_error', 'invalid_request');
      return;
    }
    const payload = body as Record<string, unknown>;
    if (typeof payload.model !== 'string' || payload.model.trim().length === 0) {
      sendGatewayError(res, 400, '缺少必填参数 model。', 'invalid_request_error', 'invalid_request', 'model');
      return;
    }
    if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
      sendGatewayError(
        res,
        400,
        '缺少必填参数 messages，或 messages 为空数组。',
        'invalid_request_error',
        'invalid_request',
        'messages',
      );
      return;
    }
    if (payload.stream !== undefined && typeof payload.stream !== 'boolean') {
      sendGatewayError(res, 400, '参数 stream 必须是布尔值。', 'invalid_request_error', 'invalid_request', 'stream');
      return;
    }
    const modelName = payload.model;
    const stream = payload.stream === true;
    const found = requireModel(res, apiKey, modelName);
    if (!('model' in found)) return;
    const { model } = found;

    const candidates = loadCandidates(deps.store, deps.health, model.id, Date.now(), deps.lookupCache);
    if (candidates.length === 0) {
      const degradedCount = countDegradedLines(deps.store, model.id);
      const message =
        degradedCount > 0 ? degradedNoRouteMessage(model.name, degradedCount) : `模型 ${model.name} 暂无可用线路。`;
      sendGatewayError(res, 503, message, 'api_error', 'no_available_route');
      logUnroutedFailure(deps, req, 'chat.completions', model.name, stream, 503, message);
      return;
    }

    const start = effectiveStrategy(model) === 'round_robin' ? deps.roundRobin.next(model.id) : 0;
    const ordered = applyAffinity(
      deps,
      req,
      apiKey,
      model,
      payload,
      orderCandidates(candidates, effectiveStrategy(model), start, Math.random, (id) => deps.inflight.count(id)),
    );
    await dispatchRequest(
      deps,
      { req, res, endpoint: 'chat.completions', model, stream, body: payload, apiKey },
      ordered,
    );
  });

  router.post('/embeddings', async (req, res) => {
    const apiKey = req.apiKey!;
    const body = req.body as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendGatewayError(res, 400, '请求体必须是一个 JSON 对象。', 'invalid_request_error', 'invalid_request');
      return;
    }
    const payload = body as Record<string, unknown>;
    if (typeof payload.model !== 'string' || payload.model.trim().length === 0) {
      sendGatewayError(res, 400, '缺少必填参数 model。', 'invalid_request_error', 'invalid_request', 'model');
      return;
    }
    const input = payload.input;
    const validInput =
      (typeof input === 'string' && input.length > 0) ||
      (Array.isArray(input) && input.length > 0);
    if (!validInput) {
      sendGatewayError(
        res,
        400,
        '缺少必填参数 input，或 input 为空。',
        'invalid_request_error',
        'invalid_request',
        'input',
      );
      return;
    }
    const modelName = payload.model;
    const found = requireModel(res, apiKey, modelName);
    if (!('model' in found)) return;
    const { model } = found;

    const allCandidates = loadCandidates(deps.store, deps.health, model.id, Date.now(), deps.lookupCache);
    const eligible = allCandidates.filter((candidate) => candidate.provider.type === 'openai');
    if (eligible.length === 0) {
      const degradedOpenAI = countDegradedLines(deps.store, model.id, 'openai');
      const message =
        degradedOpenAI > 0
          ? degradedNoRouteMessage(model.name, degradedOpenAI)
          : allCandidates.length > 0
            ? `模型 ${model.name} 的已配置线路不支持 Embeddings 接口（Anthropic 线路仅支持 Chat Completions）。`
            : `模型 ${model.name} 暂无可用线路。`;
      const status = degradedOpenAI > 0 ? 503 : allCandidates.length > 0 ? 400 : 503;
      const code = status === 503 ? 'no_available_route' : 'unsupported_endpoint';
      sendGatewayError(res, status, message, 'invalid_request_error', code);
      logUnroutedFailure(deps, req, 'embeddings', model.name, false, status, message);
      return;
    }

    const start = effectiveStrategy(model) === 'round_robin' ? deps.roundRobin.next(model.id) : 0;
    const ordered = applyAffinity(
      deps,
      req,
      apiKey,
      model,
      payload,
      orderCandidates(eligible, effectiveStrategy(model), start, Math.random, (id) => deps.inflight.count(id)),
    );
    await dispatchRequest(deps, { req, res, endpoint: 'embeddings', model, stream: false, body: payload, apiKey }, ordered);
  });

  // OpenAI Responses API (Codex / client.responses.create) — native passthrough on OpenAI routes, chat bridge on others.
  const handleResponses = async (req: Request, res: Response, compact: boolean) => {
    const apiKey = req.apiKey!;
    const body = req.body as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendGatewayError(res, 400, '请求体必须是一个 JSON 对象。', 'invalid_request_error', 'invalid_request', null);
      return;
    }
    const payload = body as Record<string, unknown>;
    if (typeof payload.model !== 'string' || payload.model.trim().length === 0) {
      sendGatewayError(res, 400, '缺少必填参数 model。', 'invalid_request_error', 'invalid_request', 'model');
      return;
    }
    if (payload.input === undefined || payload.input === null) {
      sendGatewayError(res, 400, '缺少必填参数 input。', 'invalid_request_error', 'invalid_request', 'input');
      return;
    }
    if (payload.stream !== undefined && typeof payload.stream !== 'boolean') {
      sendGatewayError(res, 400, '参数 stream 必须是布尔值。', 'invalid_request_error', 'invalid_request', 'stream');
      return;
    }
    const found = requireModel(res, apiKey, payload.model);
    if (!('model' in found)) return;
    const { model } = found;
    const stream = payload.stream === true && !compact;

    const allCandidates = loadCandidates(deps.store, deps.health, model.id, Date.now(), deps.lookupCache);
    const candidates = compact ? allCandidates.filter((c) => c.provider.type === 'openai') : allCandidates;
    if (compact && allCandidates.length > 0 && candidates.length === 0) {
      sendGatewayError(res, 400, 'Responses compact 目前只支持 OpenAI 兼容类型的线路。', 'invalid_request_error', 'unsupported_endpoint', null);
      return;
    }
    if (candidates.length === 0) {
      const degradedCount = countDegradedLines(deps.store, model.id);
      const message =
        degradedCount > 0 ? degradedNoRouteMessage(model.name, degradedCount) : `模型 ${model.name} 暂无可用线路。`;
      sendGatewayError(res, 503, message, 'api_error', 'no_available_route', null);
      logUnroutedFailure(deps, req, 'responses', model.name, stream, 503, message);
      return;
    }

    const start = effectiveStrategy(model) === 'round_robin' ? deps.roundRobin.next(model.id) : 0;
    const ordered = applyAffinity(
      deps,
      req,
      apiKey,
      model,
      payload,
      orderCandidates(candidates, effectiveStrategy(model), start, Math.random, (id) => deps.inflight.count(id)),
    );
    await dispatchResponses(
      deps,
      { req, res, endpoint: 'responses', model, stream, body: payload, apiKey },
      ordered,
      { compact },
    );
  };

  router.post('/responses', (req, res, next) => {
    handleResponses(req, res, false).catch(next);
  });
  router.post('/responses/compact', (req, res, next) => {
    handleResponses(req, res, true).catch(next);
  });

  router.post('/images/generations', async (req, res) => {
    const apiKey = req.apiKey!;
    const body = req.body as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendGatewayError(res, 400, '请求体必须是一个 JSON 对象。', 'invalid_request_error', 'invalid_request', null);
      return;
    }
    const payload = body as Record<string, unknown>;
    if (typeof payload.model !== 'string' || payload.model.trim().length === 0) {
      sendGatewayError(res, 400, '缺少必填参数 model。', 'invalid_request_error', 'invalid_request', 'model');
      return;
    }
    if (typeof payload.prompt !== 'string' || payload.prompt.trim().length === 0) {
      sendGatewayError(res, 400, '缺少必填参数 prompt。', 'invalid_request_error', 'invalid_request', 'prompt');
      return;
    }
    const found = requireModel(res, apiKey, payload.model);
    if (!('model' in found)) return;
    const { model } = found;

    const allCandidates = loadCandidates(deps.store, deps.health, model.id, Date.now(), deps.lookupCache);
    const eligible = allCandidates.filter((candidate) => candidate.provider.type === 'openai');
    if (eligible.length === 0) {
      const message =
        allCandidates.length > 0
          ? `模型 ${model.name} 的已配置线路不支持 Images 接口（图像生成请使用 OpenAI 兼容类型线路）。`
          : `模型 ${model.name} 暂无可用线路。`;
      sendGatewayError(res, allCandidates.length > 0 ? 400 : 503, message, 'invalid_request_error', allCandidates.length > 0 ? 'unsupported_endpoint' : 'no_available_route');
      logUnroutedFailure(deps, req, 'images.generations', model.name, false, allCandidates.length > 0 ? 400 : 503, message);
      return;
    }

    const start = effectiveStrategy(model) === 'round_robin' ? deps.roundRobin.next(model.id) : 0;
    const ordered = applyAffinity(
      deps,
      req,
      apiKey,
      model,
      payload,
      orderCandidates(eligible, effectiveStrategy(model), start, Math.random, (id) => deps.inflight.count(id)),
    );
    const stream = payload.stream === true;
    await dispatchImagesGenerations(
      deps,
      { req, res, endpoint: 'images.generations', model, stream, body: payload, apiKey },
      ordered,
    );
  });

  // Anthropic native Messages API (supports OpenAI and Anthropic upstreams transparently).
  router.post('/messages', async (req, res) => {
    const apiKey = req.apiKey!;
    const body = req.body as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendGatewayError(res, 400, '请求体必须是一个 JSON 对象。', 'invalid_request_error', 'invalid_request', null);
      return;
    }
    const payload = body as Record<string, unknown>;
    if (typeof payload.model !== 'string' || payload.model.trim().length === 0) {
      sendGatewayError(res, 400, '缺少必填参数 model。', 'invalid_request_error', 'invalid_request', 'model');
      return;
    }
    if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
      sendGatewayError(res, 400, 'messages 不能为空。', 'invalid_request_error', 'invalid_request', 'messages');
      return;
    }
    if (payload.max_tokens !== undefined && (typeof payload.max_tokens !== 'number' || payload.max_tokens <= 0)) {
      sendGatewayError(res, 400, 'max_tokens 必须是大于 0 的数字。', 'invalid_request_error', 'invalid_request', 'max_tokens');
      return;
    }
    if (payload.stream !== undefined && typeof payload.stream !== 'boolean') {
      sendGatewayError(res, 400, '参数 stream 必须是布尔值。', 'invalid_request_error', 'invalid_request', 'stream');
      return;
    }
    const stream = payload.stream === true;
    const found = requireModel(res, apiKey, payload.model);
    if (!('model' in found)) return;
    const { model } = found;

    const candidates = loadCandidates(deps.store, deps.health, model.id, Date.now(), deps.lookupCache);
    if (candidates.length === 0) {
      const degradedCount = countDegradedLines(deps.store, model.id);
      const message =
        degradedCount > 0 ? degradedNoRouteMessage(model.name, degradedCount) : `模型 ${model.name} 暂无可用线路。`;
      sendGatewayError(res, 503, message, 'api_error', 'no_available_route', null);
      logUnroutedFailure(deps, req, 'messages', model.name, stream, 503, message);
      return;
    }

    const start = effectiveStrategy(model) === 'round_robin' ? deps.roundRobin.next(model.id) : 0;
    const ordered = applyAffinity(
      deps,
      req,
      apiKey,
      model,
      payload,
      orderCandidates(candidates, effectiveStrategy(model), start, Math.random, (id) => deps.inflight.count(id)),
    );
    await dispatchRequest(
      deps,
      { req, res, endpoint: 'messages', model, stream, body: payload, apiKey, clientFormat: 'anthropic' },
      ordered,
    );
  });

  router.post('/messages/count_tokens', (req, res) => {
    const apiKey = req.apiKey!;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.model === 'string' && body.model.trim()) {
      const found = requireModel(res, apiKey, body.model);
      if (!('model' in found)) return;
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    let tokens = estimateAnthropicTokens(body.system);
    for (const message of messages) tokens += estimateAnthropicTokens(message) + 4;
    tokens += estimateAnthropicTokens(body.tools);
    res.json({ input_tokens: Math.max(1, Math.round(tokens)) });
  });

  // Unknown /v1 route -> OpenAI-style 404
  router.use((req, res) => {
    sendGatewayError(
      res,
      404,
      `接口 ${req.method} ${req.baseUrl}${req.path} 不存在。当前支持 GET /v1/models、POST /v1/chat/completions、POST /v1/embeddings、POST /v1/messages、POST /v1/responses、POST /v1/images/generations。`,
      'invalid_request_error',
      'not_found',
    );
  });

  // Safety net: async/body-parser errors from this router are forwarded to the global error handler.
  router.use((error: unknown, _req: Request, res: Response, next: (err?: unknown) => void) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    sendGatewayError(res, 500, `网关内部错误：${errorMessage(error)}`, 'api_error', 'internal_error');
  });

  return router;
}
