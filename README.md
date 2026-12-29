> **Language / 语言**: **English** | [简体中文](README.zh.md)

# `@local/dsh-bridge` — DSH External Leader Bridge & Full-Duplex Bus

`@local/dsh-bridge` is a zero-dependency Node.js (`>=20`, ESM) Cordis Host+Client plugin for DeepSeek Harness (DSH), paired with a universal stdio **Model Context Protocol (MCP)** server and CLI. It enables external harnesses—such as **Antigravity**, **Claude Code**, and **Codex CLI**—to act as a sanctioned external Meta-Leader driving allowlisted DSH sessions and exchanging structured full-duplex messages locally.

---

## 1. Security Model (Fail-Closed by Construction)

- **Off by default**: `enabled: false` and `allowCreateSession: false` in `cordis.patch.yml`. No Unix socket is opened and no DSH sessions are accessible until explicitly enabled in **DSH Settings → External Leader Bridge** (or in `cordis.patch.yml`).
- **Sanctioned DSH RBAC (`ctx.remoteAccess`)**:
  - Never reads `~/.dsh/.credentials.yaml`, never forges browser cookies, and never falls back to an `owner` Peer.
  - Mints one isolated non-owner Peer per external client (`principal: { kind: 'external-leader', client }`, `interactions: 'none'`) via `ctx.connection.createPeer(...)`.
  - Grants **only** `session/prompt`, `session/state`, `session/wait`, and `session/cancel` on authorized sessions. By default the bridge uses `allowSessions` and `allowWorkspaces`.
  - **Allow all sessions** (`allowAllSessions`, off by default) gives every connected client access to current and future top-level sessions listed by DSH, including events and duplex delivery. Subagents receive no extra grants. Host restrictions on archived sessions still apply. Turning this off immediately restores the saved allowlists. Existing channel history remains available.
  - Grants `session/create` **only** while `allowCreateSession === true` on allowlisted workspaces. Toggling `allowCreateSession` OFF in Settings immediately calls `ctx.remoteAccess.invalidate(...)` and rejects `create_session` with HTTP `403` (`CREATE_SESSION_DISABLED`).
  - Never calls `session/selectModel` (it would also change your default model) or `commands/execute`. A `model` requested for a new session is recorded in that session only.
  - Under **External Leader Bridge → Session Creation Policy → Default permission limit for new sessions**, choose `read-only`, `workspace-write` (initial value), or **Full Access** (`danger-full-access`). The bridge applies the preset before the first prompt. Existing sessions and the DSH global default keep their settings. An explicit `maxCreatePreset` in the static configuration limits what the settings panel can select.
  - **Full Access** lets new sessions modify files outside the workspace and run commands without approval. Selecting it makes it the default for all connected clients creating sessions in allowed workspaces. Clients can request lower permissions using MCP `preset` or CLI `--preset`. Requests above the limit return `PRESET_NOT_ALLOWED`.
- **Private Local Transport Only**:
  - Listens exclusively on a local Unix Domain Socket at `~/.local/state/dsh-bridge/bridge.sock` (directory `0700`, socket `0600`). Never binds TCP or `0.0.0.0`.
  - Authenticated on every request via a 32-byte CSPRNG `base64url` Bearer token stored in `~/.local/state/dsh-bridge/token` (`0600`) and verified with `crypto.timingSafeEqual`.
  - Request payloads capped at `1 MiB` (duplex messages capped at `64 KiB`); audit ring buffers record metadata only and never log tokens or prompt/message bodies.

---

## 2. Installation

Use the absolute path of your clone in place of `/path/to/dsh-bridge` when running the examples.

### A. DSH Desktop (`--profile desktop`)

