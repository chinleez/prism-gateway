import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Check,
  Clock,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { adminApi, getErrorMessage, getFieldErrors } from '../api';
import { useToast } from '../components/Toast';
import {
  ConfirmDialog,
  CopyButton,
  EmptyState,
  ErrorBanner,
  Field,
  Modal,
  PageHeader,
  Spinner,
  Toggle,
  cn,
} from '../components/ui';
import { formatCost, formatDateTime, formatRelative } from '../format';
import type { ApiKeyItem, KeyInput, Model } from '../types';

const KEY_NAME_MAX = 60;

function isExpired(key: ApiKeyItem): boolean {
  return key.expiresAt !== null && new Date(key.expiresAt).getTime() <= Date.now();
}

// ---------------------------------------------------------------------------
// Create / edit modal
// ---------------------------------------------------------------------------

function KeyFormModal({
  open,
  apiKey,
  models,
  onClose,
  onCreated,
  onSaved,
}: {
  open: boolean;
  apiKey: ApiKeyItem | null;
  models: Model[];
  onClose: () => void;
  onCreated: (key: string, name: string) => void;
  onSaved: () => void;
}) {
  const { toast } = useToast();
  const [name, setName] = useState('');
  const [restrict, setRestrict] = useState(false);
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [rpm, setRpm] = useState('');
  const [expiresDays, setExpiresDays] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(apiKey?.name ?? '');
    setRestrict(Boolean(apiKey && apiKey.allowedModels.length > 0));
    setSelectedModels(apiKey?.allowedModels ?? []);
    setRpm(apiKey?.rpmLimit ? String(apiKey.rpmLimit) : '');
    setExpiresDays('');
    setEnabled(apiKey?.enabled ?? true);
    setFieldErrors({});
    setFormError(null);
    setBusy(false);
  }, [open, apiKey]);

  const editing = Boolean(apiKey);

  const toggleModel = (modelName: string) => {
    setSelectedModels((prev) =>
      prev.includes(modelName) ? prev.filter((item) => item !== modelName) : [...prev, modelName],
    );
    setFieldErrors({});
    setFormError(null);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const errors: Record<string, string> = {};
    const trimmedName = name.trim();
    if (!trimmedName) errors.name = '请输入名称';
    else if (trimmedName.length > KEY_NAME_MAX) errors.name = `名称最多 ${KEY_NAME_MAX} 个字符`;

    let rpmLimit: number | null = null;
    if (rpm.trim()) {
      const value = Number(rpm.trim());
      if (!/^\d+$/.test(rpm.trim()) || !Number.isInteger(value) || value < 1 || value > 100000) {
        errors.rpmLimit = '每分钟请求上限需为 1–100000 的整数，留空表示不限制';
      } else {
        rpmLimit = value;
      }
    }

    let expiresInDays: number | null | undefined;
    if (!editing && expiresDays.trim()) {
      const value = Number(expiresDays.trim());
      if (!/^\d+$/.test(expiresDays.trim()) || !Number.isInteger(value) || value < 1 || value > 3650) {
        errors.expiresInDays = '有效期需为 1–3650 的整数天数，留空表示永不过期';
      } else {
        expiresInDays = value;
      }
    }

    if (restrict && selectedModels.length === 0) {
      errors.allowedModels = '请至少选择一个模型，或关闭模型限制';
    }

    setFieldErrors(errors);
    setFormError(null);
    if (Object.keys(errors).length > 0) return;

    setBusy(true);
    try {
      if (!editing) {
        const payload: KeyInput = {
          name: trimmedName,
          allowedModels: restrict ? selectedModels : [],
          rpmLimit,
          expiresInDays: expiresInDays ?? null,
        };
        const created = await adminApi.createKey(payload);
        onCreated(created.key, created.item.name);
      } else if (apiKey) {
        const payload: KeyInput = {
          name: trimmedName,
          allowedModels: restrict ? selectedModels : [],
          rpmLimit,
          enabled,
        };
        await adminApi.updateKey(apiKey.id, payload);
        toast(`API 密钥「${trimmedName}」已更新`, 'success');
        onSaved();
      }
    } catch (error) {
      setFieldErrors(getFieldErrors(error));
      setFormError(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const knownModelNames = new Set(models.map((model) => model.name));
  const missingSelected = selectedModels.filter((item) => !knownModelNames.has(item));

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title={editing ? '编辑 API 密钥' : '创建 API 密钥'}
      description={
        editing
          ? '可以修改名称、可用模型范围、限流与启用状态。密钥本身无法再次查看。'
          : '创建后会生成一个以 sk-prism- 开头的密钥，完整内容只会显示一次，请妥善保存。'
      }
      size="lg"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" form="key-form" className="btn btn-primary" disabled={busy}>
            {busy && <Spinner className="h-3.5 w-3.5" />}
            {editing ? '保存修改' : '创建并生成密钥'}
          </button>
        </>
      }
    >
      <form id="key-form" onSubmit={(event) => void submit(event)} className="space-y-4" noValidate>
        {formError && (
          <div className="rounded-xl border border-rose-400/25 bg-rose-500/[0.08] px-3.5 py-2.5 text-xs leading-relaxed text-rose-200">
            {formError}
          </div>
        )}

        <Field label="名称" required error={fieldErrors.name} hint="用于区分密钥的用途，例如「Cursor」「脚本测试」。">
          <input
            className={cn('input', fieldErrors.name && 'is-invalid')}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setFieldErrors({});
              setFormError(null);
            }}
            placeholder="例如 本地开发"
            maxLength={KEY_NAME_MAX}
            autoFocus
            autoComplete="off"
          />
        </Field>

        <Field
          label="每分钟请求上限（RPM）"
          error={fieldErrors.rpmLimit}
          hint="留空或填 0 表示不限制。超限时网关返回 429。"
        >
          <input
            className={cn('input input-mono', fieldErrors.rpmLimit && 'is-invalid')}
            value={rpm}
            onChange={(event) => {
              setRpm(event.target.value);
              setFieldErrors({});
            }}
            placeholder="不限制"
            inputMode="numeric"
          />
        </Field>

        {!editing && (
          <Field
            label="有效期（天）"
            error={fieldErrors.expiresInDays}
            hint="留空表示永不过期。到期后该密钥会自动失效，客户端调用会收到 401。"
          >
            <input
              className={cn('input input-mono', fieldErrors.expiresInDays && 'is-invalid')}
              value={expiresDays}
              onChange={(event) => {
                setExpiresDays(event.target.value);
                setFieldErrors({});
              }}
              placeholder="永不过期"
              inputMode="numeric"
            />
          </Field>
        )}

        <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3.5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="text-[13px] font-medium text-slate-200">限制可用模型</div>
              <p className="mt-0.5 text-xs leading-relaxed text-slate-500">
                开启后，该密钥只能调用下面勾选的模型；关闭表示可以使用全部已启用的模型。
              </p>
            </div>
            <Toggle
              checked={restrict}
              onChange={(next) => {
                setRestrict(next);
                setFieldErrors({});
                setFormError(null);
              }}
              label="限制可用模型"
              size="sm"
            />
          </div>

          {restrict && (
            <div className="mt-3 border-t border-white/[0.06] pt-3">
              {models.length === 0 ? (
                <p className="text-xs text-amber-200/80">还没有创建任何模型，请先到「模型与线路」页面创建模型。</p>
              ) : (
                <div className="grid gap-1.5 sm:grid-cols-2">
                  {models.map((model) => {
                    const checked = selectedModels.includes(model.name);
                    return (
                      <label
                        key={model.id}
                        className={cn(
                          'flex cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 transition-colors',
                          checked
                            ? 'border-violet-400/35 bg-violet-500/[0.08]'
                            : 'border-white/[0.06] bg-black/15 hover:border-white/[0.14]',
                        )}
                      >
                        <input
                          type="checkbox"
                          className="checkbox"
                          checked={checked}
                          onChange={() => toggleModel(model.name)}
                        />
                        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-slate-200" title={model.name}>
                          {model.name}
                        </span>
                        {!model.enabled && <span className="badge badge-neutral">已停用</span>}
                      </label>
                    );
                  })}
                </div>
              )}
              {missingSelected.length > 0 && (
                <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px] text-amber-200/80">
                  <span>以下已选模型已不存在，保存前请取消勾选：</span>
                  {missingSelected.map((item) => (
                    <button
                      key={item}
                      type="button"
                      onClick={() => toggleModel(item)}
                      className="badge badge-warning font-mono hover:bg-amber-400/20"
                      title="点击移除"
                    >
                      {item} ×
                    </button>
                  ))}
                </div>
              )}
              {fieldErrors.allowedModels && <p className="field-error">{fieldErrors.allowedModels}</p>}
            </div>
          )}
        </div>

        {editing && (
          <div className="flex items-center justify-between gap-4 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-3">
            <div>
              <div className="text-[13px] font-medium text-slate-200">启用此密钥</div>
              <p className="mt-0.5 text-xs text-slate-500">停用后使用该密钥的请求会立即被拒绝（401）。</p>
            </div>
            <Toggle checked={enabled} onChange={setEnabled} label="启用密钥" />
          </div>
        )}
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// "Key created" reveal modal
// ---------------------------------------------------------------------------

