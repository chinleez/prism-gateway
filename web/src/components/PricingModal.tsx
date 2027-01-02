import { useEffect, useMemo, useRef, useState } from 'react';
import { Coins, Sparkles } from 'lucide-react';
import { adminApi, getErrorMessage } from '../api';
import { USD_TO_CNY_RATE, formatCost, formatUnitPrice } from '../format';
import type { Model } from '../types';
import { useToast } from './Toast';
import { Field, Modal, Spinner, cn } from './ui';

interface Props {
  model: Model | null;
  onClose: () => void;
  onSaved: () => void;
}

function numToStr(value: number | null | undefined): string {
  return value === null || value === undefined ? '' : String(Number(value.toFixed(6)));
}

export default function PricingModal({ model, onClose, onSaved }: Props) {
  const { toast } = useToast();
  const [priceInput, setPriceInput] = useState('');
  const [priceOutput, setPriceOutput] = useState('');
  const [priceCacheRead, setPriceCacheRead] = useState('');
  const [priceCacheWrite, setPriceCacheWrite] = useState('');
  const [matchUpstream, setMatchUpstream] = useState('');
  const [presetHint, setPresetHint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [lookingUp, setLookingUp] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  // Only initialize when switching to another model or opening a different model, never on background polls.
  const modelRef = useRef(model);
  modelRef.current = model;

  useEffect(() => {
    const m = modelRef.current;
    if (!m) return;
    setPriceInput(numToStr(m.priceInput ?? m.effectivePrice?.input ?? null));
    setPriceOutput(numToStr(m.priceOutput ?? m.effectivePrice?.output ?? null));
    setPriceCacheRead(numToStr(m.priceCacheRead ?? m.effectivePrice?.cacheRead ?? null));
    setPriceCacheWrite(numToStr(m.priceCacheWrite ?? m.effectivePrice?.cacheWrite ?? null));
    setMatchUpstream('');
    setPresetHint(
      m.effectivePrice
        ? m.effectivePrice.source === 'custom'
          ? '当前使用手动自定义单价（优先级最高，不会随自动同步改变）'
          : m.effectivePrice.source === 'openrouter'
            ? `当前使用 OpenRouter 实时价目（匹配模型：${m.effectivePrice.matchedBy}）`
            : `未在 OpenRouter 匹配到该模型，当前按内置兜底参考价计费（可能与现价不同，规则：${m.effectivePrice.matchedBy}）`
        : '未匹配到价格，当前请求不计入费用；可手动填写下方单价。',
    );
    setBusy(false);
    setErrors({});
  }, [model?.id]);

  const upstreamOptions = useMemo(() => {
    if (!model) return [];
    return [...new Set(model.routes.map((r) => r.upstreamModel).filter(Boolean))];
  }, [model]);

  const preview = useMemo(() => {
    const pi = Number.parseFloat(priceInput);
    const po = Number.parseFloat(priceOutput);
    if (!Number.isFinite(pi) || !Number.isFinite(po) || pi < 0 || po < 0) return null;
    const cr = priceCacheRead.trim() ? Number.parseFloat(priceCacheRead) : pi;
    const cw = priceCacheWrite.trim() ? Number.parseFloat(priceCacheWrite) : pi;
    const usd = (1_000_000 * pi + 200_000 * po) / 1_000_000;
    const cacheExampleUsd = (500_000 * pi + 500_000 * (Number.isFinite(cr) ? cr : pi) + 200_000 * po) / 1_000_000;
    return { usd, cacheExampleUsd, cacheReadUsed: Number.isFinite(cr) ? cr : pi, cacheWriteUsed: Number.isFinite(cw) ? cw : pi };
  }, [priceInput, priceOutput, priceCacheRead, priceCacheWrite]);

  if (!model) return null;

  const parseNum = (raw: string): number | null => {
    if (!raw.trim()) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : NaN;
  };

  const applyLookupResult = (match: { source?: 'openrouter' | 'preset'; matchedBy: string; price: { input: number; output: number; cacheRead: number; cacheWrite: number } } | null) => {
    if (!match) {
      toast('OpenRouter 与内置参考价都没有匹配到该模型，请手动填写单价。', 'info');
      return false;
    }
    setPriceInput(numToStr(match.price.input));
    setPriceOutput(numToStr(match.price.output));
    setPriceCacheRead(numToStr(match.price.cacheRead));
    setPriceCacheWrite(numToStr(match.price.cacheWrite));
    setPresetHint(
      match.source === 'openrouter'
        ? `已从 OpenRouter 实时价目填入（来源模型：${match.matchedBy}），点击「保存单价」后作为自定义单价固定生效。`
        : `OpenRouter 未匹配到该模型，已填入内置兜底参考价（规则：${match.matchedBy}），请核对后再保存。`,
    );
    setErrors({});
    return true;
  };

  const handleLookup = async () => {
    if (lookingUp) return;
    setLookingUp(true);
    try {
      let res = await adminApi.lookupPricePreset({ name: model.name, upstream: matchUpstream });
      if (res.match?.source !== 'openrouter') {
        try {
          await adminApi.syncOpenRouterPrices();
          res = await adminApi.lookupPricePreset({ name: model.name, upstream: matchUpstream });
        } catch {
          // Keep offline fallback if sync failed.
        }
      }
      applyLookupResult(res.match);
    } catch (error) {
      toast(getErrorMessage(error), 'error');
    } finally {
      setLookingUp(false);
    }
  };

  const saveCustom = async () => {
    const pi = parseNum(priceInput);
    const po = parseNum(priceOutput);
    const cr = parseNum(priceCacheRead);
    const cw = parseNum(priceCacheWrite);
    const nextErrors: Record<string, string> = {};
    if (pi === null && po === null && !priceCacheRead.trim() && !priceCacheWrite.trim()) {
      // Clear custom -> auto preset.
      setBusy(true);
      try {
        await adminApi.updateModel(model.id, { priceInput: null, priceOutput: null, priceCacheRead: null, priceCacheWrite: null });
        toast(`已恢复「${model.name}」自动价格（优先 OpenRouter 实时价目）`, 'success');
        onSaved();
        onClose();
      } catch (error) {
        toast(getErrorMessage(error), 'error');
      } finally {
        setBusy(false);
      }
      return;
    }
    if ((pi === null) !== (po === null)) {
      nextErrors.priceInput = '输入与输出单价需同时填写，或全部留空';
      nextErrors.priceOutput = '输入与输出单价需同时填写，或全部留空';
    }
    for (const [key, val] of [['priceInput', pi], ['priceOutput', po], ['priceCacheRead', cr], ['priceCacheWrite', cw]] as const) {
      if (val !== null && (!Number.isFinite(val) || val < 0 || val > 1_000_000)) {
        nextErrors[key] = '请输入 0 ~ 1,000,000 之间的数字';
      }
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    setBusy(true);
    try {
      await adminApi.updateModel(model.id, {
        priceInput: pi,
        priceOutput: po,
        priceCacheRead: cr,
        priceCacheWrite: cw,
      });
      toast(`已保存「${model.name}」的自定义单价（USD / 1M tokens）`, 'success');
      onSaved();
      onClose();
    } catch (error) {
      toast(getErrorMessage(error), 'error');
    } finally {
      setBusy(false);
    }
  };

  const resetAuto = async () => {
    setBusy(true);
    try {
      await adminApi.updateModel(model.id, { priceInput: null, priceOutput: null, priceCacheRead: null, priceCacheWrite: null });
      toast(`「${model.name}」已恢复自动价格（优先 OpenRouter 实时价目），仅对之后的请求生效`, 'success');
      onSaved();
      onClose();
    } catch (error) {
      toast(getErrorMessage(error), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={Boolean(model)}
      onClose={() => {
        if (!busy) onClose();
      }}
      title={`Token 单价设置 · ${model.name}`}
      description="单位：美元（USD）/ 每 100 万（1M）tokens。保存后立即对之后的新请求生效，历史请求费用不回溯修改。"
      size="lg"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void resetAuto()} disabled={busy}>
            恢复自动价格
          </button>
          <div className="flex items-center gap-2">
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>
              取消
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void saveCustom()} disabled={busy}>
              {busy ? <Spinner className="h-3.5 w-3.5" /> : <Coins className="h-3.5 w-3.5" />}
              保存单价
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {presetHint && (
          <div
            className={cn(
              'rounded-xl border px-3 py-2 text-xs leading-relaxed',
              model.effectivePrice && model.effectivePrice.source !== 'preset'
                ? 'border-emerald-400/20 bg-emerald-400/[0.06] text-emerald-200/90'
                : 'border-amber-400/25 bg-amber-400/[0.07] text-amber-100/90',
            )}
          >
            {presetHint}
          </div>
        )}

        <div className="flex flex-wrap items-end gap-2 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
          <div className="min-w-[200px] flex-1">
            <div className="label">从 OpenRouter 实时价目匹配</div>
            <select className="select" value={matchUpstream} onChange={(e) => setMatchUpstream(e.target.value)}>
              <option value="">优先按上游模型名，其次对外模型名</option>
              {upstreamOptions.map((u) => (
                <option key={u} value={u}>
                  指定上游模型：{u}
                </option>
              ))}
            </select>
          </div>
          <button type="button" className="btn btn-secondary" onClick={() => void handleLookup()} disabled={lookingUp}>
            {lookingUp ? <Spinner className="h-3.5 w-3.5" /> : <Sparkles className="h-3.5 w-3.5" />}
            拉取 OpenRouter 价格
          </button>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="输入单价（未命中缓存部分）" required error={errors.priceInput} hint="USD / 1M tokens，例如 GPT-4o 为 2.5">
            <input
              className={cn('input input-mono', errors.priceInput && 'is-invalid')}
              value={priceInput}
              onChange={(e) => setPriceInput(e.target.value)}
              placeholder="例如 2.5"
              inputMode="decimal"
            />
          </Field>
          <Field label="输出单价" required error={errors.priceOutput} hint="USD / 1M tokens，例如 GPT-4o 为 10">
            <input
              className={cn('input input-mono', errors.priceOutput && 'is-invalid')}
              value={priceOutput}
              onChange={(e) => setPriceOutput(e.target.value)}
              placeholder="例如 10"
              inputMode="decimal"
            />
          </Field>
          <Field label="缓存命中读取单价（可选）" error={errors.priceCacheRead} hint="留空则按输入单价计；通常约为输入价的 1/10">
            <input
              className={cn('input input-mono', errors.priceCacheRead && 'is-invalid')}
              value={priceCacheRead}
              onChange={(e) => setPriceCacheRead(e.target.value)}
              placeholder="留空 = 输入单价"
              inputMode="decimal"
            />
          </Field>
          <Field label="缓存写入单价（可选）" error={errors.priceCacheWrite} hint="留空则按输入单价计；Anthropic 通常为输入价 1.25 倍">
            <input
              className={cn('input input-mono', errors.priceCacheWrite && 'is-invalid')}
              value={priceCacheWrite}
              onChange={(e) => setPriceCacheWrite(e.target.value)}
              placeholder="留空 = 输入单价"
              inputMode="decimal"
            />
          </Field>
        </div>

        {preview ? (
          <div className="rounded-xl border border-amber-400/20 bg-amber-400/[0.05] px-3.5 py-3 text-xs text-amber-100/90">
            <div>
              费用预估：每 <span className="font-mono">1M</span> 输入 + <span className="font-mono">200k</span> 输出约{' '}
              <strong className="font-mono">{formatCost(preview.usd)}</strong>（≈ ¥{(preview.usd * USD_TO_CNY_RATE).toFixed(2)}）
            </div>
            <div className="mt-1 text-[11.5px] text-amber-100/65">
              若其中 50% 输入命中缓存（读取 ${formatUnitPrice(preview.cacheReadUsed)} / 1M）：同量请求约{' '}
              <span className="font-mono">{formatCost(preview.cacheExampleUsd)}</span>
            </div>
          </div>
        ) : (
          <div className="text-xs text-slate-500">填写有效的输入与输出单价后可预览费用。</div>
        )}

        <p className="text-[11.5px] leading-relaxed text-slate-500">
          提示：输入与输出单价都留空保存即清除手动单价，恢复自动价格（优先使用 OpenRouter 同步价目）。费用按每条请求实际上报的 usage 在记账时刻逐笔计算，手动保存单价不会影响已记账的历史请求。
        </p>
      </div>
    </Modal>
  );
}
