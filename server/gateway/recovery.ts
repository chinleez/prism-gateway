import type { SecretBox } from '../crypto.js';
import type { AppConfig } from '../config.js';
import type { DegradeKind, ProviderRow, RouteRow, Store } from '../db.js';
import { HttpError, errorMessage, redactSecrets, truncate } from '../http.js';
import {
  buildProviderProbe,
  probeErrorMessage,
  prepareUpstreamRequest,
  resolveProvider,
} from './adapters.js';
import type { HealthRegistry } from './health.js';
import {
  computeRateLimitNextProbeAt,
  headersToRecord,
  parseQuotaHeadersAndBody,
  parseRateLimitSnapshotJson,
  type ParsedQuotaLimit,
  type RateLimitSnapshot,
} from './quota-limits.js';
import { applyUpstreamSessionHeaders } from './session-headers.js';
import { effectiveProviderType } from './router.js';

export interface ProbeOutcome {
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  message: string;
  rateInfo?: ParsedQuotaLimit;
}

export interface ProbeRunResult extends ProbeOutcome {
  recovered: boolean;
  providerDegraded: boolean;
}

interface ManagerDeps {
  store: Store;
  box: SecretBox | null;
  health: HealthRegistry;
  config: AppConfig;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  lookupCache?: import('./lookup-cache.js').GatewayLookupCache;
}

function infoWindowKeep(existing: string | null, httpStatus: number | null, win: '5h' | '7d' | null): string | null {
  if (httpStatus === 429) return win ?? existing;
  return existing;
}

function cleanText(value: string, max = 280): string {
  return truncate(redactSecrets(value), max);
}

/**
 * Account-level auto-degradation + background recovery probing.
 *
 * - Degraded providers are persisted in SQLite, so a restart never puts them back into routing.
 * - Routing (`loadCandidates`) excludes every provider with `degraded_at IS NOT NULL`, with no fail-open.
 * - While degraded, a background loop probes each account with exponential backoff (capped by
 *   `recoveryProbeMaxMs`) until a probe succeeds. Only a passing probe restores it to routing.
 */
export class AccountRecoveryManager {
  private readonly store: Store;
  private readonly box: SecretBox | null;
  private readonly health: HealthRegistry;
  private readonly config: AppConfig;
  private readonly fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  private readonly lookupCache?: import('./lookup-cache.js').GatewayLookupCache;
  private readonly lastSnapshotAt = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private readonly inFlight = new Set<string>();
  private readonly activeAborts = new Map<string, AbortController>();
  private closed = false;
  private started = false;

