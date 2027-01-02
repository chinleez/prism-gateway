import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createAdminRouter } from './admin.js';
import { loadConfig, type AppConfig } from './config.js';
import { SecretBox } from './crypto.js';
import { Store, type ProviderRow } from './db.js';
import { createGatewayRouter } from './gateway/gateway.js';
import { HealthRegistry } from './gateway/health.js';
import { AccountRecoveryManager } from './gateway/recovery.js';
import { InflightTracker, RoundRobinCounters, SessionAffinityStore } from './gateway/router.js';
import { OpenRouterCatalog } from './openrouter-pricing.js';
import { createUpstreamHttp, type UpstreamFetch } from './gateway/http-agent.js';
import { GatewayLookupCache } from './gateway/lookup-cache.js';
import { HttpError, sendAdminError, sendOpenAIError } from './http.js';
import { UpdateManager } from './update.js';
import { anthropicErrorTypeFromStatus, sendAnthropicError } from './gateway/openai-to-anthropic.js';
import './types.js';

export interface AppInstance {
  app: express.Express;
  config: AppConfig;
  store: Store;
  box: SecretBox | null;
  health: HealthRegistry;
  recovery: AccountRecoveryManager;
  updates: UpdateManager;
  pricingCatalog: OpenRouterCatalog;
  upstreamHttp: { fetch: UpstreamFetch; close: () => void };
  close: () => void;
}

/** Returns dist/web when a built admin SPA is available, otherwise null (development). */
export function resolveWebDist(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, '../web');
  if (fs.existsSync(path.join(candidate, 'index.html')) && fs.existsSync(path.join(candidate, 'assets'))) {
    return candidate;
  }
  return null;
}

