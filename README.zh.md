> **语言 / Language**: [English](README.md) | **简体中文**

# `@local/dsh-bridge` — DSH 外部主控桥接与全双工通信总线

`@local/dsh-bridge` 是一个零外部依赖的 Node.js（`>=20`，ESM）DeepSeek Harness（DSH）Cordis Host+Client 插件，配套通用 stdio **MCP（Model Context Protocol）** 服务与命令行工具（CLI）。它让 **Antigravity**、**Claude Code** 与 **Codex CLI** 等外部智能体编排工具能够在严格受控的权限边界内充当外部 Meta-Leader，驱动白名单内的 DSH 会话并进行本机零轮询全双工消息协同。

---

## 1. 安全模型（默认拒绝 / Fail-Closed）

- **默认完全关闭**：`cordis.patch.yml` 中 `enabled: false`、`allowCreateSession: false`。在用户主动进入 **DSH 设置 → 外部主控桥接** 打开开关（或在配置中显式开启）前，不会监听任何套接字，也不会触碰任何 DSH 会话。
- **官方受控 DSH RBAC（`ctx.remoteAccess`）**：
  - 绝不读取 `~/.dsh/.credentials.yaml`，绝不伪造浏览器登录 Cookie，也绝不回退到 `owner` 身份。
  - 按客户端名称（`^[a-z0-9._-]{1,32}$`，如 `antigravity`、`claude-code`、`codex`）通过 `ctx.connection.createPeer({ principal: { kind: 'external-leader', client }, interactions: 'none' })` 创建隔离的非 owner Peer（无法代答本机用户的审批弹窗）。
  - 会话访问权限仅包括 `session/prompt`、`session/state`、`session/wait` 与 `session/cancel`。默认按会话 ID（`allowSessions`）和工作区（`allowWorkspaces`）放行。
  - **允许所有会话**（`allowAllSessions`，默认关闭）对所有已接入的客户端生效。开启后，DSH 列出的现有和后续主会话都可访问，包含会话事件和双工投递。子智能体不在此开关的授权范围内，归档会话仍受宿主限制。关闭开关立即恢复已保存的白名单，已写入通道的历史消息仍会保留。
  - **仅当** `allowCreateSession === true` 时才在白名单工作区上授予 `session/create`；在设置页关闭该开关时会立即触发 `ctx.remoteAccess.invalidate(...)`，并以 HTTP `403`（`CREATE_SESSION_DISABLED`）拒绝一切 `create_session` 请求。
  - 永不调用 `session/selectModel`（避免篡改本机默认模型）或 `commands/execute`。新建会话时指定的 `model` 只写进该会话。
  - 在 **外部主控桥接 → 新建会话策略 → 新建会话默认权限上限** 中，可选仅可查看（`read-only`）、工作区内修改（`workspace-write`，初始值）或完全权限（`danger-full-access`）。桥接会在投递首条消息前应用权限，保留已有会话和 DSH 的全局设置。静态配置中显式指定的 `maxCreatePreset` 是设置页也不能突破的上限。
  - **完全权限**允许新会话修改工作区外的文件，执行命令无需逐次审批。选择此项后，所有接入客户端在白名单工作区新建会话时都默认使用完全权限。单次调用可用 MCP 的 `preset` 或 CLI 的 `--preset` 请求更低权限。客户端请求超出上限时返回 `PRESET_NOT_ALLOWED`。
- **纯本机私有传输**：
  - 仅监听本机私有 Unix 域套接字 `~/.local/state/dsh-bridge/bridge.sock`（目录权限 `0700`，套接字与文件权限 `0600`），绝不监听 TCP 或 `0.0.0.0`。
  - 使用独立 32 字节 CSPRNG `base64url` Bearer 令牌（保存在 `~/.local/state/dsh-bridge/token`，`0600`）并以 `crypto.timingSafeEqual` 常量时间校验。
  - 请求体严格限制 `≤ 1 MiB`（双工消息 `≤ 64 KiB`）；内存审计环仅保留元数据，绝不记录令牌明文或提示词/消息正文。

---

## 2. 安装指南

运行示例时，请将 `/path/to/dsh-bridge` 换成本地仓库的绝对路径。

### A. DSH Desktop（`--profile desktop`）

