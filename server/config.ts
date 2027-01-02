import path from 'node:path';

export interface AppConfig {
  port: number;
  host: string;
  dataDir: string;
  adminUsername: string;
  adminPassword: string;
  encryptionKey?: string;
  sessionTtlMs: number;
  upstreamTimeoutMs: number;
  breakerThreshold: number;
  breakerCooldownMs: number;
  /** Consecutive auth failures (401/403) before degrading an account. */
  accountAuthThreshold: number;
  /** Consecutive rate-limit responses (429) before degrading an account. */
  accountRateLimitThreshold: number;
  /** Delay before the first recovery probe of a degraded account. */
  recoveryProbeInitialMs: number;
  /** Upper bound of the exponential backoff between recovery probes. */
  recoveryProbeMaxMs: number;
  /** Per-probe timeout in milliseconds. */
  recoveryProbeTimeoutMs: number;
  /** @deprecated Log auto-pruning removed: request logs are kept indefinitely. Kept only for config compatibility. */
  maxLogs: number;
  corsOrigins: string[] | '*';
  cookieSecure: boolean;
  production: boolean;
  version: string;
}

function intEnv(value: string | undefined, fallback: number, min = 1): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

function parseCors(value: string | undefined): string[] | '*' {
  if (!value || value.trim() === '') return [];
  if (value.trim() === '*') return '*';
  return value
    .split(',')
    .map((item) => item.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    port: intEnv(env.PORT, 8787, 1),
    host: env.HOST?.trim() || '0.0.0.0',
    dataDir: path.resolve(process.cwd(), env.DATA_DIR?.trim() || 'data'),
    adminUsername: env.ADMIN_USERNAME?.trim() || 'admin',
    adminPassword: env.ADMIN_PASSWORD || 'admin123',
    encryptionKey: env.ENCRYPTION_KEY?.trim() || undefined,
    sessionTtlMs: intEnv(env.SESSION_TTL_HOURS, 24, 1) * 60 * 60 * 1000,
    upstreamTimeoutMs: intEnv(env.UPSTREAM_TIMEOUT_MS, 60_000, 1000),
    breakerThreshold: intEnv(env.BREAKER_THRESHOLD, 3, 1),
    breakerCooldownMs: intEnv(env.BREAKER_COOLDOWN_MS, 30_000, 1000),
    accountAuthThreshold: intEnv(env.ACCOUNT_AUTH_THRESHOLD, 1, 1),
    accountRateLimitThreshold: intEnv(env.ACCOUNT_429_THRESHOLD, 1, 1),
    recoveryProbeInitialMs: intEnv(env.RECOVERY_PROBE_INITIAL_MS, 15_000, 100),
    recoveryProbeMaxMs: Math.max(
      intEnv(env.RECOVERY_PROBE_INITIAL_MS, 15_000, 100),
      intEnv(env.RECOVERY_PROBE_MAX_MS, 120_000, 100),
    ),
    recoveryProbeTimeoutMs: intEnv(env.RECOVERY_PROBE_TIMEOUT_MS, 10_000, 500),
    maxLogs: intEnv(env.MAX_LOGS, 5000, 100),
    corsOrigins: parseCors(env.CORS_ORIGINS),
    cookieSecure: env.COOKIE_SECURE === 'true',
    production: env.NODE_ENV === 'production',
    version: '0.2.0',
  };
}
