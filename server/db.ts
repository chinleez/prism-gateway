import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hashPassword } from './crypto.js';
import type { AppConfig } from './config.js';
import { computeUsageCostUsd, resolvePrice } from './pricing.js';
import { OpenRouterCatalog } from './openrouter-pricing.js';

export type ProviderType = 'openai' | 'anthropic';
export type RoutingStrategy = 'priority' | 'weighted' | 'round_robin';
export type BalanceMode = 'least_inflight' | 'weighted' | 'round_robin';
export type EndpointKind = 'chat.completions' | 'embeddings' | 'messages' | 'responses' | 'images.generations';

export type DegradeKind = 'auth' | 'rate_limit' | 'upstream' | 'manual';

export interface ProviderRow {
  id: string;
  name: string;
  type: ProviderType;
  base_url: string;
  api_key: string | null;
  extra_headers: string | null;
  api_key_enc: string | null;
  api_key_hint: string | null;
  extra_headers_enc: string | null;
  timeout_ms: number;
  enabled: number;
  degraded_at: number | null;
  degrade_reason: string | null;
  degrade_kind: DegradeKind | null;
  quota_window: string | null;
  quota_reset_at: number | null;
  rate_limit_snapshot: string | null;
  probe_failures: number;
  next_probe_at: number | null;
  last_probe_at: number | null;
  last_probe_result: string | null;
  last_recovered_at: number | null;
  recovery_count: number;
  created_at: number;
  updated_at: number;
}

export interface ModelRow {
  id: string;
  name: string;
  display_name: string | null;
  description: string | null;
  routing_strategy: RoutingStrategy;
  balance_mode: BalanceMode | null;
  price_input: number | null;
  price_output: number | null;
  price_cache_read: number | null;
  price_cache_write: number | null;
  enabled: number;
  created_at: number;
  updated_at: number;
}

export interface RouteRow {
  id: string;
  model_id: string;
  provider_id: string;
  upstream_model: string;
  priority: number;
  weight: number;
  concurrency_limit: number;
  upstream_format: 'openai' | 'anthropic' | null;
  enabled: number;
  created_at: number;
  updated_at: number;
}

export interface ApiKeyRow {
  id: string;
  name: string;
  key_hash: string;
  key_prefix: string;
  enabled: number;
  allowed_models: string | null;
  rpm_limit: number | null;
  expires_at: number | null;
  last_used_at: number | null;
  created_at: number;
}

export interface RequestLogRow {
  id: number;
  request_id: string;
  created_at: number;
  model: string;
  endpoint: string;
  provider_id: string | null;
  provider_name: string | null;
  route_id: string | null;
  upstream_model: string | null;
  status_code: number;
  success: number;
  latency_ms: number;
  /** Duration of the winning upstream attempt only (excludes failed failover attempts). */
  upstream_latency_ms: number | null;
  /** Time to first upstream chunk for streaming requests (ms from attempt start). */
  first_token_ms: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  cached_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  stream: number;
  attempts: number;
  error: string | null;
  api_key_id: string | null;
  api_key_name: string | null;
}

