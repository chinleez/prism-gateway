# Prism Gateway

> GitHub 仓库：<https://github.com/chinleez/prism-gateway>

一个本地自用的轻量 AI 网关：把分散在各家厂商的 AI 模型订阅聚合到同一个 **OpenAI 兼容接口** 后面，支持同一个对外模型名绑定多条上游线路并自动故障转移，附带一个中文管理台。

- **单进程、单端口、SQLite**：不需要 Redis / Postgres / Docker 就能运行。支持一键 `install.sh` 脚本自动安装、启动并配置开机自启（默认开放内网访问）。
- **全协议入口**：支持 OpenAI 兼容（`/v1/models`、`/v1/chat/completions`、`/v1/embeddings`）、原生 Anthropic Messages（`/v1/messages`、`/v1/messages/count_tokens`）、OpenAI Responses API（`/v1/responses` 及 `/v1/responses/compact`，供 Codex / `client.responses.create` 使用）以及 `/v1/images/generations` 图像生成，Claude Code、Codex、OpenAI SDK、Anthropic SDK 都能直接接入，并透明路由到 OpenAI 或 Anthropic 上游。
- **两种上游类型**：OpenAI 兼容（OpenAI、DeepSeek、OpenRouter、硅基流动、Ollama 等）与 Anthropic 原生（Claude Messages API 自动转换）。
- **多线路故障转移**：同一个模型可配置多家供应商的线路，按优先级 / 权重 / 轮询调度，上游出错时自动切换下一条，并带线路级熔断。
- **账号自动降级 + 循环探活恢复**：遇到限流（429）或账号异常（401/403、5xx、超时）自动隔离整个账号并停止调度，后台循环探活直到确认恢复才自动提回；一直没恢复就一直不调度。
- **本地优先、数据库不加密**：单文件 SQLite 直接读写（上游 API Key 和请求头明文存储、不生成 `master.key`），方便直接备份迁移；网关 API 密钥只在创建时显示一次且只存哈希；日志不记录对话内容。

> 定位是**个人本地使用的轻量工具**：只有一个管理员，不包含注册、计费、多租户、配额、缓存、内容审核等能力。

---

## 一键安装（含开机自启动，默认开放内网）

支持 **macOS（launchd 登录自启）** 和 **Linux（systemd 开机自启）**，无需事先克隆代码，脚本会自动处理环境、构建、启动与自启注册：

```bash
curl -fsSL https://raw.githubusercontent.com/chinleez/prism-gateway/main/install.sh | bash
```

这条默认命令会做什么：

- 自动克隆代码到 `~/prism-gateway`（已存在则拉取最新代码）。
- 检查 Node.js（要求 `>= 22.13`，过低或缺失时自动通过 Homebrew 或官方二进制包安装）与 `git`。
- 执行依赖安装与 `npm run build` 构建前后端。
- **默认监听 `0.0.0.0`（开放局域网 / 内网访问）**，自动生成一个随机强密码保存到安装目录 `.env`（权限 600），并在结束时打印管理台地址、局域网地址和账号密码。
- 注册开机 / 登录自启动并立即启动服务、做健康检查：
  - macOS：写入 `~/Library/LaunchAgents/com.prism-gateway.plist`（`RunAtLoad`，异常退出自动拉起，用户登录即启动）。
  - Linux：优先写入系统级 `/etc/systemd/system/prism-gateway.service`（`enable` 开机自启，`Restart=always`）；无 sudo 权限时回退为用户级 `systemctl --user` 服务并尝试开启 `loginctl enable-linger`。

常用参数与用法（`curl | bash` 时用 `bash -s --` 传参）：

```bash
# 指定目录、端口、密码（默认即为内网模式 0.0.0.0）
curl -fsSL https://raw.githubusercontent.com/chinleez/prism-gateway/main/install.sh | bash -s -- --dir /opt/prism-gateway --port 8787 --password '改成你的强密码'

# 只想本机访问、不开放局域网：
bash install.sh --host 127.0.0.1

# 不注册开机自启、只后台启动：
bash install.sh --no-autostart

# 从 GitHub 拉取最新版本、重新构建并重启服务：
bash install.sh --update --dir ~/prism-gateway

# 停止服务并移除开机自启注册（保留代码与 data/ 数据）：
bash install.sh --uninstall --dir ~/prism-gateway
```

也可以本地克隆后执行 `bash install.sh`（脚本会直接在克隆目录内安装，不会重复 clone）。

---

## 从 GitHub 更新与页面检测更新

### 在管理台页面检测并更新（推荐）

