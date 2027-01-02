import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  ArrowRight,
  Boxes,
  ChevronDown,
  ChevronUp,
  Coins,
  RefreshCw,
  ScrollText,
  Server,
  Timer,
  Zap,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { adminApi, getErrorMessage } from '../api';
import TrafficChart from '../components/TrafficChart';
import {
  EmptyState,
  ErrorBanner,
  HttpStatusBadge,
  PageHeader,
  Segmented,
  Spinner,
  cn,
} from '../components/ui';
import {
  endpointLabel,
  formatCompact,
  formatLatency,
  formatNumber,
  formatPercent,
  formatShortTime,
  formatCost,
  USD_TO_CNY_RATE,
} from '../format';
import type { Model, Provider, RequestLog, Stats, StatsRange } from '../types';

type LoadMode = 'initial' | 'refresh' | 'range' | 'auto';

const RANGE_SUBTITLE: Record<StatsRange, string> = {
  '24h': '最近 24 小时 · 按小时聚合',
  '7d': '最近 7 天 · 按天聚合',
  '30d': '最近 30 天 · 按天聚合',
};

const STAT_TONES = {
  violet: 'border-violet-400/25 bg-violet-500/10 text-violet-300 shadow-[0_0_24px_-8px_rgba(139,92,246,0.6)]',
  cyan: 'border-cyan-400/25 bg-cyan-500/10 text-cyan-300 shadow-[0_0_24px_-8px_rgba(34,211,238,0.6)]',
  amber: 'border-amber-400/25 bg-amber-500/10 text-amber-300 shadow-[0_0_24px_-8px_rgba(245,158,11,0.5)]',
  emerald: 'border-emerald-400/25 bg-emerald-500/10 text-emerald-300 shadow-[0_0_24px_-8px_rgba(16,185,129,0.5)]',
  teal: 'border-teal-400/25 bg-teal-500/10 text-teal-300 shadow-[0_0_24px_-8px_rgba(20,184,166,0.5)]',
  sky: 'border-sky-400/25 bg-sky-500/10 text-sky-300 shadow-[0_0_24px_-8px_rgba(56,189,248,0.5)]',
} as const;

const STAT_SPARK_COLOR = {
  violet: ['#a78bfa', '#6366f1'],
  cyan: ['#22d3ee', '#0ea5e9'],
  amber: ['#fbbf24', '#f59e0b'],
  emerald: ['#34d399', '#10b981'],
  teal: ['#2dd4bf', '#0d9488'],
  sky: ['#38bdf8', '#2563eb'],
} as const;

function MiniSparkline({ values, tone }: { values: number[]; tone: keyof typeof STAT_TONES }) {
  const id = `spark-${tone}`;
  const width = 220;
  const height = 36;
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  const span = Math.max(1, max - min);
  const usableW = width - 12;
  const usableH = height - 12;
  const points = values.map((value, index) => {
    const x = 4 + (values.length <= 1 ? usableW / 2 : (index / (values.length - 1)) * usableW);
    const y = 5 + usableH - ((value - min) / span) * usableH;
    return [x, y] as const;
  });
  if (points.length < 2) return null;

  // Smooth cubic curve through midpoints so the mini area looks polished.
  let linePath = `M${points[0][0].toFixed(1)},${points[0][1].toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[i + 1];
    const cx = ((x0 + x1) / 2).toFixed(1);
    linePath += ` C${cx},${y0.toFixed(1)} ${cx},${y1.toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)}`;
  }
  const areaPath = `${linePath} L${points[points.length - 1][0].toFixed(1)},${height} L${points[0][0].toFixed(1)},${height} Z`;
  const last = points[points.length - 1];
  const hasData = values.some((v) => v > 0);

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="h-9 w-full overflow-visible"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={STAT_SPARK_COLOR[tone][0]} stopOpacity="0.28" />
          <stop offset="100%" stopColor={STAT_SPARK_COLOR[tone][1]} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${id})`} />
      <path
        d={linePath}
        fill="none"
        stroke={STAT_SPARK_COLOR[tone][0]}
        strokeOpacity={hasData ? 0.9 : 0.3}
        strokeWidth="1.6"
        vectorEffect="non-scaling-stroke"
        strokeLinecap="round"
      />
      {hasData && (
        <circle
          cx={last[0]}
          cy={last[1]}
          r="2.4"
          fill={STAT_SPARK_COLOR[tone][0]}
          stroke="var(--dot-ring)"
          strokeWidth="1.2"
          style={{ filter: `drop-shadow(0 0 4px ${STAT_SPARK_COLOR[tone][0]})` }}
        />
      )}
    </svg>
  );
}

