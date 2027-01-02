import type {
  AdminUser,
  BalanceMode,
  ApiKeyItem,
  CreatedApiKey,
  KeyInput,
  ImportModelsResult,
  LogPage,
  Model,
  ModelInput,
  ModelPriceInfo,
  OpenRouterPriceStatus,
  Provider,
  ProviderInput,
  ProviderProbeResult,
  ProviderTestResult,
  MergeModelsResult,
  RequestLog,
  RouteBatchResult,
  RoutingStrategy,
  Route,
  RouteInput,
  Stats,
  StatsRange,
  UpdateJob,
  UpdateStatus,
} from './types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields?: Record<string, string>;

  constructor(message: string, status: number, code: string, fields?: Record<string, string>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

export function getErrorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return '发生未知错误，请稍后重试。';
}

export function getFieldErrors(error: unknown): Record<string, string> {
  return error instanceof ApiError && error.fields ? error.fields : {};
}

let unauthorizedHandler: (() => void) | null = null;

export function onUnauthorized(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  /** Suppresses the global "session expired" event (used by /auth/me and /auth/login). */
  silent401?: boolean;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  let res: Response;
  try {
    res = await fetch(`/api/admin${path}`, {
      method: options.method ?? 'GET',
      headers,
      body,
      credentials: 'same-origin',
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError('无法连接到网关服务，请确认服务正在运行后重试。', 0, 'network_error');
  }

  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const err = (
      data as { error?: { message?: string; code?: string; fields?: Record<string, string> } } | null
    )?.error;
    if (res.status === 401 && !options.silent401) unauthorizedHandler?.();
    throw new ApiError(
      err?.message || `请求失败（HTTP ${res.status}）`,
      res.status,
      err?.code || 'request_failed',
      err?.fields,
    );
  }

  return data as T;
}

function query(params: Record<string, string | number | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

export interface LogQuery {
  limit?: number;
  cursor?: string;
  model?: string;
  providerId?: string;
  status?: 'success' | 'error';
  q?: string;
}

export const adminApi = {
  // Auth
  login: (username: string, password: string) =>
    request<AdminUser>('/auth/login', { method: 'POST', body: { username, password }, silent401: true }),
  logout: () => request<{ ok: boolean }>('/auth/logout', { method: 'POST' }),
  me: () => request<AdminUser>('/auth/me', { silent401: true }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<AdminUser & { ok: boolean }>('/auth/change-password', {
      method: 'POST',
      body: { currentPassword, newPassword },
    }),

  // Providers
  listProviders: (signal?: AbortSignal) => request<Provider[]>('/providers', { signal }),
  createProvider: (payload: ProviderInput) => request<Provider>('/providers', { method: 'POST', body: payload }),
  updateProvider: (id: string, payload: ProviderInput) =>
    request<Provider>(`/providers/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload }),
  deleteProvider: (id: string) =>
    request<{ ok: boolean }>(`/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testProvider: (id: string) =>
    request<ProviderTestResult>(`/providers/${encodeURIComponent(id)}/test`, { method: 'POST' }),
  probeProvider: (id: string) =>
    request<ProviderProbeResult>(`/providers/${encodeURIComponent(id)}/probe`, { method: 'POST' }),
  recoverProvider: (id: string) =>
    request<Provider>(`/providers/${encodeURIComponent(id)}/recover`, { method: 'POST' }),
  degradeProvider: (id: string) =>
    request<Provider>(`/providers/${encodeURIComponent(id)}/degrade`, { method: 'POST' }),
  remoteModels: (id: string, signal?: AbortSignal) =>
    request<{ models: string[]; endpoints?: Record<string, string[]> }>(`/providers/${encodeURIComponent(id)}/remote-models`, { signal }),
  importModels: (
    providerId: string,
    payload: {
      upstreamModels: string[];
      attachToExisting?: boolean;
      modelStrategy?: RoutingStrategy;
      priority?: number;
      weight?: number;
      namePrefix?: string;
      targetModelName?: string;
      balanceMode?: BalanceMode | null;
      modelEndpoints?: Record<string, string[]>;
    },
  ) => request<ImportModelsResult>(`/providers/${encodeURIComponent(providerId)}/import-models`, { method: 'POST', body: payload }),

  // Models & routes
  listModels: (signal?: AbortSignal) => request<Model[]>('/models', { signal }),
  createModel: (payload: ModelInput) => request<Model>('/models', { method: 'POST', body: payload }),
  lookupPricePreset: (params: { name?: string; upstream?: string }) =>
    request<{ match: { source?: 'openrouter' | 'preset'; matchedBy: string; price: ModelPriceInfo } | null }>(
      `/pricing/lookup?name=${encodeURIComponent(params.name ?? '')}&upstream=${encodeURIComponent(params.upstream ?? '')}`,
    ),
  getOpenRouterPriceStatus: () => request<OpenRouterPriceStatus>('/pricing/openrouter/status'),
  syncOpenRouterPrices: () =>
    request<OpenRouterPriceStatus & { ok: boolean; syncedAt: string }>('/pricing/openrouter/sync', { method: 'POST' }),
  setOpenRouterAutoSync: (autoSync: boolean) =>
    request<OpenRouterPriceStatus>('/pricing/openrouter/auto-sync', { method: 'PATCH', body: { autoSync } }),
  updateModel: (id: string, payload: ModelInput) =>
    request<Model>(`/models/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload }),
  deleteModel: (id: string) => request<{ ok: boolean }>(`/models/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  createRoute: (modelId: string, payload: RouteInput) =>
    request<Route>(`/models/${encodeURIComponent(modelId)}/routes`, { method: 'POST', body: payload }),
  updateRoute: (routeId: string, payload: RouteInput) =>
    request<Route>(`/routes/${encodeURIComponent(routeId)}`, { method: 'PATCH', body: payload }),
  batchAddRoutes: (modelId: string, routes: RouteInput[]) =>
    request<RouteBatchResult>(`/models/${encodeURIComponent(modelId)}/routes/batch`, {
      method: 'POST',
      body: { routes },
    }),
  mergeModels: (payload: {
    sourceModelIds: string[];
    targetModelId?: string;
    newModelName?: string;
    balanceMode?: BalanceMode | null;
    strategy?: RoutingStrategy;
  }) => request<MergeModelsResult>('/models/merge', { method: 'POST', body: payload }),
  deleteRoute: (routeId: string) =>
    request<{ ok: boolean }>(`/routes/${encodeURIComponent(routeId)}`, { method: 'DELETE' }),

  // API keys
  listKeys: (signal?: AbortSignal) => request<ApiKeyItem[]>('/api-keys', { signal }),
  createKey: (payload: KeyInput) => request<CreatedApiKey>('/api-keys', { method: 'POST', body: payload }),
  updateKey: (id: string, payload: KeyInput) =>
    request<ApiKeyItem>(`/api-keys/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload }),
  deleteKey: (id: string) =>
    request<{ ok: boolean }>(`/api-keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // Logs & stats
  listLogs: (params: LogQuery, signal?: AbortSignal) =>
    request<LogPage>(`/logs${query({ ...params })}`, { signal }),
  getStats: (range: StatsRange, signal?: AbortSignal) => request<Stats>(`/stats?range=${range}`, { signal }),

  // Updates
  getUpdateStatus: (force = false) => request<UpdateStatus>(`/update/status${force ? '?force=1' : ''}`),
  checkUpdates: () => request<UpdateStatus>('/update/check', { method: 'POST' }),
  startUpdatePull: () => request<UpdateJob>('/update/pull', { method: 'POST' }),
  restartForUpdate: () => request<{ ok: boolean }>('/update/restart', { method: 'POST' }),
};

export type { RequestLog };