export function createApp(overrides: Partial<AppConfig> = {}): AppInstance {
  const config: AppConfig = { ...loadConfig(), ...overrides };
  const store = new Store(path.join(config.dataDir, 'gateway.db'));
  store.initAdmin(config);
  // Plain-text provider secrets by default: only touch legacy master.key when migrating old ciphertext rows.
  let box: SecretBox | null = null;
  const legacyCount =
    store.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM providers WHERE (api_key_enc IS NOT NULL AND api_key_enc != '') OR (extra_headers_enc IS NOT NULL AND extra_headers_enc != '')",
    )?.count ?? 0;
  if (legacyCount > 0) {
    box = SecretBox.loadExisting(config.dataDir, config.encryptionKey);
    if (box) {
      const legacyRows = store.all<ProviderRow>(
        'SELECT * FROM providers WHERE api_key_enc IS NOT NULL OR extra_headers_enc IS NOT NULL',
      );
      for (const legacyRow of legacyRows) {
        try {
          const plainKey = legacyRow.api_key_enc ? box.decrypt(legacyRow.api_key_enc) : (legacyRow.api_key ?? '');
          const plainHeaders = legacyRow.extra_headers_enc
            ? box.decrypt(legacyRow.extra_headers_enc)
            : (legacyRow.extra_headers ?? null);
          store.run(
            'UPDATE providers SET api_key = ?, extra_headers = ?, api_key_enc = NULL, extra_headers_enc = NULL WHERE id = ?',
            plainKey || null,
            plainHeaders,
            legacyRow.id,
          );
        } catch (error) {
          console.warn(`[prism] 旧供应商「${legacyRow.name}」加密数据迁移失败，已保留原密文列：`, error);
        }
      }
    } else {
      console.warn('[prism] 检测到旧的加密密钥记录但未找到 master.key / ENCRYPTION_KEY，相关供应商请在管理台重新填写 API Key。');
    }
  }
  const health = new HealthRegistry(config.breakerThreshold, config.breakerCooldownMs);
  const roundRobin = new RoundRobinCounters();
  const affinity = new SessionAffinityStore();
  const inflight = new InflightTracker();
  const upstreamHttp = createUpstreamHttp();
  const lookupCache = new GatewayLookupCache();
  const recovery = new AccountRecoveryManager({ store, box, health, config, fetchImpl: upstreamHttp.fetch, lookupCache });
  recovery.start();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');

  app.use((req: Request, res: Response, next: NextFunction) => {
    req.requestId = `req_${randomBytes(8).toString('hex')}`;
    res.setHeader('X-Request-Id', req.requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    );
    next();
  });

  const updates = new UpdateManager({ dataDir: config.dataDir });
  const pricingCatalog = new OpenRouterCatalog(store);
  const statsVersion = { value: 0 };
  const upstreamHttpRef: { fetch: UpstreamFetch; close: () => void } = { fetch: (url, init) => upstreamHttp.fetch(url, init), close: upstreamHttp.close };
  const deps = { store, box, health, roundRobin, affinity, inflight, recovery, updates, config, pricingCatalog, fetchUpstream: (url: string, init?: RequestInit) => upstreamHttpRef.fetch(url, init), lookupCache, statsVersion };

  // Background OpenRouter catalog auto-sync (stale > 24h), silent offline fallback to cached snapshot.
  let priceSyncTimer: ReturnType<typeof setInterval> | null = null;
  let initialPriceSyncTimer: ReturnType<typeof setTimeout> | null = null;
  const maybeSyncCatalog = () => {
    if (!pricingCatalog.autoSync || !pricingCatalog.isStale(24 * 3_600_000)) return;
    void pricingCatalog.sync().catch(() => {
      // Offline or OpenRouter unreachable: keep cached / previous catalog.
    });
  };
  if (process.env.NODE_ENV !== 'test') {
    initialPriceSyncTimer = setTimeout(maybeSyncCatalog, 15_000);
    initialPriceSyncTimer.unref();
    priceSyncTimer = setInterval(maybeSyncCatalog, 3_600_000);
    priceSyncTimer.unref();
  }
  app.use('/v1', express.json({ limit: '25mb' }), createGatewayRouter(deps));
  app.use('/api/admin', express.json({ limit: '1mb' }), createAdminRouter(deps));

  const webDist = resolveWebDist();
  if (webDist) {
    app.use(express.static(webDist, { index: false, maxAge: '1h' }));
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      if (req.path.startsWith('/api') || req.path.startsWith('/v1')) return next();
      if (!req.accepts('html')) return next();
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(webDist, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res
        .type('text/plain; charset=utf-8')
        .send(
          'Prism Gateway API 正在运行。\n开发模式请访问 Vite 地址（默认 http://localhost:5173），或执行 npm run build 后重启以启用内嵌管理台。\n',
        );
    });
  }

  app.use('/api', (_req, res) => sendAdminError(res, 404, '接口不存在。', 'not_found'));
  app.use('/v1', (req, res) => {
    if (req.originalUrl.startsWith('/v1/messages')) {
      sendAnthropicError(res, 404, '接口不存在。', 'not_found_error');
      return;
    }
    sendOpenAIError(res, 404, '接口不存在。', 'invalid_request_error', 'not_found');
  });

  app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const isAnthropic = req.originalUrl.startsWith('/v1/messages');
    const isGateway = isAnthropic || req.originalUrl.startsWith('/v1');
    const err = error as { type?: string; status?: number; statusCode?: number; code?: string; message?: string };
    const status = typeof err?.status === 'number' ? err.status : typeof err?.statusCode === 'number' ? err.statusCode : 500;

    const sendGateway = (codeStatus: number, message: string) => {
      if (isAnthropic) sendAnthropicError(res, codeStatus, message, anthropicErrorTypeFromStatus(codeStatus));
      else sendOpenAIError(res, codeStatus, message, 'invalid_request_error');
    };

    if (err?.type === 'entity.too.large') {
      const message = `请求体过大，超过当前接口的大小限制${isGateway ? '（25MB）' : ''}。`;
      if (isGateway) sendGateway(413, message);
      else sendAdminError(res, 413, message, 'request_too_large');
      return;
    }
    if (error instanceof SyntaxError && status === 400) {
      if (isGateway) {
        if (isAnthropic) sendAnthropicError(res, 400, '请求体不是合法的 JSON。', 'invalid_request_error');
        else sendOpenAIError(res, 400, '请求体不是合法的 JSON。', 'invalid_request_error', 'invalid_json');
      } else sendAdminError(res, 400, '请求体不是合法的 JSON。', 'invalid_json');
      return;
    }
    if (error instanceof HttpError) {
      if (isGateway) sendGateway(error.status, error.message);
      else sendAdminError(res, error.status, error.message, error.code, error.fields);
      return;
    }
    if (status >= 400 && status < 500) {
      if (isGateway) sendGateway(status, '请求无法解析或格式不正确。');
      else sendAdminError(res, status, '请求无法解析或格式不正确。', 'invalid_request');
      return;
    }

    console.error('[prism] unhandled error:', error);
    if (isGateway) {
      if (isAnthropic) sendAnthropicError(res, 500, '网关内部错误，请稍后重试。', 'api_error');
      else sendOpenAIError(res, 500, '网关内部错误，请稍后重试。', 'api_error', 'internal_error');
    } else sendAdminError(res, 500, '服务器内部错误，请稍后重试。', 'internal_error');
  });

  return {
    app,
    config,
    store,
    box,
    health,
    recovery,
    updates,
    pricingCatalog,
    upstreamHttp: upstreamHttpRef,
    close: () => {
      if (priceSyncTimer) clearInterval(priceSyncTimer);
      if (initialPriceSyncTimer) clearTimeout(initialPriceSyncTimer);
      updates.close();
      recovery.close();
      upstreamHttp.close();
      store.close();
    },
  };
}
