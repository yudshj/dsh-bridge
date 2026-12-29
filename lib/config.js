import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const SESSION_ID_RE = /^session-[A-Za-z0-9._-]{1,128}$/
export const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
export const CLIENT_NAME_RE = /^[a-z0-9._-]{1,32}$/
export const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
export const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/

export const DEFAULT_CREATE_PRESET = 'workspace-write'
export const FULL_ACCESS_PRESET = 'danger-full-access'
export const PRESET_RANK = Object.freeze({ 'read-only': 0, [DEFAULT_CREATE_PRESET]: 1, [FULL_ACCESS_PRESET]: 2 })
export const ALLOWED_PRESETS = Object.freeze(Object.keys(PRESET_RANK))
export const SANDBOX_RANK = PRESET_RANK

export const PROMPT_MODES = Object.freeze(['steer', 'inject', 'queue'])
export const USER_PROMPT_MODES = Object.freeze(['steer', 'queue'])
export const DEFAULT_PROMPT_MODE = 'steer'
export const SENDER_ID_RE = /^[A-Za-z0-9._:@/-]{1,96}$/

export function isPromptMode(value) {
  return value === 'steer' || value === 'inject' || value === 'queue'
}

export function isUserPromptMode(value) {
  return value === 'steer' || value === 'queue'
}

/** `provider/model[:effort]`, the same format `list_sessions` reports. Model ids may contain "/". */
const MODEL_SPEC_RE = /^([A-Za-z0-9._-]{1,64})\/([A-Za-z0-9._/@-]{1,128})(?::([A-Za-z0-9._-]{1,32}))?$/

export function parseModelSpec(raw) {
  const match = typeof raw === 'string' ? MODEL_SPEC_RE.exec(raw.trim()) : null
  if (!match) throw new Error('dsh-bridge: "model" must be provider/model or provider/model:effort')
  return { provider: match[1], model: match[2], ...(match[3] ? { reasoningEffort: match[3] } : {}) }
}

export function normalizeSenderId(rawSender, client) {
  if (rawSender === undefined || rawSender === null) {
    return `external:${client}`
  }
  if (typeof rawSender !== 'string') {
    throw new Error('dsh-bridge: "sender" must be a non-empty string')
  }
  const trimmed = rawSender.trim()
  if (!trimmed || !SENDER_ID_RE.test(trimmed)) {
    throw new Error('dsh-bridge: "sender" must match ^[A-Za-z0-9._:@/-]{1,96}$')
  }
  return trimmed
}

const TOP_KEYS = new Set([
  'enabled',
  'allowAllSessions',
  'allowCreateSession',
  'allowSessions',
  'allowWorkspaces',
  'maxCreatePreset',
  'stateDir',
])
const SETTINGS_KEYS = new Set([
  'version',
  'enabled',
  'allowAllSessions',
  'allowCreateSession',
  'maxCreatePreset',
  'allowSessions',
  'allowWorkspaces',
  'updatedAt',
])
const MAX_ALLOW_ITEMS = 512

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const fieldName = k => JSON.stringify(String(k).slice(0, 48))

export function isAllowedPreset(value) {
  return typeof value === 'string' && Object.hasOwn(PRESET_RANK, value)
}

export function strictestPreset(...presets) {
  let chosen
  for (const p of presets) {
    if (p == null) continue
    if (!isAllowedPreset(p)) throw new Error(`dsh-bridge: unsupported preset ${fieldName(p)}`)
    if (chosen === undefined || PRESET_RANK[p] < PRESET_RANK[chosen]) chosen = p
  }
  return chosen ?? DEFAULT_CREATE_PRESET
}

export function sandboxWithin(sandbox, presetName) {
  return Object.hasOwn(SANDBOX_RANK, sandbox) && isAllowedPreset(presetName) && SANDBOX_RANK[sandbox] <= PRESET_RANK[presetName]
}

export function expandHome(p, home = os.homedir()) {
  if (typeof p !== 'string') return ''
  if (p === '~') return home
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2))
  return p
}

