import type { BalanceMode, ProviderRow, RouteRow, RoutingStrategy } from '../db.js';

export type EffectiveStrategy = RoutingStrategy | BalanceMode;

export function effectiveStrategy(model: { routing_strategy: RoutingStrategy; balance_mode?: BalanceMode | null }): EffectiveStrategy {
  return model.balance_mode ?? model.routing_strategy;
}

/** Tracks in-flight upstream attempts per route in memory (used by least_inflight load balancing and UI). */
export class InflightTracker {
  private readonly counts = new Map<string, number>();
  inc(routeId: string): void {
    this.counts.set(routeId, (this.counts.get(routeId) ?? 0) + 1);
  }
  dec(routeId: string): void {
    const next = (this.counts.get(routeId) ?? 0) - 1;
    if (next <= 0) this.counts.delete(routeId);
    else this.counts.set(routeId, next);
  }
  count(routeId: string): number {
    return this.counts.get(routeId) ?? 0;
  }
  /** Atomically checks route concurrency cap (limit <= 0 = unlimited) and reserves a slot if free. */
  tryAcquire(routeId: string, limit: number): boolean {
    if (!limit || limit <= 0) {
      this.inc(routeId);
      return true;
    }
    const current = this.counts.get(routeId) ?? 0;
    if (current >= limit) return false;
    this.counts.set(routeId, current + 1);
    return true;
  }
  release(routeId: string): void {
    this.dec(routeId);
  }
}
import type { HealthRegistry } from './health.js';

export interface RouteCandidate {
  route: RouteRow;
  provider: ProviderRow;
  coolingDown: boolean;
  cooldownUntil: number;
}

export type Rng = () => number;

/** TTL for sticky routing entries: long enough to cover typical prompt-cache lifetimes (5-60 min). */
const DEFAULT_AFFINITY_TTL_MS = 15 * 60 * 1000;
const AFFINITY_MAX_ENTRIES = 20_000;

/**
 * Bounded in-memory session->route affinity map for sticky routing.
 * Key = `${apiKeyId}:${modelId}:${sessionKey}`; value = route id last used by that session.
 */
export class SessionAffinityStore {
  private readonly entries = new Map<string, { routeId: string; at: number }>();
  constructor(private readonly ttlMs = DEFAULT_AFFINITY_TTL_MS) {}

  get(key: string, now = Date.now()): string | null {
    const hit = this.entries.get(key);
    if (!hit) return null;
    if (now - hit.at > this.ttlMs) {
      this.entries.delete(key);
      return null;
    }
    return hit.routeId;
  }

  set(key: string, routeId: string, now = Date.now()): void {
    if (this.entries.size >= AFFINITY_MAX_ENTRIES) {
      // Drop the oldest quarter to keep bounded memory without O(n) work every write.
      const drop = Math.max(1, Math.floor(AFFINITY_MAX_ENTRIES / 4));
      const it = this.entries.keys();
      for (let i = 0; i < drop; i++) {
        const next = it.next();
        if (next.done) break;
        this.entries.delete(next.value);
      }
    }
    this.entries.set(key, { routeId, at: now });
  }

  clear(): void {
    this.entries.clear();
  }

  /** Drops every sticky entry that points at a route (called when the route is edited/disabled/deleted). */
  forgetRoute(routeId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.routeId === routeId) this.entries.delete(key);
    }
  }
}

/**
 * Reorders candidates so an eligible sticky route (the one previously used by this session) is tried first.
 * The sticky route is only promoted when it is a healthy (non-cooling-down) candidate; otherwise the
 * original order (load balancing + failover chain) is returned unchanged.
 */
export function applySessionAffinity(candidates: RouteCandidate[], stickyRouteId: string | null): RouteCandidate[] {
  if (!stickyRouteId || candidates.length < 2) return candidates;
  const idx = candidates.findIndex((c) => c.route.id === stickyRouteId && !c.coolingDown);
  if (idx <= 0) return candidates;
  return [candidates[idx], ...candidates.slice(0, idx), ...candidates.slice(idx + 1)];
}

/** Effective upstream wire protocol for a route (route override > provider type). */
export function effectiveProviderType(
  route: { upstream_format?: string | null },
  provider: { type: 'openai' | 'anthropic' },
): 'openai' | 'anthropic' {
  if (route.upstream_format === 'anthropic') return 'anthropic';
  if (route.upstream_format === 'openai') return 'openai';
  return provider.type;
}

/** Builds an ordered list without replacement, selecting proportionally to weight. */
export function weightedPermutation<T>(
  items: T[],
  weightOf: (item: T) => number,
  rng: Rng = Math.random,
): T[] {
  const remaining = [...items];
  const result: T[] = [];
  while (remaining.length > 0) {
    const total = remaining.reduce((sum, item) => sum + Math.max(1, weightOf(item)), 0);
    let ticket = rng() * total;
    let chosen = remaining.length - 1;
    for (let i = 0; i < remaining.length; i += 1) {
      ticket -= Math.max(1, weightOf(remaining[i]));
      if (ticket < 0) {
        chosen = i;
        break;
      }
    }
    result.push(remaining.splice(chosen, 1)[0]);
  }
  return result;
}

/**
 * Orders routes for one request.
 * - Routes that are cooling down are skipped while any healthy route remains;
 *   if every route is cooling down we fail open and try the soonest-recovering one first.
 * - priority: lower priority number first; within the same priority tier, weighted random.
 * - weighted: weighted random over all available routes.
 * - round_robin: deterministic rotation over all available routes (priority, creation order).
 */