1. 将插件链接到 DSH Desktop profile：

   ```bash
   dsh plugin --profile desktop add link:/path/to/dsh-bridge
   ```

   *（手动配置说明）*：若你的 DSH 版本在 `~/.dsh/profiles/desktop/` 下手动维护插件清单，请确保 `~/.dsh/profiles/desktop/package.json` 中包含 `"@local/dsh-bridge": "link:/path/to/dsh-bridge"`，且 `cordis.patch.yml` 包含安全默认配置：

   ```yaml
   - insert:
       - id: dsh-bridge
         name: '@local/dsh-bridge'
         config:
           enabled: false
           allowAllSessions: false
           allowCreateSession: false
   ```

2. **重启一次 DSH Desktop** 以加载 `@local/dsh-bridge`。
3. 打开 **DSH 设置 → 外部主控桥接（External Leader Bridge）**：
   - 打开总开关 **启用外部主控桥接**。
   - 在「会话访问权限」中按会话 ID 或工作区放行，也可以打开「允许所有会话」。设置页保存的开关值优先于静态配置。
   - 新建会话另需开启「允许新建会话」并放行目标工作区。桌面端可从「快捷添加已识别工作区」选择工作区，调用时传工作区 ID 或已映射的绝对路径。
   - 除非明确需要由外部主控创建新会话，否则保持 **允许新建会话（`create_session`）** 为默认的关闭状态（OFF）。

### B. DSH Web（`--profile web`）

DSH Web 与 Desktop 共享 `DSH_HOME=~/.dsh`，但使用 `web` profile（`~/.dsh/profiles/web/`）：

```bash
dsh plugin --profile web add link:/path/to/dsh-bridge
# 然后重启 DSH Web
```

*（若是 `DSH_HOME=~/.dsh-alt` 下的独立开发实例，请执行 `DSH_HOME=~/.dsh-alt dsh plugin --profile web add link:/path/to/dsh-bridge`。）*

> **多实例共存提示**：如果在同一台机器上同时运行 **DSH Desktop** 与 **`DSH Web`**，建议只在其中一个实例里开启桥接总开关（两者共享 `~/.dsh` 会话），或在其中一个 profile 的 `cordis.patch.yml` 中指定不同的 `stateDir`（例如 `stateDir: ~/.local/state/dsh-bridge-web`）。本插件在绑定套接字前会探测活性，遇到其他存活实例会安全报 `EADDRINUSE` 而绝不强行覆盖对方的 `bridge.sock`。

---

## 3. 外部主控 MCP 接入配置

`mcp/server.mjs` 在本机启动时直接读取 `~/.local/state/dsh-bridge/token`（`0600`）并连接 `~/.local/state/dsh-bridge/bridge.sock`（`0600`）。**切勿将令牌明文粘贴到任何外部配置文件中。**

### Antigravity

**方式一：原生 Antigravity 插件管理器（推荐）**：

在仓库根目录运行以下命令，生成本机配置并链接插件。安装脚本从[配置模板](antigravity-plugin/mcp_config.json.sample)生成 `antigravity-plugin/mcp_config.json`，自动填入本机服务路径，保留已有配置。Git 和 npm 打包均排除此文件。也可手动将模板复制到同目录，去掉 `.sample` 后缀，再修改副本中的服务路径。

```bash
npm run setup:antigravity
mkdir -p ~/.gemini/config/plugins
ln -s "$PWD/antigravity-plugin" ~/.gemini/config/plugins/dsh-bridge
```

**方式二：手动配置 `~/.gemini/config/mcp_config.json`**：

```json
{
  "mcpServers": {
    "dsh-bridge": {
      "command": "node",
      "args": [
        "/path/to/dsh-bridge/mcp/server.mjs",
        "--client",
        "antigravity"
      ]
    }
  }
}
```

### Claude Code

```bash
claude mcp add dsh-bridge -- node /path/to/dsh-bridge/mcp/server.mjs --client claude-code
```

### Codex CLI（`~/.codex/config.toml`）

```toml
[mcp_servers.dsh_bridge]
command = "node"
args = ["/path/to/dsh-bridge/mcp/server.mjs", "--client", "codex"]
tool_timeout_sec = 320
```

若 Codex 找不到 `node`，将 `command` 改为 `command -v node` 输出的绝对路径。用 `codex mcp get dsh_bridge` 核对配置。320 秒的工具超时覆盖最长 300 秒的 `dsh_wait_turn`。

**双工通信**需要 Codex 侧有活跃的接收端。在同一通道并发调用 `dsh_duplex_wait(to_filter="codex")` 和 `dsh_duplex_post(await_reply=true)`。当 DSH 反向发起 `ask` 时，用 `dsh_duplex_post` 将 `to` 设为来信的 `from`，将 `in_reply_to` 设为来信的 `id`。DSH 再用 `post --reply-to` 回答原请求。若客户端只能串行调用工具，发送时省略 `await_reply`，按 `seq` 顺序接收和处理消息。消息总线不会自行唤醒空闲的 Codex 对话。

