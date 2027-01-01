#!/usr/bin/env bash
# =============================================================================
# Prism Gateway 一键安装 / 更新 / 开机自启动脚本
#
# 在线一键安装（推荐）：
#   curl -fsSL https://raw.githubusercontent.com/chinleez/prism-gateway/main/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/chinleez/prism-gateway/main/install.sh | bash -s -- --lan
#
# 本地克隆后安装：
#   bash install.sh
#   bash install.sh --dir ~/prism-gateway --port 8787 --lan --password 'your-password'
#
# 其它模式：
#   bash install.sh --update --dir ~/prism-gateway      # 从 GitHub 拉取最新代码、构建并重启
#   bash install.sh --uninstall                         # 停止并移除开机自启（保留代码与数据）
# =============================================================================
set -euo pipefail

REPO_HTTPS="${PRISM_REPO_HTTPS:-https://github.com/chinleez/prism-gateway.git}"
REPO_BRANCH="${PRISM_REPO_BRANCH:-main}"
LAUNCHD_LABEL="${PRISM_LAUNCHD_LABEL:-com.prism-gateway}"
SYSTEMD_UNIT="${PRISM_SYSTEMD_UNIT:-prism-gateway}"

DIR=""
PORT="8787"
HOST="0.0.0.0"
PASSWORD=""
HOST_SET=0
PASSWORD_SET=0
NO_AUTOSTART=0
NO_START=0
MODE="install"   # install | update | uninstall

say()  { printf '\033[1;36m▍\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m✓\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
Prism Gateway 一键安装 / 更新 / 开机自启动脚本

  curl -fsSL https://raw.githubusercontent.com/chinleez/prism-gateway/main/install.sh | bash
  bash install.sh [--dir ~/prism-gateway] [--port 8787] [--lan] [--password xxx]

参数：
  --dir <路径>          安装目录（默认当前已是仓库则原地安装，否则 $HOME/prism-gateway）
  --port <端口>         监听端口，默认 8787
  --host <地址>         监听地址，默认 0.0.0.0（开放内网/局域网访问）
  --lan                 允许内网/局域网访问（默认即为开启，等价于 --host 0.0.0.0）
  --password <密码>     管理员密码（不传时沿用已有 .env，全新安装自动生成随机密码）
  --no-autostart        只启动服务，不注册开机/登录自启动
  --no-start            安装和构建后不立即启动服务
  --update              仅拉取最新代码、构建并重启已有部署
  --uninstall           停止服务并移除开机自启注册（保留代码与 data/ 数据）
  -h, --help            显示帮助
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dir)         DIR="${2:?--dir 需要一个路径参数}"; shift 2 ;;
    --port)        PORT="${2:?--port 需要端口号}"; shift 2 ;;
    --host)        HOST="${2:?--host 需要地址}"; HOST_SET=1; shift 2 ;;
    --lan)         HOST="0.0.0.0"; HOST_SET=1; shift ;;
    --password)    PASSWORD="${2:?--password 需要密码}"; PASSWORD_SET=1; shift 2 ;;
    --no-autostart) NO_AUTOSTART=1; shift ;;
    --no-start)    NO_START=1; shift ;;
    --update)      MODE="update"; shift ;;
    --uninstall)   MODE="uninstall"; shift ;;
    -h|--help)     usage; exit 0 ;;
    *)             die "未知参数：$1（使用 --help 查看帮助）" ;;
  esac
done

if [ -z "$DIR" ]; then
  if [ -f "./package.json" ] && grep -q '"name"[[:space:]]*:[[:space:]]*"prism-gateway"' ./package.json && [ "$MODE" = "install" ]; then
    DIR="$(pwd)"
  else
    DIR="$HOME/prism-gateway"
  fi
fi
mkdir -p "$DIR"
DIR="$(cd "$DIR" && pwd)"

IS_MAC=0
[ "$(uname -s)" = "Darwin" ] && IS_MAC=1
UID_NUM="$(id -u)"
PLIST_PATH="$HOME/Library/LaunchAgents/$LAUNCHD_LABEL.plist"
SYSTEMD_USER_UNIT_PATH="$HOME/.config/systemd/user/$SYSTEMD_UNIT.service"
SYSTEMD_SYS_UNIT_PATH="/etc/systemd/system/$SYSTEMD_UNIT.service"

read_env_value() {
  local key="$1" file="$2"
  [ -f "$file" ] || return 0
  grep -E "^${key}=" "$file" 2>/dev/null | tail -n 1 | cut -d= -f2- || true
}

