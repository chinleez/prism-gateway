import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  Boxes,
  Coins,
  Layers,
  Download,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { adminApi, getErrorMessage, getFieldErrors } from '../api';
import { useToast } from '../components/Toast';
import MergeModelsModal from '../components/MergeModelsModal';
import PricingModal from '../components/PricingModal';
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
import {
  PROVIDER_TYPE_LABEL,
  STRATEGY_HINT,
  STRATEGY_LABEL,
  BALANCE_MODE_LABEL,
  formatUnitPrice,
  formatNumber,
  formatRelative,
  formatTimeout,
} from '../format';
import { useNow } from '../hooks';
import type { BalanceMode, Model, ModelInput, OpenRouterPriceStatus, Provider, Route, RouteInput, RoutingStrategy, RouteHealth } from '../types';

const MODEL_NAME_RE = /^[A-Za-z0-9@][A-Za-z0-9._:/@-]*$/;
const STRATEGIES: RoutingStrategy[] = ['priority', 'weighted', 'round_robin'];

// ---------------------------------------------------------------------------
// Health badge
// ---------------------------------------------------------------------------

function RouteHealthBadge({ health, now }: { health: RouteHealth; now: number }) {
  const until = health.openUntil ? new Date(health.openUntil).getTime() : 0;
  const cooling = health.status === 'cooldown' && until > now;
  if (cooling) {
    const seconds = Math.max(0, Math.ceil((until - now) / 1000));
    return (
      <div title={health.lastError ?? undefined}>
        <span className="badge badge-warning">
          <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
          冷却中 · {seconds}s
        </span>
        {health.lastError && (
          <p className="mt-1 max-w-[220px] truncate text-[11px] text-slate-500" title={health.lastError}>
            {health.lastError}
          </p>
        )}
      </div>
    );
  }
  if (health.status === 'degraded' && health.failures > 0 && until <= now) {
    return (
      <div title={health.lastError ?? undefined}>
        <span className="badge badge-warning">降级 · 连续失败 {health.failures} 次</span>
        {health.lastError && (
          <p className="mt-1 max-w-[220px] truncate text-[11px] text-slate-500" title={health.lastError}>
            {health.lastError}
          </p>
        )}
      </div>
    );
  }
  if (health.status === 'degraded' && health.failures > 0) {
    return (
      <div title={health.lastError ?? undefined}>
        <span className="badge badge-warning">降级 · 失败 {health.failures} 次</span>
        {health.lastError && (
          <p className="mt-1 max-w-[220px] truncate text-[11px] text-slate-500" title={health.lastError}>
            {health.lastError}
          </p>
        )}
      </div>
    );
  }
  return (
    <span className="badge badge-success">
      <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
      正常
    </span>
  );
}

// ---------------------------------------------------------------------------
// Model create / edit modal
// ---------------------------------------------------------------------------

