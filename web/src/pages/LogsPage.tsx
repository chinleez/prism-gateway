import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  RefreshCw,
  ScrollText,
  Search,
  X,
} from 'lucide-react';
import { adminApi, getErrorMessage } from '../api';
import {
  EmptyState,
  ErrorBanner,
  Field,
  HttpStatusBadge,
  Modal,
  PageHeader,
  ProviderTypeBadge,
  Segmented,
  Spinner,
  Toggle,
  cn,
} from '../components/ui';
import { useDebouncedValue } from '../hooks';
import {
  endpointLabel,
  formatDateTime,
  formatCompact,
  formatLatency,
  formatNumber,
  formatPercent,
  formatCost,
  USD_TO_CNY_RATE,
  formatRelative,
  formatShortTime,
} from '../format';
import type { Model, Provider, RequestLog } from '../types';

const PAGE_SIZE = 50;
const AUTO_REFRESH_MS = 5000;

type StatusFilter = 'all' | 'success' | 'error';

function LogDetailModal({
  log,
  onClose,
}: {
  log: RequestLog | null;
  onClose: () => void;
}) {
  if (!log) return null;
  const rows: Array<[string, React.ReactNode]> = [
    ['请求 ID', <code className="font-mono text-[12px] text-slate-200">{log.requestId}</code>],
    ['时间', formatDateTime(log.createdAt)],
    ['接口', endpointLabel(log.endpoint)],
    ['对外模型', <code className="font-mono text-[12px] text-slate-200">{log.model}</code>],
    ['调用密钥', log.apiKeyName ? `${log.apiKeyName}` : '—（或已删除）'],
    [
      '状态',
      <span className="inline-flex items-center gap-2">
        <HttpStatusBadge code={log.statusCode} success={log.success} />
        <span className={log.success ? 'text-emerald-300' : 'text-rose-300'}>{log.success ? '成功' : '失败'}</span>
      </span>,
    ],
    ['总延迟', formatLatency(log.latencyMs)],
    [
      '上游耗时 / 首字',
      log.upstreamLatencyMs !== null
        ? `${formatLatency(log.upstreamLatencyMs)}${log.firstTokenMs !== null ? ` · 首字 ${formatLatency(log.firstTokenMs)}` : ''}`
        : '—（未命中上游）',
    ],
    ['流式', log.stream ? '是' : '否'],
    ['尝试次数', `${log.attempts} 次`],
    ['供应商', log.providerName ?? '—'],
    ['上游模型', log.upstreamModel ? <code className="font-mono text-[12px] text-slate-200">{log.upstreamModel}</code> : '—'],
    ['线路 ID', log.routeId ? <code className="font-mono text-[11.5px] text-slate-400">{log.routeId}</code> : '—'],
    ['输入 Tokens', log.promptTokens !== null ? formatNumber(log.promptTokens) : '—'],
    ['输出 Tokens', log.completionTokens !== null ? formatNumber(log.completionTokens) : '—'],
    ['总 Tokens', log.totalTokens !== null ? formatNumber(log.totalTokens) : '—'],
    [
      '缓存 Token',
      log.cachedTokens !== null
        ? `命中 ${formatNumber(log.cachedTokens)}${log.cacheWriteTokens !== null ? ` · 写入 ${formatNumber(log.cacheWriteTokens)}` : ''}（命中率 ${formatPercent(log.cacheHitRate)}）`
        : '—（上游未上报缓存数据）',
    ],
    [
      '本次费用',
      log.costUsd !== null
        ? `${formatCost(log.costUsd)}（约 ¥${(log.costUsd * USD_TO_CNY_RATE).toFixed(4)}）`
        : '—（未匹配到模型单价）',
    ],
  ];

  return (
    <Modal open onClose={onClose} title="请求详情" description={`请求日志 #${log.id}`} size="lg">
      <dl className="grid gap-x-6 gap-y-0 sm:grid-cols-2">
        {rows.map(([label, value]) => (
          <div key={label} className="flex items-start justify-between gap-4 border-b border-white/[0.05] py-2.5 last:border-b-0">
            <dt className="shrink-0 text-xs text-slate-500">{label}</dt>
            <dd className="min-w-0 break-all text-right text-[13px] text-slate-200">{value}</dd>
          </div>
        ))}
      </dl>
      {log.error && (
        <div className="mt-4">
          <div className="label">错误信息</div>
          <div className="flex items-start gap-2.5 rounded-xl border border-rose-400/25 bg-rose-500/[0.07] px-3.5 py-3 text-xs leading-relaxed text-rose-200">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
            <span className="break-words font-mono text-[12px]">{log.error}</span>
          </div>
        </div>
      )}
      <p className="mt-4 text-[11px] leading-relaxed text-slate-600">
        日志只记录调用元数据（模型、供应商、状态、耗时与 Token 用量），不保存对话内容或完整密钥。
      </p>
    </Modal>
  );
}

