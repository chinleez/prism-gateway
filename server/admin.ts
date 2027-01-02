import { randomUUID } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { AppConfig } from './config.js';
import {
  generateApiKey,
  hashPassword,
  randomToken,
  secretHint,
  sha256Hex,
  verifyPassword,
  type SecretBox,
} from './crypto.js';
import type {
  ApiKeyRow,
  DbParam,
  ModelRow,
  ProviderRow,
  ProviderType,
  RequestLogRow,
  RouteRow,
  RoutingStrategy,
  Store,
} from './db.js';
import { findPresetPrice, resolvePrice, toEffectivePrice } from './pricing.js';
import type { OpenRouterCatalog } from './openrouter-pricing.js';
import { parseRateLimitSnapshotJson, rateLimitSnapshotToDto } from './gateway/quota-limits.js';
import {
  buildProviderProbe,
  extractRemoteModelIds,
  extractSupportedEndpointsMap,
  probeErrorMessage,
  ProviderSecretError,
  resolveProvider,
} from './gateway/adapters.js';
import type { HealthRegistry, RouteHealthSnapshot } from './gateway/health.js';
import { parseAllowedModels } from './gateway/gateway.js';
import type { AccountRecoveryManager } from './gateway/recovery.js';
import type { UpdateManager } from './update.js';
import type { InflightTracker, RoundRobinCounters } from './gateway/router.js';
import {
  errorMessage,
  HttpError,
  parseBody,
  redactSecrets,
  sendAdminError,
  truncate,
} from './http.js';

export interface AdminDeps {
  store: Store;
  box: SecretBox | null;
  health: HealthRegistry;
  recovery: AccountRecoveryManager;
  updates: UpdateManager;
  roundRobin: RoundRobinCounters;
  affinity?: import('./gateway/router.js').SessionAffinityStore;
  inflight: InflightTracker;
  config: AppConfig;
  pricingCatalog?: OpenRouterCatalog;
  fetchUpstream?: import('./gateway/http-agent.js').UpstreamFetch;
  lookupCache?: import('./gateway/lookup-cache.js').GatewayLookupCache;
  statsVersion?: { value: number };
}

const COOKIE_NAME = 'prism_session';
const RESERVED_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'accept', 'content-type']);
const HEADER_NAME_RE = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;
const MODEL_NAME_RE = /^[A-Za-z0-9@][A-Za-z0-9._:/@-]*$/;

const iso = (ms: number | null | undefined): string | null => (ms === null || ms === undefined ? null : new Date(ms).toISOString());
const round1 = (value: number): number => Math.round(value * 10) / 10;

// TPS = output tokens / generation time.
// Streaming generation time excludes TTFT (first_token_ms); a 50ms floor avoids tiny-sample blowups.
const TPS_FILTER = 'success = 1 AND completion_tokens IS NOT NULL AND completion_tokens > 0';
const TPS_GEN_MS_SQL = `CASE WHEN stream = 1 AND first_token_ms IS NOT NULL
  THEN MAX(50, COALESCE(upstream_latency_ms, latency_ms) - first_token_ms)
  ELSE MAX(50, COALESCE(upstream_latency_ms, latency_ms)) END`;

interface TpsAggregateRow {
  output_tokens: number | null;
  gen_ms: number | null;
  tps_samples: number | null;
  avg_ttft: number | null;
}

const TPS_SELECT_COLUMNS = `
  COALESCE(SUM(CASE WHEN ${TPS_FILTER} THEN completion_tokens ELSE 0 END), 0) AS output_tokens,
  COALESCE(SUM(CASE WHEN ${TPS_FILTER} THEN ${TPS_GEN_MS_SQL} ELSE 0 END), 0) AS gen_ms,
  COALESCE(SUM(CASE WHEN ${TPS_FILTER} THEN 1 ELSE 0 END), 0) AS tps_samples,
  AVG(CASE WHEN stream = 1 AND success = 1 AND first_token_ms IS NOT NULL THEN first_token_ms END) AS avg_ttft
`;

interface CacheAggregateRow {
  cached_tokens: number;
  cache_write_tokens: number;
  cache_prompt_tokens: number;
  cache_requests: number;
}

const CACHE_SELECT_COLUMNS = `
  COALESCE(SUM(COALESCE(cached_tokens, 0)), 0) AS cached_tokens,
  COALESCE(SUM(COALESCE(cache_write_tokens, 0)), 0) AS cache_write_tokens,
  COALESCE(SUM(CASE WHEN cached_tokens IS NOT NULL THEN COALESCE(prompt_tokens, 0) ELSE 0 END), 0) AS cache_prompt_tokens,
  COALESCE(SUM(CASE WHEN cached_tokens IS NOT NULL THEN 1 ELSE 0 END), 0) AS cache_requests
`;

function cacheSummary(row: Partial<CacheAggregateRow> | null | undefined) {
  const cachedTokens = row && row.cached_tokens != null ? Number(row.cached_tokens) : 0;
  const cacheWriteTokens = row && row.cache_write_tokens != null ? Number(row.cache_write_tokens) : 0;
  const cachePromptTokens = row && row.cache_prompt_tokens != null ? Number(row.cache_prompt_tokens) : 0;
  const cacheMeasuredRequests = row && row.cache_requests != null ? Number(row.cache_requests) : 0;
  return {
    cachedTokens,
    cacheWriteTokens,
    cacheHitRate: cachePromptTokens > 0 ? Math.min(1, cachedTokens / cachePromptTokens) : null,
    cacheMeasuredRequests,
  };
}

function tpsSummary(row: TpsAggregateRow | undefined): { tps: number | null; tpsSamples: number; avgTtftMs: number | null } {
  const outputTokens = Number(row?.output_tokens ?? 0);
  const genMs = Number(row?.gen_ms ?? 0);
  const samples = Number(row?.tps_samples ?? 0);
  return {
    tps: samples > 0 && outputTokens > 0 && genMs > 0 ? round1(outputTokens / (genMs / 1000)) : null,
    tpsSamples: samples,
    avgTtftMs: row?.avg_ttft !== null && row?.avg_ttft !== undefined ? Math.round(Number(row.avg_ttft)) : null,
  };
}

function getCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      const raw = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return null;
}

function clientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

// ---------------------------------------------------------------------------
// Validation schemas
// ---------------------------------------------------------------------------

const baseUrlSchema = z
  .string({ error: '请输入 Base URL' })
  .trim()
  .min(1, '请输入 Base URL')
  .max(500, 'Base URL 最多 500 个字符')
  .refine((value) => {
    try {
      const url = new URL(value);
      return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === '';
    } catch {
      return false;
    }
  }, '请输入合法的 http(s) URL（不要在地址中携带用户名密码）')
  .transform((value) => value.replace(/\/+$/, ''));

const extraHeadersSchema = z
  .record(z.string(), z.string().max(4000, '请求头的值最多 4000 个字符'), { error: '额外请求头必须是 JSON 对象' })
  .refine((obj) => Object.keys(obj).length <= 30, '最多配置 30 个额外请求头')
  .transform((obj, ctx) => {
    const normalized: Record<string, string> = {};
    for (const [rawKey, value] of Object.entries(obj)) {
      const key = rawKey.trim().toLowerCase();
      if (!HEADER_NAME_RE.test(key)) {
        ctx.addIssue({ code: 'custom', message: `请求头名称不合法：${rawKey || '(空)'}` });
        return z.NEVER;
      }
      if (RESERVED_HEADERS.has(key)) {
        ctx.addIssue({ code: 'custom', message: `请求头 ${key} 由网关管理，无需额外配置` });
        return z.NEVER;
      }
      normalized[key] = value;
    }
    return normalized;
  });

const providerTypeSchema = z.enum(['openai', 'anthropic'], { error: '供应商类型必须是 openai 或 anthropic' });

const createProviderSchema = z.object({
  name: z.string({ error: '请输入名称' }).trim().min(1, '名称不能为空').max(60, '名称最多 60 个字符'),
  type: providerTypeSchema,
  baseUrl: baseUrlSchema,
  apiKey: z.string().max(1000, 'API Key 过长').optional(),
  extraHeaders: extraHeadersSchema.optional(),
  timeoutMs: z.number({ error: '超时时间必须是数字' }).int('超时时间必须是整数').min(1000, '超时时间至少 1000ms').max(600000, '超时时间最多 600000ms').default(60000),
  enabled: z.boolean().default(true),
});

const updateProviderSchema = z.object({
  name: z.string().trim().min(1, '名称不能为空').max(60, '名称最多 60 个字符').optional(),
  type: providerTypeSchema.optional(),
  baseUrl: baseUrlSchema.optional(),
  apiKey: z.string().max(1000, 'API Key 过长').optional(),
  extraHeaders: extraHeadersSchema.optional(),
  timeoutMs: z.number().int('超时时间必须是整数').min(1000, '超时时间至少 1000ms').max(600000, '超时时间最多 600000ms').optional(),
  enabled: z.boolean().optional(),
});

const balanceModeSchema = z
  .enum(['least_inflight', 'weighted', 'round_robin'], {
    error: '负载均衡模式必须是 least_inflight、weighted 或 round_robin',
  })
  .nullable();
const strategySchema = z.enum(['priority', 'weighted', 'round_robin'], {
  error: '路由策略必须是 priority、weighted 或 round_robin',
});

const modelPriceFieldSchema = (label: string) =>
  z.number({ error: `${label}必须是数字` }).min(0, `${label}不能小于 0`).max(1_000_000, `${label}数值过大`).nullable().optional();

function assertValidPricePair(input: number | null, output: number | null): void {
  if ((input === null) !== (output === null)) {
    throw new HttpError(400, '自定义单价需同时填写「输入单价」和「输出单价」，或全部留空使用自动匹配参考价。', 'validation_error', {
      priceInput: '输入与输出单价需同时填写或同时留空',
      priceOutput: '输入与输出单价需同时填写或同时留空',
    });
  }
}

const modelPriceShape = {
  priceInput: modelPriceFieldSchema('输入单价'),
  priceOutput: modelPriceFieldSchema('输出单价'),
  priceCacheRead: modelPriceFieldSchema('缓存命中单价'),
  priceCacheWrite: modelPriceFieldSchema('缓存写入单价'),
};

