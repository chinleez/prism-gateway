# Prism Gateway

轻量本地 AI 网关：把多家 OpenAI 兼容与 Anthropic 订阅聚合到一个接口后面，附带中文管理台。
GitHub：<https://github.com/chinleez/prism-gateway> · License：MIT

## 功能一览

- **四种协议入口**：OpenAI Chat（`/v1/chat/completions`）、OpenAI Responses（`/v1/responses`，给 Codex）、Anthropic 原生（`/v1/messages`，给 Claude Code）、图像与向量（`/v1/images/generations`、`/v1/embeddings`），外加 `/v1/models`（按请求头自动返回 OpenAI 或 Anthropic 格式）。
- **跨协议调度**：同一个对外模型可绑多家上游线路；客户端用哪种格式，上游是哪种格式都可以，自动双向转换（工具调用、thinking、流式都支持，推理强度 `reasoning_effort` ↔ `thinking.budget_tokens` 双向映射）；轮询/加权/自适应最少在途模式下支持会话粘性，同一会话（会话头、`prompt_cache_key`、`metadata.user_id` 或首条用户消息识别）优先回到上次账号以保住上游 prompt 缓存。
- **可配置的一对多模型池与负载均衡**：一个对外模型名可绑定 N 条线路（每条线路独立配置供应商、上游模型名、权重、优先级、启停），所有对外协议自动路由。支持四种模式：`priority` 主备、`balanceMode` 池化负载均衡（`自适应均衡（最少在途）`、`按权重均衡`、`轮询均衡`）。「模型与线路」页支持开启/切换负载均衡、一键「收拢合并模型」（多模型合并为一个并去重、密钥白名单同步）、线路迁移归属；批量导入也可指定统一对外模型名直接收拢成一对多。
- **5h / 7天订阅额度窗口自适应**：自动识别 Anthropic 统一限流头、Codex `x-codex-*` 窗口头、`Retry-After` 及错误文案中的 5h/7d 限额；命中后账号暂停调度并故障转移到其它账号，下次探活排在窗口重置之后（无重置信息时 5h/7d 分别 15/60 分钟兜底，不空打上游），供应商卡片展示 5h/7d 额度进度与重置时间。
- **Command Code 等强制会话头/多端点上游支持**：自动注入与透传 `CommandCode-Session-Id`（兼容 Codex `session-id`、OpenCode `x-session-id`、Claude Code 会话头，缺省按会话内容生成稳定 ID）；导入时按 `supported_endpoints` 自动为 Claude 等模型分配 `Anthropic /messages` 上游协议（客户端 OpenAI/Anthropic 调用自动互转），线路表单也可手动覆盖「上游接口协议」，Responses 遇端点不支持自动回退 Chat 桥接。
- **Token 费用与缓存统计**：单价优先取手动自定义单价，其次自动从 OpenRouter 公开价目接口实时拉取的单价（每 24h 自动同步、SQLite 缓存断网可用，可按模型精确匹配上游模型名，不模糊误配），未匹配时回退内置兜底参考价；按每条请求上游返回的真实 usage 逐笔记账。概览页显示预估费用与缓存命中率，模型卡片标明单价来源（·自定义 / ·OpenRouter / ·兜底）并可改价，日志详情与 API 密钥显示消费金额。
- **故障转移 + 账号自动降级恢复**：限流（429）/鉴权异常（401/403）默认 1 次、服务异常（5xx/超时）连续 3 次即降级整个账号并停止调度；后台按退避节奏循环探活，**探活恢复才自动提回，没恢复永不调度**。修改密钥后自动解除降级。
- **管理台**：深色/浅色主题一键切换、手机端自适应、各账号 TPS（输出 tok/s）排行、实时降级探活倒计时、请求日志与 Token/延迟统计。
- **自动拉取批量导入**：添加供应商后自动拉取其 `/models` 模型列表，多选一键创建模型与线路；同名对外模型自动追加多供应商线路。
- **轻量自持**：单进程 + SQLite（不加密数据库、不生成 `master.key`），上游 Key 明文存本地库，网关 API Key 与管理员密码只存哈希。

## 快速启动

要求 Node.js `>= 22.13`。默认监听 `0.0.0.0`（开放局域网/内网访问），仅本机用设 `HOST=127.0.0.1`。