export function defaultStateDir(env = process.env, home = os.homedir()) {
  const override = typeof env?.DSH_BRIDGE_STATE_DIR === 'string' ? env.DSH_BRIDGE_STATE_DIR.trim() : ''
  if (override) return path.resolve(expandHome(override, home))
  return path.join(home, '.local', 'state', 'dsh-bridge')
}

export function normalizePathValue(p) {
  const resolved = path.resolve(p)
  if (resolved === '/' || /^[A-Za-z]:\\$/.test(resolved)) return resolved
  return resolved.replace(/[\\/]+$/, '')
}

export function cwdWithin(cwd, targetPath) {
  if (typeof cwd !== 'string' || !cwd.trim() || typeof targetPath !== 'string' || !targetPath.trim()) return false
  const c = normalizePathValue(cwd)
  const target = normalizePathValue(targetPath)
  if (target === '/') return c.startsWith('/')
  const sep = target.includes('\\') ? '\\' : '/'
  return c === target || c.startsWith(target + sep)
}

/**
 * Validate and normalize an allowWorkspaces entry (either a DSH workspaceId or an absolute path).
 * Never echoes invalid untrusted values in error messages.
 * @returns {{ value: string, kind: 'id' | 'path' }}
 */
export function normalizeWorkspaceEntry(raw, label = 'workspace') {
  if (typeof raw !== 'string') throw new Error(`dsh-bridge: ${label} must be a string`)
  const trimmed = raw.trim()
  if (!trimmed || /[\0\r\n]/.test(trimmed)) throw new Error(`dsh-bridge: ${label} must be a workspace ID or absolute path`)
  const expanded = expandHome(trimmed)
  if (path.isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded)) {
    return { value: normalizePathValue(expanded), kind: 'path' }
  }
  if (WORKSPACE_ID_RE.test(trimmed)) {
    return { value: trimmed, kind: 'id' }
  }
  throw new Error(`dsh-bridge: ${label} must be a valid workspace ID or absolute path`)
}

export function normalizeSessionId(raw, label = 'sessionId') {
  if (typeof raw !== 'string') throw new Error(`dsh-bridge: ${label} must be a string`)
  const trimmed = raw.trim()
  if (!SESSION_ID_RE.test(trimmed)) {
    throw new Error(`dsh-bridge: ${label} must match session-<id>`)
  }
  return trimmed
}

/**
 * Strictly decode the Cordis plugin row configuration.
 * Only missing (undefined/null) fields receive defaults.
 */