- 左下角版本徽标（移动端在顶栏分支图标处）显示当前版本号与 Git commit；鼠标点击即可打开「版本与更新」弹窗。
- 页面打开后会自动静默检查一次（服务端 5 分钟缓存，不会频繁请求 GitHub）；当远端有新提交时版本徽标会亮起**「有新版本」**提示。
- 更新弹窗提供：
  - 当前版本、本地 commit、远端最新 commit、最新版本号、最新提交说明与时间、GitHub 直达链接。
  - 比对方式优先使用 `git fetch` 精确计算落后 / 领先提交数（`behind` / `ahead`）；非 Git 部署（如 Docker）自动回退 GitHub API 比较。
  - **「从 GitHub 拉取更新」按钮**：在后台执行 `git fetch` + `git merge --ff-only`（快进拉取，**绝不强制覆盖**本地未提交修改），只有 `package.json` / `package-lock.json` 变化时才重新安装依赖，随后自动执行 `npm run build`，弹窗内实时滚动显示拉取与构建日志。
  - 构建完成后点**「立即重启并生效」**：网关会自动平滑重启（会话保存在 SQLite 中，重启后不需要重新登录），前端自动等待服务恢复并刷新页面。
- 安全保护：检测到本地源码有未提交修改时，会自动禁用页面的自动拉取并给出说明，避免覆盖本地工作成果。

### 在终端更新

```bash
# 从 GitHub 拉取最新代码（快进合并），依赖变化才安装，自动重新构建：
npm run update

# 拉取并构建后自动重启由 launchd / systemd 托管的服务：
npm run update -- --restart

# 通过安装脚本更新并重启服务：
bash install.sh --update --dir ~/prism-gateway
```

Docker 部署时因为镜像内不含 `.git` 目录，页面会提示「非 Git 环境」并展示当前 commit 信息；更新请重新拉取镜像或重新执行 `docker build`（也可以在页面复制 GitHub 仓库链接查看最新提交）。

---

## 手动安装与快速开始

要求：**Node.js >= 22.13**（使用内置的 `node:sqlite`）。

```bash
npm install
npm run build
npm start
```

启动后：

- 管理台（本机）：<http://127.0.0.1:8787>
- 管理台（局域网内其它设备）：`http://<本机局域网IP>:8787`（默认监听 `0.0.0.0`，启动日志会打印局域网访问地址）
- OpenAI 兼容接口：`http://127.0.0.1:8787/v1`
- 默认管理员：`admin` / `admin123`（仅手动 `npm start` 首次初始化未配置时；使用 `install.sh` 部署时会生成随机密码。开放内网访问请务必修改默认密码）

数据默认保存在 `./data`：

| 文件 | 说明 |
| --- | --- |
| `data/gateway.db` | SQLite 数据库（供应商、模型、线路、密钥哈希、日志、设置） |
| `data/server.log` | 使用安装脚本启动时的服务日志 |

> **数据库不做加密**：`gateway.db` 直接以明文保存供应商的 API Key 与额外请求头，也不会生成 `master.key`。请妥善保管 `data/` 目录的文件权限，备份时直接复制整个 `data/` 目录即可。
> 从旧版本（使用 `master.key` AES 加密存储）升级时，首次启动会**自动解密并迁移为明文存储**，迁移完成后 `master.key` 不再被使用，可手动删除。管理员密码和客户端 `sk-prism-` 密钥仍然只存哈希（密码 scrypt、API Key SHA-256），与数据库是否加密无关。

### 演示脚本

```bash
npm run demo
```

会在本机临时启动两个 Mock 上游（一个 OpenAI 兼容、一个 Anthropic 原生）和一个使用临时数据目录的网关实例，自动完成：登录 → 创建供应商 → 创建模型与线路 → 创建 API 密钥 → 调用普通对话 / 流式对话 / Embeddings → 模拟主线路 503 故障转移到备用线路 → 模拟主账号 429 限流触发自动降级（验证业务流量 0 命中被降级账号）→ 解除限流后等待后台循环探活自动恢复并重新优先调度。

演示网关会继续运行方便你打开管理台查看，按 `Ctrl+C` 停止并清理临时数据；不会动到你真实的 `data/` 目录。想要演示完成后直接退出，可运行 `DEMO_ONCE=1 npm run demo`。

### 开发模式

```bash
npm run dev
```

同时启动后端（`tsx watch server/index.ts`，监听 `127.0.0.1:8787`）和 Vite 开发服务器（<http://localhost:5173>，自动代理 `/api` 与 `/v1` 到后端）。开发模式下请访问 Vite 地址。

### Docker（可选）

```bash
docker build -t prism-gateway .
docker run -d --name prism-gateway \
  -p 127.0.0.1:8787:8787 \
  -v prism-data:/data \
  -e ADMIN_PASSWORD=change-me-please \
  prism-gateway
```

容器内默认监听 `0.0.0.0:8787`，数据目录为 `/data`（挂载卷以持久化数据库与主密钥）。

---

## 使用流程

