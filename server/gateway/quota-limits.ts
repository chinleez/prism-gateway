export type QuotaWindowKind = '5h' | '7d';

export interface QuotaWindowStat {
  /** 0..100 percentage of window quota consumed. */
  usedPercent: number;
  /** Epoch ms when window resets (null when upstream didn't report). */
  resetAt: number | null;
}

export interface RateLimitSnapshot {
  fiveHour: QuotaWindowStat | null;
  sevenDay: QuotaWindowStat | null;
  updatedAt: number;
}

export interface ParsedQuotaLimit {
  /** Non-null when rate limit corresponds to a long 5h or 7d quota window. */
  window: QuotaWindowKind | null;
  /** Absolute epoch ms for blocking window reset (when known). */
  resetAt: number | null;
  /** Relative ms until retry/reset as reported by headers/body. */
  retryAfterMs: number | null;
  snapshot: Partial<Pick<RateLimitSnapshot, 'fiveHour' | 'sevenDay'>>;
}

export function headersToRecord(headers: Headers | Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof (headers as Headers).forEach === 'function' && typeof (headers as Headers).get === 'function') {
    (headers as Headers).forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  for (const [k, v] of Object.entries(headers as Record<string, string | undefined>)) {
    if (typeof v === 'string') out[k.toLowerCase()] = v;
  }
  return out;
}

function getHeader(headers: Record<string, string>, name: string): string | undefined {
  if (headers[name] !== undefined) return headers[name];
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) return headers[k];
  }
  return undefined;
}

/** Parses epoch seconds/ms, relative duration strings ("2m30s", "500ms") or ISO/HTTP dates into absolute epoch ms. */
export function parseResetTimeToMs(raw: string | undefined | null, now: number): number | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;

  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || n < 0) return null;
    if (n >= 1e11) return Math.round(n); // epoch ms
    if (n >= 1e9) return Math.round(n * 1000); // epoch seconds
    return now + Math.round(n * 1000); // relative seconds
  }

  // Duration strings like "2m30s", "1h20m15s", "45s", "500ms", "1h"
  if (/\d/.test(s) && /^[\d.\s]+(ms|s|m|h|d)([\d.\s]+(ms|s|m|h|d))*$/i.test(s.replace(/([a-z]+)\s+/gi, '$1'))) {
    let totalMs = 0;
    const re = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/gi;
    let matched = false;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s)) !== null) {
      matched = true;
      const val = Number(m[1]);
      const unit = m[2].toLowerCase();
      const mult = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
      totalMs += val * mult;
    }
    if (matched && Number.isFinite(totalMs)) return now + Math.round(totalMs);
  }

  // Absolute ISO-8601 / RFC-2822 HTTP date
  if (/[-:T]|\sGMT/i.test(s)) {
    const ts = Date.parse(s);
    if (Number.isFinite(ts) && ts > now - 3_600_000 && ts < now + 30 * 86_400_000) return ts;
  }
  return null;
}

function parseDurationMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    if (raw >= 1e11) return Math.max(0, raw - Date.now());
    return raw < 1e8 ? Math.round(raw * 1000) : null;
  }
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n >= 1e9 ? null : Math.round(n * 1000);
  }
  const m = s.match(/^(?:([\d.]+)h)?\s*(?:([\d.]+)m)?\s*(?:([\d.]+)s)?\s*(?:([\d.]+)ms)?$/i);
  if (m && (m[1] || m[2] || m[3] || m[4])) {
    return Math.round(Number(m[1] || 0) * 3_600_000 + Number(m[2] || 0) * 60_000 + Number(m[3] || 0) * 1000 + Number(m[4] || 0));
  }
  return null;
}

function parseUsedPercent(raw: string | undefined, fractionHint: boolean): number | null {
  if (raw === undefined) return null;
  const n = Number(String(raw).replace('%', '').trim());
  if (!Number.isFinite(n) || n < 0) return null;
  const pct = fractionHint && n <= 1 ? n * 100 : n;
  return Math.min(100, Math.max(0, Math.round(pct * 10) / 10));
}