```bash
git clone https://github.com/chinleez/prism-gateway.git
cd prism-gateway
npm install && npm run build
npm start
```

- 管理台：`http://127.0.0.1:8787`（或 `http://<本机局域网IP>:8787`）
- 手动首次启动默认账号：`admin` / `admin123`（登录后请尽快在左下角修改）
- 数据目录：`./data/gateway.db`

### 一键脚本安装（GitHub Actions 预构建，含开机自启）

默认安装 GitHub Actions 自动构建好的预构建包（含编译好的前后端和生产依赖，带 SHA-256 校验），**下载即运行，不在本地编译**；如预构建 Release 尚未发布则自动回退源码克隆编译。可选 `--source` 强制从源码编译。

### 一键脚本安装（自动配置开机自启）
默认行为：

支持 macOS（launchd 登录自启）和 Linux（systemd 开机自启）：

```bash
# 默认内网开放 + 开机自启 + 自动生成随机密码（结束时打印，也写在 .env 中）
curl -fsSL https://raw.githubusercontent.com/chinleez/prism-gateway/main/install.sh | bash

# 指定目录/端口/密码
curl -fsSL https://raw.githubusercontent.com/chinleez/prism-gateway/main/install.sh | bash -s -- --dir ~/prism-gateway --port 8787 --password '你的密码'
```

常用参数：`--host 127.0.0.1`（仅本机）、`--no-autostart`（不注册自启）、`--update`（拉取更新并重启）、`--uninstall`（移除自启并停止，保留数据）。克隆仓库后也可直接 `bash install.sh`。

## 对外接口与鉴权

网关密钥为 `sk-prism-...`，支持 `Authorization: Bearer` 或 `x-api-key` 两种头，也可分别限制模型范围、RPM 和有效期。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/chat/completions` | OpenAI 对话（流式/非流式、工具调用） |
| POST | `/v1/responses`、`/v1/responses/compact` | OpenAI Responses（Codex 使用；不支持 `/responses` 的上游自动回退 Chat 桥接，Anthropic 上游走桥接） |
| POST | `/v1/messages`、`/v1/messages/count_tokens` | Anthropic 原生消息接口（跨 OpenAI/Anthropic 上游自动转换） |
| POST | `/v1/embeddings` | 向量嵌入（仅走 OpenAI 兼容线路） |
| POST | `/v1/images/generations` | 图像生成（仅走 OpenAI 兼容线路，支持流式图像事件） |
| GET | `/v1/models` | 模型列表（带 `anthropic-version` 头时返回 Anthropic 格式） |

## 主流 Agent 接入（已实测）

统一把 API Key 填成 Prism 的 `sk-prism-...`，`model` 填你在 Prism 里创建的对外模型名。

- **Claude Code**（已验证 Anthropic SDK 全链路；Anthropic 原生上游走原字节透传最佳）：
  ```bash
  export ANTHROPIC_BASE_URL="http://127.0.0.1:8787"
  export ANTHROPIC_AUTH_TOKEN="sk-prism-你的密钥"
  claude
  ```
- **Codex**（已用 Codex CLI 0.180 实测原生 Responses 与 Claude 桥接两种模式）：在 `~/.codex/config.toml` 加：
  ```toml
  model = "你的对外模型名"
  model_provider = "prism"

  [model_providers.prism]
  name = "Prism Gateway"
  base_url = "http://127.0.0.1:8787/v1"
  env_key = "PRISM_API_KEY"
  wire_api = "responses"
  ```
  然后 `export PRISM_API_KEY="sk-prism-你的密钥"` 运行 `codex`。
- **OpenAI / Anthropic 官方 SDK**：分别把 `base_url` 设为 `http://127.0.0.1:8787/v1`（OpenAI）或 `http://127.0.0.1:8787`（Anthropic），API Key 填 Prism 密钥即可。
- **OpenCode**（已用 OpenCode CLI v2.7 真机实测 `shell` 工具执行闭环）：选 OpenAI Compatible 提供商，Base URL 填 `http://<网关地址>:8787/v1`，Key 填 `sk-prism-...`；也可选 Anthropic 提供商指向 `http://<网关地址>:8787`（走 `/v1/messages`）。
- **Cursor、Cline、Roo Code、Continue、Cherry Studio 等**：选 OpenAI Compatible 提供商，Base URL 填 `http://127.0.0.1:8787/v1`，Key 填 `sk-prism-...`，模型选对外模型名。
- **接入 RouterPlus 等聚合上游**：作为供应商填 `OpenAI 兼容`、Base URL `https://api.routerplus.com/v1`、Key `tm_vk_...` 即可；RouterPlus 默认的 usage 流块、`cost` 和 `reasoning_content` 都能正常透传与统计。