function KeyRevealModal({
  secret,
  onClose,
}: {
  secret: { key: string; name: string } | null;
  onClose: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);

  useEffect(() => {
    if (secret) setConfirmed(false);
  }, [secret]);

  if (!secret) return null;

  return (
    <Modal
      open
      onClose={() => {
        if (confirmed) onClose();
      }}
      title="API 密钥已创建"
      description="这是唯一一次显示完整密钥。关闭后无法再次查看，只能重新创建。"
      size="md"
      footer={
        <button type="button" className="btn btn-primary" onClick={onClose} disabled={!confirmed}>
          {confirmed ? '我已保存，关闭' : '请先确认已保存密钥'}
        </button>
      }
    >
      <div className="space-y-4">
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-3.5 py-3 text-xs leading-relaxed text-amber-100/90">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
          <span>
            请立即复制并保存到安全的地方。密钥「{secret.name}」的完整内容不会再次显示，数据库中也只保存了它的哈希。
          </span>
        </div>

        <div>
          <div className="label">API 密钥</div>
          <div className="flex items-center gap-2 rounded-xl border border-violet-400/30 bg-black/40 p-2 pl-3.5">
            <code className="scroll-thin flex-1 overflow-x-auto whitespace-nowrap font-mono text-[13px] text-violet-100">
              {secret.key}
            </code>
            <CopyButton text={secret.key} label="复制" className="shrink-0" />
          </div>
        </div>

        <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3.5">
          <div className="text-xs font-medium text-slate-300">在客户端中使用</div>
          <pre className="code-block scroll-thin mt-2 whitespace-pre-wrap break-all">{`base_url: ${window.location.origin}/v1
api_key:  ${secret.key}`}</pre>
        </div>

        <label className="flex cursor-pointer items-start gap-2.5 text-[13px] text-slate-300">
          <input
            type="checkbox"
            className="checkbox mt-0.5"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
          />
          <span>我已经复制并保存了这个密钥，明白关闭后无法再次查看。</span>
        </label>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function KeysPage() {
  const { toast } = useToast();
  const [keys, setKeys] = useState<ApiKeyItem[] | null>(null);
  const [models, setModels] = useState<Model[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [modal, setModal] = useState<{ open: boolean; apiKey: ApiKeyItem | null }>({ open: false, apiKey: null });
  const [revealed, setRevealed] = useState<{ key: string; name: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ApiKeyItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const load = useCallback(
    async (silent = false) => {
      if (silent) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const [nextKeys, nextModels] = await Promise.all([adminApi.listKeys(), adminApi.listModels()]);
        setKeys(nextKeys);
        setModels(nextModels);
      } catch (err) {
        if (silent) toast(getErrorMessage(err), 'error');
        else setError(getErrorMessage(err));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggle = async (key: ApiKeyItem, next: boolean) => {
    setTogglingId(key.id);
    try {
      await adminApi.updateKey(key.id, { enabled: next });
      toast(next ? `已启用密钥「${key.name}」` : `已停用密钥「${key.name}」`, 'success');
      await load(true);
    } catch (err) {
      toast(getErrorMessage(err), 'error');
    } finally {
      setTogglingId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await adminApi.deleteKey(deleteTarget.id);
      toast(`密钥「${deleteTarget.name}」已删除`, 'success');
      setDeleteTarget(null);
      await load(true);
    } catch (err) {
      toast(getErrorMessage(err), 'error');
    } finally {
      setDeleting(false);
    }
  };

  const activeCount = keys?.filter((key) => key.enabled && !isExpired(key)).length ?? 0;

  return (
    <div className="space-y-5">
      <PageHeader
        title="API 密钥"
        eyebrow="API Keys"
        description="客户端使用 sk-prism- 开头的密钥调用网关的 /v1 接口。完整密钥只在创建时显示一次，数据库仅保存哈希。"
        actions={
          <>
            <button
              type="button"
              className="btn btn-secondary btn-icon"
              onClick={() => void load(true)}
              disabled={refreshing || loading}
              title="刷新"
              aria-label="刷新"
            >
              <RefreshCw className={cn('h-4 w-4', refreshing && 'animate-spin-slow')} />
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setModal({ open: true, apiKey: null })}>
              <Plus className="h-4 w-4" />
              创建密钥
            </button>
          </>
        }
      />

      {error && !keys && <ErrorBanner message={error} onRetry={() => void load()} />}

      {loading && !keys ? (
        <div className="skeleton h-[260px] w-full rounded-2xl" />
      ) : !keys ? null : keys.length === 0 ? (
        <div className="panel">
          <EmptyState
            icon={<KeyRound className="h-5 w-5" />}
            title="还没有 API 密钥"
            description="创建一个密钥，然后把客户端的 Base URL 指向网关的 /v1，就可以通过网关调用已配置的模型。"
            action={
              <button type="button" className="btn btn-primary" onClick={() => setModal({ open: true, apiKey: null })}>
                <Plus className="h-4 w-4" />
                创建第一个密钥
              </button>
            }
          />
        </div>
      ) : (
        <>
          {error && <ErrorBanner message={error} onRetry={() => void load(true)} />}
          <div className="panel overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5">
              <div className="text-xs text-slate-500">
                共 {keys.length} 个密钥，{activeCount} 个可用
              </div>
              <div className="flex items-center gap-1.5 text-[11px] text-slate-600">
                <ShieldAlert className="h-3.5 w-3.5" />
                密钥只在创建时显示一次
              </div>
            </div>
            {/* Mobile card list */}
            <ul className="divide-y divide-white/[0.06] border-t border-white/[0.06] xl:hidden">
              {keys.map((key) => {
                const expired = isExpired(key);
                return (
                  <li key={key.id} className={cn('px-4 py-3.5', (!key.enabled || expired) && 'opacity-65')}>
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="truncate text-[14px] font-medium text-slate-100">{key.name}</div>
                        <code className="mt-0.5 block font-mono text-[11px] text-slate-500">{key.keyPrefix}…</code>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <Toggle
                          checked={key.enabled}
                          onChange={(next) => void handleToggle(key, next)}
                          disabled={togglingId === key.id}
                          label={key.enabled ? '停用密钥' : '启用密钥'}
                          size="sm"
                        />
                        <span
                          className={cn(
                            'badge',
                            !key.enabled ? 'badge-neutral' : expired ? 'badge-danger' : 'badge-success',
                          )}
                        >
                          {!key.enabled ? '已停用' : expired ? '已过期' : '启用中'}
                        </span>
                      </div>
                    </div>
                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      {key.allowedModels.length === 0 ? (
                        <span className="badge badge-neutral">全部模型</span>
                      ) : (
                        key.allowedModels.map((modelName) => (
                          <span key={modelName} className="badge badge-violet font-mono">
                            {modelName}
                          </span>
                        ))
                      )}
                    </div>
                    <div className="mt-2.5 grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11.5px] text-slate-400">
                      <span>限流：{key.rpmLimit ? `${key.rpmLimit} 次/分` : '不限制'}</span>
                      <span>最近使用：{formatRelative(key.lastUsedAt)}</span>
                      <span className="col-span-2 truncate text-amber-200/80">
                        费用：24h {formatCost(key.cost24h ?? 0)} · 累计 {formatCost(key.totalCost ?? 0)}
                      </span>
                      <span className="col-span-2 truncate">
                        有效期：{key.expiresAt ? (expired ? `已过期（${formatDateTime(key.expiresAt)}）` : formatDateTime(key.expiresAt)) : '永不过期'}
                      </span>
                    </div>
                    <div className="mt-3 flex items-center justify-end gap-2">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setModal({ open: true, apiKey: key })}
                      >
                        <Pencil className="h-3 w-3" />
                        编辑
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => setDeleteTarget(key)}
                      >
                        <Trash2 className="h-3 w-3" />
                        删除
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>

            {/* Desktop table */}
            <div className="scroll-thin hidden overflow-x-auto border-t border-white/[0.06] xl:block">
              <table className="table min-w-[900px]">
                <thead>
                  <tr>
                    <th>名称</th>
                    <th>密钥前缀</th>
                    <th>可用模型</th>
                    <th>限流</th>
                    <th>有效期</th>
                    <th>最近使用</th>
                    <th>状态</th>
                    <th className="text-right">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {keys.map((key) => {
                    const expired = isExpired(key);
                    return (
                      <tr key={key.id} className={cn((!key.enabled || expired) && 'opacity-65')}>
                        <td>
                          <div className="max-w-[180px] truncate font-medium text-slate-200" title={key.name}>
                            {key.name}
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-600">创建于 {formatRelative(key.createdAt)}</div>
                        </td>
                        <td>
                          <code className="rounded-md border border-white/[0.07] bg-black/30 px-1.5 py-0.5 font-mono text-[11.5px] text-slate-300">
                            {key.keyPrefix}…
                          </code>
                        </td>
                        <td>
                          {key.allowedModels.length === 0 ? (
                            <span className="badge badge-neutral">全部模型</span>
                          ) : (
                            <div className="flex max-w-[240px] flex-wrap gap-1">
                              {key.allowedModels.slice(0, 3).map((modelName) => (
                                <span key={modelName} className="badge badge-violet font-mono">
                                  {modelName}
                                </span>
                              ))}
                              {key.allowedModels.length > 3 && (
                                <span
                                  className="badge badge-neutral"
                                  title={key.allowedModels.slice(3).join('、')}
                                >
                                  +{key.allowedModels.length - 3}
                                </span>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="whitespace-nowrap text-xs tabular-nums text-slate-400">
                          {key.rpmLimit ? `${key.rpmLimit} 次/分` : '不限制'}
                        </td>
                        <td className="whitespace-nowrap">
                          {key.expiresAt ? (
                            <div>
                              <div
                                className={cn(
                                  'text-xs tabular-nums',
                                  expired ? 'text-rose-300' : 'text-slate-400',
                                )}
                              >
                                {formatDateTime(key.expiresAt)}
                              </div>
                              <div className="mt-0.5 flex items-center gap-1 text-[11px] text-slate-600">
                                <Clock className="h-3 w-3" />
                                {expired ? '已过期' : `${Math.max(0, Math.ceil((new Date(key.expiresAt).getTime() - Date.now()) / 86_400_000))} 天后过期`}
                              </div>
                            </div>
                          ) : (
                            <span className="text-xs text-slate-500">永不过期</span>
                          )}
                        </td>
                        <td className="whitespace-nowrap text-xs text-slate-400">
                          {formatRelative(key.lastUsedAt)}
                          <div className="mt-0.5 text-[11px] text-amber-200/80 tabular-nums">
                            24h {formatCost(key.cost24h ?? 0)} · 累计 {formatCost(key.totalCost ?? 0)}
                          </div>
                        </td>
                        <td>
                          <div className="flex items-center gap-2">
                            <Toggle
                              checked={key.enabled}
                              onChange={(next) => void handleToggle(key, next)}
                              disabled={togglingId === key.id}
                              label={key.enabled ? '停用密钥' : '启用密钥'}
                              size="sm"
                            />
                            <span
                              className={cn(
                                'badge',
                                !key.enabled ? 'badge-neutral' : expired ? 'badge-danger' : 'badge-success',
                              )}
                            >
                              {!key.enabled ? '已停用' : expired ? '已过期' : '启用中'}
                            </span>
                          </div>
                        </td>
                        <td>
                          <div className="flex items-center justify-end gap-0.5">
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon btn-sm"
                              title="编辑密钥"
                              aria-label="编辑密钥"
                              onClick={() => setModal({ open: true, apiKey: key })}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-icon btn-sm text-rose-400/70 hover:bg-rose-500/10 hover:text-rose-300"
                              title="删除密钥"
                              aria-label="删除密钥"
                              onClick={() => setDeleteTarget(key)}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
          <div className="flex items-start gap-2 text-xs leading-relaxed text-slate-600">
            <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              客户端请求时携带请求头{' '}
              <code className="rounded bg-black/35 px-1.5 py-0.5 font-mono text-[11px] text-slate-400">
                Authorization: Bearer sk-prism-...
              </code>
              （也兼容{' '}
              <code className="rounded bg-black/35 px-1.5 py-0.5 font-mono text-[11px] text-slate-400">x-api-key</code>
              ）。如果密钥泄露，请立即停用或删除并重新创建。
            </span>
          </div>
        </>
      )}

      <KeyFormModal
        open={modal.open}
        apiKey={modal.apiKey}
        models={models}
        onClose={() => setModal({ open: false, apiKey: null })}
        onCreated={(key, name) => {
          setModal({ open: false, apiKey: null });
          setRevealed({ key, name });
          void load(true);
        }}
        onSaved={() => {
          setModal({ open: false, apiKey: null });
          void load(true);
        }}
      />

      {revealed && <KeyRevealModal secret={revealed} onClose={() => setRevealed(null)} />}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="删除 API 密钥？"
        message={
          deleteTarget ? (
            <>
              将删除密钥「{deleteTarget.name}」（{deleteTarget.keyPrefix}…）。使用它的客户端会立即收到 401，且无法恢复。
            </>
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
