import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  ArrowRight,
  Boxes,
  Check,
  Coins,
  KeyRound,
  RefreshCw,
  ScrollText,
  Server,
  Terminal,
  Timer,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { adminApi, getErrorMessage } from '../api';
import TrafficChart from '../components/TrafficChart';
import PrismBeam from '../components/PrismBeam';
import {
  CopyButton,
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
} from '../format';
import type { Model, Provider, RequestLog, Stats, StatsRange } from '../types';

type LoadMode = 'initial' | 'refresh' | 'range' | 'auto';
type SnippetTab = 'chat' | 'stream' | 'anthropic' | 'embeddings';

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
} as const;

const STAT_SPARK_COLOR = {
  violet: ['#a78bfa', '#6366f1'],
  cyan: ['#22d3ee', '#0ea5e9'],
  amber: ['#fbbf24', '#f59e0b'],
  emerald: ['#34d399', '#10b981'],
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

function HeroBanner({
  modelsCount,
  enabledRoutes,
  providersCount,
  keysCount,
  doneCount,
}: {
  modelsCount: number;
  enabledRoutes: number;
  providersCount: number;
  keysCount: number;
  doneCount: number;
}) {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8787';
  const endpoint = `${origin}/v1`;
  return (
    <section className="panel relative overflow-hidden">
      <div
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'radial-gradient(620px 280px at 78% 30%, rgba(139, 92, 246, 0.18), transparent 70%), radial-gradient(420px 220px at 92% 75%, rgba(34, 211, 238, 0.1), transparent 70%)',
        }}
        aria-hidden="true"
      />
      <div className="bg-grid pointer-events-none absolute inset-0 opacity-60" aria-hidden="true" />
      <div className="relative grid items-center gap-6 p-6 sm:p-7 lg:grid-cols-[1.25fr_0.85fr] lg:gap-4">
        <div className="min-w-0">
          <div className="inline-flex items-center gap-2 rounded-full border border-violet-400/25 bg-violet-500/[0.08] px-2.5 py-1 text-[11px] font-medium text-violet-200">
            <span className="live-dot glow-dot text-cyan-300" />
            Unified OpenAI-compatible endpoint
          </div>
          <h2 className="mt-3.5 text-[26px] font-semibold leading-tight tracking-[-0.025em] text-[var(--text-strong)] sm:text-[30px]">
            一处接入，调度你的
            <span className="gradient-text-prism bg-clip-text text-transparent">全部模型线路</span>
          </h2>
          <p className="mt-2.5 max-w-xl text-[13px] leading-relaxed text-slate-400">
            客户端只需指向网关的 <span className="font-mono text-slate-300">/v1</span>，Prism 负责上游选择、负载与故障切换。当前已就绪{' '}
            <span className="font-medium text-slate-200">{modelsCount}</span> 个模型、
            <span className="font-medium text-slate-200">{enabledRoutes}</span> 条可用线路、
            <span className="font-medium text-slate-200">{providersCount}</span> 个供应商与
            <span className="font-medium text-slate-200">{keysCount}</span> 个密钥。
          </p>

          <div className="mt-5 flex flex-wrap items-center gap-2.5">
            <div className="chip-dark flex items-center gap-1 rounded-xl border border-white/[0.09] py-1.5 pl-3.5 pr-1.5">
              <span className="mr-2 select-none font-mono text-xs text-slate-600">$</span>
              <code className="font-mono text-[12.5px] text-cyan-100/90">{endpoint}</code>
              <CopyButton text={endpoint} label="复制地址" className="ml-2" />
            </div>
            <Link to={keysCount === 0 ? '/keys' : '/models'} className="btn btn-primary">
              {keysCount === 0 ? <KeyRound className="h-3.5 w-3.5" /> : <Boxes className="h-3.5 w-3.5" />}
              {keysCount === 0 ? '创建 API 密钥' : doneCount < 3 ? '继续完善配置' : '管理模型与线路'}
            </Link>
          </div>
        </div>

        <div className="relative hidden items-center justify-center sm:flex">
          <div className="w-full max-w-[400px]">
            <PrismBeam />
          </div>
        </div>
      </div>
    </section>
  );
}

