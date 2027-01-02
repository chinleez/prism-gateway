import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  Boxes,
  ChevronRight,
  GitBranch,
  KeyRound,
  LayoutDashboard,
  LockKeyhole,
  LogOut,
  Menu,
  ScrollText,
  Server,
  X,
} from 'lucide-react';
import { adminApi, getErrorMessage, getFieldErrors } from '../api';
import { ThemeToggle } from '../theme';
import type { UpdateStatus } from '../types';
import UpdateModal from './UpdateModal';
import { useAuth } from '../auth';
import { useToast } from './Toast';
import { CopyButton, Field, LogoMark, Modal, PasswordInput, Spinner, cn } from './ui';

const NAV_ITEMS = [
  { to: '/', label: '概览', icon: LayoutDashboard, end: true },
  { to: '/models', label: '模型与线路', icon: Boxes, end: false },
  { to: '/providers', label: '供应商', icon: Server, end: false },
  { to: '/keys', label: 'API 密钥', icon: KeyRound, end: false },
  { to: '/logs', label: '请求日志', icon: ScrollText, end: false },
];

function ChangePasswordModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { setAdmin } = useAuth();
  const { toast } = useToast();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setFieldErrors({});
    setFormError(null);
    setBusy(false);
  }, [open]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const errors: Record<string, string> = {};
    if (!currentPassword) errors.currentPassword = '请输入当前密码';
    if (newPassword.length < 8) errors.newPassword = '新密码至少需要 8 个字符';
    else if (newPassword === currentPassword) errors.newPassword = '新密码不能与当前密码相同';
    if (confirmPassword !== newPassword) errors.confirmPassword = '两次输入的新密码不一致';
    setFieldErrors(errors);
    setFormError(null);
    if (Object.keys(errors).length > 0) return;

    setBusy(true);
    try {
      const result = await adminApi.changePassword(currentPassword, newPassword);
      setAdmin({ username: result.username, usingDefaultPassword: result.usingDefaultPassword });
      toast('密码已更新，其他设备上的会话已失效。', 'success');
      onClose();
    } catch (error) {
      const fields = getFieldErrors(error);
      setFieldErrors(fields);
      setFormError(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title="修改管理员密码"
      description="修改成功后，其他设备上的登录会话会被立即注销。"
      size="sm"
    >
      <form onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
        {formError && (
          <div className="rounded-xl border border-rose-400/25 bg-rose-500/[0.08] px-3.5 py-2.5 text-xs leading-relaxed text-rose-200">
            {formError}
          </div>
        )}
        <Field label="当前密码" error={fieldErrors.currentPassword}>
          <PasswordInput
            value={currentPassword}
            onChange={(value) => {
              setCurrentPassword(value);
              setFieldErrors({});
              setFormError(null);
            }}
            placeholder="请输入当前密码"
            autoComplete="current-password"
            autoFocus
          />
        </Field>
        <Field label="新密码" hint="至少 8 个字符，建议使用混合了字母、数字和符号的密码。" error={fieldErrors.newPassword}>
          <PasswordInput
            value={newPassword}
            onChange={(value) => {
              setNewPassword(value);
              setFieldErrors({});
              setFormError(null);
            }}
            placeholder="至少 8 个字符"
            autoComplete="new-password"
          />
        </Field>
        <Field label="确认新密码" error={fieldErrors.confirmPassword}>
          <PasswordInput
            value={confirmPassword}
            onChange={(value) => {
              setConfirmPassword(value);
              setFieldErrors({});
              setFormError(null);
            }}
            placeholder="再次输入新密码"
            autoComplete="new-password"
          />
        </Field>
        <div className="flex items-center justify-end gap-2 pt-1">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy && <Spinner className="h-3.5 w-3.5" />}
            保存新密码
          </button>
        </div>
      </form>
    </Modal>
  );
}