1. **添加供应商**（「供应商」页面）
   填写名称、接口类型（OpenAI 兼容 / Anthropic 原生）、Base URL、API Key、超时时间，以及可选的额外请求头（如 `HTTP-Referer`、`X-Title`）。
   - OpenAI 兼容上游的 Base URL 通常以 `/v1` 结尾，例如 `https://api.openai.com/v1`；网关会拼接 `/chat/completions`、`/embeddings`、`/models`。
   - Anthropic 原生上游填 `https://api.anthropic.com`（不带 `/v1`）；网关会自动拼接 `/v1/messages` 与 `/v1/models`。
   - 「测试连接」会使用已保存的密钥请求上游的 `/models` 接口，不会消耗对话额度。
2. **创建模型与线路**（「模型与线路」页面）
   - 模型名即客户端请求里的 `model` 字段（例如 `gpt-4o`、`claude-sonnet` 或你自定义的 `my-fast-model`）。
   - 为模型添加一条或多条线路：选择供应商、填写上游真实模型名（可以从上游拉取模型列表后选择）、优先级、权重。
   - 修改模型名时，API 密钥里的模型限制会同步更新。
3. **创建 API 密钥**（「API 密钥」页面）
   - 生成的密钥以 `sk-prism-` 开头，**完整内容只在创建时显示一次**。
   - 可选：限制可用模型、设置每分钟请求上限（RPM）、设置有效期（天）。
4. **客户端接入**：把 Base URL 改为 `http://127.0.0.1:8787/v1`，API Key 填写刚创建的 `sk-prism-...`。

使用 API 密钥调用：

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-prism-..." \
  -H "Content-Type: application/json" \
  -d '{
    "model": "demo-chat",
    "messages": [{"role": "user", "content": "你好"}]
  }'
```

流式输出：

```bash
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-prism-..." \
  -H "Content-Type: application/json" \
  -d '{
    "model": "demo-chat",
    "stream": true,
    "messages": [{"role": "user", "content": "你好"}]
  }'
```

Embeddings：

```bash
curl http://127.0.0.1:8787/v1/embeddings \
  -H "Authorization: Bearer sk-prism-..." \
  -H "Content-Type: application/json" \
  -d '{"model": "demo-embed", "input": "hello world"}'
```

Python / OpenAI SDK 示例：

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8787/v1",
    api_key="sk-prism-...",
)
resp = client.chat.completions.create(
    model="demo-chat",
    messages=[{"role": "user", "content": "你好"}],
)
print(resp.choices[0].message.content)
```

### 鉴权

- 接口支持 `Authorization: Bearer sk-prism-...`，同时兼容 `x-api-key: sk-prism-...`。
- 密钥被停用、已过期或不存在时返回 `401`；密钥未授权访问某个模型返回 `403 model_not_allowed`；超过 RPM 上限返回 `429`（带 `Retry-After` 与 `X-RateLimit-*` 响应头）。
- 所有 `/v1` 响应都带 `x-request-id` 响应头，便于和「请求日志」对照排查。

---

### Anthropic 原生客户端入口（`/v1/messages`）

除了 OpenAI 兼容接口，网关同时提供原生 **Anthropic Messages API** 入口，支持 `x-api-key`（Anthropic SDK 默认）或 `Authorization: Bearer` 两种鉴权头，以及 `anthropic-version`、`anthropic-beta` 请求头转发：

- `POST /v1/messages`：Anthropic 原生对话（支持非流式与 `stream: true` 的 Anthropic SSE 事件流：`message_start`、`content_block_start`、`content_block_delta`、`message_delta`、`message_stop` 等）。
- `POST /v1/messages/count_tokens`：返回 `{ input_tokens }` 的本地估算值，兼容会预检 token 数的客户端。
- 当请求头携带 `anthropic-version` 时，`GET /v1/models` 会返回 Anthropic 格式的模型列表；不带时保持 OpenAI 格式。
- **跨协议透明转换与故障转移**：你的请求走同一条路由策略、故障转移、账号自动降级与 TPS 统计管线——
  - 命中 **Anthropic 原生上游**：请求与响应（含流式）按字节原样透传，只替换线路的上游模型名，并把上游密钥替换为该供应商自己的密钥。
  - 命中 **OpenAI 兼容上游**：自动把 Anthropic 请求（`system`、`tools` / `tool_choice`、`tool_result`、`tool_use`、图片块、`stop_sequences` 等）转换为 OpenAI Chat Completions 请求（流式时网关自动向上游开启 `include_usage`），再把 OpenAI 的响应和 SSE chunk（含工具调用 `tool_calls` 增量参数拼接与 `reasoning_content` 思考块）转换回标准 Anthropic 消息与 SSE 事件流。
- 错误统一返回 Anthropic 错误格式 `{ "type": "error", "error": { "type": "authentication_error" | "rate_limit_error" | ..., "message": "..." } }`。

用 Anthropic 格式调用：

```bash
curl http://127.0.0.1:8787/v1/messages \
  -H "x-api-key: sk-prism-..." \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "claude-my-model",
    "max_tokens": 1024,
    "messages": [{"role": "user", "content": "你好"}]
  }'
```