function ModelFormModal({
  open,
  model,
  onClose,
  onSaved,
}: {
  open: boolean;
  model: Model | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { toast } = useToast();
  const [name, setName] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [description, setDescription] = useState('');
  const [strategy, setStrategy] = useState<RoutingStrategy>('priority');
  const [enabled, setEnabled] = useState(true);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(model?.name ?? '');
    setDisplayName(model?.displayName ?? '');
    setDescription(model?.description ?? '');
    setStrategy(model?.strategy ?? 'priority');
    setEnabled(model?.enabled ?? true);
    setFieldErrors({});
    setFormError(null);
    setBusy(false);
  }, [open, model]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const errors: Record<string, string> = {};
    const trimmedName = name.trim();
    if (!trimmedName) errors.name = '请输入模型名称';
    else if (!MODEL_NAME_RE.test(trimmedName)) {
      errors.name = '只能包含字母、数字及 . _ : / @ -，且不能包含空格';
    }
    if (displayName.trim().length > 80) errors.displayName = '显示名称最多 80 个字符';
    if (description.trim().length > 300) errors.description = '描述最多 300 个字符';
    setFieldErrors(errors);
    setFormError(null);
    if (Object.keys(errors).length > 0) return;

    setBusy(true);
    try {
      const payload: ModelInput = {
        name: trimmedName,
        displayName: displayName.trim(),
        description: description.trim(),
        strategy,
        enabled,
      };
      if (model) await adminApi.updateModel(model.id, payload);
      else await adminApi.createModel(payload);
      toast(model ? `模型「${trimmedName}」已更新` : `模型「${trimmedName}」已创建`, 'success');
      onSaved();
    } catch (error) {
      setFieldErrors(getFieldErrors(error));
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
      title={model ? '编辑模型' : '新建模型'}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" form="model-form" className="btn btn-primary" disabled={busy}>
            {busy && <Spinner className="h-3.5 w-3.5" />}
            {model ? '保存修改' : '创建模型'}
          </button>
        </>
      }
    >
      <form id="model-form" onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
        {formError && (
          <div className="rounded-xl border border-rose-400/25 bg-rose-500/[0.08] px-3.5 py-2.5 text-xs leading-relaxed text-rose-200">
            {formError}
          </div>
        )}
        <Field
          label="模型名称"
          required
          error={fieldErrors.name}
          hint="客户端调用时使用的 model 字段，例如 gpt-4o、claude-sonnet 或 my-fast-model。"
        >
          <input
            className={cn('input input-mono', fieldErrors.name && 'is-invalid')}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setFieldErrors({});
              setFormError(null);
            }}
            placeholder="例如 gpt-4o"
            autoComplete="off"
            spellCheck={false}
            autoFocus
          />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="显示名称" error={fieldErrors.displayName} hint="可选，仅用于管理台展示。">
            <input
              className={cn('input', fieldErrors.displayName && 'is-invalid')}
              value={displayName}
              onChange={(event) => {
                setDisplayName(event.target.value);
                setFieldErrors({});
              }}
              placeholder="例如 GPT-4o 主力"
              maxLength={80}
            />
          </Field>
          <Field label="描述" error={fieldErrors.description} hint="可选，记录用途或备注。">
            <input
              className={cn('input', fieldErrors.description && 'is-invalid')}
              value={description}
              onChange={(event) => {
                setDescription(event.target.value);
                setFieldErrors({});
              }}
              placeholder="例如 日常对话与代码生成"
              maxLength={300}
            />
          </Field>
        </div>

        <Field label="路由策略" required>
          <div className="space-y-2">
            {STRATEGIES.map((option) => (
              <button
                type="button"
                key={option}
                onClick={() => setStrategy(option)}
                className={cn(
                  'flex w-full items-start gap-3 rounded-xl border p-3 text-left transition-colors',
                  strategy === option
                    ? 'border-violet-400/45 bg-violet-500/[0.08]'
                    : 'border-white/[0.08] bg-white/[0.02] hover:border-white/[0.16]',
                )}
              >
                <span
                  className={cn(
                    'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
                    strategy === option ? 'border-violet-300' : 'border-slate-600',
                  )}
                >
                  {strategy === option && <span className="h-2 w-2 rounded-full bg-violet-300" />}
                </span>
                <span className="min-w-0">
                  <span className="flex items-center gap-2 text-[13px] font-medium text-slate-100">
                    {STRATEGY_LABEL[option]}
                    {option === 'priority' && <span className="badge badge-neutral">推荐</span>}
                  </span>
                  <span className="mt-0.5 block text-xs leading-relaxed text-slate-500">
                    {STRATEGY_HINT[option]}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </Field>

        <div className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-3">
          <div>
            <div className="text-[13px] font-medium text-slate-200">启用此模型</div>
            <p className="mt-0.5 text-xs text-slate-500">停用后不会出现在 /v1/models 中，网关也会拒绝调用。</p>
          </div>
          <Toggle checked={enabled} onChange={setEnabled} label="启用模型" />
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Route create / edit modal
// ---------------------------------------------------------------------------

function RouteFormModal({
  open,
  model,
  route,
  providers,
  allModels,
  onClose,
  onSaved,
}: {
  open: boolean;
  model: Model | null;
  route: Route | null;
  providers: Provider[];
  allModels: Model[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { toast } = useToast();
  const [targetModelId, setTargetModelId] = useState('');
  const [providerId, setProviderId] = useState('');
  const providersRef = useRef(providers);
  providersRef.current = providers;
  const [upstreamModel, setUpstreamModel] = useState('');
  const [priority, setPriority] = useState('1');
  const [weight, setWeight] = useState('1');
  const [concurrencyLimit, setConcurrencyLimit] = useState('0');
  const [upstreamFormat, setUpstreamFormat] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [remoteModels, setRemoteModels] = useState<string[]>([]);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteLoadedFor, setRemoteLoadedFor] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTargetModelId(route?.modelId ?? model?.id ?? '');
    const providerList = providersRef.current;
    setProviderId(route?.providerId ?? providerList.find((p) => p.enabled)?.id ?? providerList[0]?.id ?? '');
    setUpstreamModel(route?.upstreamModel ?? '');
    setPriority(String(route?.priority ?? 1));
    setWeight(String(route?.weight ?? 1));
    setConcurrencyLimit(String(route?.concurrencyLimit ?? 0));
    setUpstreamFormat(route?.upstreamFormat ?? '');
    setEnabled(route?.enabled ?? true);
    setRemoteModels([]);
    setRemoteLoading(false);
    setRemoteError(null);
    setRemoteLoadedFor(null);
    setFieldErrors({});
    setFormError(null);
    setBusy(false);
  }, [open, route, model]);

  const handleProviderChange = (nextId: string) => {
    setProviderId(nextId);
    setRemoteModels([]);
    setRemoteError(null);
    setRemoteLoadedFor(null);
    setFieldErrors({});
  };

  const fetchRemoteModels = async () => {
    if (!providerId) {
      setRemoteError('请先选择供应商。');
      return;
    }
    setRemoteLoading(true);
    setRemoteError(null);
    try {
      const result = await adminApi.remoteModels(providerId);
      setRemoteModels(result.models);
      setRemoteLoadedFor(providerId);
    } catch (error) {
      setRemoteModels([]);
      setRemoteLoadedFor(null);
      setRemoteError(getErrorMessage(error));
    } finally {
      setRemoteLoading(false);
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !model) return;
    const errors: Record<string, string> = {};
    const trimmedUpstream = upstreamModel.trim();
    if (!providerId) errors.providerId = '请选择供应商';
    if (!trimmedUpstream) errors.upstreamModel = '请输入上游模型名';
    else if (trimmedUpstream.length > 200) errors.upstreamModel = '上游模型名最多 200 个字符';

    const priorityNumber = Number(priority);
    if (!/^\d+$/.test(priority.trim()) || !Number.isInteger(priorityNumber) || priorityNumber < 1 || priorityNumber > 9999) {
      errors.priority = '优先级需为 1–9999 的整数';
    }
    const weightNumber = Number(weight);
    if (!/^\d+$/.test(weight.trim()) || !Number.isInteger(weightNumber) || weightNumber < 1 || weightNumber > 1000) {
      errors.weight = '权重需为 1–1000 的整数';
    }
    const concRaw = concurrencyLimit.trim();
    const concNumber = concRaw === '' ? 0 : Number(concRaw);
    if (concRaw !== '' && (!/^\d+$/.test(concRaw) || !Number.isInteger(concNumber) || concNumber < 0 || concNumber > 10000)) {
      errors.concurrencyLimit = '并发上限需为 0–10000 的整数（0 为不限制）';
    }
    setFieldErrors(errors);
    setFormError(null);
    if (Object.keys(errors).length > 0) return;

    setBusy(true);
    try {
      const payload: RouteInput = {
        providerId,
        upstreamModel: trimmedUpstream,
        priority: priorityNumber,
        weight: weightNumber,
        concurrencyLimit: concNumber,
        upstreamFormat: (upstreamFormat || null) as RouteInput['upstreamFormat'],
        enabled,
      };
      if (route) await adminApi.updateRoute(route.id, { ...payload, modelId: targetModelId || undefined });
      else await adminApi.createRoute(model.id, payload);
      toast(route ? '线路已更新' : '线路已添加', 'success');
      onSaved();
    } catch (error) {
      setFieldErrors(getFieldErrors(error));
      setFormError(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const selectedProvider = providers.find((p) => p.id === providerId) ?? null;

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title={route ? '编辑线路' : '添加线路'}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" form="route-form" className="btn btn-primary" disabled={busy || providers.length === 0}>
            {busy && <Spinner className="h-3.5 w-3.5" />}
            {route ? '保存修改' : '添加线路'}
          </button>
        </>
      }
    >
      {providers.length === 0 ? (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-3.5 py-3 text-xs leading-relaxed text-amber-100/90">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
          <span>还没有可用的供应商。请先到「供应商」页面添加一个上游，再回来配置线路。</span>
        </div>
      ) : (
        <form id="route-form" onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
          {formError && (
            <div className="rounded-xl border border-rose-400/25 bg-rose-500/[0.08] px-3.5 py-2.5 text-xs leading-relaxed text-rose-200">
              {formError}
            </div>
          )}

          {route && allModels.length > 0 && (
            <Field label="所属对外模型（可迁移归属）" hint="把这条线路挂到其它一对多模型池下。">
              <select
                className="select"
                value={targetModelId}
                onChange={(e) => setTargetModelId(e.target.value)}
              >
                {allModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Field label="供应商" required error={fieldErrors.providerId}>
            <select
              className={cn('select', fieldErrors.providerId && 'is-invalid')}
              value={providerId}
              onChange={(event) => handleProviderChange(event.target.value)}
            >
              {providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.name}（{PROVIDER_TYPE_LABEL[provider.type]}）{provider.enabled ? '' : ' · 已停用'}
                </option>
              ))}
            </select>
            {selectedProvider && (
              <p className="hint mt-1.5">
                请求地址：<span className="font-mono text-slate-400">{selectedProvider.baseUrl}</span> · 超时{' '}
                {formatTimeout(selectedProvider.timeoutMs)}
                {selectedProvider.apiKeySet ? '' : ' · 未配置 API Key'}
              </p>
            )}
          </Field>

          <Field label="上游模型名" required error={fieldErrors.upstreamModel}>
            <div className="flex gap-2">
              <input
                className={cn('input input-mono flex-1', fieldErrors.upstreamModel && 'is-invalid')}
                value={upstreamModel}
                onChange={(event) => {
                  setUpstreamModel(event.target.value);
                  setFieldErrors({});
                  setFormError(null);
                }}
                placeholder="上游真实模型名，例如 gpt-4o-mini"
                list="prism-remote-models"
                autoComplete="off"
                spellCheck={false}
              />
              <datalist id="prism-remote-models">
                {remoteModels.map((id) => (
                  <option key={id} value={id} />
                ))}
              </datalist>
              <button
                type="button"
                className="btn btn-secondary shrink-0"
                onClick={() => void fetchRemoteModels()}
                disabled={remoteLoading || !providerId}
                title="从上游的 /models 接口拉取模型列表"
              >
                {remoteLoading ? <Spinner className="h-3.5 w-3.5" /> : <Download className="h-3.5 w-3.5" />}
                {remoteLoading ? '获取中…' : '拉取模型'}
              </button>
            </div>
            {remoteError && <p className="field-error">{remoteError}</p>}
            {!remoteError && remoteLoadedFor === providerId && remoteModels.length > 0 && (
              <div className="mt-2">
                <select
                  className="select"
                  value=""
                  onChange={(event) => {
                    if (event.target.value) {
                      setUpstreamModel(event.target.value);
                      setFieldErrors({});
                    }
                  }}
                  aria-label="从上游返回的模型列表中选择"
                >
                  <option value="">从上游返回的 {remoteModels.length} 个模型中选择…</option>
                  {remoteModels.map((id) => (
                    <option key={id} value={id}>
                      {id}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {!remoteError && remoteLoadedFor === providerId && remoteModels.length === 0 && (
              <p className="hint mt-1.5">上游未返回可识别的模型列表，请手动填写上游模型名。</p>
            )}
          </Field>

          <div className="grid grid-cols-2 gap-4">
            <Field label="优先级" required error={fieldErrors.priority} hint="数字越小越先尝试。">
              <input
                className={cn('input', fieldErrors.priority && 'is-invalid')}
                type="number"
                min={1}
                max={9999}
                step={1}
                value={priority}
                onChange={(event) => {
                  setPriority(event.target.value);
                  setFieldErrors({});
                }}
              />
            </Field>
            <Field label="权重" required error={fieldErrors.weight} hint="同优先级或加权策略下按权重随机。">
              <input
                className={cn('input', fieldErrors.weight && 'is-invalid')}
                type="number"
                min={1}
                max={1000}
                step={1}
                value={weight}
                onChange={(event) => {
                  setWeight(event.target.value);
                  setFieldErrors({});
                }}
              />
            </Field>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <Field label="最大并发数（可选）" error={fieldErrors.concurrencyLimit} hint="0 = 不限制；满员自动溢出，全满返回 429。">
              <input
                className={cn('input', fieldErrors.concurrencyLimit && 'is-invalid')}
                type="number"
                min={0}
                max={10000}
                step={1}
                value={concurrencyLimit}
                onChange={(event) => {
                  setConcurrencyLimit(event.target.value);
                  setFieldErrors({});
                }}
                placeholder="0"
              />
            </Field>
            <Field label="上游接口协议" hint="默认跟随供应商；只支持 /messages 的模型选 Anthropic。">
              <select className="select" value={upstreamFormat} onChange={(event) => setUpstreamFormat(event.target.value)}>
                <option value="">跟随供应商</option>
                <option value="openai">OpenAI Chat</option>
                <option value="anthropic">Anthropic Messages</option>
              </select>
            </Field>
          </div>

          <div className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-3">
            <div>
              <div className="text-[13px] font-medium text-slate-200">启用此线路</div>
              <p className="mt-0.5 text-xs text-slate-500">停用后该线路不会参与路由，也不会在失败统计中出现。</p>
            </div>
            <Toggle checked={enabled} onChange={setEnabled} label="启用线路" />
          </div>
        </form>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function ModelsPage() {
  const { toast } = useToast();
  const now = useNow(true);
  const [models, setModels] = useState<Model[] | null>(null);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [modelModal, setModelModal] = useState<{ open: boolean; model: Model | null }>({ open: false, model: null });
  const [routeModal, setRouteModal] = useState<{ model: Model; route: Route | null } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<
    { kind: 'model'; model: Model } | { kind: 'route'; model: Model; route: Route } | null
  >(null);
  const [deleting, setDeleting] = useState(false);
  const [togglingRouteId, setTogglingRouteId] = useState<string | null>(null);
  const [mergeModal, setMergeModal] = useState<{ open: boolean; targetId: string | null }>({ open: false, targetId: null });
  const [balanceChangingId, setBalanceChangingId] = useState<string | null>(null);
  const [pricingModelId, setPricingModelId] = useState<string | null>(null);
  const [orStatus, setOrStatus] = useState<OpenRouterPriceStatus | null>(null);
  const [orSyncing, setOrSyncing] = useState(false);
  const [orAutoBusy, setOrAutoBusy] = useState(false);
  const [togglingModelId, setTogglingModelId] = useState<string | null>(null);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const [nextModels, nextProviders, nextOrStatus] = await Promise.all([
        adminApi.listModels(),
        adminApi.listProviders(),
        adminApi.getOpenRouterPriceStatus().catch(() => null),
      ]);
      setModels(nextModels);
      setProviders(nextProviders);
      if (nextOrStatus) setOrStatus(nextOrStatus);
    } catch (err) {
      if (!silent) setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const manualRefresh = async () => {
    setRefreshing(true);
    await load(true);
    setRefreshing(false);
  };

  useEffect(() => {
    void load();
  }, [load]);

  // Periodic silent sync so account degradation/recovery shows up on routes automatically.
  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, 3_000);
    return () => window.clearInterval(id);
  }, [load]);

  // Refresh once when a route's cooldown is about to expire so the badge returns to healthy.
  useEffect(() => {
    if (!models) return;
    const upcoming = models
      .flatMap((model) => model.routes.map((route) => (route.health.openUntil ? new Date(route.health.openUntil).getTime() : NaN)))
      .filter((ts) => Number.isFinite(ts) && ts > Date.now());
    if (upcoming.length === 0) return;
    const delay = Math.min(...upcoming) - Date.now() + 150;
    if (delay > 120_000) return;
    const timer = window.setTimeout(() => void load(true), Math.max(300, delay));
    return () => window.clearTimeout(timer);
  }, [models, load]);

  const handleSyncOpenRouter = async () => {
    if (orSyncing) return;
    setOrSyncing(true);
    try {
      const res = await adminApi.syncOpenRouterPrices();
      setOrStatus(res);
      toast(
        `已从 OpenRouter 拉取 ${formatNumber(res.count)} 个模型实时价目：本页 ${res.matchedModels}/${res.totalModels} 个模型已匹配，新请求立即按新价计费`,
        'success',
      );
      await load(true);
    } catch (err) {
      toast(getErrorMessage(err), 'error');
    } finally {
      setOrSyncing(false);
    }
  };

  const handleToggleOrAutoSync = async (enabled: boolean) => {
    setOrAutoBusy(true);
    try {
      const next = await adminApi.setOpenRouterAutoSync(enabled);
      setOrStatus(next);
      toast(enabled ? '已开启 OpenRouter 价目每日自动同步' : '已关闭自动同步，仅保留当前缓存价格', 'success');
    } catch (err) {
      toast(getErrorMessage(err), 'error');
    } finally {
      setOrAutoBusy(false);
    }
  };

  const handleChangeBalance = async (model: Model, next: BalanceMode | null) => {
    setBalanceChangingId(model.id);
    try {
      await adminApi.updateModel(model.id, { balanceMode: next });
      toast(
        next ? `已开启「${model.name}」的${BALANCE_MODE_LABEL[next]}模式` : `已关闭「${model.name}」的负载均衡，恢复${STRATEGY_LABEL[model.strategy]}策略`,
        'success',
      );
      await load(true);
    } catch (err) {
      toast(getErrorMessage(err), 'error');
    } finally {
      setBalanceChangingId(null);
    }
  };

  const openRouteModal = (model: Model, route: Route | null = null) => {
    if (providers.length === 0) {
      toast('请先到「供应商」页面添加一个上游供应商，再为模型配置线路。', 'info');
      return;
    }
    setRouteModal({ model, route });
  };

  const handleToggleModel = async (model: Model, next: boolean) => {
    setTogglingModelId(model.id);
    try {
      await adminApi.updateModel(model.id, { enabled: next });
      toast(next ? `已启用模型「${model.name}」` : `已停用模型「${model.name}」`, 'success');
      await load(true);
    } catch (err) {
      toast(getErrorMessage(err), 'error');
    } finally {
      setTogglingModelId(null);
    }
  };

  const handleToggleRoute = async (route: Route, next: boolean) => {
    setTogglingRouteId(route.id);
    try {
      await adminApi.updateRoute(route.id, { enabled: next });
      toast(next ? '线路已启用' : '线路已停用', 'success');
      await load(true);
    } catch (err) {
      toast(getErrorMessage(err), 'error');
    } finally {
      setTogglingRouteId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      if (deleteTarget.kind === 'model') {
        await adminApi.deleteModel(deleteTarget.model.id);
        toast(`模型「${deleteTarget.model.name}」已删除`, 'success');
      } else {
        await adminApi.deleteRoute(deleteTarget.route.id);
        toast('线路已删除', 'success');
      }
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
        title="模型与线路"
        eyebrow="Models & Routing"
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
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setMergeModal({ open: true, targetId: null })}
              disabled={!models || models.length < 2}
              title={models && models.length >= 2 ? '将多个模型收拢合并为一个负载均衡模型' : '至少有两个模型时可收拢合并'}
            >
              <Layers className="h-4 w-4" />
              收拢合并模型
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setModelModal({ open: true, model: null })}>
              <Plus className="h-4 w-4" />
              新建模型
            </button>
          </>
        }
      />

      {error && !models && (
        <ErrorBanner message={error} onRetry={() => void load()} />
      )}

      <div
        className="panel flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 text-xs"
        title="计费单价优先级：手动自定义单价 > OpenRouter 同步价目 > 内置兜底参考价"
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-slate-400">
          <span className="font-medium text-slate-200">OpenRouter 价目</span>
          {orStatus?.syncedAt ? (
            <span className="text-teal-300/90">
              {formatNumber(orStatus.count)} 个模型（{formatRelative(orStatus.syncedAt)}同步）· 本页 {orStatus.matchedModels} 实时价
              {orStatus.customModels > 0 ? `、${orStatus.customModels} 自定义` : ''}
            </span>
          ) : (
            <span className="text-amber-200/90">未同步</span>
          )}
        </div>
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1.5 text-[11.5px] text-slate-400" title="开启后每 24 小时自动从 OpenRouter 拉取最新公开价目（断网时保留上次缓存）">
            <Toggle
              checked={orStatus?.autoSync ?? true}
              onChange={(next) => void handleToggleOrAutoSync(next)}
              disabled={orAutoBusy}
              label="每日自动同步 OpenRouter 价格"
              size="sm"
            />
            <span className="hidden sm:inline">自动同步</span>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void handleSyncOpenRouter()}
            disabled={orSyncing}
          >
            <RefreshCw className={cn('h-3.5 w-3.5', orSyncing && 'animate-spin')} />
            {orSyncing ? '正在拉取…' : '立即从 OpenRouter 同步价格'}
          </button>
        </div>
      </div>

      {loading && !models ? (
        <div className="space-y-4">
          <div className="skeleton h-[230px] w-full rounded-2xl" />
          <div className="skeleton h-[230px] w-full rounded-2xl" />
        </div>
      ) : !models ? null : models.length === 0 ? (
        <div className="panel">
          <EmptyState
            icon={<Boxes className="h-5 w-5" />}
            title="还没有模型"
            action={
              <button type="button" className="btn btn-primary" onClick={() => setModelModal({ open: true, model: null })}>
                <Plus className="h-4 w-4" />
                创建第一个模型
              </button>
            }
          />
        </div>
      ) : (
        <div className="space-y-4">
          {error && <ErrorBanner message={error} onRetry={() => void load(true)} />}
          {models.map((model) => {
            const enabledRoutes = model.routes.filter(
              (route) => route.enabled && route.providerEnabled && !route.providerDegraded,
            ).length;
            return (
              <article key={model.id} className="panel spotlight overflow-hidden">
                <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex min-w-0 items-start gap-3.5">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-violet-400/25 bg-gradient-to-br from-violet-500/20 to-cyan-400/10 text-violet-200 shadow-[0_0_24px_-8px_rgba(139,92,246,0.55)]">
                      <Boxes className="h-[18px] w-[18px]" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="break-all font-mono text-[14px] font-semibold text-slate-50">
                          {model.name}
                        </h2>
                        {!model.enabled && <span className="badge badge-neutral">已停用</span>}
                        {model.balanceMode ? (
                          <span className="badge badge-info">负载均衡 · {BALANCE_MODE_LABEL[model.balanceMode]}</span>
                        ) : (
                          <span className="badge badge-violet">{STRATEGY_LABEL[model.strategy]}</span>
                        )}
                        <span className={cn('badge', enabledRoutes > 0 ? 'badge-neutral' : 'badge-warning')}>
                          {enabledRoutes} / {model.routes.length} 条线路可用
                        </span>
                      </div>
                      {(model.displayName || model.description) && (
                        <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
                          {model.displayName && <span className="text-slate-300">{model.displayName}</span>}
                          {model.displayName && model.description ? ' · ' : ''}
                          {model.description}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5 self-end sm:self-start">
                    <div className="mr-1 flex items-center gap-2">
                      <span className="text-[11px] text-slate-500">{model.enabled ? '已启用' : '已停用'}</span>
                      <Toggle
                        checked={model.enabled}
                        onChange={(next) => void handleToggleModel(model, next)}
                        disabled={togglingModelId === model.id}
                        label={model.enabled ? '停用模型' : '启用模型'}
                        size="sm"
                      />
                    </div>
                    <button
                      type="button"
                      className={cn(
                        'inline-flex h-8 items-center gap-1 rounded-lg border px-2.5 text-[11.5px] font-medium transition-colors',
                        !model.effectivePrice
                          ? 'border-white/[0.1] text-slate-400 hover:text-slate-200'
                          : model.effectivePrice.source === 'openrouter'
                            ? 'border-teal-400/25 bg-teal-400/[0.07] text-teal-200 hover:bg-teal-400/15'
                            : 'border-amber-400/25 bg-amber-400/[0.07] text-amber-200 hover:bg-amber-400/15',
                      )}
                      onClick={() => setPricingModelId(model.id)}
                      title={
                        !model.effectivePrice
                          ? '未匹配到模型单价，点击设置输入/输出单价以统计费用'
                          : model.effectivePrice.source === 'custom'
                            ? `手动自定义单价：输入 $${formatUnitPrice(model.effectivePrice.input)} / 输出 $${formatUnitPrice(model.effectivePrice.output)} / 缓存读取 $${formatUnitPrice(model.effectivePrice.cacheRead)}（每 1M tokens）。点击修改`
                            : model.effectivePrice.source === 'openrouter'
                              ? `OpenRouter 实时价目（来源模型：${model.effectivePrice.matchedBy}）：输入 $${formatUnitPrice(model.effectivePrice.input)} / 输出 $${formatUnitPrice(model.effectivePrice.output)} / 缓存读取 $${formatUnitPrice(model.effectivePrice.cacheRead)}（每 1M tokens）。点击可自定义覆盖`
                              : `未匹配到 OpenRouter 价目，当前用内置兜底参考价（可能与现价不同）：输入 $${formatUnitPrice(model.effectivePrice.input)} / 输出 $${formatUnitPrice(model.effectivePrice.output)}。点击设置准确价格`
                      }
                    >
                      <Coins className="h-3.5 w-3.5" />
                      {model.effectivePrice
                        ? `入 $${formatUnitPrice(model.effectivePrice.input)} / 出 $${formatUnitPrice(model.effectivePrice.output)}`
                        : '设置单价'}
                      {model.effectivePrice && (
                        <span
                          className={cn(
                            'text-[10px]',
                            model.effectivePrice.source === 'custom'
                              ? 'text-amber-300/70'
                              : model.effectivePrice.source === 'openrouter'
                                ? 'text-teal-300/80'
                                : 'text-amber-300/60',
                          )}
                        >
                          {model.effectivePrice.source === 'custom'
                            ? '·自定义'
                            : model.effectivePrice.source === 'openrouter'
                              ? '·OpenRouter'
                              : '·兜底'}
                        </span>
                      )}
                    </button>
                    <div className="flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.02] px-2" title="一对多负载均衡配置">
                      <Layers className="h-3.5 w-3.5 text-cyan-300" />
                      <select
                        className="h-7 bg-transparent pr-1 text-xs text-slate-200 outline-none"
                        value={model.balanceMode ?? ''}
                        onChange={(e) => void handleChangeBalance(model, (e.target.value || null) as BalanceMode | null)}
                        disabled={balanceChangingId === model.id}
                        aria-label={`配置 ${model.name} 的负载均衡`}
                        title="配置多线路负载均衡方式（开启后所有启用线路作为同一资源池分摊流量）"
                      >
                        <option value="">主备：{STRATEGY_LABEL[model.strategy]}</option>
                        <option value="least_inflight">自适应均衡（最少在途）</option>
                        <option value="weighted">按权重均衡</option>
                        <option value="round_robin">轮询均衡</option>
                      </select>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => openRouteModal(model)}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      添加线路
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon btn-sm"
                      title="将其它模型收拢合并到此模型"
                      aria-label={`收拢合并到 ${model.name}`}
                      onClick={() => setMergeModal({ open: true, targetId: model.id })}
                    >
                      <Layers className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon btn-sm"
                      title="编辑模型"
                      aria-label="编辑模型"
                      onClick={() => setModelModal({ open: true, model })}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon btn-sm text-rose-400/70 hover:bg-rose-500/10 hover:text-rose-300"
                      title="删除模型"
                      aria-label="删除模型"
                      onClick={() => setDeleteTarget({ kind: 'model', model })}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {model.routes.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-2.5 border-t border-white/[0.06] px-5 py-8 text-center">
                    <p className="text-xs text-slate-500">
                      还没有线路，客户端暂时无法调用这个模型。
                      {providers.length === 0 && ' 请先在「供应商」页面添加上游供应商。'}
                    </p>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => openRouteModal(model)}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      添加第一条线路
                    </button>
                  </div>
                ) : (
                  <>
                  {/* Mobile route cards */}
                  <ul className="divide-y divide-white/[0.06] border-t border-white/[0.06] xl:hidden">
                    {model.routes.map((route) => (
                      <li key={route.id} className={cn('px-4 py-3.5', !route.enabled && 'opacity-60')}>
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <span className="rounded-md border border-white/[0.08] bg-white/[0.03] px-1.5 py-0.5 font-mono text-[10.5px] text-slate-300">
                              优先级 {route.priority}
                            </span>
                            <span className="truncate text-[13px] font-medium text-slate-200">{route.providerName}</span>
                            <ProviderTypeBadge type={route.providerType} />
                          </div>
                          <Toggle
                            checked={route.enabled}
                            onChange={(next) => void handleToggleRoute(route, next)}
                            disabled={togglingRouteId === route.id}
                            label={route.enabled ? '停用线路' : '启用线路'}
                            size="sm"
                          />
                        </div>
                        <div className="mt-2 flex items-center gap-2 text-xs text-slate-500">
                          <span className="shrink-0">上游模型</span>
                          <span className="min-w-0 break-all font-mono text-[11.5px] text-slate-300">{route.upstreamModel}</span>
                          <span className="ml-auto shrink-0 font-mono text-[11px] text-slate-500">
                            权重 ×{route.weight}
                            <span
                              className={
                                route.concurrencyLimit > 0 && (route.inflight ?? 0) >= route.concurrencyLimit
                                  ? 'text-amber-300'
                                  : route.inflight > 0
                                    ? 'text-cyan-300'
                                    : ''
                              }
                            >
                              {' · 在途 '}{route.inflight ?? 0}{route.concurrencyLimit > 0 ? `/${route.concurrencyLimit}` : ''}
                            </span>
                          </span>
                        </div>
                        {!route.providerEnabled && (
                          <p className="mt-1 text-[11px] text-amber-300/80">供应商已停用，线路不会被路由</p>
                        )}
                        <div className="mt-2.5 flex items-end justify-between gap-3">
                          <div className="min-w-0">
                            {route.providerDegraded ? (
                              <div>
                                <span className="badge badge-danger">
                                  <span className="live-dot glow-dot text-rose-400" />
                                  账号降级保护中
                                </span>
                              </div>
                            ) : (
                              <RouteHealthBadge health={route.health} now={now} />
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => openRouteModal(model, route)}
                            >
                              <Pencil className="h-3 w-3" />
                              编辑
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              onClick={() => setDeleteTarget({ kind: 'route', model, route })}
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>

                  {/* Desktop table */}
                  <div className="scroll-thin hidden overflow-x-auto border-t border-white/[0.06] xl:block">
                    <table className="table min-w-[820px]">
                      <thead>
                        <tr>
                          <th className="w-[72px]">优先级</th>
                          <th>供应商</th>
                          <th>上游模型</th>
                          <th className="w-[72px]">权重</th>
                          <th>健康状态</th>
                          <th className="w-[84px]">启用</th>
                          <th className="w-[92px] text-right">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {model.routes.map((route) => (
                          <tr key={route.id} className={cn(!route.enabled && 'opacity-60')}>
                            <td>
                              <span className="inline-flex h-6 min-w-6 items-center justify-center rounded-md border border-white/[0.08] bg-white/[0.03] px-1.5 font-mono text-[11px] text-slate-300">
                                {route.priority}
                              </span>
                            </td>
                            <td>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-slate-200">{route.providerName}</span>
                                <ProviderTypeBadge type={route.providerType} />
                              </div>
                              {!route.providerEnabled && (
                                <div className="mt-1 text-[11px] text-amber-300/80">供应商已停用，线路不会被路由</div>
                              )}
                            </td>
                            <td>
                              <span className="break-all font-mono text-[12px] text-slate-300">
                                {route.upstreamModel}
                              </span>
                              {route.upstreamFormat && route.upstreamFormat !== route.providerType && (
                                <span
                                  className="ml-1.5 badge badge-neutral"
                                  title={`此线路单独指定上游协议：${route.upstreamFormat === 'anthropic' ? 'Anthropic Messages (/messages)' : 'OpenAI Chat (/chat/completions)'}`}
                                >
                                  {route.upstreamFormat === 'anthropic' ? 'A' : 'O'}
                                </span>
                              )}
                            </td>
                            <td>
                              <span className="font-mono text-[12px] tabular-nums text-slate-400">
                                ×{route.weight}
                              </span>
                              <div
                                title={route.concurrencyLimit > 0 ? `最大并发限制 ${route.concurrencyLimit}，当前在途 ${route.inflight ?? 0}` : '不限制并发，当前在途 ' + (route.inflight ?? 0)}
                                className={cn(
                                  'mt-0.5 text-[10.5px] tabular-nums',
                                  route.concurrencyLimit > 0 && (route.inflight ?? 0) >= route.concurrencyLimit
                                    ? 'font-medium text-amber-300'
                                    : route.inflight > 0
                                      ? 'font-medium text-cyan-300'
                                      : 'text-slate-600',
                                )}
                              >
                                在途 {route.inflight ?? 0}{route.concurrencyLimit > 0 ? ` / ${route.concurrencyLimit}` : ''}
                                {route.concurrencyLimit > 0 && (route.inflight ?? 0) >= route.concurrencyLimit ? '（满）' : ''}
                              </div>
                            </td>
                            <td>
                              {route.providerDegraded ? (
                                <div>
                                  <span className="badge badge-danger">
                                    <span className="live-dot glow-dot text-rose-400" />
                                    账号降级保护中
                                  </span>
                                  <p className="mt-1 max-w-[200px] text-[11px] text-slate-500">已暂停调度，探活恢复后自动上线</p>
                                </div>
                              ) : (
                                <RouteHealthBadge health={route.health} now={now} />
                              )}
                            </td>
                            <td>
                              <Toggle
                                checked={route.enabled}
                                onChange={(next) => void handleToggleRoute(route, next)}
                                disabled={togglingRouteId === route.id}
                                label={route.enabled ? '停用线路' : '启用线路'}
                                size="sm"
                              />
                            </td>
                            <td>
                              <div className="flex items-center justify-end gap-0.5">
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-icon btn-sm"
                                  title="编辑线路"
                                  aria-label="编辑线路"
                                  onClick={() => openRouteModal(model, route)}
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-icon btn-sm text-rose-400/70 hover:bg-rose-500/10 hover:text-rose-300"
                                  title="删除线路"
                                  aria-label="删除线路"
                                  onClick={() => setDeleteTarget({ kind: 'route', model, route })}
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  </>
                )}
              </article>
            );
          })}
        </div>
      )}

      <ModelFormModal
        open={modelModal.open}
        model={modelModal.model}
        onClose={() => setModelModal({ open: false, model: null })}
        onSaved={() => {
          setModelModal({ open: false, model: null });
          void load(true);
        }}
      />

      <RouteFormModal
        open={Boolean(routeModal)}
        model={routeModal?.model ?? null}
        route={routeModal?.route ?? null}
        providers={providers}
        allModels={models ?? []}
        onClose={() => setRouteModal(null)}
        onSaved={() => {
          setRouteModal(null);
          void load(true);
        }}
      />

      <PricingModal
        model={(models ?? []).find((m) => m.id === pricingModelId) ?? null}
        onClose={() => setPricingModelId(null)}
        onSaved={() => {
          void load(true);
        }}
      />

      <MergeModelsModal
        open={mergeModal.open}
        models={models ?? []}
        initialTargetId={mergeModal.targetId}
        onClose={() => setMergeModal({ open: false, targetId: null })}
        onDone={() => {
          void load(true);
        }}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={deleteTarget?.kind === 'route' ? '删除线路？' : '删除模型？'}
        message={
          deleteTarget?.kind === 'model'
            ? `将删除模型「${deleteTarget.model.name}」及其下的 ${deleteTarget.model.routes.length} 条线路。使用该模型的客户端会立即收到 model_not_found，此操作不可恢复。`
            : deleteTarget?.kind === 'route'
              ? `将从模型「${deleteTarget.model.name}」中移除线路「${deleteTarget.route.providerName} / ${deleteTarget.route.upstreamModel}」。如果这是唯一线路，该模型会暂时不可用。`
              : ''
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