export default function Layout() {
  const { admin, logout } = useAuth();
  const { toast } = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [updateSummary, setUpdateSummary] = useState<{
    version: string;
    commit: string | null;
    updateAvailable: boolean | null;
  } | null>(null);

  const currentVersion = updateSummary?.version || __APP_VERSION__;

  const handleUpdateStatus = useCallback((next: UpdateStatus) => {
    setUpdateSummary({
      version: next.version,
      commit: next.currentCommit,
      updateAvailable: next.updateAvailable,
    });
  }, []);

  useEffect(() => {
    const id = window.setTimeout(() => {
      adminApi.getUpdateStatus(false).then(handleUpdateStatus).catch(() => undefined);
    }, 1200);
    return () => window.clearTimeout(id);
  }, [handleUpdateStatus]);

  const current =
    NAV_ITEMS.find((item) => (item.end ? location.pathname === item.to : location.pathname.startsWith(item.to))) ??
    NAV_ITEMS[0];

  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  // Cursor-following spotlight sheen on elements with `.spotlight`.
  useEffect(() => {
    const onMove = (event: MouseEvent) => {
      const target = event.target as Element | null;
      const card = target?.closest?.('.spotlight') as HTMLElement | null;
      const active = document.querySelector<HTMLElement>('.spotlight[data-spot="on"]');
      if (active && active !== card) active.removeAttribute('data-spot');
      if (!card) return;
      const rect = card.getBoundingClientRect();
      card.style.setProperty('--mx', `${event.clientX - rect.left}px`);
      card.style.setProperty('--my', `${event.clientY - rect.top}px`);
      card.setAttribute('data-spot', 'on');
    };
    window.addEventListener('mousemove', onMove, { passive: true });
    return () => window.removeEventListener('mousemove', onMove);
  }, []);

  const handleLogout = async () => {
    await logout();
    navigate('/');
    toast('已退出登录', 'info');
  };

  return (
    <div className="min-h-screen">
      {/* Mobile overlay */}
      {mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/60 backdrop-blur-sm lg:hidden"
          onClick={() => setMobileOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Sidebar */}
      <aside
        className={cn(
          'sidebar-panel fixed inset-y-0 left-0 z-50 flex w-[248px] flex-col border-r backdrop-blur-2xl transition-transform duration-200 lg:translate-x-0',
          mobileOpen ? 'translate-x-0' : '-translate-x-full',
        )}
      >
        <div
          className="pointer-events-none absolute -top-20 left-0 h-44 w-full"
          style={{ background: 'radial-gradient(ellipse at 30% 50%, rgba(139,92,246,0.16), transparent 70%)' }}
          aria-hidden="true"
        />
        <div className="relative flex h-[68px] items-center justify-between px-5">
          <div className="flex items-center gap-3">
            <div className="relative">
              <div className="absolute inset-0 rounded-xl bg-violet-500/40 blur-lg" aria-hidden="true" />
              <LogoMark className="relative h-8 w-8" />
            </div>
            <div className="leading-tight">
              <div className="text-[15px] font-semibold tracking-tight text-[var(--text-strong)]">
                Prism <span className="font-normal text-slate-400">Gateway</span>
              </div>
              <div className="mt-0.5 text-[9px] uppercase tracking-[0.24em] text-slate-500">local ai gateway</div>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm lg:hidden"
            onClick={() => setMobileOpen(false)}
            aria-label="关闭导航"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="relative flex items-center justify-between px-5 pb-2 pt-3">
          <span className="text-[10px] font-medium uppercase tracking-[0.18em] text-slate-600">工作台</span>
          <span className="rounded-full border border-white/[0.07] bg-white/[0.02] px-1.5 py-0.5 font-mono text-[9px] text-slate-500">
            v{currentVersion}
          </span>
        </div>
        <nav className="scroll-thin relative flex-1 space-y-1 overflow-y-auto px-3">
          {NAV_ITEMS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) => cn('nav-item group', isActive && 'is-active')}
            >
              {({ isActive }) => (
                <>
                  <item.icon
                    className={cn(
                      'h-4 w-4 shrink-0 transition-colors',
                      isActive ? 'text-violet-200 drop-shadow-[0_0_8px_rgba(167,139,250,0.5)]' : 'text-slate-500 group-hover:text-slate-300',
                    )}
                  />
                  <span>{item.label}</span>
                </>
              )}
            </NavLink>
          ))}
        </nav>

        <div className="relative border-t border-white/[0.06] p-3">
          <button
            type="button"
            onClick={() => setUpdateOpen(true)}
            title="版本与更新（从 GitHub 检查并拉取更新）"
            className="mb-2 flex w-full items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-white/[0.02] px-2.5 py-2 text-left transition-colors hover:bg-white/[0.05]"
          >
            <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-slate-400">
              <GitBranch className="h-3.5 w-3.5 shrink-0 text-violet-300/80" />
              <span className="font-mono">v{currentVersion}</span>
              {updateSummary?.commit && (
                <span className="font-mono text-[10px] text-slate-600">· {updateSummary.commit}</span>
              )}
            </span>
            {updateSummary?.updateAvailable ? (
              <span className="badge badge-warning">有新版本</span>
            ) : (
              <span className="text-[10.5px] text-slate-500">检查更新</span>
            )}
          </button>
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-2.5">
            <div className="flex items-center gap-2.5">
              <div
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[13px] font-semibold text-white shadow-[0_0_16px_-2px_rgba(139,92,246,0.55)]"
                style={{ backgroundImage: 'linear-gradient(135deg, #8b5cf6, #22d3ee)' }}
              >
                {(admin?.username ?? 'A').slice(0, 1).toUpperCase()}
              </div>
              <div className="min-w-0 flex-1 leading-tight">
                <div className="truncate text-[13px] font-medium text-slate-200">{admin?.username}</div>
                <div className="text-[11px] text-slate-500">管理员</div>
              </div>
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  className="btn btn-ghost btn-icon btn-sm"
                  title="修改密码"
                  aria-label="修改密码"
                  onClick={() => setPasswordOpen(true)}
                >
                  <LockKeyhole className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon btn-sm hover:text-rose-300"
                  title="退出登录"
                  aria-label="退出登录"
                  onClick={() => void handleLogout()}
                >
                  <LogOut className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </aside>

      {/* Main column */}
      <div className="flex min-h-screen flex-col lg:pl-[248px]">
        <header className="header-bar sticky top-0 z-30 flex h-14 items-center gap-3 border-b px-4 backdrop-blur-xl sm:px-6 lg:px-8">
          <button
            type="button"
            className="btn btn-ghost btn-icon -ml-2 lg:hidden"
            onClick={() => setMobileOpen(true)}
            aria-label="打开导航"
          >
            <Menu className="h-5 w-5" />
          </button>
          <div className="flex items-center gap-2 text-[13px]">
            <span className="hidden text-slate-500 sm:inline">控制台</span>
            <ChevronRight className="hidden h-3.5 w-3.5 text-slate-600 sm:inline" />
            <span className="font-medium text-slate-200">{current.label}</span>
          </div>
          <div className="ml-auto flex items-center gap-2.5">
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm relative"
              onClick={() => setUpdateOpen(true)}
              title="版本与更新"
              aria-label="版本与更新"
            >
              <GitBranch className="h-4 w-4" />
              {updateSummary?.updateAvailable && (
                <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-amber-400 shadow-[0_0_6px_#fbbf24]" />
              )}
            </button>
            <ThemeToggle />
            <span className="hidden items-center gap-2 rounded-full border border-emerald-400/20 bg-emerald-400/[0.06] px-3 py-1 text-[11px] font-medium text-emerald-300 shadow-[0_0_20px_-8px_rgba(16,185,129,0.5)] sm:inline-flex">
              <span className="live-dot glow-dot text-emerald-400" />
              网关运行中
            </span>
            <div className="hidden items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.025] py-1 pl-2.5 pr-1 md:flex">
              <code className="font-mono text-[11px] text-slate-400">{window.location.origin}/v1</code>
              <CopyButton text={`${window.location.origin}/v1`} />
            </div>
          </div>
        </header>

        <main className="flex-1 px-4 py-6 sm:px-6 lg:px-8 lg:py-7">
          <div className="mx-auto w-full max-w-[1320px] space-y-5">
            {admin?.usingDefaultPassword && (
              <div className="flex flex-col gap-3 rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-4 py-3 sm:flex-row sm:items-center">
                <div className="flex items-start gap-2.5 text-[13px] leading-relaxed text-amber-100/90">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
                  <span>
                    当前仍在使用默认密码{' '}
                    <code className="rounded bg-black/30 px-1.5 py-0.5 font-mono text-xs text-amber-200">
                      admin123
                    </code>
                    。如果服务可能被局域网中的其他设备访问，请立即修改。
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-sm shrink-0 border-amber-300/30 bg-amber-300/10 text-amber-100 hover:bg-amber-300/20 sm:ml-auto"
                  onClick={() => setPasswordOpen(true)}
                >
                  修改密码
                </button>
              </div>
            )}
            <div key={location.pathname} className="animate-fade-up space-y-5">
              <Outlet />
            </div>
          </div>
        </main>
      </div>

      <ChangePasswordModal open={passwordOpen} onClose={() => setPasswordOpen(false)} />
      <UpdateModal
        open={updateOpen}
        onClose={() => setUpdateOpen(false)}
        onStatusLoaded={handleUpdateStatus}
      />
    </div>
  );
}
