---
name: dsh-bridge
description: >-
  Drive allowlisted local DeepSeek Harness (DSH) sessions and exchange zero-polling
  full-duplex messages over @local/dsh-bridge using the 9 dsh_* MCP tools. Activate
  whenever the user asks to coordinate with, inspect, prompt, wait on, cancel, or
  receive review/blocker requests from a local DSH session.
---

# DSH Bridge (`dsh-bridge`) — External Meta-Leader Workflow

Use the `dsh-bridge` MCP server tools to act as a sanctioned external Meta-Leader driving allowlisted local DeepSeek Harness (DSH) sessions and communicating bidirectionally over the local Unix-socket bridge (`~/.local/state/dsh-bridge/bridge.sock`).

## Hard Security & Architecture Boundaries

1. **Sanctioned MCP Tools Only**: Always interact with DSH through the 9 `dsh_*` MCP tools (or `bin/dsh-bridge.mjs doctor` for diagnostics). **Never** read `~/.dsh/.credentials.yaml`, forge DSH browser cookies, or directly mutate `~/.dsh/` session state files.
2. **Respect Allowlists & Fail-Closed Defaults**:
   - External leaders only see and control sessions allowlisted by the user in **DSH Settings → External Leader Bridge** (`allowSessions` or `allowWorkspaces`).
   - Creating new sessions (`dsh_create_session`) is **OFF by default** (`CREATE_SESSION_DISABLED`). Do not attempt workarounds if `dsh_create_session` returns `CREATE_SESSION_DISABLED`; ask the user to enable **Allow creating new sessions** in DSH Settings if needed.
   - External peers run with `interactions: 'none'`: when `waitingForUser: true` (`reason: "input-required"`), a human must approve the permission prompt or answer `ask_user_question` in the DSH UI. Report the pending wait clearly to the user.
3. **Clean Boundary Separation**: Keep DSH sessions completely decoupled from internal multi-agent orchestration mechanisms—Antigravity itself is the sole coordinator bridging its own tools/workflows and `dsh-bridge`.

---

## Available MCP Tools (9 Tools)

### 1. Session Control (`dsh_*`)

- **`dsh_list_sessions`**: Discover allowlisted DSH sessions (`sessionId`, `title`, `cwd`, `workspaceId`, `running`, `waitingForUser`, `model`, `context`).
- **`dsh_session_status`**: Check live `active`, `running`, `cursor`, `queueLength`, `waitingForUser`, `waitingDetails` (`pendingInput`, `asks`, `approvals`, `userQuestions`), and `lastError` for a `sessionId`.
- **`dsh_send_prompt`**: Deliver a message into an allowlisted `sessionId` via DSH native `agent-message` (`form: "relay"`) attribution (`sender` defaults to `external:<client>`):
  - `mode: "steer"` *(default)* — `agent.steer()`: next-step mid-turn injection when running, wakes immediately when idle (DSH UI shows `已注入上下文` mid-turn / `收到任务消息` when waking idle).
  - `mode: "inject"` — `agent.inject()`: passive next-step context when running, does **not** wake an idle session (ideal for non-urgent FYIs).
  - `mode: "queue"` — `agent.followup()`: holds in `next-turn` queue until the current turn finishes.
  - Optional `sender` (`^[A-Za-z0-9._:@/-]{1,96}$`), idempotent `requestId`, `wait: true`, `timeoutMs`, and `asUser: true` escape hatch (routes via `session/prompt` RPC as a user bubble; `"steer" | "queue"` only, rejects `"inject"` with `400`).
- **`dsh_wait_turn`**: Block (up to `timeoutMs`, default `60000`) until the turn reaches `idle` (returning `finalText`), hits `input-required` (`waitingForUser: true`), or times out (`timedOut: true`). Never poll `dsh_session_status` in a tight loop—use `dsh_wait_turn` or `dsh_duplex_wait`.
- **`dsh_cancel_turn`**: Request cancellation of the active turn in `sessionId`.
- **`dsh_create_session`** creates a session in an allowlisted `workspace` when `allowCreateSession` is enabled. The optional `preset` accepts `read-only`, `workspace-write`, or `danger-full-access` (Full Access), up to the owner's `maxCreatePreset` limit. Omit it to use the bridge default. Optional `text` and `wait` start and wait for the first turn.

### 2. Full-Duplex Bidirectional Bus (`dsh_duplex_*`)

- **`dsh_duplex_post`**:
  - Parameters: `channel` (`^[a-z0-9._-]{1,48}$`), `to` (peer name or `"*"`), `text` (`<= 64 KiB`), optional `kind` (`request | reply | review_request | blocker | status | event`), `in_reply_to`, `await_reply` (`true` holds until a reply referencing this message ID lands), `timeout_ms` (`1000..120000`), `deliver_to_session` (`true` also delivers `text` to allowlisted `session_id`), `deliver_mode` (`"steer"` [default], `"inject"`, or `"queue"`), `sender`, `as_user`, `session_id`, `metadata`.
- **`dsh_duplex_read`**:
  - Parameters: `channel`, optional `after_seq` (default `0`), `limit` (default `50`), `to_filter`.
- **`dsh_duplex_wait`**:
  - Parameters: `channel`, optional `after_seq` (default `0`), `timeout_ms` (`1..60000`, default `30000`), `to_filter`.
  - Returns immediately if matching messages exist after `after_seq`; otherwise wakes the millisecond a message or auto-emitted DSH session lifecycle event arrives.

---

## Recommended Patterns

1. **Drive or Steer a Turn Cleanly**:
   - Call `dsh_session_status` to inspect `running` and `waitingForUser`.
   - Call `dsh_send_prompt` (defaults to `mode: "steer"`, which injects on the very next step if DSH is mid-turn, or starts a new turn if idle; pass `mode: "queue"` only when you want the message held until the entire current turn finishes), then call `dsh_wait_turn` to collect `finalText`.
2. **Zero-Polling Event Monitoring**:
   - Read the latest cursor on `"events"` via `dsh_duplex_read(channel="events")`, then call `dsh_duplex_wait(channel="events", after_seq=latestSeq)`.
   - `@local/dsh-bridge` automatically emits `session_idle`, `session_waiting_input`, and `session_error` onto `"events"` for allowlisted sessions.
3. **Answering Blocking `dsh-bridge ask` Requests from DSH**:
   - When a DSH session runs `dsh-bridge ask --channel coord --from dsh-worker --to antigravity ...`, wait on `dsh_duplex_wait(channel="coord", to_filter="antigravity")`.
   - Inspect the incoming message (`msg.id`, `msg.from`, `msg.text`) and unblock the DSH caller immediately with:
     `dsh_duplex_post(channel="coord", to=msg.from, kind="reply", in_reply_to=msg.id, text="...")`.
