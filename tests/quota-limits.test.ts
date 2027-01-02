import { afterEach, describe, expect, it } from 'vitest';
import {
  computeRateLimitNextProbeAt,
  parseQuotaHeadersAndBody,
  parseResetTimeToMs,
} from '../server/gateway/quota-limits.js';
import { sendJson, startMock, startTestApp } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const chatOk = (text: string) => ({
  id: 'c1', object: 'chat.completion', created: 1, model: 'm',
  choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});

describe('quota window parsing (5h / 7d)', () => {
  it('parses Anthropic unified headers and computes reset-time-based next probe instead of blind backoff', () => {
    const now = Date.UTC(2027, 0, 2, 12, 0, 0);
    const reset5 = Math.floor((now + 2 * 3600_000) / 1000);
    const reset7 = Math.floor((now + 3 * 24 * 3600_000) / 1000);

    const info5 = parseQuotaHeadersAndBody(429, {
      'anthropic-ratelimit-unified-representative-claim': 'five_hour',
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': String(reset5),
      'anthropic-ratelimit-unified-7d-utilization': '0.4',
      'anthropic-ratelimit-unified-7d-reset': String(reset7),
    }, '', now);

    expect(info5.window).toBe('5h');
    expect(info5.snapshot.fiveHour?.usedPercent).toBe(100);
    expect(info5.snapshot.sevenDay?.usedPercent).toBe(40);
    expect(info5.resetAt).toBe(reset5 * 1000);
    const next5 = computeRateLimitNextProbeAt(info5, now, 15_000)!;
    expect(next5).toBe(reset5 * 1000 + 5_000); // probe 5s AFTER 2h reset, not in 15s

    const info7 = parseQuotaHeadersAndBody(429, {
      'anthropic-ratelimit-unified-representative-claim': 'seven_day',
      'anthropic-ratelimit-unified-7d-utilization': '1',
      'anthropic-ratelimit-unified-7d-reset': String(reset7),
    }, '', now);
    expect(info7.window).toBe('7d');
    const next7 = computeRateLimitNextProbeAt(info7, now, 15_000)!;
    expect(next7).toBe(reset7 * 1000 + 5_000);
    expect(next7 - now).toBeGreaterThan(2.9 * 24 * 3600_000);
  });

  it('maps Codex primary/secondary headers by window-minutes (even when swapped) and handles Retry-After & text fallback', () => {
    const now = Date.now();
    const codex = parseQuotaHeadersAndBody(429, {
      'x-codex-primary-window-minutes': '10080', // weekly in primary slot
      'x-codex-primary-used-percent': '100',
      'x-codex-primary-reset-after-seconds': '172800', // 48h
      'x-codex-secondary-window-minutes': '300', // 5h in secondary slot
      'x-codex-secondary-used-percent': '42',
    }, 'Rate limit reached', now);
    expect(codex.snapshot.sevenDay?.usedPercent).toBe(100);
    expect(codex.snapshot.fiveHour?.usedPercent).toBe(42);
    expect(codex.window).toBe('7d');
    const next = computeRateLimitNextProbeAt(codex, now, 15_000)!;
    expect(next).toBeGreaterThan(now + 47 * 3600_000);

    // Generic transient 429 with Retry-After (no 5h/7d keyword): window stays null, respects Retry-After.
    const ra = parseQuotaHeadersAndBody(429, { 'retry-after': '90' }, 'Too many requests', now);
    expect(ra.window).toBeNull();
    expect(ra.retryAfterMs).toBe(90_000);
    expect(computeRateLimitNextProbeAt(ra, now, 15_000)).toBe(now + 90_000 + 2_000);

    // Headerless relay text-only detection + fallback intervals (15m for 5h, 60m for 7d).
    const t5 = parseQuotaHeadersAndBody(429, {}, "Error: You've reached your 5-hour limit, please try later.", now);
    expect(t5.window).toBe('5h');
    expect(computeRateLimitNextProbeAt(t5, now, 15_000)).toBe(now + 15 * 60_000);

    const t7 = parseQuotaHeadersAndBody(429, {}, 'Weekly limit exceeded on this subscription', now);
    expect(t7.window).toBe('7d');
    expect(computeRateLimitNextProbeAt(t7, now, 15_000)).toBe(now + 60 * 60_000);

    expect(parseResetTimeToMs('2m30s', now)).toBe(now + 150_000);
    expect(parseResetTimeToMs('1h', now)).toBe(now + 3_600_000);
    expect(parseResetTimeToMs('500ms', now)).toBe(now + 500);
  });
});

