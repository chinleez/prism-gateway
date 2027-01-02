export type ProviderType = 'openai' | 'anthropic';
export type RoutingStrategy = 'priority' | 'weighted' | 'round_robin';
export type BalanceMode = 'least_inflight' | 'weighted' | 'round_robin';
export type StatsRange = '24h' | '7d' | '30d';

export interface UpdateJob {
  state: 'idle' | 'running' | 'success' | 'error';
  step: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  logs: string[];
  error: string | null;
  pulledBefore: string | null;
  pulledAfter: string | null;
  restartRequired: boolean;
}

export interface UpdateStatus {
  version: string;
  branch: string;
  repo: string;
  repoUrl: string;
  isGitRepo: boolean;
  canPull: boolean;
  canRestart: boolean;
  pullDisabledReason: string | null;
  currentCommit: string | null;
  currentCommitFull: string | null;
  currentCommitDate: string | null;
  currentCommitMessage: string | null;
  remoteUrl: string | null;
  latestCommit: string | null;
  latestCommitFull: string | null;
  latestVersion: string | null;
  latestCommitDate: string | null;
  latestCommitMessage: string | null;
  latestCommitUrl: string | null;
  updateAvailable: boolean | null;
  behindCount: number | null;
  aheadCount: number | null;
  dirtyWorkingTree: boolean | null;
  checkedAt: string | null;
  source: 'git' | 'github-api' | 'release' | null;
  error: string | null;
  job: UpdateJob;
}

export interface AdminUser {
  username: string;
  usingDefaultPassword: boolean;
}

export interface ProviderHealth {
  status: 'healthy' | 'degraded';
  cooldownRoutes: number;
  totalRoutes: number;
}

export type DegradeKind = 'auth' | 'rate_limit' | 'upstream' | 'manual';

export interface ProviderDegradation {
  degraded: boolean;
  kind: DegradeKind | null;
  reason: string | null;
  degradedAt: string | null;
  nextProbeAt: string | null;
  lastProbeAt: string | null;
  lastProbeResult: string | null;
  probeFailures: number;
  intervalMs: number | null;
  lastRecoveredAt: string | null;
  recoveryCount: number;
  quotaWindow: '5h' | '7d' | null;
  quotaResetAt: string | null;
}

export interface ProviderRateLimits {
  fiveHour: { usedPercent: number; resetAt: string | null } | null;
  sevenDay: { usedPercent: number; resetAt: string | null } | null;
  updatedAt: string | null;
}

export interface ProviderProbeResult {
  ok: boolean;
  recovered: boolean;
  httpStatus: number | null;
  latencyMs: number;
  message: string;
  provider: Provider;
}

