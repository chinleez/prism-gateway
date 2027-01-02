import type { Store } from './db.js';

export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const SETTINGS_CATALOG_KEY = 'openrouter_price_catalog';
const SETTINGS_AUTO_SYNC_KEY = 'openrouter_price_auto_sync';

export interface OpenRouterPriceItem {
  /** OpenRouter model id, e.g. "openai/gpt-4o". */
  id: string;
  /** USD per 1M input tokens. */
  input: number;
  /** USD per 1M output tokens. */
  output: number;
  /** USD per 1M cache-read tokens (null when not specified). */
  cacheRead: number | null;
  /** USD per 1M cache-write tokens (null when not specified). */
  cacheWrite: number | null;
}

interface StoredCatalog {
  syncedAt: string;
  items: OpenRouterPriceItem[];
}

interface CatalogIndex {
  byId: Map<string, OpenRouterPriceItem>;
  byNormId: Map<string, OpenRouterPriceItem[]>;
  byNormBare: Map<string, OpenRouterPriceItem[]>;
}

const VENDOR_PRIORITY = [
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'x-ai',
  'moonshotai',
  'qwen',
  'z-ai',
  'meta-llama',
  'mistralai',
  'cohere',
  'minimax',
];

function normDigits(value: string): string {
  let out = value;
  for (let i = 0; i < 3; i += 1) {
    const next = out.replace(/(\d)[.-](\d)/g, '$1-$2');
    if (next === out) break;
    out = next;
  }
  return out;
}

function bareOf(id: string): string {
  const idx = id.indexOf('/');
  return idx === -1 ? id : id.slice(idx + 1);
}

function vendorOf(id: string): string {
  const idx = id.indexOf('/');
  return idx === -1 ? '' : id.slice(0, idx);
}

function stripDateSuffix(normBare: string): string {
  return normBare
    .replace(/-20\d{2}-\d{2}-\d{2}$/, '')
    .replace(/-20\d{6}$/, '')
    .replace(/-latest$/, '');
}

function pickCandidate(candidates: OpenRouterPriceItem[], preferredVendor: string | null): OpenRouterPriceItem | null {
  if (candidates.length === 0) return null;
  if (preferredVendor) {
    const exactVendor = candidates.find((c) => vendorOf(c.id).toLowerCase() === preferredVendor.toLowerCase());
    if (exactVendor) return exactVendor;
  }
  for (const vendor of VENDOR_PRIORITY) {
    const hit = candidates.find((c) => vendorOf(c.id).toLowerCase() === vendor);
    if (hit) return hit;
  }
  return candidates[0];
}

/** Parses OpenRouter /api/v1/models payload into per-1M USD prices, excluding batch/free special variants. */
export function parseOpenRouterCatalog(payload: unknown): OpenRouterPriceItem[] {
  if (!payload || typeof payload !== 'object' || !Array.isArray((payload as { data?: unknown }).data)) {
    throw new Error('OpenRouter 返回格式不正确（缺少 data 数组）');
  }
  const toPerMillion = (v: unknown): number | null => {
    if (typeof v !== 'string' && typeof v !== 'number') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.round(n * 1_000_000 * 1e6) / 1e6;
  };

  const seen = new Set<string>();
  const items: OpenRouterPriceItem[] = [];
  for (const entry of (payload as { data: unknown[] }).data) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    // Skip ~vendor/... alias pointers and :batch / :free special-pricing variants.
    if (!id || id.startsWith('~') || id.includes(':')) continue;
    const pricing = rec.pricing && typeof rec.pricing === 'object' ? (rec.pricing as Record<string, unknown>) : null;
    if (!pricing) continue;
    const input = toPerMillion(pricing.prompt);
    const output = toPerMillion(pricing.completion);
    if (input === null || output === null) continue;
    const lowerId = id.toLowerCase();
    if (seen.has(lowerId)) continue;
    seen.add(lowerId);
    items.push({
      id,
      input,
      output,
      cacheRead: toPerMillion(pricing.input_cache_read),
      cacheWrite: toPerMillion(pricing.input_cache_write),
    });
  }
  return items;
}

/**
 * Cached OpenRouter price catalog backed by SQLite settings (offline-resilient) and
 * exact/normalized in-memory indexes for sub-millisecond per-request price resolution.
 */
export class OpenRouterCatalog {
  syncedAt: string | null = null;
  items: OpenRouterPriceItem[] = [];
  fetchImpl: typeof fetch = fetch;

  private byId = new Map<string, OpenRouterPriceItem>();
  private byNormId = new Map<string, OpenRouterPriceItem[]>();
  private byNormBare = new Map<string, OpenRouterPriceItem[]>();
  private inFlightSync: Promise<{ syncedAt: string; count: number }> | null = null;

  constructor(private readonly store: Store) {
    this.loadFromDb();
  }