# ---------------------------------------------------------------------------
# Service stop / uninstall helpers
# ---------------------------------------------------------------------------
stop_local_process() {
  local dir="$1" port="$2"
  command -v lsof >/dev/null 2>&1 || return 0
  local pids
  pids="$(lsof -ti "tcp:$port" 2>/dev/null || true)"
  [ -n "$pids" ] || return 0
  for p in $pids; do
    local cmdline cwd
    cmdline="$(ps -o command= -p "$p" 2>/dev/null || true)"
    cwd="$(lsof -a -p "$p" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1 || true)"
    if [ "$cwd" = "$dir" ] || printf '%s' "$cmdline" | grep -qF "$dir/dist/server/index.js"; then
      kill "$p" 2>/dev/null || true
    fi
  done
}

stop_autostart() {
  if [ "$IS_MAC" = "1" ]; then
    launchctl bootout "gui/$UID_NUM/$LAUNCHD_LABEL" >/dev/null 2>&1 || true
    launchctl unload "$PLIST_PATH" >/dev/null 2>&1 || true
  else
    if command -v systemctl >/dev/null 2>&1; then
      if [ -f "$SYSTEMD_SYS_UNIT_PATH" ]; then
        if [ "$EUID" -eq 0 ]; then
          systemctl disable --now "$SYSTEMD_UNIT.service" >/dev/null 2>&1 || true
        elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
          sudo -n systemctl disable --now "$SYSTEMD_UNIT.service" >/dev/null 2>&1 || true
        else
          systemctl stop "$SYSTEMD_UNIT.service" >/dev/null 2>&1 || true
        fi
      fi
      systemctl --user disable --now "$SYSTEMD_UNIT.service" >/dev/null 2>&1 || true
    fi
  fi
}

if [ "$MODE" = "uninstall" ]; then
  say "停止并移除 Prism Gateway 开机自启动（目录：$DIR）…"
  stop_autostart
  if [ "$IS_MAC" = "1" ]; then
    rm -f "$PLIST_PATH"
  else
    if [ -f "$SYSTEMD_SYS_UNIT_PATH" ]; then
      if [ "$EUID" -eq 0 ]; then rm -f "$SYSTEMD_SYS_UNIT_PATH"; systemctl daemon-reload >/dev/null 2>&1 || true
      elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then sudo -n rm -f "$SYSTEMD_SYS_UNIT_PATH"; sudo -n systemctl daemon-reload >/dev/null 2>&1 || true
      fi
    fi
    rm -f "$SYSTEMD_USER_UNIT_PATH"
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
  [ -f "$DIR/.install-port" ] && stop_local_process "$DIR" "$(cat "$DIR/.install-port")" || true
  ok "已停止服务并移除开机自启。代码与数据仍保留在：$DIR"
  exit 0
fi

# ---------------------------------------------------------------------------
# Prerequisites: git & Node.js >= 22.13
# ---------------------------------------------------------------------------
node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  node -e '
    const v = process.versions.node.split(".").map(Number);
    process.exit(v[0] > 22 || (v[0] === 22 && v[1] >= 13) ? 0 : 1);
  ' >/dev/null 2>&1
}

ensure_git() {
  command -v git >/dev/null 2>&1 && return 0
  say "未检测到 git，尝试自动安装…"
  if command -v brew >/dev/null 2>&1; then
    brew install git
  elif command -v apt-get >/dev/null 2>&1; then
    if [ "$EUID" -eq 0 ]; then apt-get update -y && apt-get install -y git
    else sudo apt-get update -y && sudo apt-get install -y git; fi
  elif command -v dnf >/dev/null 2>&1; then
    if [ "$EUID" -eq 0 ]; then dnf install -y git; else sudo dnf install -y git; fi
  else
    die "缺少 git，请先安装 git 后重试。"
  fi
  ok "git 已安装"
}