function StatCard({
  icon,
  tone,
  label,
  value,
  suffix,
  sub,
  values,
}: {
  icon: ReactNode;
  tone: keyof typeof STAT_TONES;
  label: string;
  value: string;
  suffix?: string;
  sub: string;
  values?: number[];
}) {
  return (
    <div className="panel panel-hover spotlight overflow-hidden p-5">
      <div className="flex items-center justify-between gap-3">
        <span className="text-[12px] font-medium text-slate-400">{label}</span>
        <span className={cn('flex h-8 w-8 items-center justify-center rounded-lg border', STAT_TONES[tone])}>
          {icon}
        </span>
      </div>
      <div className="mt-3.5 flex items-baseline gap-1.5">
        <span className="text-[30px] font-semibold leading-none tracking-[-0.03em] text-[var(--text-strong)] tabular-nums">
          {value}
        </span>
        {suffix && <span className="text-sm text-slate-500 tabular-nums">{suffix}</span>}
      </div>
      <p className="mt-2.5 truncate text-[11.5px] text-slate-500" title={sub}>
        {sub}
      </p>
      {values && values.length > 1 && (
        <div className="mt-3 -mb-1 opacity-90">
          <MiniSparkline values={values} tone={tone} />
        </div>
      )}
    </div>
  );
}

function OverviewSkeleton() {
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="skeleton h-[132px] w-full rounded-2xl" />
        ))}
      </div>
      <div className="grid gap-4 xl:grid-cols-3">
        <div className="skeleton h-[330px] w-full rounded-2xl xl:col-span-2" />
        <div className="skeleton h-[330px] w-full rounded-2xl" />
      </div>
      <div className="grid gap-4 xl:grid-cols-3">
        <div className="skeleton h-[260px] w-full rounded-2xl xl:col-span-2" />
        <div className="skeleton h-[260px] w-full rounded-2xl" />
      </div>
    </div>
  );
}

