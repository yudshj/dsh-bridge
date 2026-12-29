import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import test from 'node:test'
import * as plugin from '../index.js'
import { createBridgeClient } from '../lib/client.js'
import { loadSettings, readToken, socketPathOf, statusPathOf, tokenPathOf } from '../lib/config.js'
import { fakeCordisCtx, fakeDsh, getSettingsState, makeTmpDir, postSettingsAction } from './fake-dsh.mjs'

function rawSocketRequest(socketPath, { method = 'POST', path = '/rpc', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body
    let responded = false
    const req = http.request(
      {
        socketPath,
        path,
        method,
        agent: false,
        headers: {
          ...(buf.length ? { 'content-length': String(buf.length) } : {}),
          ...headers,
        },
      },
      (res) => {
        responded = true
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try { json = JSON.parse(text) } catch {}
          resolve({ status: res.statusCode, text, json })
        })
      },
    )
    req.on('error', (err) => {
      // When the server rejects an oversized upload early (HTTP 413 + Connection: close),
      // the remaining write chunks may see EPIPE/ECONNRESET after the 413 response arrives.
      if (responded && (err?.code === 'EPIPE' || err?.code === 'ECONNRESET')) return
      reject(err)
    })
    req.end(buf)
  })
}

test('default off: does not bind Unix socket or register remoteAccess policy until enabled live in Settings', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())

  await plugin.apply(ctx, { stateDir })

  assert.equal(fs.existsSync(socketPathOf(stateDir)), false)
  assert.equal(fs.existsSync(tokenPathOf(stateDir)), false)
  assert.equal(dsh.policy, null)

  const initialStatus = JSON.parse(fs.readFileSync(statusPathOf(stateDir), 'utf8'))
  assert.equal(initialStatus.enabled, false)
  assert.equal(initialStatus.listening, false)
  assert.equal(initialStatus.allowCreateSession, false)

  // Settings UI route works while disabled and can turn the bridge ON live.
  const s0 = await getSettingsState(dsh)
  assert.equal(s0.status, 200)
  assert.equal(s0.body.enabled, false)

  const enabledRes = await postSettingsAction(dsh, { action: 'setEnabled', enabled: true })
  assert.equal(enabledRes.status, 200)
  assert.equal(enabledRes.body.enabled, true)
  assert.equal(enabledRes.body.listening, true)
  assert.equal(fs.existsSync(socketPathOf(stateDir)), true)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(socketPathOf(stateDir)).mode & 0o777, 0o600)
    assert.equal(fs.statSync(tokenPathOf(stateDir)).mode & 0o777, 0o600)
  }
  assert.equal(dsh.policy?.kind, 'external-leader')

  // Toggling OFF closes & unlinks bridge.sock immediately.
  const disabledRes = await postSettingsAction(dsh, { action: 'setEnabled', enabled: false })
  assert.equal(disabledRes.status, 200)
  assert.equal(disabledRes.body.listening, false)
  assert.equal(fs.existsSync(socketPathOf(stateDir)), false)
  assert.equal(dsh.policy, null)
})

test('missing required capability (e.g. remoteAccess) fails closed and writes clear reason to status.json', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  const ctx = fakeCordisCtx(dsh, { omit: ['remoteAccess'] })
  t.after(() => ctx.dispose())

  await plugin.apply(ctx, { stateDir, enabled: true })

  assert.equal(fs.existsSync(socketPathOf(stateDir)), false)
  const st = JSON.parse(fs.readFileSync(statusPathOf(stateDir), 'utf8'))
  assert.equal(st.enabled, true)
  assert.equal(st.active, false)
  assert.equal(st.listening, false)
  assert.match(st.reason, /remoteAccess/)
  assert.equal(dsh.peers.length, 0)
})

