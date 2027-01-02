import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  CheckCircle2,
  Download,
  FlaskConical,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  RotateCw,
  ShieldAlert,
  Pencil,
  Plus,
  Server,
  Trash2,
  XCircle,
} from 'lucide-react';
import { adminApi, getErrorMessage, getFieldErrors } from '../api';
import ImportModelsModal from '../components/ImportModelsModal';
import { useToast } from '../components/Toast';
import {
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  Field,
  Modal,
  PageHeader,
  ProviderTypeBadge,
  Spinner,
  Toggle,
  cn,
} from '../components/ui';
import { PROVIDER_TYPE_LABEL, formatCompact, formatHumanDuration, formatLatency, formatPercent, formatRelative, formatShortReset, formatTimeout } from '../format';
import { useNow } from '../hooks';
import type { DegradeKind, Provider, ProviderInput, ProviderTestResult, ProviderType } from '../types';

const DEGRADE_KIND_LABEL: Record<DegradeKind, string> = {
  auth: '鉴权异常',
  rate_limit: '触发限流',
  upstream: '上游异常',
  manual: '手动降级',
};

const RESERVED_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'accept',
  'content-type',
]);
const HEADER_NAME_RE = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;
const URL_RE = /^https?:\/\//i;

const TYPE_OPTIONS: Array<{ value: ProviderType; label: string; hint: string }> = [
  {
    value: 'openai',
    label: PROVIDER_TYPE_LABEL.openai,
    hint: '适用于 OpenAI、DeepSeek、OpenRouter、硅基流动等使用 /chat/completions 与 /embeddings 的服务。',
  },
  {
    value: 'anthropic',
    label: PROVIDER_TYPE_LABEL.anthropic,
    hint: '适用于 Claude Messages API（/v1/messages）。网关会自动把 OpenAI 格式请求转换为 Anthropic 格式。',
  },
];

function parseHeadersText(text: string): { value: Record<string, string> } | { error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { value: {} };
  const result: Record<string, string> = {};
  for (const [lineNo, rawLine] of trimmed.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line) continue;
    const index = line.indexOf(':');
    if (index <= 0) return { error: `第 ${lineNo + 1} 行格式不正确，应为「名称: 值」` };
    const key = line.slice(0, index).trim().toLowerCase();
    const value = line.slice(index + 1).trim();
    if (!HEADER_NAME_RE.test(key)) return { error: `第 ${lineNo + 1} 行的请求头名称不合法：${key || '(空)'}` };
    if (RESERVED_HEADERS.has(key)) return { error: `请求头 ${key} 由网关管理，无需额外配置` };
    if (value.length > 4000) return { error: `请求头 ${key} 的值最多 4000 个字符` };
    result[key] = value;
  }
  if (Object.keys(result).length > 30) return { error: '最多配置 30 个额外请求头' };
  return { value: result };
}

// ---------------------------------------------------------------------------
// Create / edit modal
// ---------------------------------------------------------------------------