install_local_node() {
  say "正在下载官方 Node.js LTS 二进制包到本机目录（无需 root）…"
  local os arch
  case "$(uname -s)" in
    Darwin) os="darwin" ;;
    Linux)  os="linux" ;;
    *) die "不支持的操作系统：$(uname -s)" ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch="arm64" ;;
    x86_64|amd64)  arch="x64" ;;
    *) die "不支持的 CPU 架构：$(uname -m)" ;;
  esac

  local index_json version
  index_json="$(curl -fsSL https://nodejs.org/dist/index.json)" || die "无法访问 nodejs.org 获取版本列表，请手动安装 Node.js >= 22.13。"
  version="$(printf '%s' "$index_json" | node -e '
    let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
      const list = JSON.parse(s);
      const hit = list.find(x => x.version.startsWith("v24.") || x.version.startsWith("v22.")) || list[0];
      console.log(hit.version);
    });
  ' 2>/dev/null || true)"

  # Fallback parsing without node if node is completely missing.
  if [ -z "$version" ]; then
    version="$(printf '%s' "$index_json" | tr ',' '\n' | grep '"version"' | grep -E 'v2[24]\.' | head -n 1 | sed -E 's/.*"v([0-9.]+)".*/v\1/' || true)"
    [ -n "$version" ] || version="v24.14.0"
  fi

  local base="$HOME/.local/share/prism-node"
  local archive="$base/node-$version-$os-$arch.tar.gz"
  mkdir -p "$base"
  say "下载 Node $version ($os-$arch)…"
  curl -fSL --retry 3 "https://nodejs.org/dist/$version/node-$version-$os-$arch.tar.gz" -o "$archive" || die "下载 Node 失败。"
  tar -xzf "$archive" -C "$base"
  rm -rf "$base/current"
  ln -s "$base/node-$version-$os-$arch" "$base/current"
  rm -f "$archive"
  export PATH="$base/current/bin:$PATH"
  ok "Node 已就绪：$(command -v node) ($(node -v))"
}

ensure_node() {
  if node_ok; then
    ok "Node.js $(node -v) 满足要求（>= 22.13）"
    return 0
  fi
  if command -v brew >/dev/null 2>&1; then
    say "Node.js 版本过低或缺失，尝试通过 Homebrew 安装…"
    brew install node || brew upgrade node || true
    export PATH="$(brew --prefix)/bin:$PATH"
    if node_ok; then
      ok "Node.js $(node -v) 安装成功"
      return 0
    fi
  fi
  install_local_node
  node_ok || die "Node.js 自动安装后仍不满足 >= 22.13，请手动安装后重试。"
}

ensure_git
ensure_node
NODE_BIN="$(command -v node)"
NPM_BIN="$(command -v npm)"
NODE_DIR="$(dirname "$NODE_BIN")"
SERVICE_PATH="$NODE_DIR:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"

# ---------------------------------------------------------------------------
# Clone or update source
# ---------------------------------------------------------------------------
if [ "$MODE" = "update" ]; then
  [ -d "$DIR/.git" ] || die "$DIR 不是 Git 克隆目录，无法执行 --update。"
  say "从 GitHub 拉取最新代码到 $DIR…"
  if [ -f "$DIR/.install-port" ]; then PORT="$(cat "$DIR/.install-port")"; fi
  [ "$HOST_SET" = "0" ] && [ -f "$DIR/.env" ] && HOST="$(read_env_value HOST "$DIR/.env")"
  [ -z "$HOST" ] && HOST="127.0.0.1"
  cd "$DIR"
  git fetch --no-tags origin "$REPO_BRANCH"
  git merge --ff-only "origin/$REPO_BRANCH" 2>/dev/null || git merge --ff-only FETCH_HEAD
else
  if [ -d "$DIR/.git" ]; then
    say "更新已有源码 $DIR…"
    git -C "$DIR" fetch --no-tags origin "$REPO_BRANCH" || true
    git -C "$DIR" merge --ff-only FETCH_HEAD >/dev/null 2>&1 || warn "快进合并跳过（本地分支领先或有修改，保持当前代码）。"
  elif [ -f "$DIR/package.json" ] && [ ! -d "$DIR/.git" ]; then
    die "目录 $DIR 已存在非 Git 项目文件，为避免覆盖请选择其它 --dir。"
  else
    say "从 GitHub 克隆仓库到 $DIR…"
    git clone --branch "$REPO_BRANCH" --single-branch "$REPO_HTTPS" "$DIR"
  fi
fi

cd "$DIR"

# Existing .env defaults when user did not pass flags.
if [ -f "$DIR/.env" ]; then
  [ "$HOST_SET" = "0" ] && HOST="$(read_env_value HOST "$DIR/.env" || echo 127.0.0.1)"
  [ -n "$HOST" ] || HOST="127.0.0.1"
  if [ "$PORT" = "8787" ]; then
    local_env_port="$(read_env_value PORT "$DIR/.env")"
    [ -n "$local_env_port" ] && PORT="$local_env_port"
  fi