**Claude Code 接入**：把 Claude Code 的 Base URL 指向网关即可（模型名填你在 Prism 中创建的对外模型名）：

```bash
export ANTHROPIC_BASE_URL="http://<网关地址>:8787"
export ANTHROPIC_API_KEY="sk-prism-你的密钥"
# 或者使用鉴权 token 形式：export ANTHROPIC_AUTH_TOKEN="sk-prism-你的密钥"
claude
```

---

### OpenAI Responses API 与图像生成

- **`POST /v1/responses`** 与 **`POST /v1/responses/compact`**（compact 仅支持 OpenAI 兼容线路）：
  - 命中 **OpenAI 兼容上游**：原生透传上游 `/responses` 接口（SSE 以 `response.completed` 结束，不补 `[DONE]`；自动从 `response.usage` 统计输入/输出 token）。若某个 OpenAI 兼容上游**不支持 `/responses`**（返回 404，例如很多只做 Chat 的上游），网关会**自动在同一家供应商上回退为 Chat 桥接**：把 Responses 请求转成 Chat Completions 发给上游，再把响应转换回标准 `response` 对象和 `response.*` SSE 事件流（结束发 `response.completed`，中途失败发 `response.failed`，与 Codex 重试机制兼容）。
  - 命中 **Anthropic 原生上游**：自动把 Responses 请求（`instructions`、`input` 消息数组、`function_call` / `function_call_output`、Responses 的 `tools` 结构、`max_output_tokens`、`reasoning.effort` 等）转换为上游对话请求，再把结果转换回 Responses `response` 对象与流式事件——**Codex 可以直接通过 Anthropic 账号运行 Claude 模型**（工具调用的 `arguments` 增量拼接也会正确转换）。
  - 支持自定义工具 `custom_tool_call` ↔ 函数字符串参数映射，Responses `function_call` 的 `call_id` 对齐 OpenAI `tool_call_id`。
- **`POST /v1/images/generations`**：使用模型的 **OpenAI 兼容类型**线路，原样透传 `prompt`、`size`、`n`、`quality`、`response_format`、`stream` 等字段并返回 `b64_json` 或上游原生响应（流式图像生成同样透传）。仅有 Anthropic 线路的模型调用它返回 `400 unsupported_endpoint`。

**Codex 接入 Prism 示例**（在 `~/.codex/config.toml` 中配置）：

```toml
model = "你的对外模型名"
model_provider = "prism"

[model_providers.prism]
name = "Prism Gateway"
base_url = "http://127.0.0.1:8787/v1"
env_key = "PRISM_API_KEY"
wire_api = "responses"
```

然后 `export PRISM_API_KEY="sk-prism-你的密钥"` 后运行 `codex` 即可。

---

## 接入 RouterPlus 作为上游供应商

如果你购买了 RouterPlus（<https://app.routerplus.com>）的额度，可以直接在 Prism 里把它当作一家供应商聚合进来：

1. 「供应商」→「添加供应商」：
   - **名称**：`RouterPlus`
   - **接口类型**：`OpenAI 兼容`
   - **Base URL**：`https://api.routerplus.com/v1`
   - **API Key**：你的 RouterPlus 密钥（`tm_vk_...`）
   - **超时时间**：建议设为 `180000`～`300000`（毫秒，慢思考模型首字较慢；RouterPlus 流式会发 `: processing` 保活帧，网关的流式超时按相邻数据块间隔计算）
2. 「模型与线路」添加模型（对外名自定，例如 `claude-sonnet-4-5` 或 `claude-haiku-4-5`）→ 添加线路选择 `RouterPlus` 供应商（上游模型名可点「拉取模型」从它的 `/v1/models` 选择，例如 `claude-haiku-4-5`、`gpt-4o-mini`）。
3. **兼容细节（已验证）**：
   - 鉴权支持 `Authorization: Bearer tm_vk_...`，也支持 `x-api-key`（走 Prism 对外接口时两种都行）。
   - RouterPlus 流式**默认总是发送带 usage 的尾块**（`choices: []`），还会发送 `reasoning_content` 思考增量、`: processing` 保活注释，以及 `usage.cost`、`prompt_tokens_details.cached_tokens` 等扩展字段——Prism 按字节原样透传给客户端，同时旁路解析 usage 统计 Token 与各家 TPS，客户端传不传 `stream_options.include_usage` 都不影响。
   - 非流式响应中的 `reasoning_content`、`cost`、缓存拆分字段原样保留。
   - 上游返回的 `model` 字段：Chat 透传保留上游原值，Responses 原生透传保留上游原值；跨协议转换（如 Anthropic `/v1/messages` 走 OpenAI 上游、Responses 桥接）时响应里的 `model` 统一为你请求时填的对外模型名。

---

## 路由策略与故障转移

每个模型选择一种策略：

