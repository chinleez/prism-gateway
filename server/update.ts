import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { errorMessage, HttpError } from './http.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_UPDATE_REPO = 'chinleez/prism-gateway';
export const DEFAULT_UPDATE_BRANCH = 'main';
const CACHE_TTL_MS = 5 * 60 * 1000;
const ERROR_CACHE_TTL_MS = 15 * 1000;
const MAX_LOG_LINES = 400;

export type UpdateJobState = 'idle' | 'running' | 'success' | 'error';

export interface UpdateJob {
  state: UpdateJobState;
  step: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  logs: string[];
  error: string | null;
  pulledBefore: string | null;
  pulledAfter: string | null;
  restartRequired: boolean;
}

export interface UpdateStatus {
  version: string;
  branch: string;
  repo: string;
  repoUrl: string;
  isGitRepo: boolean;
  canPull: boolean;
  canRestart: boolean;
  pullDisabledReason: string | null;
  currentCommit: string | null;
  currentCommitFull: string | null;
  currentCommitDate: string | null;
  currentCommitMessage: string | null;
  remoteUrl: string | null;
  latestCommit: string | null;
  latestCommitFull: string | null;
  latestVersion: string | null;
  latestCommitDate: string | null;
  latestCommitMessage: string | null;
  latestCommitUrl: string | null;
  updateAvailable: boolean | null;
  behindCount: number | null;
  aheadCount: number | null;
  dirtyWorkingTree: boolean | null;
  checkedAt: string | null;
  source: 'git' | 'github-api' | null;
  error: string | null;
  job: UpdateJob;
}

interface GitLocalInfo {
  isGitRepo: boolean;
  version: string;
  branch: string;
  headFull: string | null;
  headDate: string | null;
  headMessage: string | null;
  remoteUrl: string | null;
  dirty: boolean | null;
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new',
  };
}

export function resolveProjectRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: string };
        if (pkg.name === 'prism-gateway') return dir;
      } catch {
        // keep walking up
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(process.cwd());
}

export class UpdateManager {
  /** Public so tests can point it at a temporary local git repository. */
  rootDir: string;
  repo: string;
  branch: string;
  dataDir: string;
  /** Minimum interval between forced remote checks (anti spam). Set to 0 in tests. */
  minForceIntervalMs = 5_000;

  private cachedStatus: Omit<UpdateStatus, 'job'> | null = null;
  private cacheExpiresAt = 0;
  private lastRemoteAttemptMs = 0;
  private inFlight: Promise<Omit<UpdateStatus, 'job'>> | null = null;
  private job: UpdateJob = {
    state: 'idle',
    step: null,
    startedAt: null,
    finishedAt: null,
    logs: [],
    error: null,
    pulledBefore: null,
    pulledAfter: null,
    restartRequired: false,
  };
  private runningChildren = new Set<import('node:child_process').ChildProcess>();
  private restartTimer: NodeJS.Timeout | null = null;

  constructor(options: { rootDir?: string; repo?: string; branch?: string; dataDir?: string } = {}) {
    this.rootDir = options.rootDir ?? resolveProjectRoot();
    this.repo = options.repo ?? process.env.PRISM_UPDATE_REPO ?? DEFAULT_UPDATE_REPO;
    this.branch = options.branch ?? process.env.PRISM_UPDATE_BRANCH ?? DEFAULT_UPDATE_BRANCH;
    this.dataDir = options.dataDir ?? path.join(this.rootDir, 'data');
  }

  get repoUrl(): string {
    return `https://github.com/${this.repo}`;
  }

  close(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    for (const child of this.runningChildren) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.runningChildren.clear();
  }