export function resolveConfig(raw = {}, { env = process.env } = {}) {
  const fail = msg => { throw new Error(`dsh-bridge: ${msg}`) }
  if (raw == null) raw = {}
  if (!isPlainObject(raw)) fail('config must be an object')
  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.has(key) && !key.startsWith('$')) fail(`unknown config field ${fieldName(key)}`)
  }

  const enabled = raw.enabled ?? false
  if (typeof enabled !== 'boolean') fail('"enabled" must be true or false')

  const allowAllSessions = raw.allowAllSessions ?? false
  if (typeof allowAllSessions !== 'boolean') fail('"allowAllSessions" must be true or false')

  const allowCreateSession = raw.allowCreateSession ?? false
  if (typeof allowCreateSession !== 'boolean') fail('"allowCreateSession" must be true or false')

  const maxCreatePreset = raw.maxCreatePreset ?? DEFAULT_CREATE_PRESET
  if (typeof maxCreatePreset !== 'string' || !isAllowedPreset(maxCreatePreset)) {
    fail(`"maxCreatePreset" must be one of ${ALLOWED_PRESETS.join(', ')}`)
  }

  if (raw.stateDir != null && (typeof raw.stateDir !== 'string' || !raw.stateDir.trim() || /[\0\r\n]/.test(raw.stateDir))) {
    fail('"stateDir" must be a non-empty string')
  }
  const stateDir = raw.stateDir != null
    ? path.resolve(expandHome(raw.stateDir.trim()))
    : defaultStateDir(env)

  const allowSessionsRaw = raw.allowSessions ?? []
  if (!Array.isArray(allowSessionsRaw)) fail('"allowSessions" must be an array')
  if (allowSessionsRaw.length > MAX_ALLOW_ITEMS) fail(`"allowSessions" may list at most ${MAX_ALLOW_ITEMS} sessions`)
  const allowSessions = []
  const seenSessions = new Set()
  for (let i = 0; i < allowSessionsRaw.length; i++) {
    const id = normalizeSessionId(allowSessionsRaw[i], `allowSessions[${i}]`)
    if (!seenSessions.has(id)) {
      seenSessions.add(id)
      allowSessions.push(id)
    }
  }

  const allowWorkspacesRaw = raw.allowWorkspaces ?? []
  if (!Array.isArray(allowWorkspacesRaw)) fail('"allowWorkspaces" must be an array')
  if (allowWorkspacesRaw.length > MAX_ALLOW_ITEMS) fail(`"allowWorkspaces" may list at most ${MAX_ALLOW_ITEMS} workspaces`)
  const allowWorkspaces = []
  const workspaceKinds = new Map()
  for (let i = 0; i < allowWorkspacesRaw.length; i++) {
    const entry = normalizeWorkspaceEntry(allowWorkspacesRaw[i], `allowWorkspaces[${i}]`)
    if (!workspaceKinds.has(entry.value)) {
      workspaceKinds.set(entry.value, entry.kind)
      allowWorkspaces.push(entry.value)
    }
  }

  return Object.freeze({
    enabled,
    allowAllSessions,
    allowCreateSession,
    maxCreatePreset,
    // An omitted preset starts at workspace-write but lets the owner opt in via Settings.
    maxCreatePresetCeiling: raw.maxCreatePreset ?? FULL_ACCESS_PRESET,
    stateDir,
    allowSessions: Object.freeze(allowSessions),
    allowWorkspaces: Object.freeze(allowWorkspaces),
    workspaceKinds,
  })
}

export const tokenPathOf = stateDir => path.join(stateDir, 'token')
export const socketPathOf = stateDir => path.join(stateDir, 'bridge.sock')
export const settingsPathOf = stateDir => path.join(stateDir, 'settings.json')
export const statusPathOf = stateDir => path.join(stateDir, 'status.json')
export const createdSessionsPathOf = stateDir => path.join(stateDir, 'created-sessions.json')

export function ensurePrivateDirSync(dirPath, platform = process.platform) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  if (platform !== 'win32') {
    const st = fs.lstatSync(dirPath)
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new Error(`dsh-bridge: state directory ${path.basename(dirPath)} is not a real directory`)
    }
    if ((st.mode & 0o777) !== 0o700) {
      fs.chmodSync(dirPath, 0o700)
    }
  }
}

/**
 * Atomic file write: mkdir 0700 -> exclusive temp file 0600 -> write -> fsync -> chmod -> rename -> dir fsync.
 */
export function writeAtomicSync(filePath, content, { mode = 0o600, platform = process.platform } = {}) {
  const dir = path.dirname(filePath)
  ensurePrivateDirSync(dir, platform)
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  let fd
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode)
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
    fs.writeFileSync(fd, buf)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    if (platform !== 'win32') fs.chmodSync(tmp, mode)
    fs.renameSync(tmp, filePath)
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
    try { fs.unlinkSync(tmp) } catch {}
    throw err
  }
  if (platform !== 'win32') {
    let dirFd
    try {
      dirFd = fs.openSync(dir, fs.constants.O_RDONLY)
      fs.fsyncSync(dirFd)
    } catch {
      // Some virtual filesystems do not support directory fsync.
    } finally {
      if (dirFd !== undefined) {
        try { fs.closeSync(dirFd) } catch {}
      }
    }
  }
}

function assertPrivateRegularFile(filePath, label, platform = process.platform) {
  const st = fs.lstatSync(filePath)
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`dsh-bridge: ${label} is not a regular file`)
  }
  if (platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new Error(`dsh-bridge: ${label} must be private (chmod 600)`)
  }
  return st
}