fi

if [ "$PASSWORD_SET" = "0" ]; then
  PASSWORD="$(read_env_value ADMIN_PASSWORD "$DIR/.env")"
  if [ -z "$PASSWORD" ]; then
    if command -v openssl >/dev/null 2>&1; then
      PASSWORD="$(openssl rand -hex 12)"
    else
      PASSWORD="$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
    fi
  fi
fi

mkdir -p "$DIR/data"
cat > "$DIR/.env" <<EOF
HOST=$HOST
PORT=$PORT
DATA_DIR=./data
ADMIN_USERNAME=admin
ADMIN_PASSWORD=$PASSWORD
EOF
chmod 600 "$DIR/.env"
printf '%s\n' "$PORT" > "$DIR/.install-port"

say "安装依赖…"
if [ -f "$DIR/package-lock.json" ]; then
  PATH="$SERVICE_PATH" npm ci --no-audit --no-fund
else
  PATH="$SERVICE_PATH" npm install --no-audit --no-fund
fi

say "构建后端与前端…"
PATH="$SERVICE_PATH" npm run build

stop_autostart

# ---------------------------------------------------------------------------
# Register auto-start service and start
# ---------------------------------------------------------------------------
AUTOSTART_DESC="未开启（仅当前进程运行）"
SERVICE_KIND="nohup"

if [ "$NO_AUTOSTART" = "0" ]; then
  if [ "$IS_MAC" = "1" ]; then
    say "注册 macOS launchd 登录自启动…"
    mkdir -p "$HOME/Library/LaunchAgents"
    cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LAUNCHD_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$DIR/dist/server/index.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$SERVICE_PATH</string>
    <key>HOST</key>
    <string>$HOST</string>
    <key>PORT</key>
    <string>$PORT</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>$DIR/data/server.log</string>
  <key>StandardErrorPath</key>
  <string>$DIR/data/server.log</string>
</dict>
</plist>
EOF
    plutil -lint "$PLIST_PATH" >/dev/null 2>&1 || warn "plutil 校验未通过（继续尝试加载）"
    launchctl bootout "gui/$UID_NUM/$LAUNCHD_LABEL" >/dev/null 2>&1 || true
    sleep 0.5
    if launchctl bootstrap "gui/$UID_NUM" "$PLIST_PATH" >/dev/null 2>&1; then
      SERVICE_KIND="launchd"
      AUTOSTART_DESC="已开启（launchd：$LAUNCHD_LABEL，登录后自启、异常退出自动拉起）"
    elif launchctl load -w "$PLIST_PATH" >/dev/null 2>&1; then
      SERVICE_KIND="launchd"
      AUTOSTART_DESC="已开启（launchd load：$LAUNCHD_LABEL）"
    else
      warn "launchd 加载失败，回退为后台进程启动。"
    fi
  elif command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system -o -d /etc/systemd/system ]; then
    UNIT_BODY="[Unit]
Description=Prism Gateway (local AI gateway)
After=network.target

[Service]
Type=simple
WorkingDirectory=$DIR
ExecStart=$NODE_BIN dist/server/index.js
Environment=PATH=$SERVICE_PATH
Environment=HOST=$HOST
Environment=PORT=$PORT
Restart=always
RestartSec=3
StandardOutput=append:$DIR/data/server.log
StandardError=append:$DIR/data/server.log

