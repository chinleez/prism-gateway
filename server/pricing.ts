/**
 * Token cost pricing helpers.
 *
 * All unit prices are USD per 1,000,000 tokens. Built-in presets are reference prices
 * so common models are priced out of the box; users can override per model.
 */

export interface ModelPrice {
  input: number;
  output: number;
  /** Falls back to `input` when null/undefined. */
  cacheRead: number | null;
  /** Falls back to `input` when null/undefined. */
  cacheWrite: number | null;
}

export interface EffectivePrice extends ModelPrice {
  cacheRead: number;
  cacheWrite: number;
  source: 'custom' | 'openrouter' | 'preset';
  matchedBy?: string;
}

export interface CustomPriceColumns {
  price_input: number | null;
  price_output: number | null;
  price_cache_read: number | null;
  price_cache_write: number | null;
}

interface PresetRule {
  pattern: string;
  input: number;
  output: number;
  cacheRead?: number | null;
  cacheWrite?: number | null;
}

// Ordered specific -> general; first substring match (case-insensitive) wins.
const PRESET_RULES: PresetRule[] = [
  // OpenAI chat / codex
  { pattern: 'gpt-4o-mini', input: 0.15, output: 0.6, cacheRead: 0.075 },
  { pattern: 'gpt-4o', input: 2.5, output: 10, cacheRead: 1.25 },
  { pattern: 'gpt-4.1-nano', input: 0.1, output: 0.4, cacheRead: 0.025 },
  { pattern: 'gpt-4.1-mini', input: 0.4, output: 1.6, cacheRead: 0.1 },
  { pattern: 'gpt-4.1', input: 2, output: 8, cacheRead: 0.5 },
  { pattern: 'gpt-5-nano', input: 0.05, output: 0.4, cacheRead: 0.005 },
  { pattern: 'gpt-5-mini', input: 0.25, output: 2, cacheRead: 0.025 },
  { pattern: 'gpt-5.2', input: 1.75, output: 14, cacheRead: 0.175 },
  { pattern: 'gpt-5-pro', input: 15, output: 120 },
  { pattern: 'gpt-5', input: 1.25, output: 10, cacheRead: 0.125 },
  { pattern: 'gpt-4-turbo', input: 10, output: 30 },
  { pattern: 'o4-mini', input: 1.1, output: 4.4, cacheRead: 0.275 },
  { pattern: 'o3-mini', input: 1.1, output: 4.4, cacheRead: 0.275 },
  { pattern: 'o3-pro', input: 20, output: 80 },
  { pattern: 'o3', input: 2, output: 8, cacheRead: 0.5 },
  { pattern: 'text-embedding-3-large', input: 0.13, output: 0 },
  { pattern: 'text-embedding-3-small', input: 0.02, output: 0 },
  { pattern: 'text-embedding-ada-002', input: 0.1, output: 0 },
  // Anthropic Claude
  { pattern: 'claude-opus-4-5', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  { pattern: 'claude-opus-4-6', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  { pattern: 'opus-4-5', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  { pattern: 'opus-4-1', input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  { pattern: 'claude-opus-4', input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  { pattern: 'claude-3-opus', input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  { pattern: 'sonnet-4', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  { pattern: '3-7-sonnet', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  { pattern: '3-5-sonnet', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  { pattern: 'haiku-4-5', input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  { pattern: '3-5-haiku', input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  { pattern: '3-haiku', input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite: 0.3 },
  { pattern: 'sonnet', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  { pattern: 'opus', input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  { pattern: 'haiku', input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  // DeepSeek
  { pattern: 'deepseek-reasoner', input: 0.55, output: 2.19, cacheRead: 0.14 },
  { pattern: 'deepseek-r1', input: 0.55, output: 2.19, cacheRead: 0.14 },
  { pattern: 'deepseek-chat', input: 0.28, output: 0.42, cacheRead: 0.028 },
  { pattern: 'deepseek-v3', input: 0.28, output: 0.42, cacheRead: 0.028 },
  { pattern: 'deepseek', input: 0.28, output: 0.42, cacheRead: 0.028 },
  // Google Gemini
  { pattern: 'gemini-3-pro', input: 1.25, output: 10, cacheRead: 0.125 },
  { pattern: 'gemini-2.5-pro', input: 1.25, output: 10, cacheRead: 0.125 },
  { pattern: 'gemini-2.5-flash-lite', input: 0.1, output: 0.4, cacheRead: 0.01 },
  { pattern: 'gemini-2.5-flash', input: 0.3, output: 2.5, cacheRead: 0.03 },
  { pattern: 'gemini-3-flash', input: 0.3, output: 2.5, cacheRead: 0.03 },
  { pattern: 'gemini-2.0-flash', input: 0.1, output: 0.4, cacheRead: 0.025 },
];

export function findPresetPrice(
  ...candidates: Array<string | null | undefined>
): { price: ModelPrice; matchedBy: string } | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const lower = candidate.toLowerCase();
    for (const rule of PRESET_RULES) {
      if (lower.includes(rule.pattern)) {
        return {
          matchedBy: rule.pattern,
          price: {
            input: rule.input,
            output: rule.output,
            cacheRead: rule.cacheRead ?? null,
            cacheWrite: rule.cacheWrite ?? null,
          },
        };
      }
    }
  }
  return null;
}

export function toEffectivePrice(price: ModelPrice, source: 'custom' | 'openrouter' | 'preset', matchedBy?: string): EffectivePrice {
  return {
    input: price.input,
    output: price.output,
    cacheRead: price.cacheRead ?? price.input,
    cacheWrite: price.cacheWrite ?? price.input,
    source,
    ...(matchedBy ? { matchedBy } : {}),
  };
}

export function hasCustomPrice(row: CustomPriceColumns | null | undefined): boolean {
  return Boolean(row && row.price_input !== null && row.price_output !== null);
}

/**
 * Resolves the price for a request/model:
 * 1. Explicit custom price on the model (if both input & output set) -> source 'custom'.
 * 2. Built-in preset matched by upstream model name first, then public model name -> source 'preset'.
 * 3. null (unpriced).
 */
export interface CatalogLookupLike {
  lookup: (...names: Array<string | null | undefined>) => { item: ModelPrice; matchedId: string } | null;
}

export function resolvePrice(
  row: CustomPriceColumns | null | undefined,
  upstreamModel?: string | null,
  publicModel?: string | null,
  catalog?: CatalogLookupLike | null,
): EffectivePrice | null {
  if (row && row.price_input !== null && row.price_output !== null) {
    return toEffectivePrice(
      {
        input: row.price_input,
        output: row.price_output,
        cacheRead: row.price_cache_read,
        cacheWrite: row.price_cache_write,
      },
      'custom',
    );
  }
  if (catalog) {
    const hit = catalog.lookup(upstreamModel ?? null, publicModel ?? null);
    if (hit) return toEffectivePrice(hit.item, 'openrouter', hit.matchedId);
  }
  const preset = findPresetPrice(upstreamModel, publicModel);
  if (preset) return toEffectivePrice(preset.price, 'preset', preset.matchedBy);
  return null;
}

export function computeUsageCostUsd(
  usage: { prompt_tokens: number; completion_tokens: number; cached_tokens?: number | null; cache_write_tokens?: number | null } | null | undefined,
  price: ModelPrice | null,
): number | null {
  if (!usage || !price) return null;
  const cached = Math.max(0, usage.cached_tokens ?? 0);
  const write = Math.max(0, usage.cache_write_tokens ?? 0);
  const completion = Math.max(0, usage.completion_tokens ?? 0);
  // prompt_tokens is total input tokens for OpenAI and input+read+write for Anthropic (normalized in usageFromAnthropic).
  const uncachedInput = Math.max(0, usage.prompt_tokens - cached - write);
  const cacheReadPrice = price.cacheRead ?? price.input;
  const cacheWritePrice = price.cacheWrite ?? price.input;
  const rawUsd =
    (uncachedInput * price.input +
      cached * cacheReadPrice +
      write * cacheWritePrice +
      completion * price.output) /
    1_000_000;
  if (!Number.isFinite(rawUsd) || rawUsd < 0) return null;
  return Math.round(rawUsd * 1e8) / 1e8;
}
