import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { errorMessage, HttpError } from './http.js';
import { parseCommitCountFromLink, versionFromBaseAndCount } from './version.js';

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
  source: 'git' | 'github-api' | 'release' | null;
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

  private readBuildInfo(): { commit: string; version: string } | null {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(this.rootDir, 'dist', 'build-info.json'), 'utf8')) as { commit?: string; version?: string };
      if (info.commit && info.commit !== 'unknown') return { commit: info.commit, version: info.version || '' };
    } catch {
      // ignore
    }
    return null;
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
    let version = this.readVersionFromDisk(this.rootDir);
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
      const [dateOut, branchOut, remoteOut, statusOut, countOut] = await Promise.allSettled([
        this.git(['log', '-1', '--format=%cI%x00%s']),
        this.git(['symbolic-ref', '--short', '-q', 'HEAD']),
        this.git(['remote', 'get-url', 'origin']),
        this.git(['status', '--porcelain', '--untracked-files=no']),
        this.git(['rev-list', '--count', 'HEAD']),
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
      if (countOut.status === 'fulfilled') {
        const n = Number.parseInt(countOut.value.trim(), 10);
        if (Number.isFinite(n) && n > 0) version = versionFromBaseAndCount(version, n);
      }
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
    const hasPrebuiltScript = fs.existsSync(path.join(this.rootDir, 'scripts', 'apply-prebuilt.mjs'));
    if (local.isGitRepo) {
      if (local.headFull || hasPrebuiltScript) return { canPull: true, reason: null };
      return { canPull: false, reason: '无法读取当前 Git 提交信息（git 命令不可用或尚未提交）。' };
    }
    if (hasPrebuiltScript) {
      // Prebuilt-only installation (e.g. install.sh bundle): updates apply prebuilt releases directly.
      return { canPull: true, reason: null };
    }
    return {
      canPull: false,
      reason: '当前运行目录不支持直接拉取更新（例如缺少更新脚本或 Docker 镜像），请重新运行 install.sh 或重新构建镜像升级。',
    };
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
    const build = this.readBuildInfo();
    const effectiveCommit = build?.commit ?? local.headFull;
    const serviceKind = process.env.PRISM_SERVICE_KIND;
    const canRestart =
      (Boolean(serviceKind) || path.resolve(process.argv[1] ?? '') === path.join(this.rootDir, 'dist', 'server', 'index.js')) &&
      Boolean(serviceKind || fs.existsSync(path.join(this.rootDir, 'scripts', 'restart-server.mjs')));
    return {
      version: build?.version || local.version,
      branch: local.branch,
      repo: this.repo,
      repoUrl: this.repoUrl,
      isGitRepo: local.isGitRepo,
      canPull: cap.canPull,
      canRestart,
      pullDisabledReason: cap.reason,
      currentCommit: effectiveCommit ? effectiveCommit.slice(0, 7) : null,
      currentCommitFull: effectiveCommit,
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

    // Non-git prebuilt installs compare build-info commit with the GitHub prebuilt release manifest.
    if (!local.isGitRepo) {
      try {
        return await this.checkViaReleaseManifest(base, branch);
      } catch (error) {
        try {
          return await this.checkViaGitHubApi(base, branch, errorMessage(error));
        } catch (apiError) {
          return { ...base, branch, checkedAt: new Date().toISOString(), error: `获取 GitHub 更新信息失败：${errorMessage(apiError)}` };
        }
      }
    }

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
        let [left = '0', right = '0'] = countOut.trim().split(/\s+/);
        let aheadCount = Number.parseInt(left, 10) || 0;
        let behindCount = Number.parseInt(right, 10) || 0;
        const installedCommit = this.readBuildInfo()?.commit ?? local.headFull;
        if (installedCommit && installedCommit !== local.headFull) {
          // Running a prebuilt dist different from local git HEAD: compare against installed build commit.
          if (installedCommit === latestFull) {
            aheadCount = 0;
            behindCount = 0;
          } else {
            try {
              const alt = (await this.git(['rev-list', '--left-right', '--count', `${installedCommit}...${latestFull}`])).trim().split(/\s+/);
              aheadCount = Number.parseInt(alt[0] || '0', 10) || 0;
              behindCount = Number.parseInt(alt[1] || '0', 10) || 0;
            } catch {
              behindCount = 1;
              aheadCount = 0;
            }
          }
        }
        let latestVersion: string | null = null;
        try {
          const pkgVersion = pkgOut ? (JSON.parse(pkgOut) as { version?: string }).version ?? null : null;
          const remoteCount = Number.parseInt((await this.git(['rev-list', '--count', latestFull])).trim(), 10);
          latestVersion = remoteCount > 0 ? versionFromBaseAndCount(pkgVersion, remoteCount) : pkgVersion;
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

  private async checkViaReleaseManifest(base: Omit<UpdateStatus, 'job'>, branch: string): Promise<Omit<UpdateStatus, 'job'>> {
    const url = `https://github.com/${this.repo}/releases/latest/download/manifest.json`;
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15_000), headers: { 'User-Agent': 'prism-gateway-updater' } });
    if (!res.ok) throw new Error(`预构建 Release HTTP ${res.status}`);
    const manifest = (await res.json()) as { commit?: string; version?: string; builtAt?: string };
    if (!manifest.commit) throw new Error('manifest.json 缺少 commit 字段');
    const localCommit = base.currentCommitFull;
    return {
      ...base,
      branch,
      latestCommitFull: manifest.commit,
      latestCommit: manifest.commit.slice(0, 7),
      latestVersion: manifest.version ?? null,
      latestCommitDate: manifest.builtAt ?? null,
      latestCommitMessage: `GitHub Actions 预构建版本 v${manifest.version ?? ''} (${manifest.commit.slice(0, 7)})`,
      latestCommitUrl: `https://github.com/${this.repo}/releases/tag/latest`,
      updateAvailable: localCommit ? manifest.commit !== localCommit : true,
      behindCount: localCommit && manifest.commit !== localCommit ? 1 : 0,
      aheadCount: 0,
      checkedAt: new Date().toISOString(),
      source: 'release',
      error: null,
    };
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

    const [commitRes, pkgRes, listRes] = await Promise.all([
      fetch(`https://api.github.com/repos/${this.repo}/commits/${encodeURIComponent(branch)}`, {
        headers,
        signal: AbortSignal.timeout(12_000),
      }),
      fetch(`https://raw.githubusercontent.com/${this.repo}/${encodeURIComponent(branch)}/package.json`, {
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null),
      fetch(`https://api.github.com/repos/${this.repo}/commits?sha=${encodeURIComponent(branch)}&per_page=1`, {
        headers,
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
    let pkgVersion: string | null = null;
    if (pkgRes && pkgRes.ok) {
      try {
        pkgVersion = ((await pkgRes.json()) as { version?: string }).version ?? null;
      } catch {
        pkgVersion = null;
      }
    }
    let latestVersion: string | null = pkgVersion;
    if (listRes && listRes.ok) {
      const linkHeader = listRes.headers.get('link');
      const count = linkHeader ? parseCommitCountFromLink(linkHeader) : 1;
      if (count && count > 0) latestVersion = versionFromBaseAndCount(pkgVersion, count);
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
    const hasPrebuiltScript = fs.existsSync(path.join(this.rootDir, 'scripts', 'apply-prebuilt.mjs'));
    if (local.dirty && (!hasPrebuiltScript || !fs.existsSync(path.join(this.rootDir, 'dist', 'build-info.json')))) {
      throw new HttpError(
        409,
        '检测到本地源码有未提交的修改。为避免覆盖你的改动，自动拉取已取消；请先在终端处理后再试（或手动运行 npm run update）。',
        'dirty_working_tree',
      );
    }

    this.job = {
      state: 'running',
      step: '下载 GitHub 预构建产物',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      logs: [`[prism-update] 开始更新（优先使用 GitHub Actions 预构建包，无需本地编译）…`],
      error: null,
      pulledBefore: this.readBuildInfo()?.commit ?? local.headFull,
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
      const beforeBuild = this.readBuildInfo()?.commit ?? (await this.git(['rev-parse', 'HEAD']).catch(() => '')).trim();
      this.job.pulledBefore = beforeBuild || null;
      this.job.step = '下载并应用预构建产物';

      const scriptPath = path.join(this.rootDir, 'scripts', 'apply-prebuilt.mjs');
      if (fs.existsSync(scriptPath)) {
        this.logJob(`$ node scripts/apply-prebuilt.mjs（从 GitHub Release latest 下载预构建包）`);
        const prebuiltRes = await this.runCommand(process.execPath, [scriptPath, '--dir', this.rootDir, '--repo', this.repo], 5 * 60_000);
        if (prebuiltRes.code === 0) {
          const resultLine = [...prebuiltRes.tail].reverse().find((l) => l.startsWith('PRISM_PREBUILT_RESULT='));
          let applied = true;
          let resultCommit: string | null = null;
          if (resultLine) {
            try {
              const parsed = JSON.parse(resultLine.slice('PRISM_PREBUILT_RESULT='.length)) as { applied?: boolean; commit?: string };
              applied = parsed.applied !== false;
              resultCommit = parsed.commit ?? null;
            } catch { /* ignore */ }
          }
          this.job.pulledAfter = resultCommit;
          this.job.state = 'success';
          this.job.step = null;
          this.job.finishedAt = new Date().toISOString();
          this.job.restartRequired = applied;
          this.logJob(
            applied
              ? '[prism-update] 预构建更新已应用（未执行本地编译）。重启服务后生效。'
              : '[prism-update] 当前已是最新预构建版本，无需重启。',
          );
          this.invalidateCache();
          return;
        }
        this.logJob('[prism-update] 预构建包下载/应用失败，尝试回退到 git pull + 本地构建…');
      }

      // Fallback: git pull + local build (requires clean git working tree and .git).
      const local = await this.readLocalGit();
      if (!local.isGitRepo || !local.headFull) {
        this.failJob('预构建包暂不可用，且当前目录不是 Git 克隆，无法回退源码构建；请稍后重试或检查网络。');
        return;
      }
      if (local.dirty) {
        this.failJob('预构建包暂不可用且本地源码存在未提交修改，为避免覆盖你的改动已停止回退 git 拉取；请稍后重试预构建更新。');
        return;
      }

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
    const serviceKind = process.env.PRISM_SERVICE_KIND;
    const serviceLabel = process.env.PRISM_SERVICE_LABEL || 'com.prism-gateway';
    if (serviceKind === 'launchd' && process.platform === 'darwin') {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
      const timer = setTimeout(() => {
        const child = spawn('/bin/sh', ['-c', `exec /bin/launchctl kickstart -k gui/${uid}/${serviceLabel}`], {
          detached: true,
          stdio: 'ignore',
          env: process.env,
        });
        child.unref();
        process.exit(0);
      }, 700);
      timer.unref();
      return { ok: true };
    }
    if (serviceKind === 'systemd') {
      const unit = `${serviceLabel.replace(/\.service$/, '')}.service`;
      const timer = setTimeout(() => {
        const child = spawn('/bin/sh', ['-c', `exec systemctl restart ${unit}`], {
          detached: true,
          stdio: 'ignore',
          env: process.env,
        });
        child.unref();
        process.exit(0);
      }, 700);
      timer.unref();
      return { ok: true };
    }

    const script = path.join(this.rootDir, 'scripts', 'restart-server.mjs');
    const distEntry = path.join(this.rootDir, 'dist', 'server', 'index.js');
    if (path.resolve(process.argv[1] ?? '') !== distEntry || !fs.existsSync(script) || !fs.existsSync(distEntry)) {
      throw new HttpError(
        400,
        '当前运行方式不支持自动重启（如开发模式），请在终端重启服务使更新生效。',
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