function ProviderFormModal({
  open,
  provider,
  onClose,
  onSaved,
}: {
  open: boolean;
  provider: Provider | null;
  onClose: () => void;
  onSaved: (provider: Provider, openImport: boolean) => void;
}) {
  const { toast } = useToast();
  const [name, setName] = useState('');
  const [type, setType] = useState<ProviderType>('openai');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [headersText, setHeadersText] = useState('');
  const [clearHeaders, setClearHeaders] = useState(false);
  const [timeoutMs, setTimeoutMs] = useState('60000');
  const [enabled, setEnabled] = useState(true);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(provider?.name ?? '');
    setType(provider?.type ?? 'openai');
    setBaseUrl(provider?.baseUrl ?? '');
    setApiKey('');
    setClearApiKey(false);
    setHeadersText('');
    setClearHeaders(false);
    setTimeoutMs(String(provider?.timeoutMs ?? 60000));
    setEnabled(provider?.enabled ?? true);
    setFieldErrors({});
    setFormError(null);
    setBusy(false);
  }, [open, provider]);

  const editing = Boolean(provider);

  const submit = async (openImport: boolean) => {
    if (busy) return;
    const errors: Record<string, string> = {};
    const trimmedName = name.trim();
    const trimmedUrl = baseUrl.trim().replace(/\/+$/, '');
    if (!trimmedName) errors.name = '请输入名称';
    else if (trimmedName.length > 60) errors.name = '名称最多 60 个字符';
    if (!trimmedUrl) errors.baseUrl = '请输入 Base URL';
    else if (!URL_RE.test(trimmedUrl)) errors.baseUrl = '请输入以 http:// 或 https:// 开头的地址';
    else if (trimmedUrl.length > 500) errors.baseUrl = 'Base URL 最多 500 个字符';

    const timeoutNumber = Number(timeoutMs);
    if (!/^\d+$/.test(timeoutMs.trim()) || !Number.isInteger(timeoutNumber) || timeoutNumber < 1000 || timeoutNumber > 600000) {
      errors.timeoutMs = '超时时间需为 1000–600000 之间的整数（毫秒）';
    }

    let extraHeaders: Record<string, string> | undefined;
    if (!clearHeaders) {
      const parsed = parseHeadersText(headersText);
      if ('error' in parsed) errors.extraHeaders = parsed.error;
      else extraHeaders = parsed.value;
    }

    setFieldErrors(errors);
    setFormError(null);
    if (Object.keys(errors).length > 0) return;

    setBusy(true);
    try {
      const payload: ProviderInput = {
        name: trimmedName,
        type,
        baseUrl: trimmedUrl,
        timeoutMs: timeoutNumber,
        enabled,
      };

      if (!editing) {
        payload.apiKey = apiKey.trim();
        payload.extraHeaders = extraHeaders ?? {};
      } else {
        // undefined keeps the stored value, "" clears it, non-empty replaces it.
        if (clearApiKey) payload.apiKey = '';
        else if (apiKey.trim()) payload.apiKey = apiKey.trim();
        if (clearHeaders) payload.extraHeaders = {};
        else if (headersText.trim()) payload.extraHeaders = extraHeaders ?? {};
      }

      const saved = editing && provider ? await adminApi.updateProvider(provider.id, payload) : await adminApi.createProvider(payload);

      toast(editing ? `供应商「${trimmedName}」已更新` : `供应商「${trimmedName}」已创建`, 'success');
      onSaved(saved, openImport);
    } catch (error) {
      setFieldErrors(getFieldErrors(error));
      setFormError(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const typeHint = TYPE_OPTIONS.find((option) => option.value === type)?.hint;

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title={editing ? '编辑供应商' : '添加供应商'}
      size="lg"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void submit(false)}
            disabled={busy}
            title="只保存供应商，稍后手动配置模型"
          >
            {busy && <Spinner className="h-3.5 w-3.5" />}
            仅保存
          </button>
          <button type="submit" form="provider-form" className="btn btn-primary" disabled={busy}>
            {busy && <Spinner className="h-3.5 w-3.5" />}
            <Download className="h-3.5 w-3.5" />
            {editing ? '保存并拉取模型' : '添加并拉取模型'}
          </button>
        </>
      }
    >
      <form
        id="provider-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit(true);
        }}
        className="space-y-4"
        noValidate
      >
        {formError && (
          <div className="rounded-xl border border-rose-400/25 bg-rose-500/[0.08] px-3.5 py-2.5 text-xs leading-relaxed text-rose-200">
            {formError}
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="名称" required error={fieldErrors.name} hint="仅用于在管理台区分不同上游。">
            <input
              className={cn('input', fieldErrors.name && 'is-invalid')}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setFieldErrors({});
                setFormError(null);
              }}
              placeholder="例如 OpenAI 官方 / 硅基流动"
              maxLength={60}
              autoFocus
              autoComplete="off"
            />
          </Field>
          <Field label="超时时间（毫秒）" required error={fieldErrors.timeoutMs} hint="1000–600000，默认 60000。流式请求按空闲超时计算。">
            <input
              className={cn('input input-mono', fieldErrors.timeoutMs && 'is-invalid')}
              value={timeoutMs}
              onChange={(event) => {
                setTimeoutMs(event.target.value);
                setFieldErrors({});
              }}
              inputMode="numeric"
              placeholder="60000"
            />
          </Field>
        </div>

        <Field label="接口类型" required>
          <div className="grid gap-2.5 sm:grid-cols-2">
            {TYPE_OPTIONS.map((option) => (
              <button
                type="button"
                key={option.value}
                onClick={() => setType(option.value)}
                className={cn(
                  'flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors',
                  type === option.value
                    ? 'border-violet-400/45 bg-violet-500/[0.08]'
                    : 'border-white/[0.08] bg-white/[0.02] hover:border-white/[0.16]',
                )}
              >
                <span
                  className={cn(
                    'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
                    type === option.value ? 'border-violet-300' : 'border-slate-600',
                  )}
                >
                  {type === option.value && <span className="h-2 w-2 rounded-full bg-violet-300" />}
                </span>
                <span className="text-[13px] font-medium text-slate-100">{option.label}</span>
              </button>
            ))}
          </div>
          {typeHint && <p className="hint mt-2">{typeHint}</p>}
        </Field>

        <Field
          label="Base URL"
          required
          error={fieldErrors.baseUrl}
          hint={
            type === 'anthropic'
              ? 'Anthropic 官方为 https://api.anthropic.com（不带 /v1）；网关会自动拼接 /v1/messages 与 /v1/models。'
              : 'OpenAI 官方为 https://api.openai.com/v1。网关会在此基础上拼接 /chat/completions、/embeddings 等路径。'
          }
        >
          <input
            className={cn('input input-mono', fieldErrors.baseUrl && 'is-invalid')}
            value={baseUrl}
            onChange={(event) => {
              setBaseUrl(event.target.value);
              setFieldErrors({});
              setFormError(null);
            }}
            placeholder={type === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>

        <Field
          label="API Key"
          error={fieldErrors.apiKey}
          hint={
            editing
              ? provider?.apiKeySet
                ? `当前已保存（${provider.apiKeyHint ?? '已隐藏'}）。留空表示保持不变，输入新值会替换旧密钥。`
                : '当前未配置 API Key。填写后保存在本地数据库。'
              : '可选：某些本地模型服务（如 Ollama）不需要密钥。保存后在列表中只显示尾号提示。'
          }
        >
          <input
            className={cn('input input-mono', fieldErrors.apiKey && 'is-invalid', clearApiKey && 'opacity-50')}
            type="password"
            value={apiKey}
            onChange={(event) => {
              setApiKey(event.target.value);
              if (event.target.value) setClearApiKey(false);
              setFieldErrors({});
              setFormError(null);
            }}
            disabled={clearApiKey}
            placeholder={editing ? (provider?.apiKeySet ? '留空保持不变，输入新密钥替换' : '输入 API Key（可选）') : 'sk-...'}
            autoComplete="new-password"
            spellCheck={false}
          />
          {editing && provider?.apiKeySet && (
            <label className="mt-2 flex cursor-pointer items-center gap-2 text-xs text-slate-400">
              <input
                type="checkbox"
                className="checkbox"
                checked={clearApiKey}
                onChange={(event) => {
                  setClearApiKey(event.target.checked);
                  if (event.target.checked) setApiKey('');
                }}
              />
              清除已保存的 API Key
            </label>
          )}
        </Field>

        <Field
          label="额外请求头"
          error={fieldErrors.extraHeaders}
          hint={
            editing
              ? provider && provider.extraHeaderNames.length > 0
                ? `当前已配置：${provider.extraHeaderNames.join('、')}。留空保持不变；填写后会整体替换；勾选清除可移除全部。`
                : '每行一个，格式为「名称: 值」。可填写如 HTTP-Referer、X-Title 等上游要求的自定义请求头。'
              : '可选，每行一个，格式为「名称: 值」。可填写如 HTTP-Referer、X-Title 等上游要求的自定义请求头。'
          }
        >
          <textarea
            className={cn('textarea input-mono', fieldErrors.extraHeaders && 'is-invalid', clearHeaders && 'opacity-50')}
            rows={3}
            value={headersText}
            onChange={(event) => {
              setHeadersText(event.target.value);
              if (event.target.value.trim()) setClearHeaders(false);
              setFieldErrors({});
              setFormError(null);
            }}
            disabled={clearHeaders}
            placeholder={'HTTP-Referer: https://example.com\nX-Title: Prism Gateway'}
            spellCheck={false}
          />
          {editing && provider && provider.extraHeaderNames.length > 0 && (
            <label className="mt-2 flex cursor-pointer items-center gap-2 text-xs text-slate-400">
              <input
                type="checkbox"
                className="checkbox"
                checked={clearHeaders}
                onChange={(event) => {
                  setClearHeaders(event.target.checked);
                  if (event.target.checked) setHeadersText('');
                }}
              />
              清除已保存的额外请求头
            </label>
          )}
        </Field>

        <div className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-3">
          <div>
            <div className="text-[13px] font-medium text-slate-200">启用此供应商</div>
            <p className="mt-0.5 text-xs text-slate-500">停用后其下所有线路都不会参与路由。</p>
          </div>
          <Toggle checked={enabled} onChange={setEnabled} label="启用供应商" />
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

interface TestState {
  loading?: boolean;
  result?: ProviderTestResult;
  error?: string;
}

export default function ProvidersPage() {
  const { toast } = useToast();
  const navigate = useNavigate();
  const [importProvider, setImportProvider] = useState<Provider | null>(null);
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [modal, setModal] = useState<{ open: boolean; provider: Provider | null }>({ open: false, provider: null });
  const [deleteTarget, setDeleteTarget] = useState<Provider | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [testState, setTestState] = useState<Record<string, TestState>>({});
  const [probeBusyId, setProbeBusyId] = useState<string | null>(null);
  const [probeFeedback, setProbeFeedback] = useState<
    Record<string, { ok: boolean; message: string; httpStatus: number | null }>
  >({});
  const [recoverBusyId, setRecoverBusyId] = useState<string | null>(null);

  const hasDegraded = Boolean(providers?.some((provider) => provider.degradation.degraded));
  const now = useNow(hasDegraded, 1000);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        setProviders(await adminApi.listProviders());
      } catch (err) {
        if (!silent) setError(getErrorMessage(err));
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  const manualRefresh = async () => {
    setRefreshing(true);
    await load(true);
    setRefreshing(false);
  };

  useEffect(() => {
    void load();
  }, [load]);

  // Poll quietly so background probe results / auto-recovery show up without user interaction.
  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, hasDegraded ? 3_000 : 10_000);
    return () => window.clearInterval(id);
  }, [hasDegraded, load]);

  const handleToggle = async (provider: Provider, next: boolean) => {
    setTogglingId(provider.id);
    try {
      await adminApi.updateProvider(provider.id, { enabled: next });
      toast(next ? `已启用「${provider.name}」` : `已停用「${provider.name}」`, 'success');
      await load(true);
    } catch (err) {
      toast(getErrorMessage(err), 'error');
    } finally {
      setTogglingId(null);
    }
  };

  const handleTest = async (provider: Provider) => {
    setTestState((prev) => ({ ...prev, [provider.id]: { loading: true } }));
    try {
      const result = await adminApi.testProvider(provider.id);
      setTestState((prev) => ({ ...prev, [provider.id]: { result } }));
    } catch (err) {
      setTestState((prev) => ({ ...prev, [provider.id]: { error: getErrorMessage(err) } }));
    }
  };

  const handleProbe = async (provider: Provider) => {
    setProbeBusyId(provider.id);
    try {
      const result = await adminApi.probeProvider(provider.id);
      setProbeFeedback((prev) => ({
        ...prev,
        [provider.id]: { ok: result.ok, message: result.message, httpStatus: result.httpStatus },
      }));
      toast(
        result.ok ? `探活通过，「${provider.name}」已恢复调度` : `探活未通过，「${provider.name}」继续保持降级保护`,
        result.ok ? 'success' : 'info',
      );
      await load(true);
    } catch (err) {
      toast(getErrorMessage(err), 'error');
    } finally {
      setProbeBusyId(null);
    }
  };

  const handleRecover = async (provider: Provider) => {
    setRecoverBusyId(provider.id);
    try {
      await adminApi.recoverProvider(provider.id);
      toast(`已手动恢复「${provider.name}」的调度`, 'success');
      await load(true);
    } catch (err) {
      toast(getErrorMessage(err), 'error');
    } finally {
      setRecoverBusyId(null);
    }
  };

  const handleDegrade = async (provider: Provider) => {
    setRecoverBusyId(provider.id);
    try {
      await adminApi.degradeProvider(provider.id);
      toast(`已手动降级「${provider.name}」，后台将持续探活并在恢复后自动提回`, 'info');
      await load(true);
    } catch (err) {
      toast(getErrorMessage(err), 'error');
    } finally {
      setRecoverBusyId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await adminApi.deleteProvider(deleteTarget.id);
      toast(`供应商「${deleteTarget.name}」已删除`, 'success');
      setDeleteTarget(null);
      await load(true);
    } catch (err) {
      toast(getErrorMessage(err), 'error');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="供应商"
        eyebrow="Upstream Providers"
        actions={
          <>
            <button
              type="button"
              className="btn btn-secondary btn-icon"
              onClick={() => void manualRefresh()}
              disabled={refreshing || loading}
              title="刷新"
              aria-label="刷新"
            >
              <RefreshCw className={cn('h-4 w-4', refreshing && 'animate-spin-slow')} />
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setModal({ open: true, provider: null })}>
              <Plus className="h-4 w-4" />
              添加供应商
            </button>
          </>
        }
      />

      {error && !providers && <ErrorBanner message={error} onRetry={() => void load()} />}

      {loading && !providers ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="skeleton h-[248px] w-full rounded-2xl" />
          <div className="skeleton h-[248px] w-full rounded-2xl" />
        </div>
      ) : !providers ? null : providers.length === 0 ? (
        <div className="panel">
          <EmptyState
            icon={<Server className="h-5 w-5" />}
            title="还没有供应商"
            action={
              <button type="button" className="btn btn-primary" onClick={() => setModal({ open: true, provider: null })}>
                <Plus className="h-4 w-4" />
                添加第一个供应商
              </button>
            }
          />
        </div>
      ) : (
        <>
          {error && <ErrorBanner message={error} onRetry={() => void manualRefresh()} />}
          <div className="grid gap-4 lg:grid-cols-2">
            {providers.map((provider) => {
              const cooling = provider.health.cooldownRoutes > 0;
              const test = testState[provider.id];
              const deg = provider.degradation;
              const degraded = deg.degraded;
              const nextProbeMs = deg.nextProbeAt ? new Date(deg.nextProbeAt).getTime() : null;
              const secondsLeft =
                nextProbeMs !== null ? Math.max(0, Math.ceil((nextProbeMs - now) / 1000)) : null;
              const probingNow = nextProbeMs !== null && nextProbeMs <= now;
              const feedback = probeFeedback[provider.id];
              return (
                <article
                  key={provider.id}
                  className={cn(
                    'panel panel-hover spotlight flex flex-col overflow-hidden',
                    degraded && 'border-rose-400/30 shadow-[0_0_46px_-26px_rgba(244,63,94,0.65)]',
                    !provider.enabled && 'opacity-75',
                  )}
                >
                  <div className="flex items-start justify-between gap-3 p-5 pb-4">
                    <div className="flex min-w-0 items-start gap-3">
                      <div
                        className={cn(
                          'flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border',
                          provider.type === 'anthropic'
                            ? 'border-orange-400/20 bg-orange-500/10 text-orange-300'
                            : 'border-sky-400/20 bg-sky-500/10 text-sky-300',
                        )}
                      >
                        <Server className="h-[18px] w-[18px]" />
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="truncate text-[15px] font-semibold text-slate-50" title={provider.name}>
                            {provider.name}
                          </h2>
                          <ProviderTypeBadge type={provider.type} />
                          {!provider.enabled && <span className="badge badge-neutral">已停用</span>}
                          {degraded && (
                            <span className="badge badge-danger">
                              <span className="live-dot glow-dot text-rose-400" />
                              降级保护中
                            </span>
                          )}
                        </div>
                        <p className="mt-1 truncate font-mono text-[11.5px] text-slate-500" title={provider.baseUrl}>
                          {provider.baseUrl}
                        </p>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="text-[11px] text-slate-500">{provider.enabled ? '已启用' : '已停用'}</span>
                      <Toggle
                        checked={provider.enabled}
                        onChange={(next) => void handleToggle(provider, next)}
                        disabled={togglingId === provider.id}
                        label={provider.enabled ? '停用供应商' : '启用供应商'}
                        size="sm"
                      />
                    </div>
                  </div>

                  <div className="mx-5 grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-white/[0.06] bg-white/[0.05] sm:grid-cols-4">
                    <div className="inset-cell px-3 py-2.5">
                      <div className="text-[10.5px] uppercase tracking-wider text-slate-600">API Key</div>
                      <div className="mt-0.5 truncate font-mono text-[11.5px] text-slate-300" title={provider.apiKeyHint ?? undefined}>
                        {provider.apiKeySet ? (provider.apiKeyHint ?? '已保存') : '未配置'}
                      </div>
                    </div>
                    <div className="inset-cell px-3 py-2.5">
                      <div className="text-[10.5px] uppercase tracking-wider text-slate-600">超时</div>
                      <div className="mt-0.5 font-mono text-[11.5px] text-slate-300">{formatTimeout(provider.timeoutMs)}</div>
                    </div>
                    <div className="inset-cell px-3 py-2.5">
                      <div className="text-[10.5px] uppercase tracking-wider text-slate-600">线路</div>
                      <div className="mt-0.5 font-mono text-[11.5px] text-slate-300">{provider.routeCount} 条</div>
                    </div>
                    <div className="inset-cell px-3 py-2.5">
                      <div className="text-[10.5px] uppercase tracking-wider text-slate-600">健康</div>
                      <div className="mt-0.5 text-[11.5px]">
                        {degraded ? (
                          <span className="font-medium text-rose-300">已隔离降级</span>
                        ) : !provider.enabled ? (
                          <span className="text-slate-500">已停用</span>
                        ) : cooling ? (
                          <span className="text-amber-300">{provider.health.cooldownRoutes} 条冷却</span>
                        ) : provider.routeCount === 0 ? (
                          <span className="text-slate-400">未使用</span>
                        ) : (
                          <span className="text-emerald-300">正常</span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="mx-5 mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border border-cyan-400/15 bg-cyan-400/[0.04] px-3 py-2 text-xs">
                    <span className="text-slate-400">24h 输出 TPS</span>
                    {provider.tps24h !== null ? (
                      <span className="font-mono text-[14px] font-semibold tabular-nums text-cyan-200">
                        {provider.tps24h.toFixed(1)}
                        <span className="ml-1 font-sans text-[10px] font-normal text-cyan-300/70">tok/s</span>
                      </span>
                    ) : (
                      <span className="text-slate-500">—（暂无样本）</span>
                    )}
                    <span className="ml-auto text-[11px] text-slate-500">
                      {provider.avgTtftMs24h !== null && `首字 ${formatLatency(provider.avgTtftMs24h)} · `}样本 {provider.tpsSamples24h} 次
                    </span>
                  </div>

                  {(provider.cacheHitRate24h !== null || provider.cachedTokens24h > 0) && (
                    <div
                      className="mx-5 mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-teal-400/15 bg-teal-400/[0.04] px-3 py-1.5 text-[11.5px]"
                      title="缓存命中率 = 命中缓存的输入 Token ÷ 上报了缓存数据的请求总输入 Token"
                    >
                      <span className="text-slate-400">24h 缓存命中率</span>
                      <span className="font-mono text-[13px] font-semibold tabular-nums text-teal-300">
                        {formatPercent(provider.cacheHitRate24h)}
                      </span>
                      <span className="ml-auto text-[11px] text-slate-500">
                        命中 {formatCompact(provider.cachedTokens24h)} · 写入 {formatCompact(provider.cacheWriteTokens24h)} tok
                      </span>
                    </div>
                  )}

                  {provider.rateLimits && (provider.rateLimits.fiveHour || provider.rateLimits.sevenDay) && (
                    <div className="mx-5 mt-2 space-y-2 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5 text-[11px]">
                      {([
                        ['5h 窗口额度', provider.rateLimits.fiveHour],
                        ['7天周额度', provider.rateLimits.sevenDay],
                      ] as const).map(([label, stat]) =>
                        stat ? (
                          <div key={label}>
                            <div className="flex items-center justify-between text-slate-400">
                              <span>{label}</span>
                              <span
                                className={cn(
                                  'font-mono font-semibold tabular-nums',
                                  stat.usedPercent >= 95 ? 'text-rose-300' : stat.usedPercent >= 70 ? 'text-amber-300' : 'text-emerald-300',
                                )}
                              >
                                {Math.round(stat.usedPercent)}%
                              </span>
                            </div>
                            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-white/[0.07]">
                              <div
                                className={cn(
                                  'h-full rounded-full',
                                  stat.usedPercent >= 95 ? 'bg-rose-400' : stat.usedPercent >= 70 ? 'bg-amber-400' : 'bg-emerald-400',
                                )}
                                style={{ width: `${Math.min(100, Math.max(3, stat.usedPercent))}%` }}
                              />
                            </div>
                            <div className="mt-0.5 text-[10px] text-slate-500">
                              {stat.resetAt ? `${formatShortReset(stat.resetAt)} 重置` : '上游未报重置时间'}
                            </div>
                          </div>
                        ) : null,
                      )}
                    </div>
                  )}

                  {provider.extraHeaderNames.length > 0 && (
                    <div className="mt-3 flex flex-wrap items-center gap-1.5 px-5">
                      <span className="text-[11px] text-slate-600">额外请求头</span>
                      {provider.extraHeaderNames.map((headerName) => (
                        <span key={headerName} className="badge badge-neutral font-mono">
                          {headerName}
                        </span>
                      ))}
                    </div>
                  )}

                  {degraded && (
                    <div className="mx-5 mt-3 rounded-xl border border-rose-400/20 bg-rose-500/[0.06] p-3.5">
                      <div className="flex items-center justify-between gap-2 text-xs font-medium text-rose-200">
                        <span className="flex items-center gap-1.5">
                          <ShieldAlert className="h-3.5 w-3.5 text-rose-300" />
                          已降级 · 暂停向其所有线路调度
                        </span>
                        {deg.quotaWindow ? (
                          <span className="badge badge-danger">{deg.quotaWindow === '5h' ? '5h 窗口已满' : '7天限额已满'}</span>
                        ) : deg.kind ? (
                          <span className="badge badge-danger">{DEGRADE_KIND_LABEL[deg.kind]}</span>
                        ) : null}
                      </div>
                      {deg.reason && (
                        <p className="mt-1.5 break-words text-[11.5px] leading-relaxed text-rose-100/70" title={deg.reason}>
                          {deg.reason}
                        </p>
                      )}
                      <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-rose-400/15 pt-2 text-[11px] text-rose-200/80">
                        <span>
                          未恢复探活：<strong className="tabular-nums text-rose-100">{deg.probeFailures}</strong> 次
                        </span>
                        <span>
                          下次检测：
                          {probingNow || secondsLeft === null || secondsLeft === 0 ? (
                            <strong className="text-cyan-200">即将 / 正在检测…</strong>
                          ) : (
                            <strong className="tabular-nums text-rose-100">
                              {formatHumanDuration(secondsLeft * 1000)}后
                            </strong>
                          )}
                        </span>
                        {deg.quotaWindow ? (
                          <span className="text-rose-200/85">
                            {deg.quotaResetAt ? `预计 ${formatShortReset(deg.quotaResetAt)} 重置` : '按窗口额度恢复探活'}
                          </span>
                        ) : deg.intervalMs !== null ? (
                          <span className="text-rose-200/60">间隔 {formatHumanDuration(deg.intervalMs)}</span>
                        ) : null}
                      </div>
                      {deg.lastProbeResult && (
                        <p className="mt-1.5 break-words text-[11px] leading-relaxed text-slate-400" title={deg.lastProbeResult}>
                          上次探活：{deg.lastProbeResult}
                        </p>
                      )}
                      {feedback && (
                        <p
                          className={cn(
                            'mt-2 break-words text-[11px] font-medium',
                            feedback.ok ? 'text-emerald-300' : 'text-amber-200/90',
                          )}
                        >
                          手动探活：{feedback.message}
                        </p>
                      )}
                    </div>
                  )}

                  {test && !test.loading && (
                    <div className="mt-3 px-5">
                      {test.error ? (
                        <div className="flex items-start gap-2 rounded-xl border border-rose-400/25 bg-rose-500/[0.07] px-3 py-2.5 text-xs leading-relaxed text-rose-200">
                          <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-300" />
                          {test.error}
                        </div>
                      ) : test.result ? (
                        <div
                          className={cn(
                            'flex items-start gap-2 rounded-xl border px-3 py-2.5 text-xs leading-relaxed',
                            test.result.ok
                              ? 'border-emerald-400/25 bg-emerald-400/[0.06] text-emerald-200'
                              : 'border-rose-400/25 bg-rose-500/[0.07] text-rose-200',
                          )}
                        >
                          {test.result.ok ? (
                            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-300" />
                          ) : (
                            <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-300" />
                          )}
                          <span className="min-w-0 break-words">
                            连接{test.result.ok ? '成功' : '失败'} · {formatLatency(test.result.latencyMs)}
                            {test.result.httpStatus !== null && ` · HTTP ${test.result.httpStatus}`}
                            {test.result.ok && test.result.modelCount !== undefined && ` · 发现 ${test.result.modelCount} 个模型`}
                            {test.result.message && ` · ${test.result.message}`}
                          </span>
                        </div>
                      ) : null}
                    </div>
                  )}

                  <div className="mt-auto flex flex-wrap items-center gap-1.5 px-5 pb-5 pt-4">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void handleTest(provider)}
                      disabled={test?.loading}
                    >
                      {test?.loading ? <Spinner className="h-3.5 w-3.5" /> : <FlaskConical className="h-3.5 w-3.5" />}
                      {test?.loading ? '测试中…' : '测试连接'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setImportProvider(provider)}
                      title="从该供应商拉取模型列表，多选后批量创建模型与线路"
                    >
                      <Download className="h-3.5 w-3.5" />
                      导入模型
                    </button>
                    {degraded ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => void handleProbe(provider)}
                          disabled={probeBusyId === provider.id}
                        >
                          {probeBusyId === provider.id ? (
                            <Spinner className="h-3.5 w-3.5" />
                          ) : (
                            <RotateCw className="h-3.5 w-3.5" />
                          )}
                          {probeBusyId === provider.id ? '探活中…' : '立即检测恢复'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => void handleRecover(provider)}
                          disabled={recoverBusyId === provider.id}
                          title="跳过探活，立即恢复该账号调度"
                        >
                          <PlayCircle className="h-3.5 w-3.5" />
                          恢复调度
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm text-slate-400"
                        onClick={() => void handleDegrade(provider)}
                        disabled={recoverBusyId === provider.id}
                        title="手动隔离该账号：降级期间不调度业务流量，后台循环探活并在恢复后自动提回"
                      >
                        <PauseCircle className="h-3.5 w-3.5" />
                        手动降级
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setModal({ open: true, provider })}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      编辑
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm ml-auto text-rose-400/80 hover:bg-rose-500/10 hover:text-rose-300"
                      onClick={() => setDeleteTarget(provider)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      删除
                    </button>
                    <span className="w-full text-[11px] text-slate-600">
                      更新于 {formatRelative(provider.updatedAt)}
                      {deg.recoveryCount > 0 && ` · 累计自动/手动恢复 ${deg.recoveryCount} 次`}
                    </span>
                  </div>
                </article>
              );
            })}
          </div>
        </>
      )}

      <ProviderFormModal
        open={modal.open}
        provider={modal.provider}
        onClose={() => setModal({ open: false, provider: null })}
        onSaved={(saved, shouldImport) => {
          setModal({ open: false, provider: null });
          void load(true);
          if (shouldImport) setImportProvider(saved);
        }}
      />

      <ImportModelsModal
        provider={importProvider}
        onClose={() => setImportProvider(null)}
        onDone={() => {
          void load(true);
        }}
        onGoToModels={() => {
          setImportProvider(null);
          navigate('/models');
        }}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="删除供应商？"
        message={
          deleteTarget ? (
            deleteTarget.routeCount > 0 ? (
              <>
                供应商「{deleteTarget.name}」仍被 <strong className="text-slate-100">{deleteTarget.routeCount} 条线路</strong>{' '}
                引用。删除供应商会同时移除这些线路，使用它们的模型可能变得不可用。此操作不可恢复。
              </>
            ) : (
              <>将删除供应商「{deleteTarget.name}」。此操作不可恢复。</>
            )
          ) : (
            ''
          )
        }
        busy={deleting}
        onConfirm={() => void confirmDelete()}
        onClose={() => {
          if (!deleting) setDeleteTarget(null);
        }}
      />
    </div>
  );
}