| 策略 | 说明 |
| --- | --- |
| `priority`（优先级优先，默认） | 按优先级数字从小到大尝试；同优先级内按权重随机排序。 |
| `weighted`（按权重随机） | 每次请求按线路权重随机排序，权重越大越常被优先选中。 |
| `round_robin`（轮询） | 按优先级和创建顺序依次轮转，均匀分摊请求。 |

所有策略都带故障转移：按顺序尝试候选线路，遇到可重试的失败就切换到下一条线路，直到成功或全部失败。日志里的「尝试次数」即本次请求走过的线路数。

**会触发故障转移的状态**：`401`、`403`、`404`、`408`、`409`、`429`、所有 `5xx`（包括 Anthropic 的 `529`）。

**不会重试、直接透传给客户端的状态**：`400`、`413`、`422` 等请求本身有问题的错误——换一条线路结果通常也一样。

### 账号级自动降级与循环探活恢复

当上游返回**账号级问题**时，网关会把整个**供应商（账号）**标记为「降级保护」状态，而不是只冷却一条线路。它的所有模型、所有线路都会立刻停止调度，且**没有兜底重试**：

| 错误类型 | 判定为账号降级的条件（均可通过环境变量调整） | 说明 |
| --- | --- | --- |
| 鉴权异常 `401` / `403` | 连续达到 `ACCOUNT_AUTH_THRESHOLD` 次（默认 **1** 次） | Key 失效、被封禁或权限异常 |
| 限流 `429` | 连续达到 `ACCOUNT_429_THRESHOLD` 次（默认 **1** 次） | 配额耗尽、速率超限等 |
| 服务异常 / 网络故障（`5xx` 含 `529`、`408`、连接失败、请求超时） | 连续达到 `BREAKER_THRESHOLD` 次（默认 **3** 次，与线路熔断阈值共用） | 上游服务不稳定、网络不可达 |
| `404`（上游模型不存在）及其它 4xx | **不降级账号** | 通常是这条线路的上游模型名写错，只走下方的「单线路冷却」 |

**降级之后会发生什么：**

1. **完全停止调度**：路由查询会直接排除 `degraded_at IS NOT NULL` 的供应商，无论它的优先级多高、其它线路是否也失败，都**不会把请求发给它兜底**。如果降级发生在一次请求的中途，本次后续属于该账号的其它线路也会被跳过。
   - 某个模型的所有可用账号都处于降级状态时，客户端会收到 `503 no_available_route`，错误信息明确说明「可用上游账号均处于降级保护状态，后台正在循环探活检测」。
   - 探活只发专门的检测请求，**不会把用户真实的对话请求拿去做试探**。
2. **循环探活检测恢复**：后台按**指数退避**节奏持续检测，直到恢复为止，永不放弃：
   - 默认间隔：降级后 **15s** 首次检测 → 未恢复则 **30s** → **60s** → 封顶 **120s**（可通过 `RECOVERY_PROBE_INITIAL_MS` / `RECOVERY_PROBE_MAX_MS` 配置）。
   - **鉴权类降级（401/403）**：优先请求轻量的 `GET /models` 验证密钥是否恢复有效（不消耗生成额度）；若该上游没有 `/models`（404/405）再回退到最小对话请求。
   - **限流 / 服务异常类降级（429 / 5xx / 超时）**：向该供应商的一条线路发送 `max_tokens: 1`、内容为 `ping` 的**最小真实推理请求**。这样做是因为很多平台在配额耗尽时 `/models` 依然返回 200，只有真实生成才能确认限流已解除。
   - 探活结果判定：`2xx` 视为恢复；`401/403/429/5xx/超时/网络失败` 视为未恢复（继续退避重试）；探活返回 `400/422` 参数校验错误（且错误里不含配额/限流字样）说明上游已能正常受理该账号请求，也视为恢复，避免因个别模型不支持 `max_tokens` 而误判。
   - 探活全部走独立的超时控制（默认 `RECOVERY_PROBE_TIMEOUT_MS=10000`），并发执行，不会拖垮网关。
3. **恢复后自动提上来**：探活一通过，立即清除降级状态、清空该供应商所有线路的熔断计数，重新按模型原有的优先级 / 权重 / 轮询策略调度，恢复第一次优先级。
4. **持久化、重启不丢**：降级状态保存在 SQLite 里。服务重启后仍处于降级状态的账号不会自动复活，而是继续进入循环探活，直到真正恢复。
5. **手动干预（管理台「供应商」卡片）**：
   - 「立即检测恢复」：马上手动触发一次恢复探活（与后台同一套判定标准），通过就立刻提上来，不通过则继续降级与退避。
   - 「恢复调度」：跳过探活，由管理员直接强制恢复。
   - 「手动降级」：手动把某个正常账号放入降级状态（同样会被循环探活并在探活通过后自动恢复）。
   - **修改 API Key / Base URL / 额外请求头 / 接口类型**保存后，会自动解除降级并立即恢复调度（例如换了一个新 Key 就不需要干等下一轮探活）。
   - 降级卡片会实时显示：降级原因、未恢复探活次数、下次检测倒计时、当前退避间隔、上次探活结果；页面自动静默刷新。
   - 如果想让一个账号**长期停用且不做自动探活**，请使用右上角「启用」开关把它停用，而不是降级。