describe('5h/7d window degradation, spillover and recovery integration', () => {
  it('marks 5h quota limit on account A, fails over to account B, avoids tight probing and recovers via probe', async () => {
    let blockA5h = true;
    const aRequests: string[] = [];
    const resetEpochSec = Math.floor((Date.now() + 2 * 3600_000) / 1000);

    const mockA = await startMock((_req, res) => {
      aRequests.push(Date.now().toString());
      if (blockA5h) {
        sendJson(res, 429, { error: { message: '5-hour limit reached for this account', type: 'rate_limit_error', code: 'rate_limit_exceeded' } }, {
          'anthropic-ratelimit-unified-representative-claim': 'five_hour',
          'anthropic-ratelimit-unified-status': 'rate_limited',
          'anthropic-ratelimit-unified-5h-utilization': '1',
          'anthropic-ratelimit-unified-5h-reset': String(resetEpochSec),
          'anthropic-ratelimit-unified-7d-utilization': '0.65',
        });
        return;
      }
      sendJson(res, 200, chatOk('from-A-recovered'), {
        'anthropic-ratelimit-unified-5h-utilization': '0.1',
        'anthropic-ratelimit-unified-7d-utilization': '0.3',
      });
    });

    const mockB = await startMock((_req, res) => {
      sendJson(res, 200, chatOk('from-B'), {
        'anthropic-ratelimit-unified-5h-utilization': '0.4',
        'anthropic-ratelimit-unified-7d-utilization': '0.2',
      });
    });
    cleanups.push(async () => { await mockA.close(); await mockB.close(); });

    // Tiny probe intervals configured to prove window reset time overrides them.
    const app = await startTestApp({ recoveryProbeInitialMs: 30, recoveryProbeMaxMs: 100 });
    cleanups.push(() => app.close());
    await app.login();

    const pA = await app.createProvider({ name: 'Claude订阅A', type: 'openai', baseUrl: mockA.url, apiKey: 'kA' });
    const pB = await app.createProvider({ name: '备用账号B', type: 'openai', baseUrl: mockB.url, apiKey: 'kB' });
    const m = await app.admin('POST', '/models', { name: 'shared-claude' });
    await app.admin('POST', `/models/${m.data.id}/routes`, { providerId: pA.id, upstreamModel: 'claude-a', priority: 1 });
    await app.admin('POST', `/models/${m.data.id}/routes`, { providerId: pB.id, upstreamModel: 'claude-b', priority: 2 });
    const { key } = await app.createKey({ name: 'k' });

    // First request: A returns 429 5h -> fails over to B -> client still gets 200!
    const r = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'shared-claude', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(r.status).toBe(200);
    expect(r.data.choices[0].message.content).toBe('from-B');

    const providers = (await app.admin('GET', '/providers')).data;
    const dtoA = providers.find((p: any) => p.id === pA.id);
    expect(dtoA.degradation.degraded).toBe(true);
    expect(dtoA.degradation.kind).toBe('rate_limit');
    expect(dtoA.degradation.quotaWindow).toBe('5h');
    expect(dtoA.degradation.reason).toContain('5小时窗口限额');
    expect(dtoA.rateLimits.fiveHour.usedPercent).toBe(100);
    expect(dtoA.rateLimits.sevenDay.usedPercent).toBe(65);
    expect(dtoA.degradation.quotaResetAt).toBe(new Date(resetEpochSec * 1000).toISOString());
    // Next probe scheduled right after 2h reset (+5s), NOT in 30ms!
    const nextProbeMs = new Date(dtoA.degradation.nextProbeAt).getTime();
    expect(Math.abs(nextProbeMs - (resetEpochSec * 1000 + 5_000))).toBeLessThan(3_000);

    const dtoB = providers.find((p: any) => p.id === pB.id);
    expect(dtoB.degradation.degraded).toBe(false);
    expect(dtoB.rateLimits.fiveHour.usedPercent).toBe(40); // captured from success 200 headers!

    // Wait 300ms (10x longer than tiny 30ms probe interval): NO probe must be fired against A before window reset.
    const callsAfterDegrade = aRequests.length;
    await new Promise((res) => setTimeout(res, 300));
    expect(aRequests.length).toBe(callsAfterDegrade);

    // Subsequent request goes straight to B without touching degraded A.
    const r2 = await app.v1('POST', '/chat/completions', {
      key,
      body: { model: 'shared-claude', messages: [{ role: 'user', content: 'hi again' }] },
    });
    expect(r2.status).toBe(200);
    expect(aRequests.length).toBe(callsAfterDegrade);

    // Simulate window recovered -> manual probe (or reset-time probe) brings account A back and updates bars.
    blockA5h = false;
    const probe = await app.admin('POST', `/providers/${pA.id}/probe`);
    expect(probe.status).toBe(200);
    expect(probe.data.recovered ?? probe.data.ok).toBe(true);

    const providersAfter = (await app.admin('GET', '/providers')).data;
    const dtoAAfter = providersAfter.find((p: any) => p.id === pA.id);
    expect(dtoAAfter.degradation.degraded).toBe(false);
    expect(dtoAAfter.degradation.quotaWindow).toBeNull();
    expect(dtoAAfter.degradation.quotaResetAt).toBeNull();
    expect(dtoAAfter.rateLimits.fiveHour.usedPercent).toBe(10);
    expect(dtoAAfter.rateLimits.sevenDay.usedPercent).toBe(30);
  });
});