export function emptySettings() {
  return {
    version: 1,
    enabled: null,
    allowAllSessions: null,
    allowCreateSession: null,
    maxCreatePreset: null,
    allowSessions: [],
    allowWorkspaces: [],
    updatedAt: null,
  }
}

/**
 * Load persisted UI overrides from `<stateDir>/settings.json`.
 * Missing file returns empty overrides; malformed or insecure file throws (fail-closed).
 */
export function loadSettings(stateDir, { platform = process.platform } = {}) {
  const file = settingsPathOf(stateDir)
  let st
  try {
    st = assertPrivateRegularFile(file, 'settings.json', platform)
  } catch (err) {
    if (err?.code === 'ENOENT') return emptySettings()
    throw err
  }
  if (st.size > 256 * 1024) throw new Error('dsh-bridge: settings.json is too large')
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    throw new Error('dsh-bridge: settings.json is not valid JSON')
  }
  if (!isPlainObject(parsed)) throw new Error('dsh-bridge: settings.json must hold a JSON object')
  for (const k of Object.keys(parsed)) {
    if (!SETTINGS_KEYS.has(k)) throw new Error(`dsh-bridge: unknown field ${fieldName(k)} in settings.json`)
  }
  if (parsed.version != null && parsed.version !== 1) {
    throw new Error('dsh-bridge: unsupported settings.json version')
  }
  if (parsed.enabled != null && typeof parsed.enabled !== 'boolean') {
    throw new Error('dsh-bridge: "enabled" in settings.json must be boolean or null')
  }
  if (parsed.allowAllSessions != null && typeof parsed.allowAllSessions !== 'boolean') {
    throw new Error('dsh-bridge: "allowAllSessions" in settings.json must be boolean or null')
  }
  if (parsed.allowCreateSession != null && typeof parsed.allowCreateSession !== 'boolean') {
    throw new Error('dsh-bridge: "allowCreateSession" in settings.json must be boolean or null')
  }
  if (parsed.maxCreatePreset != null && !isAllowedPreset(parsed.maxCreatePreset)) {
    throw new Error(`dsh-bridge: "maxCreatePreset" in settings.json must be one of ${ALLOWED_PRESETS.join(', ')}`)
  }

  const allowSessions = []
  const seenS = new Set()
  if (parsed.allowSessions != null) {
    if (!Array.isArray(parsed.allowSessions) || parsed.allowSessions.length > MAX_ALLOW_ITEMS) {
      throw new Error('dsh-bridge: "allowSessions" in settings.json must be an array')
    }
    for (let i = 0; i < parsed.allowSessions.length; i++) {
      const id = normalizeSessionId(parsed.allowSessions[i], `settings.allowSessions[${i}]`)
      if (!seenS.has(id)) {
        seenS.add(id)
        allowSessions.push(id)
      }
    }
  }

  const allowWorkspaces = []
  const seenW = new Set()
  if (parsed.allowWorkspaces != null) {
    if (!Array.isArray(parsed.allowWorkspaces) || parsed.allowWorkspaces.length > MAX_ALLOW_ITEMS) {
      throw new Error('dsh-bridge: "allowWorkspaces" in settings.json must be an array')
    }
    for (let i = 0; i < parsed.allowWorkspaces.length; i++) {
      const entry = normalizeWorkspaceEntry(parsed.allowWorkspaces[i], `settings.allowWorkspaces[${i}]`)
      if (!seenW.has(entry.value)) {
        seenW.add(entry.value)
        allowWorkspaces.push(entry.value)
      }
    }
  }

  return {
    version: 1,
    enabled: parsed.enabled ?? null,
    allowAllSessions: parsed.allowAllSessions ?? null,
    allowCreateSession: parsed.allowCreateSession ?? null,
    maxCreatePreset: parsed.maxCreatePreset ?? null,
    allowSessions,
    allowWorkspaces,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
  }
}