function HighlightedCurl({ code }: { code: string }) {
  const tokenRe = /("(?:[^"\\]|\\.)*")|(curl\b)|(--[\w-]+|-[A-Za-z]\b)|(https?:\/\/[^\s"']+)/g;
  const elements: ReactNode[] = [];
  code.split('\n').forEach((line, lineIndex) => {
    let last = 0;
    let match: RegExpExecArray | null;
    const parts: ReactNode[] = [];
    tokenRe.lastIndex = 0;
    while ((match = tokenRe.exec(line)) !== null) {
      if (match.index > last) parts.push(line.slice(last, match.index));
      const [text, str, cmd, flag, url] = match;
      const cls = str
        ? 'text-emerald-300/90'
        : cmd
          ? 'text-violet-300 font-semibold'
          : flag
            ? 'text-sky-300'
            : url
              ? 'text-cyan-200'
              : '';
      parts.push(
        <span key={`${lineIndex}-${match.index}`} className={cls}>
          {text}
        </span>,
      );
      last = match.index + text.length;
    }
    if (last < line.length) parts.push(line.slice(last));
    elements.push(
      <span key={lineIndex}>
        {parts}
        {'\n'}
      </span>,
    );
  });
  return <>{elements}</>;
}

function TerminalSnippet({ code }: { code: string }) {
  return (
    <div className="terminal">
      <div className="terminal-head">
        <div className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full bg-rose-400/60" />
          <span className="h-2.5 w-2.5 rounded-full bg-amber-400/60" />
          <span className="h-2.5 w-2.5 rounded-full bg-emerald-400/60" />
        </div>
        <div className="ml-2 flex items-center gap-1.5 text-[11px] text-slate-500">
          <Terminal className="h-3 w-3" />
          bash
        </div>
        <div className="ml-auto">
          <CopyButton text={code} label="复制命令" className="btn-secondary" />
        </div>
      </div>
      <pre className="code-block scroll-thin !border-0 !bg-transparent whitespace-pre text-[12.5px] leading-[1.75]">
        <HighlightedCurl code={code} />
      </pre>
    </div>
  );
}

