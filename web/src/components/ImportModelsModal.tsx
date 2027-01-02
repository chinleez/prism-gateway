import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Layers, RefreshCw, Search } from 'lucide-react';
import { adminApi, getErrorMessage } from '../api';
import { STRATEGY_LABEL } from '../format';
import type { BalanceMode, ImportModelsResult, Model, Provider, RoutingStrategy } from '../types';
import { useToast } from './Toast';
import { Field, Modal, Segmented, Spinner, cn } from './ui';

type FilterKind = 'all' | 'chat' | 'embed';

function isChatLike(id: string): boolean {
  return !/(embed|bge-|gte-|rerank|whisper|tts|transcribe|audio|image|dall-e|flux|sora|video|moderation)/i.test(id);
}

interface ItemMeta {
  publicName: string;
  disabled: boolean;
  badge: string;
  badgeTone: string;
}

interface Props {
  provider: Provider | null;
  onClose: () => void;
  onDone: (result?: ImportModelsResult) => void;
  onGoToModels?: () => void;
}

export default function ImportModelsModal({ provider, onClose, onDone, onGoToModels }: Props) {
  const { toast } = useToast();
  const [remoteModels, setRemoteModels] = useState<string[]>([]);
  const [endpointsMap, setEndpointsMap] = useState<Record<string, string[]>>({});
  const [existingModels, setExistingModels] = useState<Model[]>([]);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [filterKind, setFilterKind] = useState<FilterKind>('chat');
  const [attachToExisting, setAttachToExisting] = useState(true);
  const [modelStrategy, setModelStrategy] = useState<RoutingStrategy>('priority');
  const [priority, setPriority] = useState('1');
  const [weight, setWeight] = useState('1');
  const [namePrefix, setNamePrefix] = useState('');
  const [targetModelName, setTargetModelName] = useState('');
  const [balanceMode, setBalanceMode] = useState('');
  const [importing, setImporting] = useState(false);
  const [summary, setSummary] = useState<ImportModelsResult | null>(null);
  const [manualId, setManualId] = useState('');

  const seqRef = useRef(0);
  const open = Boolean(provider);

  const metaFor = useCallback(
    (upstreamId: string, attach: boolean, prefix: string, existing: Model[]): ItemMeta => {
      const publicName = `${prefix.trim()}${upstreamId}`.trim();
      const targetModel = existing.find((m) => m.name.toLowerCase() === publicName.toLowerCase());
      const alreadyBound =
        targetModel?.routes.some((r) => r.providerId === provider?.id && r.upstreamModel === upstreamId) ?? false;
      if (alreadyBound) {
        return { publicName, disabled: true, badge: '已绑定', badgeTone: 'badge-neutral' };
      }
      if (targetModel) {
        if (!attach) return { publicName, disabled: true, badge: '已有模型·跳过', badgeTone: 'badge-neutral' };
        return { publicName, disabled: false, badge: '追加线路', badgeTone: 'badge-violet' };
      }
      return { publicName, disabled: false, badge: '新建模型', badgeTone: 'badge-info' };
    },
    [provider?.id],
  );

  const load = useCallback(
    async (targetProvider: Provider) => {
      const seq = ++seqRef.current;
      setLoading(true);
      setFetchError(null);
      try {
        const [remote, existing] = await Promise.all([
          adminApi.remoteModels(targetProvider.id),
          adminApi.listModels().catch(() => [] as Model[]),
        ]);
        if (seq !== seqRef.current) return;
        const list = [...new Set(remote.models)].sort((a, b) => a.localeCompare(b));
        setRemoteModels(list);
        setEndpointsMap(remote.endpoints ?? {});
        setExistingModels(existing);
        // Preselect chat-like models that are actionable.
        const initial = new Set<string>();
        for (const id of list) {
          const meta = metaFor(id, true, '', existing);
          if (!meta.disabled && isChatLike(id)) initial.add(id);
        }
        // If all returned items look non-chat, preselect actionable ones anyway so user sees a sensible default.
        if (initial.size === 0) {
          for (const id of list) {
            const meta = metaFor(id, true, '', existing);
            if (!meta.disabled) initial.add(id);
          }
        }
        setSelected(initial);
        setFilterKind('chat');
      } catch (error) {
        if (seq !== seqRef.current) return;
        setRemoteModels([]);
        setEndpointsMap({});
        setFetchError(getErrorMessage(error));
      } finally {
        if (seq === seqRef.current) setLoading(false);
      }
    },
    [metaFor],
  );

  useEffect(() => {
    if (!provider) return;
    setSelected(new Set());
    setSearch('');
    setFilterKind('chat');
    setAttachToExisting(true);
    setModelStrategy('priority');
    setPriority('1');
    setWeight('1');
    setNamePrefix('');
    setTargetModelName('');
    setBalanceMode('');
    setSummary(null);
    setManualId('');
    void load(provider);
  }, [provider, load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return remoteModels.filter((id) => {
      if (q && !id.toLowerCase().includes(q)) return false;
      if (filterKind === 'chat' && !isChatLike(id)) return false;
      if (filterKind === 'embed' && isChatLike(id)) return false;
      return true;
    });
  }, [remoteModels, search, filterKind]);

  // Prune selection whenever settings make some items non-actionable.
  useEffect(() => {
    setSelected((prev) => {
      const next = new Set<string>();
      for (const id of prev) {
        if (!metaFor(id, attachToExisting, namePrefix, existingModels).disabled) next.add(id);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [attachToExisting, namePrefix, existingModels, metaFor]);

  const toggleOne = (id: string) => {
    const meta = metaFor(id, attachToExisting, namePrefix, existingModels);
    if (meta.disabled) return;
    setSummary(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectFiltered = (all: boolean) => {
    setSummary(null);
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of filtered) {
        const meta = metaFor(id, attachToExisting, namePrefix, existingModels);
        if (meta.disabled) continue;
        if (all) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const addManualId = () => {
    const ids = manualId
      .split(/[\s,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length === 0) return;
    setSummary(null);
    setRemoteModels((prev) => [...new Set([...prev, ...ids])].sort((a, b) => a.localeCompare(b)));
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (!metaFor(id, attachToExisting, namePrefix, existingModels).disabled) next.add(id);
      }
      return next;
    });
    setManualId('');
    setFilterKind('all');
    setSearch('');
  };

  const handleImport = async () => {
    if (!provider || importing || selected.size === 0) return;
    const pNum = Number(priority);
    const wNum = Number(weight);
    if (!/^\d+$/.test(priority.trim()) || !Number.isInteger(pNum) || pNum < 1 || pNum > 9999) {
      toast('优先级需为 1–9999 的整数', 'error');
      return;
    }
    if (!/^\d+$/.test(weight.trim()) || !Number.isInteger(wNum) || wNum < 1 || wNum > 1000) {
      toast('权重需为 1–1000 的整数', 'error');
      return;
    }
    setImporting(true);
    try {
      const res = await adminApi.importModels(provider.id, {
        upstreamModels: [...selected],
        attachToExisting,
        modelStrategy,
        priority: pNum,
        weight: wNum,
        namePrefix: namePrefix.trim(),
        targetModelName: targetModelName.trim() || undefined,
        balanceMode: (balanceMode || undefined) as BalanceMode | undefined,
        modelEndpoints: Object.keys(endpointsMap).length > 0 ? endpointsMap : undefined,
      });
      setSummary(res);
      if (res.counts.failed === 0) {
        toast(
          `导入成功：新建 ${res.counts.created} 个模型，追加 ${res.counts.appended} 条线路${res.counts.skipped > 0 ? `，跳过 ${res.counts.skipped} 项` : ''}`,
          'success',
        );
        onDone(res);
        onClose();
      } else {
        toast(`已导入 ${res.counts.imported} 个，另有 ${res.counts.failed} 个失败（可修改前缀后重试失败项）`, 'info');
        // Remove already imported items from selection so retry only targets failures.
        const okModels = new Set(res.imported.map((i) => i.upstreamModel));
        setSelected((prev) => new Set([...prev].filter((id) => !okModels.has(id))));
      }
    } catch (error) {
      toast(getErrorMessage(error), 'error');
    } finally {
      setImporting(false);
    }
  };

  const footer = (
    <div className="flex w-full flex-wrap items-center justify-end gap-2">
      <span className="mr-auto text-xs text-slate-400">已选 {selected.size} 个</span>
      {onGoToModels && (
        <button type="button" className="btn btn-ghost" onClick={onGoToModels} disabled={importing}>
          去「模型与线路」看看
        </button>
      )}
      <button type="button" className="btn btn-secondary" onClick={() => onClose()} disabled={importing}>
        取消
      </button>
      {summary && summary.counts.failed > 0 ? (
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => {
            onDone(summary);
            onClose();
          }}
        >
          完成并查看模型
        </button>
      ) : null}
      <button
        type="button"
        className="btn btn-primary"
        onClick={() => void handleImport()}
        disabled={importing || selected.size === 0}
      >
        {importing ? <Spinner className="h-4 w-4" /> : <Layers className="h-4 w-4" />}
        {importing ? '正在导入…' : `导入所选 (${selected.size})`}
      </button>
    </div>
  );

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!importing) onClose();
      }}
      title="批量拉取并导入模型"
      size="xl"
      footer={footer}
    >
      <div className="space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
          <span className="truncate font-mono">{provider?.baseUrl}</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => provider && void load(provider)}
            disabled={loading || importing}
          >
            <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin-slow')} />
            重新拉取
          </button>
        </div>

        {fetchError && (
          <div className="rounded-xl border border-rose-400/25 bg-rose-500/[0.07] px-3.5 py-3 text-xs leading-relaxed text-rose-200">
            <div className="flex items-start gap-2">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
              <div>
                <div className="font-medium">自动拉取模型列表失败</div>
                <p className="mt-1 text-rose-200/80">{fetchError}</p>
                <p className="mt-1 text-slate-400">可在下方手动输入上游模型 ID 添加，或点「重新拉取」重试。</p>
              </div>
            </div>
          </div>
        )}

        {summary && summary.counts.failed > 0 && (
          <div className="rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-3.5 py-2.5 text-xs text-amber-100/90">
            <div className="flex items-center gap-1.5 font-medium">
              <CheckCircle2 className="h-4 w-4 text-emerald-300" />
              已导入 {summary.counts.imported} 个，跳过 {summary.counts.skipped} 个，{summary.counts.failed} 个失败：
            </div>
            <ul className="mt-1.5 max-h-24 space-y-0.5 overflow-y-auto pl-5 text-[11px] text-rose-200/90">
              {summary.failed.map((f, i) => (
                <li key={i} className="font-mono">
                  {f.model}：{f.message}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Search, filter, select-all controls */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              className="input pl-8"
              placeholder="搜索模型名…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <Segmented<FilterKind>
            value={filterKind}
            onChange={setFilterKind}
            options={[
              { value: 'chat', label: '对话模型' },
              { value: 'all', label: '全部' },
              { value: 'embed', label: '向量/重排' },
            ]}
          />
          <div className="flex items-center gap-1">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => selectFiltered(true)} disabled={loading}>
              全选筛选
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => selectFiltered(false)} disabled={loading}>
              清除筛选
            </button>
          </div>
        </div>

        {/* Model multi-select grid */}
        <div className="overflow-hidden rounded-xl border border-white/[0.08]">
          <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] bg-white/[0.02] px-3 py-2 text-[11px] text-slate-500">
            <span>
              {loading ? '正在拉取…' : `显示 ${filtered.length} / 共 ${remoteModels.length} 个模型`}
            </span>
            <span>同名对外模型可自动聚合多条上游线路</span>
          </div>

          {loading ? (
            <div className="flex items-center justify-center gap-2 py-14 text-xs text-slate-500">
              <Spinner className="h-4 w-4 text-violet-300" />
              正在从供应商拉取模型列表…
            </div>
          ) : filtered.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-500">
              {remoteModels.length === 0 ? '上游未返回模型列表，可在下方手动输入模型 ID。' : '没有符合当前搜索/筛选条件的模型。'}
            </div>
          ) : (
            <div className="scroll-thin grid max-h-[36vh] gap-1.5 overflow-y-auto p-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {filtered.map((id) => {
                const meta = metaFor(id, attachToExisting, namePrefix, existingModels);
                const checked = selected.has(id);
                return (
                  <label
                    key={id}
                    className={cn(
                      'flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2 transition-colors',
                      meta.disabled && 'cursor-not-allowed opacity-55',
                      !meta.disabled && checked
                        ? 'border-violet-400/40 bg-violet-500/[0.08]'
                        : 'border-white/[0.06] bg-black/10 hover:border-white/[0.16]',
                    )}
                    title={meta.publicName !== id ? `对外模型名：${meta.publicName}` : id}
                  >
                    <input
                      type="checkbox"
                      className="checkbox"
                      checked={checked}
                      disabled={meta.disabled || importing}
                      onChange={() => toggleOne(id)}
                    />
                    <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-slate-200" title={id}>{id}</span>
                    <span className={cn('badge shrink-0', meta.badgeTone)}>{meta.badge}</span>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        {/* Manual add row */}
        <div className="flex gap-2">
          <input
            className="input input-mono flex-1 text-xs"
            value={manualId}
            onChange={(e) => setManualId(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                addManualId();
              }
            }}
            placeholder="手动补充上游模型 ID（可空格或逗号分隔多个，回车添加）"
          />
          <button type="button" className="btn btn-secondary shrink-0" onClick={addManualId} disabled={importing}>
            添加并勾选
          </button>
        </div>

        {/* Import settings */}
        <div className="grid gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3.5 sm:grid-cols-4">
          <div className="sm:col-span-2">
            <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-slate-300">
              <span>同名对外模型已存在时</span>
              <span className="text-[11px] font-normal text-slate-500">追加线路可汇聚多供应商额度</span>
            </div>
            <Segmented
              fullWidth
              value={attachToExisting ? 'append' : 'skip'}
              onChange={(v) => setAttachToExisting(v === 'append')}
              options={[
                { value: 'append', label: '追加线路（推荐）' },
                { value: 'skip', label: '跳过已有' },
              ]}
            />
          </div>
          <div className="sm:col-span-2">
            <div className="mb-1.5 text-xs font-medium text-slate-300">新建模型的路由策略</div>
            <select
              className="select"
              value={modelStrategy}
              onChange={(e) => setModelStrategy(e.target.value as RoutingStrategy)}
            >
              <option value="priority">{STRATEGY_LABEL.priority}</option>
              <option value="weighted">{STRATEGY_LABEL.weighted}</option>
              <option value="round_robin">{STRATEGY_LABEL.round_robin}</option>
            </select>
          </div>
          <div className="sm:col-span-2 grid grid-cols-2 gap-3">
            <Field label="线路优先级">
              <input
                className="input input-mono"
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
                inputMode="numeric"
              />
            </Field>
            <Field label="权重">
              <input
                className="input input-mono"
                value={weight}
                onChange={(e) => setWeight(e.target.value)}
                inputMode="numeric"
              />
            </Field>
          </div>
          <div className="sm:col-span-2">
            <Field label="收拢为统一对外模型名（可选）" hint="填入后把本次勾选的多个上游模型全部挂到这一个对外模型名下（1对多）。">
              <input
                className="input input-mono"
                value={targetModelName}
                onChange={(e) => setTargetModelName(e.target.value)}
                placeholder="留空则按上游名各建模型"
              />
            </Field>
          </div>
          <div className="sm:col-span-2">
            <Field label="负载均衡模式（可选）" hint="选定后目标模型开启多线路负载均衡。">
              <select className="select" value={balanceMode} onChange={(e) => setBalanceMode(e.target.value)}>
                <option value="">默认（优先级主备）</option>
                <option value="least_inflight">自适应均衡（最少在途）</option>
                <option value="weighted">按权重均衡</option>
                <option value="round_robin">轮询均衡</option>
              </select>
            </Field>
          </div>
          <div className="sm:col-span-2">
            <Field label="对外名称前缀（可选，未填统一名时生效）" hint="默认与上游同名，填如 rp/ 可加来源前缀。">
              <input
                className="input input-mono"
                value={namePrefix}
                onChange={(e) => setNamePrefix(e.target.value)}
                placeholder="留空"
              />
            </Field>
          </div>
          {provider && !provider.enabled && (
            <div className="sm:col-span-4 text-[11px] text-amber-200/80">
              提示：该供应商当前为「已停用」状态，导入的线路会在你启用该供应商后参与调度。
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