[Install]
WantedBy=multi-user.target"

    CAN_SYS=0
    if [ "$EUID" -eq 0 ]; then CAN_SYS=1
    elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then CAN_SYS=2
    fi

    if [ "$CAN_SYS" = "1" ] || [ "$CAN_SYS" = "2" ]; then
      say "注册 Linux systemd 开机自启动（系统级服务）…"
      if [ "$CAN_SYS" = "1" ]; then
        printf '%s\n' "$UNIT_BODY" > "$SYSTEMD_SYS_UNIT_PATH"
        systemctl daemon-reload
        systemctl enable "$SYSTEMD_UNIT.service" >/dev/null 2>&1 || true
        systemctl restart "$SYSTEMD_UNIT.service"
      else
        printf '%s\n' "$UNIT_BODY" | sudo -n tee "$SYSTEMD_SYS_UNIT_PATH" >/dev/null
        sudo -n systemctl daemon-reload
        sudo -n systemctl enable "$SYSTEMD_UNIT.service" >/dev/null 2>&1 || true
        sudo -n systemctl restart "$SYSTEMD_UNIT.service"
      fi
      SERVICE_KIND="systemd"
      AUTOSTART_DESC="已开启（systemd：$SYSTEMD_UNIT，开机自启）"
    else
      say "注册 Linux systemd 用户级自启动…"
      mkdir -p "$HOME/.config/systemd/user"
      printf '%s\n' "${UNIT_BODY/WantedBy=multi-user.target/WantedBy=default.target}" > "$SYSTEMD_USER_UNIT_PATH"
      systemctl --user daemon-reload
      systemctl --user enable "$SYSTEMD_UNIT.service" >/dev/null 2>&1 || true
      systemctl --user restart "$SYSTEMD_UNIT.service"
      loginctl enable-linger "$USER" >/dev/null 2>&1 || sudo -n loginctl enable-linger "$USER" >/dev/null 2>&1 || true
      SERVICE_KIND="systemd-user"
      AUTOSTART_DESC="已开启（systemd 用户级：$SYSTEMD_UNIT，开机自启）"
    fi
  else
    warn "当前系统未检测到 launchd / systemd，将使用普通后台进程启动。"
  fi
fi

if [ "$SERVICE_KIND" = "nohup" ]; then
  if [ "$NO_START" = "0" ]; then
    say "启动后台服务进程…"
    stop_local_process "$DIR" "$PORT"
    sleep 0.5
    PATH="$SERVICE_PATH" nohup "$NODE_BIN" dist/server/index.js >> "$DIR/data/server.log" 2>&1 < /dev/null &
    disown 2>/dev/null || true
  fi
else
  # Ensure daemon actually started (bootout before bootstrap stopped previous one).
  sleep 1
  if [ "$IS_MAC" = "1" ]; then
    launchctl kickstart -k "gui/$UID_NUM/$LAUNCHD_LABEL" >/dev/null 2>&1 || true
  fi
fi

# Health check
say "等待网关健康检查…"
HEALTH_OK=0
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$PORT/" >/dev/null 2>&1; then
    HEALTH_OK=1
    break
  fi
  sleep 0.5
done

if [ "$HEALTH_OK" = "1" ]; then
  ok "Prism Gateway 已启动并通过健康检查"
else
  warn "健康检查超时，请查看日志：tail -n 50 $DIR/data/server.log"
fi

LAN_IP=""
if [ "$HOST" = "0.0.0.0" ]; then
  if [ "$IS_MAC" = "1" ]; then
    LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
  else
    LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  fi
fi

cat <<EOF

========================================================================
  ◆ Prism Gateway 部署完成
  安装目录   $DIR
  本机管理台 http://127.0.0.1:$PORT
EOF
if [ -n "$LAN_IP" ]; then
  printf '  局域网访问 http://%s:%s\n' "$LAN_IP" "$PORT"
elif [ "$HOST" = "0.0.0.0" ]; then
  printf '  局域网地址 http://<本机局域网IP>:%s\n' "$PORT"
fi
printf '  OpenAI API http://127.0.0.1:%s/v1\n' "$PORT"
printf '  管理员账号 admin\n'
printf '  管理员密码 %s（保存在 %s/.env）\n' "$PASSWORD" "$DIR"
printf '  开机自启   %s\n' "$AUTOSTART_DESC"
cat <<EOF

  常用命令：
    更新代码   cd "$DIR" && npm run update -- --restart
    查看日志   tail -f "$DIR/data/server.log"
EOF
if [ "$SERVICE_KIND" = "launchd" ]; then
  cat <<EOF
    重启服务   launchctl kickstart -k gui/$UID_NUM/$LAUNCHD_LABEL
    停止服务   launchctl bootout gui/$UID_NUM/$LAUNCHD_LABEL
EOF
elif [ "$SERVICE_KIND" = "systemd" ]; then
  cat <<EOF
    重启服务   sudo systemctl restart $SYSTEMD_UNIT
    停止服务   sudo systemctl stop $SYSTEMD_UNIT
EOF
elif [ "$SERVICE_KIND" = "systemd-user" ]; then
  cat <<EOF
    重启服务   systemctl --user restart $SYSTEMD_UNIT
    停止服务   systemctl --user stop $SYSTEMD_UNIT
EOF
fi
printf '  卸载自启   bash "%s/install.sh" --uninstall --dir "%s"\n' "$DIR" "$DIR"
cat <<EOF
========================================================================
EOF