1. Link the plugin into the DSH Desktop profile:

   ```bash
   dsh plugin --profile desktop add link:/path/to/dsh-bridge
   ```

   *(Manual profile note)*: If your DSH build manages profile manifests manually under `~/.dsh/profiles/desktop/`, ensure `@local/dsh-bridge` is linked in `~/.dsh/profiles/desktop/package.json` (`"dependencies": { "@local/dsh-bridge": "link:/path/to/dsh-bridge" }`) and its patch entry from `cordis.patch.yml` is loaded:

   ```yaml
   - insert:
       - id: dsh-bridge
         name: '@local/dsh-bridge'
         config:
           enabled: false
           allowAllSessions: false
           allowCreateSession: false
   ```

2. **Restart DSH Desktop** once so Cordis loads `@local/dsh-bridge`.
3. Open **DSH Settings → External Leader Bridge**:
   - Flip **Enable External Leader Bridge** ON.
   - Under **Session access**, allow specific sessions or workspaces, or turn on **Allow all sessions**. Saved switches override the corresponding static settings.
   - To create sessions, enable **Allow creating new sessions** and add the target workspace. Desktop can identify workspaces from the registry. Use the workspace ID or its mapped absolute path.
   - Keep **Allow creating new sessions (`create_session`)** OFF unless you explicitly want external harnesses to create new sessions in allowlisted workspaces.

### B. DSH Web (`--profile web`)

DSH Web uses `DSH_HOME=~/.dsh` with the `web` profile (`~/.dsh/profiles/web/`):

```bash
dsh plugin --profile web add link:/path/to/dsh-bridge
# then restart DSH Web
```

*(For isolated dev instances under `DSH_HOME=~/.dsh-alt`, prefix with `DSH_HOME=~/.dsh-alt dsh plugin --profile web add link:/path/to/dsh-bridge`.)*

> **Important (Single Socket Owner per `stateDir`)**: If you run **both** DSH Desktop and `DSH Web` simultaneously on the same machine, enable the bridge in only **one** of them (since both share `~/.dsh` sessions), or configure a separate `stateDir` (e.g. `stateDir: ~/.local/state/dsh-bridge-web`) in one profile's `cordis.patch.yml`. `@local/dsh-bridge` probes `bridge.sock` before binding and refuses (`EADDRINUSE`) rather than overwriting a live socket from another running DSH instance.

---

## 3. Connecting External Harnesses (MCP)

The stdio MCP server (`mcp/server.mjs`) automatically reads `~/.local/state/dsh-bridge/token` (`0600`) and connects to `~/.local/state/dsh-bridge/bridge.sock` (`0600`). **Never paste the raw secret token into config files.**

### Antigravity

**Option 1 — Native Antigravity Plugins Manager (Recommended)**:

From the project root, generate the local configuration and link the plugin. The setup command fills in the absolute server path from [the sample](antigravity-plugin/mcp_config.json.sample) and preserves an existing `antigravity-plugin/mcp_config.json`. Git and npm packages exclude this local file. If you prefer manual setup, copy the sample to that filename and edit the server path in the copy.

```bash
npm run setup:antigravity
mkdir -p ~/.gemini/config/plugins
ln -s "$PWD/antigravity-plugin" ~/.gemini/config/plugins/dsh-bridge
```

**Option 2 — Manual `~/.gemini/config/mcp_config.json`**:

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

### Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.dsh_bridge]
command = "node"
args = ["/path/to/dsh-bridge/mcp/server.mjs", "--client", "codex"]
tool_timeout_sec = 320
```

If Codex cannot find Node, set `command` to the absolute path printed by `command -v node`. Verify with `codex mcp get dsh_bridge`. The 320-second tool timeout covers the longest supported `dsh_wait_turn` call (300 seconds).

**Full duplex requires an active receiver in Codex.** Run `dsh_duplex_wait(to_filter="codex")` concurrently with `dsh_duplex_post(await_reply=true)` on the same channel. When DSH sends its own `ask`, use `dsh_duplex_post` with `to` set to the incoming `from` and `in_reply_to` set to the incoming `id`. DSH can then answer the original request using `post --reply-to`. For clients that run one tool at a time, omit `await_reply` and process messages in `seq` order. The bus does not start a turn in an idle Codex thread.

*(Optional environment overrides supported by both MCP and CLI: `DSH_BRIDGE_STATE_DIR`, `DSH_BRIDGE_SOCKET`, `DSH_BRIDGE_TOKEN`, `DSH_BRIDGE_CLIENT`.)*

---

## 4. MCP Tools & Full-Duplex Bidirectional Workflow

### Exposed MCP Tools (9 Tools)

| Tool | Purpose |
|---|---|
| `dsh_list_sessions` | List accessible sessions by most recent update. Pass `limit: 20` and use the returned `nextOffset` as the next page's `offset`. Omit both for the full list |
| `dsh_session_status` | Inspect an allowlisted session's cursor, queue, `waitingForUser` (`ask_user_question` / approval), and last error |
| `dsh_send_prompt` | Deliver an external agent message into an allowlisted session via DSH native `agent-message` (`form: "relay"`) attribution (`mode`: `"steer"` [default], `"inject"` [passive non-waking], or `"queue"`; optional `sender`, `asUser`, idempotent `requestId`, `wait: true`) |
| `dsh_wait_turn` | Wait until a turn finishes (`idle`), blocks on human approval/question (`input-required`), or times out |
| `dsh_cancel_turn` | Request cancellation of an active turn |
| `dsh_create_session` | Create a new session in an allowlisted workspace (requires `allowCreateSession: true`; enforces `maxCreatePreset`); `model` optionally selects that session's model as `provider/model[:effort]` |
| `dsh_duplex_post` | Post a message onto a duplex channel (`<stateDir>/channels/<ch>.jsonl`), optionally delivering to an allowlisted session (`deliver_to_session: true`, `deliver_mode: "steer" \| "inject" \| "queue"`, `sender`, `as_user`) or blocking for a reply (`await_reply: true`) |
| `dsh_duplex_read` | Non-blocking read of channel messages after `after_seq` (with optional `to_filter`) |
| `dsh_duplex_wait` | Zero-polling reactive long-poll on a channel—wakes the millisecond a matching message or DSH session event lands |

### Bidirectional Collaboration Patterns (`DSH <-> External Harness`)

1. **External Harness → DSH (Native `agent-message` Relay: `steer` / `inject` / `queue`)**:
   - By default (`asUser: false`), `dsh_send_prompt` (and `dsh_duplex_post` with `deliver_to_session: true`) resolves the live Agent via `ctx.sessionController.resolveAgent(sessionId)` and delivers a deeply frozen `UserMessage` with DSH's native `source: { kind: 'agent-message', form: 'relay', senderSessionId }` (`External agent (<sender>) sent a message:\n...`)—never spoofing a human user bubble (and failing closed `503 CAPABILITY_UNAVAILABLE` if `resolveAgent` is missing):
     - **`mode: "steer"` (default)**: Calls `agent.steer(message)` (`next-step`, `wakeup=true`). Injects on the very next step if a long turn is running (`已注入上下文`), or wakes immediately if idle (`收到任务消息`).
     - **`mode: "inject"`**: Calls `agent.inject(message)` (`next-step`, `wakeup=false`). Stages next-step context without waking an idle session—ideal for passive FYIs.
     - **`mode: "queue"`**: Calls `agent.followup(message)` (`next-turn`, `wakeup=true`). Holds until the active turn completes.
     - *(Optional `asUser: true` escape hatch)*: Routes through `typertGateway` `session/prompt` (`"steer" | "queue"` only; rejects `"inject"` with `400`).
   - Wait for completion either via `dsh_wait_turn` or by subscribing to channel `"events"` via `dsh_duplex_wait(channel="events", after_seq=...)` (or `GET /v1/duplex/stream?channel=events` SSE).
   - Whenever an allowlisted DSH session transitions state, the host plugin auto-emits `kind: "event"` (`session_idle`, `session_waiting_input`, or `session_error`) onto `"events"` (and `<session-id>` if subscribed).
2. **DSH → External Harness (Blocking `ask` / Review Request)**:
   - From inside a DSH session terminal (or script), invoke the CLI `ask` command to request an architectural decision or review from the external harness and block until the reply arrives:

     ```bash
     node /path/to/dsh-bridge/bin/dsh-bridge.mjs ask \
       --channel coord \
       --from dsh-worker \
       --to antigravity \
       --kind review_request \
       --timeout 120 \
       "Patch passes unit tests; approve switching default flag?"
     ```

   - The external harness wakes immediately on `dsh_duplex_wait(channel="coord", to_filter="antigravity")` and replies with `dsh_duplex_post(channel="coord", to="dsh-worker", in_reply_to="<msg-id>", kind="reply", text="Approved — proceed.")`, unblocking the DSH `ask` command in milliseconds.

---

## 5. CLI Reference & Troubleshooting

```bash
# Diagnose status.json, 0600 permissions, capabilities, and live Unix socket health
node /path/to/dsh-bridge/bin/dsh-bridge.mjs doctor