export function orderCandidates(
  candidates: RouteCandidate[],
  strategy: EffectiveStrategy,
  roundRobinStart = 0,
  rng: Rng = Math.random,
  inflightOf?: (routeId: string) => number,
): RouteCandidate[] {
  if (candidates.length === 0) return [];

  const ready = candidates.filter((c) => !c.coolingDown);
  const cooling = candidates
    .filter((c) => c.coolingDown)
    .sort(
      (a, b) =>
        a.cooldownUntil - b.cooldownUntil ||
        a.route.priority - b.route.priority ||
        a.route.created_at - b.route.created_at ||
        a.route.id.localeCompare(b.route.id),
    );

  // If every route is cooling down, fail open and try the soonest-recovering one first.
  if (ready.length === 0) return cooling;

  const orderReady = (items: RouteCandidate[]): RouteCandidate[] => {
    if (strategy === 'weighted') {
      return weightedPermutation(items, (candidate) => candidate.route.weight, rng);
    }

    if (strategy === 'round_robin') {
      const sorted = [...items].sort(
        (a, b) =>
          a.route.priority - b.route.priority ||
          a.route.created_at - b.route.created_at ||
          a.route.id.localeCompare(b.route.id),
      );
      const start = ((roundRobinStart % sorted.length) + sorted.length) % sorted.length;
      return [...sorted.slice(start), ...sorted.slice(0, start)];
    }

    // priority strategy: priority tiers in ascending order, weighted random inside each tier
    const tiers = new Map<number, RouteCandidate[]>();
    for (const candidate of items) {
      const tier = candidate.route.priority;
      const list = tiers.get(tier);
      if (list) list.push(candidate);
      else tiers.set(tier, [candidate]);
    }
    const ordered: RouteCandidate[] = [];
    for (const priority of [...tiers.keys()].sort((a, b) => a - b)) {
      const tier = tiers.get(priority)!;
      if (tier.length === 1) ordered.push(tier[0]);
      else ordered.push(...weightedPermutation(tier, (candidate) => candidate.route.weight, rng));
    }
    return ordered;
  };

  if (strategy === 'least_inflight') {
    // Pool load balancing: ignore priority tiers; pick least loaded (in-flight / weight) healthy routes first.
    const load = inflightOf ?? (() => 0);
    const scored = ready.map((candidate) => ({
      candidate,
      score: (load(candidate.route.id) + 0.5) / Math.max(1, candidate.route.weight) + rng() * 0.001,
    }));
    scored.sort((a, b) => a.score - b.score);
    return [...scored.map((s) => s.candidate), ...cooling];
  }

  // Healthy routes first; cooling routes are kept as a last resort in case every healthy route fails too.
  return [...orderReady(ready), ...cooling];
}

/** Per-model round-robin counters kept in memory. */
export class RoundRobinCounters {
  private readonly counters = new Map<string, number>();

  next(modelId: string): number {
    const current = this.counters.get(modelId) ?? 0;
    this.counters.set(modelId, current + 1);
    return current;
  }

  reset(modelId?: string): void {
    if (modelId) this.counters.delete(modelId);
    else this.counters.clear();
  }
}

/** Loads candidate routes for a model, enriched with provider config and breaker state. */
export function loadCandidates(
  store: { all<T>(sql: string, ...params: (string | number | null)[]): T[] },
  health: HealthRegistry,
  modelId: string,
  now = Date.now(),
  cache?: import('./lookup-cache.js').GatewayLookupCache,
): RouteCandidate[] {
  if (cache) {
    const cachedPairs = cache.getCandidatePairs(modelId, now);
    if (cachedPairs) {
      return cachedPairs.map(({ route, provider }) => ({
        route,
        provider,
        coolingDown: health.isCoolingDown(route.id, now),
        cooldownUntil: health.cooldownUntil(route.id),
      }));
    }
  }
  const rows = store.all<RouteRow & { p_type: ProviderRow['type']; p_enabled: number }>(
    `SELECT r.*, p.type AS p_type, p.enabled AS p_enabled
       FROM routes r
       JOIN providers p ON p.id = r.provider_id
      WHERE r.model_id = ? AND r.enabled = 1 AND p.enabled = 1 AND p.degraded_at IS NULL
      ORDER BY r.priority ASC, r.created_at ASC`,
    modelId,
  );
  // Batch-load provider rows in a single query (eliminates per-provider N+1 lookups).
  const uniqueProviderIds = [...new Set(rows.map((r) => r.provider_id))];
  const providerMap = new Map<string, ProviderRow>();
  if (uniqueProviderIds.length > 0) {
    const placeholders = uniqueProviderIds.map(() => '?').join(', ');
    const providerRows = store.all<ProviderRow>(
      `SELECT * FROM providers WHERE id IN (${placeholders})`,
      ...uniqueProviderIds,
    );
    for (const p of providerRows) providerMap.set(p.id, p);
  }
  const pairs: Array<{ route: RouteRow; provider: ProviderRow }> = [];
  const candidates: RouteCandidate[] = [];
  for (const row of rows) {
    const provider = providerMap.get(row.provider_id);
    if (!provider) continue;
    const { p_type: _pType, p_enabled: _pEnabled, ...route } = row;
    pairs.push({ route, provider });
    candidates.push({
      route,
      provider,
      coolingDown: health.isCoolingDown(route.id, now),
      cooldownUntil: health.cooldownUntil(route.id),
    });
  }
  if (cache) {
    cache.setCandidatePairs(modelId, pairs.map((p) => ({ route: { ...p.route }, provider: { ...p.provider } })), now);
  }
  return candidates;
}
