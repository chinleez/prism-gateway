import { cn } from './ui';
import { useTheme } from '../theme';

const OUTGOING = [
  { color: '#a78bfa', light: '#8b5cf6', y: 108 },
  { color: '#818cf8', light: '#6366f1', y: 119 },
  { color: '#60a5fa', light: '#3b82f6', y: 130 },
  { color: '#38bdf8', light: '#0284c7', y: 141 },
  { color: '#22d3ee', light: '#06b6d4', y: 152 },
  { color: '#34d399', light: '#10b981', y: 163 },
];

/**
 * Brand visual: a white beam entering a glass prism and splitting into prism-colored beams.
 * Pure SVG + CSS animations (respects prefers-reduced-motion).
 */
export default function PrismBeam({ className }: { className?: string }) {
  const { theme } = useTheme();
  const isLight = theme === 'light';
  const colorOf = (beam: (typeof OUTGOING)[number]) => (isLight ? beam.light : beam.color);
  return (
    <svg
      viewBox="0 0 560 260"
      className={cn('h-auto w-full select-none', className)}
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="pb-in" x1="20" y1="165" x2="212" y2="140" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={isLight ? '#64748b' : '#ffffff'} stopOpacity="0" />
          <stop offset="45%" stopColor={isLight ? '#94a3b8' : '#e2e8f0'} stopOpacity={isLight ? 0.7 : 0.55} />
          <stop offset="100%" stopColor={isLight ? '#475569' : '#ffffff'} stopOpacity="0.95" />
        </linearGradient>
        <linearGradient id="pb-glass" x1="180" y1="50" x2="355" y2="210" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#a78bfa" stopOpacity={isLight ? 0.28 : 0.22} />
          <stop offset="55%" stopColor="#6366f1" stopOpacity={isLight ? 0.14 : 0.1} />
          <stop offset="100%" stopColor="#22d3ee" stopOpacity={isLight ? 0.22 : 0.16} />
        </linearGradient>
        <linearGradient id="pb-edge" x1="170" y1="48" x2="360" y2="208" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#c4b5fd" stopOpacity="0.85" />
          <stop offset="50%" stopColor="#818cf8" stopOpacity="0.5" />
          <stop offset="100%" stopColor="#22d3ee" stopOpacity="0.8" />
        </linearGradient>
        <radialGradient id="pb-halo" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0%" stopColor="#8b5cf6" stopOpacity="0.32" />
          <stop offset="50%" stopColor="#22d3ee" stopOpacity="0.12" />
          <stop offset="100%" stopColor="#06080f" stopOpacity="0" />
        </radialGradient>
        <filter id="pb-blur" x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="5" />
        </filter>
        <filter id="pb-blur-wide" x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="16" />
        </filter>
        {OUTGOING.map((beam) => (
          <linearGradient
            key={`grad-${beam.y}`}
            id={`pb-out-${beam.y}`}
            x1="316"
            y1="138"
            x2="540"
            y2={beam.y}
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor={colorOf(beam)} stopOpacity="1" />
            <stop offset="70%" stopColor={colorOf(beam)} stopOpacity="0.65" />
            <stop offset="100%" stopColor={colorOf(beam)} stopOpacity="0" />
          </linearGradient>
        ))}
      </defs>

      <ellipse cx="310" cy="140" rx="240" ry="110" fill="url(#pb-halo)" className="beam-breathe" />

      {/* Soft wide glows */}
      <g filter="url(#pb-blur-wide)" opacity="0.55">
        <line x1="30" y1="163" x2="212" y2="140" stroke="#e2e8f0" strokeOpacity="0.45" strokeWidth="8" />
        {OUTGOING.map((beam) => (
          <line
            key={`glow-${beam.y}`}
            x1="316"
            y1="138"
            x2="536"
            y2={beam.y}
            stroke={colorOf(beam)}
            strokeWidth="7"
            strokeOpacity="0.75"
          />
        ))}
      </g>

      {/* Incoming white beam */}
      <line x1="20" y1="164" x2="212" y2="140" stroke="url(#pb-in)" strokeWidth="2.4" strokeLinecap="round" />

      {/* Outgoing spectrum */}
      <g filter="url(#pb-blur)" opacity="0.7">
        {OUTGOING.map((beam) => (
          <line
            key={`blur-${beam.y}`}
            x1="316"
            y1="138"
            x2="540"
            y2={beam.y}
            stroke={colorOf(beam)}
            strokeWidth="4"
            strokeLinecap="round"
          />
        ))}
      </g>
      {OUTGOING.map((beam) => (
        <g key={beam.y}>
          <line
            x1="316"
            y1="138"
            x2="540"
            y2={beam.y}
            stroke={`url(#pb-out-${beam.y})`}
            strokeWidth="2"
            strokeLinecap="round"
          />
          <line
            x1="316"
            y1="138"
            x2="540"
            y2={beam.y}
            stroke="#ffffff"
            strokeOpacity="0.55"
            strokeWidth="1.2"
            strokeLinecap="round"
            strokeDasharray="14 90"
            className="beam-flow"
          />
        </g>
      ))}

      {/* Glass prism */}
      <path d="M265 48 L170 208 L360 208 Z" fill="url(#pb-glass)" stroke="url(#pb-edge)" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M265 48 L265 208" stroke="#c4b5fd" strokeOpacity="0.12" strokeWidth="1" />
      <path d="M265 48 L316 138" stroke="#ffffff" strokeOpacity="0.18" strokeWidth="1" />

      {/* Internal refracted beam */}
      <line x1="212" y1="140" x2="316" y2="138" stroke={isLight ? '#5b21b6' : '#f5f3ff'} strokeOpacity="0.85" strokeWidth="2" />

      {/* Entry / exit light points */}
      <circle cx="212" cy="140" r="10" fill={isLight ? '#8b5cf6' : '#ffffff'} fillOpacity="0.3" filter="url(#pb-blur)" />
      <circle cx="212" cy="140" r="2.8" fill={isLight ? '#6d28d9' : '#ffffff'} />
      <circle cx="316" cy="138" r="12" fill="#a78bfa" fillOpacity="0.4" filter="url(#pb-blur)" />
      <circle cx="316" cy="138" r="3" fill={isLight ? '#4f46e5' : '#ffffff'} />

      {/* Ambient particles */}
      {[
        [96, 98, 1.4],
        [132, 198, 1.2],
        [398, 62, 1.6],
        [438, 200, 1.3],
        [502, 74, 1.2],
        [360, 224, 1.1],
      ].map(([cx, cy, r], index) => (
        <circle
          key={index}
          cx={cx}
          cy={cy}
          r={r}
          fill="#c4b5fd"
          fillOpacity="0.45"
          className="beam-breathe"
          style={{ animationDelay: `${index * 0.6}s` }}
        />
      ))}
    </svg>
  );
}