export function saveSettings(stateDir, next, { platform = process.platform, now = () => new Date().toISOString() } = {}) {
  const normalized = {
    version: 1,
    enabled: typeof next.enabled === 'boolean' ? next.enabled : null,
    allowAllSessions: typeof next.allowAllSessions === 'boolean' ? next.allowAllSessions : null,
    allowCreateSession: typeof next.allowCreateSession === 'boolean' ? next.allowCreateSession : null,
    maxCreatePreset: next.maxCreatePreset != null ? strictestPreset(next.maxCreatePreset) : null,
    allowSessions: [...new Set((next.allowSessions ?? []).map((s, i) => normalizeSessionId(s, `allowSessions[${i}]`)))],
    allowWorkspaces: [...new Set((next.allowWorkspaces ?? []).map((w, i) => normalizeWorkspaceEntry(w, `allowWorkspaces[${i}]`).value))],
    updatedAt: now(),
  }
  writeAtomicSync(settingsPathOf(stateDir), JSON.stringify(normalized, null, 2) + '\n', { mode: 0o600, platform })
  return normalized
}

/**
 * Merge static Cordis row config with persisted Settings UI overrides.
 * Static items carry `source: 'config'`; UI-only items carry `source: 'ui'`.
 * Static `maxCreatePreset` acts as an upper security ceiling that UI cannot widen.
 */
export function mergeConfig(staticConfig, settings = emptySettings()) {
  const enabledFromUi = typeof settings.enabled === 'boolean'
  const enabled = enabledFromUi ? settings.enabled : staticConfig.enabled

  const allFromUi = typeof settings.allowAllSessions === 'boolean'
  const allowAllSessions = allFromUi ? settings.allowAllSessions : staticConfig.allowAllSessions

  const createFromUi = typeof settings.allowCreateSession === 'boolean'
  const allowCreateSession = createFromUi ? settings.allowCreateSession : staticConfig.allowCreateSession

  const presetFromUi = isAllowedPreset(settings.maxCreatePreset)
  const maxCreatePresetCeiling = staticConfig.maxCreatePresetCeiling ?? staticConfig.maxCreatePreset
  const maxCreatePreset = presetFromUi
    ? strictestPreset(maxCreatePresetCeiling, settings.maxCreatePreset)
    : staticConfig.maxCreatePreset

  const sessionEntries = []
  const allowSessionsSet = new Set()
  for (const id of staticConfig.allowSessions) {
    allowSessionsSet.add(id)
    sessionEntries.push({ id, source: 'config' })
  }
  for (const id of settings.allowSessions ?? []) {
    if (!allowSessionsSet.has(id)) {
      allowSessionsSet.add(id)
      sessionEntries.push({ id, source: 'ui' })
    }
  }

  const workspaceEntries = []
  const allowWorkspacesSet = new Set()
  for (const value of staticConfig.allowWorkspaces) {
    allowWorkspacesSet.add(value)
    const kind = staticConfig.workspaceKinds?.get(value) ?? normalizeWorkspaceEntry(value).kind
    workspaceEntries.push({ value, kind, source: 'config' })
  }
  for (const raw of settings.allowWorkspaces ?? []) {
    const entry = normalizeWorkspaceEntry(raw)
    if (!allowWorkspacesSet.has(entry.value)) {
      allowWorkspacesSet.add(entry.value)
      workspaceEntries.push({ value: entry.value, kind: entry.kind, source: 'ui' })
    }
  }

  return {
    stateDir: staticConfig.stateDir,
    enabled,
    enabledSource: enabledFromUi ? 'ui' : 'config',
    staticEnabled: staticConfig.enabled,
    allowAllSessions,
    allowAllSessionsSource: allFromUi ? 'ui' : 'config',
    staticAllowAllSessions: staticConfig.allowAllSessions,
    allowCreateSession,
    allowCreateSessionSource: createFromUi ? 'ui' : 'config',
    staticAllowCreateSession: staticConfig.allowCreateSession,
    maxCreatePreset,
    maxCreatePresetCeiling,
    maxCreatePresetSource: presetFromUi ? 'ui' : 'config',
    sessionEntries,
    workspaceEntries,
    allowSessions: [...allowSessionsSet],
    allowSessionsSet,
    allowWorkspaces: [...allowWorkspacesSet],
    allowWorkspacesSet,
  }
}

