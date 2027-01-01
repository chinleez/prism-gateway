import { useState, type FormEvent } from 'react';
import { AlertCircle, ArrowRight, Boxes, ShieldCheck, Waypoints } from 'lucide-react';
import { adminApi, getErrorMessage } from '../api';
import { useAuth } from '../auth';
import { Field, LogoMark, PasswordInput, Spinner } from '../components/ui';
import PrismBeam from '../components/PrismBeam';
import { ThemeToggle } from '../theme';

const FEATURES = [
  {
    icon: Waypoints,
    title: '一个接口，多条上游',
    description: '同一个对外模型名可以绑定多家供应商的线路，按优先级、权重或轮询调度，失败时自动切换到下一条。',
  },
  {
    icon: Boxes,
    title: 'OpenAI 兼容，也懂 Claude',
    description: '支持 OpenAI 兼容与 Anthropic 原生上游，流式与非流式、工具调用和 Embeddings 都能统一调用。',
  },
  {
    icon: ShieldCheck,
    title: '本地优先，数据自持',
    description: '单进程 + SQLite，无外部依赖。上游密钥本地加密存储，API Key 只保存哈希，日志不记录对话内容。',
  },
];

export default function LoginPage() {
  const { setAdmin } = useAuth();
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const name = username.trim();
    if (!name || !password) {
      setError('请输入用户名和密码。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const user = await adminApi.login(name, password);
      setAdmin(user);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden px-4 py-10 sm:px-6">
      <div className="absolute right-4 top-4 z-20 sm:right-6 sm:top-6">
        <ThemeToggle />
      </div>
      <div className="bg-grid pointer-events-none absolute inset-0" aria-hidden="true" />
      <div
        className="pointer-events-none absolute -top-40 right-[-8%] h-[460px] w-[460px] rounded-full bg-violet-600/20 blur-[120px]"
        aria-hidden="true"
      />
      <div
        className="pointer-events-none absolute bottom-[-20%] left-[-8%] h-[400px] w-[400px] rounded-full bg-cyan-500/10 blur-[120px]"
        aria-hidden="true"
      />

      <div className="relative z-10 grid w-full max-w-5xl items-center gap-12 lg:grid-cols-[1.05fr_0.95fr]">
        <div className="hidden lg:block">
          <div className="flex items-center gap-3">
            <LogoMark className="h-10 w-10" />
            <div className="leading-tight">
              <div className="text-[17px] font-semibold tracking-tight text-[var(--text-strong)]">
                Prism <span className="font-normal text-slate-500">Gateway</span>
              </div>
              <div className="text-[10px] uppercase tracking-[0.22em] text-slate-600">local ai gateway</div>
            </div>
          </div>

          <h1 className="mt-9 text-[36px] font-semibold leading-[1.22] tracking-tight text-slate-50">
            一个入口，
            <br />
            聚合你的
            <span className="gradient-text-prism bg-clip-text text-transparent">所有模型订阅</span>
            。
          </h1>
          <p className="mt-4 max-w-md text-sm leading-relaxed text-slate-400">
            把分散在各家厂商的 AI 订阅收拢到同一个 OpenAI 风格接口后面。客户端只需要改一个 Base URL，剩下的路由、故障转移和密钥管理交给 Prism。
          </p>

          <div className="relative mt-5 max-w-[540px]">
            <PrismBeam />
            <div className="pointer-events-none absolute bottom-2 left-2 font-mono text-[10px] uppercase tracking-[0.28em] text-slate-600">
              one stream · every provider
            </div>
          </div>

          <ul className="mt-4 space-y-4">
            {FEATURES.map((feature) => (
              <li key={feature.title} className="flex items-start gap-3.5">
                <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-violet-400/20 bg-violet-500/10 text-violet-300">
                  <feature.icon className="h-4 w-4" />
                </div>
                <div>
                  <div className="text-[13.5px] font-medium text-slate-200">{feature.title}</div>
                  <p className="mt-1 max-w-md text-xs leading-relaxed text-slate-500">{feature.description}</p>
                </div>
              </li>
            ))}
          </ul>

          <div className="mt-10 flex items-center gap-2 text-[11px] text-slate-600">
            <span className="h-1 w-1 rounded-full bg-slate-600" />
            单进程 · SQLite 存储 · 无需 Docker / Redis / Postgres
          </div>
        </div>

        <div className="mx-auto w-full max-w-md justify-self-center lg:justify-self-end">
          <div className="mb-6 flex items-center gap-3 lg:hidden">
            <LogoMark className="h-10 w-10" />
            <div className="leading-tight">
              <div className="text-[17px] font-semibold tracking-tight text-[var(--text-strong)]">
                Prism <span className="font-normal text-slate-500">Gateway</span>
              </div>
              <div className="text-[10px] uppercase tracking-[0.22em] text-slate-600">local ai gateway</div>
            </div>
          </div>

          <div className="panel relative overflow-hidden p-7 sm:p-8">
            <div
              className="pointer-events-none absolute -right-24 -top-24 h-56 w-56 rounded-full bg-violet-500/15 blur-3xl"
              aria-hidden="true"
            />
            <div className="relative">
            <div className="mb-6">
              <h2 className="text-[19px] font-semibold tracking-tight text-slate-50">登录控制台</h2>
              <p className="mt-1.5 text-[13px] text-slate-500">使用管理员账号进入 Prism Gateway</p>
            </div>

            {error && (
              <div
                className="mb-5 flex items-start gap-2.5 rounded-xl border border-rose-400/25 bg-rose-500/[0.08] px-3.5 py-3 text-[13px] text-rose-200"
                role="alert"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
                <span className="leading-relaxed">{error}</span>
              </div>
            )}

            <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4" noValidate>
              <Field label="用户名">
                <input
                  className="input"
                  name="username"
                  autoComplete="username"
                  placeholder="admin"
                  value={username}
                  onChange={(event) => {
                    setUsername(event.target.value);
                    setError(null);
                  }}
                />
              </Field>
              <Field label="密码">
                <PasswordInput
                  value={password}
                  onChange={(value) => {
                    setPassword(value);
                    setError(null);
                  }}
                  placeholder="请输入管理员密码"
                  autoComplete="current-password"
                  autoFocus
                  name="password"
                />
              </Field>
              <button type="submit" className="btn btn-primary mt-2 h-10 w-full text-[13.5px]" disabled={busy}>
                {busy ? (
                  <>
                    <Spinner className="h-4 w-4" />
                    正在登录…
                  </>
                ) : (
                  <>
                    登录
                    <ArrowRight className="h-4 w-4" />
                  </>
                )}
              </button>
            </form>

            <div className="mt-6 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3.5 py-3 text-xs leading-relaxed text-slate-500">
              首次使用？默认账号为{' '}
              <code className="rounded bg-black/35 px-1.5 py-0.5 font-mono text-[11px] text-slate-300">admin</code>
              ，默认密码为{' '}
              <code className="rounded bg-black/35 px-1.5 py-0.5 font-mono text-[11px] text-slate-300">
                admin123
              </code>
              。登录后请尽快在左下角修改密码。
            </div>
            </div>
          </div>

          <p className="mt-5 text-center text-[11px] leading-relaxed text-slate-600">
            会话通过 HttpOnly Cookie 维持，仅保存在本机浏览器中。
          </p>
        </div>
      </div>
    </div>
  );
}