const createModelSchema = z.object({
  name: z
    .string({ error: '请输入模型名称' })
    .trim()
    .min(1, '模型名称不能为空')
    .max(100, '模型名称最多 100 个字符')
    .regex(MODEL_NAME_RE, '模型名称只能包含字母、数字及 . _ : / @ -，且不能包含空格'),
  displayName: z.string().trim().max(80, '显示名称最多 80 个字符').optional(),
  description: z.string().trim().max(300, '描述最多 300 个字符').optional(),
  strategy: strategySchema.default('priority'),
  balanceMode: balanceModeSchema.optional(),
  ...modelPriceShape,
  enabled: z.boolean().default(true),
});

const updateModelSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, '模型名称不能为空')
    .max(100, '模型名称最多 100 个字符')
    .regex(MODEL_NAME_RE, '模型名称只能包含字母、数字及 . _ : / @ -，且不能包含空格')
    .optional(),
  displayName: z.string().trim().max(80, '显示名称最多 80 个字符').optional(),
  description: z.string().trim().max(300, '描述最多 300 个字符').optional(),
  strategy: strategySchema.optional(),
  balanceMode: balanceModeSchema.optional(),
  ...modelPriceShape,
  enabled: z.boolean().optional(),
});

const createRouteSchema = z.object({
  providerId: z.string({ error: '请选择供应商' }).min(1, '请选择供应商'),
  upstreamModel: z.string({ error: '请输入上游模型名' }).trim().min(1, '请输入上游模型名').max(200, '上游模型名最多 200 个字符'),
  priority: z.number({ error: '优先级必须是数字' }).int('优先级必须是整数').min(1, '优先级最小为 1').max(9999, '优先级最大为 9999').default(1),
  weight: z.number({ error: '权重必须是数字' }).int('权重必须是整数').min(1, '权重最小为 1').max(1000, '权重最大为 1000').default(1),
  concurrencyLimit: z.number({ error: '并发上限必须是数字' }).int('并发上限必须是整数').min(0, '并发上限不能小于 0（0 为不限制）').max(10000, '并发上限最大为 10000').default(0),
  upstreamFormat: z.enum(['openai', 'anthropic']).nullable().optional(),
  enabled: z.boolean().default(true),
});

const importModelsSchema = z.object({
  upstreamModels: z
    .array(z.string().trim().min(1, '上游模型名不能为空').max(200, '上游模型名过长'), { error: 'upstreamModels 必须是字符串数组' })
    .min(1, '请至少选择一个模型')
    .max(500, '单次最多导入 500 个模型'),
  attachToExisting: z.boolean().default(true),
  modelStrategy: strategySchema.default('priority'),
  priority: z.number({ error: '优先级必须是数字' }).int('优先级必须是整数').min(1, '优先级最小为 1').max(9999, '优先级最大为 9999').default(1),
  weight: z.number({ error: '权重必须是数字' }).int('权重必须是整数').min(1, '权重最大为 1000').max(1000, '权重最大为 1000').default(1),
  namePrefix: z.string().trim().max(40, '名称前缀最多 40 个字符').default(''),
  targetModelName: z.string().trim().max(100, '统一模型名最多 100 个字符').optional(),
  balanceMode: balanceModeSchema.optional(),
  upstreamFormat: z.enum(['openai', 'anthropic']).nullable().optional(),
  modelEndpoints: z.record(z.string(), z.array(z.string())).optional(),
});

const updateRouteSchema = z.object({
  modelId: z.string().min(1, '所属模型不存在').optional(),
  providerId: z.string().min(1, '请选择供应商').optional(),
  upstreamModel: z.string().trim().min(1, '请输入上游模型名').max(200, '上游模型名最多 200 个字符').optional(),
  priority: z.number().int('优先级必须是整数').min(1, '优先级最小为 1').max(9999, '优先级最大为 9999').optional(),
  weight: z.number().int('权重必须是整数').min(1, '权重最小为 1').max(1000, '权重最大为 1000').optional(),
  concurrencyLimit: z.number().int('并发上限必须是整数').min(0, '并发上限不能小于 0（0 为不限制）').max(10000, '并发上限最大为 10000').optional(),
  upstreamFormat: z.enum(['openai', 'anthropic']).nullable().optional(),
  enabled: z.boolean().optional(),
});

const routeBatchSchema = z.object({
  routes: z.array(createRouteSchema).min(1, '请至少添加一条线路').max(200, '单次最多添加 200 条线路'),
});

const mergeModelsSchema = z
  .object({
    sourceModelIds: z.array(z.string().min(1)).min(1, '请至少选择一个要收拢的模型').max(100),
    targetModelId: z.string().min(1).optional(),
    newModelName: z.string().trim().min(1).max(100).optional(),
    balanceMode: balanceModeSchema.optional(),
    strategy: strategySchema.optional(),
  })
  .refine((v) => Boolean(v.targetModelId || v.newModelName), { message: '请指定目标模型或填写新模型名称' });

const allowedModelsSchema = z
  .array(z.string().trim().min(1, '模型名不能为空').max(100))
  .max(100, '最多限制 100 个模型');

const createKeySchema = z.object({
  name: z.string({ error: '请输入名称' }).trim().min(1, '名称不能为空').max(60, '名称最多 60 个字符'),
  allowedModels: allowedModelsSchema.optional(),
  rpmLimit: z.number({ error: '每分钟请求上限必须是数字' }).int('每分钟请求上限必须是整数').min(0, '不能小于 0').max(100000, '不能超过 100000').nullable().optional(),
  expiresInDays: z.number({ error: '有效期必须是数字' }).int('有效期必须是整数').min(1, '有效期至少 1 天').max(3650, '有效期最多 3650 天').nullable().optional(),
});

const updateKeySchema = z.object({
  name: z.string().trim().min(1, '名称不能为空').max(60, '名称最多 60 个字符').optional(),
  allowedModels: allowedModelsSchema.optional(),
  rpmLimit: z.number().int('每分钟请求上限必须是整数').min(0, '不能小于 0').max(100000, '不能超过 100000').nullable().optional(),
  enabled: z.boolean().optional(),
});

const loginSchema = z.object({
  username: z.string({ error: '请输入用户名' }).trim().min(1, '请输入用户名').max(100, '用户名过长'),
  password: z.string({ error: '请输入密码' }).min(1, '请输入密码').max(500, '密码过长'),
});

const changePasswordSchema = z.object({
  currentPassword: z.string({ error: '请输入当前密码' }).min(1, '请输入当前密码').max(500),
  newPassword: z.string({ error: '请输入新密码' }).min(8, '新密码至少需要 8 个字符').max(200, '新密码过长'),
});

// ---------------------------------------------------------------------------
// Serializers
// ---------------------------------------------------------------------------

function providerHeaderNames(row: ProviderRow, box?: SecretBox | null): string[] {
  if (row.extra_headers) {
    try {
      const parsed = JSON.parse(row.extra_headers) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return Object.keys(parsed as Record<string, unknown>);
      }
      return [];
    } catch {
      return [];
    }
  }
  if (!row.extra_headers_enc || !box) return [];
  try {
    const parsed = JSON.parse(box.decrypt(row.extra_headers_enc)) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return Object.keys(parsed);
  } catch {
    // Unable to decrypt; expose no names rather than failing the whole listing.
  }
  return [];
}

function providerHealth(store: Store, health: HealthRegistry, providerId: string): { status: 'healthy' | 'degraded'; cooldownRoutes: number; totalRoutes: number } {
  const routes = store.all<Pick<RouteRow, 'id'>>('SELECT id FROM routes WHERE provider_id = ?', providerId);
  const cooldownRoutes = routes.filter((route) => health.isCoolingDown(route.id)).length;
  return { status: cooldownRoutes > 0 ? 'degraded' : 'healthy', cooldownRoutes, totalRoutes: routes.length };
}