6. **单线路冷却（未触发账号降级的情况）**：单条线路（如个别模型 404）连续失败达到 `BREAKER_THRESHOLD`（默认 3）次后冷却 `BREAKER_COOLDOWN_MS`（默认 30 秒），期间优先使用同账号或其它账号下的健康线路；任意成功即清零该线路失败计数。

**流式请求**：网关按字节透传 OpenAI 兼容上游的 SSE，并旁路解析 usage 统计 Token。流一旦开始输出，就不会再切换线路；若中途中断会记录为 `502` 并向客户端发送 SSE 错误事件（不触发账号降级）；客户端主动断开记为 `499`。

**流式请求**：网关按字节透传 OpenAI 兼容上游的 SSE，并旁路解析 usage 统计 Token。流一旦开始输出，就不会再切换线路；若中途中断会记录为 `502` 并向客户端发送 SSE 错误事件；客户端主动断开记为 `499`。

**Anthropic 线路转换**：网关会把 OpenAI Chat Completions 请求（含 `system` 消息、图片输入、`tools` / `tool_choice`、`max_tokens` / `max_completion_tokens`、`temperature`、`top_p`、`stop` 等）转换为 Anthropic Messages API 请求，并把非流式响应或 SSE 事件流转换回 OpenAI 格式（含 tool_calls 与 usage）。
已知限制：

- 暂不支持 `n > 1`（返回 `400 unsupported_parameter`）。
- Embeddings 接口只会使用 OpenAI 兼容类型的线路；如果模型只有 Anthropic 线路，返回 `400 unsupported_endpoint`。

---

## 管理台

中文界面，默认深色（midnight + prism），支持顶栏右侧「深色 / 浅色」一键切换黑白主题（登录页右上角也可切换），选择会记住在浏览器 `localStorage` 中，刷新不闪屏。浅色模式下棱镜光束、图表、徽章、弹窗、输入框、终端代码块都会同步适配高对比配色。管理台包含：

- **概览**：接入引导清单、请求总数 / 平均延迟 / Token 用量 / 可用模型统计、请求趋势图（24 小时 / 7 天 / 30 天）、模型调用排行、最近请求、**各账号 TPS 排行**（输出 tok/s 对比条形 + 首字延迟 + 状态，随 24h/7d/30d 时间范围切换）、快速接入代码片段。
- **各家的 TPS（输出速度）**：`TPS = 输出 Tokens ÷ 生成耗时`。流式请求的生成耗时扣除**首字等待（TTFT）**，只算首 token 之后到结束的生成时间；故障转移时也只算最终命中那条上游自身的耗时，不把前面失败线路的耗时算进去。非流式按命中上游的请求总耗时计算。只统计**成功且返回了 `completion_tokens` 的请求**，按「总输出 Tokens ÷ 总生成耗时」加权汇总（样本不足或模型未返回 usage 时显示 `—`；流式请求如果希望总是能统计 TPS，建议客户端开启 `stream_options: {"include_usage": true}`，Anthropic 上游会自动统计）。在「概览」的「各账号 TPS」卡片、「供应商」卡片的「24h 输出 TPS」栏，以及「请求日志 → 详情」的「上游耗时 / 首字」中都可以查看。
- **模型与线路**：按模型分组展示线路、健康状态与冷却倒计时；支持新建 / 编辑 / 启停 / 删除模型与线路，拉取上游模型列表。
- **供应商**：卡片展示地址、密钥提示、超时、线路数量与健康状况；支持测试连接、编辑、启停、删除、手动降级 / 恢复调度 / 立即检测恢复。降级中的卡片高亮提示原因、探活次数与下次检测倒计时，并随后台探活自动更新。编辑时 API Key 与额外请求头**留空表示保持不变**，填写才会替换，勾选「清除」才会移除（修改密钥或地址会自动解除降级）。
- **API 密钥**：创建（完整密钥仅显示一次）、编辑名称 / 模型限制 / RPM / 启停、删除。
- **请求日志**：按模型、供应商、成功 / 失败、关键字筛选；游标分页加载更早记录；可开启 5 秒自动刷新；点击行查看请求详情（请求 ID、线路 ID、耗时、Token、尝试次数、错误信息等）。日志只保存元数据，不保存对话内容或完整密钥。

安全相关：

- 管理台使用单管理员账号 + 密码登录，会话通过 HttpOnly、SameSite=Strict 的 Cookie 维持。
- 仍在使用默认密码时，每个页面顶部会显示警告横幅。
- 修改密码后所有旧会话立即失效（包括其它设备），并重新下发 Cookie。
- 上游 API Key 与额外请求头以明文保存在本地 SQLite（不加密，不生成 `master.key`）；管理接口只返回 `apiKeySet` 与打码提示（如 `••••-123`），额外请求头只返回名称列表，不回显明文值。