export function generateToken() {
  return crypto.randomBytes(32).toString('base64url')
}

export function readToken(stateDir, { platform = process.platform } = {}) {
  const file = tokenPathOf(stateDir)
  const st = assertPrivateRegularFile(file, 'token', platform)
  if (st.size > 1024) throw new Error('dsh-bridge: token file is too large')
  const token = fs.readFileSync(file, 'utf8').trim()
  if (!TOKEN_RE.test(token)) throw new Error('dsh-bridge: token file does not hold a valid token')
  return { token, updatedAt: st.mtime.toISOString() }
}

export function rotateToken(stateDir, { platform = process.platform, now = () => new Date().toISOString() } = {}) {
  const token = generateToken()
  writeAtomicSync(tokenPathOf(stateDir), token + '\n', { mode: 0o600, platform })
  return { token, updatedAt: now() }
}

export function ensureToken(stateDir, { platform = process.platform, now = () => new Date().toISOString() } = {}) {
  try {
    return readToken(stateDir, { platform })
  } catch (err) {
    if (err?.code === 'ENOENT') return rotateToken(stateDir, { platform, now })
    throw err
  }
}

/**
 * Constant-time Bearer token check. Never logs or echoes either token.
 */
export function verifyBearerToken(authorizationHeader, expectedToken) {
  if (typeof expectedToken !== 'string' || !TOKEN_RE.test(expectedToken)) return false
  if (typeof authorizationHeader !== 'string') return false
  const m = /^Bearer ([A-Za-z0-9_-]{1,256})$/.exec(authorizationHeader.trim())
  if (!m) return false
  const candidate = m[1]
  const a = crypto.createHash('sha256').update(candidate, 'utf8').digest()
  const b = crypto.createHash('sha256').update(expectedToken, 'utf8').digest()
  const digestEqual = crypto.timingSafeEqual(a, b)
  return digestEqual && Buffer.byteLength(candidate, 'utf8') === Buffer.byteLength(expectedToken, 'utf8')
}

export function writeStatusFile(stateDir, payload, { platform = process.platform } = {}) {
  try {
    const body = JSON.stringify({
      pid: process.pid,
      at: new Date().toISOString(),
      ...payload,
    }, null, 2) + '\n'
    writeAtomicSync(statusPathOf(stateDir), body, { mode: 0o600, platform })
  } catch {
    // Best-effort status diagnostic file.
  }
}

export function loadCreatedSessions(stateDir, { platform = process.platform } = {}) {
  const file = createdSessionsPathOf(stateDir)
  let st
  try {
    st = assertPrivateRegularFile(file, 'created-sessions.json', platform)
  } catch (err) {
    if (err?.code === 'ENOENT') return new Map()
    return new Map()
  }
  if (st.size > 512 * 1024) return new Map()
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    const map = new Map()
    if (!Array.isArray(j?.sessions)) return map
    for (const item of j.sessions) {
      if (item && SESSION_ID_RE.test(item.sessionId ?? '') && WORKSPACE_ID_RE.test(item.workspaceId ?? '')) {
        map.set(item.sessionId, {
          sessionId: item.sessionId,
          workspaceId: item.workspaceId,
          client: CLIENT_NAME_RE.test(item.client ?? '') ? item.client : 'external',
          preset: isAllowedPreset(item.preset) ? item.preset : null,
          createdAt: typeof item.createdAt === 'string' ? item.createdAt : null,
        })
      }
    }
    return map
  } catch {
    return new Map()
  }
}

export function saveCreatedSessions(stateDir, map, { platform = process.platform } = {}) {
  const entries = [...map.values()].slice(-MAX_ALLOW_ITEMS)
  writeAtomicSync(
    createdSessionsPathOf(stateDir),
    JSON.stringify({ version: 1, sessions: entries }, null, 2) + '\n',
    { mode: 0o600, platform },
  )
}
