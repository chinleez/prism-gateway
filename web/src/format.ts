import type { BalanceMode, ProviderType, RoutingStrategy } from './types';

export const BALANCE_MODE_LABEL: Record<BalanceMode, string> = {
  least_inflight: '自适应均衡（最少在途）',
  weighted: '按权重均衡',
  round_robin: '轮询均衡',
};

export const BALANCE_MODE_HINT: Record<BalanceMode, string> = {
  least_inflight: '把请求优先分给当前在途任务少、符合权重的线路：繁忙/慢的上游自动少分，空闲的自动多分。',
  weighted: '所有可用线路视为同一资源池，按权重比例分摊请求（不按优先级分层）。',
  round_robin: '所有可用线路视为同一资源池，依次轮流分担请求。',
};

const pad = (value: number): string => String(value).padStart(2, '0');

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatRelative(iso: string | null | undefined): string {
  if (!iso) return '从未';
  const d = new Date(iso);
  const ts = d.getTime();
  if (Number.isNaN(ts)) return '—';
  const diff = Date.now() - ts;
  if (diff < 0) return formatShortDate(iso);
  if (diff < 45_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.max(1, Math.floor(diff / 60_000))} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return formatShortDate(iso);
}

export function formatLatency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  return `${seconds.toFixed(seconds < 10 ? 2 : 1)} s`;
}

const numberFormatter = new Intl.NumberFormat('zh-CN');

export function formatNumber(value: number): string {
  return numberFormatter.format(value);
}

export function formatCompact(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return formatNumber(value);
}

export function formatPercent(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || Number.isNaN(rate)) return '—';
  if (rate >= 0.9995) return '100%';
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatHumanDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec} 秒`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) return sec > 0 ? `${totalMin} 分 ${sec} 秒` : `${totalMin} 分钟`;
  const totalHour = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  if (totalHour < 24) return min > 0 ? `${totalHour} 小时 ${min} 分` : `${totalHour} 小时`;
  const days = Math.floor(totalHour / 24);
  const hours = totalHour % 24;
  return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
}

export function formatShortReset(iso: string | null | undefined): string {
  if (!iso) return '';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (Math.abs(ts - Date.now()) < 24 * 3_600_000) return hm;
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
}

export function formatTimeout(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms} ms`;
}

export function bucketLabel(bucketMs: number, range: string): string {
  const d = new Date(bucketMs);
  if (range === '24h') return `${pad(d.getHours())}:00`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function bucketTooltipLabel(bucketMs: number, range: string): string {
  const d = new Date(bucketMs);
  if (range === '24h') {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:00 – ${pad((d.getHours() + 1) % 24)}:00`;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} 全天`;
}

export const STRATEGY_LABEL: Record<RoutingStrategy, string> = {
  priority: '优先级优先',
  weighted: '按权重随机',
  round_robin: '轮询',
};

export const STRATEGY_HINT: Record<RoutingStrategy, string> = {
  priority: '按优先级数字从小到大尝试，同优先级内按权重随机排序。',
  weighted: '每次请求按线路权重随机排序，权重越大越常被优先选中。',
  round_robin: '按优先级和创建顺序依次轮转，均匀分摊请求。',
};

export const PROVIDER_TYPE_LABEL: Record<ProviderType, string> = {
  openai: 'OpenAI 兼容',
  anthropic: 'Anthropic 原生',
};

export function endpointLabel(endpoint: string): string {
  if (endpoint === 'messages') return 'Messages';
  if (endpoint === 'responses') return 'Responses';
  if (endpoint === 'images.generations') return 'Images';
  if (endpoint === 'embeddings') return 'Embeddings';
  if (endpoint === 'chat.completions') return 'Chat';
  return endpoint;
}

export const USD_TO_CNY_RATE = 7.2;

/** Formats a USD cost amount into $ or ¥ with sensible precision for tiny/large amounts. */
export function formatCost(
  valueUsd: number | null | undefined,
  currency: 'USD' | 'CNY' = 'USD',
  rate: number = USD_TO_CNY_RATE,
): string {
  if (valueUsd === null || valueUsd === undefined || Number.isNaN(valueUsd)) return '—';
  const symbol = currency === 'CNY' ? '¥' : '$';
  const v = valueUsd * (currency === 'CNY' ? rate : 1);
  const abs = Math.abs(v);
  if (abs === 0) return `${symbol}0.00`;
  if (abs >= 1000) return `${symbol}${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (abs >= 1) return `${symbol}${v.toFixed(2)}`;
  if (abs >= 0.01) return `${symbol}${v.toFixed(3)}`;
  return `${symbol}${v.toFixed(5)}`;
}

/** Formats per-1M unit price (e.g. 2.5 -> '2.5', 0.125 -> '0.125'). */
export function formatUnitPrice(value: number): string {
  return String(Number(value.toFixed(4)));
}
