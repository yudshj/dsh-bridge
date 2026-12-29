/**
 * `@local/dsh-bridge` — Sanctioned DSH Cordis Host Plugin Entrypoint.
 *
 * Responsibilities:
 * 1. Probe DSH Host capabilities (`typertGateway`, `connection`, `remoteAccess` required
 *    for session control; `permissionPresets`, `sessionController`, `sessionProjections`,
 *    `workspaceController` optional enrichments) and publish `<stateDir>/status.json` (`0600`).
 * 2. Register owner-only Settings UI endpoints `/api/dsh-bridge.state` & `/api/dsh-bridge.action`
 *    via `ctx.connection.fetch.register` so operators can toggle `enabled`, `allowAllSessions`, `allowCreateSession`,
 *    `maxCreatePreset`, allowlists, and token rotation live in DSH Settings.
 * 3. Enforce sanctioned RBAC via `ctx.remoteAccess.registerPolicy('external-leader', ...)`:
 *    - One non-owner Peer per external client (`interactions: 'none'`).
 *    - Only `session/prompt`, `session/state`, `session/wait`, `session/cancel` on allowlisted sessions.
 *    - `session/create` granted ONLY while `allowCreateSession === true`, invalidated immediately when toggled OFF.
 *    - Never calls `session/selectModel` (it also changes the owner's default model) or `commands/execute`; never falls back to owner.
 * 4. Manage the private Unix domain socket server (`<stateDir>/bridge.sock`, `0600`) with Bearer auth,
 *    hosting both session-control RPCs and the Full-Duplex Bidirectional Message Bus (`lib/duplex.js`).
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBridgeServer } from './lib/bridge-server.js'
import {
  ALLOWED_PRESETS,
  DEFAULT_PROMPT_MODE,
  PROMPT_MODES,
  REQUEST_ID_RE,
  SESSION_ID_RE,
  WORKSPACE_ID_RE,
  cwdWithin,
  defaultStateDir,
  emptySettings,
  ensureToken,
  expandHome,
  isAllowedPreset,
  isPromptMode,
  isUserPromptMode,
  loadCreatedSessions,
  loadSettings,
  mergeConfig,
  normalizePathValue,
  normalizeSenderId,
  normalizeSessionId,
  normalizeWorkspaceEntry,
  parseModelSpec,
  readToken,
  resolveConfig,
  rotateToken,
  saveCreatedSessions,
  saveSettings,
  socketPathOf,
  strictestPreset,
  tokenPathOf,
  writeStatusFile,
} from './lib/config.js'
import {
  CLAIM_ROLE,
  CREATE_ROLE,
  SESSION_ROLE,
  applyWaiting,
  bridgeError,
  createDshAdapter,
  extractWaitOutput,
} from './lib/dsh-adapter.js'
import {
  MAX_AWAIT_REPLY_MS,
  MIN_AWAIT_REPLY_MS,
  createDuplexBus,
  validateChannelName,
  validatePeerName,
  validateToTarget,
} from './lib/duplex.js'

export const name = 'dsh-bridge'
// Empty static `inject` so the plugin still loads, registers Settings diagnostics,
// and writes `<stateDir>/status.json` even on older DSH Desktop builds missing
// `remoteAccess` or `sessionController`. Capabilities are probed & bound dynamically.
export const inject = []
export const REQUIRED_CAPABILITIES = Object.freeze(['typertGateway', 'connection', 'remoteAccess'])
export const OPTIONAL_CAPABILITIES = Object.freeze([
  'permissionPresets',
  'sessionController',
  'sessionProjections',
  'workspaceController',
  'workspaceRegistry',
  'llm',
])
export const WAITING_PROJECTION_KEY = 'dshBridgeWaiting'

let Schema
try {
  Schema = (await import('@deepseek-ai/schemastery')).default
} catch {
  Schema = undefined
}

export const Config = Schema && Schema.object({
  enabled: Schema.boolean().default(false)
    .description('Enable the local Unix-socket External Leader Bridge (overridable live in Settings).'),
  allowAllSessions: Schema.boolean().default(false)
    .description('Allow access to all current and future top-level DSH sessions. Creation still requires an allowed workspace.'),
  allowCreateSession: Schema.boolean().default(false)
    .description('Allow external leaders to create new sessions in allowlisted workspaces (OFF by default).'),
  allowSessions: Schema.array(Schema.string()).default([])
    .description('Static allowlist of DSH session IDs (session-...).'),
  allowWorkspaces: Schema.array(Schema.string()).default([])
    .description('Static allowlist of DSH workspace IDs or absolute workspace directory paths.'),
  maxCreatePreset: Schema.union([...ALLOWED_PRESETS])
    .description('Optional hard limit for new sessions. When omitted, Settings starts at workspace-write and can opt into Full Access.'),
  stateDir: Schema.string().default('~/.local/state/dsh-bridge')
    .description('Private directory (0700) for bridge.sock, token, settings.json, channels/, and status.json.'),
})

const PACKAGE_DIR = path.dirname(fileURLToPath(import.meta.url))
const MCP_SERVER_PATH = path.join(PACKAGE_DIR, 'mcp', 'server.mjs')
const CLI_PATH = path.join(PACKAGE_DIR, 'bin', 'dsh-bridge.mjs')
let VERSION = '0.1.0'
try {
  VERSION = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8')).version ?? VERSION
} catch {}

const jsonResponse = (value, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })

function resolvePromptMode(rawMode, fieldName = 'mode') {
  if (rawMode === undefined || rawMode === null) return DEFAULT_PROMPT_MODE
  if (typeof rawMode === 'string' && isPromptMode(rawMode)) return rawMode
  throw bridgeError('INVALID_PROMPT_MODE', `"${fieldName}" must be one of ${PROMPT_MODES.join(', ')}`, 400)
}

function resolveAsUserFlag(rawAsUser) {
  if (rawAsUser === undefined || rawAsUser === null) return false
  if (typeof rawAsUser === 'boolean') return rawAsUser
  throw bridgeError('INVALID_REQUEST', '"asUser" must be true or false', 400)
}

function probeService(ctx, key) {
  if (typeof ctx?.get === 'function') {
    try {
      const v = ctx.get(key)
      if (v !== undefined) return v
    } catch {}
  }
  if (typeof ctx?.inject !== 'function') {
    try {
      return ctx?.[key]
    } catch {
      return undefined
    }
  }
  return undefined
}

export function apply(ctx, rawConfig) {
  const log = (...args) => console.log('[dsh-bridge]', ...args)

  let staticConfig
  try {
    staticConfig = resolveConfig(rawConfig ?? {})
  } catch (err) {
    const fallbackDir = typeof rawConfig?.stateDir === 'string' && rawConfig.stateDir.trim()
      ? path.resolve(expandHome(rawConfig.stateDir.trim()))
      : defaultStateDir()
    writeStatusFile(fallbackDir, {
      version: VERSION,
      enabled: false,
      active: false,
      listening: false,
      error: String(err?.message ?? err),
    })
    throw err
  }

  let settings
  let settingsLoadError = null
  try {
    settings = loadSettings(staticConfig.stateDir)
  } catch (err) {
    settings = emptySettings()
    settingsLoadError = String(err?.message ?? err)
  }

  const state = {
    disposed: false,
    staticConfig,
    settings,
    settingsLoadError,
    effective: settingsLoadError
      ? { ...mergeConfig(staticConfig, emptySettings()), enabled: false, allowAllSessions: false, allowCreateSession: false }
      : mergeConfig(staticConfig, settings),
    services: {
      typertGateway: probeService(ctx, 'typertGateway'),
      connection: probeService(ctx, 'connection'),
      remoteAccess: probeService(ctx, 'remoteAccess'),
      permissionPresets: probeService(ctx, 'permissionPresets'),
      sessionController: probeService(ctx, 'sessionController'),
      sessionProjections: probeService(ctx, 'sessionProjections'),
      workspaceController: probeService(ctx, 'workspaceController'),
      workspaceRegistry: probeService(ctx, 'workspaceRegistry'),
      llm: probeService(ctx, 'llm'),
    },
    adapter: null,
    unregisterPolicy: null,
    duplexBus: null,
    bridgeServer: null,
    routesRegistered: false,
    projectionRegistered: false,
    activeToken: '',
    tokenUpdatedAt: null,
    lastRuntimeError: settingsLoadError,
    createdSessions: loadCreatedSessions(staticConfig.stateDir),
    inFlightClaims: new Map(),      // claimId -> { client, workspaceId, sessionId }
    sessionErrors: new Map(),       // sessionId -> { message, at }
    sessionLifecycle: new Map(),    // sessionId -> 'running' | 'idle' | 'waiting_input' | 'error'
    directory: {
      refreshedAt: 0,
      sessions: new Map(),          // sessionId -> normalized session summary
      workspaces: new Map(),        // workspaceId -> { id, path, name }
      pathToWorkspaceId: new Map(),
    },
  }

  const lifetime = new AbortController()

  function registerEffect(fn, label) {
    if (typeof ctx?.effect === 'function') {
      return ctx.effect(fn, label)
    }
    return fn()
  }

  registerEffect(() => () => {
    state.disposed = true
    lifetime.abort()
    teardownRuntime('plugin disposed')
  }, 'dsh-bridge: lifetime')

  function matchesAllowedWorkspace(info, effective = state.effective) {
    if (!info) return false
    const wsId = typeof info.workspaceId === 'string' ? info.workspaceId : ''
    const cwd = typeof info.cwd === 'string' ? info.cwd : ''
    for (const entry of effective.workspaceEntries) {
      if (entry.kind === 'id') {
        if (wsId && wsId === entry.value) return true
        const knownWs = state.directory.workspaces.get(entry.value)
        if (!wsId && knownWs?.path && cwd && cwdWithin(cwd, knownWs.path)) return true
      } else if (entry.kind === 'path') {
        if (cwd && cwdWithin(cwd, entry.value)) return true
        const mappedId = state.directory.pathToWorkspaceId.get(entry.value)
        if (wsId && mappedId && wsId === mappedId) return true
      }
    }
    return false
  }

  function allowedWorkspaceIdsSync(effective = state.effective) {
    const ids = new Set()
    for (const entry of effective.workspaceEntries) {
      if (entry.kind === 'id') {
        ids.add(entry.value)
      } else {
        const mapped = state.directory.pathToWorkspaceId.get(entry.value)
        if (mapped) ids.add(mapped)
      }
    }
    return ids
  }

  function isTopLevel(session) {
    return session.origin !== 'subagent' && session.parentSessionId == null
  }

  function sessionAllowReason(sessionId, effective = state.effective) {
    if (effective.allowSessionsSet.has(sessionId)) return 'allowSessions'
    const live = state.directory.sessions.get(sessionId)
    if (effective.allowAllSessions && live && isTopLevel(live)) return 'allowAllSessions'
    if (live && matchesAllowedWorkspace(live, effective)) return 'allowWorkspaces'
    const created = state.createdSessions.get(sessionId)
    if (created && matchesAllowedWorkspace({ workspaceId: created.workspaceId, cwd: created.cwd }, effective)) {
      return 'createdSession'
    }
    return null
  }

  /**
   * Auto-emit compact duplex lifecycle event (`session_idle`, `session_waiting_input`, `session_error`)
   * onto channel `"events"` (and `<sessionId>` if subscribed) for allowlisted sessions only.
   */
  function emitAllowlistedLifecycle(sessionId, eventName, detail = null) {
    if (state.disposed || !state.effective.enabled || !state.duplexBus) return
    if (typeof sessionId !== 'string') return

    const tryEmit = () => {
      if (state.disposed || !state.effective.enabled || !state.duplexBus) return false
      if (!sessionAllowReason(sessionId)) return false
      const prev = state.sessionLifecycle.get(sessionId)
      if (eventName !== 'session_error' && prev === eventName) return true
      state.sessionLifecycle.set(sessionId, eventName)
      try {
        state.duplexBus.emitSessionEvent({ sessionId, event: eventName, detail })
      } catch {}
      return true
    }

    if (tryEmit()) return
    // Discover sessions started since the last directory refresh.
    void refreshDirectory({ force: true }).then(() => { tryEmit() }).catch(() => {})
  }

  // Subscribe to DSH Host session lifecycle events when Cordis event emitter `ctx.on` is present.
  if (typeof ctx?.on === 'function') {
    try {
      const offErr = ctx.on('api-session/error', (sessionId, message) => {
        if (typeof sessionId === 'string') {
          const clean = String(message ?? '').slice(0, 300)
          state.sessionErrors.set(sessionId, { message: clean, at: Date.now() })
          emitAllowlistedLifecycle(sessionId, 'session_error', { error: clean })
        }
      })
      if (typeof offErr === 'function') registerEffect(() => offErr, 'dsh-bridge: api-session/error')

      const offStatus = ctx.on('api-session/status', (sessionId, running) => {
        if (typeof sessionId !== 'string') return
        if (running) {
          state.sessionErrors.delete(sessionId)
          state.sessionLifecycle.set(sessionId, 'running')
        } else {
          emitAllowlistedLifecycle(sessionId, 'session_idle', { running: false })
        }
      })
      if (typeof offStatus === 'function') registerEffect(() => offStatus, 'dsh-bridge: api-session/status')

      const offWait = ctx.on('api-session/waiting', (sessionId, detail) => {
        if (typeof sessionId === 'string') {
          emitAllowlistedLifecycle(
            sessionId,
            'session_waiting_input',
            detail && typeof detail === 'object' ? detail : { waitingForUser: true },
          )
        }
      })
      if (typeof offWait === 'function') registerEffect(() => offWait, 'dsh-bridge: api-session/waiting')
    } catch {}
  }

  function capabilityReport() {
    const tg = state.services.typertGateway
    const conn = state.services.connection
    const ra = state.services.remoteAccess
    const pp = state.services.permissionPresets
    const sc = state.services.sessionController
    const sp = state.services.sessionProjections
    const wc = state.services.workspaceController
    const wr = state.services.workspaceRegistry
    let defaultPreset = null
    try {
      defaultPreset = typeof pp?.defaultPreset === 'string' ? pp.defaultPreset : null
    } catch {
      defaultPreset = null
    }
    const hasTypert = typeof tg?.invoke === 'function'
    const hasConnection = typeof conn?.createPeer === 'function'
    const hasRemoteAccess = typeof ra?.registerPolicy === 'function'
    const missingRequired = []
    if (!hasTypert) missingRequired.push('typertGateway')
    if (!hasConnection) missingRequired.push('connection')
    if (!hasRemoteAccess) missingRequired.push('remoteAccess')

    return {
      ready: missingRequired.length === 0,
      missingRequired,
      required: {
        typertGateway: hasTypert,
        connection: hasConnection,
        remoteAccess: hasRemoteAccess,
      },
      optional: {
        settingsRoutes: typeof conn?.fetch?.register === 'function',
        permissionPresets: Boolean(pp),
        permissionSetPreset: typeof pp?.setPreset === 'function',
        defaultPreset,
        sessionController: typeof sc?.list === 'function',
        resolveAgent: typeof sc?.resolveAgent === 'function',
        sessionProjections: typeof sp?.register === 'function',
        workspaceController: typeof wc?.list === 'function',
        workspaceRegistry: Array.isArray(wr?.archivedSessionIds),
      },
    }
  }

  function computeBindings(principal) {
    if (!state.effective.enabled || state.settingsLoadError) return []
    const bindings = []
    const allowedIds = new Set(state.effective.allowSessions)
    for (const sid of state.directory.sessions.keys()) {
      if (sessionAllowReason(sid)) allowedIds.add(sid)
    }
    for (const [sid, info] of state.createdSessions.entries()) {
      if (matchesAllowedWorkspace({ workspaceId: info.workspaceId, cwd: info.cwd })) {
        allowedIds.add(sid)
      }
    }
    for (const sid of allowedIds) {
      bindings.push({ role: SESSION_ROLE, resource: { kind: 'session', id: sid } })
    }
    if (state.effective.allowCreateSession) {
      for (const wsId of allowedWorkspaceIdsSync()) {
        bindings.push({ role: CREATE_ROLE, resource: { kind: 'workspace', id: wsId } })
      }
      for (const claim of state.inFlightClaims.values()) {
        if (claim.client === principal.client) {
          bindings.push({ role: CLAIM_ROLE, resource: { kind: 'session', id: claim.sessionId } })
        }
      }
    }
    return bindings
  }

  function normalizeControllerSession(item) {
    const v = item?.projections?.values ?? {}
    const w = v[WAITING_PROJECTION_KEY]
    const pendingAsks = Array.isArray(w?.asks) ? w.asks : []
    const pendingApprovals = Array.isArray(w?.approvals) ? w.approvals : []
    const activeQuestions = Array.isArray(v.userQuestions?.active) ? v.userQuestions.active : []
    const running = item?.running === true
    const blocking = running && (pendingAsks.length > 0 || pendingApprovals.length > 0)
    const timed = activeQuestions.length > 0
    const cp = v.contextPressure ?? {}
    const modelObj = v.modelSelection?.next ?? v.modelSelection?.lastUsed ?? null
    const model = modelObj && modelObj.provider && modelObj.model
      ? `${modelObj.provider}/${modelObj.model}${modelObj.reasoningEffort ? ':' + modelObj.reasoningEffort : ''}`
      : null
    return {
      sessionId: item.sessionId,
      workspaceId: typeof item.workspaceId === 'string' ? item.workspaceId : null,
      title: typeof v.title === 'string' ? v.title : null,
      cwd: typeof item.cwd === 'string' ? item.cwd : null,
      origin: typeof item.origin === 'string' ? item.origin : null,
      parentSessionId: item.parentSessionId ?? null,
      blank: item.blank === true,
      running,
      waitingForUser: blocking || timed,
      pendingAsks,
      pendingApprovals,
      activeQuestions,
      lastError: state.sessionErrors.get(item.sessionId)?.message ?? null,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : null,
      context: {
        used: cp.projectedTokens ?? cp.pressureTokens ?? null,
        window: cp.contextWindow ?? null,
      },
      model,
    }
  }

  async function refreshDirectory({ force = false, signal } = {}) {
    if (!force && Date.now() - state.directory.refreshedAt < 500) return
    const wc = state.services.workspaceController
    const wr = state.services.workspaceRegistry
    const sc = state.services.sessionController
    let changed = false
    const workspaceBySession = new Map()

    // Desktop exposes registry entities instead of workspaceController.list.
    if (typeof wc?.list === 'function' || typeof wr?.list === 'function') {
      try {
        const res = typeof wc?.list === 'function' ? await wc.list({}, signal) : wr.list()
        const items = Array.isArray(res?.items) ? res.items : (Array.isArray(res) ? res : [])
        const nextWs = new Map()
        const nextPathMap = new Map()
        for (const w of items) {
          const id = w?.workspaceId ?? w?.id
          if (typeof id === 'string' && WORKSPACE_ID_RE.test(id)) {
            const rawPath = w.path ?? w.cwd ?? w.rootPath
              ?? (w.defaultEnvironmentId && wr?.environments?.mainDirectory?.(w.defaultEnvironmentId))
            const normPath = typeof rawPath === 'string' && path.isAbsolute(rawPath) ? normalizePathValue(rawPath) : null
            const name = w.name ?? w.title
            nextWs.set(id, { id, path: normPath, name: typeof name === 'string' ? name : null })
            if (Array.isArray(w.sessionIds)) {
              for (const sid of w.sessionIds) workspaceBySession.set(sid, id)
            }
            if (normPath) nextPathMap.set(normPath, id)
          }
        }
        state.directory.workspaces = nextWs
        state.directory.pathToWorkspaceId = nextPathMap
      } catch {}
    }

    if (typeof sc?.list === 'function') {
      try {
        const res = await sc.list({}, signal)
        const items = Array.isArray(res?.items) ? res.items : []
        const nextSessions = new Map()
        const waitingNow = []
        for (const item of items) {
          if (typeof item?.sessionId !== 'string' || !SESSION_ID_RE.test(item.sessionId)) continue
          const norm = normalizeControllerSession(item)
          norm.workspaceId ??= workspaceBySession.get(norm.sessionId) ?? null
          nextSessions.set(norm.sessionId, norm)
          if (norm.workspaceId && norm.cwd && path.isAbsolute(norm.cwd)) {
            const normCwd = normalizePathValue(norm.cwd)
            if (!state.directory.pathToWorkspaceId.has(normCwd)) {
              state.directory.pathToWorkspaceId.set(normCwd, norm.workspaceId)
              changed = true
            }
          }
          const prev = state.directory.sessions.get(norm.sessionId)
          if (!prev || prev.workspaceId !== norm.workspaceId || prev.cwd !== norm.cwd || isTopLevel(prev) !== isTopLevel(norm)) {
            changed = true
          }
          if (norm.waitingForUser && !prev?.waitingForUser) {
            waitingNow.push(norm)
          }
        }
        if (state.directory.sessions.size !== nextSessions.size) changed = true
        state.directory.sessions = nextSessions
        for (const w of waitingNow) {
          if (sessionAllowReason(w.sessionId)) {
            emitAllowlistedLifecycle(w.sessionId, 'session_waiting_input', {
              asks: w.pendingAsks,
              approvals: w.pendingApprovals,
            })
          }
        }
      } catch {}
    }

    state.directory.refreshedAt = Date.now()
    if (changed) state.adapter?.invalidateAll()
  }

  async function ensureSessionAllowed(sessionId, signal) {
    let id
    try {
      id = normalizeSessionId(sessionId)
    } catch {
      throw bridgeError('INVALID_SESSION_ID', 'sessionId must match session-<id>', 400)
    }
    let reason = sessionAllowReason(id)
    if (!reason) {
      await refreshDirectory({ force: true, signal })
      reason = sessionAllowReason(id)
    }
    if (!reason) {
      throw bridgeError(
        'SESSION_NOT_ALLOWED',
        `Session "${id}" is not in allowSessions or an allowlisted workspace`,
        403,
      )
    }
    return { sessionId: id, allowReason: reason }
  }

  async function resolveAllowedWorkspaceForCreate(rawWorkspace, signal) {
    let entry
    try {
      entry = normalizeWorkspaceEntry(rawWorkspace, 'workspace')
    } catch (err) {
      throw bridgeError('INVALID_WORKSPACE', err.message, 400)
    }
    await refreshDirectory({ force: true, signal })

    if (entry.kind === 'id') {
      const directlyAllowed = state.effective.allowWorkspacesSet.has(entry.value)
      const known = state.directory.workspaces.get(entry.value)
      const pathAllowed = Boolean(known?.path && state.effective.workspaceEntries.some(
        w => w.kind === 'path' && cwdWithin(known.path, w.value),
      ))
      if (!directlyAllowed && !pathAllowed) {
        throw bridgeError('WORKSPACE_NOT_ALLOWED', `Workspace "${entry.value}" is not in allowWorkspaces`, 403)
      }
      return entry.value
    }

    const pathMatch = state.effective.workspaceEntries.some(
      w => w.kind === 'path' && (entry.value === w.value || cwdWithin(entry.value, w.value)),
    )
    const mappedId = state.directory.pathToWorkspaceId.get(entry.value)
    const idMatch = Boolean(mappedId && state.effective.allowWorkspacesSet.has(mappedId))
    if (!pathMatch && !idMatch) {
      throw bridgeError('WORKSPACE_NOT_ALLOWED', 'Requested workspace path is not in allowWorkspaces', 403)
    }
    if (!mappedId) {
      throw bridgeError(
        'WORKSPACE_ID_REQUIRED',
        'DSH session/create requires a workspace ID, and this path could not be mapped automatically. Pass the DSH workspace ID instead.',
        422,
      )
    }
    return mappedId
  }

  async function readSessionProjectionDetails(sessionId, signal) {
    const sc = state.services.sessionController
    if (typeof sc?.projections !== 'function') return null
    try {
      const res = await sc.projections({ sessionId }, signal)
      return res?.values ?? null
    } catch {
      return null
    }
  }

  // ---- Bridge RPC & REST Handlers (invoked over `<stateDir>/bridge.sock`) ----
  const bridgeHandlers = {
    async health() {
      const caps = capabilityReport()
      const duplexStats = state.duplexBus ? state.duplexBus.stats() : null
      return {
        ok: true,
        name: '@local/dsh-bridge',
        version: VERSION,
        pid: process.pid,
        enabled: state.effective.enabled,
        listening: Boolean(state.bridgeServer?.isListening()),
        allowAllSessions: state.effective.allowAllSessions,
        allowCreateSession: state.effective.allowCreateSession,
        maxCreatePreset: state.effective.maxCreatePreset,
        defaultPromptMode: DEFAULT_PROMPT_MODE,
        promptModes: PROMPT_MODES,
        capabilities: caps,
        counts: {
          allowedSessions: state.effective.allowSessions.length,
          allowedWorkspaces: state.effective.allowWorkspaces.length,
          createdSessions: state.createdSessions.size,
          duplexChannels: duplexStats?.activeChannels ?? 0,
        },
      }
    },

    async list_sessions(_params, { signal }) {
      await refreshDirectory({ force: true, signal })
      const results = new Map()

      for (const entry of state.effective.sessionEntries) {
        const live = state.directory.sessions.get(entry.id)
        results.set(entry.id, {
          sessionId: entry.id,
          allowReason: 'allowSessions',
          allowSource: entry.source,
          title: live?.title ?? null,
          cwd: live?.cwd ?? null,
          workspaceId: live?.workspaceId ?? null,
          running: live?.running ?? null,
          waitingForUser: live?.waitingForUser ?? false,
          model: live?.model ?? null,
          context: live?.context ?? null,
          lastError: live?.lastError ?? state.sessionErrors.get(entry.id)?.message ?? null,
          updatedAt: live?.updatedAt ?? null,
        })
      }

      for (const [sid, live] of state.directory.sessions.entries()) {
        if (results.has(sid)) continue
        if (!isTopLevel(live)) continue
        const allowReason = sessionAllowReason(sid)
        if (allowReason !== 'allowWorkspaces' && allowReason !== 'allowAllSessions') continue
        results.set(sid, {
          sessionId: sid,
          allowReason,
          allowSource: allowReason === 'allowAllSessions' ? state.effective.allowAllSessionsSource : 'workspace',
          title: live.title,
          cwd: live.cwd,
          workspaceId: live.workspaceId,
          running: live.running,
          waitingForUser: live.waitingForUser,
          model: live.model,
          context: live.context,
          lastError: live.lastError,
          updatedAt: live.updatedAt,
        })
      }

      for (const [sid, info] of state.createdSessions.entries()) {
        if (results.has(sid)) continue
        if (!matchesAllowedWorkspace({ workspaceId: info.workspaceId, cwd: info.cwd })) continue
        const live = state.directory.sessions.get(sid)
        results.set(sid, {
          sessionId: sid,
          allowReason: 'createdSession',
          allowSource: 'bridge',
          title: live?.title ?? null,
          cwd: live?.cwd ?? null,
          workspaceId: info.workspaceId,
          running: live?.running ?? null,
          waitingForUser: live?.waitingForUser ?? false,
          model: live?.model ?? null,
          context: live?.context ?? null,
          lastError: live?.lastError ?? state.sessionErrors.get(sid)?.message ?? null,
          updatedAt: live?.updatedAt ?? (info.createdAt ? Date.parse(info.createdAt) || null : null),
          preset: info.preset ?? null,
        })
      }

      const sessions = [...results.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      return {
        sessions,
        allowAllSessions: state.effective.allowAllSessions,
        allowCreateSession: state.effective.allowCreateSession,
        maxCreatePreset: state.effective.maxCreatePreset,
      }
    },

    async session_status(params, { client, signal }) {
      const { sessionId, allowReason } = await ensureSessionAllowed(params?.sessionId, signal)
      if (!state.adapter) throw bridgeError('BRIDGE_NOT_READY', 'DSH adapter is not active', 503)

      const [rawState, projValues] = await Promise.all([
        state.adapter.state(client, sessionId, signal),
        readSessionProjectionDetails(sessionId, signal),
      ])

      const live = state.directory.sessions.get(sessionId)
      const created = state.createdSessions.get(sessionId)
      const pendingInput = Array.isArray(rawState?.pendingInput) ? rawState.pendingInput : []
      const projWaiting = projValues?.[WAITING_PROJECTION_KEY]
      const asks = Array.isArray(projWaiting?.asks) ? projWaiting.asks : (live?.pendingAsks ?? [])
      const approvals = Array.isArray(projWaiting?.approvals) ? projWaiting.approvals : (live?.pendingApprovals ?? [])
      const userQuestions = Array.isArray(projValues?.userQuestions?.active)
        ? projValues.userQuestions.active
        : (live?.activeQuestions ?? [])

      const running = rawState?.running === true
      const waitingForUser = pendingInput.length > 0
        || (running && (asks.length > 0 || approvals.length > 0))
        || userQuestions.length > 0

      if (waitingForUser) {
        emitAllowlistedLifecycle(sessionId, 'session_waiting_input', { pendingInput, asks, approvals })
      }

      let lastResponse = null
      const outline = projValues?.turnOutline
      if (Array.isArray(outline) && outline.length > 0) {
        lastResponse = outline[outline.length - 1]?.response ?? null
      }

      const queue = Array.isArray(rawState?.queue)
        ? rawState.queue.map(q => ({
          id: q?.id ?? null,
          placement: q?.placement ?? 'queued',
          ...(q?.rpcId ? { rpcId: q.rpcId } : {}),
        }))
        : []

      return {
        sessionId,
        allowReason,
        active: rawState?.active === true,
        running,
        cursor: typeof rawState?.cursor === 'number' ? rawState.cursor : null,
        queueLength: queue.length,
        queue,
        waitingForUser,
        pendingInput,
        waitingDetails: {
          pendingInput,
          asks,
          approvals,
          userQuestions,
        },
        title: (typeof projValues?.title === 'string' ? projValues.title : live?.title) ?? null,
        cwd: live?.cwd ?? null,
        workspaceId: live?.workspaceId ?? created?.workspaceId ?? null,
        model: live?.model ?? null,
        context: live?.context ?? null,
        lastError: state.sessionErrors.get(sessionId)?.message ?? live?.lastError ?? null,
        lastResponse,
        updatedAt: live?.updatedAt ?? null,
      }
    },

    async send_prompt(params, { client, signal }) {
      const { sessionId } = await ensureSessionAllowed(params?.sessionId, signal)
      if (!state.adapter) throw bridgeError('BRIDGE_NOT_READY', 'DSH adapter is not active', 503)

      const text = typeof params?.text === 'string' ? params.text : params?.prompt
      if (typeof text !== 'string' || !text.trim()) {
        throw bridgeError('EMPTY_PROMPT', '"text" must be a non-empty string', 400)
      }
      if (Buffer.byteLength(text, 'utf8') > 256 * 1024) {
        throw bridgeError('PROMPT_TOO_LARGE', 'Prompt text exceeds 256 KiB limit', 413)
      }
      const asUser = resolveAsUserFlag(params?.asUser ?? params?.as_user)
      const mode = resolvePromptMode(params?.mode, 'mode')
      if (asUser && !isUserPromptMode(mode)) {
        throw bridgeError(
          'INVALID_REQUEST',
          'mode "inject" is not supported with asUser: true (DSH session/prompt RPC only accepts "steer" or "queue")',
          400,
        )
      }
      if (!asUser && params?.sender !== undefined && params?.sender !== null) {
        try {
          normalizeSenderId(params.sender, client)
        } catch (err) {
          throw bridgeError('INVALID_SENDER', err.message, 400)
        }
      }

      let requestId
      if (params?.requestId != null) {
        if (typeof params.requestId !== 'string' || !REQUEST_ID_RE.test(params.requestId)) {
          throw bridgeError('INVALID_REQUEST_ID', 'requestId must match ^[A-Za-z0-9._:-]{1,128}$', 400)
        }
        requestId = params.requestId
      } else {
        requestId = `req-${crypto.randomUUID()}`
      }

      if (mode !== 'inject') {
        state.sessionLifecycle.set(sessionId, 'running')
      }
      const receipt = await state.adapter.sendPrompt(
        client,
        { sessionId, requestId, text, mode, sender: params?.sender, asUser },
        signal,
      )
      let turn = undefined
      if (params?.wait === true) {
        const timeoutMs = params?.timeoutMs ?? 60_000
        turn = await bridgeHandlers.wait_turn({ sessionId, timeoutMs }, { client, signal })
      }
      return {
        ...receipt,
        ...(turn ? { turn } : {}),
      }
    },

    async wait_turn(params, { client, signal }) {
      const { sessionId } = await ensureSessionAllowed(params?.sessionId, signal)
      if (!state.adapter) throw bridgeError('BRIDGE_NOT_READY', 'DSH adapter is not active', 503)

      const timeoutMs = params?.timeoutMs ?? 60_000
      const afterSeq = params?.afterSeq ?? -1
      const maxMessages = params?.maxMessages ?? 1

      const waitValue = await state.adapter.wait(
        client,
        sessionId,
        { timeoutMs, afterSeq, maxMessages },
        signal,
      )
      const parsed = extractWaitOutput(waitValue)
      const rawState = waitValue?.state ?? {}
      const pendingInput = Array.isArray(rawState?.pendingInput) ? rawState.pendingInput : []
      const projValues = await readSessionProjectionDetails(sessionId, signal)
      const projWaiting = projValues?.[WAITING_PROJECTION_KEY]
      const hasProjWait = (rawState?.running === true && ((projWaiting?.asks?.length ?? 0) > 0 || (projWaiting?.approvals?.length ?? 0) > 0))
        || (Array.isArray(projValues?.userQuestions?.active) && projValues.userQuestions.active.length > 0)

      const waitingForUser = waitValue?.reason === 'input-required' || pendingInput.length > 0 || hasProjWait
      const reason = waitingForUser ? 'input-required' : (waitValue?.reason ?? 'timeout')

      if (waitingForUser) {
        emitAllowlistedLifecycle(sessionId, 'session_waiting_input', { pendingInput })
      } else if (reason === 'idle' && state.sessionLifecycle.get(sessionId) === 'running') {
        emitAllowlistedLifecycle(sessionId, 'session_idle', { running: false })
      }

      return {
        sessionId,
        reason,
        completed: reason === 'idle' && parsed.final,
        idle: reason === 'idle',
        waitingForUser,
        timedOut: reason === 'timeout',
        finalText: parsed.finalText,
        messages: parsed.messages,
        truncated: parsed.truncated,
        state: {
          cursor: typeof rawState.cursor === 'number' ? rawState.cursor : null,
          active: rawState.active === true,
          running: rawState.running === true,
          queueLength: Array.isArray(rawState.queue) ? rawState.queue.length : 0,
          pendingInput,
        },
      }
    },

    async cancel_turn(params, { client, signal }) {
      const { sessionId } = await ensureSessionAllowed(params?.sessionId, signal)
      if (!state.adapter) throw bridgeError('BRIDGE_NOT_READY', 'DSH adapter is not active', 503)

      const ack = await state.adapter.cancel(client, sessionId, signal)
      return {
        accepted: ack?.accepted !== false,
        sessionId,
      }
    },

    async create_session(params, { client, signal }) {
      if (!state.effective.allowCreateSession) {
        throw bridgeError(
          'CREATE_SESSION_DISABLED',
          'Creating new sessions is disabled (allowCreateSession is false). Enable it in DSH Settings -> External Leader Bridge.',
          403,
        )
      }
      if (!state.adapter) throw bridgeError('BRIDGE_NOT_READY', 'DSH adapter is not active', 503)

      const rawWorkspace = params?.workspace ?? params?.workspaceId
      const workspaceId = await resolveAllowedWorkspaceForCreate(rawWorkspace, signal)

      const text = typeof params?.text === 'string' ? params.text : params?.prompt
      if (text !== undefined && text !== null && typeof text !== 'string') {
        throw bridgeError('INVALID_PROMPT', '"text" must be a string when provided', 400)
      }
      if (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > 256 * 1024) {
        throw bridgeError('PROMPT_TOO_LARGE', 'Prompt text exceeds 256 KiB limit', 413)
      }

      const asUser = resolveAsUserFlag(params?.asUser ?? params?.as_user)
      const promptMode = resolvePromptMode(params?.mode, 'mode')
      if (asUser && !isUserPromptMode(promptMode)) {
        throw bridgeError(
          'INVALID_REQUEST',
          'mode "inject" is not supported with asUser: true (DSH session/prompt RPC only accepts "steer" or "queue")',
          400,
        )
      }
      if (!asUser && params?.sender !== undefined && params?.sender !== null) {
        try {
          normalizeSenderId(params.sender, client)
        } catch (err) {
          throw bridgeError('INVALID_SENDER', err.message, 400)
        }
      }
      let requestId = null
      if (typeof text === 'string' && text.trim()) {
        if (params?.requestId != null) {
          if (typeof params.requestId !== 'string' || !REQUEST_ID_RE.test(params.requestId)) {
            throw bridgeError('INVALID_REQUEST_ID', 'requestId must match ^[A-Za-z0-9._:-]{1,128}$', 400)
          }
          requestId = params.requestId
        } else {
          requestId = `req-${crypto.randomUUID()}`
        }
      }

      let agentPreset = undefined
      if (params?.agentPreset != null) {
        if (typeof params.agentPreset !== 'string' || !/^[A-Za-z0-9._:/-]{1,128}$/.test(params.agentPreset)) {
          throw bridgeError('INVALID_AGENT_PRESET', 'Invalid agentPreset identifier', 400)
        }
        agentPreset = params.agentPreset
      }

      let model = null
      if (params?.model != null) {
        try {
          model = parseModelSpec(params.model)
        } catch (err) {
          throw bridgeError('INVALID_MODEL', err.message, 400)
        }
      }

      const presetPlan = state.adapter.preflightCreatePreset({
        maxCreatePreset: state.effective.maxCreatePreset,
        requestedPreset: params?.preset ?? null,
      })
      if (model) await state.adapter.preflightModel(model)

      const reservedSessionId = `session-${crypto.randomUUID()}`
      const claimId = crypto.randomUUID()
      state.inFlightClaims.set(claimId, { client, workspaceId, sessionId: reservedSessionId })
      state.adapter.invalidateClient(client)

      let createdSessionId = null
      try {
        const created = await state.adapter.create(
          client,
          { workspaceId, sessionId: reservedSessionId, agentPreset },
          signal,
        )
        createdSessionId = created?.sessionId ?? reservedSessionId
      } finally {
        state.inFlightClaims.delete(claimId)
      }

      let appliedPreset
      try {
        appliedPreset = await state.adapter.applyCreatePresetPlan(createdSessionId, presetPlan)
        if (model) await state.adapter.selectSessionModel(createdSessionId, model)
      } catch (err) {
        state.adapter.invalidateClient(client)
        throw err
      }

      state.createdSessions.set(createdSessionId, {
        sessionId: createdSessionId,
        workspaceId,
        client,
        preset: appliedPreset,
        createdAt: new Date().toISOString(),
      })
      try {
        saveCreatedSessions(staticConfig.stateDir, state.createdSessions)
      } catch {}
      state.adapter.invalidateClient(client)

      let prompted = false
      let promptReceipt = null
      let turn = undefined
      if (typeof text === 'string' && text.trim()) {
        if (promptMode !== 'inject') {
          state.sessionLifecycle.set(createdSessionId, 'running')
        }
        promptReceipt = await state.adapter.sendPrompt(
          client,
          { sessionId: createdSessionId, requestId, text, mode: promptMode, sender: params?.sender, asUser },
          signal,
        )
        prompted = true
        if (params?.wait === true) {
          turn = await bridgeHandlers.wait_turn(
            { sessionId: createdSessionId, timeoutMs: params?.timeoutMs ?? 60_000 },
            { client, signal },
          )
        }
      }

      return {
        sessionId: createdSessionId,
        workspaceId,
        preset: appliedPreset,
        ...(model ? { model: `${model.provider}/${model.model}${model.reasoningEffort ? ':' + model.reasoningEffort : ''}` } : {}),
        prompted,
        ...(promptReceipt ? {
          mode: promptReceipt.mode,
          delivery: promptReceipt.delivery,
          ...(promptReceipt.messageId ? { messageId: promptReceipt.messageId } : {}),
          ...(promptReceipt.sender ? { sender: promptReceipt.sender } : {}),
        } : {}),
        ...(requestId ? { requestId } : {}),
        ...(turn ? { turn } : {}),
      }
    },

    // ---- Full-Duplex Bidirectional Message Bus Handlers ----
    async duplex_post(params, { client, signal }) {
      if (!state.duplexBus) throw bridgeError('BRIDGE_NOT_READY', 'Duplex bus is not active', 503)

      const channel = validateChannelName(params?.channel)
      const from = validatePeerName(params?.from ?? client, 'from')
      const to = validateToTarget(params?.to ?? '*')
      const text = typeof params?.text === 'string' ? params.text : params?.prompt
      if (typeof text !== 'string' || !text.trim()) {
        throw bridgeError('EMPTY_TEXT', 'Message "text" must be a non-empty string', 400)
      }
      const inReplyTo = params?.inReplyTo ?? params?.in_reply_to
      const sessionIdRaw = params?.sessionId ?? params?.session_id
      const deliverToSession = params?.deliverToSession === true || params?.deliver_to_session === true
      const rawDeliverMode = params?.deliverMode ?? params?.deliver_mode ?? params?.mode
      const deliverMode = resolvePromptMode(rawDeliverMode, 'deliverMode')
      const asUser = resolveAsUserFlag(params?.asUser ?? params?.as_user)
      const awaitReply = params?.awaitReply === true || params?.await_reply === true
      const rawTimeout = params?.timeoutMs ?? params?.timeout_ms
      const timeoutMs = rawTimeout === undefined || rawTimeout === null ? 60_000 : Number(rawTimeout)

      if (awaitReply) {
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_AWAIT_REPLY_MS || timeoutMs > MAX_AWAIT_REPLY_MS) {
          throw bridgeError(
            'INVALID_TIMEOUT',
            `awaitReply timeoutMs must be an integer between ${MIN_AWAIT_REPLY_MS} and ${MAX_AWAIT_REPLY_MS}`,
            400,
          )
        }
      }

      // Enforce RBAC BEFORE appending if `deliverToSession: true` so unauthorized sessions reject 403 fail-closed.
      let delivery = undefined
      let targetSessionId = sessionIdRaw
      if (deliverToSession) {
        if (typeof sessionIdRaw !== 'string' || !sessionIdRaw.trim()) {
          throw bridgeError('INVALID_SESSION_ID', 'deliverToSession requires a valid sessionId', 400)
        }
        const allowed = await ensureSessionAllowed(sessionIdRaw, signal)
        targetSessionId = allowed.sessionId
        delivery = await bridgeHandlers.send_prompt(
          {
            sessionId: targetSessionId,
            text,
            mode: deliverMode,
            asUser,
            ...(params?.sender !== undefined ? { sender: params.sender } : {}),
            ...(params?.requestId ? { requestId: params.requestId } : {}),
          },
          { client, signal },
        )
      }

      const message = state.duplexBus.appendMessage({
        channel,
        from,
        to,
        kind: params?.kind,
        inReplyTo,
        sessionId: targetSessionId,
        text,
        metadata: params?.metadata,
        deliveredToSession: Boolean(delivery),
      })

      if (!awaitReply) {
        return {
          message,
          ...(delivery ? { delivery } : {}),
        }
      }

      const waited = await state.duplexBus.waitForReply(
        { channel: message.channel, messageId: message.id, timeoutMs },
        signal,
      )
      return {
        message,
        timedOut: waited.timedOut,
        reply: waited.reply,
        ...(delivery ? { delivery } : {}),
      }
    },

    async duplex_messages(params) {
      if (!state.duplexBus) throw bridgeError('BRIDGE_NOT_READY', 'Duplex bus is not active', 503)
      return state.duplexBus.readMessages({
        channel: params?.channel,
        afterSeq: params?.afterSeq ?? params?.after_seq ?? 0,
        limit: params?.limit ?? 50,
        to: params?.to ?? params?.toFilter ?? params?.to_filter,
      })
    },

    async duplex_wait(params, { signal }) {
      if (!state.duplexBus) throw bridgeError('BRIDGE_NOT_READY', 'Duplex bus is not active', 503)
      return await state.duplexBus.waitForMessages(
        {
          channel: params?.channel,
          afterSeq: params?.afterSeq ?? params?.after_seq ?? 0,
          timeoutMs: params?.timeoutMs ?? params?.timeout_ms ?? 30_000,
          to: params?.to ?? params?.toFilter ?? params?.to_filter,
          limit: params?.limit ?? 50,
        },
        signal,
      )
    },
  }

  function buildStatusSnapshot() {
    const caps = capabilityReport()
    const listening = Boolean(state.bridgeServer?.isListening())
    const duplexStats = state.duplexBus ? state.duplexBus.stats() : null
    const reason = state.settingsLoadError
      ? state.settingsLoadError
      : !state.effective.enabled
        ? 'disabled (enabled: false)'
        : !caps.ready
          ? `waiting for required capabilities: ${caps.missingRequired.join(', ')}`
          : state.lastRuntimeError
            ? state.lastRuntimeError
            : null

    return {
      name: '@local/dsh-bridge',
      version: VERSION,
      stateDir: staticConfig.stateDir,
      socketPath: socketPathOf(staticConfig.stateDir),
      enabled: state.effective.enabled,
      enabledSource: state.effective.enabledSource,
      active: state.effective.enabled && caps.ready && listening,
      listening,
      reason,
      allowAllSessions: state.effective.allowAllSessions,
      allowAllSessionsSource: state.effective.allowAllSessionsSource,
      allowCreateSession: state.effective.allowCreateSession,
      allowCreateSessionSource: state.effective.allowCreateSessionSource,
      maxCreatePreset: state.effective.maxCreatePreset,
      maxCreatePresetCeiling: state.effective.maxCreatePresetCeiling,
      defaultPromptMode: DEFAULT_PROMPT_MODE,
      promptModes: PROMPT_MODES,
      tokenReady: Boolean(state.activeToken) || fs.existsSync(tokenPathOf(staticConfig.stateDir)),
      tokenUpdatedAt: state.tokenUpdatedAt,
      capabilities: caps,
      counts: {
        allowedSessions: state.effective.allowSessions.length,
        allowedWorkspaces: state.effective.allowWorkspaces.length,
        createdSessions: state.createdSessions.size,
        duplexChannels: duplexStats?.activeChannels ?? 0,
      },
    }
  }

  function publishStatus(extra = {}) {
    writeStatusFile(staticConfig.stateDir, {
      ...buildStatusSnapshot(),
      ...extra,
    })
  }

  function teardownRuntime(reason = 'stopped') {
    if (state.duplexBus) {
      const bus = state.duplexBus
      state.duplexBus = null
      try { bus.close() } catch {}
    }
    if (state.bridgeServer) {
      const srv = state.bridgeServer
      state.bridgeServer = null
      void srv.stop().catch(() => {})
    }
    if (state.unregisterPolicy) {
      const unreg = state.unregisterPolicy
      state.unregisterPolicy = null
      try { unreg() } catch {}
    }
    if (state.adapter) {
      const ad = state.adapter
      state.adapter = null
      try { ad.dispose() } catch {}
    }
    publishStatus({ active: false, listening: false, ...(state.disposed ? { stopped: true, reason } : {}) })
  }

  async function ensureProjectionRegistered() {
    if (state.projectionRegistered) return
    const sp = state.services.sessionProjections
    if (typeof sp?.register !== 'function') return
    state.projectionRegistered = true
    const identity = { parse: value => value }
    try {
      const dispose = await sp.register({
        key: WAITING_PROJECTION_KEY,
        stateSchema: {
          parse(value) {
            if (value === null || typeof value !== 'object' || !Array.isArray(value.asks) || !Array.isArray(value.approvals)) {
              throw new Error('invalid dshBridgeWaiting state')
            }
            return value
          },
        },
        init: () => ({ asks: [], approvals: [] }),
        apply(prevState, event) {
          const next = applyWaiting(prevState, event)
          if (next !== prevState && (next.asks.length > prevState.asks.length || next.approvals.length > prevState.approvals.length)) {
            if (typeof event?.sessionId === 'string') {
              emitAllowlistedLifecycle(event.sessionId, 'session_waiting_input', {
                asks: next.asks,
                approvals: next.approvals,
              })
            } else {
              queueMicrotask(() => { void refreshDirectory({ force: true }).catch(() => {}) })
            }
          }
          return next
        },
        wire: { viewSchema: identity, view: s => s },
        stateVersion: 1,
      })
      if (typeof dispose === 'function') {
        registerEffect(() => dispose, 'dsh-bridge: sessionProjections')
      }
    } catch (err) {
      state.projectionRegistered = false
      log('sessionProjections.register skipped:', err?.message ?? String(err))
    }
  }

  let reconcileChain = Promise.resolve()
  let reconcilePending = 0
  let lastLoggedReason = ''

  function logOnce(reason) {
    if (reason && reason !== lastLoggedReason) {
      lastLoggedReason = reason
      log(reason)
    } else if (!reason) {
      lastLoggedReason = ''
    }
  }

  function reconcile() {
    reconcilePending++
    const ticket = reconcilePending
    reconcileChain = reconcileChain.then(async () => {
      if (state.disposed || ticket !== reconcilePending) return

      await ensureProjectionRegistered()

      if (!state.effective.enabled || state.settingsLoadError) {
        if (state.duplexBus) {
          const bus = state.duplexBus
          state.duplexBus = null
          try { bus.close() } catch {}
        }
        if (state.bridgeServer) {
          await state.bridgeServer.stop()
          state.bridgeServer = null
        }
        if (state.unregisterPolicy) {
          const unreg = state.unregisterPolicy
          state.unregisterPolicy = null
          try { unreg() } catch {}
        }
        if (state.adapter) {
          const ad = state.adapter
          state.adapter = null
          try { ad.dispose() } catch {}
        }
        state.lastRuntimeError = state.settingsLoadError
        logOnce('')
        publishStatus()
        return
      }

      const caps = capabilityReport()
      if (!caps.ready) {
        if (state.duplexBus) {
          const bus = state.duplexBus
          state.duplexBus = null
          try { bus.close() } catch {}
        }
        if (state.bridgeServer) {
          await state.bridgeServer.stop()
          state.bridgeServer = null
        }
        state.lastRuntimeError = null
        logOnce(`waiting for required capabilities: ${caps.missingRequired.join(', ')}`)
        publishStatus()
        return
      }

      try {
        const tok = ensureToken(staticConfig.stateDir)
        state.activeToken = tok.token
        state.tokenUpdatedAt = tok.updatedAt

        if (!state.adapter) {
          state.adapter = createDshAdapter({
            typertGateway: state.services.typertGateway,
            connection: state.services.connection,
            remoteAccess: state.services.remoteAccess,
            getPermissionPresets: () => state.services.permissionPresets,
            getSessionController: () => state.services.sessionController,
            getWorkspaceRegistry: () => state.services.workspaceRegistry,
            getLlm: () => state.services.llm,
            canRelay: id => state.effective.enabled && Boolean(sessionAllowReason(id)),
            log,
          })
        }
        if (!state.unregisterPolicy) {
          state.unregisterPolicy = state.adapter.registerPolicy(principal => computeBindings(principal))
        }
        if (!state.duplexBus) {
          state.duplexBus = createDuplexBus({ stateDir: staticConfig.stateDir })
        }
        await refreshDirectory({ force: true })

        if (!state.bridgeServer) {
          state.bridgeServer = createBridgeServer({
            socketPath: socketPathOf(staticConfig.stateDir),
            getToken: () => state.activeToken,
            handlers: bridgeHandlers,
            getDuplexBus: () => state.duplexBus,
            log,
          })
        }
        if (!state.bridgeServer.isListening()) {
          await state.bridgeServer.start()
        }
        state.lastRuntimeError = null
        logOnce('')
      } catch (err) {
        state.lastRuntimeError = String(err?.message ?? err)
        logOnce(`failed to start bridge runtime: ${state.lastRuntimeError}`)
        if (state.duplexBus) {
          const bus = state.duplexBus
          state.duplexBus = null
          try { bus.close() } catch {}
        }
        if (state.bridgeServer) {
          await state.bridgeServer.stop().catch(() => {})
          state.bridgeServer = null
        }
      }
      publishStatus()
    })
    return reconcileChain
  }

  // ---- Settings UI View & Actions (`/api/dsh-bridge.state` & `/api/dsh-bridge.action`) ----
  async function settingsView(signal) {
    await refreshDirectory({ force: true, signal })
    if (!state.tokenUpdatedAt && fs.existsSync(tokenPathOf(staticConfig.stateDir))) {
      try {
        const tok = readToken(staticConfig.stateDir)
        state.tokenUpdatedAt = tok.updatedAt
        if (!state.activeToken) state.activeToken = tok.token
      } catch {}
    }

    const liveSessions = [...state.directory.sessions.values()]
      .filter(isTopLevel)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, 50)
      .map(s => ({
        sessionId: s.sessionId,
        title: s.title,
        cwd: s.cwd,
        workspaceId: s.workspaceId,
        running: s.running,
        waitingForUser: s.waitingForUser,
        updatedAt: s.updatedAt,
        alreadyAllowed: Boolean(sessionAllowReason(s.sessionId)),
      }))

    const liveWorkspaces = [...state.directory.workspaces.values()].map(w => ({
      id: w.id,
      name: w.name,
      path: w.path,
      alreadyAllowed: state.effective.allowWorkspacesSet.has(w.id)
        || Boolean(w.path && state.effective.allowWorkspacesSet.has(w.path)),
    }))

    const customStateDir = staticConfig.stateDir !== defaultStateDir({})
    const duplex = state.duplexBus
      ? state.duplexBus.stats()
      : { activeChannels: 0, activeWaiters: 0, activeStreams: 0, pendingReplies: 0, channels: [], recentEvents: [] }

    return {
      ...buildStatusSnapshot(),
      sessions: state.effective.sessionEntries.map((e) => {
        const live = state.directory.sessions.get(e.id)
        return {
          id: e.id,
          source: e.source,
          title: live?.title ?? null,
          cwd: live?.cwd ?? null,
          running: live?.running ?? null,
          waitingForUser: live?.waitingForUser ?? false,
        }
      }),
      workspaces: state.effective.workspaceEntries.map(e => ({
        value: e.value,
        kind: e.kind,
        source: e.source,
      })),
      liveSessions,
      liveWorkspaces,
      duplex: {
        activeChannels: duplex.activeChannels,
        activeWaiters: duplex.activeWaiters,
        activeStreams: duplex.activeStreams,
        pendingReplies: duplex.pendingReplies,
        channels: duplex.channels.slice(0, 25),
        recentEvents: duplex.recentEvents.slice(0, 25),
      },
      audit: state.bridgeServer ? state.bridgeServer.auditEntries().slice(0, 30) : [],
      setup: {
        mcpServerPath: MCP_SERVER_PATH,
        cliPath: CLI_PATH,
        customStateDir: customStateDir ? staticConfig.stateDir : null,
      },
    }
  }

  function persistSettingsUpdate(mutator) {
    if (state.settingsLoadError) {
      throw Object.assign(new Error(`Cannot modify settings.json: ${state.settingsLoadError}`), { status: 500 })
    }
    const draft = {
      enabled: state.settings.enabled,
      allowAllSessions: state.settings.allowAllSessions,
      allowCreateSession: state.settings.allowCreateSession,
      maxCreatePreset: state.settings.maxCreatePreset,
      allowSessions: [...state.settings.allowSessions],
      allowWorkspaces: [...state.settings.allowWorkspaces],
    }
    mutator(draft)
    state.settings = saveSettings(staticConfig.stateDir, draft)
    state.effective = mergeConfig(staticConfig, state.settings)
    state.adapter?.invalidateAll()
  }

  async function handleSettingsAction(input, signal) {
    const action = input?.action
    switch (action) {
      case 'setEnabled': {
        if (typeof input?.enabled !== 'boolean') {
          throw Object.assign(new Error('"enabled" must be true or false'), { status: 400 })
        }
        persistSettingsUpdate((d) => { d.enabled = input.enabled })
        await reconcile()
        return await settingsView(signal)
      }
      case 'setAllowAllSessions':
      case 'setAllowCreateSession': {
        const key = action === 'setAllowAllSessions' ? 'allowAllSessions' : 'allowCreateSession'
        const nextVal = Object.hasOwn(input, key) ? input[key] : input.value
        if (typeof nextVal !== 'boolean') {
          throw Object.assign(new Error(`"${key}" must be true or false`), { status: 400 })
        }
        persistSettingsUpdate((d) => { d[key] = nextVal })
        publishStatus()
        return await settingsView(signal)
      }
      case 'setMaxCreatePreset': {
        const preset = input?.maxCreatePreset ?? input?.preset
        if (!isAllowedPreset(preset)) {
          throw Object.assign(new Error(`"maxCreatePreset" must be one of ${ALLOWED_PRESETS.join(', ')}`), { status: 400 })
        }
        if (strictestPreset(staticConfig.maxCreatePresetCeiling, preset) !== preset) {
          throw Object.assign(
            new Error(`Static configuration restricts maxCreatePreset to "${staticConfig.maxCreatePresetCeiling}"`),
            { status: 400 },
          )
        }
        persistSettingsUpdate((d) => { d.maxCreatePreset = preset })
        publishStatus()
        return await settingsView(signal)
      }
      case 'addSession': {
        let id
        try {
          id = normalizeSessionId(input?.sessionId)
        } catch {
          throw Object.assign(new Error('Session ID must match session-<id>'), { status: 400 })
        }
        if (!state.effective.allowSessionsSet.has(id)) {
          persistSettingsUpdate((d) => { d.allowSessions.push(id) })
          publishStatus()
        }
        return await settingsView(signal)
      }
      case 'removeSession': {
        let id
        try {
          id = normalizeSessionId(input?.sessionId)
        } catch {
          throw Object.assign(new Error('Session ID must match session-<id>'), { status: 400 })
        }
        const entry = state.effective.sessionEntries.find(e => e.id === id)
        if (!entry) {
          throw Object.assign(new Error(`Session ${id} is not in the allowlist`), { status: 404 })
        }
        if (entry.source === 'config') {
          throw Object.assign(
            new Error('This session comes from the plugin configuration (cordis.patch.yml); remove it there'),
            { status: 400 },
          )
        }
        persistSettingsUpdate((d) => {
          d.allowSessions = d.allowSessions.filter(x => x !== id)
        })
        publishStatus()
        return await settingsView(signal)
      }
      case 'addWorkspace': {
        let entry
        try {
          entry = normalizeWorkspaceEntry(input?.workspace)
        } catch {
          throw Object.assign(new Error('Workspace must be a valid DSH workspace ID or absolute directory path'), { status: 400 })
        }
        if (!state.effective.allowWorkspacesSet.has(entry.value)) {
          persistSettingsUpdate((d) => { d.allowWorkspaces.push(entry.value) })
          publishStatus()
        }
        return await settingsView(signal)
      }
      case 'removeWorkspace': {
        let entry
        try {
          entry = normalizeWorkspaceEntry(input?.workspace)
        } catch {
          throw Object.assign(new Error('Workspace must be a valid DSH workspace ID or absolute directory path'), { status: 400 })
        }
        const found = state.effective.workspaceEntries.find(e => e.value === entry.value)
        if (!found) {
          throw Object.assign(new Error('Workspace is not in the allowlist'), { status: 404 })
        }
        if (found.source === 'config') {
          throw Object.assign(
            new Error('This workspace comes from the plugin configuration (cordis.patch.yml); remove it there'),
            { status: 400 },
          )
        }
        persistSettingsUpdate((d) => {
          d.allowWorkspaces = d.allowWorkspaces.filter(x => normalizeWorkspaceEntry(x).value !== entry.value)
        })
        publishStatus()
        return await settingsView(signal)
      }
      case 'rotateToken': {
        const rotated = rotateToken(staticConfig.stateDir)
        state.activeToken = rotated.token
        state.tokenUpdatedAt = rotated.updatedAt
        publishStatus()
        const view = await settingsView(signal)
        return { ...view, tokenRotated: true }
      }
      default:
        throw Object.assign(new Error(`Unknown action ${JSON.stringify(String(action ?? '').slice(0, 40))}`), { status: 400 })
    }
  }

  function registerSettingsRoutes(conn) {
    if (state.routesRegistered || typeof conn?.fetch?.register !== 'function') return
    state.routesRegistered = true

    const mount = (route) => registerEffect(
      () => conn.fetch.register({ requestBody: 'buffered', ...route }),
      `dsh-bridge: ${route.path}`,
    )

    mount({
      path: '/api/dsh-bridge.state',
      methods: ['GET'],
      fetch: async (request) => {
        try {
          const signal = request?.signal ? AbortSignal.any([request.signal, lifetime.signal]) : lifetime.signal
          return jsonResponse(await settingsView(signal))
        } catch (err) {
          return jsonResponse({ error: String(err?.message ?? err) }, 500)
        }
      },
    })

    mount({
      path: '/api/dsh-bridge.action',
      methods: ['POST'],
      fetch: async (request) => {
        const ct = request?.headers?.get?.('content-type') ?? ''
        if (!ct.toLowerCase().startsWith('application/json')) {
          return jsonResponse({ error: 'expected application/json' }, 415)
        }
        let body
        try {
          body = await request.json()
        } catch {
          return jsonResponse({ error: 'invalid JSON' }, 400)
        }
        try {
          const signal = request?.signal ? AbortSignal.any([request.signal, lifetime.signal]) : lifetime.signal
          const view = await handleSettingsAction(body, signal)
          return jsonResponse({ ok: true, ...view })
        } catch (err) {
          return jsonResponse({ error: String(err?.message ?? err) }, err?.status ?? 500)
        }
      },
    })
  }

  if (typeof ctx?.inject === 'function') {
    for (const cap of [...REQUIRED_CAPABILITIES, ...OPTIONAL_CAPABILITIES]) {
      ctx.inject([cap], (sub) => {
        state.services[cap] = sub[cap]
        if (cap === 'connection') registerSettingsRoutes(sub.connection)
        void reconcile()
        if (typeof sub?.effect === 'function') {
          sub.effect(() => () => {
            if (!state.disposed) {
              state.services[cap] = undefined
              void reconcile()
            }
          }, `dsh-bridge: watch ${cap}`)
        }
      })
    }
  }

  if (state.services.connection) {
    registerSettingsRoutes(state.services.connection)
  }

  publishStatus()
  return reconcile()
}