function OnboardingCard({
  steps,
  doneCount,
  currentIndex,
}: {
  steps: Array<{
    key: string;
    title: string;
    description: string;
    done: boolean;
    to: string;
    cta: string;
    icon: typeof Server;
  }>;
  doneCount: number;
  currentIndex: number;
}) {
  return (
    <section className="panel p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[14px] font-semibold text-slate-100">三步完成接入</h2>
          <p className="mt-0.5 text-xs text-slate-500">配置上游、暴露模型、生成密钥，然后把客户端的 Base URL 指向这里。</p>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-xs tabular-nums text-slate-400">已完成 {doneCount} / {steps.length}</span>
          <div className="h-1.5 w-24 overflow-hidden rounded-full bg-white/[0.06]">
            <div
              className="h-full rounded-full transition-all duration-500"
              style={{
                width: `${(doneCount / steps.length) * 100}%`,
                backgroundImage: 'linear-gradient(90deg, #8b5cf6, #22d3ee)',
              }}
            />
          </div>
        </div>
      </div>
      <div className="mt-4 grid gap-3 md:grid-cols-3">
        {steps.map((step, index) => {
          const isCurrent = index === currentIndex;
          return (
            <div
              key={step.key}
              className={cn(
                'flex flex-col rounded-xl border p-4 transition-colors',
                step.done
                  ? 'border-emerald-400/20 bg-emerald-400/[0.04]'
                  : isCurrent
                    ? 'border-violet-400/30 bg-violet-500/[0.07]'
                    : 'border-white/[0.07] bg-white/[0.02]',
              )}
            >
              <div className="flex items-center gap-2.5">
                <span
                  className={cn(
                    'flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-[11px] font-semibold',
                    step.done
                      ? 'border-emerald-400/30 bg-emerald-400/15 text-emerald-300'
                      : isCurrent
                        ? 'text-white'
                        : 'border-white/10 bg-white/[0.04] text-slate-500',
                  )}
                  style={
                    isCurrent && !step.done
                      ? { backgroundImage: 'linear-gradient(135deg, #8b5cf6, #22d3ee)' }
                      : undefined
                  }
                >
                  {step.done ? <Check className="h-3.5 w-3.5" /> : index + 1}
                </span>
                <div className="flex items-center gap-2">
                  <step.icon className={cn('h-4 w-4', step.done ? 'text-emerald-300' : isCurrent ? 'text-violet-300' : 'text-slate-500')} />
                  <span className={cn('text-[13.5px] font-medium', step.done ? 'text-slate-200' : 'text-slate-100')}>
                    {step.title}
                  </span>
                </div>
                {step.done && (
                  <span className="badge badge-success ml-auto">已完成</span>
                )}
                {isCurrent && <span className="badge badge-violet ml-auto">下一步</span>}
              </div>
              <p className="mt-2 flex-1 text-xs leading-relaxed text-slate-500">{step.description}</p>
              <div className="mt-3.5">
                {step.done ? (
                  <Link
                    to={step.to}
                    className="inline-flex items-center gap-1 text-xs font-medium text-emerald-300/90 transition-colors hover:text-emerald-200"
                  >
                    查看配置
                    <ArrowRight className="h-3.5 w-3.5" />
                  </Link>
                ) : (
                  <Link
                    to={step.to}
                    className={cn('btn btn-sm', isCurrent ? 'btn-primary' : 'btn-secondary')}
                  >
                    {step.cta}
                    <ArrowRight className="h-3.5 w-3.5" />
                  </Link>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function OverviewSkeleton() {
  return (
    <div className="space-y-4">
      <div className="skeleton h-[188px] w-full rounded-2xl" />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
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
  const [snippetTab, setSnippetTab] = useState<SnippetTab>('chat');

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
    }, 15_000);
    return () => window.clearInterval(id);
  }, [range, loadData]);

  const refresh = () => {
    void loadData(loadedRef.current ? 'refresh' : 'initial', range);
  };

  const onboarding = useMemo(() => {
    if (!stats) return null;
    const steps = [
      {
        key: 'provider',
        title: '添加供应商',
        description: '接入至少一个 OpenAI 兼容或 Anthropic 原生上游，填入 Base URL 与 API Key。',
        done: stats.counts.providers > 0,
        to: '/providers',
        cta: '去添加供应商',
        icon: Server,
      },
      {
        key: 'route',
        title: '创建模型与线路',
        description: '为对外模型名配置至少一条可用线路，失败时可按策略自动切换。',
        done: stats.counts.enabledRoutes > 0,
        to: '/models',
        cta: '去配置模型',
        icon: Boxes,
      },
      {
        key: 'key',
        title: '创建 API 密钥',
        description: '生成 sk-prism- 密钥，把客户端的 Base URL 指向网关的 /v1。',
        done: stats.counts.enabledApiKeys > 0,
        to: '/keys',
        cta: '去创建密钥',
        icon: KeyRound,
      },
    ];
    return { steps, doneCount: steps.filter((step) => step.done).length, currentIndex: steps.findIndex((step) => !step.done) };
  }, [stats]);

  const { chatModel, embedModel } = useMemo(() => {
    const usable = models.filter(
      (model) => model.enabled && model.routes.some((route) => route.enabled && route.providerEnabled),
    );
    const looksEmbedding = (model: Model) =>
      /embed/i.test(model.name) || model.routes.some((route) => /embed/i.test(route.upstreamModel));
    const chat =
      usable.find((model) => !looksEmbedding(model)) ??
      models.find((model) => model.enabled && !/embed/i.test(model.name));
    const embed =
      usable.find((model) => looksEmbedding(model)) ??
      models.find((model) => model.enabled && looksEmbedding(model));
    return {
      chatModel: chat?.name ?? 'gpt-4o-mini',
      embedModel: embed?.name ?? chat?.name ?? 'text-embedding-3-small',
    };
  }, [models]);

  const snippets = useMemo(() => {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8787';
    const base = `${origin}/v1`;
    const headers = `  -H "Authorization: Bearer <YOUR_API_KEY>" \\\n  -H "Content-Type: application/json" \\`;
    return {
      chat: `curl ${base}/chat/completions \\\n${headers}\n  -d '{\n    "model": "${chatModel}",\n    "messages": [\n      {"role": "user", "content": "你好，介绍一下你自己"}\n    ]\n  }'`,
      stream: `curl -N ${base}/chat/completions \\\n${headers}\n  -d '{\n    "model": "${chatModel}",\n    "stream": true,\n    "messages": [\n      {"role": "user", "content": "用三句话介绍一下 Prism Gateway"}\n    ]\n  }'`,
      anthropic: `curl ${base}/messages \\\n  -H "x-api-key: <YOUR_API_KEY>" \\\n  -H "anthropic-version: 2023-06-01" \\\n  -H "Content-Type: application/json" \\\n  -d '{\n    "model": "${chatModel}",\n    "max_tokens": 1024,\n    "messages": [\n      {"role": "user", "content": "你好，介绍一下你自己"}\n    ]\n  }'`,
      embeddings: `curl ${base}/embeddings \\\n${headers}\n  -d '{\n    "model": "${embedModel}",\n    "input": "Prism Gateway 把多个模型供应商聚合在一个接口后面"\n  }'`,
    } satisfies Record<SnippetTab, string>;
  }, [chatModel, embedModel]);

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
        description="查看网关的调用量、成功率与上游健康状况。数据来自最近保存的请求日志。"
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
      ) : stats && totals && counts && onboarding ? (
        <>
          <HeroBanner
            modelsCount={counts.enabledModels}
            enabledRoutes={counts.enabledRoutes}
            providersCount={counts.enabledProviders}
            keysCount={counts.enabledApiKeys}
            doneCount={onboarding.doneCount}
          />

          {onboarding.doneCount < onboarding.steps.length && (
            <OnboardingCard
              steps={onboarding.steps}
              doneCount={onboarding.doneCount}
              currentIndex={onboarding.currentIndex}
            />
          )}

          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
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
              tone="emerald"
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

          <div className="grid gap-4 xl:grid-cols-3">
            <section className="panel spotlight flex flex-col overflow-hidden p-5 xl:col-span-2">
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
                  <p className="mt-0.5 text-xs text-slate-500">按请求数排序</p>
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
                  description="发起请求后，这里会展示各模型的调用量、成功率与耗时。"
                />
              ) : (
                <div className="mt-5 flex flex-1 flex-col justify-center space-y-4">
                  {stats.models.map((item, index) => {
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
                          <span className="shrink-0 tabular-nums text-slate-300">
                            {formatNumber(item.requests)} 次
                          </span>
                        </div>
                        <div className="ml-7 mt-1.5 h-1.5 rounded-full bg-white/[0.05]">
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
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>

          <div className="grid gap-4 xl:grid-cols-3">
            <section className="panel flex flex-col overflow-hidden xl:col-span-2">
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
                  description="使用 API 密钥调用 /v1/chat/completions 或 /v1/embeddings 后，请求会出现在这里。"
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
                          </span>
                        </div>
                        <div className="mt-0.5 text-[11px] tabular-nums text-slate-600">
                          {formatShortTime(log.createdAt)} · {endpointLabel(log.endpoint)}
                        </div>
                      </li>
                    ))}
                  </ul>
                  <div className="scroll-thin hidden flex-1 overflow-x-auto md:block">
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
                          </td>
                          <td className="whitespace-nowrap text-right text-xs tabular-nums text-slate-400">
                            {log.totalTokens !== null ? formatNumber(log.totalTokens) : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  </div>
                </>
              )}
            </section>

            <section className="panel flex flex-col overflow-hidden">
              <div className="flex items-center justify-between gap-3 px-5 pb-3.5 pt-5">
                <div>
                  <h2 className="text-[14px] font-semibold text-slate-100">各账号 TPS</h2>
                  <p className="mt-0.5 text-xs text-slate-500">
                    输出速度 tok/s · {range === '24h' ? '近 24 小时' : range === '7d' ? '近 7 天' : '近 30 天'}统计
                  </p>
                </div>
                <Link to="/providers" className="text-xs text-violet-300 transition-colors hover:text-violet-200">
                  管理供应商
                </Link>
              </div>
              {providers.length === 0 ? (
                <EmptyState
                  className="flex-1"
                  icon={<Server className="h-5 w-5" />}
                  title="还没有供应商"
                  description="添加 OpenAI 兼容或 Anthropic 原生上游后，这里会展示各家的输出速度与运行状态。"
                  action={
                    <Link to="/providers" className="btn btn-primary btn-sm">
                      添加供应商
                    </Link>
                  }
                />
              ) : (
                <>
                  <div className="flex-1 divide-y divide-white/[0.05]">
                    {providerTpsRows.slice(0, 6).map(({ provider, tps, tpsSamples, avgTtftMs, requests }) => {
                      const cooling = provider.health.cooldownRoutes > 0;
                      const degraded = provider.degradation.degraded;
                      const barWidth = tps !== null && maxTps > 0 ? Math.max(4, (tps / maxTps) * 100) : 0;
                      return (
                        <Link
                          key={provider.id}
                          to="/providers"
                          title={degraded ? (provider.degradation.reason ?? undefined) : undefined}
                          className="block px-5 py-3 transition-colors hover:bg-white/[0.025]"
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
                          </div>
                        </Link>
                      );
                    })}
                  </div>
                  {providerTpsRows.length > 6 && (
                    <div className="border-t border-white/[0.05] px-5 py-2.5 text-center">
                      <Link to="/providers" className="text-xs text-violet-300 hover:text-violet-200">
                        查看全部 {providers.length} 个供应商
                      </Link>
                    </div>
                  )}
                  <p className="border-t border-white/[0.05] bg-black/15 px-5 py-2.5 text-[10.5px] leading-relaxed text-slate-600">
                    TPS = 输出 Tokens ÷ 生成耗时（流式不含首字等待与故障转移失败线路），按总 Token ÷ 总耗时加权；未返回 usage 的请求不计入样本。
                  </p>
                </>
              )}
            </section>
          </div>

          <section className="panel spotlight overflow-hidden p-5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-[14px] font-semibold text-slate-100">快速接入</h2>
                <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
                  兼容 OpenAI 接口，任何 OpenAI SDK 都可以直接把{' '}
                  <code className="rounded bg-black/35 px-1.5 py-0.5 font-mono text-[11px] text-slate-300">
                    base_url
                  </code>{' '}
                  指向{' '}
                  <code className="rounded bg-black/35 px-1.5 py-0.5 font-mono text-[11px] text-slate-300">
                    {typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8787'}/v1
                  </code>
                  。
                </p>
              </div>
              <Segmented
                value={snippetTab}
                onChange={setSnippetTab}
                options={[
                  { value: 'chat', label: '对话' },
                  { value: 'stream', label: '流式输出' },
                  { value: 'anthropic', label: 'Anthropic Messages' },
                  { value: 'embeddings', label: 'Embeddings' },
                ]}
              />
            </div>
            <div className="mt-4">
              <TerminalSnippet code={snippets[snippetTab]} />
            </div>
            <p className="mt-2.5 text-xs text-slate-600">
              {snippetTab === 'embeddings'
                ? 'Embeddings 请求只会路由到「OpenAI 兼容」类型的线路；Anthropic 线路会自动跳过。'
                : snippetTab === 'anthropic'
                  ? '原生 Anthropic 入口：命中 Anthropic 上游时原生透传，命中 OpenAI 兼容上游时自动双向转换协议与工具调用。'
                  : '把 <YOUR_API_KEY> 替换成你在「API 密钥」页面创建的 sk-prism- 密钥；示例模型为当前可用的对外模型名。'}
            </p>
          </section>
        </>
      ) : null}
    </div>
  );
}