function providerDto(
  deps: AdminDeps,
  row: ProviderRow,
  precomputed?: { agg?: TpsAggregateRow & Partial<CacheAggregateRow>; routeIds: string[] },
): Record<string, unknown> {
  const degraded = row.degraded_at !== null && row.degraded_at !== undefined;
  const provider24hRow = precomputed
    ? precomputed.agg
    : deps.store.get<TpsAggregateRow & CacheAggregateRow>(
        `SELECT ${TPS_SELECT_COLUMNS}, ${CACHE_SELECT_COLUMNS} FROM request_logs WHERE provider_id = ? AND created_at >= ?`,
        row.id,
        Date.now() - 24 * 3_600_000,
      );
  const routeIds = precomputed ? precomputed.routeIds : null;
  const cooldownCount = routeIds
    ? routeIds.filter((id) => deps.health.isCoolingDown(id)).length
    : providerHealth(deps.store, deps.health, row.id).cooldownRoutes;
  const totalRoutesCount = routeIds ? routeIds.length : null;
  const tps24h = tpsSummary(provider24hRow);
  const cache24h = cacheSummary(provider24hRow);
  const intervalMs = row.next_probe_at
    ? Math.max(0, row.next_probe_at - Date.now())
    : (row.probe_failures ?? 0) === 0
      ? deps.config.recoveryProbeInitialMs
      : deps.recovery.backoffIntervalMs(row.probe_failures);
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    baseUrl: row.base_url,
    apiKeySet: Boolean(row.api_key),
    apiKeyHint: row.api_key_hint,
    extraHeaderNames: providerHeaderNames(row, deps.box),
    timeoutMs: row.timeout_ms,
    enabled: Boolean(row.enabled),
    routeCount:
      totalRoutesCount !== null
        ? totalRoutesCount
        : deps.store.get<{ count: number }>('SELECT COUNT(*) AS count FROM routes WHERE provider_id = ?', row.id)?.count ?? 0,
    health:
      routeIds !== null
        ? { status: cooldownCount > 0 ? 'degraded' : 'healthy', cooldownRoutes: cooldownCount, totalRoutes: totalRoutesCount }
        : providerHealth(deps.store, deps.health, row.id),
    tps24h: tps24h.tps,
    tpsSamples24h: tps24h.tpsSamples,
    avgTtftMs24h: tps24h.avgTtftMs,
    rateLimits: rateLimitSnapshotToDto(parseRateLimitSnapshotJson(row.rate_limit_snapshot)),
    cachedTokens24h: cache24h.cachedTokens,
    cacheWriteTokens24h: cache24h.cacheWriteTokens,
    cacheHitRate24h: cache24h.cacheHitRate,
    degradation: {
      degraded,
      kind: degraded ? row.degrade_kind : null,
      reason: degraded ? row.degrade_reason : null,
      degradedAt: degraded ? iso(row.degraded_at) : null,
      nextProbeAt: degraded ? iso(row.next_probe_at) : null,
      lastProbeAt: iso(row.last_probe_at),
      lastProbeResult: row.last_probe_result ?? null,
      probeFailures: degraded ? row.probe_failures ?? 0 : 0,
      intervalMs: degraded ? intervalMs : null,
      lastRecoveredAt: iso(row.last_recovered_at ?? null),
      recoveryCount: row.recovery_count ?? 0,
      quotaWindow: (row.quota_window === '5h' || row.quota_window === '7d') ? row.quota_window : null,
      quotaResetAt: iso(row.quota_reset_at ?? null),
    },
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function routeHealthDto(snapshot: RouteHealthSnapshot): Record<string, unknown> {
  return {
    status: snapshot.status,
    failures: snapshot.failures,
    openUntil: iso(snapshot.openUntil),
    lastError: snapshot.lastError,
    lastFailureAt: iso(snapshot.lastFailureAt),
    lastSuccessAt: iso(snapshot.lastSuccessAt),
  };
}

function routeDto(route: RouteRow, provider: ProviderRow | undefined, health: RouteHealthSnapshot, inflight = 0): Record<string, unknown> {
  return {
    id: route.id,
    modelId: route.model_id,
    providerId: route.provider_id,
    providerName: provider?.name ?? '（供应商已删除）',
    providerType: provider?.type ?? 'openai',
    providerEnabled: Boolean(provider?.enabled),
    providerDegraded: Boolean(provider?.degraded_at),
    upstreamModel: route.upstream_model,
    priority: route.priority,
    weight: route.weight,
    concurrencyLimit: route.concurrency_limit ?? 0,
    upstreamFormat: route.upstream_format ?? null,
    enabled: Boolean(route.enabled),
    inflight,
    health: routeHealthDto(health),
    createdAt: iso(route.created_at),
    updatedAt: iso(route.updated_at),
  };
}

function modelDto(
  deps: AdminDeps,
  model: ModelRow,
  providers: Map<string, ProviderRow>,
  routesByModel: Map<string, RouteRow[]>,
): Record<string, unknown> {
  const routes = (routesByModel.get(model.id) ?? []).map((route) =>
    routeDto(route, providers.get(route.provider_id), deps.health.snapshot(route.id), deps.inflight.count(route.id)),
  );
  const rawRoutes = routesByModel.get(model.id) ?? [];
  const firstUpstream = rawRoutes.find((r) => r.enabled)?.upstream_model ?? rawRoutes[0]?.upstream_model ?? null;
  const effectivePrice = resolvePrice(model, firstUpstream, model.name, deps.pricingCatalog);
  return {
    id: model.id,
    name: model.name,
    displayName: model.display_name,
    description: model.description,
    strategy: model.routing_strategy,
    balanceMode: model.balance_mode ?? null,
    priceInput: model.price_input ?? null,
    priceOutput: model.price_output ?? null,
    priceCacheRead: model.price_cache_read ?? null,
    priceCacheWrite: model.price_cache_write ?? null,
    effectivePrice,
    enabled: Boolean(model.enabled),
    routes,
    createdAt: iso(model.created_at),
    updatedAt: iso(model.updated_at),
  };
}

function listModels(deps: AdminDeps): Record<string, unknown>[] {
  const models = deps.store.all<ModelRow>('SELECT * FROM models ORDER BY created_at DESC, name COLLATE NOCASE ASC');
  const providers = new Map(deps.store.all<ProviderRow>('SELECT * FROM providers').map((p) => [p.id, p]));
  const routesByModel = new Map<string, RouteRow[]>();
  for (const route of deps.store.all<RouteRow>('SELECT * FROM routes ORDER BY priority ASC, created_at ASC, id ASC')) {
    const list = routesByModel.get(route.model_id);
    if (list) list.push(route);
    else routesByModel.set(route.model_id, [route]);
  }
  return models.map((model) => modelDto(deps, model, providers, routesByModel));
}

function singleModelDto(deps: AdminDeps, modelId: string): Record<string, unknown> {
  const found = listModels(deps).find((item) => item.id === modelId);
  if (!found) throw new HttpError(404, '模型不存在', 'not_found');
  return found;
}

function apiKeyDto(store: Store, row: ApiKeyRow): Record<string, unknown> {
  const costs = store.get<{ cost24h: number; totalCost: number }>(
    `SELECT
       COALESCE(SUM(CASE WHEN created_at >= ? THEN COALESCE(cost_usd, 0) ELSE 0 END), 0) AS cost24h,
       COALESCE(SUM(COALESCE(cost_usd, 0)), 0) AS totalCost
     FROM request_logs WHERE api_key_id = ?`,
    Date.now() - 24 * 3_600_000,
    row.id,
  );
  return {
    cost24h: costs ? Number(costs.cost24h) : 0,
    totalCost: costs ? Number(costs.totalCost) : 0,
    id: row.id,
    name: row.name,
    keyPrefix: row.key_prefix,
    enabled: Boolean(row.enabled),
    allowedModels: parseAllowedModels(row.allowed_models),
    rpmLimit: row.rpm_limit,
    expiresAt: iso(row.expires_at),
    lastUsedAt: iso(row.last_used_at),
    createdAt: iso(row.created_at),
  };
}

function logDto(row: RequestLogRow): Record<string, unknown> {
  return {
    id: row.id,
    requestId: row.request_id,
    createdAt: iso(row.created_at),
    model: row.model,
    endpoint: row.endpoint,
    providerId: row.provider_id,
    providerName: row.provider_name,
    routeId: row.route_id,
    upstreamModel: row.upstream_model,
    statusCode: row.status_code,
    success: Boolean(row.success),
    latencyMs: row.latency_ms,
    upstreamLatencyMs: row.upstream_latency_ms,
    firstTokenMs: row.first_token_ms,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    totalTokens: row.total_tokens,
    cachedTokens: row.cached_tokens ?? null,
    cacheWriteTokens: row.cache_write_tokens ?? null,
    cacheHitRate:
      row.cached_tokens !== null && row.cached_tokens !== undefined && row.prompt_tokens && row.prompt_tokens > 0
        ? Math.min(1, row.cached_tokens / row.prompt_tokens)
        : null,
    costUsd: row.cost_usd ?? null,
    stream: Boolean(row.stream),
    attempts: row.attempts,
    error: row.error,
    apiKeyId: row.api_key_id,
    apiKeyName: row.api_key_name,
  };
}

function normalizeAllowedModels(deps: AdminDeps, input: string[] | undefined): string | null {
  if (input === undefined) return null;
  const unique = [...new Set(input.map((name) => name.trim()).filter(Boolean))];
  if (unique.length === 0) return null;
  const existing = new Set(deps.store.all<{ name: string }>('SELECT name FROM models').map((m) => m.name.toLowerCase()));
  const missing = unique.filter((name) => !existing.has(name.toLowerCase()));
  if (missing.length > 0) {
    throw new HttpError(400, `allowedModels 中包含不存在的模型：${missing.join('、')}`, 'validation_error', {
      allowedModels: '包含不存在的模型',
    });
  }
  return JSON.stringify(unique);
}

function normalizeRpm(value: number | null | undefined, fallback: number | null): number | null {
  if (value === undefined) return fallback;
  if (value === null || value === 0) return null;
  return value;
}

function describeFetchFailure(error: unknown): string {
  const err = error as { name?: string; message?: string; cause?: { code?: string; message?: string } } | undefined;
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return '请求超时（10 秒）';
  const code = err?.cause?.code;
  const detail = err?.cause?.message || err?.message || String(error);
  return code ? `${code}: ${detail}` : detail;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export function createAdminRouter(deps: AdminDeps): Router {
  const router = Router();
  const { store, box, health, config } = deps;
  const loginFailures = new Map<string, number[]>();

  const sessionCookie = (token: string, maxAgeMs: number): string => {
    const parts = [
      `${COOKIE_NAME}=${token}`,
      'HttpOnly',
      'Path=/',
      'SameSite=Strict',
      `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
    ];
    if (config.cookieSecure) parts.push('Secure');
    return parts.join('; ');
  };
  const clearCookie = (): string => {
    const parts = [`${COOKIE_NAME}=`, 'HttpOnly', 'Path=/', 'SameSite=Strict', 'Max-Age=0'];
    if (config.cookieSecure) parts.push('Secure');
    return parts.join('; ');
  };

  const createSession = (res: Response, username: string): void => {
    const token = randomToken(32);
    const now = Date.now();
    const expiresAt = now + config.sessionTtlMs;
    store.run('DELETE FROM sessions WHERE expires_at <= ?', now);
    store.run(
      'INSERT INTO sessions (token_hash, username, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)',
      sha256Hex(token),
      username,
      now,
      expiresAt,
      now,
    );
    res.setHeader('Set-Cookie', sessionCookie(token, config.sessionTtlMs));
  };

  // Simple same-origin guard for state-changing admin calls (in addition to SameSite=Strict).
  router.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      next();
      return;
    }
    const origin = req.headers.origin;
    if (!origin) {
      next();
      return;
    }
    try {
      if (new URL(origin).host === req.headers.host) {
        next();
        return;
      }
    } catch {
      // fall through
    }
    sendAdminError(res, 403, '跨站请求被拒绝。', 'csrf_rejected');
  });

  // -------------------------------------------------------------------------
  // Auth
  // -------------------------------------------------------------------------

  router.post('/auth/login', (req, res) => {
    const input = parseBody(loginSchema, req.body);
    const ip = clientIp(req);
    const now = Date.now();
    const recent = (loginFailures.get(ip) ?? []).filter((ts) => now - ts < 5 * 60 * 1000);
    if (recent.length >= 10) {
      const retrySeconds = Math.max(1, Math.ceil((recent[0] + 5 * 60 * 1000 - now) / 1000));
      res.setHeader('Retry-After', String(retrySeconds));
      sendAdminError(res, 429, `登录尝试过于频繁，请在 ${retrySeconds} 秒后再试。`, 'too_many_attempts');
      return;
    }

    const username = store.getSetting('admin_username') ?? 'admin';
    const passwordHash = store.getSetting('admin_password_hash') ?? '';
    const valid = input.username === username && verifyPassword(input.password, passwordHash);
    if (!valid) {
      recent.push(now);
      loginFailures.set(ip, recent);
      sendAdminError(res, 401, '用户名或密码错误。', 'invalid_credentials');
      return;
    }

    loginFailures.delete(ip);
    createSession(res, username);
    res.json({
      username,
      usingDefaultPassword: store.getSetting('using_default_password') === '1',
    });
  });

  router.post('/auth/logout', (req, res) => {
    const token = getCookie(req, COOKIE_NAME);
    if (token) store.run('DELETE FROM sessions WHERE token_hash = ?', sha256Hex(token));
    res.setHeader('Set-Cookie', clearCookie());
    res.json({ ok: true });
  });

  const requireAdmin = (req: Request, res: Response, next: NextFunction): void => {
    const token = getCookie(req, COOKIE_NAME);
    if (!token) {
      sendAdminError(res, 401, '未登录或会话已过期，请重新登录。', 'unauthorized');
      return;
    }
    const sessionHash = sha256Hex(token);
    const session = store.get<{ token_hash: string; username: string; expires_at: number; last_seen_at: number }>(
      'SELECT token_hash, username, expires_at, last_seen_at FROM sessions WHERE token_hash = ?',
      sessionHash,
    );
    const now = Date.now();
    if (!session || session.expires_at <= now) {
      if (session) store.run('DELETE FROM sessions WHERE token_hash = ?', sessionHash);
      res.setHeader('Set-Cookie', clearCookie());
      sendAdminError(res, 401, '未登录或会话已过期，请重新登录。', 'unauthorized');
      return;
    }
    if (now - session.last_seen_at > 60_000) {
      store.run('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?', now, sessionHash);
    }
    req.admin = { username: session.username, sessionHash };
    next();
  };

  router.get('/auth/me', requireAdmin, (req, res) => {
    res.json({
      username: req.admin!.username,
      usingDefaultPassword: store.getSetting('using_default_password') === '1',
    });
  });

  router.post('/auth/change-password', requireAdmin, (req, res) => {
    const input = parseBody(changePasswordSchema, req.body);
    const hash = store.getSetting('admin_password_hash') ?? '';
    if (!verifyPassword(input.currentPassword, hash)) {
      throw new HttpError(400, '当前密码不正确。', 'invalid_current_password', { currentPassword: '当前密码不正确' });
    }
    if (input.newPassword === input.currentPassword) {
      throw new HttpError(400, '新密码不能与当前密码相同。', 'validation_error', { newPassword: '新密码不能与当前密码相同' });
    }
    store.setSetting('admin_password_hash', hashPassword(input.newPassword));
    store.setSetting('using_default_password', input.newPassword === 'admin123' ? '1' : '0');
    store.run('DELETE FROM sessions');
    createSession(res, req.admin!.username);
    res.json({
      ok: true,
      username: req.admin!.username,
      usingDefaultPassword: store.getSetting('using_default_password') === '1',
    });
  });

  // Everything below requires an authenticated admin session.
  router.use(requireAdmin);

  // Short-TTL cache for heavy dashboard reads, cleared immediately after any admin mutation.
  const readCache = new Map<string, { at: number; statsV: number; data: unknown }>();
  const READ_CACHE_TTL_MS = 2_000;
  router.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      next();
      return;
    }
    res.on('finish', () => {
      readCache.clear();
      deps.lookupCache?.invalidate();
    });
    next();
  });

  const cachedJson = (key: string, compute: () => unknown, res: { json: (body: unknown) => void }): void => {
    const now = Date.now();
    const currentStatsV = deps.statsVersion?.value ?? 0;
    const hit = readCache.get(key);
    if (hit && hit.statsV === currentStatsV && now - hit.at < READ_CACHE_TTL_MS) {
      res.json(hit.data);
      return;
    }
    const data = compute();
    readCache.set(key, { at: now, statsV: currentStatsV, data });
    res.json(data);
  };

  // -------------------------------------------------------------------------
  // Providers
  // -------------------------------------------------------------------------

  const getProviderOrThrow = (id: string): ProviderRow => {
    const row = store.get<ProviderRow>('SELECT * FROM providers WHERE id = ?', id);
    if (!row) throw new HttpError(404, '供应商不存在或已被删除。', 'not_found');
    return row;
  };

  const providerRouteIds = (providerId: string): string[] =>
    store.all<{ id: string }>('SELECT id FROM routes WHERE provider_id = ?', providerId).map((r) => r.id);

  router.get('/providers', (_req, res) => {
    cachedJson('providers', () => {
      const rows = store.all<ProviderRow>('SELECT * FROM providers ORDER BY created_at DESC');
      const aggRows = store.all<TpsAggregateRow & CacheAggregateRow & { provider_id: string }>(
        `SELECT provider_id, ${TPS_SELECT_COLUMNS}, ${CACHE_SELECT_COLUMNS}
           FROM request_logs INDEXED BY idx_logs_created
          WHERE created_at >= ? AND provider_id IS NOT NULL
          GROUP BY provider_id`,
        Date.now() - 24 * 3_600_000,
      );
      const aggByProvider = new Map(aggRows.map((r) => [r.provider_id, r]));
      const routeIdsByProvider = new Map<string, string[]>();
      for (const r of store.all<{ id: string; provider_id: string }>('SELECT id, provider_id FROM routes')) {
        const list = routeIdsByProvider.get(r.provider_id) ?? [];
        list.push(r.id);
        routeIdsByProvider.set(r.provider_id, list);
      }
      return rows.map((row) =>
        providerDto(deps, row, {
          agg: aggByProvider.get(row.id),
          routeIds: routeIdsByProvider.get(row.id) ?? [],
        }),
      );
    }, res);
  });

  router.post('/providers', (req, res) => {
    const input = parseBody(createProviderSchema, req.body);
    const duplicate = store.get<{ id: string }>('SELECT id FROM providers WHERE name = ?', input.name);
    if (duplicate) throw new HttpError(409, `供应商名称「${input.name}」已存在。`, 'duplicate_name', { name: '名称已存在' });

    const id = randomUUID();
    const now = Date.now();
    const apiKey = (input.apiKey ?? '').trim();
    const plainKey = apiKey.length > 0 ? apiKey : null;
    const headers = input.extraHeaders ?? {};
    const headersJson = Object.keys(headers).length > 0 ? JSON.stringify(headers) : null;

    store.run(
      `INSERT INTO providers (id, name, type, base_url, api_key, api_key_hint, extra_headers, timeout_ms, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      input.type,
      input.baseUrl,
      plainKey,
      apiKey.length > 0 ? secretHint(apiKey) : null,
      headersJson,
      input.timeoutMs,
      input.enabled ? 1 : 0,
      now,
      now,
    );
    res.status(201).json(providerDto(deps, getProviderOrThrow(id)));
  });

  router.patch('/providers/:id', (req, res) => {
    const existing = getProviderOrThrow(req.params.id);
    const input = parseBody(updateProviderSchema, req.body);

    if (input.name !== undefined) {
      const duplicate = store.get<{ id: string }>('SELECT id FROM providers WHERE name = ? AND id != ?', input.name, existing.id);
      if (duplicate) throw new HttpError(409, `供应商名称「${input.name}」已存在。`, 'duplicate_name', { name: '名称已存在' });
    }

    let plainKey = existing.api_key;
    let apiKeyHint = existing.api_key_hint;
    if (input.apiKey !== undefined) {
      const apiKey = input.apiKey.trim();
      plainKey = apiKey.length > 0 ? apiKey : null;
      apiKeyHint = apiKey.length > 0 ? secretHint(apiKey) : null;
    }

    let headersJson = existing.extra_headers;
    if (input.extraHeaders !== undefined) {
      headersJson = Object.keys(input.extraHeaders).length > 0 ? JSON.stringify(input.extraHeaders) : null;
    }

    store.run(
      `UPDATE providers
          SET name = ?, type = ?, base_url = ?, api_key = ?, api_key_hint = ?, extra_headers = ?,
              api_key_enc = NULL, extra_headers_enc = NULL,
              timeout_ms = ?, enabled = ?, updated_at = ?
        WHERE id = ?`,
      input.name ?? existing.name,
      input.type ?? existing.type,
      input.baseUrl ?? existing.base_url,
      plainKey,
      apiKeyHint,
      headersJson,
      input.timeoutMs ?? existing.timeout_ms,
      input.enabled === undefined ? existing.enabled : input.enabled ? 1 : 0,
      Date.now(),
      existing.id,
    );
    const connectionChanged =
      input.apiKey !== undefined ||
      input.baseUrl !== undefined ||
      input.extraHeaders !== undefined ||
      input.type !== undefined;
    if (connectionChanged) {
      // New credentials or endpoint may fix the underlying failure: un-degrade immediately.
      deps.recovery.clearDegradation(existing.id, true);
    }
    health.resetProvider(existing.id, providerRouteIds(existing.id));
    res.json(providerDto(deps, getProviderOrThrow(existing.id)));
  });

  router.post('/providers/:id/probe', async (req, res) => {
    const existing = getProviderOrThrow(req.params.id);
    const result = await deps.recovery.probeNow(existing.id);
    res.json({
      ok: result.ok,
      recovered: result.recovered,
      httpStatus: result.httpStatus,
      latencyMs: result.latencyMs,
      message: result.message,
      provider: providerDto(deps, getProviderOrThrow(existing.id)),
    });
  });

  router.post('/providers/:id/recover', (req, res) => {
    const existing = getProviderOrThrow(req.params.id);
    deps.recovery.manualRecover(existing.id);
    res.json(providerDto(deps, getProviderOrThrow(existing.id)));
  });

  router.post('/providers/:id/degrade', (req, res) => {
    const existing = getProviderOrThrow(req.params.id);
    deps.recovery.manualDegrade(existing.id);
    res.json(providerDto(deps, getProviderOrThrow(existing.id)));
  });

  router.delete('/providers/:id', (req, res) => {
    const existing = getProviderOrThrow(req.params.id);
    health.resetProvider(existing.id, providerRouteIds(existing.id));
    store.run('DELETE FROM providers WHERE id = ?', existing.id);
    res.json({ ok: true });
  });

  router.post('/providers/:id/test', async (req, res) => {
    const existing = getProviderOrThrow(req.params.id);
    const started = Date.now();
    let resolved;
    try {
      resolved = resolveProvider(existing, box);
    } catch (error) {
      res.json({ ok: false, httpStatus: null, latencyMs: 0, message: errorMessage(error) });
      return;
    }
    const probe = buildProviderProbe(resolved);
    try {
      const response = await (deps.fetchUpstream ?? fetch)(probe.url, { headers: probe.headers, signal: AbortSignal.timeout(10_000) });
      const text = await response.text();
      const latencyMs = Date.now() - started;
      if (!response.ok) {
        res.json({
          ok: false,
          httpStatus: response.status,
          latencyMs,
          message: probeErrorMessage(response.status, text),
        });
        return;
      }
      let modelCount = 0;
      try {
        modelCount = extractRemoteModelIds(JSON.parse(text)).length;
      } catch {
        // Some compatible providers return a non-standard body on /models; auth still succeeded.
      }
      health.resetProvider(existing.id, providerRouteIds(existing.id));
      res.json({ ok: true, httpStatus: response.status, latencyMs, modelCount });
    } catch (error) {
      res.json({
        ok: false,
        httpStatus: null,
        latencyMs: Date.now() - started,
        message: `连接失败：${truncate(redactSecrets(describeFetchFailure(error)), 280)}`,
      });
    }
  });

  router.get('/providers/:id/remote-models', async (req, res) => {
    const existing = getProviderOrThrow(req.params.id);
    let resolved;
    try {
      resolved = resolveProvider(existing, box);
    } catch (error) {
      throw new HttpError(400, error instanceof ProviderSecretError ? error.message : errorMessage(error), 'secret_error');
    }
    const probe = buildProviderProbe(resolved);
    try {
      const response = await (deps.fetchUpstream ?? fetch)(probe.url, { headers: probe.headers, signal: AbortSignal.timeout(10_000) });
      const text = await response.text();
      if (!response.ok) {
        throw new HttpError(502, `获取上游模型列表失败：${probeErrorMessage(response.status, text)}`, 'upstream_error');
      }
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new HttpError(502, '上游 /models 返回了非 JSON 响应，请手动填写模型名。', 'upstream_error');
      }
      res.json({ models: extractRemoteModelIds(payload), endpoints: extractSupportedEndpointsMap(payload) });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, `获取上游模型列表失败：${truncate(redactSecrets(describeFetchFailure(error)), 200)}`, 'upstream_error');
    }
  });

  const inferUpstreamFormat = (eps: string[] | undefined): 'openai' | 'anthropic' | null => {
    if (!Array.isArray(eps) || eps.length === 0) return null;
    const norm = eps.map((e) => String(e).toLowerCase().replace(/\/+$/, ''));
    const hasChat = norm.some((e) => e.endsWith('/chat/completions'));
    const hasMessages = norm.some((e) => e.endsWith('/messages'));
    if (hasChat) return 'openai';
    if (hasMessages) return 'anthropic';
    return null;
  };

  router.post('/providers/:id/import-models', async (req, res) => {
    const provider = getProviderOrThrow(req.params.id);
    const input = parseBody(importModelsSchema, req.body);

    // Resolve supported_endpoints so providers like Command Code (Claude on /messages only) get correct per-route format.
    let endpointsMap: Record<string, string[]> = { ...(input.modelEndpoints ?? {}) };
    if (Object.keys(endpointsMap).length === 0 && /commandcode\.ai/i.test(provider.base_url)) {
      try {
        const resolved = resolveProvider(provider, box);
        const probe = buildProviderProbe(resolved);
        const resp = await (deps.fetchUpstream ?? fetch)(probe.url, { headers: probe.headers, signal: AbortSignal.timeout(6_000) });
        if (resp.ok) endpointsMap = extractSupportedEndpointsMap(await resp.json());
      } catch {
        // Best-effort: fall back to explicit input.upstreamFormat or provider default on failure.
      }
    }

    const imported: Array<{ model: string; upstreamModel: string; mode: 'created' | 'appended' }> = [];
    const skipped: Array<{ model: string; reason: string }> = [];
    const failed: Array<{ model: string; message: string }> = [];
    const uniqueUpstream = [...new Set(input.upstreamModels.map((m) => m.trim()).filter(Boolean))];

    const unifiedTarget = input.targetModelName?.trim() || '';
    if (unifiedTarget && (!MODEL_NAME_RE.test(unifiedTarget) || unifiedTarget.length > 100)) {
      throw new HttpError(400, '统一对外模型名格式不正确（仅支持字母、数字及 . _ : / @ -，最长 100 字符）。', 'validation_error', { targetModelName: '格式不正确' });
    }

    for (const upstreamModel of uniqueUpstream) {
      const publicName = unifiedTarget || `${input.namePrefix}${upstreamModel}`.trim();
      try {
        if (!publicName || publicName.length > 100 || !MODEL_NAME_RE.test(publicName)) {
          failed.push({ model: upstreamModel, message: `模型名「${publicName}」含不支持的字符（仅支持字母数字及 . _ : / @ -）` });
          continue;
        }
        store.db.exec('BEGIN');
        try {
          const existingModel = store.get<ModelRow>('SELECT * FROM models WHERE name = ?', publicName);
          let modelId: string;
          let mode: 'created' | 'appended' = 'appended';
          const now = Date.now();

          if (existingModel) {
            if (!input.attachToExisting) {
              store.db.exec('ROLLBACK');
              skipped.push({ model: publicName, reason: '同名对外模型已存在（当前设置为跳过）' });
              continue;
            }
            modelId = existingModel.id;
          } else {
            modelId = randomUUID();
            store.run(
              `INSERT INTO models (id, name, display_name, description, routing_strategy, balance_mode, enabled, created_at, updated_at)
               VALUES (?, ?, NULL, NULL, ?, ?, 1, ?, ?)`,
              modelId,
              publicName,
              input.modelStrategy,
              input.balanceMode ?? null,
              now,
              now,
            );
            mode = 'created';
          }

          const dupRoute = store.get<{ id: string }>(
            'SELECT id FROM routes WHERE model_id = ? AND provider_id = ? AND upstream_model = ?',
            modelId,
            provider.id,
            upstreamModel,
          );
          if (dupRoute) {
            store.db.exec('ROLLBACK');
            skipped.push({ model: publicName, reason: '该供应商下此线路已存在' });
            continue;
          }

          const routeFormat = input.upstreamFormat !== undefined ? input.upstreamFormat : inferUpstreamFormat(endpointsMap[upstreamModel]);
          store.run(
            `INSERT INTO routes (id, model_id, provider_id, upstream_model, priority, weight, upstream_format, enabled, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
            randomUUID(),
            modelId,
            provider.id,
            upstreamModel,
            input.priority,
            input.weight,
            routeFormat,
            now,
            now,
          );
          if (input.balanceMode !== undefined && existingModel) {
            store.run('UPDATE models SET balance_mode = ?, updated_at = ? WHERE id = ?', input.balanceMode, Date.now(), modelId);
          }
          store.db.exec('COMMIT');
          imported.push({ model: publicName, upstreamModel, mode });
        } catch (innerErr) {
          store.db.exec('ROLLBACK');
          throw innerErr;
        }
      } catch (error) {
        failed.push({ model: upstreamModel, message: errorMessage(error) });
      }
    }

    res.json({
      imported,
      skipped,
      failed,
      counts: {
        imported: imported.length,
        created: imported.filter((i) => i.mode === 'created').length,
        appended: imported.filter((i) => i.mode === 'appended').length,
        skipped: skipped.length,
        failed: failed.length,
      },
    });
  });

  // -------------------------------------------------------------------------
  // Models & routes
  // -------------------------------------------------------------------------

  const getModelOrThrow = (id: string): ModelRow => {
    const row = store.get<ModelRow>('SELECT * FROM models WHERE id = ?', id);
    if (!row) throw new HttpError(404, '模型不存在或已被删除。', 'not_found');
    return row;
  };

  const getRouteOrThrow = (id: string): RouteRow => {
    const row = store.get<RouteRow>('SELECT * FROM routes WHERE id = ?', id);
    if (!row) throw new HttpError(404, '线路不存在或已被删除。', 'not_found');
    return row;
  };

  router.get('/models', (_req, res) => {
    res.json(listModels(deps));
  });

  router.post('/models', (req, res) => {
    const input = parseBody(createModelSchema, req.body);
    const duplicate = store.get<{ id: string }>('SELECT id FROM models WHERE name = ?', input.name);
    if (duplicate) throw new HttpError(409, `模型「${input.name}」已存在。`, 'duplicate_name', { name: '模型名称已存在' });

    const priceInput = input.priceInput ?? null;
    const priceOutput = input.priceOutput ?? null;
    assertValidPricePair(priceInput, priceOutput);
    const id = randomUUID();
    const now = Date.now();
    store.run(
      `INSERT INTO models (id, name, display_name, description, routing_strategy, balance_mode, price_input, price_output, price_cache_read, price_cache_write, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      input.displayName ? input.displayName : null,
      input.description ? input.description : null,
      input.strategy,
      input.balanceMode ?? null,
      priceInput,
      priceOutput,
      input.priceCacheRead ?? null,
      input.priceCacheWrite ?? null,
      input.enabled ? 1 : 0,
      now,
      now,
    );
    res.status(201).json(singleModelDto(deps, id));
  });

  router.post('/models/merge', (req, res) => {
    const input = parseBody(mergeModelsSchema, req.body);

    // Collect existing source models.
    const sources = input.sourceModelIds
      .map((id) => store.get<ModelRow>('SELECT * FROM models WHERE id = ?', id))
      .filter((m): m is ModelRow => Boolean(m));
    if (sources.length === 0) throw new HttpError(400, '所选模型都不存在。', 'validation_error');

    let target: ModelRow | undefined;
    if (input.targetModelId) {
      target = getModelOrThrow(input.targetModelId);
    } else if (input.newModelName) {
      if (!MODEL_NAME_RE.test(input.newModelName)) {
        throw new HttpError(400, '统一模型名只能包含字母、数字及 . _ : / @ -。', 'validation_error', { newModelName: '格式不正确' });
      }
      const existingByName = store.get<ModelRow>('SELECT * FROM models WHERE name = ?', input.newModelName);
      target = existingByName;
    }
    if (!target) {
      const id = randomUUID();
      const now = Date.now();
      store.run(
        `INSERT INTO models (id, name, display_name, description, routing_strategy, balance_mode, enabled, created_at, updated_at)
         VALUES (?, ?, NULL, NULL, ?, ?, 1, ?, ?)`,
        id,
        input.newModelName!,
        input.strategy ?? 'priority',
        input.balanceMode === undefined ? 'least_inflight' : input.balanceMode,
        now,
        now,
      );
      target = getModelOrThrow(id);
    }

    const sourceNames = sources.filter((s) => s.id !== target!.id).map((s) => s.name.toLowerCase());
    let movedRoutes = 0;
    let removedModels = 0;

    store.db.exec('BEGIN');
    try {
      for (const source of sources) {
        if (source.id === target.id) continue;
        const sourceRoutes = store.all<RouteRow>('SELECT * FROM routes WHERE model_id = ?', source.id);
        for (const r of sourceRoutes) {
          const dup = store.get<{ id: string }>(
            'SELECT id FROM routes WHERE model_id = ? AND provider_id = ? AND upstream_model = ? AND id != ?',
            target.id,
            r.provider_id,
            r.upstream_model,
            r.id,
          );
          if (dup) {
            health.reset(r.id);
            store.run('DELETE FROM routes WHERE id = ?', r.id);
          } else {
            store.run('UPDATE routes SET model_id = ?, updated_at = ? WHERE id = ?', target.id, Date.now(), r.id);
            movedRoutes += 1;
          }
        }
        deps.roundRobin.reset(source.id);
        store.run('DELETE FROM models WHERE id = ?', source.id);
        removedModels += 1;
      }

      if (sourceNames.length > 0) {
        const keys = store.all<ApiKeyRow>('SELECT * FROM api_keys WHERE allowed_models IS NOT NULL');
        for (const key of keys) {
          const allowed = parseAllowedModels(key.allowed_models);
          const next: string[] = [];
          for (const name of allowed) {
            const replacement = sourceNames.includes(name.toLowerCase()) ? target.name : name;
            if (!next.some((n) => n.toLowerCase() === replacement.toLowerCase())) next.push(replacement);
          }
          store.run('UPDATE api_keys SET allowed_models = ? WHERE id = ?', JSON.stringify(next), key.id);
        }
      }

      const inheritPriceSource = target.price_input === null ? sources.find((s) => s.price_input !== null) : undefined;
      store.run(
        `UPDATE models SET routing_strategy = ?, balance_mode = ?,
            price_input = ?, price_output = ?, price_cache_read = ?, price_cache_write = ?,
            enabled = 1, updated_at = ? WHERE id = ?`,
        input.strategy ?? target.routing_strategy,
        input.balanceMode === undefined ? target.balance_mode : input.balanceMode,
        inheritPriceSource ? inheritPriceSource.price_input : target.price_input,
        inheritPriceSource ? inheritPriceSource.price_output : target.price_output,
        inheritPriceSource ? inheritPriceSource.price_cache_read : target.price_cache_read,
        inheritPriceSource ? inheritPriceSource.price_cache_write : target.price_cache_write,
        Date.now(),
        target.id,
      );
      deps.roundRobin.reset(target.id);
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }

    res.json({ target: singleModelDto(deps, target.id), removedModels, movedRoutes });
  });

  router.patch('/models/:id', (req, res) => {
    const existing = getModelOrThrow(req.params.id);
    const input = parseBody(updateModelSchema, req.body);
    if (input.name !== undefined && input.name.toLowerCase() !== existing.name.toLowerCase()) {
      const duplicate = store.get<{ id: string }>('SELECT id FROM models WHERE name = ? AND id != ?', input.name, existing.id);
      if (duplicate) throw new HttpError(409, `模型「${input.name}」已存在。`, 'duplicate_name', { name: '模型名称已存在' });
      // Renaming a model makes existing key restrictions stale; keep them aligned.
      const keys = store.all<ApiKeyRow>('SELECT * FROM api_keys WHERE allowed_models IS NOT NULL');
      for (const key of keys) {
        const allowed = parseAllowedModels(key.allowed_models);
        const idx = allowed.findIndex((name) => name.toLowerCase() === existing.name.toLowerCase());
        if (idx !== -1) {
          allowed[idx] = input.name;
          store.run('UPDATE api_keys SET allowed_models = ? WHERE id = ?', JSON.stringify([...new Set(allowed)]), key.id);
        }
      }
    }
    const nextPriceInput = input.priceInput === undefined ? existing.price_input : input.priceInput;
    const nextPriceOutput = input.priceOutput === undefined ? existing.price_output : input.priceOutput;
    assertValidPricePair(nextPriceInput, nextPriceOutput);
    const nextPriceCacheRead = nextPriceInput === null ? null : (input.priceCacheRead === undefined ? existing.price_cache_read : input.priceCacheRead);
    const nextPriceCacheWrite = nextPriceInput === null ? null : (input.priceCacheWrite === undefined ? existing.price_cache_write : input.priceCacheWrite);
    store.run(
      `UPDATE models
          SET name = ?, display_name = ?, description = ?, routing_strategy = ?, balance_mode = ?,
              price_input = ?, price_output = ?, price_cache_read = ?, price_cache_write = ?,
              enabled = ?, updated_at = ?
        WHERE id = ?`,
      input.name ?? existing.name,
      input.displayName === undefined ? existing.display_name : input.displayName || null,
      input.description === undefined ? existing.description : input.description || null,
      input.strategy ?? existing.routing_strategy,
      input.balanceMode === undefined ? existing.balance_mode : input.balanceMode,
      nextPriceInput,
      nextPriceOutput,
      nextPriceCacheRead,
      nextPriceCacheWrite,
      input.enabled === undefined ? existing.enabled : input.enabled ? 1 : 0,
      Date.now(),
      existing.id,
    );
    if (input.strategy !== undefined || input.balanceMode !== undefined) deps.roundRobin.reset(existing.id);
    res.json(singleModelDto(deps, existing.id));
  });

  router.delete('/models/:id', (req, res) => {
    const existing = getModelOrThrow(req.params.id);
    const routeIds = store.all<{ id: string }>('SELECT id FROM routes WHERE model_id = ?', existing.id).map((r) => r.id);
    for (const routeId of routeIds) health.reset(routeId);
    deps.roundRobin.reset(existing.id);
    store.run('DELETE FROM models WHERE id = ?', existing.id);
    res.json({ ok: true });
  });

  router.post('/models/:id/routes', (req, res) => {
    const model = getModelOrThrow(req.params.id);
    const input = parseBody(createRouteSchema, req.body);
    const provider = store.get<ProviderRow>('SELECT * FROM providers WHERE id = ?', input.providerId);
    if (!provider) throw new HttpError(400, '所选供应商不存在或已被删除。', 'validation_error', { providerId: '供应商不存在' });

    const duplicate = store.get<{ id: string }>(
      'SELECT id FROM routes WHERE model_id = ? AND provider_id = ? AND upstream_model = ?',
      model.id,
      provider.id,
      input.upstreamModel,
    );
    if (duplicate) {
      throw new HttpError(409, '该线路已存在（同一模型、供应商和上游模型）。', 'duplicate_route', {
        upstreamModel: '该线路已存在',
      });
    }

    const id = randomUUID();
    const now = Date.now();
    store.run(
      `INSERT INTO routes (id, model_id, provider_id, upstream_model, priority, weight, concurrency_limit, upstream_format, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      model.id,
      provider.id,
      input.upstreamModel,
      input.priority,
      input.weight,
      input.concurrencyLimit,
      input.upstreamFormat ?? null,
      input.enabled ? 1 : 0,
      now,
      now,
    );
    const route = getRouteOrThrow(id);
    res.status(201).json(routeDto(route, provider, health.snapshot(route.id), deps.inflight.count(route.id)));
  });

  router.post('/models/:id/routes/batch', (req, res) => {
    const model = getModelOrThrow(req.params.id);
    const input = parseBody(routeBatchSchema, req.body);
    let added = 0;
    let skipped = 0;
    for (const item of input.routes) {
      const provider = store.get<ProviderRow>('SELECT * FROM providers WHERE id = ?', item.providerId);
      if (!provider) {
        skipped += 1;
        continue;
      }
      const dup = store.get<{ id: string }>(
        'SELECT id FROM routes WHERE model_id = ? AND provider_id = ? AND upstream_model = ?',
        model.id,
        provider.id,
        item.upstreamModel,
      );
      if (dup) {
        skipped += 1;
        continue;
      }
      const now = Date.now();
      store.run(
        `INSERT INTO routes (id, model_id, provider_id, upstream_model, priority, weight, concurrency_limit, upstream_format, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        randomUUID(),
        model.id,
        provider.id,
        item.upstreamModel,
        item.priority,
        item.weight,
        item.concurrencyLimit,
        item.upstreamFormat ?? null,
        item.enabled ? 1 : 0,
        now,
        now,
      );
      added += 1;
    }
    deps.roundRobin.reset(model.id);
    res.status(201).json({ added, skipped, model: singleModelDto(deps, model.id) });
  });

  router.patch('/routes/:id', (req, res) => {
    const existing = getRouteOrThrow(req.params.id);
    const input = parseBody(updateRouteSchema, req.body);
    const nextProviderId = input.providerId ?? existing.provider_id;
    const nextUpstream = input.upstreamModel ?? existing.upstream_model;

    const provider = store.get<ProviderRow>('SELECT * FROM providers WHERE id = ?', nextProviderId);
    if (!provider) throw new HttpError(400, '所选供应商不存在或已被删除。', 'validation_error', { providerId: '供应商不存在' });
    const nextModelId = input.modelId ?? existing.model_id;
    if (!getModelOrThrow(nextModelId)) {
      throw new HttpError(400, '目标对外模型不存在。', 'validation_error', { modelId: '模型不存在' });
    }

    const duplicate = store.get<{ id: string }>(
      'SELECT id FROM routes WHERE model_id = ? AND provider_id = ? AND upstream_model = ? AND id != ?',
      nextModelId,
      nextProviderId,
      nextUpstream,
      existing.id,
    );
    if (duplicate) {
      throw new HttpError(409, '该线路已存在（同一模型、供应商和上游模型）。', 'duplicate_route', {
        upstreamModel: '该线路已存在',
      });
    }

    store.run(
      `UPDATE routes
          SET model_id = ?, provider_id = ?, upstream_model = ?, priority = ?, weight = ?, concurrency_limit = ?, upstream_format = ?, enabled = ?, updated_at = ?
        WHERE id = ?`,
      nextModelId,
      nextProviderId,
      nextUpstream,
      input.priority ?? existing.priority,
      input.weight ?? existing.weight,
      input.concurrencyLimit === undefined ? existing.concurrency_limit : input.concurrencyLimit,
      input.upstreamFormat === undefined ? existing.upstream_format : input.upstreamFormat,
      input.enabled === undefined ? existing.enabled : input.enabled ? 1 : 0,
      Date.now(),
      existing.id,
    );
    health.reset(existing.id);
    deps.roundRobin.reset(existing.model_id);
    if (nextModelId !== existing.model_id) deps.roundRobin.reset(nextModelId);
    deps.affinity?.forgetRoute(existing.id);
    const updated = getRouteOrThrow(existing.id);
    res.json(routeDto(updated, provider, health.snapshot(updated.id), deps.inflight.count(updated.id)));
  });

  router.delete('/routes/:id', (req, res) => {
    const existing = getRouteOrThrow(req.params.id);
    health.reset(existing.id);
    deps.roundRobin.reset(existing.model_id);
    deps.affinity?.forgetRoute(existing.id);
    store.run('DELETE FROM routes WHERE id = ?', existing.id);
    res.json({ ok: true });
  });

  // -------------------------------------------------------------------------
  // API keys
  // -------------------------------------------------------------------------

  const getKeyOrThrow = (id: string): ApiKeyRow => {
    const row = store.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id = ?', id);
    if (!row) throw new HttpError(404, 'API 密钥不存在或已被删除。', 'not_found');
    return row;
  };

  router.get('/api-keys', (_req, res) => {
    const rows = store.all<ApiKeyRow>('SELECT * FROM api_keys ORDER BY created_at DESC');
    res.json(rows.map((row) => apiKeyDto(store, row)));
  });

  router.post('/api-keys', (req, res) => {
    const input = parseBody(createKeySchema, req.body);
    const allowed = normalizeAllowedModels(deps, input.allowedModels);
    const now = Date.now();
    const expiresAt = input.expiresInDays ? now + input.expiresInDays * 24 * 60 * 60 * 1000 : null;
    const generated = generateApiKey();
    const id = randomUUID();

    store.run(
      `INSERT INTO api_keys (id, name, key_hash, key_prefix, enabled, allowed_models, rpm_limit, expires_at, last_used_at, created_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, NULL, ?)`,
      id,
      input.name,
      generated.hash,
      generated.prefix,
      allowed,
      normalizeRpm(input.rpmLimit, null),
      expiresAt,
      now,
    );
    res.status(201).json({ key: generated.key, item: apiKeyDto(store, getKeyOrThrow(id)) });
  });

  router.patch('/api-keys/:id', (req, res) => {
    const existing = getKeyOrThrow(req.params.id);
    const input = parseBody(updateKeySchema, req.body);
    const allowed = input.allowedModels === undefined ? existing.allowed_models : normalizeAllowedModels(deps, input.allowedModels);
    store.run(
      `UPDATE api_keys SET name = ?, enabled = ?, allowed_models = ?, rpm_limit = ? WHERE id = ?`,
      input.name ?? existing.name,
      input.enabled === undefined ? existing.enabled : input.enabled ? 1 : 0,
      allowed,
      normalizeRpm(input.rpmLimit, existing.rpm_limit),
      existing.id,
    );
    res.json(apiKeyDto(store, getKeyOrThrow(existing.id)));
  });

  router.delete('/api-keys/:id', (req, res) => {
    const existing = getKeyOrThrow(req.params.id);
    store.run('DELETE FROM api_keys WHERE id = ?', existing.id);
    res.json({ ok: true });
  });

  // -------------------------------------------------------------------------
  // System updates (pull from GitHub)
  // -------------------------------------------------------------------------

  router.get('/update/status', async (req, res) => {
    const force = req.query.force === '1' || req.query.force === 'true';
    res.json(await deps.updates.checkStatus(force));
  });

  router.post('/update/check', async (_req, res) => {
    res.json(await deps.updates.checkStatus(true));
  });

  router.post('/update/pull', async (_req, res) => {
    const job = await deps.updates.startPull();
    res.status(202).json(job);
  });

  router.post('/update/restart', (_req, res) => {
    res.json(deps.updates.scheduleRestart());
  });

  // -------------------------------------------------------------------------
  // Logs & stats
  // -------------------------------------------------------------------------

  router.get('/logs', (req, res) => {
    const rawLimit = Number.parseInt(String(req.query.limit ?? '50'), 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, rawLimit)) : 50;
    const where: string[] = [];
    const params: DbParam[] = [];

    const cursor = Number.parseInt(String(req.query.cursor ?? ''), 10);
    if (Number.isFinite(cursor) && cursor > 0) {
      where.push('id < ?');
      params.push(cursor);
    }
    const model = typeof req.query.model === 'string' ? req.query.model.trim() : '';
    if (model) {
      where.push('model = ?');
      params.push(model);
    }
    const providerId = typeof req.query.providerId === 'string' ? req.query.providerId.trim() : '';
    if (providerId) {
      where.push('provider_id = ?');
      params.push(providerId);
    }
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    if (status === 'success') where.push('success = 1');
    else if (status === 'error') where.push('success = 0');

    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q) {
      const like = `%${q.slice(0, 100)}%`;
      where.push('(model LIKE ? OR provider_name LIKE ? OR upstream_model LIKE ? OR request_id LIKE ? OR error LIKE ?)');
      params.push(like, like, like, like, like);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = store.all<RequestLogRow>(
      `SELECT * FROM request_logs ${whereSql} ORDER BY id DESC LIMIT ?`,
      ...params,
      limit + 1,
    );
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    res.json({
      items: page.map(logDto),
      nextCursor: hasMore && page.length > 0 ? String(page[page.length - 1].id) : null,
    });
  });

  router.get('/stats', (req, res) => {
    const rangeParam = typeof req.query.range === 'string' ? req.query.range : '24h';
    cachedJson(`stats:${rangeParam}`, () => computeStatsPayload(rangeParam), res);
  });

  const computeStatsPayload = (rangeKey: string): Record<string, unknown> => {
    const ranges = {
      '24h': { bucketMs: 60 * 60 * 1000, buckets: 24 },
      '7d': { bucketMs: 24 * 60 * 60 * 1000, buckets: 7 },
      '30d': { bucketMs: 24 * 60 * 60 * 1000, buckets: 30 },
    } as const;
    const range = (rangeKey in ranges ? rangeKey : '24h') as keyof typeof ranges;
    const { bucketMs, buckets } = ranges[range];
    const now = Date.now();
    const endBucket = Math.floor(now / bucketMs) * bucketMs;
    const start = endBucket - (buckets - 1) * bucketMs;

    // Single window pass over idx_logs_created computes bucket series AND all totals sums in JS.
    const seriesRows = store.all<{
      bucket: number;
      requests: number;
      successes: number;
      errors: number;
      avg_latency: number | null;
      latency_sum: number;
      prompt_tokens: number;
      completion_tokens: number;
      tokens: number;
      cost_usd: number;
      unpriced_requests: number;
      cached_tokens: number;
      cache_write_tokens: number;
      cache_prompt_tokens: number;
      cache_requests: number;
    }>(
      `SELECT CAST(created_at / ? AS INTEGER) AS bucket,
              COUNT(*) AS requests,
              COALESCE(SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END), 0) AS successes,
              COALESCE(SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END), 0) AS errors,
              AVG(latency_ms) AS avg_latency,
              COALESCE(SUM(latency_ms), 0) AS latency_sum,
              COALESCE(SUM(COALESCE(prompt_tokens, 0)), 0) AS prompt_tokens,
              COALESCE(SUM(COALESCE(completion_tokens, 0)), 0) AS completion_tokens,
              COALESCE(SUM(COALESCE(total_tokens, 0)), 0) AS tokens,
              COALESCE(SUM(COALESCE(cost_usd, 0)), 0) AS cost_usd,
              COALESCE(SUM(CASE WHEN cost_usd IS NULL AND success = 1 AND COALESCE(total_tokens, 0) > 0 THEN 1 ELSE 0 END), 0) AS unpriced_requests,
              COALESCE(SUM(COALESCE(cached_tokens, 0)), 0) AS cached_tokens,
              COALESCE(SUM(COALESCE(cache_write_tokens, 0)), 0) AS cache_write_tokens,
              COALESCE(SUM(CASE WHEN cached_tokens IS NOT NULL THEN COALESCE(prompt_tokens, 0) ELSE 0 END), 0) AS cache_prompt_tokens,
              COALESCE(SUM(CASE WHEN cached_tokens IS NOT NULL THEN 1 ELSE 0 END), 0) AS cache_requests
         FROM request_logs INDEXED BY idx_logs_created
        WHERE created_at >= ?
        GROUP BY bucket
        ORDER BY bucket ASC`,
      bucketMs,
      start,
    );
    const sumOf = (pick: (r: (typeof seriesRows)[number]) => number): number =>
      seriesRows.reduce((acc, r) => acc + Number(pick(r)), 0);
    const totalRequests = sumOf((r) => r.requests);
    const totalsRow = {
      requests: totalRequests,
      successes: sumOf((r) => r.successes),
      avg_latency: totalRequests > 0 ? sumOf((r) => r.latency_sum) / totalRequests : null,
      prompt_tokens: sumOf((r) => r.prompt_tokens),
      completion_tokens: sumOf((r) => r.completion_tokens),
      total_tokens: sumOf((r) => r.tokens),
      cost_usd: sumOf((r) => r.cost_usd),
      unpriced_requests: sumOf((r) => r.unpriced_requests),
      cached_tokens: sumOf((r) => r.cached_tokens),
      cache_write_tokens: sumOf((r) => r.cache_write_tokens),
      cache_prompt_tokens: sumOf((r) => r.cache_prompt_tokens),
      cache_requests: sumOf((r) => r.cache_requests),
    };
    const totalsCache = cacheSummary(totalsRow);
    const requests = Number(totalsRow.requests);
    const successes = Number(totalsRow.successes);
    const errors = requests - successes;
    const seriesMap = new Map(seriesRows.map((row) => [Number(row.bucket), row]));
    const series = Array.from({ length: buckets }, (_, index) => {
      const bucket = start + index * bucketMs;
      const row = seriesMap.get(Math.floor(bucket / bucketMs));
      return {
        bucket,
        requests: row ? Number(row.requests) : 0,
        successes: row ? Number(row.successes) : 0,
        errors: row ? Number(row.errors) : 0,
        avgLatencyMs: row && row.avg_latency !== null ? round1(Number(row.avg_latency)) : 0,
        tokens: row ? Number(row.tokens) : 0,
        costUsd: row ? Number(row.cost_usd) : 0,
        cachedTokens: row ? Number(row.cached_tokens) : 0,
        cacheHitRate: row && Number(row.cache_prompt_tokens) > 0 ? Math.min(1, Number(row.cached_tokens) / Number(row.cache_prompt_tokens)) : null,
      };
    });

    const modelRows = store.all<{
      model: string;
      requests: number;
      errors: number;
      avg_latency: number | null;
      tokens: number;
      cost_usd: number;
    } & CacheAggregateRow>(
      `SELECT model, COUNT(*) AS requests,
              COALESCE(SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END), 0) AS errors,
              AVG(latency_ms) AS avg_latency,
              COALESCE(SUM(COALESCE(total_tokens, 0)), 0) AS tokens,
              COALESCE(SUM(COALESCE(cost_usd, 0)), 0) AS cost_usd,
              ${CACHE_SELECT_COLUMNS}
         FROM request_logs INDEXED BY idx_logs_created WHERE created_at >= ?
        GROUP BY model ORDER BY requests DESC, model ASC LIMIT 8`,
      start,
    );

    const providerRows = store.all<
      {
        provider_id: string | null;
        provider_name: string | null;
        requests: number;
        errors: number;
        avg_latency: number | null;
        tokens: number;
        cost_usd: number;
      } & TpsAggregateRow & CacheAggregateRow
    >(
      `SELECT provider_id, provider_name, COUNT(*) AS requests,
              COALESCE(SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END), 0) AS errors,
              AVG(latency_ms) AS avg_latency,
              COALESCE(SUM(COALESCE(total_tokens, 0)), 0) AS tokens,
              COALESCE(SUM(COALESCE(cost_usd, 0)), 0) AS cost_usd,
              ${TPS_SELECT_COLUMNS},
              ${CACHE_SELECT_COLUMNS}
         FROM request_logs INDEXED BY idx_logs_created WHERE created_at >= ? AND provider_id IS NOT NULL
        GROUP BY provider_id, provider_name ORDER BY requests DESC LIMIT 200`,
      start,
    );

    const combinedCounts = store.get<{
      p_total: number; p_enabled: number; m_total: number; m_enabled: number;
      k_total: number; k_enabled: number; r_total: number; r_enabled: number; p_degraded: number;
    }>(
      `SELECT
        (SELECT COUNT(*) FROM providers) AS p_total,
        (SELECT COALESCE(SUM(enabled), 0) FROM providers) AS p_enabled,
        (SELECT COUNT(*) FROM models) AS m_total,
        (SELECT COALESCE(SUM(enabled), 0) FROM models) AS m_enabled,
        (SELECT COUNT(*) FROM api_keys) AS k_total,
        (SELECT COALESCE(SUM(enabled), 0) FROM api_keys) AS k_enabled,
        (SELECT COUNT(*) FROM routes) AS r_total,
        (SELECT COALESCE(SUM(enabled), 0) FROM routes) AS r_enabled,
        (SELECT COUNT(*) FROM providers WHERE degraded_at IS NOT NULL AND enabled = 1) AS p_degraded`,
    )!;
    const providerCounts = { total: combinedCounts.p_total, enabled: combinedCounts.p_enabled };
    const modelCounts = { total: combinedCounts.m_total, enabled: combinedCounts.m_enabled };
    const keyCounts = { total: combinedCounts.k_total, enabled: combinedCounts.k_enabled };
    const routeCounts = { total: combinedCounts.r_total, enabled: combinedCounts.r_enabled };

    return {
      range,
      generatedAt: new Date(now).toISOString(),
      windowStart: new Date(start).toISOString(),
      bucketMs,
      totals: {
        requests,
        successes,
        errors,
        successRate: requests > 0 ? successes / requests : null,
        avgLatencyMs: totalsRow.avg_latency !== null ? round1(Number(totalsRow.avg_latency)) : 0,
        promptTokens: Number(totalsRow.prompt_tokens),
        completionTokens: Number(totalsRow.completion_tokens),
        totalTokens: Number(totalsRow.total_tokens),
        costUsd: Number(totalsRow.cost_usd),
        unpricedRequests: Number(totalsRow.unpriced_requests),
        ...totalsCache,
      },
      series,
      models: modelRows.map((row) => ({
        model: row.model,
        requests: Number(row.requests),
        errors: Number(row.errors),
        successRate: Number(row.requests) > 0 ? (Number(row.requests) - Number(row.errors)) / Number(row.requests) : null,
        avgLatencyMs: row.avg_latency !== null ? round1(Number(row.avg_latency)) : 0,
        tokens: Number(row.tokens),
        costUsd: Number(row.cost_usd),
        ...cacheSummary(row),
      })),
      providers: providerRows.map((row) => ({
        providerId: row.provider_id,
        providerName: row.provider_name,
        requests: Number(row.requests),
        errors: Number(row.errors),
        successRate: Number(row.requests) > 0 ? (Number(row.requests) - Number(row.errors)) / Number(row.requests) : null,
        avgLatencyMs: row.avg_latency !== null ? round1(Number(row.avg_latency)) : 0,
        tokens: Number(row.tokens),
        costUsd: Number(row.cost_usd),
        tps: tpsSummary(row).tps,
        tpsSamples: tpsSummary(row).tpsSamples,
        avgTtftMs: tpsSummary(row).avgTtftMs,
        ...cacheSummary(row),
      })),
      counts: {
        providers: Number(providerCounts.total),
        enabledProviders: Number(providerCounts.enabled),
        degradedProviders: Number(combinedCounts.p_degraded),
        models: Number(modelCounts.total),
        enabledModels: Number(modelCounts.enabled),
        routes: Number(routeCounts.total),
        enabledRoutes: Number(routeCounts.enabled),
        apiKeys: Number(keyCounts.total),
        enabledApiKeys: Number(keyCounts.enabled),
      },
    };
  };

  const catalogSummary = () => {
    const catalog = deps.pricingCatalog;
    const models = store.all<ModelRow>('SELECT * FROM models');
    const routes = store.all<{ model_id: string; upstream_model: string; enabled: number }>('SELECT model_id, upstream_model, enabled FROM routes');
    let matchedModels = 0;
    let customModels = 0;
    for (const m of models) {
      if (m.price_input !== null && m.price_output !== null) {
        customModels += 1;
        continue;
      }
      const rUp = routes.find((r) => r.model_id === m.id && r.enabled)?.upstream_model ?? routes.find((r) => r.model_id === m.id)?.upstream_model;
      if (catalog?.lookup(rUp ?? null, m.name)) matchedModels += 1;
    }
    return {
      syncedAt: catalog?.syncedAt ?? null,
      count: catalog?.items.length ?? 0,
      autoSync: catalog?.autoSync ?? true,
      matchedModels,
      customModels,
      totalModels: models.length,
    };
  };

  router.get('/pricing/openrouter/status', (_req, res) => {
    cachedJson('or_status', catalogSummary, res);
  });

  router.post('/pricing/openrouter/sync', async (_req, res, next) => {
    const catalog = deps.pricingCatalog;
    if (!catalog) {
      res.status(503).json({ error: { message: '价格目录服务未就绪。' } });
      return;
    }
    try {
      const result = await catalog.sync();
      res.json({ ok: true, ...result, ...catalogSummary() });
    } catch (error) {
      next(new HttpError(502, `从 OpenRouter 拉取实时价格失败：${error instanceof Error ? error.message : String(error)}`, 'openrouter_sync_failed'));
    }
  });

  router.patch('/pricing/openrouter/auto-sync', (req, res) => {
    const input = parseBody(z.object({ autoSync: z.boolean() }), req.body);
    deps.pricingCatalog?.setAutoSync(input.autoSync);
    res.json(catalogSummary());
  });

  router.get('/pricing/lookup', (req, res) => {
    const name = typeof req.query.name === 'string' ? req.query.name : '';
    const upstream = typeof req.query.upstream === 'string' ? req.query.upstream : '';
    const orHit = deps.pricingCatalog?.lookup(upstream || null, name || null) ?? null;
    if (orHit) {
      res.json({
        match: {
          source: 'openrouter',
          matchedBy: orHit.matchedId,
          price: toEffectivePrice(orHit.item, 'openrouter', orHit.matchedId),
        },
      });
      return;
    }
    const found = findPresetPrice(upstream || null, name || null);
    res.json({
      match: found ? { source: 'preset', matchedBy: found.matchedBy, price: toEffectivePrice(found.price, 'preset', found.matchedBy) } : null,
    });
  });

  // Unknown admin API route
  router.use((_req, res) => {
    sendAdminError(res, 404, '管理接口不存在。', 'not_found');
  });

  return router;
}
