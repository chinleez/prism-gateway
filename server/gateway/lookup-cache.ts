import type { ApiKeyRow, ModelRow, ProviderRow, RouteRow, Store } from '../db.js';

export interface CandidatePair {
  route: RouteRow;
  provider: ProviderRow;
}

const KEY_MODEL_TTL_MS = 3_000;
const CANDIDATE_TTL_MS = 1_000;

/**
 * Short-TTL in-memory cache for hot-path gateway lookups, explicitly invalidated
 * on every admin mutation. Returned rows are shallow-copied so callers never mutate shared cache.
 */
export class GatewayLookupCache {
  private readonly apiKeys = new Map<string, { row: ApiKeyRow | null; at: number }>();
  private readonly models = new Map<string, { row: ModelRow | null; at: number }>();
  private readonly candidates = new Map<string, { rows: CandidatePair[]; at: number }>();

  invalidate(): void {
    this.apiKeys.clear();
    this.models.clear();
    this.candidates.clear();
  }

  getApiKeyByHash(store: Store, hash: string, now = Date.now()): ApiKeyRow | null {
    const hit = this.apiKeys.get(hash);
    if (hit && now - hit.at < KEY_MODEL_TTL_MS) {
      return hit.row ? { ...hit.row } : null;
    }
    const row = store.get<ApiKeyRow>('SELECT * FROM api_keys WHERE key_hash = ?', hash) ?? null;
    if (this.apiKeys.size > 5_000) this.apiKeys.clear();
    this.apiKeys.set(hash, { row, at: now });
    return row ? { ...row } : null;
  }

  getModelByName(store: Store, name: string, now = Date.now()): ModelRow | null {
    const key = name.toLowerCase();
    const hit = this.models.get(key);
    if (hit && now - hit.at < KEY_MODEL_TTL_MS) {
      return hit.row ? { ...hit.row } : null;
    }
    const row = store.get<ModelRow>('SELECT * FROM models WHERE name = ?', name) ?? null;
    if (this.models.size > 5_000) this.models.clear();
    this.models.set(key, { row, at: now });
    return row ? { ...row } : null;
  }

  getCandidatePairs(modelId: string, now = Date.now()): CandidatePair[] | null {
    const hit = this.candidates.get(modelId);
    if (!hit || now - hit.at >= CANDIDATE_TTL_MS) return null;
    return hit.rows.map((p) => ({ route: { ...p.route }, provider: { ...p.provider } }));
  }

  setCandidatePairs(modelId: string, rows: CandidatePair[], now = Date.now()): void {
    if (this.candidates.size > 1_000) this.candidates.clear();
    this.candidates.set(modelId, { rows, at: now });
  }
}
