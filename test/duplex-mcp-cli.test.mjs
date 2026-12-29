import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as plugin from '../index.js'
import { runCli } from '../bin/dsh-bridge.mjs'
import { createBridgeClient } from '../lib/client.js'
import { fakeCordisCtx, fakeDsh, makeTmpDir, postSettingsAction } from './fake-dsh.mjs'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MCP_BIN = path.join(ROOT_DIR, 'mcp', 'server.mjs')
const CLI_BIN = path.join(ROOT_DIR, 'bin', 'dsh-bridge.mjs')

function spawnMcpHarness(t, { stateDir, client = 'antigravity' }) {
  const child = spawn(process.execPath, [MCP_BIN, '--client', client, '--state-dir', stateDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => {
    try { child.kill() } catch {}
  })

  const pending = new Map()
  const decoder = new StringDecoder('utf8')
  let buf = ''
  let nextId = 1

  child.stdout.on('data', (chunk) => {
    buf += decoder.write(chunk)
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      const waiter = pending.get(msg.id)
      if (waiter) {
        pending.delete(msg.id)
        waiter(msg)
      }
    }
  })

  function rpc(method, params = {}) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP RPC "${method}" timed out`))
      }, 10_000)
      pending.set(id, (msg) => {
        clearTimeout(timer)
        resolve(msg)
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  function notify(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }

  return { child, rpc, notify }
}

function captureStreams() {
  let out = ''
  let err = ''
  return {
    stdout: { write(s) { out += s } },
    stderr: { write(s) { err += s } },
    out: () => out,
    err: () => err,
  }
}

test('real child-process stdio MCP E2E: initialize -> tools/list (9 tools) -> status/prompt/wait + create_session disabled & enabled', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  dsh.seedSession('session-mcp-1', { workspaceId: 'ws-1', cwd: '/workspace/one', title: 'MCP Target' })

  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())

  await plugin.apply(ctx, {
    stateDir,
    enabled: true,
    allowCreateSession: false,
    allowSessions: ['session-mcp-1'],
    allowWorkspaces: ['ws-1'],
  })

  const mcp = spawnMcpHarness(t, { stateDir, client: 'antigravity' })

  // 1. initialize + notifications/initialized
  const initRes = await mcp.rpc('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'antigravity-test', version: '1.0.0' },
  })
  assert.equal(initRes.result.protocolVersion, '2025-03-26')
  assert.equal(initRes.result.serverInfo.name, '@local/dsh-bridge')
  mcp.notify('notifications/initialized')

  // 2. tools/list exposes all 9 tools
  const listRes = await mcp.rpc('tools/list')
  const toolNames = listRes.result.tools.map(x => x.name)
  assert.deepEqual(toolNames, [
    'dsh_list_sessions',
    'dsh_session_status',
    'dsh_send_prompt',
    'dsh_wait_turn',
    'dsh_cancel_turn',
    'dsh_create_session',
    'dsh_duplex_post',
    'dsh_duplex_read',
    'dsh_duplex_wait',
  ])

  // 3. dsh_session_status
  const stRes = await mcp.rpc('tools/call', {
    name: 'dsh_session_status',
    arguments: { sessionId: 'session-mcp-1' },
  })
  assert.equal(stRes.result.isError, false)
  assert.equal(stRes.result.structuredContent.sessionId, 'session-mcp-1')
  assert.equal(stRes.result.structuredContent.title, 'MCP Target')

  // 4. dsh_send_prompt (defaults to native agent-message + mode="steer"; also supports inject/queue/sender/asUser)
  const sendRes = await mcp.rpc('tools/call', {
    name: 'dsh_send_prompt',
    arguments: { sessionId: 'session-mcp-1', text: 'hello from MCP', sender: 'antigravity:meta-leader' },
  })
  assert.equal(sendRes.result.isError, false)
  assert.equal(sendRes.result.structuredContent.accepted, true)
  assert.equal(sendRes.result.structuredContent.mode, 'steer')
  assert.equal(sendRes.result.structuredContent.delivery, 'agent-message')
  assert.equal(sendRes.result.structuredContent.sender, 'antigravity:meta-leader')
  assert.equal(dsh.agentDeliveries.at(-1).method, 'steer')
  assert.deepEqual(dsh.agentDeliveries.at(-1).message.source, {
    kind: 'agent-message',
    form: 'relay',
    senderSessionId: 'antigravity:meta-leader',
  })

  const waitRes = await mcp.rpc('tools/call', {
    name: 'dsh_wait_turn',
    arguments: { sessionId: 'session-mcp-1', timeoutMs: 5000 },
  })
  assert.equal(waitRes.result.isError, false)
  assert.equal(waitRes.result.structuredContent.completed, true)
  assert.equal(waitRes.result.structuredContent.finalText, 'answer to: hello from MCP')

  const invalidModeMcp = await mcp.rpc('tools/call', {
    name: 'dsh_send_prompt',
    arguments: { sessionId: 'session-mcp-1', text: 'bad mode', mode: 'interrupt' },
  })
  assert.equal(invalidModeMcp.result.isError, true)
  assert.equal(invalidModeMcp.result.structuredContent.error.code, 'INVALID_PROMPT_MODE')
  assert.equal(invalidModeMcp.result.structuredContent.error.status, 400)

  // 5. dsh_create_session while disabled -> isError: true, CREATE_SESSION_DISABLED
  const deniedCreate = await mcp.rpc('tools/call', {
    name: 'dsh_create_session',
    arguments: { workspace: 'ws-1', text: 'should be blocked' },
  })
  assert.equal(deniedCreate.result.isError, true)
  assert.equal(deniedCreate.result.structuredContent.error.code, 'CREATE_SESSION_DISABLED')
  assert.equal(deniedCreate.result.structuredContent.error.status, 403)

  // 6. Toggle allowCreateSession ON live -> dsh_create_session succeeds!
  await postSettingsAction(dsh, { action: 'setAllowCreateSession', allowCreateSession: true })
  const okCreate = await mcp.rpc('tools/call', {
    name: 'dsh_create_session',
    arguments: { workspace: 'ws-1', text: 'created via MCP', preset: 'read-only', model: 'deepseek/deepseek-reasoner', wait: true },
  })
  assert.equal(okCreate.result.isError, false)
  assert.equal(okCreate.result.structuredContent.preset, 'read-only')
  assert.equal(okCreate.result.structuredContent.model, 'deepseek/deepseek-reasoner')
  assert.equal(okCreate.result.structuredContent.turn.finalText, 'answer to: created via MCP')

  const schema = listRes.result.tools.find(tool => tool.name === 'dsh_create_session').inputSchema
  const full = 'danger-full-access'
  assert.deepEqual(schema.properties.preset.enum, ['read-only', 'workspace-write', full])
  const fullRequest = { name: 'dsh_create_session', arguments: { workspace: 'ws-1', preset: full } }
  const deniedFull = await mcp.rpc('tools/call', fullRequest)
  assert.equal(deniedFull.result.structuredContent.error.code, 'PRESET_NOT_ALLOWED')
  await postSettingsAction(dsh, { action: 'setMaxCreatePreset', maxCreatePreset: full })
  const accepted = await mcp.rpc('tools/call', fullRequest)
  assert.equal(accepted.result.structuredContent.preset, full)
  const io = captureStreams()
  const exit = await runCli(['--state-dir', stateDir, '--json', 'create', 'ws-1', '--preset', full, '--model', 'deepseek/deepseek-reasoner:max'], io)
  assert.equal(exit, 0, io.err())
  assert.equal(JSON.parse(io.out()).preset, full)
  assert.equal(JSON.parse(io.out()).model, 'deepseek/deepseek-reasoner:max')
})

test('Full-Duplex E2E: DSH -> External Leader blocking ask/reply via real MCP child process + deliverToSession RBAC', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  dsh.seedSession('session-duplex-ok', { workspaceId: 'ws-1', cwd: '/workspace/one' })
  dsh.seedSession('session-duplex-denied', { workspaceId: 'ws-2', cwd: '/workspace/two' })

  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())

  await plugin.apply(ctx, {
    stateDir,
    enabled: true,
    allowSessions: ['session-duplex-ok'],
  })

  const mcp = spawnMcpHarness(t, { stateDir, client: 'antigravity' })
  await mcp.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agy', version: '1.0' } })

  // 1. External Leader starts waiting reactively on channel "coord" via MCP `dsh_duplex_wait`.
  const waitPromise = mcp.rpc('tools/call', {
    name: 'dsh_duplex_wait',
    arguments: { channel: 'coord', after_seq: 0, timeout_ms: 10_000, to_filter: 'antigravity' },
  })

  // Give long-poll 25ms to register on the Unix socket before DSH runs blocking `ask`.
  await new Promise(r => setTimeout(r, 25))

  // 2. DSH session invokes CLI `ask` (`awaitReply=true`), blocking until MCP replies!
  const cliIo = captureStreams()
  const askPromise = runCli(
    [
      '--json',
      '--state-dir', stateDir,
      '--client', 'dsh-worker',
      'ask',
      '--channel', 'coord',
      '--from', 'dsh-worker',
      '--to', 'antigravity',
      '--kind', 'review_request',
      '--timeout', '10',
      'Ready to flip feature flag; approve?',
    ],
    { stdout: cliIo.stdout, stderr: cliIo.stderr },
  )

  // 3. MCP child process wakes immediately with the review_request!
  const waited = await waitPromise
  assert.equal(waited.result.isError, false)
  const incoming = waited.result.structuredContent.messages[0]
  assert.equal(incoming.from, 'dsh-worker')
  assert.equal(incoming.to, 'antigravity')
  assert.equal(incoming.kind, 'review_request')
  assert.equal(incoming.text, 'Ready to flip feature flag; approve?')

  // 4. External Leader replies via MCP `dsh_duplex_post(in_reply_to=incoming.id)`.
  const replyRes = await mcp.rpc('tools/call', {
    name: 'dsh_duplex_post',
    arguments: {
      channel: 'coord',
      to: 'dsh-worker',
      kind: 'reply',
      in_reply_to: incoming.id,
      text: 'Approved: proceed with rollout.',
    },
  })
  assert.equal(replyRes.result.isError, false)

  // 5. DSH CLI `ask` resolves immediately with exit code 0 and the exact reply!
  const askExit = await askPromise
  assert.equal(askExit, 0, cliIo.err())
  const askResult = JSON.parse(cliIo.out())
  assert.equal(askResult.timedOut, false)
  assert.equal(askResult.reply.inReplyTo, incoming.id)
  assert.equal(askResult.reply.from, 'antigravity')
  assert.equal(askResult.reply.text, 'Approved: proceed with rollout.')

  // Verify JSONL file on disk is mode 0600.
  const channelFile = path.join(stateDir, 'channels', 'coord.jsonl')
  assert.equal(fs.existsSync(channelFile), true)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(channelFile).mode & 0o777, 0o600)
  }

  // 6. External Leader -> DSH `deliver_to_session: true`:
  // Rejected 403 for non-allowlisted session (without appending to channel or prompting DSH)!
  const deniedDeliver = await mcp.rpc('tools/call', {
    name: 'dsh_duplex_post',
    arguments: {
      channel: 'coord',
      to: 'dsh-worker',
      text: 'unauthorized injection',
      deliver_to_session: true,
      session_id: 'session-duplex-denied',
    },
  })
  assert.equal(deniedDeliver.result.isError, true)
  assert.equal(deniedDeliver.result.structuredContent.error.code, 'SESSION_NOT_ALLOWED')
  assert.equal(deniedDeliver.result.structuredContent.error.status, 403)
  assert.equal(dsh.sessions.get('session-duplex-denied').log.length, 1, 'non-allowlisted session untouched')

  const readAfterDenied = await mcp.rpc('tools/call', {
    name: 'dsh_duplex_read',
    arguments: { channel: 'coord', after_seq: 0 },
  })
  assert.equal(readAfterDenied.result.structuredContent.messages.length, 2, 'rejected delivery was not appended to channel')

  // Succeeds for allowlisted session (default deliver_mode = "steer", and explicit deliver_mode = "queue")!
  const okDeliver = await mcp.rpc('tools/call', {
    name: 'dsh_duplex_post',
    arguments: {
      channel: 'coord',
      to: 'dsh-worker',
      text: 'run smoke verification now',
      deliver_to_session: true,
      session_id: 'session-duplex-ok',
    },
  })
  assert.equal(okDeliver.result.isError, false)
  assert.equal(okDeliver.result.structuredContent.delivery.accepted, true)
  assert.equal(okDeliver.result.structuredContent.delivery.mode, 'steer')

  const waitedTurn = await mcp.rpc('tools/call', {
    name: 'dsh_wait_turn',
    arguments: { sessionId: 'session-duplex-ok', timeoutMs: 5000 },
  })
  assert.equal(waitedTurn.result.structuredContent.finalText, 'answer to: run smoke verification now')

  const queuedDeliver = await mcp.rpc('tools/call', {
    name: 'dsh_duplex_post',
    arguments: {
      channel: 'coord',
      to: 'dsh-worker',
      text: 'queued follow-up via duplex',
      deliver_to_session: true,
      deliver_mode: 'queue',
      session_id: 'session-duplex-ok',
    },
  })
  assert.equal(queuedDeliver.result.isError, false)
  assert.equal(queuedDeliver.result.structuredContent.delivery.mode, 'queue')
  assert.equal(queuedDeliver.result.structuredContent.delivery.delivery, 'agent-message')
  assert.equal(dsh.agentDeliveries.at(-1).method, 'followup')
  await mcp.rpc('tools/call', { name: 'dsh_wait_turn', arguments: { sessionId: 'session-duplex-ok', timeoutMs: 5000 } })
})

test('Codex and DSH can each reply while their own request is outstanding on the same channel', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())
  await plugin.apply(ctx, { stateDir, enabled: true, allowAllSessions: true, allowCreateSession: true })
  assert.equal((await postSettingsAction(dsh, { action: 'addWorkspace', workspace: 'ws-1' })).status, 200)
  const mcp = spawnMcpHarness(t, { stateDir, client: 'codex' })
  const call = async (name, args) => {
    const res = await mcp.rpc('tools/call', { name, arguments: args })
    assert.equal(res.result.isError, false)
    return res.result.structuredContent
  }
  const { sessionId } = await call('dsh_create_session', { workspace: 'ws-1' })
  assert.equal((await postSettingsAction(dsh, { action: 'removeWorkspace', workspace: 'ws-1' })).status, 200)
  dsh.seedSession('session-second')
  const first = await call('dsh_list_sessions', { limit: 1 })
  assert.equal(first.allowAllSessions, true)
  assert.equal(first.total, 2)
  assert.equal(first.nextOffset, 1)
  const second = await call('dsh_list_sessions', { limit: 1, offset: first.nextOffset })
  assert.equal(second.nextOffset, null)
  assert.deepEqual([...first.sessions, ...second.sessions].map(s => s.sessionId).sort(), [sessionId, 'session-second'].sort())
  assert.equal((await call('dsh_session_status', { sessionId })).allowReason, 'allowAllSessions')

  const worker = createBridgeClient({ stateDir, client: 'dsh-test' })
  const channel = 'codex-duplex'
  const inbox = call('dsh_duplex_wait', { channel, to_filter: 'codex', timeout_ms: 3000 })
  const outbound = call('dsh_duplex_post', {
    channel, to: 'dsh-test', text: 'ping', deliver_to_session: true, session_id: sessionId,
    await_reply: true, timeout_ms: 5000,
  })
  const [ping] = (await worker.duplexWait({ channel, to: 'dsh-test', timeoutMs: 3000 })).messages
  assert.equal(ping.from, 'codex')
  const reverse = worker.duplexPost({ channel, to: 'codex', text: 'challenge', awaitReply: true, timeoutMs: 3000 })
  const [question] = (await inbox).messages
  assert.equal(question.from, 'dsh-test')
  await call('dsh_duplex_post', { channel, to: question.from, in_reply_to: question.id, text: 'ack' })
  const { reply } = await reverse
  assert.equal(reply.inReplyTo, question.id)
  await worker.duplexPost({ channel, to: ping.from, inReplyTo: ping.id, text: 'pong-' + reply.text })
  const result = await outbound
  assert.equal(result.delivery.delivery, 'agent-message')
  assert.equal(result.reply.inReplyTo, ping.id)
  assert.equal(result.reply.text, 'pong-ack')
  assert.equal(result.reply.seq, 4)
})

test('SSE /v1/duplex/stream & auto-emitted DSH session lifecycle events (session_waiting_input, session_error, session_idle)', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  dsh.seedSession('session-ev-allow', { workspaceId: 'ws-1', cwd: '/workspace/one' })
  dsh.seedSession('session-ev-private', { workspaceId: 'ws-2', cwd: '/workspace/two' })

  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())

  await plugin.apply(ctx, {
    stateDir,
    enabled: true,
    allowSessions: ['session-ev-allow'],
  })

  const client = createBridgeClient({ stateDir, client: 'codex' })
  const receivedEvents = []
  const receivedPerSession = []

  const streamEvents = await client.duplexStream({
    channel: 'events',
    afterSeq: 0,
    onMessage: m => receivedEvents.push(m),
  })
  const streamSession = await client.duplexStream({
    channel: 'session-ev-allow',
    afterSeq: 0,
    onMessage: m => receivedPerSession.push(m),
  })
  t.after(() => {
    streamEvents.close()
    streamSession.close()
  })

  // Events on non-allowlisted session-ev-private MUST NOT leak onto "events".
  dsh.emitError('session-ev-private', 'secret failure')

  // 1. Start a turn on allowlisted session that pauses on `ask_user_question` -> `session_waiting_input`
  dsh.behavior.hang = true
  await client.sendPrompt({ sessionId: 'session-ev-allow', text: 'do work' })
  await new Promise(r => setTimeout(r, 15))
  dsh.foldSessionEvent('session-ev-allow', {
    type: 'tool/call',
    data: { name: 'ask_user_question', callId: 'ask-99' },
  })

  // 2. Emit `api-session/error` -> `session_error`
  await new Promise(r => setTimeout(r, 25))
  dsh.emitError('session-ev-allow', 'rate limit hit')

  // 3. Finish turn -> `api-session/status` running=false -> `session_idle`
  await new Promise(r => setTimeout(r, 15))
  dsh.endTurn('session-ev-allow', true)

  // Wait briefly for SSE chunks to flush over Unix socket.
  const deadline = Date.now() + 2000
  while (receivedEvents.length < 3 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 15))
  }

  assert.deepEqual(
    receivedEvents.map(e => e.text),
    ['session_waiting_input', 'session_error', 'session_idle'],
  )
  assert.ok(receivedEvents.every(e => e.sessionId === 'session-ev-allow' && e.kind === 'event'))
  assert.deepEqual(
    receivedPerSession.map(e => e.text),
    ['session_waiting_input', 'session_error', 'session_idle'],
    'subscribed session-<id> channel also receives auto-emitted events',
  )
})

test('CLI bin/dsh-bridge.mjs smoke test: doctor, list, status, send, wait, post, inbox', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  dsh.seedSession('session-cli-1', { workspaceId: 'ws-1', cwd: '/workspace/one', title: 'CLI Session' })

  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())

  await plugin.apply(ctx, {
    stateDir,
    enabled: true,
    allowSessions: ['session-cli-1'],
  })

  const run = async (...args) => {
    const io = captureStreams()
    const code = await runCli(['--json', '--state-dir', stateDir, ...args], { stdout: io.stdout, stderr: io.stderr })
    return { code, json: io.out() ? JSON.parse(io.out()) : null, err: io.err() }
  }

  const doc = await run('doctor')
  assert.equal(doc.code, 0, doc.err)
  assert.equal(doc.json.healthy, true)
  assert.equal(doc.json.resolveAgentReady, true)

  const list = await run('list')
  assert.equal(list.code, 0)
  assert.equal(list.json.sessions[0].sessionId, 'session-cli-1')

  const status = await run('status', 'session-cli-1')
  assert.equal(status.code, 0)
  assert.equal(status.json.title, 'CLI Session')

  const send = await run('send', 'session-cli-1', 'ping from cli', '--sender', 'cli:ops', '--wait')
  assert.equal(send.code, 0)
  assert.equal(send.json.mode, 'steer')
  assert.equal(send.json.delivery, 'agent-message')
  assert.equal(send.json.sender, 'cli:ops')
  assert.equal(send.json.turn.finalText, 'answer to: ping from cli')

  const sendInject = await run('send', 'session-cli-1', 'passive cli fyi', '--mode', 'inject')
  assert.equal(sendInject.code, 0)
  assert.equal(sendInject.json.mode, 'inject')
  assert.equal(sendInject.json.delivery, 'agent-message')

  const sendAsUser = await run('send', 'session-cli-1', 'user escape hatch', '--as-user', '--mode', 'queue', '--wait')
  assert.equal(sendAsUser.code, 0)
  assert.equal(sendAsUser.json.delivery, 'user-prompt')
  assert.equal(sendAsUser.json.mode, 'queue')

  const sendInvalidMode = await run('send', 'session-cli-1', 'bad', '--mode', 'interrupt')
  assert.equal(sendInvalidMode.code, 1)

  const post = await run('post', '--channel', 'ops', '--from', 'dsh', '--to', 'codex', '--kind', 'status', 'build green')
  assert.equal(post.code, 0)
  assert.equal(post.json.message.seq, 1)

  const inbox = await run('inbox', '--channel', 'ops', '--to', 'codex', '--after', '0')
  assert.equal(inbox.code, 0)
  assert.equal(inbox.json.messages.length, 1)
  assert.equal(inbox.json.messages[0].text, 'build green')
})

test('CLI and MCP entry points run when launched through a symlink, as package manager bins are', (t) => {
  const dir = makeTmpDir(t)
  const run = (target, args, input) => {
    const link = path.join(dir, path.basename(target))
    fs.symlinkSync(target, link)
    return spawnSync(process.execPath, [link, ...args], { input, encoding: 'utf8', timeout: 10_000 })
  }
  assert.match(run(CLI_BIN, ['--help']).stdout, /^Usage: dsh-bridge/)
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n'
  assert.deepEqual(JSON.parse(run(MCP_BIN, ['--state-dir', dir], ping).stdout), { jsonrpc: '2.0', id: 1, result: {} })
})
