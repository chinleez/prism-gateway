import {
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Check, Copy, Eye, EyeOff, Loader2, X } from 'lucide-react';
import { PROVIDER_TYPE_LABEL } from '../format';
import type { ProviderType } from '../types';
import { useToast } from './Toast';

export function cn(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(' ');
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cn('animate-spin-slow', className ?? 'h-4 w-4')} aria-hidden="true" />;
}

export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 40 40" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="prism-logo-grad" x1="4" y1="4" x2="36" y2="36" gradientUnits="userSpaceOnUse">
          <stop stopColor="#a78bfa" />
          <stop offset="0.5" stopColor="#6366f1" />
          <stop offset="1" stopColor="#22d3ee" />
        </linearGradient>
      </defs>
      <rect
        x="1"
        y="1"
        width="38"
        height="38"
        rx="11"
        fill="url(#prism-logo-grad)"
        fillOpacity="0.14"
        stroke="url(#prism-logo-grad)"
        strokeOpacity="0.5"
      />
      <path d="M20 7.5 L31 20 L20 32.5 L9 20 Z" fill="url(#prism-logo-grad)" />
      <path d="M20 7.5 L20 32.5 M9 20 L31 20" stroke="#06080f" strokeOpacity="0.35" strokeWidth="1.2" />
      <path d="M20 7.5 L26.5 20 L20 32.5 Z" fill="#fff" fillOpacity="0.22" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------

const MODAL_WIDTHS = {
  sm: 'max-w-md',
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-3xl',
} as const;

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  size?: keyof typeof MODAL_WIDTHS;
}

export function Modal({ open, onClose, title, description, children, footer, size = 'md' }: ModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previous;
    };
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-start justify-center overflow-y-auto p-3 sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="modal-backdrop fixed inset-0 backdrop-blur-sm" onClick={onClose} />
      <div
        className={cn(
          'modal-card animate-modal-in relative z-10 my-auto flex max-h-[calc(100dvh-1.5rem)] w-full flex-col rounded-2xl sm:max-h-[calc(100dvh-3rem)]',
          MODAL_WIDTHS[size],
        )}
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-white/[0.06] px-4 py-3.5 sm:px-6 sm:py-4">
          <div className="min-w-0">
            <h2 className="text-[15px] font-semibold text-slate-100">{title}</h2>
            {description && <p className="mt-1 text-xs leading-relaxed text-slate-500">{description}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="btn btn-ghost btn-icon -mr-2 -mt-1 shrink-0"
            aria-label="关闭"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">{children}</div>
        {footer && (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 rounded-b-2xl border-t border-white/[0.06] bg-black/15 px-4 py-3 sm:px-6 sm:py-3.5">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = '确认删除',
  busy = false,
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title={title}
      size="sm"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="button" className="btn btn-danger" onClick={onConfirm} disabled={busy}>
            {busy && <Spinner className="h-3.5 w-3.5" />}
            {confirmLabel}
          </button>
        </>
      }
    >
      <div className="flex items-start gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-rose-400/25 bg-rose-500/10 text-rose-300">
          <AlertCircle className="h-4 w-4" />
        </div>
        <div className="pt-1 text-[13px] leading-relaxed text-slate-300">{message}</div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Form helpers
// ---------------------------------------------------------------------------

export function Field({
  label,
  hint,
  error,
  required,
  children,
  className,
}: {
  label?: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  required?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={className}>
      {label && (
        <div className="label">
          {label}
          {required && <span className="ml-0.5 text-violet-300">*</span>}
        </div>
      )}
      {children}
      {error ? <p className="field-error">{error}</p> : hint ? <p className="hint mt-1.5">{hint}</p> : null}
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  disabled,
  label,
  size = 'md',
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
  size?: 'sm' | 'md';
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex shrink-0 items-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-400/60 disabled:opacity-50',
        size === 'sm' ? 'h-[18px] w-8' : 'h-5 w-9',
        checked ? 'border-violet-400/50' : 'border-white/10 bg-white/[0.06]',
      )}
      style={checked ? { backgroundImage: 'linear-gradient(90deg, #8b5cf6, #22d3ee)' } : undefined}
    >
      <span
        className={cn(
          'inline-block rounded-full bg-white shadow transition-transform',
          size === 'sm' ? 'h-3 w-3' : 'h-3.5 w-3.5',
          checked ? (size === 'sm' ? 'translate-x-[16px]' : 'translate-x-[18px]') : 'translate-x-[3px]',
        )}
      />
    </button>
  );
}