export type DbParam = string | number | bigint | null | Uint8Array;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  type TEXT NOT NULL CHECK (type IN ('openai', 'anthropic')),
  base_url TEXT NOT NULL,
  api_key TEXT,
  extra_headers TEXT,
  api_key_enc TEXT,
  api_key_hint TEXT,
  extra_headers_enc TEXT,
  timeout_ms INTEGER NOT NULL DEFAULT 60000,
  enabled INTEGER NOT NULL DEFAULT 1,
  degraded_at INTEGER,
  degrade_reason TEXT,
  degrade_kind TEXT CHECK (degrade_kind IN ('auth', 'rate_limit', 'upstream', 'manual') OR degrade_kind IS NULL),
  quota_window TEXT,
  quota_reset_at INTEGER,
  rate_limit_snapshot TEXT,
  probe_failures INTEGER NOT NULL DEFAULT 0,
  next_probe_at INTEGER,
  last_probe_at INTEGER,
  last_probe_result TEXT,
  last_recovered_at INTEGER,
  recovery_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS models (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT,
  description TEXT,
  routing_strategy TEXT NOT NULL DEFAULT 'priority'
    CHECK (routing_strategy IN ('priority', 'weighted', 'round_robin')),
  balance_mode TEXT,
  price_input REAL,
  price_output REAL,
  price_cache_read REAL,
  price_cache_write REAL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS routes (
  id TEXT PRIMARY KEY,
  model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  upstream_model TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 1,
  weight INTEGER NOT NULL DEFAULT 1,
  concurrency_limit INTEGER NOT NULL DEFAULT 0,
  upstream_format TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (model_id, provider_id, upstream_model)
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  allowed_models TEXT,
  rpm_limit INTEGER,
  expires_at INTEGER,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS request_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  model TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  provider_id TEXT,
  provider_name TEXT,
  route_id TEXT,
  upstream_model TEXT,
  status_code INTEGER NOT NULL,
  success INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  upstream_latency_ms INTEGER,
  first_token_ms INTEGER,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  total_tokens INTEGER,
  cached_tokens INTEGER,
  cache_write_tokens INTEGER,
  cost_usd REAL,
  stream INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  api_key_id TEXT,
  api_key_name TEXT
);

CREATE INDEX IF NOT EXISTS idx_routes_model ON routes(model_id);
CREATE INDEX IF NOT EXISTS idx_routes_provider ON routes(provider_id);
CREATE INDEX IF NOT EXISTS idx_logs_created ON request_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_logs_model ON request_logs(model);
CREATE INDEX IF NOT EXISTS idx_logs_provider ON request_logs(provider_id);
CREATE INDEX IF NOT EXISTS idx_logs_provider_created ON request_logs(provider_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
`;

export class Store {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Idempotent column migrations for databases created by an older version. */
  private migrate(): void {
    const ensureColumns = (table: string, additions: Array<[string, string]>) => {
      const columns = this.all<{ name: string }>(`PRAGMA table_info(${table})`);
      const names = new Set(columns.map((column) => column.name));
      for (const [column, definition] of additions) {
        if (!names.has(column)) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
        }
      }
    };

    ensureColumns('routes', [
      ['concurrency_limit', 'INTEGER NOT NULL DEFAULT 0'],
      ['upstream_format', 'TEXT'],
    ]);

    ensureColumns('models', [
      ['balance_mode', 'TEXT'],
      ['price_input', 'REAL'],
      ['price_output', 'REAL'],
      ['price_cache_read', 'REAL'],
      ['price_cache_write', 'REAL'],
    ]);

    ensureColumns('providers', [
      ['api_key', 'TEXT'],
      ['extra_headers', 'TEXT'],
      ['degraded_at', 'INTEGER'],
      ['degrade_reason', 'TEXT'],
      ['degrade_kind', 'TEXT'],
      ['quota_window', 'TEXT'],
      ['quota_reset_at', 'INTEGER'],
      ['rate_limit_snapshot', 'TEXT'],
      ['probe_failures', 'INTEGER NOT NULL DEFAULT 0'],
      ['next_probe_at', 'INTEGER'],
      ['last_probe_at', 'INTEGER'],
      ['last_probe_result', 'TEXT'],
      ['last_recovered_at', 'INTEGER'],
      ['recovery_count', 'INTEGER NOT NULL DEFAULT 0'],
    ]);

    ensureColumns('request_logs', [
      ['upstream_latency_ms', 'INTEGER'],
      ['first_token_ms', 'INTEGER'],
      ['cached_tokens', 'INTEGER'],
      ['cache_write_tokens', 'INTEGER'],
      ['cost_usd', 'REAL'],
    ]);
    // Backfill historical rows so non-stream TPS can still be computed from recorded latency.
    this.db.exec('UPDATE request_logs SET upstream_latency_ms = latency_ms WHERE upstream_latency_ms IS NULL');
    this.backfillMissingCosts();
  }

  /**
   * Fills cost_usd for historical successful rows that have usage tokens but no recorded cost yet.
   * Never touches rows that already have a cost_usd value.
   */
  backfillMissingCosts(): void {
    const rows = this.all<{
      id: number;
      model: string;
      upstream_model: string | null;
      prompt_tokens: number;
      completion_tokens: number | null;
      cached_tokens: number | null;
      cache_write_tokens: number | null;
    }>(
      `SELECT id, model, upstream_model, prompt_tokens, completion_tokens, cached_tokens, cache_write_tokens
         FROM request_logs
        WHERE cost_usd IS NULL AND success = 1 AND prompt_tokens IS NOT NULL AND COALESCE(total_tokens, 0) > 0`,
    );
    if (rows.length === 0) return;
    const modelsByName = new Map(this.all<ModelRow>('SELECT * FROM models').map((m) => [m.name.toLowerCase(), m]));
    const catalog = new OpenRouterCatalog(this);
    const stmt = this.db.prepare('UPDATE request_logs SET cost_usd = ? WHERE id = ? AND cost_usd IS NULL');
    this.db.exec('BEGIN');
    try {
      for (const row of rows) {
        const m = modelsByName.get(row.model.toLowerCase());
        const price = resolvePrice(m, row.upstream_model, row.model, catalog);
        const cost = computeUsageCostUsd(
          {
            prompt_tokens: row.prompt_tokens,
            completion_tokens: row.completion_tokens ?? 0,
            cached_tokens: row.cached_tokens,
            cache_write_tokens: row.cache_write_tokens,
          },
          price,
        );
        if (cost !== null) stmt.run(cost, row.id);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  all<T>(sql: string, ...params: DbParam[]): T[] {
    return this.db.prepare(sql).all(...params) as unknown as T[];
  }

  get<T>(sql: string, ...params: DbParam[]): T | undefined {
    return this.db.prepare(sql).get(...params) as unknown as T | undefined;
  }

  run(sql: string, ...params: DbParam[]): { changes: number; lastInsertRowid: number } {
    const result = this.db.prepare(sql).run(...params);
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  close(): void {
    this.db.close();
  }

  getSetting(key: string): string | undefined {
    return this.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key)?.value;
  }

  setSetting(key: string, value: string): void {
    this.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      value,
    );
  }

  /** Bootstraps the single admin account on first start and clears expired sessions. */
  initAdmin(config: Pick<AppConfig, 'adminUsername' | 'adminPassword'>): void {
    if (this.getSetting('admin_password_hash') === undefined) {
      this.setSetting('admin_username', config.adminUsername);
      this.setSetting('admin_password_hash', hashPassword(config.adminPassword));
      this.setSetting('using_default_password', config.adminPassword === 'admin123' ? '1' : '0');
    }
    this.run('DELETE FROM sessions WHERE expires_at <= ?', Date.now());
  }

  insertLog(entry: Omit<RequestLogRow, 'id'>): void {
    this.run(
      `INSERT INTO request_logs (
        request_id, created_at, model, endpoint, provider_id, provider_name, route_id, upstream_model,
        status_code, success, latency_ms, upstream_latency_ms, first_token_ms,
        prompt_tokens, completion_tokens, total_tokens, cached_tokens, cache_write_tokens, cost_usd,
        stream, attempts, error, api_key_id, api_key_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      entry.request_id,
      entry.created_at,
      entry.model,
      entry.endpoint,
      entry.provider_id,
      entry.provider_name,
      entry.route_id,
      entry.upstream_model,
      entry.status_code,
      entry.success,
      entry.latency_ms,
      entry.upstream_latency_ms ?? null,
      entry.first_token_ms ?? null,
      entry.prompt_tokens,
      entry.completion_tokens,
      entry.total_tokens,
      entry.cached_tokens ?? null,
      entry.cache_write_tokens ?? null,
      entry.cost_usd ?? null,
      entry.stream,
      entry.attempts,
      entry.error,
      entry.api_key_id,
      entry.api_key_name,
    );
  }

}