  constructor(deps: ManagerDeps) {
    this.store = deps.store;
    this.box = deps.box;
    this.health = deps.health;
    this.config = deps.config;
    this.fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
    this.lookupCache = deps.lookupCache;
  }

  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    // Resume accounts that were still degraded before a restart; probe them right away on boot.
    const now = Date.now();
    this.store.run(
      'UPDATE providers SET next_probe_at = ? WHERE degraded_at IS NOT NULL AND next_probe_at IS NULL',
      now,
    );
    this.scheduleTimer();
  }

  close(): void {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const controller of this.activeAborts.values()) controller.abort();
    this.activeAborts.clear();
  }

  /** Interval (ms) after the n-th consecutive failed probe. */
  backoffIntervalMs(failedProbes: number): number {
    const exponent = Math.min(Math.max(1, failedProbes), 20);
    const interval = this.config.recoveryProbeInitialMs * 2 ** (exponent - 1);
    return Math.min(this.config.recoveryProbeMaxMs, interval);
  }

  /**
   * Called by the proxy when a route attempt fails. Decides whether the failure should degrade
   * the whole provider account (auth / rate limit / upstream health) vs only that single route.
   */
  recordUpstreamFailure(
    providerId: string,
    status: number | null,
    error: string,
    consecutiveFailures: number,
    rateHeaders?: Record<string, string>,
  ): boolean {
    if (this.closed) return false;
    const row = this.store.get<Pick<ProviderRow, 'id' | 'degraded_at'>>(
      'SELECT id, degraded_at FROM providers WHERE id = ?',
      providerId,
    );
    if (!row || row.degraded_at !== null) return false;

    const now = Date.now();
    const quotaInfo = status === 429 ? parseQuotaHeadersAndBody(429, rateHeaders ?? {}, error, now) : null;
    if (status === 429 && rateHeaders) this.observeUpstreamResponse(providerId, status, rateHeaders, now);

    let kind: DegradeKind | null = null;
    let threshold = Infinity;
    let label = '';

    if (status === 401 || status === 403) {
      kind = 'auth';
      threshold = this.config.accountAuthThreshold;
      label = `鉴权异常（HTTP ${status}）`;
    } else if (status === 429) {
      kind = 'rate_limit';
      threshold = this.config.accountRateLimitThreshold;
      label =
        quotaInfo?.window === '5h'
          ? '5小时窗口限额已满（5h limit）'
          : quotaInfo?.window === '7d'
            ? '7天周限额已满（weekly / 7d limit）'
            : '上游限流（HTTP 429）';
    } else if (status === null || status === 408 || status >= 500) {
      kind = 'upstream';
      threshold = this.config.breakerThreshold;
      label = status === null ? '网络异常或请求超时' : `上游服务异常（HTTP ${status}）`;
    }

    // 404 (unknown upstream model) or 4xx request errors only cool down the single route.
    if (!kind || consecutiveFailures < threshold) return false;

    const suffix =
      threshold > 1 && consecutiveFailures > 1
        ? `${label}，连续失败 ${consecutiveFailures} 次`
        : label;
    const detail = cleanText(error.replace(/^HTTP \d+[：:]\s*/, ''), 200);
    const windowProbeAt = quotaInfo ? computeRateLimitNextProbeAt(quotaInfo, now, this.config.recoveryProbeInitialMs) : null;
    this.degradeProvider(providerId, kind, `${suffix}：${detail}`, {
      ...(windowProbeAt !== null ? { nextProbeAt: windowProbeAt } : {}),
      quotaWindow: quotaInfo?.window ?? null,
      quotaResetAt: quotaInfo?.window ? quotaInfo.resetAt : null,
    });
    return true;
  }

  /** Observes rate-limit utilization headers on upstream responses (throttled for non-429) to render 5h/7d bars. */
  observeUpstreamResponse(providerId: string, status: number, headers: Record<string, string>, now = Date.now(), force = false): void {
    if (!force && status !== 429 && now - (this.lastSnapshotAt.get(providerId) ?? 0) < 10_000) return;
    const info = parseQuotaHeadersAndBody(status, headers, null, now);
    if (!info.snapshot.fiveHour && !info.snapshot.sevenDay) return;
    this.lastSnapshotAt.set(providerId, now);
    if (this.lastSnapshotAt.size > 1000) this.lastSnapshotAt.clear();

    const row = this.store.get<{ rate_limit_snapshot: string | null }>(
      'SELECT rate_limit_snapshot FROM providers WHERE id = ?',
      providerId,
    );
    const prev = parseRateLimitSnapshotJson(row?.rate_limit_snapshot);
    const next: RateLimitSnapshot = {
      fiveHour: info.snapshot.fiveHour ?? prev?.fiveHour ?? null,
      sevenDay: info.snapshot.sevenDay ?? prev?.sevenDay ?? null,
      updatedAt: now,
    };
    this.store.run('UPDATE providers SET rate_limit_snapshot = ? WHERE id = ?', JSON.stringify(next), providerId);
  }

  /** Admin manually places an account into degraded state (also probed & auto-recovered once healthy). */
  manualDegrade(providerId: string, reason?: string): ProviderRow {
    const row = this.getProvider(providerId);
    if (!row) throw new Error('供应商不存在');
    this.degradeProvider(providerId, 'manual', cleanText(reason?.trim() || '管理员手动降级', 240));
    return this.getProvider(providerId)!;
  }

  /** Admin manually restores an account to normal routing immediately. */
  manualRecover(providerId: string): void {
    this.clearDegradation(providerId, true);
  }

  /**
   * Clears degradation flags and breaker state. Used for manual recovery and when connection
   * settings (API key / base URL / headers / type) are updated.
   */
  clearDegradation(providerId: string, resetHealth = true): void {
    const row = this.store.get<Pick<ProviderRow, 'id' | 'degraded_at'>>(
      'SELECT id, degraded_at FROM providers WHERE id = ?',
      providerId,
    );
    if (!row) return;
    const now = Date.now();
    const wasDegraded = row.degraded_at !== null;
    this.store.run(
      `UPDATE providers
          SET degraded_at = NULL, degrade_reason = NULL, degrade_kind = NULL,
              quota_window = NULL, quota_reset_at = NULL,
              probe_failures = 0, next_probe_at = NULL, last_probe_result = NULL,
              last_recovered_at = CASE WHEN ? THEN ? ELSE last_recovered_at END,
              recovery_count = recovery_count + CASE WHEN ? THEN 1 ELSE 0 END,
              updated_at = ?
        WHERE id = ?`,
      wasDegraded ? 1 : 0,
      now,
      wasDegraded ? 1 : 0,
      now,
      providerId,
    );
    this.lookupCache?.invalidate();
    if (resetHealth) this.resetProviderHealth(providerId);
    this.scheduleTimer();
  }

  /**
   * Runs one probe right now. If the provider is degraded and the probe passes, it is restored.
   * Throws if another probe is already running for this provider.
   */
  async probeNow(providerId: string): Promise<ProbeRunResult> {
    if (this.inFlight.has(providerId)) {
      throw new HttpError(409, '该供应商正在探活中，请稍候再试。', 'probe_in_progress');
    }
    return this.runProbe(providerId, false);
  }

  private getProvider(providerId: string): ProviderRow | undefined {
    return this.store.get<ProviderRow>('SELECT * FROM providers WHERE id = ?', providerId);
  }

  private routeIds(providerId: string): string[] {
    return this.store.all<{ id: string }>('SELECT id FROM routes WHERE provider_id = ?', providerId).map((r) => r.id);
  }

  private resetProviderHealth(providerId: string): void {
    this.health.resetProvider(providerId, this.routeIds(providerId));
  }

  private degradeProvider(
    providerId: string,
    kind: DegradeKind,
    reason: string,
    opts?: { nextProbeAt?: number; quotaWindow?: string | null; quotaResetAt?: number | null },
  ): void {
    const now = Date.now();
    const nextProbeAt = opts?.nextProbeAt ?? (now + this.config.recoveryProbeInitialMs);
    this.store.run(
      `UPDATE providers
          SET degraded_at = ?, degrade_reason = ?, degrade_kind = ?,
              probe_failures = 0, next_probe_at = ?, last_probe_result = NULL,
              quota_window = ?, quota_reset_at = ?, updated_at = ?
        WHERE id = ?`,
      now,
      cleanText(reason, 300),
      kind,
      nextProbeAt,
      opts?.quotaWindow ?? null,
      opts?.quotaResetAt ?? null,
      now,
      providerId,
    );
    this.lookupCache?.invalidate();
    if (!this.closed) {
      // Background timer runs on its own schedule; make sure it wakes up for this account.
      if (this.started) this.scheduleTimer();
    }
  }

  private scheduleTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.closed || !this.started) return;

    const row = this.store.get<{ next: number | null }>(
      'SELECT MIN(next_probe_at) AS next FROM providers WHERE degraded_at IS NOT NULL AND next_probe_at IS NOT NULL',
    );
    if (!row || row.next === null || row.next === undefined) return;

    const delay = Math.max(30, Number(row.next) - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runDueProbes();
    }, delay);
    this.timer.unref();
  }

  private async runDueProbes(): Promise<void> {
    if (this.closed) return;
    try {
      const due = this.store.all<{ id: string }>(
        'SELECT id FROM providers WHERE degraded_at IS NOT NULL AND next_probe_at IS NOT NULL AND next_probe_at <= ?',
        Date.now(),
      );
      const runnable = due.filter((item) => !this.inFlight.has(item.id));
      await Promise.allSettled(runnable.map((item) => this.runProbe(item.id, true)));
    } catch (error) {
      console.error('[prism] 恢复探活调度异常：', errorMessage(error));
    } finally {
      this.scheduleTimer();
    }
  }

  private async runProbe(providerId: string, persistFailure: boolean): Promise<ProbeRunResult> {
    const snapshot = this.getProvider(providerId);
    if (!snapshot) {
      return { ok: false, httpStatus: null, latencyMs: 0, message: '供应商不存在', recovered: false, providerDegraded: false };
    }

    this.inFlight.add(providerId);
    const controller = new AbortController();
    this.activeAborts.set(providerId, controller);
    try {
      const outcome = await this.performProbe(snapshot, controller.signal);
      if (this.closed) {
        return { ...outcome, recovered: false, providerDegraded: snapshot.degraded_at !== null };
      }

      const latest = this.getProvider(providerId);
      if (!latest) {
        return { ...outcome, recovered: false, providerDegraded: false };
      }
      const stillDegraded = latest.degraded_at !== null;
      let recovered = false;
      const now = Date.now();

      if (stillDegraded) {
        if (outcome.ok) {
          this.store.run(
            `UPDATE providers
                SET degraded_at = NULL, degrade_reason = NULL, degrade_kind = NULL,
                    quota_window = NULL, quota_reset_at = NULL,
                    probe_failures = 0, next_probe_at = NULL, last_probe_at = ?,
                    last_probe_result = ?, last_recovered_at = ?,
                    recovery_count = recovery_count + 1, updated_at = ?
              WHERE id = ? AND degraded_at IS NOT NULL`,
            now,
            cleanText(outcome.message, 300),
            now,
            now,
            providerId,
          );
          // Clear old route circuit-breaker failures so the recovered account is immediately eligible.
          this.resetProviderHealth(providerId);
          recovered = true;
        } else {
          const failures = (latest.probe_failures ?? 0) + 1;
          const interval = this.backoffIntervalMs(failures);
          let nextProbeAt = now + interval;
          let nextQuotaWindow = infoWindowKeep(latest.quota_window, outcome.httpStatus, outcome.rateInfo?.window ?? null);
          let nextQuotaResetAt = outcome.httpStatus === 429 ? (outcome.rateInfo?.resetAt ?? latest.quota_reset_at) : latest.quota_reset_at;

          if (outcome.httpStatus === 429 && outcome.rateInfo) {
            const computed = computeRateLimitNextProbeAt(outcome.rateInfo, now, interval);
            if (computed !== null) {
              nextProbeAt = computed;
            } else {
              nextProbeAt = now + interval;
            }
            // Gentle growth when 5h/7d window still full and upstream gave no reset hint (15m->30m or 60m->120m).
            if (outcome.rateInfo.window && !outcome.rateInfo.resetAt && outcome.rateInfo.retryAfterMs === null) {
              const baseMin = outcome.rateInfo.window === '5h' ? 15 : 60;
              const mins = Math.min(baseMin * 2, baseMin * Math.max(1, failures));
              nextProbeAt = now + mins * 60_000;
            }
          }

          this.store.run(
            `UPDATE providers
                SET probe_failures = ?, next_probe_at = ?, last_probe_at = ?,
                    last_probe_result = ?, quota_window = ?, quota_reset_at = ?, updated_at = ?
              WHERE id = ? AND degraded_at IS NOT NULL`,
            failures,
            nextProbeAt,
            now,
            cleanText(outcome.message, 300),
            nextQuotaWindow,
            nextQuotaResetAt,
            now,
            providerId,
          );
        }
      } else if (!persistFailure) {
        // Manual probe on a healthy account: record last check result without touching state.
        this.store.run(
          'UPDATE providers SET last_probe_at = ?, last_probe_result = ? WHERE id = ?',
          now,
          cleanText(outcome.message, 300),
          providerId,
        );
      }

      return { ...outcome, recovered, providerDegraded: recovered ? false : stillDegraded };
    } finally {
      this.lookupCache?.invalidate();
      this.inFlight.delete(providerId);
      this.activeAborts.delete(providerId);
      if (!this.closed) this.scheduleTimer();
    }
  }

  /**
   * Probe strategy:
   * - `auth` degradation: try lightweight GET /models first (free, verifies key works again);
   *   if /models does not exist (404/405), fall back to a tiny chat request.
   * - `rate_limit` / `upstream` / `manual`: send a tiny real generation request (max_tokens: 1),
   *   because /models often stays 200 even while the account's quota is exhausted (429).
   */
  private async performProbe(
    row: ProviderRow,
    outerSignal: AbortSignal,
  ): Promise<ProbeOutcome> {
    let resolved;
    try {
      resolved = resolveProvider(row, this.box);
    } catch (error) {
      return { ok: false, httpStatus: null, latencyMs: 0, message: `读取密钥失败：${cleanText(errorMessage(error))}` };
    }

    const preferModels = row.degrade_kind === 'auth' || !this.pickProbeRoute(row.id);
    if (preferModels) {
      const modelsOutcome = await this.runHttpProbe(row, resolved, null, outerSignal);
      if (modelsOutcome.ok || row.degrade_kind !== 'auth') return modelsOutcome;
      if (modelsOutcome.httpStatus !== 404 && modelsOutcome.httpStatus !== 405) return modelsOutcome;
      // /models missing on this compatible gateway -> fall back to tiny chat probe.
    }

    const route = this.pickProbeRoute(row.id);
    return this.runHttpProbe(row, resolved, route, outerSignal);
  }

  private pickProbeRoute(providerId: string): RouteRow | null {
    return (
      this.store.get<RouteRow>(
        `SELECT * FROM routes WHERE provider_id = ?
         ORDER BY enabled DESC, priority ASC, created_at ASC LIMIT 1`,
        providerId,
      ) ?? null
    );
  }

  private async runHttpProbe(
    row: ProviderRow,
    resolved: ReturnType<typeof resolveProvider>,
    route: RouteRow | null,
    outerSignal: AbortSignal,
  ): Promise<ProbeOutcome> {
    const timeoutMs = this.config.recoveryProbeTimeoutMs;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal =
      typeof AbortSignal.any === 'function'
        ? AbortSignal.any([outerSignal, timeoutSignal])
        : outerSignal;
    const started = Date.now();

    let url: string;
    let method: 'GET' | 'POST';
    let headers: Record<string, string>;
    let payload: string | undefined;

    if (route) {
      const routeResolved = { ...resolved, row: { ...resolved.row, type: effectiveProviderType(route, row) } };
      const built = prepareUpstreamRequest(
        'chat.completions',
        routeResolved,
        route,
        {
          model: route.upstream_model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
        },
        false,
      );
      url = built.url;
      method = 'POST';
      headers = built.headers;
      payload = JSON.stringify(built.body);
    } else {
      const built = buildProviderProbe(resolved);
      url = built.url;
      method = 'GET';
      headers = built.headers;
      payload = undefined;
    }

    let response: Response;
    try {
      const probeBody = payload ? JSON.parse(payload) : null;
      headers = applyUpstreamSessionHeaders(url, headers, probeBody, undefined, 'recovery-probe');
      response = await this.fetchImpl(url, { method, headers, body: payload, signal });
    } catch (error) {
      const latencyMs = Date.now() - started;
      if (outerSignal.aborted || this.closed) {
        return { ok: false, httpStatus: null, latencyMs, message: '探活已中止' };
      }
      const timedOut = timeoutSignal.aborted || (error as { name?: string }).name === 'TimeoutError';
      return {
        ok: false,
        httpStatus: null,
        latencyMs,
        message: timedOut
          ? `探活超时（${timeoutMs}ms 内未响应），尚未恢复`
          : `探活连接失败：${cleanText(errorMessage(error))}`,
      };
    }

    const text = (await response.text().catch(() => '')).slice(0, 16_384);
    const latencyMs = Date.now() - started;
    const status = response.status;
    const hdrObj = headersToRecord(response.headers);
    this.observeUpstreamResponse(row.id, status, hdrObj, Date.now(), true);
    const rateInfo = status === 429 ? parseQuotaHeadersAndBody(429, hdrObj, text, Date.now()) : undefined;

    if (status >= 200 && status < 300) {
      return { ok: true, httpStatus: status, latencyMs, message: `探活成功（HTTP ${status}，${latencyMs}ms），账号已恢复` };
    }

    if (status === 401 || status === 403) {
      const detail = probeErrorMessage(status, text).replace(/^鉴权失败（HTTP \d+）[：:]\s*/, '');
      return {
        ok: false,
        httpStatus: status,
        latencyMs,
        message: `仍未恢复：鉴权失败（HTTP ${status}）：${detail}`,
      };
    }
    if (status === 429) {
      const detail = probeErrorMessage(status, text).replace(/^HTTP \d+[：:]\s*/, '');
      const winLabel = rateInfo?.window === '5h' ? '（5小时窗口限额）' : rateInfo?.window === '7d' ? '（7天周限额）' : '';
      return {
        ok: false,
        httpStatus: status,
        latencyMs,
        message: `仍未恢复：仍被限流 HTTP 429${winLabel}：${detail}`,
        ...(rateInfo ? { rateInfo } : {}),
      };
    }

    // A parameter-validation 400/422 on a minimal chat probe proves the account is no longer
    // rejected for auth/quota/server faults (some models reject max_tokens or other params).
    const isChatProbe = route !== null;
    const quotaInBody = /insufficient_quota|rate_limit|quota_exceeded|billing/i.test(text);
    if (isChatProbe && (status === 400 || status === 422) && !quotaInBody) {
      return {
        ok: true,
        httpStatus: status,
        latencyMs,
        message: `探活已可访问推理接口（HTTP ${status} 非限流/鉴权错误，${latencyMs}ms），判定恢复`,
      };
    }

    const detail = probeErrorMessage(status, text).replace(/^HTTP \d+[：:]\s*/, '');
    return {
      ok: false,
      httpStatus: status,
      latencyMs,
      message: `仍未恢复：上游异常 HTTP ${status}：${detail}`,
      ...(rateInfo ? { rateInfo } : {}),
    };
  }
}
