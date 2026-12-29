/**
 * Sanctioned DSH adapter for `@local/dsh-bridge`.
 *
 * Default message delivery (`asUser !== true`):
 * - Resolves the target live Agent via `ctx.sessionController.resolveAgent(sessionId)`
 *   (after enforcing bridge allowlist + `workspaceRegistry.archivedSessionIds` check),
 *   builds a deeply frozen `UserMessage` with DSH's native `agent-message` (`form: 'relay'`)
 *   attribution, and delivers via:
 *     - `'steer'` (default): `agent.steer(message)` (`next-step`, `wakeup=true`)
 *     - `'inject'`:          `agent.inject(message)` (`next-step`, `wakeup=false`)
 *     - `'queue'`:           `agent.followup(message)` (`next-turn`, `wakeup=true`)
 * - Never silently falls back to spoofing a human user bubble when `resolveAgent` is unavailable.
 *
 * Optional `asUser: true` escape hatch + session lifecycle RPCs (`create`, `state`, `wait`, `cancel`):
 * - Routed exclusively through `ctx.typertGateway.invoke()` on behalf of a non-owner Peer
 *   (`principal: { kind: 'external-leader', client }`, `interactions: 'none'`) checked by
 *   `ctx.remoteAccess.registerPolicy('external-leader', ...)`.
 *
 * Never called by construction:
 * - `session/selectModel` (mutates owner default model)
 * - `commands/execute` (slash commands / privilege escalation)
 * - any preset above the owner's configured limit
 */

import crypto from 'node:crypto'
import {
  ALLOWED_PRESETS,
  CLIENT_NAME_RE,
  DEFAULT_CREATE_PRESET,
  DEFAULT_PROMPT_MODE,
  FULL_ACCESS_PRESET,
  PRESET_RANK,
  PROMPT_MODES,
  isAllowedPreset,
  isPromptMode,
  isUserPromptMode,
  normalizeSenderId,
  sandboxWithin,
  strictestPreset,
} from './config.js'

export const PRINCIPAL_KIND = 'external-leader'
export const NAMESPACE = 'session'
export const ALLOWED_METHODS = Object.freeze(['create', 'prompt', 'state', 'wait', 'cancel'])
const ALLOWED_SET = new Set(ALLOWED_METHODS)

export const MAX_SINGLE_WAIT_MS = 60_000
export const MAX_TOTAL_WAIT_MS = 300_000
const MAX_DEDUP_SESSIONS = 256
const MAX_DEDUP_PER_SESSION = 1_000

export const CREATE_ROLE = Object.freeze({
  name: 'external-leader:create',
  resource: 'workspace',
  actions: Object.freeze(['session/create']),
})
export const CLAIM_ROLE = Object.freeze({
  name: 'external-leader:claim',
  resource: 'session',
  actions: Object.freeze(['session/create']),
})
export const SESSION_ROLE = Object.freeze({
  name: 'external-leader:session',
  resource: 'session',
  actions: Object.freeze(['session/prompt', 'session/state', 'session/wait', 'session/cancel']),
})

export function bridgeError(code, message, status = 400) {
  const err = new Error(message)
  err.code = code
  err.status = status
  return err
}

export function remoteErrorCode(error) {
  return typeof error?.code === 'string' ? error.code : ''
}

export function principalOf(client) {
  if (typeof client !== 'string' || !CLIENT_NAME_RE.test(client)) {
    throw bridgeError('INVALID_CLIENT', 'client name must match ^[a-z0-9._-]{1,32}$', 400)
  }
  return { kind: PRINCIPAL_KIND, client }
}

/**
 * Recursively freeze a plain value in place (matching `@deepseek-ai/dsh-util-values` `deepFreeze`).
 */
export function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value
  for (const key of Reflect.ownKeys(value)) {
    const prop = value[key]
    if (prop !== null && typeof prop === 'object' && !Object.isFrozen(prop)) {
      deepFreeze(prop)
    }
  }
  return Object.freeze(value)
}

/**
 * Construct an immutable, detached DSH `UserMessage` identical to `createUserMessage`
 * with `agent-message` (`form: 'relay'`) source.
 */
export function createRelayAgentMessage({ senderId, text }) {
  return deepFreeze(structuredClone({
    id: crypto.randomUUID(),
    role: 'user',
    content: [
      { type: 'text', text: `External agent (${senderId}) sent a message:\n` },
      { type: 'text', text },
    ],
    source: {
      kind: 'agent-message',
      form: 'relay',
      senderSessionId: senderId,
    },
  }))
}