export default function OverviewPage() {
  const [range, setRange] = useState<StatsRange>('24h');
  const [stats, setStats] = useState<Stats | null>(null);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [recentLogs, setRecentLogs] = useState<RequestLog[]>([]);
  const [models, setModels] = useState<Model[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [statsLoading, setStatsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tpsExpanded, setTpsExpanded] = useState(false);
  const [modelsExpanded, setModelsExpanded] = useState(false);

  const loadedRef = useRef(false);
  const seqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadData = useCallback(async (mode: LoadMode, targetRange: StatsRange) => {
    const seq = ++seqRef.current;
    if (mode === 'initial') setLoading(true);
    else if (mode === 'refresh') setRefreshing(true);
    else if (mode === 'range') setStatsLoading(true);
    setError(null);

    try {
      if (mode === 'range') {
        const nextStats = await adminApi.getStats(targetRange);
        if (seq === seqRef.current && mountedRef.current) setStats(nextStats);
      } else {
        const [nextStats, nextProviders, logsPage, nextModels] = await Promise.all([
          adminApi.getStats(targetRange),
          adminApi.listProviders(),
          adminApi.listLogs({ limit: 6 }),
          adminApi.listModels(),
        ]);
        if (seq === seqRef.current && mountedRef.current) {
          setStats(nextStats);
          setProviders(nextProviders);
          setRecentLogs(logsPage.items);
          setModels(nextModels);
          loadedRef.current = true;
        }
      }
    } catch (err) {
      if (seq === seqRef.current && mountedRef.current) setError(getErrorMessage(err));
    } finally {
      if (seq === seqRef.current && mountedRef.current) {
        setLoading(false);
        setRefreshing(false);
        setStatsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadData(loadedRef.current ? 'range' : 'initial', range);
  }, [range, loadData]);

  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible' && loadedRef.current) void loadData('auto', range);
    }, 5_000);
    return () => window.clearInterval(id);
  }, [range, loadData]);

  const refresh = () => {
    void loadData(loadedRef.current ? 'refresh' : 'initial', range);
  };

  const providerTpsRows = useMemo(() => {
    const byId = new Map(
      (stats?.providers ?? [])
        .filter((item) => item.providerId !== null)
        .map((item) => [item.providerId as string, item]),
    );
    return providers
      .map((provider) => {
        const stat = byId.get(provider.id);
        return {
          provider,
          tps: stat?.tps ?? null,
          tpsSamples: stat?.tpsSamples ?? 0,
          avgTtftMs: stat?.avgTtftMs ?? null,
          requests: stat?.requests ?? 0,
          cachedTokens: stat?.cachedTokens ?? 0,
          cacheHitRate: stat?.cacheHitRate ?? null,
          costUsd: stat?.costUsd ?? 0,
        };
      })
      .sort((a, b) => {
        if (a.tps !== null && b.tps !== null) return b.tps - a.tps;
        if (a.tps !== null) return -1;
        if (b.tps !== null) return 1;
        return a.provider.createdAt.localeCompare(b.provider.createdAt);
      });
  }, [providers, stats]);

  const maxTps = useMemo(
    () => providerTpsRows.reduce((max, item) => (item.tps !== null && item.tps > max ? item.tps : max), 0),
    [providerTpsRows],
  );

  const totals = stats?.totals;
  const counts = stats?.counts;

  return (
    <div className="space-y-5">
      <PageHeader
        title="概览"
        eyebrow="Overview"
        actions={
          <>
            <Segmented
              value={range}
              onChange={setRange}
              options={[
                { value: '24h', label: '24 小时' },
                { value: '7d', label: '7 天' },
                { value: '30d', label: '30 天' },
              ]}
            />
            <button
              type="button"
              className="btn btn-secondary btn-icon"
              onClick={refresh}
              disabled={refreshing || loading}
              title="刷新数据"
              aria-label="刷新数据"
            >
              <RefreshCw className={cn('h-4 w-4', refreshing && 'animate-spin-slow')} />
            </button>
          </>
        }
      />

      {error && <ErrorBanner message={error} onRetry={refresh} />}

      {loading && !stats ? (
        <OverviewSkeleton />
      ) : stats && totals && counts ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <StatCard
              tone="violet"
              icon={<Activity className="h-4 w-4" />}
              label="请求总数"
              value={formatNumber(totals.requests)}
              values={stats.series.map((point) => point.requests)}
              sub={
                totals.requests > 0
                  ? `成功率 ${formatPercent(totals.successRate)} · 失败 ${formatNumber(totals.errors)} 次`
                  : '所选时间范围内暂无请求'
              }
            />
            <StatCard
              tone="cyan"
              icon={<Timer className="h-4 w-4" />}
              label="平均延迟"
              value={totals.requests > 0 ? formatLatency(totals.avgLatencyMs) : '—'}
              values={stats.series.map((point) => (point.requests > 0 ? point.avgLatencyMs : 0))}
              sub={totals.requests > 0 ? '包含成功与失败请求的平均耗时' : '发起请求后开始统计'}
            />
            <StatCard
              tone="amber"
              icon={<Coins className="h-4 w-4" />}
              label="Token 用量"
              value={formatCompact(totals.totalTokens)}
              values={stats.series.map((point) => point.tokens)}
              sub={`输入 ${formatCompact(totals.promptTokens)} · 输出 ${formatCompact(totals.completionTokens)} tokens`}
            />
            <StatCard
              tone="amber"
              icon={<Coins className="h-4 w-4" />}
              label="预估费用"
              value={formatCost(totals.costUsd)}
              values={stats.series.map((point) => point.costUsd)}
              sub={`≈ ¥${(totals.costUsd * USD_TO_CNY_RATE).toFixed(2)}${
                totals.unpricedRequests > 0 ? ` · ${totals.unpricedRequests} 次请求未匹配单价` : ' · 按模型单价逐笔累计'
              }`}
            />
            <StatCard
              tone="teal"
              icon={<Zap className="h-4 w-4" />}
              label="缓存命中率"
              value={totals.cacheHitRate !== null ? formatPercent(totals.cacheHitRate) : '—'}
              values={
                totals.cacheHitRate !== null
                  ? stats.series.map((point) => (point.cacheHitRate !== null ? point.cacheHitRate * 100 : 0))
                  : undefined
              }
              sub={
                totals.cacheMeasuredRequests > 0
                  ? `命中 ${formatCompact(totals.cachedTokens)} · 写入 ${formatCompact(totals.cacheWriteTokens)} tok`
                  : '上游上报缓存字段后自动统计'
              }
            />
            <StatCard
              tone="sky"
              icon={<Boxes className="h-4 w-4" />}
              label="可用模型"
              value={String(counts.enabledModels)}
              suffix={`/ ${counts.models}`}
              values={stats.series.map((point) => point.successes)}
              sub={
                counts.degradedProviders > 0
                  ? `${counts.enabledRoutes} 条线路启用 · ${counts.degradedProviders} 个账号降级中`
                  : `${counts.enabledRoutes} 条线路启用 · ${counts.enabledApiKeys} 个密钥启用`
              }
            />
          </div>

          <div className="grid items-start gap-4 xl:grid-cols-3">
            <div className="min-w-0 space-y-4 xl:col-span-2">
              <section className="panel spotlight flex flex-col overflow-hidden p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="text-[14px] font-semibold text-slate-100">请求趋势</h2>
                      {statsLoading && <Spinner className="h-3.5 w-3.5 text-slate-500" />}
                    </div>
                    <p className="mt-0.5 text-xs text-slate-500">{RANGE_SUBTITLE[range]}</p>
                  </div>
                  <div className="flex items-center gap-3.5 text-[11px] text-slate-500">
                    <span className="flex items-center gap-1.5">
                      <span
                        className="h-2 w-2 rounded-sm"
                        style={{ backgroundImage: 'linear-gradient(180deg, #67e8f9, #7c3aed)' }}
                      />
                      成功
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span className="h-2 w-2 rounded-sm bg-rose-500" />
                      失败
                    </span>
                  </div>
                </div>
                <div className="mt-4 flex-1">
                  <TrafficChart series={stats.series} range={range} />
                </div>
              </section>

              <section className="panel spotlight flex flex-col overflow-hidden p-5">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h2 className="text-[14px] font-semibold text-slate-100">模型调用排行</h2>
                    <p className="mt-0.5 text-xs text-slate-500">
                      按请求数排序{stats.models.length > 0 ? ` · 共 ${stats.models.length} 个模型有调用` : ''}
                    </p>
                  </div>
                  <Link to="/models" className="text-xs text-violet-300 transition-colors hover:text-violet-200">
                    管理模型
                  </Link>
                </div>
                {stats.models.length === 0 ? (
                  <EmptyState
                    className="flex-1 py-8"
                    icon={<Activity className="h-5 w-5" />}
                    title="暂无模型调用"
                  />
                ) : (
                  <div className="mt-4 flex flex-1 flex-col gap-3">
                    {(modelsExpanded ? stats.models : stats.models.slice(0, 6)).map((item, index) => {
                      const maxRequests = stats.models[0]?.requests ?? 1;
                      return (
                        <div key={item.model}>
                          <div className="flex items-center justify-between gap-3 text-[13px]">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="w-5 shrink-0 font-mono text-[11px] text-slate-600">
                                {String(index + 1).padStart(2, '0')}
                              </span>
                              <span className="truncate font-mono text-[12.5px] text-slate-200" title={item.model}>
                                {item.model}
                              </span>
                            </div>
                            <div className="shrink-0 text-right tabular-nums">
                              <div className="text-slate-300">{formatNumber(item.requests)} 次</div>
                              <div className="mt-0.5 text-[11.5px] font-medium text-amber-200/90">{formatCost(item.costUsd)}</div>
                            </div>
                          </div>
                          <div className="ml-7 mt-1 h-1.5 rounded-full bg-white/[0.05]">
                            <div
                              className="h-full rounded-full"
                              style={{
                                width: `${Math.max(3, (item.requests / maxRequests) * 100)}%`,
                                backgroundImage: 'linear-gradient(90deg, #8b5cf6, #22d3ee)',
                              }}
                            />
                          </div>
                          <div className="ml-7 mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-500">
                            <span className={cn(item.errors > 0 && 'text-amber-300/80')}>
                              成功率 {formatPercent(item.successRate)}
                            </span>
                            <span>延迟 {formatLatency(item.avgLatencyMs)}</span>
                            <span>{formatCompact(item.tokens)} tokens</span>
                            {item.cacheHitRate !== null && (
                              <span className="text-teal-300/85" title={`缓存命中 ${formatNumber(item.cachedTokens)} tokens`}>
                                缓存命中 {formatPercent(item.cacheHitRate)}（{formatCompact(item.cachedTokens)}）
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    {stats.models.length > 6 && (
                      <button
                        type="button"
                        onClick={() => setModelsExpanded((prev) => !prev)}
                        className="mt-1 inline-flex items-center justify-center gap-1 rounded-lg border border-white/[0.06] py-1.5 text-xs text-violet-300 transition-colors hover:bg-white/[0.03] hover:text-violet-200"
                      >
                        {modelsExpanded ? (
                          <>
                            收起
                            <ChevronUp className="h-3.5 w-3.5" />
                          </>
                        ) : (
                          <>
                            展开全部 {stats.models.length} 个模型
                            <ChevronDown className="h-3.5 w-3.5" />
                          </>
                        )}
                      </button>
                    )}
                  </div>
                )}
              </section>
            </div>
            <section className="panel flex min-w-0 flex-col overflow-hidden">
              <div className="flex items-center justify-between gap-3 px-5 pb-3.5 pt-5">
                <div>
                  <h2 className="text-[14px] font-semibold text-slate-100">各账号 TPS</h2>
                  <p
                    className="mt-0.5 text-xs text-slate-500"
                    title="TPS = 输出 Tokens ÷ 生成耗时，按 Token 加权；未返回 usage 的请求不计入样本"
                  >
                    {range === '24h' ? '近 24 小时' : range === '7d' ? '近 7 天' : '近 30 天'} · tok/s · {providers.length} 个账号
                  </p>
                </div>
              </div>
              {providers.length === 0 ? (
                <EmptyState
                  className="flex-1"
                  icon={<Server className="h-5 w-5" />}
                  title="还没有供应商"
                  action={
                    <Link to="/providers" className="btn btn-primary btn-sm">
                      添加供应商
                    </Link>
                  }
                />
              ) : (
                <>
                  <div
                    className={cn(
                      'flex-1 divide-y divide-white/[0.05]',
                      tpsExpanded && providerTpsRows.length > 10 && 'scroll-thin max-h-[620px] overflow-y-auto',
                    )}
                  >
                    {(tpsExpanded ? providerTpsRows : providerTpsRows.slice(0, 6)).map(({ provider, tps, tpsSamples, avgTtftMs, requests, cacheHitRate, costUsd }) => {
                      const cooling = provider.health.cooldownRoutes > 0;
                      const degraded = provider.degradation.degraded;
                      const barWidth = tps !== null && maxTps > 0 ? Math.max(4, (tps / maxTps) * 100) : 0;
                      return (
                        <Link
                          key={provider.id}
                          to="/providers"
                          title={degraded ? (provider.degradation.reason ?? undefined) : undefined}
                          className="block px-5 py-2.5 transition-colors hover:bg-white/[0.025]"
                        >
                          <div className="flex items-center justify-between gap-3">
                            <div className="flex min-w-0 items-center gap-2">
                              <span
                                className={cn(
                                  'h-2 w-2 shrink-0 rounded-full',
                                  !provider.enabled
                                    ? 'bg-slate-600'
                                    : degraded
                                      ? 'live-dot glow-dot text-rose-400 bg-rose-400'
                                      : cooling
                                        ? 'live-dot bg-amber-400'
                                        : 'bg-emerald-400',
                                )}
                              />
                              <span className="truncate text-[13px] font-medium text-slate-200" title={provider.name}>
                                {provider.name}
                              </span>
                            </div>
                            {tps !== null ? (
                              <span className="shrink-0 font-mono text-[14px] font-semibold tabular-nums text-cyan-200">
                                {tps.toFixed(1)}
                                <span className="ml-1 font-sans text-[10px] font-normal text-cyan-300/70">tok/s</span>
                              </span>
                            ) : (
                              <span className="shrink-0 text-xs text-slate-600">— 暂无样本</span>
                            )}
                          </div>

                          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/[0.05]">
                            <div
                              className="h-full rounded-full transition-all duration-500"
                              style={{
                                width: `${barWidth}%`,
                                backgroundImage:
                                  barWidth > 0 ? 'linear-gradient(90deg, #22d3ee, #6366f1, #a78bfa)' : undefined,
                              }}
                            />
                          </div>

                          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500">
                            <span
                              className={cn(
                                degraded ? 'text-rose-300/85' : !provider.enabled ? 'text-slate-500' : 'text-slate-400',
                              )}
                            >
                              {!provider.enabled
                                ? '已停用'
                                : degraded
                                  ? '降级保护中'
                                  : cooling
                                    ? `${provider.health.cooldownRoutes} 条冷却`
                                    : '运行正常'}
                            </span>
                            <span className="text-slate-700">·</span>
                            {avgTtftMs !== null && (
                              <>
                                <span>首字 {formatLatency(avgTtftMs)}</span>
                                <span className="text-slate-700">·</span>
                              </>
                            )}
                            {tps !== null ? (
                              <span>TPS 样本 {tpsSamples}</span>
                            ) : (
                              <span>{requests > 0 ? `${requests} 次请求（未返回输出 Token 数）` : `${provider.routeCount} 条线路`}</span>
                            )}
                            {cacheHitRate !== null && (
                              <>
                                <span className="text-slate-700">·</span>
                                <span className="text-teal-300/85">缓存命中 {formatPercent(cacheHitRate)}</span>
                              </>
                            )}
                            {requests > 0 && (
                              <>
                                <span className="text-slate-700">·</span>
                                <span className="text-amber-200/85">费用 {formatCost(costUsd)}</span>
                              </>
                            )}
                          </div>
                        </Link>
                      );
                    })}
                  </div>
                  {providerTpsRows.length > 6 && (
                    <div className="border-t border-white/[0.05] px-5 py-2">
                      <button
                        type="button"
                        onClick={() => setTpsExpanded((prev) => !prev)}
                        className="inline-flex items-center gap-1 text-xs text-violet-300 transition-colors hover:text-violet-200"
                      >
                        {tpsExpanded ? (
                          <>
                            收起
                            <ChevronUp className="h-3.5 w-3.5" />
                          </>
                        ) : (
                          <>
                            展开全部 {providerTpsRows.length} 个账号
                            <ChevronDown className="h-3.5 w-3.5" />
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </>
              )}
            </section>
          </div>

        <section className="panel flex flex-col overflow-hidden">
            <div className="flex items-center justify-between gap-3 px-5 pb-3 pt-5">
              <div>
                <h2 className="text-[14px] font-semibold text-slate-100">最近请求</h2>
                <p className="mt-0.5 text-xs text-slate-500">最新 {recentLogs.length} 条调用记录</p>
              </div>
              <Link
                to="/logs"
                className="inline-flex items-center gap-1 text-xs text-violet-300 transition-colors hover:text-violet-200"
              >
                全部日志
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>
            {recentLogs.length === 0 ? (
              <EmptyState
                className="flex-1"
                icon={<ScrollText className="h-5 w-5" />}
                title="还没有请求记录"
              />
            ) : (
              <>
                <ul className="flex-1 divide-y divide-white/[0.06] border-t border-white/[0.06] md:hidden">
                  {recentLogs.map((log) => (
                    <li key={log.id} className="px-5 py-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate font-mono text-[12px] text-slate-100">{log.model}</span>
                          {log.stream && <span className="badge badge-neutral shrink-0">流式</span>}
                        </div>
                        <HttpStatusBadge code={log.statusCode} success={log.success} />
                      </div>
                      <div className="mt-1 flex items-center justify-between gap-3 text-[11.5px] text-slate-500">
                        <span className="truncate">
                          {log.providerName ?? '—'}
                          {log.upstreamModel ? ` · ${log.upstreamModel}` : ''}
                        </span>
                        <span className="shrink-0 tabular-nums text-slate-400">
                          {formatLatency(log.latencyMs)}
                          {log.totalTokens !== null ? ` · ${formatNumber(log.totalTokens)} tok` : ''}
                          {log.cachedTokens !== null ? `（缓存 ${formatCompact(log.cachedTokens)}）` : ''}
                          {log.costUsd !== null ? ` · ${formatCost(log.costUsd)}` : ''}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[11px] tabular-nums text-slate-600">
                        {formatShortTime(log.createdAt)} · {endpointLabel(log.endpoint)}
                      </div>
                    </li>
                  ))}
                </ul>
                <div className="scroll-thin hidden max-h-[430px] flex-1 overflow-auto md:block">
                <table className="table min-w-[640px]">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>模型</th>
                      <th>供应商</th>
                      <th>状态</th>
                      <th className="text-right">延迟</th>
                      <th className="text-right">Tokens</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recentLogs.map((log) => (
                      <tr key={log.id}>
                        <td className="whitespace-nowrap text-xs tabular-nums text-slate-500">
                          {formatShortTime(log.createdAt)}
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
                              className="mt-0.5 max-w-[160px] truncate font-mono text-[11px] text-slate-600"
                              title={log.upstreamModel}
                            >
                              {log.upstreamModel}
                            </div>
                          )}
                        </td>
                        <td>
                          <HttpStatusBadge code={log.statusCode} success={log.success} />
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
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              </>
            )}
          </section>

        </>
      ) : null}
    </div>
  );
}