export function parseQuotaHeadersAndBody(
  status: number,
  headersInput: Record<string, string>,
  bodyText: string | null | undefined,
  now = Date.now(),
): ParsedQuotaLimit {
  const h = (name: string) => getHeader(headersInput, name);
  const snapshot: Partial<Pick<RateLimitSnapshot, 'fiveHour' | 'sevenDay'>> = {};

  // Anthropic unified rate-limit headers (5h and 7d windows).
  const u5Raw = h('anthropic-ratelimit-unified-5h-utilization');
  const r5Raw = h('anthropic-ratelimit-unified-5h-reset');
  const u7Raw = h('anthropic-ratelimit-unified-7d-utilization') ?? h('anthropic-ratelimit-unified-7-day-utilization');
  const r7Raw = h('anthropic-ratelimit-unified-7d-reset') ?? h('anthropic-ratelimit-unified-7-day-reset');

  if (u5Raw !== undefined || r5Raw !== undefined) {
    snapshot.fiveHour = {
      usedPercent: parseUsedPercent(u5Raw, true) ?? 0,
      resetAt: parseResetTimeToMs(r5Raw, now),
    };
  }
  if (u7Raw !== undefined || r7Raw !== undefined) {
    snapshot.sevenDay = {
      usedPercent: parseUsedPercent(u7Raw, true) ?? 0,
      resetAt: parseResetTimeToMs(r7Raw, now),
    };
  }

  // OpenAI Codex subscription headers: primary / secondary windows keyed by window-minutes.
  for (const prefix of ['x-codex-primary', 'x-codex-secondary'] as const) {
    const wm = Number(h(`${prefix}-window-minutes`));
    const usedRaw = h(`${prefix}-used-percent`);
    const resetAtRaw = h(`${prefix}-reset-at`);
    const resetAfterRaw = h(`${prefix}-reset-after-seconds`);
    if (usedRaw === undefined && resetAtRaw === undefined && resetAfterRaw === undefined) continue;
    let resetAt = parseResetTimeToMs(resetAtRaw, now);
    if (!resetAt && resetAfterRaw !== undefined) {
      const afterSec = Number(resetAfterRaw);
      if (Number.isFinite(afterSec) && afterSec >= 0) resetAt = now + Math.round(afterSec * 1000);
    }
    const kind: QuotaWindowKind =
      Number.isFinite(wm) && wm > 0 ? (wm >= 1440 ? '7d' : '5h') : prefix === 'x-codex-secondary' ? '7d' : '5h';
    const stat = {
      usedPercent: parseUsedPercent(usedRaw, false) ?? 0,
      resetAt,
    };
    if (kind === '7d') {
      snapshot.sevenDay = snapshot.sevenDay
        ? { usedPercent: Math.max(snapshot.sevenDay.usedPercent, stat.usedPercent), resetAt: stat.resetAt ?? snapshot.sevenDay.resetAt }
        : stat;
    } else {
      snapshot.fiveHour = snapshot.fiveHour
        ? { usedPercent: Math.max(snapshot.fiveHour.usedPercent, stat.usedPercent), resetAt: stat.resetAt ?? snapshot.fiveHour.resetAt }
        : stat;
    }
  }

  // Retry-After header (seconds or HTTP date) and duration/JSON hints.
  let retryAfterMs: number | null = null;
  const raRaw = h('retry-after');
  if (raRaw !== undefined) {
    const fromReset = parseResetTimeToMs(raRaw, now);
    if (/^\d+(\.\d+)?$/.test(raRaw.trim())) {
      retryAfterMs = fromReset !== null ? Math.max(0, fromReset - now) : null;
    } else {
      const directMs = parseDurationMs(raRaw);
      retryAfterMs = directMs ?? (fromReset !== null ? Math.max(0, fromReset - now) : null);
    }
  }
  const reqResetMs = parseResetTimeToMs(h('x-ratelimit-reset-requests'), now);
  if (retryAfterMs === null && reqResetMs !== null && reqResetMs - now > 0) {
    retryAfterMs = reqResetMs - now;
  }

  // Try parsing JSON error body for retry_after / reset_at fields and window keywords.
  const textLower = (bodyText ?? '').toLowerCase();
  if (bodyText && bodyText.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      const errObj = parsed.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : parsed;
      const ra = errObj.retry_after ?? errObj.retryAfter ?? parsed.retry_after;
      if (retryAfterMs === null) {
        const dMs = parseDurationMs(ra);
        if (dMs !== null) retryAfterMs = dMs;
      }
      const resetVal = errObj.reset_at ?? errObj.resets_at ?? errObj.resetAt ?? parsed.reset_at;
      if (resetVal !== undefined) {
        const absTs = parseResetTimeToMs(typeof resetVal === 'string' || typeof resetVal === 'number' ? String(resetVal) : null, now);
        if (absTs !== null) {
          snapshot.fiveHour = snapshot.fiveHour ?? { usedPercent: 100, resetAt: null };
          if (!snapshot.fiveHour.resetAt) snapshot.fiveHour.resetAt = absTs;
        }
      }
    } catch {
      // not JSON
    }
  }

  let window: QuotaWindowKind | null = null;
  let blockingResetAt: number | null = null;

  if (status === 429) {
    const claim = (h('anthropic-ratelimit-unified-representative-claim') ?? '').toLowerCase();
    if (claim.includes('seven') || claim.includes('7d') || claim.includes('week')) window = '7d';
    else if (claim.includes('five') || claim.includes('5h') || claim.includes('hour')) window = '5h';

    if (!window) {
      const is7d = /7[-_\s]?days?\b|seven[-_\s]?days?\b|weekly\b|week[-_\s]?limit|7d[_\s-]?limit|\b7d\b|周限额|七天|7\s*天/i.test(textLower);
      const is5h = /5[-_\s]?hours?\b|five[-_\s]?hours?\b|5h[_\s-]?limit|\b5h\b|五小时|5\s*小时/i.test(textLower);
      if (is7d && !is5h) window = '7d';
      else if (is5h && !is7d) window = '5h';
      else if (is7d && is5h) window = null; // resolved below by utilization
    }

    if (!window) {
      // Infer from saturation when upstream reports window utilization >=99.5%.
      const f5 = snapshot.fiveHour?.usedPercent ?? 0;
      const f7 = snapshot.sevenDay?.usedPercent ?? 0;
      if (f7 >= 99.5 && f7 >= f5) window = '7d';
      else if (f5 >= 99.5) window = '5h';
    }

    const unifiedReset = parseResetTimeToMs(h('anthropic-ratelimit-unified-reset'), now);
    if (window === '7d') {
      blockingResetAt = snapshot.sevenDay?.resetAt ?? unifiedReset;
    } else if (window === '5h') {
      blockingResetAt = snapshot.fiveHour?.resetAt ?? unifiedReset;
    }

    if (retryAfterMs === null && retryAfterMs !== 0) {
      // Body text like "retry after 3600 seconds" or "resets in 2 hours".
      const m = (bodyText ?? '').match(/retry\s*after\s+(\d+(?:\.\d+)?)\s*(s|sec|seconds|m|min|minutes|h|hours)?/i);
      if (m) {
        const mult = m[2]?.toLowerCase().startsWith('h') ? 3_600_000 : m[2]?.toLowerCase().startsWith('m') ? 60_000 : 1000;
        retryAfterMs = Math.round(Number(m[1]) * mult);
      }
    }
    if (retryAfterMs !== null && retryAfterMs <= 0) retryAfterMs = null;
  }

  if (blockingResetAt !== null && retryAfterMs === null) {
    const diff = blockingResetAt - now;
    if (diff > 0) retryAfterMs = diff;
  }

  return { window, resetAt: blockingResetAt, retryAfterMs, snapshot };
}