---

## 配置项

复制 `.env.example` 为 `.env` 后按需修改，或直接通过环境变量传入。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | 监听地址。默认 `0.0.0.0` 开放内网 / 局域网访问；仅限本机使用改为 `127.0.0.1`。 |
| `PORT` | `8787` | 监听端口。 |
| `DATA_DIR` | `./data` | 数据目录（SQLite 数据库与 `master.key`）。 |
| `ADMIN_USERNAME` | `admin` | 首次启动创建的管理员用户名（之后以数据库为准）。 |
| `ADMIN_PASSWORD` | `admin123` | 首次启动创建的管理员密码；之后请在管理台内修改。 |
| `ENCRYPTION_KEY` | 无 | 已废弃，正常不设置（数据库不加密）。仅用于旧版本加密数据在 `master.key` 丢失时的迁移解密。 |
| `SESSION_TTL_HOURS` | `24` | 管理员登录会话有效期（小时）。 |
| `UPSTREAM_TIMEOUT_MS` | `60000` | 上游请求超时（毫秒）；流式请求表示等待响应头 / 相邻数据块的最大间隔。单个供应商可在管理台单独设置超时。 |
| `BREAKER_THRESHOLD` | `3` | 线路连续失败多少次后进入冷却。 |
| `BREAKER_COOLDOWN_MS` | `30000` | 线路冷却时长（毫秒）。 |
| `ACCOUNT_AUTH_THRESHOLD` | `1` | 401/403 鉴权异常连续多少次后降级整个账号。 |
| `ACCOUNT_429_THRESHOLD` | `1` | 429 限流连续多少次后降级整个账号。 |
| `RECOVERY_PROBE_INITIAL_MS` | `15000` | 降级后首次恢复探活的等待时间（毫秒）。 |
| `RECOVERY_PROBE_MAX_MS` | `120000` | 循环探活指数退避的最大间隔上限（毫秒）。未恢复会一直按退避间隔探测。 |
| `RECOVERY_PROBE_TIMEOUT_MS` | `10000` | 单次恢复探活请求的超时时间（毫秒）。 |
| `MAX_LOGS` | `5000` | 保留的请求日志条数上限（后台定时清理）。 |
| `CORS_ORIGINS` | 不开启 | 允许跨域访问 `/v1/*` 的来源，逗号分隔；`*` 表示允许任意来源。管理台 Cookie 鉴权不走 CORS。 |
| `COOKIE_SECURE` | `false` | 通过 HTTPS 访问管理台时设为 `true`，让会话 Cookie 带上 `Secure`。 |

---

## 项目结构

```text
prism-gateway/
├── server/                 # 后端（TypeScript，Express 5 + node:sqlite）
│   ├── index.ts            # 入口：启动、优雅退出、定时清理日志
│   ├── app.ts              # 应用装配：安全头、/v1、/api/admin、静态管理台与 SPA 回退
│   ├── admin.ts            # 管理 API（登录、供应商、模型与线路、API 密钥、日志、统计）
│   ├── config.ts           # 环境变量读取
│   ├── crypto.ts           # AES-256-GCM 加解密与哈希工具
│   ├── db.ts               # SQLite 建表与访问封装
│   ├── http.ts             # 请求体校验与统一错误格式
│   └── gateway/            # /v1 网关：鉴权、限流、路由、熔断、协议双向转换、Responses/Images、故障转移
├── web/                    # 管理台前端（React 19 + Vite 8 + Tailwind CSS v4）
│   └── src/
│       ├── pages/          # 登录、概览、模型与线路、供应商、API 密钥、请求日志
│       ├── components/     # 布局、图表、弹窗、Toast、通用 UI
│       └── api.ts / types.ts / format.ts / hooks.ts
├── scripts/
│   ├── demo.ts             # npm run demo 演示脚本（Mock 上游 + 故障转移 + 降级恢复演示）
│   ├── update.mjs          # npm run update 命令行从 GitHub 拉取更新脚本
│   └── restart-server.mjs  # 页面触发更新后的独立平滑重启辅助脚本
├── install.sh              # 一键安装/更新/开机自启/卸载自启脚本（launchd / systemd）
├── Dockerfile / .dockerignore
├── LICENSE                 # MIT 开源协议
├── tests/                  # Vitest 测试（单元 + 集成，使用内置 Mock 上游）
├── .env.example
└── README.md
```

构建产物：`dist/server`（后端 JS）与 `dist/web`（管理台静态资源，由后端直接托管）。`npm start` 运行 `dist/server/index.js` 并内嵌管理台；未构建前端时访问 `/` 只会看到 API 运行提示。

---

## 接口速览