export default function LogsPage() {
  const [logs, setLogs] = useState<RequestLog[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [models, setModels] = useState<Model[]>([]);

  const [modelFilter, setModelFilter] = useState('all');
  const [providerFilter, setProviderFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 300);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [selected, setSelected] = useState<RequestLog | null>(null);

  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  const autoRef = useRef(autoRefresh);
  const queryRef = useRef({ modelFilter, providerFilter, statusFilter, search: debouncedSearch });
  autoRef.current = autoRefresh;
  queryRef.current = { modelFilter, providerFilter, statusFilter, search: debouncedSearch };

  useEffect(() => {
    mountedRef.current = true;
    void Promise.all([adminApi.listProviders(), adminApi.listModels()])
      .then(([nextProviders, nextModels]) => {
        if (!mountedRef.current) return;
        setProviders(nextProviders);
        setModels(nextModels);
      })
      .catch(() => {
        // Filter option lists are best-effort; the log list reports its own errors.
      });
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const buildQuery = useCallback((cursor?: string) => {
    const { modelFilter: model, providerFilter: providerId, statusFilter: status, search: q } = queryRef.current;
    return {
      limit: PAGE_SIZE,
      cursor,
      model: model === 'all' ? undefined : model,
      providerId: providerId === 'all' ? undefined : providerId,
      status: status === 'all' ? undefined : status,
      q: q.trim() || undefined,
    };
  }, []);

  const loadFirstPage = useCallback(
    async (mode: 'initial' | 'refresh' | 'auto' | 'filter') => {
      const seq = ++seqRef.current;
      if (mode === 'initial' || mode === 'filter') setLoading(true);
      else if (mode === 'refresh') setRefreshing(true);
      if (mode !== 'auto') setError(null);

      try {
        const page = await adminApi.listLogs(buildQuery());
        if (seq !== seqRef.current || !mountedRef.current) return;
        setLogs(page.items);
        setNextCursor(page.nextCursor);
        setLastUpdated(Date.now());
        setError(null);
      } catch (err) {
        if (seq !== seqRef.current || !mountedRef.current) return;
        if (mode !== 'auto') setError(getErrorMessage(err));
      } finally {
        if (seq === seqRef.current && mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [buildQuery],
  );

  // Reload whenever filters change (debounced search included).
  const firstRun = useRef(true);
  useEffect(() => {
    void loadFirstPage(firstRun.current ? 'initial' : 'filter');
    firstRun.current = false;
  }, [modelFilter, providerFilter, statusFilter, debouncedSearch, loadFirstPage]);

  // Auto refresh polls the first page while enabled.
  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void loadFirstPage('auto');
    }, AUTO_REFRESH_MS);
    return () => window.clearInterval(id);
  }, [autoRefresh, loadFirstPage]);

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    const seq = seqRef.current;
    setLoadingMore(true);
    try {
      const page = await adminApi.listLogs(buildQuery(nextCursor));
      if (seq !== seqRef.current || !mountedRef.current) return;
      setLogs((prev) => {
        const existing = new Set((prev ?? []).map((item) => item.id));
        return [...(prev ?? []), ...page.items.filter((item) => !existing.has(item.id))];
      });
      setNextCursor(page.nextCursor);
    } catch (err) {
      if (mountedRef.current) setError(getErrorMessage(err));
    } finally {
      if (mountedRef.current) setLoadingMore(false);
    }
  };

  const hasActiveFilters =
    modelFilter !== 'all' || providerFilter !== 'all' || statusFilter !== 'all' || search.trim() !== '';

  const resetFilters = () => {
    setModelFilter('all');
    setProviderFilter('all');
    setStatusFilter('all');
    setSearch('');
  };

  // Keep dropdown options in sync if a model exists only in logs.
  const modelOptions = useMemo(() => {
    const names = new Set(models.map((model) => model.name));
    for (const log of logs ?? []) names.add(log.model);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [models, logs]);

  return (
    <div className="space-y-5">
      <PageHeader
        title="请求日志"
        eyebrow="Request Logs"
        description="最近的 /v1 调用记录，包含实际命中的供应商、线路、状态码、耗时与 Token 用量。"
        actions={
          <>
            <div className="flex items-center gap-2 rounded-lg border border-white/[0.08] bg-white/[0.025] px-3 py-1.5">
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  autoRefresh ? 'live-dot bg-emerald-400' : 'bg-slate-600',
                )}
              />
              <span className="text-xs text-slate-400">自动刷新</span>
              <Toggle checked={autoRefresh} onChange={setAutoRefresh} label="自动刷新" size="sm" />
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-icon"
              onClick={() => void loadFirstPage('refresh')}
              disabled={refreshing || loading}
              title="刷新"
              aria-label="刷新"
            >
              <RefreshCw className={cn('h-4 w-4', refreshing && 'animate-spin-slow')} />
            </button>
          </>
        }
      />

      <section className="panel p-4">
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-[minmax(0,240px)_minmax(0,200px)_auto_minmax(0,1fr)_auto] xl:items-end">
          <Field label="模型">
            <select className="select" value={modelFilter} onChange={(event) => setModelFilter(event.target.value)}>
              <option value="all">全部模型</option>
              {modelOptions.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="供应商">
            <select
              className="select"
              value={providerFilter}
              onChange={(event) => setProviderFilter(event.target.value)}
            >
              <option value="all">全部供应商</option>
              {providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="状态">
            <Segmented<StatusFilter>
              value={statusFilter}
              onChange={setStatusFilter}
              size="md"
              fullWidth
              options={[
                { value: 'all', label: '全部' },
                { value: 'success', label: '成功' },
                { value: 'error', label: '失败' },
              ]}
            />
          </Field>
          <Field label="搜索">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
              <input
                className="input pl-8 pr-8"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="请求 ID、上游模型、供应商或错误信息"
                spellCheck={false}
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 hover:bg-white/[0.06] hover:text-slate-300"
                  aria-label="清除搜索"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </Field>
          <div className="flex items-center gap-2 md:col-span-2 xl:col-span-1">
            {hasActiveFilters && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={resetFilters}>
                重置筛选
              </button>
            )}
          </div>
        </div>
      </section>

      {error && <ErrorBanner message={error} onRetry={() => void loadFirstPage('refresh')} />}

      <section className="panel overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
          <div className="text-xs text-slate-500">
            {logs ? `已加载 ${logs.length} 条记录` : '正在加载…'}
            {nextCursor ? '（还有更早的记录）' : logs && logs.length > 0 ? '（已到最早）' : ''}
          </div>
          {lastUpdated && (
            <div className="text-[11px] text-slate-600">更新于 {formatShortTime(new Date(lastUpdated).toISOString())}</div>
          )}
        </div>

        {loading && !logs ? (
          <div className="space-y-0 border-t border-white/[0.06]">
            {Array.from({ length: 6 }, (_, index) => (
              <div key={index} className="border-b border-white/[0.04] px-5 py-4 last:border-b-0">
                <div className="skeleton h-4 w-full" />
              </div>
            ))}
          </div>
        ) : logs && logs.length === 0 ? (
          <div className="border-t border-white/[0.06]">
            <EmptyState
              icon={<ScrollText className="h-5 w-5" />}
              title={hasActiveFilters ? '没有符合条件的请求记录' : '还没有请求记录'}
              description={
                hasActiveFilters
                  ? '尝试调整筛选条件或重置筛选。'
                  : '使用 API 密钥调用 /v1/chat/completions 或 /v1/embeddings 后，请求会出现在这里。'
              }
              action={
                hasActiveFilters ? (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={resetFilters}>
                    重置筛选
                  </button>
                ) : undefined
              }
            />
          </div>
        ) : logs ? (
          <>
            {/* Mobile card list */}
            <ul
              className={cn(
                'divide-y divide-white/[0.06] border-t border-white/[0.06] lg:hidden',
                loading && 'opacity-60',
              )}
            >
              {logs.map((log) => (
                <li key={log.id}>
                  <button
                    type="button"
                    className="w-full px-4 py-3.5 text-left transition-colors active:bg-white/[0.04]"
                    onClick={() => setSelected(log)}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-mono text-[12.5px] font-medium text-slate-100">{log.model}</span>
                        {log.stream && <span className="badge badge-neutral shrink-0">流式</span>}
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {log.attempts > 1 && <span className="badge badge-warning">试 {log.attempts} 次</span>}
                        <HttpStatusBadge code={log.statusCode} success={log.success} />
                      </div>
                    </div>
                    <div className="mt-1.5 flex items-center justify-between gap-3 text-xs text-slate-500">
                      <span className="min-w-0 truncate">
                        {log.providerName ?? '—'}
                        {log.upstreamModel ? ` · ${log.upstreamModel}` : ''}
                      </span>
                      <span className="shrink-0 tabular-nums text-slate-300">{formatLatency(log.latencyMs)}</span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-3 text-[11px] text-slate-600">
                      <span className="truncate">
                        {formatShortTime(log.createdAt)} · {endpointLabel(log.endpoint)} · 密钥 {log.apiKeyName ?? '—'}
                      </span>
                      <span className="shrink-0 tabular-nums">
                        {log.totalTokens !== null ? `${formatNumber(log.totalTokens)} tok` : ''}
                        {log.cachedTokens !== null ? ` · 缓存 ${formatCompact(log.cachedTokens)}` : ''}
                      </span>
                    </div>
                    {!log.success && log.error && (
                      <p className="mt-1.5 truncate text-[11px] text-rose-300/80">{log.error}</p>
                    )}
                  </button>
                </li>
              ))}
            </ul>

            {/* Desktop table */}
            <div className={cn('scroll-thin hidden overflow-x-auto border-t border-white/[0.06] lg:block', loading && 'opacity-60')}>
              <table className="table min-w-[980px]">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>模型 / 接口</th>
                    <th>供应商 / 上游模型</th>
                    <th>密钥</th>
                    <th>状态</th>
                    <th className="text-right">延迟</th>
                    <th className="text-right">Tokens</th>
                    <th className="text-right">尝试</th>
                  </tr>
                </thead>
                <tbody>
                  {logs.map((log) => (
                    <tr
                      key={log.id}
                      className="cursor-pointer"
                      onClick={() => setSelected(log)}
                      tabIndex={0}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          setSelected(log);
                        }
                      }}
                    >
                      <td className="whitespace-nowrap">
                        <div className="text-xs tabular-nums text-slate-300" title={formatDateTime(log.createdAt)}>
                          {formatRelative(log.createdAt)}
                        </div>
                        <div className="mt-0.5 text-[11px] tabular-nums text-slate-600">
                          {formatShortTime(log.createdAt)}
                        </div>
                      </td>
                      <td>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[12px] text-slate-200">{log.model}</span>
                          {log.stream && <span className="badge badge-neutral">流式</span>}
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-600">{endpointLabel(log.endpoint)}</div>
                      </td>
                      <td>
                        <div className="text-[12.5px] text-slate-300">{log.providerName ?? '—'}</div>
                        {log.upstreamModel && (
                          <div
                            className="mt-0.5 max-w-[190px] truncate font-mono text-[11px] text-slate-600"
                            title={log.upstreamModel}
                          >
                            {log.upstreamModel}
                          </div>
                        )}
                      </td>
                      <td className="whitespace-nowrap text-xs text-slate-400">{log.apiKeyName ?? '—'}</td>
                      <td>
                        <div className="flex items-center gap-2">
                          <HttpStatusBadge code={log.statusCode} success={log.success} />
                          {!log.success && log.error && (
                            <span
                              className="max-w-[150px] truncate text-[11px] text-rose-300/75"
                              title={log.error}
                            >
                              {log.error}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="whitespace-nowrap text-right text-xs tabular-nums text-slate-400">
                        {formatLatency(log.latencyMs)}
                        {log.costUsd !== null && (
                          <div className="mt-0.5 text-[10.5px] text-amber-200/80">{formatCost(log.costUsd)}</div>
                        )}
                      </td>
                      <td className="whitespace-nowrap text-right text-xs tabular-nums text-slate-400">
                        {log.totalTokens !== null ? formatNumber(log.totalTokens) : '—'}
                        {log.cachedTokens !== null && (
                          <div className="mt-0.5 text-[10.5px] text-teal-300/80">
                            缓存 {formatCompact(log.cachedTokens)}
                            {log.cacheHitRate !== null ? ` · ${formatPercent(log.cacheHitRate)}` : ''}
                          </div>
                        )}
                      </td>
                      <td className="whitespace-nowrap text-right">
                        <span
                          className={cn(
                            'font-mono text-[12px] tabular-nums',
                            log.attempts > 1 ? 'text-amber-300' : 'text-slate-500',
                          )}
                          title={log.attempts > 1 ? `经过 ${log.attempts} 次尝试（含故障转移）` : '首次尝试即完成'}
                        >
                          {log.attempts}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex items-center justify-center border-t border-white/[0.06] px-5 py-3.5">
              {nextCursor ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void loadMore()}
                  disabled={loadingMore}
                >
                  {loadingMore ? <Spinner className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                  {loadingMore ? '加载中…' : '加载更早的记录'}
                </button>
              ) : (
                <span className="text-[11px] text-slate-600">没有更多记录了</span>
              )}
            </div>
          </>
        ) : null}
      </section>

      {providers.length > 0 && (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600">
          <span>已配置供应商：</span>
          {providers.slice(0, 4).map((provider) => (
            <span key={provider.id} className="inline-flex items-center gap-1.5 text-slate-500">
              {provider.name}
              <ProviderTypeBadge type={provider.type} />
            </span>
          ))}
        </p>
      )}

      <LogDetailModal log={selected} onClose={() => setSelected(null)} />
    </div>
  );
}