export interface Provider {
  id: string;
  name: string;
  type: ProviderType;
  baseUrl: string;
  apiKeySet: boolean;
  apiKeyHint: string | null;
  extraHeaderNames: string[];
  timeoutMs: number;
  enabled: boolean;
  routeCount: number;
  health: ProviderHealth;
  rateLimits: ProviderRateLimits | null;
  degradation: ProviderDegradation;
  tps24h: number | null;
  tpsSamples24h: number;
  avgTtftMs24h: number | null;
  cachedTokens24h: number;
  cacheWriteTokens24h: number;
  cacheHitRate24h: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface ImportModelsResult {
  imported: Array<{ model: string; upstreamModel: string; mode: 'created' | 'appended' }>;
  skipped: Array<{ model: string; reason: string }>;
  failed: Array<{ model: string; message: string }>;
  counts: { imported: number; created: number; appended: number; skipped: number; failed: number };
}

export interface ProviderTestResult {
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  message?: string;
  modelCount?: number;
}

export interface RouteHealth {
  status: 'healthy' | 'degraded' | 'cooldown';
  failures: number;
  openUntil: string | null;
  lastError: string | null;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
}

export interface Route {
  id: string;
  modelId: string;
  providerId: string;
  providerName: string;
  providerType: ProviderType;
  providerEnabled: boolean;
  providerDegraded: boolean;
  upstreamModel: string;
  priority: number;
  weight: number;
  concurrencyLimit: number;
  upstreamFormat: 'openai' | 'anthropic' | null;
  enabled: boolean;
  inflight: number;
  health: RouteHealth;
  createdAt: string;
  updatedAt: string;
}

export interface OpenRouterPriceStatus {
  syncedAt: string | null;
  count: number;
  autoSync: boolean;
  matchedModels: number;
  customModels: number;
  totalModels: number;
}

export interface ModelPriceInfo {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  source: 'custom' | 'openrouter' | 'preset';
  matchedBy?: string;
}

export interface Model {
  id: string;
  name: string;
  displayName: string | null;
  description: string | null;
  strategy: RoutingStrategy;
  balanceMode: BalanceMode | null;
  priceInput: number | null;
  priceOutput: number | null;
  priceCacheRead: number | null;
  priceCacheWrite: number | null;
  effectivePrice: ModelPriceInfo | null;
  enabled: boolean;
  routes: Route[];
  createdAt: string;
  updatedAt: string;
}

export interface ApiKeyItem {
  cost24h: number;
  totalCost: number;
  id: string;
  name: string;
  keyPrefix: string;
  enabled: boolean;
  allowedModels: string[];
  rpmLimit: number | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface CreatedApiKey {
  key: string;
  item: ApiKeyItem;
}

export interface RequestLog {
  id: number;
  requestId: string;
  createdAt: string;
  model: string;
  endpoint: 'chat.completions' | 'embeddings' | string;
  providerId: string | null;
  providerName: string | null;
  routeId: string | null;
  upstreamModel: string | null;
  statusCode: number;
  success: boolean;
  latencyMs: number;
  upstreamLatencyMs: number | null;
  firstTokenMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cachedTokens: number | null;
  cacheWriteTokens: number | null;
  cacheHitRate: number | null;
  costUsd: number | null;
  stream: boolean;
  attempts: number;
  error: string | null;
  apiKeyId: string | null;
  apiKeyName: string | null;
}

export interface LogPage {
  items: RequestLog[];
  nextCursor: string | null;
}

export interface CacheStatsFields {
  cachedTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number | null;
  cacheMeasuredRequests: number;
  costUsd: number;
}

export interface StatsTotals extends CacheStatsFields {
  requests: number;
  successes: number;
  errors: number;
  successRate: number | null;
  avgLatencyMs: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  unpricedRequests: number;
}

export interface StatsPoint {
  bucket: number;
  requests: number;
  successes: number;
  errors: number;
  avgLatencyMs: number;
  tokens: number;
  costUsd: number;
  cachedTokens: number;
  cacheHitRate: number | null;
}

export interface StatsModel extends CacheStatsFields {
  model: string;
  requests: number;
  errors: number;
  successRate: number | null;
  avgLatencyMs: number;
  tokens: number;
}

export interface StatsProvider extends CacheStatsFields {
  providerId: string | null;
  providerName: string | null;
  requests: number;
  errors: number;
  successRate: number | null;
  avgLatencyMs: number;
  tokens: number;
  tps: number | null;
  tpsSamples: number;
  avgTtftMs: number | null;
}

export interface StatsCounts {
  providers: number;
  enabledProviders: number;
  degradedProviders: number;
  models: number;
  enabledModels: number;
  routes: number;
  enabledRoutes: number;
  apiKeys: number;
  enabledApiKeys: number;
}

export interface Stats {
  range: StatsRange;
  generatedAt: string;
  windowStart: string;
  bucketMs: number;
  totals: StatsTotals;
  series: StatsPoint[];
  models: StatsModel[];
  providers: StatsProvider[];
  counts: StatsCounts;
}

// ---------------------------------------------------------------------------
// Request payloads
// ---------------------------------------------------------------------------

export interface ProviderInput {
  name?: string;
  type?: ProviderType;
  baseUrl?: string;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
  enabled?: boolean;
}

export interface ModelInput {
  name?: string;
  displayName?: string;
  description?: string;
  strategy?: RoutingStrategy;
  balanceMode?: BalanceMode | null;
  priceInput?: number | null;
  priceOutput?: number | null;
  priceCacheRead?: number | null;
  priceCacheWrite?: number | null;
  enabled?: boolean;
}

export interface RouteInput {
  modelId?: string;
  providerId?: string;
  upstreamModel?: string;
  priority?: number;
  weight?: number;
  concurrencyLimit?: number;
  upstreamFormat?: 'openai' | 'anthropic' | null;
  enabled?: boolean;
}

export interface KeyInput {
  name?: string;
  allowedModels?: string[];
  rpmLimit?: number | null;
  expiresInDays?: number | null;
  enabled?: boolean;
}

export interface RouteBatchResult {
  added: number;
  skipped: number;
  model: Model;
}

export interface MergeModelsResult {
  target: Model;
  removedModels: number;
  movedRoutes: number;
}