test('Unix socket auth, 1 MiB body limit, token rotation, allowlists, idempotent prompt, wait, cancel, and waitingForUser', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  dsh.seedSession('session-allowed-1', { workspaceId: 'ws-1', cwd: '/workspace/one', title: 'Allowed One' })
  dsh.seedSession('session-ws2-auto', { workspaceId: 'ws-2', cwd: '/workspace/two/sub', title: 'WS2 Session' })
  dsh.seedSession('session-secret-9', { workspaceId: 'ws-1', cwd: '/workspace/other', title: 'Private Session' })
  // Override session-secret-9 workspace so it matches neither allowSessions nor allowWorkspaces.
  dsh.sessions.get('session-secret-9').workspaceId = 'ws-private'

  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())

  await plugin.apply(ctx, {
    stateDir,
    enabled: true,
    allowSessions: ['session-allowed-1'],
    allowWorkspaces: ['/workspace/two'],
  })

  const sock = socketPathOf(stateDir)

  // 1. Missing or wrong Bearer token -> HTTP 401
  const noAuth = await rawSocketRequest(sock, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'health' }),
  })
  assert.equal(noAuth.status, 401)
  assert.equal(noAuth.json.ok, false)
  assert.equal(noAuth.json.error.code, 'UNAUTHORIZED')

  const badAuth = await rawSocketRequest(sock, {
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer wrong-token-value-123456789012345678901234567890',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'health' }),
  })
  assert.equal(badAuth.status, 401)

  // 2. Oversized body (> 1 MiB) -> HTTP 413
  const validTok = readToken(stateDir).token
  const huge = Buffer.alloc(1_048_600, 0x61)
  const tooLarge = await rawSocketRequest(sock, {
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${validTok}`,
      'x-dsh-bridge-client': 'antigravity',
    },
    body: huge,
  })
  assert.equal(tooLarge.status, 413)
  assert.equal(tooLarge.json.error.code, 'PAYLOAD_TOO_LARGE')

  // 3. list_sessions returns ONLY allowlisted sessions (never session-secret-9)
  const client = createBridgeClient({ stateDir, client: 'antigravity' })
  const listed = await client.listSessions()
  const listedIds = listed.sessions.map(s => s.sessionId).sort()
  assert.deepEqual(listedIds, ['session-allowed-1', 'session-ws2-auto'])

  // 4. Non-allowlisted session is rejected 403
  await assert.rejects(
    () => client.sessionStatus('session-secret-9'),
    err => err.status === 403 && err.code === 'SESSION_NOT_ALLOWED',
  )

  // 5. Idempotent send_prompt (native agent-message relay) + wait_turn completion
  const secretPrompt = 'UNIQUE_PROMPT_BODY_NEVER_LOGGED_99281'
  const p1 = await client.sendPrompt({
    sessionId: 'session-allowed-1',
    text: secretPrompt,
    requestId: 'req-idem-001',
  })
  const p2 = await client.sendPrompt({
    sessionId: 'session-allowed-1',
    text: secretPrompt,
    requestId: 'req-idem-001',
  })
  assert.equal(p1.accepted, true)
  assert.equal(p1.delivery, 'agent-message')
  assert.equal(p1.sender, 'external:antigravity')
  assert.equal(p2.accepted, true)
  assert.equal(p2.deduplicated, true)
  assert.equal(p2.messageId, p1.messageId, 'duplicate requestId returns cached messageId without double delivery')
  assert.equal(dsh.agentDeliveries.length, 1, 'agent.steer invoked exactly once across duplicate requestId retries')

  const turn = await client.waitTurn({ sessionId: 'session-allowed-1', timeoutMs: 5000 })
  assert.equal(turn.reason, 'idle')
  assert.equal(turn.completed, true)
  assert.equal(turn.finalText, `answer to: ${secretPrompt}`)

  // Verify Peer principal & interactions='none', and that selectModel / commands/execute were never called.
  assert.equal(dsh.peers.length, 1)
  assert.deepEqual(dsh.peers[0].principal, { kind: 'external-leader', client: 'antigravity' })
  assert.equal(dsh.peers[0].interactions, 'none')
  assert.ok(dsh.calls.every(c => c.namespace === 'session' && ['create', 'prompt', 'state', 'wait', 'cancel'].includes(c.method)))

  // 6. Waiting-on-user detection (`ask_user_question` projection + `pendingInput` approval + cancel)
  dsh.behavior.hang = true
  await client.sendPrompt({ sessionId: 'session-ws2-auto', text: 'Ask user something' })
  await new Promise(r => setTimeout(r, 15))
  dsh.foldSessionEvent('session-ws2-auto', {
    type: 'tool/call',
    data: { name: 'ask_user_question', callId: 'call-ask-42' },
  })
  const stAsk = await client.sessionStatus('session-ws2-auto')
  assert.equal(stAsk.running, true)
  assert.equal(stAsk.waitingForUser, true)
  assert.deepEqual(stAsk.waitingDetails.asks, ['call-ask-42'])

  // Timeout while hanging, then cancel_turn stops it cleanly.
  const timedOutWait = await client.waitTurn({ sessionId: 'session-ws2-auto', timeoutMs: 40 })
  assert.equal(timedOutWait.reason, 'input-required')
  assert.equal(timedOutWait.waitingForUser, true)

  dsh.foldSessionEvent('session-ws2-auto', {
    type: 'tool/result',
    data: { message: { toolCallId: 'call-ask-42' } },
  })
  const shortTimeout = await client.waitTurn({ sessionId: 'session-ws2-auto', timeoutMs: 35 })
  assert.equal(shortTimeout.timedOut, true)

  const cancelled = await client.cancelTurn('session-ws2-auto')
  assert.equal(cancelled.accepted, true)
  dsh.behavior.hang = false
  const afterCancel = await client.waitTurn({ sessionId: 'session-ws2-auto', timeoutMs: 2000 })
  assert.equal(afterCancel.idle, true)

  // 7. Live token rotation: pinned old token fails 401; file-backed client seamlessly reloads new token!
  const pinnedOldClient = createBridgeClient({ stateDir, token: validTok, client: 'codex' })
  assert.equal((await pinnedOldClient.health()).ok, true)

  const rotRes = await postSettingsAction(dsh, { action: 'rotateToken' })
  assert.equal(rotRes.status, 200)
  assert.equal(rotRes.body.tokenRotated, true)
  assert.equal(JSON.stringify(rotRes.body).includes(readToken(stateDir).token), false, 'Settings response never leaks raw token')

  await assert.rejects(
    () => pinnedOldClient.health(),
    err => err.status === 401,
  )
  assert.equal((await client.health()).ok, true, 'file-backed client automatically picks up rotated token')

  // 8. Audit ring buffer NEVER contains tokens or prompt text!
  const stateView = (await getSettingsState(dsh)).body
  const serializedView = JSON.stringify(stateView)
  assert.equal(serializedView.includes(secretPrompt), false)
  assert.equal(serializedView.includes(validTok), false)
  assert.equal(serializedView.includes(readToken(stateDir).token), false)
  assert.ok(stateView.audit.length >= 5)
})

test('allowAllSessions grants known top-level sessions live, preserves creation limits and restores allowlists', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  dsh.seedSession('session-saved')
  dsh.seedSession('session-workspace', { workspaceId: 'ws-2' })
  dsh.seedSession('session-extra')
  dsh.seedSession('session-child', { parentSessionId: 'session-extra' })
  dsh.seedSession('session-subagent', { origin: 'subagent' })
  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())
  await plugin.apply(ctx, { stateDir, enabled: true, allowSessions: ['session-saved'], allowWorkspaces: ['ws-2'] })
  const client = createBridgeClient({ stateDir, client: 'codex' })
  const toggle = allowAllSessions => postSettingsAction(dsh, { action: 'setAllowAllSessions', allowAllSessions })
  const ids = async () => (await client.listSessions()).sessions.map(s => s.sessionId).sort()
  const saved = ['session-saved', 'session-workspace']
  assert.deepEqual(await ids(), saved)
  assert.equal((await toggle('true')).status, 400)
  assert.equal((await client.health()).allowAllSessions, false)

  const on = await toggle(true)
  assert.equal(on.body.allowAllSessionsSource, 'ui')
  assert(on.body.liveSessions.every(s => s.alreadyAllowed))
  assert.equal((await client.health()).allowAllSessions, true)
  assert.deepEqual(await ids(), ['session-extra', ...saved])
  assert.equal((await client.sessionStatus('session-extra')).allowReason, 'allowAllSessions')
  await assert.rejects(client.sessionStatus('session-child'), { code: 'SESSION_NOT_ALLOWED' })
  await assert.rejects(client.sessionStatus('session-unknown'), { code: 'SESSION_NOT_ALLOWED' })
  await assert.rejects(client.createSession({ workspace: 'ws-1' }), { code: 'CREATE_SESSION_DISABLED' })
  await postSettingsAction(dsh, { action: 'setAllowCreateSession', allowCreateSession: true })
  assert.equal(loadSettings(stateDir).allowAllSessions, true)
  await assert.rejects(client.createSession({ workspace: 'ws-1' }), { code: 'WORKSPACE_NOT_ALLOWED' })

  // The next request should discover a newly started session without a prior list call.
  dsh.seedSession('session-late')
  assert.equal((await client.sessionStatus('session-late')).allowReason, 'allowAllSessions')
  const deliver = () => client.duplexPost({
    channel: 'check', to: 'dsh', text: 'hello', deliverToSession: true, sessionId: 'session-late',
  })
  assert.equal((await deliver()).delivery.delivery, 'agent-message')
  assert.equal((await client.waitTurn({ sessionId: 'session-late' })).reason, 'idle')
  const events = () => client.duplexMessages({ channel: 'events' })
  const before = await events()
  assert(before.messages.some(m => m.sessionId === 'session-late' && m.text === 'session_idle'))

  const n = dsh.invalidations.length
  const off = await toggle(false)
  assert.equal(off.body.allowAllSessions, false)
  assert.equal(off.body.allowCreateSession, true)
  assert(dsh.invalidations.slice(n).some(p => p.client === 'codex'))
  assert.deepEqual(await ids(), saved)
  await assert.rejects(client.sessionStatus('session-extra'), { code: 'SESSION_NOT_ALLOWED' })
  await assert.rejects(deliver(), { code: 'SESSION_NOT_ALLOWED' })
  assert.equal((await client.duplexMessages({ channel: 'check' })).messages.length, 1)
  dsh.emitError('session-late', 'private')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await events()).latestSeq, before.latestSeq)
})

test('revoking allowAllSessions during agent resolution blocks the pending relay', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  dsh.seedSession('session-loading')
  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())
  await plugin.apply(ctx, { stateDir, enabled: true, allowAllSessions: true })
  const client = createBridgeClient({ stateDir, client: 'codex' })
  const resolve = dsh.sessionController.resolveAgent
  dsh.sessionController.resolveAgent = async id => {
    await postSettingsAction(dsh, { action: 'setAllowAllSessions', allowAllSessions: false })
    return resolve(id)
  }
  await assert.rejects(client.sendPrompt({ sessionId: 'session-loading', text: 'cancelled' }), { code: 'SESSION_NOT_ALLOWED' })
  assert.equal(dsh.agentDeliveries.length, 0)
})

test('Desktop registry maps default environments and membership without workspaceController.list', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  dsh.seedSession('session-desktop', { workspaceId: null, cwd: '/workspace/one' })
  dsh.workspaceRegistry.list = () => [
    { id: 'ws-1', title: 'Project', defaultEnvironmentId: 'env-1', sessionIds: ['session-desktop'] },
  ]
  dsh.workspaceRegistry.environments = { mainDirectory: id => id === 'env-1' ? '/workspace/one' : null }
  const ctx = fakeCordisCtx(dsh, { omit: ['workspaceController'] })
  t.after(() => ctx.dispose())
  await plugin.apply(ctx, { stateDir, enabled: true, allowWorkspaces: ['ws-1'], allowCreateSession: true })
  const client = createBridgeClient({ stateDir, client: 'codex' })
  const view = (await getSettingsState(dsh)).body
  assert.deepEqual(view.liveWorkspaces, [{ id: 'ws-1', name: 'Project', path: '/workspace/one', alreadyAllowed: true }])
  assert.equal((await client.listSessions()).sessions[0].workspaceId, 'ws-1')
  const created = await client.createSession({ workspace: '/workspace/one', preset: 'read-only' })
  assert.equal(created.workspaceId, 'ws-1')
  assert.equal(created.preset, 'read-only')
})

test('allowCreateSession default-OFF -> live Settings toggle ON -> create_session + preset ceiling -> toggle OFF -> immediate 403 + invalidate', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())

  await plugin.apply(ctx, {
    stateDir,
    enabled: true,
    allowWorkspaces: ['ws-1'],
    maxCreatePreset: 'read-only',
  })

  const client = createBridgeClient({ stateDir, client: 'claude-code' })

  // 1. Default OFF: rejected 403 CREATE_SESSION_DISABLED
  await assert.rejects(
    () => client.createSession({ workspace: 'ws-1', text: 'initial task' }),
    err => err.status === 403 && err.code === 'CREATE_SESSION_DISABLED',
  )
  assert.equal(dsh.calls.length, 0)

  // 2. Toggle allowCreateSession ON live in Settings
  const onRes = await postSettingsAction(dsh, { action: 'setAllowCreateSession', allowCreateSession: true })
  assert.equal(onRes.status, 200)
  assert.equal(onRes.body.allowCreateSession, true)

  // Disallowed workspace ws-2 still rejected 403 WORKSPACE_NOT_ALLOWED
  await assert.rejects(
    () => client.createSession({ workspace: 'ws-2', text: 'wrong ws' }),
    err => err.status === 403 && err.code === 'WORKSPACE_NOT_ALLOWED',
  )

  // Requested preset wider than maxCreatePreset ('read-only') rejected 403 PRESET_NOT_ALLOWED
  await assert.rejects(
    () => client.createSession({ workspace: 'ws-1', preset: 'workspace-write', text: 'too wide' }),
    err => err.status === 403 && err.code === 'PRESET_NOT_ALLOWED',
  )

  // Valid create_session on ws-1 enforces setPreset('read-only') BEFORE session/prompt!
  dsh.timeline.length = 0
  const created = await client.createSession({
    workspace: 'ws-1',
    text: 'audit workspace',
    wait: true,
    timeoutMs: 5000,
  })
  assert.match(created.sessionId, /^session-/)
  assert.equal(created.workspaceId, 'ws-1')
  assert.equal(created.preset, 'read-only')
  assert.equal(created.prompted, true)
  assert.equal(created.turn.completed, true)
  assert.equal(created.turn.finalText, 'answer to: audit workspace')
  assert.deepEqual(dsh.timeline.slice(0, 3), ['create', 'setPreset:read-only', 'agent:steer'])
  assert.equal(dsh.sessions.get(created.sessionId).presetAtPrompt, 'read-only')

  // 3. Toggle allowCreateSession OFF live in Settings -> immediate remoteAccess.invalidate & 403!
  const invBefore = dsh.invalidations.length
  const offRes = await postSettingsAction(dsh, { action: 'setAllowCreateSession', allowCreateSession: false })
  assert.equal(offRes.status, 200)
  assert.equal(offRes.body.allowCreateSession, false)
  assert.ok(dsh.invalidations.length > invBefore, 'remoteAccess.invalidate called immediately on toggle OFF')
  assert.ok(dsh.invalidations.some(p => p?.kind === 'external-leader' && p?.client === 'claude-code'))

  await assert.rejects(
    () => client.createSession({ workspace: 'ws-1', text: 'after toggle off' }),
    err => err.status === 403 && err.code === 'CREATE_SESSION_DISABLED',
  )
})

test('create_session selects a model for that session only, and checks it before creating anything', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())
  await plugin.apply(ctx, { stateDir, enabled: true, allowCreateSession: true, allowWorkspaces: ['ws-1'] })
  const client = createBridgeClient({ stateDir, client: 'codex' })

  dsh.timeline.length = 0
  const created = await client.createSession({ workspace: 'ws-1', model: 'hf-claude/org/claude:max', text: 'review' })
  assert.equal(created.model, 'hf-claude/org/claude:max')
  assert.deepEqual(dsh.timeline.slice(0, 4), ['create', 'setPreset:workspace-write', 'model:hf-claude/org/claude:max', 'agent:steer'])
  const listed = (await client.listSessions()).sessions.find(s => s.sessionId === created.sessionId)
  assert.equal(listed.model, created.model, 'the reported format is the one create_session accepts')
  assert.ok(!dsh.calls.some(c => JSON.stringify(c).includes('selectModel')), 'the RPC that changes the default model is never used')

  const before = dsh.sessions.size
  for (const [model, code] of [
    ['no-slash', 'INVALID_MODEL'],
    ['deepseek/no-such-model', 'MODEL_UNAVAILABLE'],
    ['deepseek/deepseek-reasoner:unsupported', 'MODEL_UNAVAILABLE'],
  ]) {
    await assert.rejects(
      () => client.createSession({ workspace: 'ws-1', model, text: 'x' }),
      err => err.status === 400 && err.code === code,
      model,
    )
  }
  assert.equal(dsh.sessions.size, before, 'a rejected model leaves no blank session behind')
})

test('a requested model fails closed when the host cannot validate it', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  const ctx = fakeCordisCtx(dsh, { omit: ['llm'] })
  t.after(() => ctx.dispose())
  await plugin.apply(ctx, { stateDir, enabled: true, allowCreateSession: true, allowWorkspaces: ['ws-1'] })
  const client = createBridgeClient({ stateDir, client: 'codex' })
  await assert.rejects(
    () => client.createSession({ workspace: 'ws-1', model: 'deepseek/deepseek-reasoner' }),
    err => err.status === 503 && err.code === 'CAPABILITY_UNAVAILABLE',
  )
  assert.equal(dsh.sessions.size, 0)
  assert.match((await client.createSession({ workspace: 'ws-1' })).sessionId, /^session-/)
})

test('Full Access is applied only to new sessions after the owner opts in', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())
  await plugin.apply(ctx, { stateDir, enabled: true, allowCreateSession: true, allowWorkspaces: ['ws-1'] })
  const client = createBridgeClient({ stateDir, client: 'codex' })
  const full = 'danger-full-access'
  const choose = maxCreatePreset => postSettingsAction(dsh, { action: 'setMaxCreatePreset', maxCreatePreset })
  const create = (params = {}) => client.createSession({ workspace: 'ws-1', ...params })
  dsh.presets.defaultPreset = full
  await assert.rejects(create({ preset: full }), { code: 'PRESET_NOT_ALLOWED', status: 403 })
  const original = await create()
  assert.equal(original.preset, 'workspace-write')
  dsh.presets.defaultPreset = 'workspace-write'
  const on = await choose(full)
  assert.equal(on.status, 200)
  assert.equal(on.body.maxCreatePreset, full)
  assert.equal(loadSettings(stateDir).maxCreatePreset, full)
  assert.equal((await client.health()).maxCreatePreset, full)
  assert.equal((await client.listSessions()).maxCreatePreset, full)
  await assert.rejects(create({ workspace: 'ws-2' }), { code: 'WORKSPACE_NOT_ALLOWED' })
  dsh.timeline.length = 0
  const made = await create({ text: 'check', wait: true })
  assert.equal(made.preset, full)
  assert.equal(dsh.sessions.get(made.sessionId).presetAtPrompt, full)
  assert.deepEqual(dsh.timeline.slice(0, 3), ['create', 'setPreset:danger-full-access', 'agent:steer'])
  assert.equal(dsh.sessions.get(original.sessionId).preset, 'workspace-write')
  assert.equal(dsh.presets.defaultPreset, 'workspace-write')
  for (const preset of ['read-only', 'workspace-write', full]) {
    assert.equal((await create({ preset })).preset, preset)
  }
  assert.equal((await choose('workspace-write')).status, 200)
  await assert.rejects(create({ preset: full }), { code: 'PRESET_NOT_ALLOWED' })
  assert.equal(dsh.sessions.get(made.sessionId).preset, full)
})

test('an explicit workspace-write ceiling blocks the Full Access action and remote requests', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())
  await plugin.apply(ctx, { stateDir, enabled: true, allowCreateSession: true, allowWorkspaces: ['ws-1'], maxCreatePreset: 'workspace-write' })
  const full = 'danger-full-access'
  const rejected = await postSettingsAction(dsh, { action: 'setMaxCreatePreset', maxCreatePreset: full })
  assert.equal(rejected.status, 400)
  const client = createBridgeClient({ stateDir, client: 'codex' })
  await assert.rejects(client.createSession({ workspace: 'ws-1', preset: full }), { code: 'PRESET_NOT_ALLOWED' })
  assert.equal(dsh.calls.length, 0)
})

test('Full Access does not silently downgrade when the host cannot apply it', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  delete dsh.permissionPresets.setPreset
  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())
  const full = 'danger-full-access'
  await plugin.apply(ctx, { stateDir, enabled: true, allowCreateSession: true, allowWorkspaces: ['ws-1'], maxCreatePreset: full })
  const client = createBridgeClient({ stateDir, client: 'codex' })
  await assert.rejects(client.createSession({ workspace: 'ws-1' }), { code: 'PRESET_UNAVAILABLE' })
  assert.equal(dsh.calls.length, 0)
  dsh.presets.defaultPreset = full
  assert.equal((await client.createSession({ workspace: 'ws-1' })).preset, full)
})

test('create_session fails closed when setPreset is unavailable and host defaultPreset is wider than allowed', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  // Simulate an older DSH build with no setPreset and danger-full-access defaultPreset.
  dsh.permissionPresets = {
    get defaultPreset() { return 'danger-full-access' },
  }
  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())

  await plugin.apply(ctx, {
    stateDir,
    enabled: true,
    allowCreateSession: true,
    allowWorkspaces: ['ws-1'],
  })

  const client = createBridgeClient({ stateDir, client: 'codex' })
  await assert.rejects(
    () => client.createSession({ workspace: 'ws-1', text: 'must not run' }),
    err => err.status === 503 && err.code === 'PRESET_UNAVAILABLE',
  )
  assert.equal(dsh.calls.length, 0, 'no session created when preset cannot be confined')
})

test('second bridge instance targeting an active stateDir refuses EADDRINUSE without unlinking live bridge.sock', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh1 = fakeDsh()
  const ctx1 = fakeCordisCtx(dsh1)
  t.after(() => ctx1.dispose())
  await plugin.apply(ctx1, { stateDir, enabled: true })

  const dsh2 = fakeDsh()
  const ctx2 = fakeCordisCtx(dsh2)
  t.after(() => ctx2.dispose())
  await plugin.apply(ctx2, { stateDir, enabled: true })

  const st2 = (await getSettingsState(dsh2)).body
  assert.equal(st2.listening, false)
  assert.match(st2.reason, /already listening/)

  // Instance 1 socket remains alive and healthy!
  const client = createBridgeClient({ stateDir })
  const h = await client.health()
  assert.equal(h.ok, true)
  assert.equal(h.listening, true)
})

test('mid-turn steer (default) vs next-turn queue on an actively running session + POST /v1/sessions/:id/prompt + 400 on invalid mode', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  dsh.seedSession('session-steer-1', { workspaceId: 'ws-1', cwd: '/workspace/one', title: 'Long Turn Session' })

  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())

  await plugin.apply(ctx, {
    stateDir,
    enabled: true,
    allowSessions: ['session-steer-1'],
  })

  const sock = socketPathOf(stateDir)
  const tok = readToken(stateDir).token
  const client = createBridgeClient({ stateDir, client: 'antigravity' })

  // 1. Start a long running turn (hang = true simulates a 50-minute multi-step turn).
  dsh.behavior.hang = true
  const startTurn = await client.sendPrompt({
    sessionId: 'session-steer-1',
    text: 'long autonomous refactor',
  })
  assert.equal(startTurn.mode, 'steer', 'default mode is steer')
  await new Promise(r => setTimeout(r, 15))
  assert.equal((await client.sessionStatus('session-steer-1')).running, true)

  // 2. Send an explicit `mode: "queue"` follow-up via REST `POST /v1/sessions/:id/prompt`:
  // It MUST remain held in `nextTurn` (`placement: "queued"`) while Turn 1 is still running!
  const queuedHttp = await rawSocketRequest(sock, {
    method: 'POST',
    path: '/v1/sessions/session-steer-1/prompt',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${tok}`,
      'x-dsh-bridge-client': 'antigravity',
    },
    body: JSON.stringify({ text: 'after refactor: run benchmarks', mode: 'queue' }),
  })
  assert.equal(queuedHttp.status, 200)
  assert.equal(queuedHttp.json.result.mode, 'queue')

  await new Promise(r => setTimeout(r, 25))
  const stAfterQueue = await client.sessionStatus('session-steer-1')
  assert.equal(stAfterQueue.running, true)
  assert.equal(stAfterQueue.queueLength, 1)
  assert.equal(stAfterQueue.queue[0].placement, 'queued', 'queue mode waits in next-turn queue')

  // 3. Send a mid-turn steer (default mode on `POST /v1/sessions/:id/prompt` when `mode` is omitted):
  // It MUST deliver via `agent.steer()` with frozen `agent-message` (`form: "relay"`) source!
  const deliveriesBeforeSteer = dsh.agentDeliveries.length
  const steerHttp = await rawSocketRequest(sock, {
    method: 'POST',
    path: '/v1/sessions/session-steer-1/prompt',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${tok}`,
      'x-dsh-bridge-client': 'antigravity',
    },
    body: JSON.stringify({ text: 'skip deprecated module A right now', sender: 'agy:lead' }),
  })
  assert.equal(steerHttp.status, 200)
  assert.equal(steerHttp.json.result.mode, 'steer')
  assert.equal(steerHttp.json.result.delivery, 'agent-message')
  assert.equal(steerHttp.json.result.sender, 'agy:lead')
  assert.equal(dsh.agentDeliveries.length, deliveriesBeforeSteer + 1)
  const lastDelivery = dsh.agentDeliveries.at(-1)
  assert.equal(lastDelivery.method, 'steer')
  assert.equal(Object.isFrozen(lastDelivery.message), true)
  assert.equal(Object.isFrozen(lastDelivery.message.content), true)
  assert.equal(Object.isFrozen(lastDelivery.message.source), true)
  assert.deepEqual(lastDelivery.message.source, {
    kind: 'agent-message',
    form: 'relay',
    senderSessionId: 'agy:lead',
  })
  assert.deepEqual(lastDelivery.message.content, [
    { type: 'text', text: 'External agent (agy:lead) sent a message:\n' },
    { type: 'text', text: 'skip deprecated module A right now' },
  ])

  // Wait one step tick (15ms): steered message is already consumed mid-turn while Turn 1 is STILL running,
  // whereas the `queue` message is still waiting for Turn 2!
  await new Promise(r => setTimeout(r, 25))
  const stMidTurn = await client.sessionStatus('session-steer-1')
  assert.equal(stMidTurn.running, true)
  assert.equal(stMidTurn.queueLength, 1, 'steered prompt was already injected mid-turn; queued prompt still waiting')
  assert.equal(stMidTurn.queue[0].placement, 'queued')

  // Now let Turn 1 complete and allow Turn 2 (the queued benchmark task) to run and finish.
  dsh.behavior.hang = false
  dsh.endTurn('session-steer-1', true)

  const settled = await client.waitTurn({ sessionId: 'session-steer-1', timeoutMs: 5000, maxMessages: 5 })
  assert.equal(settled.completed, true)
  // Messages are newest-first: Turn 2 answered the queued follow-up; Turn 1 incorporated the mid-turn steer!
  assert.equal(settled.messages.length, 2)
  assert.equal(settled.messages[0].text, 'answer to: after refactor: run benchmarks')
  assert.equal(
    settled.messages[1].text,
    'answer to: long autonomous refactor [steered: skip deprecated module A right now]',
  )

  // 4. Reject invalid mode / deliverMode values with HTTP 400 (`INVALID_PROMPT_MODE`).
  for (const badMode of ['interrupt', 'next-step', 'immediate', 42]) {
    const badRes = await rawSocketRequest(sock, {
      method: 'POST',
      path: '/v1/sessions/session-steer-1/prompt',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tok}`,
        'x-dsh-bridge-client': 'antigravity',
      },
      body: JSON.stringify({ text: 'bad mode test', mode: badMode }),
    })
    assert.equal(badRes.status, 400)
    assert.equal(badRes.json.error.code, 'INVALID_PROMPT_MODE')
  }

  const badDuplexMode = await rawSocketRequest(sock, {
    method: 'POST',
    path: '/v1/duplex/post',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${tok}`,
      'x-dsh-bridge-client': 'antigravity',
    },
    body: JSON.stringify({
      channel: 'coord',
      to: 'dsh',
      text: 'bad deliverMode',
      deliverToSession: true,
      sessionId: 'session-steer-1',
      deliverMode: 'interrupt',
    }),
  })
  assert.equal(badDuplexMode.status, 400)
  assert.equal(badDuplexMode.json.error.code, 'INVALID_PROMPT_MODE')
})

test('agent-message modes (inject passive non-waking & queue followup), resolveAgent errors, archived check, missing resolveAgent 503, and asUser escape hatch', async (t) => {
  const stateDir = makeTmpDir(t)
  const dsh = fakeDsh()
  dsh.seedSession('session-modes-1', { workspaceId: 'ws-1', cwd: '/workspace/one' })
  dsh.seedSession('session-archived-1', { workspaceId: 'ws-1', cwd: '/workspace/one' })
  dsh.seedSession('session-sub-1', { workspaceId: 'ws-1', cwd: '/workspace/one', origin: 'subagent' })
  dsh.archivedSessionIds.push('session-archived-1')

  const ctx = fakeCordisCtx(dsh)
  t.after(() => ctx.dispose())

  await plugin.apply(ctx, {
    stateDir,
    enabled: true,
    allowSessions: ['session-modes-1', 'session-archived-1', 'session-sub-1', 'session-missing-404'],
  })

  const client = createBridgeClient({ stateDir, client: 'codex' })

  // 1. Capabilities report `resolveAgent: true` and `workspaceRegistry: true`.
  const health = await client.health()
  assert.equal(health.capabilities.optional.resolveAgent, true)
  assert.equal(health.capabilities.optional.workspaceRegistry, true)

  // 2. `mode: "inject"` calls `agent.inject()` and does NOT wake an idle session!
  const injRes = await client.promptSession('session-modes-1', {
    text: 'FYI: background context note',
    mode: 'inject',
  })
  assert.equal(injRes.ok, true)
  assert.equal(injRes.mode, 'inject')
  assert.equal(injRes.delivery, 'agent-message')
  assert.equal(injRes.sender, 'external:codex')
  assert.equal(dsh.agentDeliveries.at(-1).method, 'inject')
  await new Promise(r => setTimeout(r, 20))
  const stAfterInject = await client.sessionStatus('session-modes-1')
  assert.equal(stAfterInject.running, false, 'inject (wakeup=false) must not wake an idle session')
  assert.equal(stAfterInject.queueLength, 1)
  assert.equal(stAfterInject.queue[0].placement, 'steering')

  // Clear staged passive note with a waking `mode: "queue"` (`agent.followup()`).
  const queueRes = await client.promptSession('session-modes-1', {
    text: 'start turn via followup',
    mode: 'queue',
    wait: true,
  })
  assert.equal(queueRes.mode, 'queue')
  assert.equal(queueRes.delivery, 'agent-message')
  assert.ok(dsh.agentDeliveries.some(d => d.method === 'followup'))

  // 3. Archived session is rejected 409 `SESSION_ARCHIVED`.
  await assert.rejects(
    () => client.sendPrompt({ sessionId: 'session-archived-1', text: 'cannot deliver to archived' }),
    err => err.status === 409 && err.code === 'SESSION_ARCHIVED',
  )

  // 4. `resolveAgent` error mapping: `session/not-found` -> 404, `session/agent-busy` (subagent) -> 409.
  await assert.rejects(
    () => client.sendPrompt({ sessionId: 'session-missing-404', text: 'ghost session' }),
    err => err.status === 404 && err.code === 'SESSION_NOT_FOUND',
  )
  await assert.rejects(
    () => client.sendPrompt({ sessionId: 'session-sub-1', text: 'subagent owned' }),
    err => err.status === 409 && err.code === 'SESSION_AGENT_BUSY',
  )

  // 5. `asUser: true` escape hatch routes through `typertGateway` (`session/prompt`) and rejects `mode: "inject"` with 400!
  await assert.rejects(
    () => client.sendPrompt({ sessionId: 'session-modes-1', text: 'bad combo', mode: 'inject', asUser: true }),
    err => err.status === 400 && err.code === 'INVALID_REQUEST',
  )

  const gatewayCallsBefore = dsh.calls.filter(c => c.method === 'prompt').length
  const asUserRes = await client.sendPrompt({
    sessionId: 'session-modes-1',
    text: 'explicit user RPC prompt',
    mode: 'steer',
    asUser: true,
    wait: true,
  })
  assert.equal(asUserRes.delivery, 'user-prompt')
  assert.equal(asUserRes.mode, 'steer')
  assert.equal(dsh.calls.filter(c => c.method === 'prompt').length, gatewayCallsBefore + 1)
  assert.equal(dsh.calls.filter(c => c.method === 'prompt').at(-1).request.mode, 'steer')

  // 6. Missing `sessionController.resolveAgent` fails closed with 503 `CAPABILITY_UNAVAILABLE` (never spoofs user prompt!).
  const stateDirNoSc = makeTmpDir(t)
  const dshNoSc = fakeDsh()
  dshNoSc.seedSession('session-nosc-1', { workspaceId: 'ws-1' })
  const ctxNoSc = fakeCordisCtx(dshNoSc, { omit: ['sessionController'] })
  t.after(() => ctxNoSc.dispose())
  await plugin.apply(ctxNoSc, {
    stateDir: stateDirNoSc,
    enabled: true,
    allowSessions: ['session-nosc-1'],
  })
  const clientNoSc = createBridgeClient({ stateDir: stateDirNoSc, client: 'antigravity' })
  await assert.rejects(
    () => clientNoSc.sendPrompt({ sessionId: 'session-nosc-1', text: 'must not spoof user' }),
    err => err.status === 503 && err.code === 'CAPABILITY_UNAVAILABLE',
  )
  assert.equal(dshNoSc.calls.filter(c => c.method === 'prompt').length, 0, 'never fell back to session/prompt')
})
