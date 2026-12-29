import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const remoteErr = code => Object.assign(new Error(code), { code })

/**
 * Short temp directory helper on macOS/Linux so `<dir>/bridge.sock` stays well within
 * the 103-byte `sockaddr_un.sun_path` kernel limit.
 */
export function makeTmpDir(t, prefix = 'dshb-') {
  const base = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir()
  const dir = fs.mkdtempSync(path.join(base, prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

export function fakeDsh({
  workspaces = [
    { id: 'ws-1', name: 'Workspace 1', path: '/workspace/one' },
    { id: 'ws-2', name: 'Workspace 2', path: '/workspace/two' },
  ],
} = {}) {
  const workspaceIds = workspaces.map(w => (typeof w === 'string' ? w : w.id))
  const workspaceObjs = workspaces.map(w => (typeof w === 'string' ? { id: w, name: w, path: null } : w))

  const sessions = new Map()
  const calls = []
  const agentDeliveries = []
  const peers = []
  const invalidations = []
  const presetCalls = []
  const timeline = []
  const routes = new Map()
  const archivedSessionIds = []
  const hostEvents = new EventEmitter()
  const sessionEvents = new EventEmitter()
  hostEvents.setMaxListeners(0)
  sessionEvents.setMaxListeners(0)

  let policy = null
  const registeredProjections = new Map() // key -> spec

  const presets = {
    defaultPreset: 'workspace-write',
    fail: '',
    mismatch: false,
    specs: {
      'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    },
  }

  const permissionPresets = {
    get defaultPreset() { return presets.defaultPreset },
    resolve(name) {
      const spec = presets.specs[name]
      if (!spec) throw new Error(`permission: unknown preset "${name}"`)
      return spec
    },
    setPreset({ sessionId, preset }) {
      presetCalls.push({ sessionId, preset })
      timeline.push(`setPreset:${preset}`)
      if (presets.fail) throw remoteErr(presets.fail)
      const s = sessions.get(sessionId)
      if (!s || !s.active) throw remoteErr('gateway/bad-request')
      permissionPresets.resolve(preset)
      s.preset = preset
      return { currentValue: presets.mismatch ? 'custom' : preset }
    },
  }

  const behavior = {
    turnMs: 15,
    stepMs: 5,
    holdNextStep: false,
    reply: (text, steered = []) => (
      steered.length > 0
        ? `answer to: ${text} [steered: ${steered.join('; ')}]`
        : `answer to: ${text}`
    ),
    finalBlocks: null,
    inputRequired: false,
    hang: false,
    cancelDelayMs: 0,
    ignoreCancel: false,
    failCreate: '',
    failPrompt: '',
    resolveAgentError: null,
  }

  const remoteAccess = {
    registerPolicy(kind, p) {
      if (policy && policy.kind === kind) throw new Error(`a policy for ${kind} is already registered`)
      policy = { kind, ...p }
      return () => {
        if (policy?.kind === kind) policy = null
      }
    },
    invalidate(principal) {
      invalidations.push(principal)
    },
  }

  const connection = {
    createPeer({ principal, interactions }) {
      const peer = {
        id: `peer-${peers.length + 1}`,
        principal,
        interactions,
        disposed: false,
        dispose() {
          this.disposed = true
          return Promise.resolve()
        },
      }
      peers.push(peer)
      return peer
    },
    fetch: {
      register(route) {
        routes.set(route.path, route)
        return () => { routes.delete(route.path) }
      },
    },
  }

  const sessionProjections = {
    async register(spec) {
      registeredProjections.set(spec.key, spec)
      for (const s of sessions.values()) {
        if (!(spec.key in s.projections)) {
          s.projections[spec.key] = spec.init()
        }
      }
      return () => { registeredProjections.delete(spec.key) }
    },
  }

  const workspaceRegistry = {
    archivedSessionIds,
  }

  const llm = {
    models: ['deepseek/deepseek-reasoner', 'hf-claude/org/claude'],
    async isModelInCatalog(provider, model) { return llm.models.includes(`${provider}/${model}`) },
    async resolveCallConfig(config) {
      if (config.reasoningEffort === 'unsupported') throw new Error('unsupported reasoning effort')
      return config
    },
  }

  const workspaceController = {
    async list() {
      return { items: workspaceObjs.map(w => ({ workspaceId: w.id, name: w.name, path: w.path })) }
    },
  }

  const sessionController = {
    async list() {
      return {
        items: [...sessions.values()].map(s => ({
          sessionId: s.id,
          workspaceId: s.workspaceId,
          cwd: s.cwd,
          origin: s.origin,
          parentSessionId: s.parentSessionId,
          blank: s.log.length <= 1,
          running: s.running,
          updatedAt: s.updatedAt,
          projections: { values: { ...s.projections } },
        })),
      }
    },
    async projections({ sessionId }) {
      const s = sessions.get(sessionId)
      if (!s) throw remoteErr('session/not-found')
      return { values: { ...s.projections } }
    },
    async resolveAgent(sessionId) {
      if (behavior.resolveAgentError) {
        return { error: behavior.resolveAgentError }
      }
      const s = sessions.get(sessionId)
      if (!s) {
        return { error: Object.assign(new Error(`session "${sessionId}" not found`), { code: 'session/not-found' }) }
      }
      if (s.origin === 'subagent') {
        return {
          error: Object.assign(
            new Error(`session "${sessionId}" is owned by subagent routing`),
            { code: 'session/agent-busy' },
          ),
        }
      }
      return { agent: s.agent }
    },
  }

  function resourcesOf(method, request) {
    if (method !== 'create') return [{ kind: 'session', id: request.sessionId }]
    return [
      ...(request.workspaceId ? [{ kind: 'workspace', id: request.workspaceId }] : []),
      ...(request.sessionId ? [{ kind: 'session', id: request.sessionId }] : []),
    ]
  }

  function decide(peer, action, resources) {
    if (!peer || peer.disposed) throw remoteErr('gateway/peer-disposed')
    if (peer.principal?.kind === 'owner') return
    if (!policy || policy.kind !== peer.principal?.kind || !resources.length) throw remoteErr('remote-access/denied')
    const bindings = policy.bindings(peer.principal)
    for (const r of resources) {
      const ok = bindings.some(
        b => b.resource.kind === r.kind
          && b.resource.id === r.id
          && b.role.resource === r.kind
          && b.role.actions.includes(action),
      )
      if (!ok) throw remoteErr('remote-access/denied')
    }
  }

  function seedSession(id, { workspaceId = 'ws-1', cwd = null, title = null, origin = 'user', parentSessionId = undefined } = {}) {
    const ws = workspaceObjs.find(w => w.id === workspaceId)
    const projections = {
      ...(title ? { title } : {}),
      modelSelection: { next: { provider: 'deepseek', model: 'deepseek-reasoner' } },
      contextPressure: { projectedTokens: 4200, contextWindow: 128000 },
    }
    for (const [key, spec] of registeredProjections.entries()) {
      projections[key] = spec.init()
    }
    const s = {
      id,
      workspaceId,
      cwd: cwd ?? ws?.path ?? null,
      origin,
      parentSessionId,
      active: true,
      running: false,
      nextStep: [],
      nextTurn: [],
      pendingInput: [],
      log: [{ type: 'session/start' }],
      requests: new Set(),
      turn: null,
      timer: null,
      stepTimer: null,
      updatedAt: Date.now(),
      projections,
      agent: null,
    }

    function admitAgentMessage(methodName, message, target, wakeup) {
      if (
        !message
        || typeof message !== 'object'
        || !Object.isFrozen(message)
        || !Array.isArray(message.content)
        || !Object.isFrozen(message.content)
        || message.content.some(b => !Object.isFrozen(b))
        || !message.source
        || !Object.isFrozen(message.source)
        || message.role !== 'user'
        || typeof message.id !== 'string'
      ) {
        throw new Error('Agent inbox requires a deeply frozen UserMessage')
      }
      agentDeliveries.push({ sessionId: s.id, method: methodName, message })
      timeline.push(`agent:${methodName}`)
      s.presetAtPrompt = s.preset ?? null
      const bodyText = message.source?.kind === 'agent-message' && message.content.length >= 2
        ? message.content.slice(1).map(p => p.text ?? '').join('')
        : message.content.map(p => p.text ?? '').join('')
      const entry = {
        id: message.id,
        mode: methodName === 'followup' ? 'queue' : methodName,
        wakeup,
        text: bodyText,
        message,
      }
      if (target === 'next-step') {
        s.nextStep.push(entry)
        changed(s)
        if (s.running) scheduleMidTurnStep(s)
        else if (wakeup) schedule(s)
      } else {
        s.nextTurn.push(entry)
        changed(s)
        if (wakeup) schedule(s)
      }
    }

    s.agent = {
      id: s.id,
      model: {
        select(selection) {
          timeline.push(`model:${selection.provider}/${selection.model}${selection.reasoningEffort ? ':' + selection.reasoningEffort : ''}`)
          s.projections.modelSelection = { next: { ...selection } }
        },
      },
      steer(message) {
        admitAgentMessage('steer', message, 'next-step', true)
      },
      inject(message) {
        admitAgentMessage('inject', message, 'next-step', false)
      },
      followup(message) {
        admitAgentMessage('followup', message, 'next-turn', true)
      },
    }
    sessions.set(id, s)
    return s
  }

  function foldSessionEvent(sessionId, event) {
    const s = need(sessionId)
    for (const [key, spec] of registeredProjections.entries()) {
      const prev = s.projections[key] ?? spec.init()
      const next = spec.apply(prev, event)
      spec.stateSchema?.parse?.(next)
      s.projections[key] = next
    }
    s.updatedAt = Date.now()
    sessionEvents.emit(s.id)
  }

  const need = (id) => {
    const s = sessions.get(id)
    if (!s) throw remoteErr('session/not-found')
    return s
  }
  const changed = s => sessionEvents.emit(s.id)

  function stateOf(s) {
    const queueItems = s.active
      ? [
        ...s.nextStep.map(q => ({
          id: q.id,
          placement: 'steering',
          ...(q.rpcId ? { rpcId: q.rpcId } : {}),
          content: [],
        })),
        ...s.nextTurn.map(q => ({
          id: q.id,
          placement: 'queued',
          ...(q.rpcId ? { rpcId: q.rpcId } : {}),
          content: [],
        })),
      ]
      : null
    return {
      cursor: s.log.length - 1,
      active: s.active,
      running: s.running,
      queue: queueItems,
      pendingInput: [...s.pendingInput],
    }
  }

  function consumeMidTurnSteering(s) {
    if (!s.running || !s.turn || !s.active || behavior.holdNextStep) return
    if (s.nextStep.length === 0) return
    while (s.nextStep.length > 0) {
      const item = s.nextStep.shift()
      s.turn.steered.push(item.text)
      s.log.push({ type: 'user/message', rpcId: item.rpcId, mode: 'steer', midTurn: true })
    }
    s.updatedAt = Date.now()
    changed(s)
  }

  function scheduleMidTurnStep(s) {
    if (!s.running || behavior.holdNextStep || s.stepTimer) return
    s.stepTimer = setTimeout(() => {
      s.stepTimer = null
      consumeMidTurnSteering(s)
    }, behavior.stepMs)
  }

  function hasWakingWork(s) {
    return s.nextStep.some(q => q.wakeup !== false) || s.nextTurn.some(q => q.wakeup !== false)
  }

  function schedule(s) {
    if (!s.running && hasWakingWork(s) && s.active) {
      setTimeout(() => runNext(s), 0)
    }
  }

  function runNext(s) {
    if (s.running || !hasWakingWork(s) || !s.active) return
    const item = s.nextStep.length ? s.nextStep.shift() : s.nextTurn.shift()
    s.running = true
    s.turn = { ...item, steered: [] }
    s.updatedAt = Date.now()
    s.log.push({ type: 'user/message', rpcId: item.rpcId, mode: item.mode })
    hostEvents.emit('api-session/status', s.id, true)
    changed(s)
    if (s.nextStep.length > 0) scheduleMidTurnStep(s)
    if (behavior.inputRequired) {
      s.pendingInput = ['approval']
      hostEvents.emit('api-session/waiting', s.id, { pendingInput: ['approval'] })
      changed(s)
      return
    }
    if (behavior.hang) return
    s.timer = setTimeout(() => endTurn(s, true), behavior.turnMs)
  }

  function endTurn(s, answered) {
    if (!s.running) return
    clearTimeout(s.timer)
    clearTimeout(s.stepTimer)
    s.stepTimer = null
    // Drain any remaining nextStep messages accepted before turn boundary closes.
    if (answered && !behavior.holdNextStep && s.nextStep.length > 0) {
      consumeMidTurnSteering(s)
    }
    const replyText = behavior.reply(s.turn.text, s.turn.steered)
    if (answered) {
      s.log.push({
        type: 'assistant/message',
        data: {
          turn: 0,
          step: 0,
          message: { role: 'assistant', content: behavior.finalBlocks ?? [{ type: 'text', text: replyText }] },
          stream: false,
        },
      })
      s.projections.turnOutline = [...(s.projections.turnOutline ?? []), { prompt: s.turn.text, response: replyText }]
    }
    foldSessionEvent(s.id, { type: 'turn/end', data: {} })
    s.running = false
    s.pendingInput = []
    s.turn = null
    s.updatedAt = Date.now()
    hostEvents.emit('api-session/status', s.id, false)
    changed(s)
    schedule(s)
  }

  function outputOf(s, request) {
    const records = []
    const max = request.maxMessages ?? 50
    for (let i = s.log.length - 1; i > (request.afterSeq ?? -1); i--) {
      const e = s.log[i]
      if (e.type !== 'assistant/message') continue
      if (records.length === max) return { records, truncated: true }
      records.push({ type: 'event', event: { type: 'assistant/message', seq: i, time: 0, data: e.data } })
    }
    return { records, truncated: false }
  }

  function waitOn(s, request, signal) {
    return new Promise((resolve, reject) => {
      let done = false
      const cleanup = () => {
        done = true
        clearTimeout(timer)
        sessionEvents.off(s.id, evaluate)
        signal?.removeEventListener('abort', onAbort)
      }
      const finish = (reason) => {
        if (done) return
        cleanup()
        resolve({ reason, state: stateOf(s), output: outputOf(s, request) })
      }
      const onAbort = () => {
        if (done) return
        cleanup()
        reject(remoteErr('gateway/cancelled'))
      }
      function evaluate() {
        if (s.pendingInput.length) return finish('input-required')
        if (!s.active || (!s.running && !hasWakingWork(s))) return finish('idle')
      }
      const timer = setTimeout(() => finish('timeout'), request.timeoutMs)
      sessionEvents.on(s.id, evaluate)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) return onAbort()
      evaluate()
    })
  }

  async function invoke({ namespace, method, args, peer, signal }) {
    calls.push({
      namespace,
      method,
      request: args?.request,
      principal: peer?.principal,
      interactions: peer?.interactions,
      peer,
    })
    timeline.push(method)
    if (namespace !== 'session') throw new Error(`unexpected namespace ${namespace}`)
    if (!args || Object.keys(args).join(',') !== 'request') throw new Error('args must be exactly { request }')
    if (!['create', 'prompt', 'state', 'wait', 'cancel'].includes(method)) {
      throw new Error(`unexpected method session/${method}`)
    }
    const request = args.request
    decide(peer, `session/${method}`, resourcesOf(method, request))

    switch (method) {
      case 'create': {
        if (behavior.failCreate) throw remoteErr(behavior.failCreate)
        if (!workspaceIds.includes(request.workspaceId)) throw remoteErr('workspace/not-found')
        const existing = sessions.get(request.sessionId)
        if (existing && existing.log.some(e => e.type === 'user/message')) {
          const minted = `session-minted-${sessions.size + 1}`
          seedSession(minted, { workspaceId: request.workspaceId })
          return { sessionId: minted }
        }
        if (!existing) seedSession(request.sessionId, { workspaceId: request.workspaceId })
        return { sessionId: request.sessionId }
      }
      case 'prompt': {
        if (behavior.failPrompt) throw remoteErr(behavior.failPrompt)
        const s = need(request.sessionId)
        if (
          (request.mode !== 'queue' && request.mode !== 'steer')
          || !Array.isArray(request.content)
          || request.content.some(p => p.type !== 'text')
        ) {
          throw remoteErr('gateway/bad-request')
        }
        if (s.requests.has(request.requestId)) return { accepted: true }
        s.requests.add(request.requestId)
        s.presetAtPrompt = s.preset ?? null
        const entry = {
          id: `m${s.log.length}-${s.nextStep.length + s.nextTurn.length}`,
          rpcId: request.requestId,
          mode: request.mode,
          wakeup: true,
          text: request.content.map(p => p.text).join(''),
        }
        if (request.mode === 'steer') {
          s.nextStep.push(entry)
          changed(s)
          if (s.running) scheduleMidTurnStep(s)
          else schedule(s)
        } else {
          s.nextTurn.push(entry)
          changed(s)
          schedule(s)
        }
        return { accepted: true }
      }
      case 'state':
        return stateOf(need(request.sessionId))
      case 'wait': {
        const s = need(request.sessionId)
        if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs <= 0 || request.timeoutMs > 60000) {
          throw remoteErr('gateway/bad-request')
        }
        return waitOn(s, request, signal)
      }
      case 'cancel': {
        const s = sessions.get(request.sessionId)
        if (!s || !s.active) throw remoteErr('session/not-found')
        if (s.running && !behavior.ignoreCancel) {
          const stop = () => endTurn(s, false)
          if (behavior.cancelDelayMs) setTimeout(stop, behavior.cancelDelayMs)
          else stop()
        }
        return { accepted: true }
      }
    }
  }

  return {
    typertGateway: { invoke },
    connection,
    remoteAccess,
    permissionPresets,
    sessionController,
    sessionProjections,
    workspaceController,
    workspaceRegistry,
    llm,
    archivedSessionIds,
    presets,
    presetCalls,
    timeline,
    sessions,
    calls,
    agentDeliveries,
    peers,
    invalidations,
    routes,
    behavior,
    hostEvents,
    get policy() { return policy },
    seedSession,
    foldSessionEvent,
    emitError(sessionId, message) {
      hostEvents.emit('api-session/error', sessionId, message)
    },
    answerInput(sessionId) {
      const s = need(sessionId)
      s.pendingInput = []
      changed(s)
      s.timer = setTimeout(() => endTurn(s, true), behavior.turnMs)
    },
    endTurn(sessionId, answered = true) {
      endTurn(need(sessionId), answered)
    },
  }
}

/**
 * Cordis-style test context enforcing `inject` / `ctx.get` access discipline.
 */
export function fakeCordisCtx(dsh, { omit = [] } = {}) {
  const services = {
    typertGateway: dsh.typertGateway,
    connection: dsh.connection,
    remoteAccess: dsh.remoteAccess,
    permissionPresets: dsh.permissionPresets,
    sessionController: dsh.sessionController,
    sessionProjections: dsh.sessionProjections,
    workspaceController: dsh.workspaceController,
    workspaceRegistry: dsh.workspaceRegistry,
    llm: dsh.llm,
  }
  for (const key of omit) delete services[key]

  const effects = []
  const ctx = {
    effects,
    get(key) {
      return services[key]
    },
    on(eventName, listener) {
      dsh.hostEvents.on(eventName, listener)
      return () => dsh.hostEvents.off(eventName, listener)
    },
    effect(fn) {
      const dispose = fn()
      effects.push(dispose)
      return dispose
    },
    inject(deps, callback) {
      if (deps.every(d => services[d] !== undefined)) {
        const sub = Object.create(
          ctx,
          Object.fromEntries(deps.map(d => [d, { value: services[d], enumerable: true }])),
        )
        callback(sub)
      }
    },
    dispose() {
      for (const d of effects.splice(0).reverse()) {
        if (typeof d === 'function') d()
      }
    },
  }

  for (const key of Object.keys(services)) {
    Object.defineProperty(ctx, key, {
      get() {
        throw new Error(`cannot get property "${key}" without inject`)
      },
    })
  }

  return ctx
}

export async function getSettingsState(dsh) {
  const route = dsh.routes.get('/api/dsh-bridge.state')
  if (!route) throw new Error('/api/dsh-bridge.state route not registered')
  const res = await route.fetch(new Request('http://127.0.0.1/api/dsh-bridge.state'))
  return { status: res.status, body: await res.json() }
}

export async function postSettingsAction(dsh, payload, contentType = 'application/json') {
  const route = dsh.routes.get('/api/dsh-bridge.action')
  if (!route) throw new Error('/api/dsh-bridge.action route not registered')
  const res = await route.fetch(new Request('http://127.0.0.1/api/dsh-bridge.action', {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  }))
  return { status: res.status, body: await res.json() }
}
