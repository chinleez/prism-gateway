import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import type { StatsPoint } from '../types';
import {
  bucketLabel,
  bucketTooltipLabel,
  formatCompact,
  formatLatency,
  formatNumber,
} from '../format';
import { cn } from './ui';
import { useTheme } from '../theme';

const HEIGHT = 240;
const PAD = { top: 16, right: 12, bottom: 30, left: 42 };

function niceScale(maxValue: number): { max: number; ticks: number[] } {
  if (maxValue <= 4) return { max: 4, ticks: [0, 1, 2, 3, 4] };
  const rough = maxValue / 4;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const frac = rough / pow;
  const niceFrac = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  const step = niceFrac * pow;
  return { max: step * 4, ticks: [0, step, step * 2, step * 3, step * 4] };
}

export default function TrafficChart({ series, range }: { series: StatsPoint[]; range: string }) {
  const { theme } = useTheme();
  const isLight = theme === 'light';
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(720);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const update = () => setWidth(Math.max(300, Math.round(element.getBoundingClientRect().width)));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setHover(null);
  }, [series]);

  const totalRequests = useMemo(() => series.reduce((sum, point) => sum + point.requests, 0), [series]);
  const maxValue = useMemo(() => series.reduce((max, point) => Math.max(max, point.requests), 0), [series]);
  const { max, ticks } = useMemo(() => niceScale(maxValue), [maxValue]);

  const narrow = width < 480;
  const leftPad = narrow ? 32 : PAD.left;
  const rightPad = narrow ? 6 : PAD.right;
  const plotW = Math.max(10, width - leftPad - rightPad);
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const count = Math.max(series.length, 1);
  const slot = plotW / count;
  const barWidth = Math.max(2, Math.min(22, slot * (narrow ? 0.62 : 0.55)));
  const yOf = (value: number) => PAD.top + plotH * (1 - value / max);
  const labelEvery = narrow ? (range === '24h' ? 6 : range === '7d' ? 2 : 7) : range === '24h' ? 3 : range === '7d' ? 1 : 5;

  const hoverAtClientX = (clientX: number, rect: DOMRect) => {
    if (rect.width === 0) return;
    const x = ((clientX - rect.left) / rect.width) * width;
    const index = Math.floor((x - leftPad) / slot);
    if (index >= 0 && index < series.length) setHover(index);
    else setHover(null);
  };

  const handleMove = (event: MouseEvent<SVGSVGElement>) => {
    hoverAtClientX(event.clientX, event.currentTarget.getBoundingClientRect());
  };

  const hovered = hover !== null ? series[hover] ?? null : null;
  const hoverCenter = hover !== null ? leftPad + hover * slot + slot / 2 : 0;
  const tooltipLeft = Math.min(Math.max(hoverCenter, 104), Math.max(width - 104, 104));

  return (
    <div ref={containerRef} className="relative w-full">
      <svg
        width={width}
        height={HEIGHT}
        viewBox={`0 0 ${width} ${HEIGHT}`}
        className="block max-w-full select-none"
        role="img"
        aria-label="请求趋势图"
        onMouseMove={handleMove}
        onMouseLeave={() => setHover(null)}
        onTouchStart={(event) => {
          const touch = event.touches[0];
          if (touch) hoverAtClientX(touch.clientX, event.currentTarget.getBoundingClientRect());
        }}
        onTouchMove={(event) => {
          const touch = event.touches[0];
          if (touch) hoverAtClientX(touch.clientX, event.currentTarget.getBoundingClientRect());
        }}
      >
        <defs>
          <linearGradient id="prism-bar-success" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#67e8f9" />
            <stop offset="55%" stopColor="#818cf8" />
            <stop offset="100%" stopColor="#7c3aed" />
          </linearGradient>
          <linearGradient id="prism-bar-error" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#fda4af" />
            <stop offset="100%" stopColor="#e11d48" />
          </linearGradient>
          <filter id="prism-bar-glow" x="-60%" y="-30%" width="220%" height="170%">
            <feDropShadow dx="0" dy="0" stdDeviation="5" floodColor="#818cf8" floodOpacity="0.65" />
          </filter>
        </defs>

        {ticks.map((tick) => (
          <g key={tick}>
            <line
              x1={leftPad}
              x2={width - rightPad}
              y1={yOf(tick)}
              y2={yOf(tick)}
              stroke={isLight ? 'rgba(15, 23, 42, 0.09)' : 'rgba(148, 163, 184, 0.1)'}
              strokeDasharray={tick === 0 ? undefined : '3 4'}
            />
            <text x={leftPad - 6} y={yOf(tick) + 3.5} textAnchor="end" fontSize="10" fill={isLight ? '#64748b' : '#64748b'}>
              {formatCompact(tick)}
            </text>
          </g>
        ))}

        {series.map((point, index) => {
          const center = leftPad + index * slot + slot / 2;
          const x = center - barWidth / 2;
          const successHeight = (point.successes / max) * plotH;
          const errorHeight = (point.errors / max) * plotH;
          const totalHeight = successHeight + errorHeight;
          const successY = PAD.top + plotH - successHeight;
          const errorY = successY - errorHeight;
          const active = hover === index;
          const dimmed = hover !== null && !active;
          const radius = Math.min(3, barWidth / 2);
          return (
            <g key={point.bucket}>
              {active && (
                <rect
                  x={leftPad + index * slot}
                  y={PAD.top}
                  width={slot}
                  height={plotH}
                  rx={4}
                  fill={isLight ? 'rgba(139, 92, 246, 0.07)' : 'rgba(255, 255, 255, 0.045)'}
                />
              )}
              {point.requests > 0 && totalHeight < 2 && (
                <rect x={x} y={PAD.top + plotH - 2} width={barWidth} height={2} rx={1} fill="#818cf8" />
              )}
              {point.successes > 0 && (
                <rect
                  x={x}
                  y={successY}
                  width={barWidth}
                  height={Math.max(1, successHeight)}
                  rx={point.errors > 0 ? 0 : radius}
                  fill="url(#prism-bar-success)"
                  opacity={dimmed ? 0.38 : 1}
                  filter={active ? 'url(#prism-bar-glow)' : undefined}
                />
              )}
              {point.errors > 0 && (
                <rect
                  x={x}
                  y={errorY}
                  width={barWidth}
                  height={Math.max(1, errorHeight)}
                  rx={radius}
                  fill="url(#prism-bar-error)"
                  opacity={dimmed ? 0.38 : 1}
                  filter={active ? 'url(#prism-bar-glow)' : undefined}
                />
              )}
            </g>
          );
        })}

        {series.map((point, index) => {
          if ((series.length - 1 - index) % labelEvery !== 0) return null;
          return (
            <text
              key={point.bucket}
              x={leftPad + index * slot + slot / 2}
              y={HEIGHT - 8}
              textAnchor="middle"
              fontSize="10"
              fill="#64748b"
            >
              {bucketLabel(point.bucket, range)}
            </text>
          );
        })}
      </svg>

      {totalRequests === 0 && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center pt-4">
          <div className="chart-popover rounded-full border px-3.5 py-1.5 text-xs text-slate-500">
            选定时间范围内暂无请求
          </div>
        </div>
      )}

      {hovered && (
        <div
          className="chart-popover pointer-events-none absolute top-0 z-10 w-[192px] -translate-x-1/2 rounded-xl border px-3 py-2.5 text-xs shadow-2xl backdrop-blur"
          style={{ left: tooltipLeft }}
        >
          <div className="text-[11px] font-medium text-slate-300">
            {bucketTooltipLabel(hovered.bucket, range)}
          </div>
          <div className="mt-2 space-y-1 text-[11.5px]">
            <div className="flex justify-between gap-3">
              <span className="text-slate-500">请求</span>
              <span className="font-medium tabular-nums text-slate-100">{formatNumber(hovered.requests)}</span>
            </div>
            <div className="flex justify-between gap-3">
              <span className="flex items-center gap-1.5 text-slate-500">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                成功
              </span>
              <span className="tabular-nums text-emerald-300">{formatNumber(hovered.successes)}</span>
            </div>
            <div className="flex justify-between gap-3">
              <span className="flex items-center gap-1.5 text-slate-500">
                <span className="h-1.5 w-1.5 rounded-full bg-rose-400" />
                失败
              </span>
              <span className={cn('tabular-nums', hovered.errors > 0 ? 'text-rose-300' : 'text-slate-400')}>
                {formatNumber(hovered.errors)}
              </span>
            </div>
            <div className="flex justify-between gap-3">
              <span className="text-slate-500">平均延迟</span>
              <span className="tabular-nums text-slate-300">
                {hovered.requests > 0 ? formatLatency(hovered.avgLatencyMs) : '—'}
              </span>
            </div>
            <div className="flex justify-between gap-3">
              <span className="text-slate-500">Tokens</span>
              <span className="tabular-nums text-slate-300">{formatCompact(hovered.tokens)}</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