export function PasswordInput({
  value,
  onChange,
  placeholder,
  autoComplete,
  invalid,
  autoFocus,
  id,
  name,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  autoComplete?: string;
  invalid?: boolean;
  autoFocus?: boolean;
  id?: string;
  name?: string;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      <input
        id={id}
        name={name}
        type={visible ? 'text' : 'password'}
        className={cn('input pr-10', invalid && 'is-invalid')}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        autoComplete={autoComplete}
        autoFocus={autoFocus}
      />
      <button
        type="button"
        tabIndex={-1}
        onClick={() => setVisible((prev) => !prev)}
        className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-slate-500 transition-colors hover:bg-white/[0.06] hover:text-slate-300"
        aria-label={visible ? '隐藏密码' : '显示密码'}
      >
        {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
      </button>
    </div>
  );
}

export function CopyButton({
  text,
  label,
  className,
}: {
  text: string;
  label?: string;
  className?: string;
}) {
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(area);
        if (!ok) throw new Error('copy failed');
      }
      setCopied(true);
      toast('已复制到剪贴板', 'success');
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      toast('复制失败，请手动选择文本复制。', 'error');
    }
  };

  return (
    <button
      type="button"
      onClick={() => void copy()}
      className={cn('btn btn-sm', label ? 'btn-secondary' : 'btn-ghost btn-icon', className)}
      title={label ?? '复制'}
      aria-label={label ?? '复制'}
    >
      {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
      {label && <span>{copied ? '已复制' : label}</span>}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Presentational helpers
// ---------------------------------------------------------------------------

export function PageHeader({
  title,
  eyebrow,
  description,
  actions,
}: {
  title: string;
  eyebrow?: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3.5 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        {eyebrow && (
          <div className="mb-1.5 flex items-center gap-2 text-[10.5px] font-semibold uppercase tracking-[0.2em] text-violet-300/70">
            <span className="h-1 w-1 rounded-full bg-violet-300/80 shadow-[0_0_8px_#a78bfa]" />
            {eyebrow}
          </div>
        )}
        <h1 className="text-[24px] font-semibold tracking-[-0.02em] text-slate-50">{title}</h1>
        {description && <p className="mt-1.5 max-w-2xl text-[13px] leading-relaxed text-slate-400/90">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col items-center justify-center px-6 py-12 text-center', className)}>
      <div className="mb-3.5 flex h-12 w-12 items-center justify-center rounded-2xl border border-violet-400/20 bg-gradient-to-br from-violet-500/15 to-cyan-400/5 text-violet-300/80 shadow-[0_0_28px_-6px_rgba(139,92,246,0.4)]">
        {icon}
      </div>
      <p className="text-sm font-medium text-slate-200">{title}</p>
      {description && <p className="mt-1 max-w-sm text-xs leading-relaxed text-slate-500">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-rose-400/25 bg-rose-500/[0.07] px-4 py-3 text-[13px] text-rose-200 sm:flex-row sm:items-center">
      <div className="flex items-start gap-2.5">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
        <span className="leading-relaxed">{message}</span>
      </div>
      {onRetry && (
        <button type="button" className="btn btn-secondary btn-sm shrink-0 sm:ml-auto" onClick={onRetry}>
          重试
        </button>
      )}
    </div>
  );
}

export function Segmented<T extends string>({
  value,
  onChange,
  options,
  size = 'sm',
  fullWidth = false,
}: {
  value: T;
  onChange: (next: T) => void;
  options: Array<{ value: T; label: string }>;
  size?: 'sm' | 'md';
  fullWidth?: boolean;
}) {
  return (
    <div className={cn('inline-flex items-center rounded-lg border border-white/[0.08] bg-black/25 p-0.5', fullWidth && 'flex w-full')}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          onClick={() => onChange(option.value)}
          className={cn(
            'rounded-md font-medium transition-colors',
            fullWidth && 'flex-1',
            size === 'sm' ? 'px-2.5 py-1 text-xs' : 'px-3 py-1.5 text-[13px]',
            option.value === value
              ? 'bg-white/[0.1] text-[var(--text-strong)] shadow-sm'
              : 'text-slate-500 hover:text-slate-200',
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function ProviderTypeBadge({ type }: { type: ProviderType }) {
  return (
    <span className={cn('badge', type === 'anthropic' ? 'badge-orange' : 'badge-info')}>
      {PROVIDER_TYPE_LABEL[type]}
    </span>
  );
}

export function HttpStatusBadge({ code, success }: { code: number; success?: boolean }) {
  const ok = success ?? (code >= 200 && code < 300);
  const tone = ok ? 'badge-success' : code >= 500 ? 'badge-danger' : code === 499 ? 'badge-neutral' : 'badge-warning';
  return <span className={cn('badge tabular-nums', tone)}>{code}</span>;
}

export function OnboardingCheckIcon({ done }: { done: boolean }) {
  return done ? <Check className="h-4 w-4" /> : <span className="h-1.5 w-1.5 rounded-full bg-current" />;
}
