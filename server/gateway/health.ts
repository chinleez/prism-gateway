export interface RouteHealthSnapshot {
  status: 'healthy' | 'degraded' | 'cooldown';
  failures: number;
  openUntil: number | null;
  lastError: string | null;
  lastFailureAt: number | null;
  lastSuccessAt: number | null;
}

interface RouteHealthState {
  failures: number;
  openUntil: number;
  lastError: string | null;
  lastFailureAt: number | null;
  lastSuccessAt: number | null;
}

/**
 * Small in-memory circuit breaker keyed by route id.
 * After `threshold` consecutive failures a route cools down for `cooldownMs`.
 * It automatically becomes eligible again afterwards (and re-opens on the next failure).
 */
export class HealthRegistry {
  private readonly states = new Map<string, RouteHealthState>();

  constructor(
    readonly threshold: number,
    readonly cooldownMs: number,
  ) {}

  recordSuccess(routeId: string, now = Date.now()): void {
    this.states.set(routeId, {
      failures: 0,
      openUntil: 0,
      lastError: null,
      lastFailureAt: null,
      lastSuccessAt: now,
    });
  }

  recordFailure(routeId: string, message: string, now = Date.now()): void {
    const previous = this.states.get(routeId);
    const failures = (previous?.failures ?? 0) + 1;
    const openUntil = failures >= this.threshold ? now + this.cooldownMs : 0;
    this.states.set(routeId, {
      failures,
      openUntil,
      lastError: message,
      lastFailureAt: now,
      lastSuccessAt: previous?.lastSuccessAt ?? null,
    });
  }

  reset(routeId: string): void {
    this.states.delete(routeId);
  }

  resetProvider(providerId: string, routeIds: string[]): void {
    for (const id of routeIds) this.reset(id);
  }

  isCoolingDown(routeId: string, now = Date.now()): boolean {
    const state = this.states.get(routeId);
    return Boolean(state && state.openUntil > now);
  }

  cooldownUntil(routeId: string): number {
    return this.states.get(routeId)?.openUntil ?? 0;
  }

  snapshot(routeId: string, now = Date.now()): RouteHealthSnapshot {
    const state = this.states.get(routeId);
    if (!state) {
      return {
        status: 'healthy',
        failures: 0,
        openUntil: null,
        lastError: null,
        lastFailureAt: null,
        lastSuccessAt: null,
      };
    }
    const cooling = state.openUntil > now;
    return {
      status: cooling ? 'cooldown' : state.failures > 0 ? 'degraded' : 'healthy',
      failures: state.failures,
      openUntil: cooling ? state.openUntil : null,
      lastError: state.lastError,
      lastFailureAt: state.lastFailureAt,
      lastSuccessAt: state.lastSuccessAt,
    };
  }
}
