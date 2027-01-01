import type { ProviderType, RoutingStrategy } from './types';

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
