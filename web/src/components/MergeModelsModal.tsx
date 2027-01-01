import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Layers } from 'lucide-react';
import { adminApi, getErrorMessage } from '../api';
import { BALANCE_MODE_LABEL, STRATEGY_LABEL } from '../format';
import type { BalanceMode, MergeModelsResult, Model } from '../types';
import { useToast } from './Toast';
import { Field, Modal, Spinner, cn } from './ui';

const MODEL_NAME_RE = /^[A-Za-z0-9@][A-Za-z0-9._:/@-]*$/;

interface Props {
  open: boolean;
  models: Model[];
  initialTargetId?: string | null;
  onClose: () => void;
  onDone: (result: MergeModelsResult) => void;
}

export default function MergeModelsModal({ open, models, initialTargetId, onClose, onDone }: Props) {
  const { toast } = useToast();
  const [targetChoice, setTargetChoice] = useState<string>(''); // model.id or '__new__'
  const [newModelName, setNewModelName] = useState('');
  const [sourceIds, setSourceIds] = useState<Set<string>>(new Set());
  const [balanceMode, setBalanceMode] = useState<BalanceMode | 'none'>('least_inflight');
  const [strategy, setStrategy] = useState<'priority' | 'weighted' | 'round_robin'>('priority');
  const [busy, setBusy] = useState(false);
  const [confirmStep, setConfirmStep] = useState(false);

  // Keep latest list in a ref so background polling refreshes don't wipe user's selection/form state.
  const modelsRef = useRef(models);
  modelsRef.current = models;

  useEffect(() => {
    if (!open) return;
    const list = modelsRef.current;
    const target = (initialTargetId && list.find((m) => m.id === initialTargetId)) || list[0] || null;
    setTargetChoice(target ? target.id : '__new__');
    setNewModelName('');
    setSourceIds(new Set());
    setBalanceMode('least_inflight');
    setStrategy(target?.strategy ?? 'priority');
    setBusy(false);
    setConfirmStep(false);
  }, [open, initialTargetId]);

  const targetModel = useMemo(
    () => (targetChoice === '__new__' ? null : models.find((m) => m.id === targetChoice) ?? null),
    [models, targetChoice],
  );

  // Source candidates exclude the current target model (target's routes are automatically kept).
  const candidates = useMemo(
    () => models.filter((m) => m.id !== targetChoice),
    [models, targetChoice],
  );

  const targetLabel = targetModel ? targetModel.name : newModelName.trim() || '（请填写统一模型名）';

  const toggleSource = (id: string) => {
    setConfirmStep(false);
    setSourceIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const submit = async () => {
    if (busy) return;
    const sources = [...sourceIds];
    if (sources.length === 0) {
      toast('请勾选至少一个要并入的源模型（目标模型本身的线路会自动保留）。', 'info');
      return;
    }
    if (!targetModel) {
      if (!newModelName.trim() || !MODEL_NAME_RE.test(newModelName.trim())) {
        toast('请填写合法的统一模型名（字母数字及 . _ : / @ -）', 'error');
        return;
      }
    }

    if (!confirmStep) {
      setConfirmStep(true);
      return;
    }

    setBusy(true);
    try {
      const res = await adminApi.mergeModels({
        sourceModelIds: sources,
        ...(targetModel ? { targetModelId: targetModel.id } : { newModelName: newModelName.trim() }),
        balanceMode: balanceMode === 'none' ? null : balanceMode,
        ...(balanceMode === 'none' ? { strategy } : {}),
      });
      toast(
        `已收拢为「${res.target.name}」：并入 ${res.movedRoutes} 条线路，清理 ${res.removedModels} 个源模型`,
        'success',
      );
      onDone(res);
      onClose();
    } catch (error) {
      toast(getErrorMessage(error), 'error');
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
      title="收拢合并模型（一对多池化）"
      description="把多个模型的线路合并到一个对外模型名下，客户端只用一个模型名即可自动在多家上游间负载均衡与故障切换。"
      size="lg"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className={cn('btn', confirmStep ? 'btn-danger' : 'btn-primary')}
            onClick={() => void submit()}
            disabled={busy}
          >
            {busy ? <Spinner className="h-3.5 w-3.5" /> : <Layers className="h-3.5 w-3.5" />}
            {busy
              ? '正在合并…'
              : confirmStep
                ? `确认合并 ${sourceIds.size} 个模型并删除原模型？`
                : '收拢合并'}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="收拢到哪个对外模型" required>
            <select
              className="select"
              value={targetChoice}
              onChange={(e) => {
                setTargetChoice(e.target.value);
                setConfirmStep(false);
                setSourceIds((prev) => {
                  const next = new Set(prev);
                  next.delete(e.target.value);
                  return next;
                });
              }}
            >
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  现有模型：{m.name}（已有 {m.routes.length} 条线路）
                </option>
              ))}
              <option value="__new__">＋ 新建一个统一模型名…</option>
            </select>
          </Field>

          {targetModel ? (
            <Field label="负载均衡方式（合并后生效）">
              <select
                className="select"
                value={balanceMode}
                onChange={(e) => setBalanceMode(e.target.value as BalanceMode | 'none')}
              >
                <option value="least_inflight">自适应均衡（最少在途，推荐）</option>
                <option value="weighted">{BALANCE_MODE_LABEL.weighted}</option>
                <option value="round_robin">{BALANCE_MODE_LABEL.round_robin}</option>
                <option value="none">不开启负载均衡（使用原路由策略）</option>
              </select>
            </Field>
          ) : (
            <Field label="负载均衡方式" hint="新模型默认开启所选负载均衡。">
              <select
                className="select"
                value={balanceMode}
                onChange={(e) => setBalanceMode(e.target.value as BalanceMode | 'none')}
              >
                <option value="least_inflight">自适应均衡（最少在途，推荐）</option>
                <option value="weighted">{BALANCE_MODE_LABEL.weighted}</option>
                <option value="round_robin">{BALANCE_MODE_LABEL.round_robin}</option>
                <option value="none">不开启（按下方主备策略）</option>
              </select>
            </Field>
          )}
        </div>

        {!targetModel && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="新的统一对外模型名" required hint="客户端以后只用这个名字调用。">
              <input
                className="input input-mono"
                value={newModelName}
                onChange={(e) => {
                  setNewModelName(e.target.value);
                  setConfirmStep(false);
                }}
                placeholder="例如 unified-gpt"
              />
            </Field>
            <Field label="主备路由策略（仅关闭负载均衡时）">
              <select
                className="select"
                value={strategy}
                onChange={(e) => setStrategy(e.target.value as typeof strategy)}
              >
                <option value="priority">{STRATEGY_LABEL.priority}</option>
                <option value="weighted">{STRATEGY_LABEL.weighted}</option>
                <option value="round_robin">{STRATEGY_LABEL.round_robin}</option>
              </select>
            </Field>
          </div>
        )}

        <div>
          <div className="mb-2 flex items-center justify-between text-xs">
            <span className="font-medium text-slate-300">选择要并入的模型（可多选）</span>
            <span className="text-slate-500">
              目标「{targetLabel}」自带线路自动保留 · 已选 {sourceIds.size} 个并入
            </span>
          </div>
          {candidates.length === 0 ? (
            <div className="rounded-xl border border-white/[0.07] p-6 text-center text-xs text-slate-500">
              没有其它可并入的模型。
            </div>
          ) : (
            <div className="space-y-1.5 rounded-xl border border-white/[0.08] p-2">
              {candidates.map((m) => {
                const checked = sourceIds.has(m.id);
                const provs = [...new Set(m.routes.map((r) => r.providerName))].join('、');
                return (
                  <label
                    key={m.id}
                    className={cn(
                      'flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 transition-colors',
                      checked ? 'border-violet-400/40 bg-violet-500/[0.08]' : 'border-transparent hover:bg-white/[0.03]',
                    )}
                  >
                    <input type="checkbox" className="checkbox" checked={checked} onChange={() => toggleSource(m.id)} />
                    <div className="min-w-0 flex-1">
                      <div className="font-mono text-[12.5px] font-medium text-slate-100">{m.name}</div>
                      <div className="mt-0.5 truncate text-[11px] text-slate-500">
                        {m.routes.length} 条线路{provs ? ` · 供应商：${provs}` : ''}
                      </div>
                    </div>
                    {checked && <span className="badge badge-violet">并入</span>}
                  </label>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex items-start gap-2 rounded-xl border border-amber-400/20 bg-amber-400/[0.06] px-3 py-2.5 text-[11.5px] leading-relaxed text-amber-100/85">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
          <span>
            合并后源模型会被删除，线路统一归到目标模型下（供应商与上游模型完全相同的重复线路会自动去重）。如果客户端或 API 密钥白名单里填过源模型名，密钥白名单会自动改为目标模型名，但客户端调用的 <code className="font-mono">model</code> 名请同步改为目标模型名。
          </span>
        </div>
      </div>
    </Modal>
  );
}