小提示：流式请求如需确保统计到输出 TPS，建议客户端带 `stream_options: {"include_usage": true}`（Anthropic 原生上游和网关桥接的请求会自动带）。

## 路由与降级规则（简要）

- 普通路由策略（`routing_strategy`）：`priority` 主备优先、`weighted` 按权重随机、`round_robin` 轮询，失败自动切换下一条。
- **负载均衡池模式（`balanceMode`）**：开启后所有启用线路视为同一资源池，不再按优先级只打第一家——`least_inflight` 按「在途请求数 ÷ 权重」自适应分流（繁忙/慢的上游自动少分）、`weighted` 按权重比例分摊、`round_robin` 依次轮询。可用「模型与线路」卡片下拉框或接口 `PATCH /api/admin/models/:id` 传 `{ "balanceMode": "least_inflight" }` 配置；传 `null` 关闭。
- **一对多与收拢接口**：`POST /api/admin/models/:id/routes/batch` 批量挂多条线路；`PATCH /api/admin/routes/:id` 传 `modelId` 迁移线路所属模型；`POST /api/admin/models/merge` 把多个模型收拢合并（自动去重并同步 API 密钥白名单）。
- 账号降级后后台循环探活：默认 `15s → 30s → 60s → 120s`（封顶）退避；401/403 用 `/models` 探测，429/5xx 用 `max_tokens: 1` 最小推理探测真实配额。也可用页面上的「手动降级 / 恢复调度 / 立即检测恢复」干预。
- 404（上游模型名写错）只冷却单条线路，不降级整个账号。长期不用某账号请用「启用」开关停用。

## 更新（GitHub Actions 预构建，秒级生效）

每次推送 `main` 后，GitHub Actions（`.github/workflows/prebuilt.yml`）会自动做类型检查、跑测试、编译前后端，并打出包含 `dist` 与生产依赖的预构建包发布到 Release `latest`（带 `manifest.json` 和 sha256）。

- **管理台页面**：点左下角版本徽标 →「检查更新」对比本地构建与 GitHub 最新版本；点「从 GitHub 拉取更新」会**直接下载预构建包替换运行文件（不执行本地 `tsc`/`vite` 编译，几秒内完成）**，完成后点「立即重启并生效」。若预构建尚未发布则自动回退 `git pull` + 本地构建。
- **终端**：`npm run update` 同样默认应用预构建包（`-- --source` 强制源码编译，`-- --restart` 重启托管服务）；脚本安装也可运行 `install.sh --update`（默认应用预构建包并重启服务）。

纯预构建安装的目录不含 `.git` 与开发依赖，体积更小；更新只替换程序文件，**不会动 `data/` 数据库与 `.env`**。

## 常用环境变量

复制 `.env.example` 为 `.env` 按需修改：

| 变量 | 默认 | 说明 |
|---|---|---|
| `HOST` / `PORT` | `0.0.0.0` / `8787` | 监听地址与端口 |
| `DATA_DIR` | `./data` | SQLite 数据目录 |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `admin` / `admin123` | 首次建库的管理员账号 |
| `ACCOUNT_429_THRESHOLD` | `1` | 429 连续几次降级账号 |
| `BREAKER_THRESHOLD` | `3` | 5xx / 超时连续几次降级账号 |
| `RECOVERY_PROBE_INITIAL_MS` / `RECOVERY_PROBE_MAX_MS` | `15000` / `120000` | 恢复探活起始间隔与退避上限 |

## 开发

```bash
npm run dev        # 开发模式（后端 watch + Vite，访问 http://localhost:5173）
npm run typecheck  # 类型检查
npm test           # 全部测试（本地 Mock，无需外网）
npm run demo       # 演示脚本（两个 Mock 上游 + 故障转移 + 降级自动恢复演示）
```