*（MCP 与 CLI 均支持可选环境变量覆盖：`DSH_BRIDGE_STATE_DIR`、`DSH_BRIDGE_SOCKET`、`DSH_BRIDGE_TOKEN`、`DSH_BRIDGE_CLIENT`。）*

---

## 4. MCP 工具集与全双工双向协同工作流

### MCP 工具清单（共 9 个工具）

| 工具名 | 说明 |
|---|---|
| `dsh_list_sessions` | 按最近更新时间列出可访问的会话。可传 `limit: 20`，再用返回的 `nextOffset` 作为下一页的 `offset`。省略参数返回全部会话 |
| `dsh_session_status` | 查询指定白名单会话的详细状态（含队列长度、游标、`ask_user_question`/审批等待详情及最近错误） |
| `dsh_send_prompt` | 通过 DSH 原生 `agent-message`（`form: "relay"`）向白名单会话投递智能体消息（`mode` 默认 `"steer"`、可选 `"inject"` 被动不唤醒与 `"queue"` 排入下一轮；支持 `sender`、`asUser`、幂等 `requestId` 及 `wait: true`） |
| `dsh_wait_turn` | 等待当前轮次结束（`idle`）、停在人工审批/提问（`input-required`）或超时，并返回最终回答文本 |
| `dsh_cancel_turn` | 请求取消白名单会话中正在运行的轮次 |
| `dsh_create_session` | 在白名单工作区内创建新会话（需设置页开启 `allowCreateSession`，自动执行 `maxCreatePreset` 限权）；可用 `model` 指定该会话的模型，格式 `provider/model[:effort]` |
| `dsh_duplex_post` | 向全双工通道（`<stateDir>/channels/<ch>.jsonl`）投递消息；支持同时注入白名单会话（`deliver_to_session: true`，`deliver_mode: "steer" \| "inject" \| "queue"`，`sender`，`as_user`）或阻塞等待回复（`await_reply: true`） |
| `dsh_duplex_read` | 按游标 `after_seq` 非阻塞读取通道消息（支持 `to_filter` 过滤接收方） |
| `dsh_duplex_wait` | 通道零轮询响应式长等待：有新消息或 DSH 会话事件到达的瞬间立即唤醒返回 |

### 双向协同工作流（`DSH <-> External Harness`）

1. **外部主控 → DSH（原生 `agent-message` 接力通道：`steer` / `inject` / `queue`）**：
   - 默认路径（`asUser: false`）下，`dsh_send_prompt`（及 `deliver_to_session: true` 的 `dsh_duplex_post`）通过 `ctx.sessionController.resolveAgent(sessionId)` 解析目标存活 Agent，构造深度冻结的 DSH 原生 `source: { kind: 'agent-message', form: 'relay', senderSessionId }` 消息（`External agent (<sender>) sent a message:\n...`），绝不静默伪造人类用户气泡（若宿主缺失 `resolveAgent` 则直接返回 `503 CAPABILITY_UNAVAILABLE`）：
     - **`mode: "steer"`（默认）**：调用 `agent.steer(message)`（`next-step`, `wakeup=true`），运行中在下一步立即插入（UI 显示「已注入上下文」），空闲时直接唤醒开轮（UI 显示「收到任务消息」）。
     - **`mode: "inject"`**：调用 `agent.inject(message)`（`next-step`, `wakeup=false`），运行中在下一步注入，但**不会唤醒**空闲会话，适合非紧急背景同步（FYI）。
     - **`mode: "queue"`**：调用 `agent.followup(message)`（`next-turn`, `wakeup=true`），排入下一轮直至当前轮次结束。
     - *（可选 `asUser: true` 逃生通道）*：显式走 `typertGateway` `session/prompt` RPC（仅支持 `"steer" | "queue"`，搭配 `"inject"` 返回 `400`）。
   - 通过 `dsh_wait_turn` 等待结果，或监听 `"events"` 通道（`dsh_duplex_wait(channel="events", after_seq=...)` 或 `GET /v1/duplex/stream?channel=events` SSE 流）。
   - 每当白名单会话完成轮次、报错或进入人工审批/提问等待时，宿主插件会自动向 `"events"` 通道（及已订阅的 `<session-id>` 通道）推送 `session_idle`、`session_waiting_input` 或 `session_error` 事件，无需睡眠轮询。