### OpenAI 兼容接口（需要 API 密钥）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /v1/models` | 列出所有已启用模型。 |
| `GET /v1/models/:model` | 获取单个已启用模型信息。 |
| `POST /v1/chat/completions` | 对话补全，支持 `stream`、`tools`、`stream_options.include_usage` 等。 |
| `POST /v1/responses`、`POST /v1/responses/compact` | OpenAI Responses API（Codex 使用）：OpenAI 原生透传（不支持 `/responses` 的上游自动回退 Chat 桥接），Anthropic 线路走 Chat 桥接转换。 |
| `POST /v1/images/generations` | 图像生成（`b64_json` / 流式图像 SSE），使用 OpenAI 兼容类型线路。 |
| `POST /v1/messages` | **Anthropic 原生 Messages 接口**（流式/非流式、工具调用、thinking 块、跨 OpenAI/Anthropic 上游双向协议转换）。 |
| `POST /v1/messages/count_tokens` | **Anthropic token 估算接口**（返回 `{ input_tokens }`）。 |
| `POST /v1/embeddings` | 文本向量，只使用 OpenAI 兼容类型的线路。 |

错误统一为 OpenAI 风格：

```json
{ "error": { "message": "…", "type": "…", "param": null, "code": "…" } }
```

常见 `code`：`invalid_api_key`（401）、`api_key_disabled` / `api_key_expired`（401）、`model_not_found`（404，模型不存在、已停用或未启用线路）、`model_not_allowed`（403）、`rate_limit_exceeded`（429）、`unsupported_endpoint`（400）、`no_available_route`（503）、`upstream_stream_error`（流式响应中断）。上游最终失败时会把上游的状态码（如 502 / 503 / 429）与错误信息透传给客户端。

### 管理 API（`/api/admin`，Cookie 会话鉴权）

| 路径 | 说明 |
| --- | --- |
| `POST /auth/login`、`POST /auth/logout`、`GET /auth/me`、`POST /auth/change-password` | 登录、退出、当前管理员信息、修改密码 |
| `GET/POST /providers`、`PATCH/DELETE /providers/:id` | 供应商增删改查 |
| `POST /providers/:id/test`、`GET /providers/:id/remote-models` | 测试连接（打 `/models`）、拉取上游模型列表 |
| `POST /providers/:id/probe` | 立即执行一次恢复探活，通过则解除降级并返回结果与最新供应商信息 |
| `POST /providers/:id/recover`、`POST /providers/:id/degrade` | 手动恢复调度、手动降级 |
| `GET/POST /models`、`PATCH/DELETE /models/:id` | 模型增删改查 |
| `POST /models/:id/routes`、`PATCH/DELETE /routes/:id` | 线路增删改查 |
| `GET/POST /api-keys`、`PATCH/DELETE /api-keys/:id` | API 密钥管理（创建时返回一次完整 `key`） |
| `GET /logs` | 请求日志，支持 `limit`、`cursor`、`model`、`providerId`、`status=success\|error`、`q` |
| `GET /stats?range=24h\|7d\|30d` | 概览统计（总量、时间序列、模型排行、供应商维度与各家 TPS、配置计数） |
| `GET /update/status?force=1` | 检查 GitHub 更新状态（当前/远端版本、commit、落后提交数、更新任务与日志快照） |
| `POST /update/check`、`POST /update/pull`、`POST /update/restart` | 强制检查更新、从 GitHub 拉取并构建更新、重启服务使更新生效 |

管理 API 错误格式：`{ "error": { "message": "…", "code": "…", "fields"?: { … } } }`。

---

## 开发与测试

```bash
npm run typecheck   # 后端 + 前端 TypeScript 检查
npm test            # Vitest：单元测试 + 网关 / Anthropic 集成测试
npm run build       # 编译后端并构建前端
```

测试使用内置的本地 Mock 上游和临时数据目录，不会访问外网，也不会触碰 `./data`。

---

## 常见问题

- **启动提示端口被占用**：设置 `PORT` 环境变量后重试，或关闭占用 `8787` 的进程。
- **管理台打不开 / 只看到一段文字提示**：先执行 `npm run build` 再 `npm start`；开发模式请访问 Vite 的地址（默认 `http://localhost:5173`）。
- **请求一直报 502 / 503**：到「请求日志」查看错误列，再到「模型与线路」查看线路健康状态。常见原因是 Base URL 写错（OpenAI 兼容通常需要带 `/v1`，Anthropic 不需要）、上游密钥失效、或上游模型名不存在。
- **供应商保存后再编辑，密钥框是空的**：这是正常的——密钥不会回显。留空保存表示保持原密钥不变。
- **忘记管理员密码**：停止服务，删除 `data/gateway.db` 会清空全部配置重新开始；或者用 `sqlite3 data/gateway.db` 手动重置 `settings` 表中的密码哈希（不推荐非必要操作）。请在操作前备份 `data/`。