  private loadFromDb(): void {
    const raw = this.store.getSetting(SETTINGS_CATALOG_KEY);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as StoredCatalog;
      if (parsed && typeof parsed.syncedAt === 'string' && Array.isArray(parsed.items)) {
        this.syncedAt = parsed.syncedAt;
        this.items = parsed.items;
        this.rebuildIndexes();
      }
    } catch {
      // Corrupt cache ignored.
    }
  }

  private rebuildIndexes(): void {
    const idx: CatalogIndex = { byId: new Map(), byNormId: new Map(), byNormBare: new Map() };
    for (const item of this.items) {
      const id = item.id.toLowerCase();
      if (!idx.byId.has(id)) idx.byId.set(id, item);
      const normId = normDigits(id);
      const arrN = idx.byNormId.get(normId) ?? [];
      arrN.push(item);
      idx.byNormId.set(normId, arrN);
      const normBare = normDigits(bareOf(id));
      const arrB = idx.byNormBare.get(normBare) ?? [];
      arrB.push(item);
      idx.byNormBare.set(normBare, arrB);
    }
    this.byId = idx.byId;
    this.byNormId = idx.byNormId;
    this.byNormBare = idx.byNormBare;
  }

  get autoSync(): boolean {
    return this.store.getSetting(SETTINGS_AUTO_SYNC_KEY) !== '0';
  }

  setAutoSync(enabled: boolean): void {
    this.store.setSetting(SETTINGS_AUTO_SYNC_KEY, enabled ? '1' : '0');
  }

  isStale(maxAgeMs = 24 * 3_600_000): boolean {
    if (!this.syncedAt) return true;
    const t = Date.parse(this.syncedAt);
    return !Number.isFinite(t) || Date.now() - t > maxAgeMs;
  }

  async sync(): Promise<{ syncedAt: string; count: number }> {
    if (this.inFlightSync) return this.inFlightSync;
    this.inFlightSync = (async () => {
      const res = await this.fetchImpl(OPENROUTER_MODELS_URL, {
        signal: AbortSignal.timeout(20_000),
        headers: { Accept: 'application/json', 'User-Agent': 'prism-gateway-pricing' },
      });
      if (!res.ok) throw new Error(`OpenRouter 价目接口返回 HTTP ${res.status}`);
      const payload = await res.json();
      const items = parseOpenRouterCatalog(payload);
      if (items.length < 50) {
        throw new Error(`OpenRouter 返回的有效模型数量异常（仅 ${items.length} 个），已保留原有缓存`);
      }
      const syncedAt = new Date().toISOString();
      this.store.setSetting(SETTINGS_CATALOG_KEY, JSON.stringify({ syncedAt, items } satisfies StoredCatalog));
      this.syncedAt = syncedAt;
      this.items = items;
      this.rebuildIndexes();
      return { syncedAt, count: items.length };
    })().finally(() => {
      this.inFlightSync = null;
    });
    return this.inFlightSync;
  }

  /** Exact/normalized lookup; never uses loose substring matching (so gpt-4o never matches gpt-4o-mini). */
  lookup(...names: Array<string | null | undefined>): { item: OpenRouterPriceItem; matchedId: string } | null {
    for (const raw of names) {
      if (!raw || typeof raw !== 'string') continue;
      const q = raw.trim().toLowerCase();
      if (!q) continue;
      const vendorHint = q.includes('/') ? vendorOf(q) : null;

      // 1. Exact full OpenRouter id.
      const exact = this.byId.get(q);
      if (exact) return { item: exact, matchedId: exact.id };

      // 2. Normalized full id (handles claude-sonnet-4-5 vs claude-sonnet-4.5).
      const fullNorm = pickCandidate(this.byNormId.get(normDigits(q)) ?? [], vendorHint);
      if (fullNorm) return { item: fullNorm, matchedId: fullNorm.id };

      // 3. Bare model name exact-normalized (handles gpt-4o -> openai/gpt-4o).
      const bare = bareOf(q);
      const normBare = normDigits(bare);
      const bareHit = pickCandidate(this.byNormBare.get(normBare) ?? [], vendorHint);
      if (bareHit) return { item: bareHit, matchedId: bareHit.id };

      // 4. Date-suffix stripped fallback (e.g. claude-sonnet-4-5-20250929 -> claude-sonnet-4-5).
      const baseBare = stripDateSuffix(normBare);
      if (baseBare && baseBare !== normBare) {
        const baseHit = pickCandidate(this.byNormBare.get(baseBare) ?? [], vendorHint);
        if (baseHit) return { item: baseHit, matchedId: baseHit.id };
        if (vendorHint) {
          const vHit = pickCandidate(this.byNormId.get(`${vendorHint}/${baseBare}`) ?? [], vendorHint);
          if (vHit) return { item: vHit, matchedId: vHit.id };
        }
      }
    }
    return null;
  }
}