# Session control
node /path/to/dsh-bridge/bin/dsh-bridge.mjs list
node /path/to/dsh-bridge/bin/dsh-bridge.mjs status session-<id>
node /path/to/dsh-bridge/bin/dsh-bridge.mjs send session-<id> "Focus on unit tests next"                       # default --mode steer (agent-message relay)
node /path/to/dsh-bridge/bin/dsh-bridge.mjs send session-<id> "FYI: CI artifact uploaded" --mode inject        # passive next-step (no idle wakeup)
node /path/to/dsh-bridge/bin/dsh-bridge.mjs send session-<id> "Run full bench after" --mode queue              # hold for next turn
node /path/to/dsh-bridge/bin/dsh-bridge.mjs send session-<id> "Explicit user prompt" --as-user --mode steer    # optional user-prompt RPC escape hatch
node /path/to/dsh-bridge/bin/dsh-bridge.mjs wait session-<id> --timeout 60
node /path/to/dsh-bridge/bin/dsh-bridge.mjs cancel session-<id>
node /path/to/dsh-bridge/bin/dsh-bridge.mjs create <workspace-id> "Audit recent commits" --model <provider/model[:effort]>

# Full-duplex bus
node /path/to/dsh-bridge/bin/dsh-bridge.mjs post --channel coord --from dsh --to codex --kind status "Build green"
node /path/to/dsh-bridge/bin/dsh-bridge.mjs ask  --channel coord --from dsh --to claude-code --timeout 60 "Need API sign-off"
node /path/to/dsh-bridge/bin/dsh-bridge.mjs inbox --channel coord --to dsh --after 0 --wait 30
```

### Troubleshooting (`~/.local/state/dsh-bridge/status.json`)

DSH Desktop does not persist plugin stdout logs, so `@local/dsh-bridge` atomically writes `~/.local/state/dsh-bridge/status.json` (`0600`) on startup and every state transition:
- `enabled: false`: Open **DSH Settings → External Leader Bridge** and turn on **Enable External Leader Bridge**.
- `capabilities.missingRequired` non-empty (e.g. `["remoteAccess"]`): Your DSH Desktop build predates the `remoteAccess` / `typertGateway` plugin API; upgrade DSH Desktop or use a newer DSH build.
- `CREATE_SESSION_DISABLED` (`403`): `allowCreateSession` defaults to `false`; enable **Allow creating new sessions** in Settings and add the target workspace ID to **Allowed Workspaces**.
- For `PRESET_UNAVAILABLE`, check that DSH provides the selected preset and supports `permissionPresets.setPreset`. Without that method, creation fails if the host default exceeds the limit or if Full Access was selected and the host default is narrower.
- **After updating the plugin**, if a new switch is unavailable or reports `Unknown action`, toggle the bridge component off and on in **Plugins → External Leader Bridge → Settings**. Restart DSH if the host cannot reload the component. Reconnect the MCP server to pick up changes to its tools.

---

## 6. Development & Verification

```bash
cd /path/to/dsh-bridge
npm run check   # Syntax check every .js and .mjs file
npm test        # Full unit + Unix socket + stdio MCP + SSE + UI test suite
```