/** Computes next probe timestamp for a newly rate-limited account (null = use default backoff). */
export function computeRateLimitNextProbeAt(
  info: ParsedQuotaLimit,
  now: number,
  fallbackInitialMs: number,
): number | null {
  const maxWindowMs = 9 * 86_400_000; // sanity cap 9 days (7d limit max ~7d)
  if (info.window) {
    if (info.resetAt !== null && info.resetAt > now + 5_000 && info.resetAt < now + maxWindowMs) {
      return Math.round(info.resetAt + 5_000);
    }
    if (info.retryAfterMs !== null && info.retryAfterMs > 0) {
      return now + Math.round(Math.min(info.retryAfterMs, maxWindowMs)) + 3_000;
    }
    // No reset info given: 5h windows won't recover in 15s, don't spam upstream.
    return now + (info.window === '5h' ? 15 * 60_000 : 60 * 60_000);
  }
  if (info.retryAfterMs !== null && info.retryAfterMs > 0) {
    return now + Math.max(5_000, Math.min(Math.round(info.retryAfterMs), 3_600_000)) + 2_000;
  }
  void fallbackInitialMs;
  return null;
}

export function parseRateLimitSnapshotJson(raw: string | null | undefined): RateLimitSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as RateLimitSnapshot;
    if (!parsed || typeof parsed !== 'object') return null;
    const cleanStat = (s: unknown): QuotaWindowStat | null => {
      if (!s || typeof s !== 'object') return null;
      const r = s as { usedPercent?: unknown; resetAt?: unknown };
      if (typeof r.usedPercent !== 'number' || !Number.isFinite(r.usedPercent)) return null;
      return { usedPercent: r.usedPercent, resetAt: typeof r.resetAt === 'number' ? r.resetAt : null };
    };
    const fiveHour = cleanStat(parsed.fiveHour);
    const sevenDay = cleanStat(parsed.sevenDay);
    if (!fiveHour && !sevenDay) return null;
    return { fiveHour, sevenDay, updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0 };
  } catch {
    return null;
  }
}

/** Serializes snapshot to a client DTO with ISO timestamps. */
export function rateLimitSnapshotToDto(snap: RateLimitSnapshot | null) {
  if (!snap) return null;
  const conv = (s: QuotaWindowStat | null) =>
    s ? { usedPercent: s.usedPercent, resetAt: s.resetAt !== null ? new Date(s.resetAt).toISOString() : null } : null;
  return {
    fiveHour: conv(snap.fiveHour),
    sevenDay: conv(snap.sevenDay),
    updatedAt: new Date(snap.updatedAt).toISOString(),
  };
}