  private readVersionFromDisk(dir: string): string {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version?: string };
      return pkg.version || '0.0.0';
    } catch {
      return '0.0.0';
    }
  }

  private async git(args: string[], timeoutMs = 15_000): Promise<string> {
    const { stdout } = await execFileAsync('git', args, {
      cwd: this.rootDir,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
      env: gitEnv(),
    });
    return stdout;
  }

  private async readLocalGit(): Promise<GitLocalInfo> {
    const version = this.readVersionFromDisk(this.rootDir);
    const isGitRepo = fs.existsSync(path.join(this.rootDir, '.git'));
    if (!isGitRepo) {
      return {
        isGitRepo: false,
        version,
        branch: this.branch,
        headFull: null,
        headDate: null,
        headMessage: null,
        remoteUrl: null,
        dirty: null,
      };
    }
    try {
      await this.git(['--version']);
      const headFull = (await this.git(['rev-parse', 'HEAD'])).trim();
      const [dateOut, branchOut, remoteOut, statusOut] = await Promise.allSettled([
        this.git(['log', '-1', '--format=%cI%x00%s']),
        this.git(['symbolic-ref', '--short', '-q', 'HEAD']),
        this.git(['remote', 'get-url', 'origin']),
        this.git(['status', '--porcelain', '--untracked-files=no']),
      ]);
      let headDate: string | null = null;
      let headMessage: string | null = null;
      if (dateOut.status === 'fulfilled') {
        const [d, ...rest] = dateOut.value.trim().split('\0');
        headDate = d || null;
        headMessage = rest.join('\0').trim() || null;
      }
      const branch = branchOut.status === 'fulfilled' && branchOut.value.trim() ? branchOut.value.trim() : this.branch;
      const remoteUrl = remoteOut.status === 'fulfilled' ? remoteOut.value.trim() || null : null;
      const dirty = statusOut.status === 'fulfilled' ? statusOut.value.trim().length > 0 : null;
      return { isGitRepo, version, branch, headFull, headDate, headMessage, remoteUrl, dirty };
    } catch {
      return {
        isGitRepo,
        version,
        branch: this.branch,
        headFull: null,
        headDate: null,
        headMessage: null,
        remoteUrl: null,
        dirty: null,
      };
    }
  }

  private pullCapability(local: GitLocalInfo): { canPull: boolean; reason: string | null } {
    if (!local.isGitRepo) {
      return { canPull: false, reason: '当前运行目录不是 Git 克隆（例如 Docker 镜像或直接解压部署），请使用对应的部署方式升级。' };
    }
    if (!local.headFull) {
      return { canPull: false, reason: '无法读取当前 Git 提交信息（git 命令不可用或尚未提交）。' };
    }
    return { canPull: true, reason: null };
  }

  async checkStatus(force = false): Promise<UpdateStatus> {
    if (this.inFlight) {
      const result = await this.inFlight;
      return { ...result, job: this.jobSnapshot() };
    }

    const now = Date.now();
    const freshEnough = this.cachedStatus !== null && now < this.cacheExpiresAt;
    if (this.job.state === 'running') {
      // Never run concurrent `git fetch` while an update pull/build job is executing.
      if (this.cachedStatus) {
        return { ...this.cachedStatus, job: this.jobSnapshot() };
      }
      const local = await this.readLocalGit();
      return { ...this.baseStatus(local), job: this.jobSnapshot() };
    }
    if (!force && freshEnough) {
      return { ...this.cachedStatus!, job: this.jobSnapshot() };
    }
    if (force && this.cachedStatus && now - this.lastRemoteAttemptMs < this.minForceIntervalMs) {
      return { ...this.cachedStatus, job: this.jobSnapshot() };
    }

    this.lastRemoteAttemptMs = now;
    this.inFlight = this.doCheck()
      .then((result) => {
        this.cachedStatus = result;
        this.cacheExpiresAt = Date.now() + (result.error ? ERROR_CACHE_TTL_MS : CACHE_TTL_MS);
        return result;
      })
      .finally(() => {
        this.inFlight = null;
      });

    const result = await this.inFlight;
    return { ...result, job: this.jobSnapshot() };
  }

  private invalidateCache(): void {
    this.cachedStatus = null;
    this.cacheExpiresAt = 0;
    this.lastRemoteAttemptMs = 0;
  }

  private jobSnapshot(): UpdateJob {
    return { ...this.job, logs: [...this.job.logs] };
  }

  private baseStatus(local: GitLocalInfo): Omit<UpdateStatus, 'job'> {
    const cap = this.pullCapability(local);
    const canRestart =
      path.resolve(process.argv[1] ?? '') === path.join(this.rootDir, 'dist', 'server', 'index.js') &&
      fs.existsSync(path.join(this.rootDir, 'scripts', 'restart-server.mjs'));
    return {
      version: local.version,
      branch: local.branch,
      repo: this.repo,
      repoUrl: this.repoUrl,
      isGitRepo: local.isGitRepo,
      canPull: cap.canPull,
      canRestart,
      pullDisabledReason: cap.reason,
      currentCommit: local.headFull ? local.headFull.slice(0, 7) : null,
      currentCommitFull: local.headFull,
      currentCommitDate: local.headDate,
      currentCommitMessage: local.headMessage,
      remoteUrl: local.remoteUrl,
      latestCommit: null,
      latestCommitFull: null,
      latestVersion: null,
      latestCommitDate: null,
      latestCommitMessage: null,
      latestCommitUrl: null,
      updateAvailable: null,
      behindCount: null,
      aheadCount: null,
      dirtyWorkingTree: local.dirty,
      checkedAt: null,
      source: null,
      error: null,
    };
  }

  private async doCheck(): Promise<Omit<UpdateStatus, 'job'>> {
    const local = await this.readLocalGit();
    const base = this.baseStatus(local);
    const branch = local.branch || this.branch;

    // Primary: git fetch from origin (works with SSH/HTTPS remotes and gives exact ahead/behind counts).
    if (local.isGitRepo) {
      try {
        await this.git(['fetch', '--quiet', '--no-tags', 'origin', branch], 30_000);
        const [latestFullOut, logOut, countOut, pkgOut] = await Promise.all([
          this.git(['rev-parse', 'FETCH_HEAD']),
          this.git(['log', '-1', '--format=%cI%x00%s', 'FETCH_HEAD']),
          this.git(['rev-list', '--left-right', '--count', `HEAD...FETCH_HEAD`]),
          this.git(['show', 'FETCH_HEAD:package.json']).catch(() => ''),
        ]);
        const latestFull = latestFullOut.trim();
        const [latestDate = null, ...msgParts] = logOut.trim().split('\0');
        const [left = '0', right = '0'] = countOut.trim().split(/\s+/);
        const aheadCount = Number.parseInt(left, 10) || 0;
        const behindCount = Number.parseInt(right, 10) || 0;
        let latestVersion: string | null = null;
        try {
          latestVersion = pkgOut ? (JSON.parse(pkgOut) as { version?: string }).version ?? null : null;
        } catch {
          latestVersion = null;
        }
        const latestCommitFull = latestFull || null;
        return {
          ...base,
          branch,
          latestCommitFull,
          latestCommit: latestCommitFull ? latestCommitFull.slice(0, 7) : null,
          latestVersion,
          latestCommitDate: latestDate || null,
          latestCommitMessage: msgParts.join('\0').trim() || null,
          latestCommitUrl: latestCommitFull ? `${this.repoUrl}/commit/${latestCommitFull}` : this.repoUrl,
          updateAvailable: behindCount > 0,
          behindCount,
          aheadCount,
          checkedAt: new Date().toISOString(),
          source: 'git',
          error: null,
        };
      } catch (error) {
        // Fall through to GitHub API below.
        const fetchError = errorMessage(error);
        try {
          return await this.checkViaGitHubApi(base, branch, fetchError);
        } catch (apiError) {
          return {
            ...base,
            branch,
            checkedAt: new Date().toISOString(),
            error: `从 GitHub 获取更新信息失败：${errorMessage(apiError)}（git fetch：${fetchError}）`,
          };
        }
      }
    }

    return this.checkViaGitHubApi(base, branch, null);
  }

  private async checkViaGitHubApi(
    base: Omit<UpdateStatus, 'job'>,
    branch: string,
    gitError: string | null,
  ): Promise<Omit<UpdateStatus, 'job'>> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'prism-gateway-updater',
    };
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

    const [commitRes, pkgRes] = await Promise.all([
      fetch(`https://api.github.com/repos/${this.repo}/commits/${encodeURIComponent(branch)}`, {
        headers,
        signal: AbortSignal.timeout(12_000),
      }),
      fetch(`https://raw.githubusercontent.com/${this.repo}/${encodeURIComponent(branch)}/package.json`, {
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null),
    ]);

    if (!commitRes.ok) {
      throw new Error(`GitHub API HTTP ${commitRes.status}${gitError ? `（git fetch 也失败：${gitError}）` : ''}`);
    }
    const commitJson = (await commitRes.json()) as {
      sha?: string;
      html_url?: string;
      commit?: { message?: string; committer?: { date?: string }; author?: { date?: string } };
    };
    const latestFull = commitJson.sha ?? null;
    let latestVersion: string | null = null;
    if (pkgRes && pkgRes.ok) {
      try {
        latestVersion = ((await pkgRes.json()) as { version?: string }).version ?? null;
      } catch {
        latestVersion = null;
      }
    }

    let updateAvailable: boolean | null = null;
    let behindCount: number | null = null;
    if (base.currentCommitFull && latestFull) {
      updateAvailable = base.currentCommitFull !== latestFull;
      if (updateAvailable) behindCount = null;
    } else if (latestVersion && base.version) {
      updateAvailable = latestVersion !== base.version;
    }

    return {
      ...base,
      latestCommitFull: latestFull,
      latestCommit: latestFull ? latestFull.slice(0, 7) : null,
      latestVersion,
      latestCommitDate: commitJson.commit?.committer?.date ?? commitJson.commit?.author?.date ?? null,
      latestCommitMessage: commitJson.commit?.message?.split('\n')[0] ?? null,
      latestCommitUrl: commitJson.html_url ?? `${this.repoUrl}/commits/${branch}`,
      updateAvailable,
      behindCount,
      aheadCount: null,
      checkedAt: new Date().toISOString(),
      source: 'github-api',
      error: gitError ? null : null,
    };
  }

  /** Starts a pull + install (if needed) + build job in the background. */
  async startPull(): Promise<UpdateJob> {
    if (this.job.state === 'running') {
      throw new HttpError(409, '已有更新任务正在执行，请等待当前任务完成。', 'update_running');
    }
    const local = await this.readLocalGit();
    const cap = this.pullCapability(local);
    if (!cap.canPull) {
      throw new HttpError(400, cap.reason ?? '当前环境不支持自动拉取更新。', 'not_git_repo');
    }
    if (local.dirty) {
      throw new HttpError(
        409,
        '检测到本地源码有未提交的修改。为避免覆盖你的改动，自动拉取已取消；请先在终端处理后再试。',
        'dirty_working_tree',
      );
    }

    this.job = {
      state: 'running',
      step: '检查远端更新',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      logs: [`[prism-update] 开始从 GitHub (${this.repo}) 拉取更新…`],
      error: null,
      pulledBefore: local.headFull,
      pulledAfter: null,
      restartRequired: false,
    };
    this.invalidateCache();
    void this.runPullJob().catch((error) => {
      this.failJob(`更新任务异常中断：${errorMessage(error)}`);
    });
    return this.jobSnapshot();
  }

  private logJob(line: string): void {
    const clean = line.replace(/\r$/, '');
    if (!clean.trim()) return;
    this.job.logs.push(clean);
    if (this.job.logs.length > MAX_LOG_LINES) {
      this.job.logs.splice(0, this.job.logs.length - MAX_LOG_LINES);
    }
  }

  private failJob(message: string): void {
    this.job.state = 'error';
    this.job.error = message;
    this.job.step = null;
    this.job.finishedAt = new Date().toISOString();
    this.logJob(`[prism-update] 失败：${message}`);
    this.invalidateCache();
  }

  private runCommand(
    command: string,
    args: string[],
    timeoutMs = 5 * 60_000,
  ): Promise<{ code: number; tail: string[] }> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: this.rootDir,
        env: gitEnv(),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.runningChildren.add(child);
      const tail: string[] = [];
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        this.logJob(`[prism-update] 命令超时（${Math.round(timeoutMs / 1000)}s）：${command} ${args.join(' ')}`);
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }, timeoutMs);
      timer.unref();

      const onData = (buf: Buffer) => {
        const text = buf.toString('utf8');
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          tail.push(line);
          if (tail.length > 25) tail.shift();
          this.logJob(line);
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.runningChildren.delete(child);
        reject(err);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.runningChildren.delete(child);
        resolve({ code: code ?? 1, tail });
      });
    });
  }

  private async runPullJob(): Promise<void> {
    try {
      const before = (await this.git(['rev-parse', 'HEAD'])).trim();
      this.job.pulledBefore = before;
      this.job.step = '从 GitHub 拉取代码';
      this.logJob(`$ git fetch origin ${this.branch} && git merge --ff-only FETCH_HEAD`);
      const fetchRes = await this.runCommand('git', ['fetch', '--no-tags', 'origin', this.branch], 60_000);
      if (fetchRes.code !== 0) {
        this.failJob(`git fetch 失败（退出码 ${fetchRes.code}）：${fetchRes.tail.slice(-3).join(' | ') || '网络或权限错误'}`);
        return;
      }
      const mergeRes = await this.runCommand('git', ['merge', '--ff-only', 'FETCH_HEAD'], 60_000);
      if (mergeRes.code !== 0) {
        this.failJob(`快进合并失败（本地可能有分叉提交或冲突），已保持原有文件不变。${mergeRes.tail.slice(-3).join(' | ')}`);
        return;
      }

      const after = (await this.git(['rev-parse', 'HEAD'])).trim();
      this.job.pulledAfter = after;
      if (before === after) {
        this.logJob('[prism-update] 本地已是最新代码，无需更新提交。');
      }

      const changedOut = before !== after ? await this.git(['diff', '--name-only', before, after]).catch(() => '') : '';
      const changedFiles = new Set(changedOut.split('\n').map((s) => s.trim()).filter(Boolean));
      const depsChanged = changedFiles.has('package-lock.json') || changedFiles.has('package.json');
      const nodeModulesMissing = !fs.existsSync(path.join(this.rootDir, 'node_modules'));

      this.job.step = '检查并安装依赖';
      if (depsChanged || nodeModulesMissing) {
        const hasLock = fs.existsSync(path.join(this.rootDir, 'package-lock.json'));
        const npmArgs = hasLock
          ? ['ci', '--no-audit', '--no-fund']
          : ['install', '--no-audit', '--no-fund'];
        this.logJob(`$ npm ${npmArgs.join(' ')}`);
        const npmRes = await this.runCommand('npm', npmArgs, 6 * 60_000);
        if (npmRes.code !== 0) {
          this.failJob(`依赖安装失败（退出码 ${npmRes.code}）。旧服务仍在运行，可在终端处理后重试 npm run build。`);
          return;
        }
      } else {
        this.logJob('依赖清单未变化，跳过依赖安装。');
      }

      this.job.step = '构建前后端';
      this.logJob('$ npm run build');
      const buildRes = await this.runCommand('npm', ['run', 'build'], 6 * 60_000);
      if (buildRes.code !== 0) {
        this.failJob(
          `构建失败（退出码 ${buildRes.code}）。当前运行中的旧服务未停止；可在终端执行 git reset --hard ${before.slice(0, 12)} && npm run build 回滚代码。`,
        );
        return;
      }

      this.job.state = 'success';
      this.job.step = null;
      this.job.finishedAt = new Date().toISOString();
      this.job.restartRequired = true;
      this.logJob(
        before === after
          ? '[prism-update] 检查完成：已是最新版本并重新构建。重启服务以确保运行最新代码。'
          : `[prism-update] 更新完成：${before.slice(0, 7)} → ${after.slice(0, 7)}。重启服务后完全生效。`,
      );
      this.invalidateCache();
    } catch (error) {
      this.failJob(errorMessage(error));
    }
  }

  /** Schedules a detached restart of the compiled server after the HTTP response is sent. */
  scheduleRestart(): { ok: true } {
    if (this.job.state === 'running') {
      throw new HttpError(409, '更新任务仍在进行中，请完成后再重启。', 'update_running');
    }
    const entry = path.resolve(process.argv[1] ?? '');
    const script = path.join(this.rootDir, 'scripts', 'restart-server.mjs');
    const distEntry = path.join(this.rootDir, 'dist', 'server', 'index.js');
    if (entry !== distEntry || !fs.existsSync(script) || !fs.existsSync(distEntry)) {
      throw new HttpError(
        400,
        '当前不是以编译后的 node dist/server/index.js 方式运行（如开发模式），请在终端重启服务使更新生效。',
        'restart_unsupported',
      );
    }

    const logFile = path.join(this.dataDir, 'server.log');
    const child = spawn(process.execPath, [script, '--pid', String(process.pid), '--cwd', this.rootDir, '--log', logFile], {
      cwd: this.rootDir,
      env: { ...process.env, PRISM_RESTART_LOG_DIR: path.dirname(logFile) },
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    // Give Express time to flush the HTTP response before terminating this process.
    const timer = setTimeout(() => {
      process.exit(0);
    }, 800);
    timer.unref();
    return { ok: true };
  }
}