async function untilAborted(operation, signal) {
  if (!signal) return await operation
  if (signal.aborted) throw bridgeError('REQUEST_CANCELLED', 'Request was cancelled', 499)
  let onAbort
  const abortPromise = new Promise((_, reject) => {
    onAbort = () => reject(bridgeError('REQUEST_CANCELLED', 'Request was cancelled', 499))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([operation, abortPromise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Pure Session projection fold tracking pending `ask_user_question` tool calls
 * and pending approvals (reference-stable on unrelated events).
 */
export function applyWaiting(state, event) {
  switch (event?.type) {
    case 'tool/call': {
      if (event.data?.name !== 'ask_user_question') return state
      const id = event.data.callId
      if (typeof id !== 'string' || state.asks.includes(id)) return state
      return { ...state, asks: [...state.asks, id] }
    }
    case 'tool/result': {
      const id = event.data?.message?.toolCallId
      if (!state.asks.includes(id)) return state
      return { ...state, asks: state.asks.filter(x => x !== id) }
    }
    case 'approval/asked': {
      const id = event.data?.id
      if (typeof id !== 'string' || state.approvals.includes(id)) return state
      return { ...state, approvals: [...state.approvals, id] }
    }
    case 'approval/decided': {
      const id = event.data?.id
      if (!state.approvals.includes(id)) return state
      return { ...state, approvals: state.approvals.filter(x => x !== id) }
    }
    case 'turn/end':
      return state.asks.length === 0 && state.approvals.length === 0 ? state : { asks: [], approvals: [] }
    default:
      return state
  }
}

/**
 * Extract structured final answer & recent assistant messages from `session/wait`.
 */
export function extractWaitOutput(waitValue) {
  const records = Array.isArray(waitValue?.output?.records) ? waitValue.output.records : []
  const messages = []
  for (const rec of records) {
    const ev = rec?.event
    if (!ev || ev.type !== 'assistant/message') continue
    const content = Array.isArray(ev.data?.message?.content) ? ev.data.message.content : []
    const hasToolCalls = content.some(block => block?.type === 'tool-call')
    const interrupted = ev.data?.interrupted === true
    const text = content
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('')
    messages.push({
      seq: typeof ev.seq === 'number' ? ev.seq : null,
      interrupted,
      hasToolCalls,
      text,
    })
  }
  const newest = messages[0]
  const isFinal = Boolean(newest && !newest.interrupted && !newest.hasToolCalls && newest.text.trim())
  return {
    final: isFinal,
    finalText: isFinal ? newest.text : null,
    messages,
    truncated: waitValue?.output?.truncated === true,
  }
}

/**
 * @param {object} options
 * @param {{ invoke: Function }} options.typertGateway
 * @param {{ createPeer: Function }} options.connection
 * @param {{ registerPolicy: Function, invalidate?: Function }} options.remoteAccess
 * @param {() => any} [options.getPermissionPresets]
 * @param {() => any} [options.getSessionController]
 * @param {() => any} [options.getWorkspaceRegistry]
 * @param {() => any} [options.getLlm]
 * @param {(sessionId: string) => boolean} [options.canRelay] Re-check live access after resolving the agent.
 * @param {Function} [options.log]
 */
export function createDshAdapter({
  typertGateway,
  connection,
  remoteAccess,
  getPermissionPresets = () => undefined,
  getSessionController = () => undefined,
  getWorkspaceRegistry = () => undefined,
  getLlm = () => undefined,
  canRelay,
  log = () => {},
} = {}) {
  if (typeof typertGateway?.invoke !== 'function') {
    throw new Error('dsh-bridge: ctx.typertGateway.invoke is unavailable')
  }
  if (typeof connection?.createPeer !== 'function') {
    throw new Error('dsh-bridge: ctx.connection.createPeer is unavailable')
  }
  if (typeof remoteAccess?.registerPolicy !== 'function') {
    throw new Error('dsh-bridge: ctx.remoteAccess.registerPolicy is unavailable')
  }

  const peers = new Map() // client -> Peer
  const dedupBySession = new Map() // sessionId -> Map<requestId, { messageId, mode, sender }>
  let disposed = false

  function peerFor(client) {
    if (disposed) throw bridgeError('BRIDGE_STOPPED', 'DSH adapter is disposed', 503)
    const principal = principalOf(client)
    let peer = peers.get(client)
    if (!peer) {
      peer = connection.createPeer({ principal, interactions: 'none' })
      if (!peer || typeof peer !== 'object') {
        throw new Error('dsh-bridge: connection.createPeer returned no Peer')
      }
      peers.set(client, peer)
    }
    return peer
  }

  function lookupDedup(sessionId, requestId) {
    if (!requestId) return null
    const sessionMap = dedupBySession.get(sessionId)
    if (!sessionMap) return null
    const entry = sessionMap.get(requestId)
    if (!entry) return null
    // Refresh LRU order.
    sessionMap.delete(requestId)
    sessionMap.set(requestId, entry)
    return entry
  }

  function recordDedup(sessionId, requestId, value) {
    if (!requestId) return
    let sessionMap = dedupBySession.get(sessionId)
    if (!sessionMap) {
      if (dedupBySession.size >= MAX_DEDUP_SESSIONS) {
        const oldestSession = dedupBySession.keys().next().value
        dedupBySession.delete(oldestSession)
      }
      sessionMap = new Map()
      dedupBySession.set(sessionId, sessionMap)
    }
    if (sessionMap.has(requestId)) sessionMap.delete(requestId)
    else if (sessionMap.size >= MAX_DEDUP_PER_SESSION) {
      const oldestReq = sessionMap.keys().next().value
      sessionMap.delete(oldestReq)
    }
    sessionMap.set(requestId, value)
  }

  function assertUnarchived(sessionId) {
    const wr = getWorkspaceRegistry?.()
    if (Array.isArray(wr?.archivedSessionIds) && wr.archivedSessionIds.includes(sessionId)) {
      throw bridgeError(
        'SESSION_ARCHIVED',
        `Session "${sessionId}" is archived; unarchive it before sending a message`,
        409,
      )
    }
  }

  function mapRemoteError(err) {
    const code = remoteErrorCode(err)
    if (code === 'session/not-found') {
      return bridgeError('SESSION_NOT_FOUND', 'Session not found in DSH', 404)
    }
    if (code === 'workspace/not-found') {
      return bridgeError('WORKSPACE_NOT_FOUND', 'Workspace not found in DSH', 404)
    }
    if (code === 'session/agent-busy') {
      return bridgeError('SESSION_AGENT_BUSY', err?.message || 'Session agent is busy or subagent-owned', 409)
    }
    if (code === 'session/writer-held') {
      return bridgeError('SESSION_WRITER_HELD', err?.message || 'Session writer is held by another owner', 409)
    }
    if (code === 'remote-access/denied') {
      return bridgeError('REMOTE_ACCESS_DENIED', 'Denied by DSH remoteAccess policy', 403)
    }
    if (code === 'gateway/cancelled') {
      return bridgeError('REQUEST_CANCELLED', 'Request was cancelled', 499)
    }
    if (code === 'gateway/bad-request') {
      return bridgeError('BAD_DSH_REQUEST', 'DSH rejected the session request shape', 400)
    }
    return null
  }

  async function invokeSession(client, method, request, signal) {
    if (!ALLOWED_SET.has(method)) {
      throw new Error(`dsh-bridge: session/${method} is forbidden`)
    }
    const peer = peerFor(client)
    try {
      return await typertGateway.invoke({
        namespace: NAMESPACE,
        method,
        args: { request },
        peer,
        ...(signal ? { signal } : {}),
      })
    } catch (err) {
      const mapped = mapRemoteError(err)
      if (mapped) throw mapped
      throw err
    }
  }

  function readDefaultPreset(permissionPresets) {
    if (!permissionPresets) return ''
    try {
      const v = permissionPresets.defaultPreset
      return typeof v === 'string' ? v : ''
    } catch {
      return ''
    }
  }

  function assertPresetConfines(permissionPresets, presetName) {
    if (typeof permissionPresets?.resolve !== 'function') return
    let spec
    try {
      spec = permissionPresets.resolve(presetName)
    } catch {
      throw bridgeError(
        'PRESET_UNAVAILABLE',
        `Permission preset "${presetName}" is not configured on this DSH host`,
        503,
      )
    }
    if (!sandboxWithin(spec?.sandbox, presetName)) {
      throw bridgeError(
        'PRESET_UNSAFE',
        `Permission preset "${presetName}" does not confine sandbox access as required`,
        503,
      )
    }
  }

  function preflightCreatePreset({ maxCreatePreset = DEFAULT_CREATE_PRESET, requestedPreset } = {}) {
    if (!isAllowedPreset(maxCreatePreset)) {
      throw bridgeError('INVALID_PRESET_CONFIG', 'Invalid maxCreatePreset configuration', 500)
    }
    if (requestedPreset != null) {
      if (!isAllowedPreset(requestedPreset)) {
        throw bridgeError('PRESET_NOT_ALLOWED', `Requested preset must be one of ${ALLOWED_PRESETS.join(', ')}`, 400)
      }
      if (PRESET_RANK[requestedPreset] > PRESET_RANK[maxCreatePreset]) {
        throw bridgeError(
          'PRESET_NOT_ALLOWED',
          `Requested preset "${requestedPreset}" exceeds maxCreatePreset "${maxCreatePreset}"`,
          403,
        )
      }
    }
    const ceiling = requestedPreset ?? maxCreatePreset
    const permissionPresets = getPermissionPresets()
    const defaultPreset = readDefaultPreset(permissionPresets)

    if (typeof permissionPresets?.setPreset === 'function') {
      // Full Access is an explicit owner selection. Apply it only to the new session,
      // even when the host's global default is narrower.
      const targetPreset = ceiling !== FULL_ACCESS_PRESET && isAllowedPreset(defaultPreset)
        ? strictestPreset(ceiling, defaultPreset)
        : ceiling
      assertPresetConfines(permissionPresets, targetPreset)
      return { mode: 'setPreset', targetPreset, permissionPresets }
    }

    if (!isAllowedPreset(defaultPreset)) {
      const label = /^[A-Za-z0-9._-]{1,40}$/.test(defaultPreset) ? defaultPreset : 'unknown'
      throw bridgeError(
        'PRESET_UNAVAILABLE',
        `Cannot enforce permission preset: setPreset is unavailable and host defaultPreset ("${label}") is unsupported`,
        503,
      )
    }
    if (PRESET_RANK[defaultPreset] > PRESET_RANK[ceiling] ||
        (ceiling === FULL_ACCESS_PRESET && defaultPreset !== FULL_ACCESS_PRESET)) {
      throw bridgeError(
        'PRESET_UNAVAILABLE',
        `Cannot enforce "${ceiling}": setPreset is unavailable and host defaultPreset is "${defaultPreset}"`,
        503,
      )
    }
    assertPresetConfines(permissionPresets, defaultPreset)
    return { mode: 'verifiedDefault', targetPreset: defaultPreset, permissionPresets }
  }

  async function applyCreatePresetPlan(sessionId, plan) {
    if (plan.mode !== 'setPreset') return plan.targetPreset
    let result
    try {
      result = await plan.permissionPresets.setPreset({ sessionId, preset: plan.targetPreset })
    } catch (err) {
      throw bridgeError(
        'PRESET_ENFORCEMENT_FAILED',
        `Failed to enforce permission preset "${plan.targetPreset}" on new session: ${err?.message ?? err}`,
        503,
      )
    }
    if (result?.currentValue !== plan.targetPreset) {
      throw bridgeError(
        'PRESET_ENFORCEMENT_FAILED',
        `New session reported preset "${String(result?.currentValue ?? '')}" instead of "${plan.targetPreset}"`,
        503,
      )
    }
    return plan.targetPreset
  }

  /** Check a requested model before a session exists, so a typo never leaves a blank session behind. */
  async function preflightModel(selection) {
    const llm = getLlm?.()
    if (typeof llm?.isModelInCatalog !== 'function' || typeof llm?.resolveCallConfig !== 'function') {
      throw bridgeError('CAPABILITY_UNAVAILABLE', 'This DSH host cannot validate a requested model (ctx.llm is unavailable)', 503)
    }
    const label = `${selection.provider}/${selection.model}`
    let available
    try {
      available = await llm.isModelInCatalog(selection.provider, selection.model)
      if (available) await llm.resolveCallConfig(selection)
    } catch (err) {
      throw bridgeError('MODEL_UNAVAILABLE', `Model "${label}" cannot be used: ${err?.message ?? err}`, 400)
    }
    if (!available) throw bridgeError('MODEL_UNAVAILABLE', `Model "${label}" is not available on this DSH host`, 400)
  }

  /**
   * Record a model for one session. The `session/selectModel` RPC would also save it as the
   * owner's default model, so this uses the Agent's own session-scoped selection instead.
   */
  async function selectSessionModel(sessionId, selection) {
    const found = await getSessionController?.()?.resolveAgent?.(sessionId)
    if (typeof found?.agent?.model?.select !== 'function') {
      throw bridgeError('CAPABILITY_UNAVAILABLE', `Cannot select a model for "${sessionId}" on this DSH host`, 503)
    }
    found.agent.model.select(selection)
  }

  /**
   * Deliver a message into an allowlisted DSH session:
   * - Default (`asUser !== true`): DSH native `agent-message` (`form: 'relay'`) via `sessionController.resolveAgent`
   *   and `agent.steer` / `agent.inject` / `agent.followup`.
   * - Escape hatch (`asUser === true`): `typertGateway.invoke('session', 'prompt', ...)` (`mode: 'steer' | 'queue'`).
   */
  async function sendPrompt(
    client,
    { sessionId, requestId, text, mode = DEFAULT_PROMPT_MODE, sender, asUser = false },
    signal,
  ) {
    if (disposed) throw bridgeError('BRIDGE_STOPPED', 'DSH adapter is disposed', 503)
    principalOf(client) // Validate client identifier up-front.

    if (typeof text !== 'string' || !text.trim()) {
      throw bridgeError('EMPTY_PROMPT', 'Prompt text must be a non-empty string', 400)
    }
    if (typeof asUser !== 'boolean') {
      throw bridgeError('INVALID_REQUEST', '"asUser" must be a boolean when provided', 400)
    }
    if (!isPromptMode(mode)) {
      throw bridgeError('INVALID_PROMPT_MODE', `Prompt mode must be one of ${PROMPT_MODES.join(', ')}`, 400)
    }

    if (asUser === true) {
      if (!isUserPromptMode(mode)) {
        throw bridgeError(
          'INVALID_REQUEST',
          'mode "inject" is not supported with asUser: true (DSH session/prompt RPC only accepts "steer" or "queue")',
          400,
        )
      }
      const ack = await invokeSession(
        client,
        'prompt',
        { requestId, sessionId, mode, content: [{ type: 'text', text }] },
        signal,
      )
      return {
        ok: true,
        accepted: ack?.accepted !== false,
        sessionId,
        requestId,
        mode,
        delivery: 'user-prompt',
      }
    }

    let senderId
    try {
      senderId = normalizeSenderId(sender, client)
    } catch (err) {
      throw bridgeError('INVALID_SENDER', err.message, 400)
    }

    assertUnarchived(sessionId)

    const hitBefore = lookupDedup(sessionId, requestId)
    if (hitBefore) {
      return {
        ok: true,
        accepted: true,
        deduplicated: true,
        sessionId,
        messageId: hitBefore.messageId,
        requestId,
        mode: hitBefore.mode,
        delivery: 'agent-message',
        sender: hitBefore.sender,
      }
    }

    const sc = getSessionController?.()
    if (typeof sc?.resolveAgent !== 'function') {
      throw bridgeError(
        'CAPABILITY_UNAVAILABLE',
        'ctx.sessionController.resolveAgent is unavailable on this DSH host; refusing to silently spoof a human user prompt',
        503,
      )
    }

    let found
    try {
      found = await untilAborted(Promise.resolve(sc.resolveAgent(sessionId)), signal)
    } catch (err) {
      if (err?.code === 'REQUEST_CANCELLED') throw err
      const mapped = mapRemoteError(err)
      if (mapped) throw mapped
      throw bridgeError(
        'SESSION_RESOLVE_FAILED',
        `Failed to resolve session agent: ${err?.message ?? String(err)}`,
        503,
      )
    }

    if (found && 'error' in found && found.error) {
      const mapped = mapRemoteError(found.error)
      if (mapped) throw mapped
      throw bridgeError(
        'SESSION_RESOLVE_FAILED',
        String(found.error?.message ?? found.error?.code ?? 'Failed to resolve session agent'),
        503,
      )
    }

    if (signal?.aborted) throw bridgeError('REQUEST_CANCELLED', 'Request was cancelled', 499)
    assertUnarchived(sessionId)
    // The owner may have narrowed access while the host was loading the agent.
    if (disposed || (canRelay && !canRelay(sessionId))) {
      throw bridgeError('SESSION_NOT_ALLOWED', 'Access to this session was revoked before delivery', 403)
    }

    // Re-check deduplication after awaiting `resolveAgent` to close concurrent retry races.
    const hitAfter = lookupDedup(sessionId, requestId)
    if (hitAfter) {
      return {
        ok: true,
        accepted: true,
        deduplicated: true,
        sessionId,
        messageId: hitAfter.messageId,
        requestId,
        mode: hitAfter.mode,
        delivery: 'agent-message',
        sender: hitAfter.sender,
      }
    }

    const agent = found?.agent
    const agentMethod = mode === 'steer' ? 'steer' : mode === 'inject' ? 'inject' : 'followup'
    if (!agent || typeof agent[agentMethod] !== 'function') {
      throw bridgeError(
        'CAPABILITY_UNAVAILABLE',
        `Resolved DSH Agent for "${sessionId}" does not expose .${agentMethod}()`,
        503,
      )
    }

    const message = createRelayAgentMessage({ senderId, text })
    agent[agentMethod](message)
    recordDedup(sessionId, requestId, { messageId: message.id, mode, sender: senderId })

    return {
      ok: true,
      accepted: true,
      sessionId,
      messageId: message.id,
      requestId,
      mode,
      delivery: 'agent-message',
      sender: senderId,
    }
  }

  return {
    registerPolicy(bindingsFor) {
      const handle = remoteAccess.registerPolicy(PRINCIPAL_KIND, {
        bindings(principal) {
          if (principal?.kind !== PRINCIPAL_KIND) return []
          if (typeof principal.client !== 'string' || !CLIENT_NAME_RE.test(principal.client)) return []
          return bindingsFor(principal)
        },
        explain: () => 'dsh-bridge: session or workspace is not allowlisted for external-leader',
      })
      return typeof handle === 'function' ? handle : () => {}
    },

    invalidateClient(client) {
      try {
        remoteAccess.invalidate?.(principalOf(client))
      } catch (err) {
        log('remoteAccess.invalidate failed:', err?.message ?? String(err))
      }
    },

    invalidateAll() {
      if (peers.size === 0) {
        try {
          remoteAccess.invalidate?.({ kind: PRINCIPAL_KIND, client: 'default' })
        } catch (err) {
          log('remoteAccess.invalidate failed:', err?.message ?? String(err))
        }
        return
      }
      for (const client of peers.keys()) {
        try {
          remoteAccess.invalidate?.({ kind: PRINCIPAL_KIND, client })
        } catch (err) {
          log('remoteAccess.invalidate failed:', err?.message ?? String(err))
        }
      }
    },

    preflightCreatePreset,
    applyCreatePresetPlan,
    preflightModel,
    selectSessionModel,

    create(client, { workspaceId, sessionId, agentPreset }, signal) {
      return invokeSession(
        client,
        'create',
        { workspaceId, sessionId, ...(agentPreset ? { agentPreset } : {}) },
        signal,
      )
    },

    sendPrompt,
    prompt: sendPrompt,

    state(client, sessionId, signal) {
      return invokeSession(client, 'state', { sessionId }, signal)
    },

    async wait(client, sessionId, { timeoutMs = 60_000, afterSeq = -1, maxMessages = 1 } = {}, signal) {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TOTAL_WAIT_MS) {
        throw bridgeError('INVALID_TIMEOUT', `timeoutMs must be an integer between 1 and ${MAX_TOTAL_WAIT_MS}`, 400)
      }
      if (!Number.isSafeInteger(afterSeq) || afterSeq < -1) {
        throw bridgeError('INVALID_AFTER_SEQ', 'afterSeq must be an integer >= -1', 400)
      }
      if (!Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > 50) {
        throw bridgeError('INVALID_MAX_MESSAGES', 'maxMessages must be an integer between 1 and 50', 400)
      }
      const deadline = Date.now() + timeoutMs
      let lastResult = null
      while (true) {
        const remaining = deadline - Date.now()
        if (remaining <= 0 && lastResult) return lastResult
        const sliceMs = Math.max(1, Math.min(MAX_SINGLE_WAIT_MS, remaining > 0 ? remaining : 1))
        lastResult = await invokeSession(
          client,
          'wait',
          { sessionId, timeoutMs: sliceMs, afterSeq, maxMessages },
          signal,
        )
        if (lastResult?.reason !== 'timeout' || Date.now() >= deadline) {
          return lastResult
        }
      }
    },

    cancel(client, sessionId, signal) {
      return invokeSession(client, 'cancel', { sessionId }, signal)
    },

    clients() {
      return [...peers.keys()]
    },

    dispose() {
      disposed = true
      dedupBySession.clear()
      for (const peer of peers.values()) {
        try {
          void Promise.resolve(peer.dispose?.()).catch(() => {})
        } catch {}
      }
      peers.clear()
    },
  }
}