2. **DSH → 外部主控（反向阻塞提问 `ask` / 请求评审）**：
   - DSH 会话内部可通过命令行执行 `dsh-bridge ask` 向外部主控发起架构裁决或代码审查请求，并在原地阻塞直至外部主控回复：

     ```bash
     node /path/to/dsh-bridge/bin/dsh-bridge.mjs ask \
       --channel coord \
       --from dsh-worker \
       --to antigravity \
       --kind review_request \
       --timeout 120 \
       "单测已全部通过，是否批准切换默认开关？"
     ```

   - 外部主控侧挂起的 `dsh_duplex_wait(channel="coord", to_filter="antigravity")` 会被毫秒级唤醒；主控调用 `dsh_duplex_post(channel="coord", to="dsh-worker", in_reply_to="<msg-id>", kind="reply", text="批准切换，继续推进。")` 后，DSH 侧 `ask` 命令立即收到答复并继续执行。

---

## 5. CLI 命令参考与故障排查

```bash
# 自检 status.json、0600 权限、DSH 宿主能力探测与 Unix 套接字实时连通性
node /path/to/dsh-bridge/bin/dsh-bridge.mjs doctor

# 会话控制
node /path/to/dsh-bridge/bin/dsh-bridge.mjs list
node /path/to/dsh-bridge/bin/dsh-bridge.mjs status session-<id>
node /path/to/dsh-bridge/bin/dsh-bridge.mjs send session-<id> "下一步优先跑单测"                      # 默认 --mode steer（原生 agent-message 接力）
node /path/to/dsh-bridge/bin/dsh-bridge.mjs send session-<id> "同步：CI 产物已上传" --mode inject      # 被动注入上下文（不唤醒空闲会话）
node /path/to/dsh-bridge/bin/dsh-bridge.mjs send session-<id> "本轮结束后跑全量基准" --mode queue       # 排入下一轮（next-turn）
node /path/to/dsh-bridge/bin/dsh-bridge.mjs send session-<id> "显式以用户气泡发送" --as-user           # 可选 user-prompt RPC 逃生通道
node /path/to/dsh-bridge/bin/dsh-bridge.mjs wait session-<id> --timeout 60
node /path/to/dsh-bridge/bin/dsh-bridge.mjs cancel session-<id>
node /path/to/dsh-bridge/bin/dsh-bridge.mjs create <workspace-id> "检查最近提交" --model <provider/model[:effort]>

# 全双工消息总线
node /path/to/dsh-bridge/bin/dsh-bridge.mjs post  --channel coord --from dsh --to codex --kind status "构建已通过"
node /path/to/dsh-bridge/bin/dsh-bridge.mjs ask   --channel coord --from dsh --to claude-code --timeout 60 "请求接口确认"
node /path/to/dsh-bridge/bin/dsh-bridge.mjs inbox --channel coord --to dsh --after 0 --wait 30
```

### 排查指南（`~/.local/state/dsh-bridge/status.json`）

由于 DSH Desktop 不保留插件控制台日志，插件启动及每次状态变化都会原子更新 `~/.local/state/dsh-bridge/status.json`（`0600`）：
- `enabled: false`：前往 **DSH 设置 → 外部主控桥接** 打开总开关。
- `capabilities.missingRequired` 非空（如缺少 `remoteAccess`）：当前 DSH Desktop 版本过旧，尚未导出 `remoteAccess` / `typertGateway` 服务，请升级 DSH Desktop 或使用较新的 DSH 构建。
- `CREATE_SESSION_DISABLED`（HTTP `403`）：`allowCreateSession` 默认关闭；请在设置页开启「允许新建会话」并将目标工作区加入白名单。
- 遇到 `PRESET_UNAVAILABLE` 时，请确认宿主提供目标预设，并支持 `permissionPresets.setPreset`。缺少该接口时，若宿主默认权限超出上限，或选择完全权限但宿主默认权限较低，桥接会拒绝创建会话。
- **更新插件后**，若设置面板已更新但开关不可用或报 `Unknown action`，在 DSH「插件 → 外部主控桥接 → 设置」中关闭再开启桥接组件。若宿主不支持热加载，请重启 DSH。MCP 代码变更后需在客户端重新加载服务。

---

## 6. 开发与测试校验

```bash
cd /path/to/dsh-bridge
npm run check   # 对全部 .js / .mjs 执行 node --check 语法检查
npm test        # 运行完整自动化测试套件（配置权限、RBAC、Unix 套接字、stdio MCP 子进程、全双工/SSE、设置页 UI）
```
