import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  GitBranch,
  RefreshCw,
  Rocket,
  Sparkles,
} from 'lucide-react';
import { adminApi, getErrorMessage } from '../api';
import { formatDateTime, formatRelative } from '../format';
import type { UpdateStatus } from '../types';
import { useToast } from './Toast';
import { CopyButton, Modal, Spinner, cn } from './ui';

const RAW_INSTALL_URL = 'https://raw.githubusercontent.com/chinleez/prism-gateway/main/install.sh';
const INSTALL_CMD = `curl -fsSL ${RAW_INSTALL_URL} | bash`;
const INSTALL_LAN_CMD = `curl -fsSL ${RAW_INSTALL_URL} | bash -s -- --password '请改成你的密码'`;

interface Props {
  open: boolean;
  onClose: () => void;
  onStatusLoaded?: (status: UpdateStatus) => void;
}

export default function UpdateModal({ open, onClose, onStatusLoaded }: Props) {
  const { toast } = useToast();
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const logRef = useRef<HTMLDivElement | null>(null);

  const applyStatus = useCallback(
    (next: UpdateStatus) => {
      setStatus(next);
      onStatusLoaded?.(next);
    },
    [onStatusLoaded],
  );

  const checkNow = useCallback(
    async (force: boolean) => {
      setChecking(true);
      setActionError(null);
      try {
        const next = force ? await adminApi.checkUpdates() : await adminApi.getUpdateStatus(false);
        applyStatus(next);
      } catch (error) {
        setActionError(getErrorMessage(error));
      } finally {
        setChecking(false);
      }
    },
    [applyStatus],
  );

  useEffect(() => {
    if (!open) return;
    setConfirmRestart(false);
    setActionError(null);
    void checkNow(false);
  }, [open, checkNow]);

  const jobState = status?.job.state;
  useEffect(() => {
    if (!open || jobState !== 'running') return;
    const id = window.setInterval(() => {
      adminApi
        .getUpdateStatus(false)
        .then((next) => applyStatus(next))
        .catch(() => undefined);
    }, 1000);
    return () => window.clearInterval(id);
  }, [open, jobState, applyStatus]);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [status?.job.logs.length]);

  const handlePull = async () => {
    setActionError(null);
    setConfirmRestart(false);
    try {
      await adminApi.startUpdatePull();
      const next = await adminApi.getUpdateStatus(false);
      applyStatus(next);
      toast('已开始从 GitHub 拉取并构建更新', 'info');
    } catch (error) {
      const message = getErrorMessage(error);
      setActionError(message);
      toast(message, 'error');
      void checkNow(false);
    }
  };

  const handleRestart = async () => {
    if (!confirmRestart) {
      setConfirmRestart(true);
      return;
    }
    setRestarting(true);
    setActionError(null);
    try {
      await adminApi.restartForUpdate();
    } catch (error) {
      setRestarting(false);
      setConfirmRestart(false);
      const message = getErrorMessage(error);
      setActionError(message);
      toast(message, 'error');
      return;
    }

    // Poll until the restarted server responds again (sessions live in SQLite, so login persists).
    await new Promise((resolve) => setTimeout(resolve, 2500));
    for (let i = 0; i < 45; i++) {
      try {
        await adminApi.me();
        toast('网关已重启并运行新版本，正在刷新页面…', 'success');
        window.setTimeout(() => window.location.reload(), 500);
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    setRestarting(false);
    setConfirmRestart(false);
    setActionError('等待服务重启超时。请检查进程日志，或手动在终端重启网关后刷新页面。');
  };

  const jobRunning = jobState === 'running';
  const canPullNow =
    Boolean(status?.canPull) && !jobRunning && !restarting && !status?.dirtyWorkingTree;
  const latestLabel = status?.latestVersion
    ? `v${status.latestVersion}`
    : status?.latestCommit
      ? status.latestCommit
      : '';

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!restarting) onClose();
      }}
      title="版本与更新"
      description="默认下载 GitHub Actions 预构建产物直接替换（几秒内完成、无需本地编译），预构建未就绪时自动回退 git pull 并本地构建。"
      size="lg"
      footer={
        <>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void checkNow(true)}
            disabled={checking || jobRunning || restarting}
          >
            {checking ? <Spinner className="h-3.5 w-3.5" /> : <RefreshCw className="h-3.5 w-3.5" />}
            {checking ? '正在检查…' : '检查更新'}
          </button>
          {status?.canPull && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handlePull()}
              disabled={!canPullNow}
              title={
                status.dirtyWorkingTree
                  ? '本地有未提交修改，为保护数据已禁用自动拉取'
                  : undefined
              }
            >
              {jobRunning ? <Spinner className="h-3.5 w-3.5" /> : <Download className="h-3.5 w-3.5" />}
              {jobRunning
                ? '正在拉取并构建…'
                : status.updateAvailable
                  ? '从 GitHub 拉取更新'
                  : '重新拉取并构建'}
            </button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        {/* Version summary */}
        <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <GitBranch className="h-4 w-4 text-violet-300" />
              <span className="text-sm font-medium text-slate-200">当前版本</span>
              <span className="badge badge-violet font-mono">v{status?.version ?? '…'}</span>
              {status?.currentCommit && (
                <code className="rounded bg-black/35 px-1.5 py-0.5 font-mono text-[11px] text-slate-400">
                  {status.currentCommit}
                </code>
              )}
            </div>
            <a
              href={status?.repoUrl ?? 'https://github.com/chinleez/prism-gateway'}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs text-violet-300 transition-colors hover:text-violet-200"
            >
              {status?.repo ?? 'chinleez/prism-gateway'}
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
          {status?.currentCommitMessage && (
            <p className="mt-2 truncate text-xs text-slate-500" title={status.currentCommitMessage}>
              {status.currentCommitMessage}
              {status.currentCommitDate && ` · ${formatDateTime(status.currentCommitDate)}`}
            </p>
          )}
          <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-500">
            <span>分支：{status?.branch ?? 'main'}</span>
            <span>
              上次检查：{status?.checkedAt ? formatRelative(status.checkedAt) : '尚未检查'}
            </span>
            {status?.source && (
              <span>来源：{status.source === 'git' ? 'git fetch 比对' : status.source === 'release' ? '预构建 Release' : 'GitHub API'}</span>
            )}
          </div>
        </div>

        {/* Status banner */}
        {checking && !status ? (
          <div className="flex items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.02] px-4 py-3 text-xs text-slate-400">
            <Spinner className="h-4 w-4 text-violet-300" />
            正在检查更新状态…
          </div>
        ) : status?.updateAvailable === true ? (
          <div className="rounded-xl border border-violet-400/30 bg-violet-500/[0.08] px-4 py-3.5">
            <div className="flex items-center gap-2 text-[13.5px] font-semibold text-violet-200">
              <Sparkles className="h-4 w-4 text-violet-300" />
              发现新版本 {latestLabel}
              {status.behindCount !== null && (
                <span className="badge badge-warning ml-1">落后 {status.behindCount} 个提交</span>
              )}
            </div>
            {status.latestCommitMessage && (
              <p className="mt-1.5 text-xs text-slate-300">{status.latestCommitMessage}</p>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
              {status.latestCommit && <code className="font-mono">{status.latestCommit}</code>}
              {status.latestCommitDate && <span>{formatDateTime(status.latestCommitDate)}</span>}
              {status.latestCommitUrl && (
                <a
                  href={status.latestCommitUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-violet-300 hover:text-violet-200"
                >
                  在 GitHub 查看
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          </div>
        ) : status?.updateAvailable === false ? (
          <div className="flex items-start gap-2.5 rounded-xl border border-emerald-400/25 bg-emerald-400/[0.07] px-4 py-3 text-[13px] text-emerald-200">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-300" />
            <div className="min-w-0">
              <div className="font-medium">已是最新版本</div>
              <p className="mt-0.5 text-xs text-emerald-200/70">
                本地代码与 GitHub {status.branch} 分支最新提交一致
                {status.latestCommit ? `（${status.latestCommit}）` : ''}。
              </p>
            </div>
          </div>
        ) : status?.error ? (
          <div className="flex items-start gap-2.5 rounded-xl border border-rose-400/25 bg-rose-500/[0.07] px-4 py-3 text-xs leading-relaxed text-rose-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
            <span className="break-words">{status.error}</span>
          </div>
        ) : (
          <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] px-4 py-3 text-xs text-slate-400">
            点击右上角「检查更新」从 GitHub 获取最新提交信息。
          </div>
        )}

        {actionError && (
          <div className="rounded-xl border border-rose-400/25 bg-rose-500/[0.08] px-3.5 py-2.5 text-xs leading-relaxed text-rose-200">
            {actionError}
          </div>
        )}

        {status?.pullDisabledReason && (
          <div className="rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-3.5 py-3 text-xs leading-relaxed text-amber-100/90">
            {status.pullDisabledReason}
          </div>
        )}

        {status?.dirtyWorkingTree && (
          <div className="flex items-start gap-2 rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-3.5 py-2.5 text-xs leading-relaxed text-amber-100/90">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
            <span>
              检测到本地源码存在未提交的修改。为了保护你的改动，自动拉取已暂时禁用；可在终端先处理改动后运行{' '}
              <code className="rounded bg-black/30 px-1 font-mono text-[11px]">npm run update</code>。
            </span>
          </div>
        )}

        {/* Job progress & logs */}
        {status && (jobRunning || status.job.logs.length > 0) && (
          <div>
            <div className="mb-2 flex items-center justify-between gap-3 text-xs">
              <span className="font-medium text-slate-300">
                {jobRunning
                  ? `正在执行：${status.job.step ?? '更新中'}`
                  : status.job.state === 'success'
                    ? '上次更新任务：已完成'
                    : '上次更新任务：失败'}
              </span>
              {status.job.startedAt && (
                <span className="text-[11px] text-slate-500">
                  开始于 {formatDateTime(status.job.startedAt)}
                </span>
              )}
            </div>
            <div
              ref={logRef}
              className="scroll-thin max-h-44 overflow-y-auto rounded-xl border border-slate-800 bg-[#090d18] p-3 font-mono text-[11px] leading-relaxed text-slate-200"
            >
              {status.job.logs.map((line, index) => (
                <div key={index} className="whitespace-pre-wrap break-all">
                  {line}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Restart after build */}
        {status?.job.restartRequired && !jobRunning && (
          <div className="flex flex-col gap-3 rounded-xl border border-cyan-400/25 bg-cyan-400/[0.07] px-4 py-3 sm:flex-row sm:items-center">
            <div className="min-w-0 text-xs leading-relaxed text-cyan-100">
              <div className="font-medium text-cyan-200">新版本已拉取并构建完成</div>
              <div className="mt-0.5 text-cyan-100/75">重启网关进程后，新后端逻辑完全生效。</div>
            </div>
            {status.canRestart ? (
              <button
                type="button"
                className={cn('btn shrink-0 sm:ml-auto', confirmRestart ? 'btn-danger' : 'btn-primary')}
                onClick={() => void handleRestart()}
                disabled={restarting}
              >
                {restarting ? (
                  <>
                    <Spinner className="h-3.5 w-3.5" />
                    正在重启并等待恢复…
                  </>
                ) : (
                  <>
                    <Rocket className="h-3.5 w-3.5" />
                    {confirmRestart ? '确认重启网关？' : '立即重启并生效'}
                  </>
                )}
              </button>
            ) : (
              <div className="shrink-0 sm:ml-auto">
                <CopyButton
                  text="npm start"
                  label="复制重启命令"
                  className="btn-secondary"
                />
              </div>
            )}
          </div>
        )}

        {/* One-click install script for fresh machines */}
        <details className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-4 py-3">
          <summary className="cursor-pointer text-xs font-medium text-slate-300">
            在新机器上一键部署（自动构建、启动、默认内网访问与开机自启动）
          </summary>
          <div className="mt-3 space-y-2.5 text-xs leading-relaxed text-slate-500">
            <p>适用于 macOS（launchd）与 Linux（systemd）。默认监听 0.0.0.0 开放内网访问并自动生成管理员随机密码。</p>
            <div className="relative">
              <pre className="code-block scroll-thin whitespace-pre pr-12">{INSTALL_CMD}</pre>
              <div className="absolute right-2 top-2">
                <CopyButton text={INSTALL_CMD} />
              </div>
            </div>
            <p>想直接指定管理员密码：</p>
            <div className="relative">
              <pre className="code-block scroll-thin whitespace-pre pr-12">{INSTALL_LAN_CMD}</pre>
              <div className="absolute right-2 top-2">
                <CopyButton text={INSTALL_LAN_CMD} />
              </div>
            </div>
          </div>
        </details>
      </div>
    </Modal>
  );
}
