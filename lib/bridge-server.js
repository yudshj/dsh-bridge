import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { CLIENT_NAME_RE, SESSION_ID_RE, WORKSPACE_ID_RE, ensurePrivateDirSync, verifyBearerToken } from './config.js'
import { bridgeError } from './dsh-adapter.js'

export const MAX_BODY_BYTES = 1_048_576 // 1 MiB hard cap
export const BRIDGE_METHODS = Object.freeze([
  'health',
  'list_sessions',
  'session_status',
  'send_prompt',
  'wait_turn',
  'cancel_turn',
  'create_session',
  'duplex_post',
  'duplex_messages',
  'duplex_wait',
])
const METHOD_SET = new Set(BRIDGE_METHODS)
const SSE_HEARTBEAT_MS = 15_000

function maxSocketPathBytes(platform = process.platform) {
  return platform === 'darwin' ? 103 : 107
}

function probeLiveSocket(socketPath, timeoutMs = 350) {
  return new Promise((resolve) => {
    let settled = false
    const done = alive => {
      if (settled) return
      settled = true
      try { sock.destroy() } catch {}
      resolve(alive)
    }
    const sock = net.connect({ path: socketPath })
    sock.setTimeout(timeoutMs, () => done(true))
    sock.once('connect', () => done(true))
    sock.once('error', (err) => {
      if (err?.code === 'ECONNREFUSED' || err?.code === 'ENOENT') done(false)
      else done(true)
    })
  })
}

function sanitizeAuditSessionId(params, result) {
  const candidate = params?.sessionId ?? params?.session_id ?? result?.sessionId ?? result?.message?.sessionId
  return typeof candidate === 'string' && SESSION_ID_RE.test(candidate.trim()) ? candidate.trim() : null
}

function sanitizeAuditWorkspace(params, result) {
  const candidate = result?.workspaceId ?? params?.workspace ?? params?.workspaceId
  if (typeof candidate !== 'string') return null
  const trimmed = candidate.trim()
  if (WORKSPACE_ID_RE.test(trimmed)) return trimmed
  if (path.isAbsolute(trimmed)) return `<path:${path.basename(trimmed) || '/'}>`
  return null
}

function jsonRpcErrorCode(code, status) {
  if (code === 'INVALID_JSON') return -32700
  if (code === 'INVALID_RPC') return -32600
  if (code === 'UNKNOWN_METHOD') return -32601
  if (status === 400) return -32602
  return -32000
}

function createRateLimiter({ capacity = 180, refillPerSec = 60, now = Date.now } = {}) {
  const buckets = new Map()
  return function allow(client) {
    const t = now()
    let b = buckets.get(client)
    if (!b) {
      if (buckets.size >= 256) {
        const oldestKey = buckets.keys().next().value
        buckets.delete(oldestKey)
      }
      b = { tokens: capacity, at: t }
      buckets.set(client, b)
    } else {
      const elapsedSec = Math.max(0, (t - b.at) / 1000)
      b.tokens = Math.min(capacity, b.tokens + elapsedSec * refillPerSec)
      b.at = t
    }
    if (b.tokens < 1) return false
    b.tokens -= 1
    return true
  }
}

function readBoundedBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const hardCutBytes = maxBytes * 4
    const declared = req.headers['content-length']
    let tooLarge = false
    if (declared !== undefined) {
      const len = Number(declared)
      if (!Number.isFinite(len) || len < 0) {
        reject(bridgeError('BAD_CONTENT_LENGTH', 'Invalid Content-Length header', 400))
        return
      }
      if (len > maxBytes) {
        if (len > hardCutBytes) {
          reject(bridgeError('PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes`, 413))
          return
        }
        tooLarge = true
      }
    }
    const chunks = []
    let total = 0
    let failed = false
    req.on('data', (chunk) => {
      if (failed) return
      total += chunk.length
      if (total > hardCutBytes) {
        failed = true
        reject(bridgeError('PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes`, 413))
        req.socket?.destroy()
        return
      }
      if (total > maxBytes) {
        tooLarge = true
        chunks.length = 0 // Free buffered chunks immediately; drain remainder up to hardCutBytes.
        return
      }
      if (!tooLarge) chunks.push(chunk)
    })
    req.on('end', () => {
      if (failed) return
      if (tooLarge) {
        reject(bridgeError('PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes`, 413))
        return
      }
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (err) => {
      if (!failed) {
        failed = true
        reject(err)
      }
    })
  })
}

function queryToDuplexParams(searchParams, reqHeaders = {}) {
  const out = {}
  if (searchParams.has('channel')) out.channel = searchParams.get('channel')
  if (searchParams.has('afterSeq')) {
    const n = Number(searchParams.get('afterSeq'))
    out.afterSeq = Number.isNaN(n) ? searchParams.get('afterSeq') : n
  } else if (typeof reqHeaders['last-event-id'] === 'string' && reqHeaders['last-event-id'].trim()) {
    const n = Number(reqHeaders['last-event-id'].trim())
    if (Number.isSafeInteger(n) && n >= 0) out.afterSeq = n
  }
  if (searchParams.has('limit')) {
    const n = Number(searchParams.get('limit'))
    out.limit = Number.isNaN(n) ? searchParams.get('limit') : n
  }
  if (searchParams.has('timeoutMs')) {
    const n = Number(searchParams.get('timeoutMs'))
    out.timeoutMs = Number.isNaN(n) ? searchParams.get('timeoutMs') : n
  }
  if (searchParams.has('to')) out.to = searchParams.get('to')
  return out
}

/**
 * Local-only Unix domain socket HTTP/JSON, JSON-RPC 2.0, and SSE server.
 * Never binds TCP, never logs tokens or prompt/message bodies.
 */
export function createBridgeServer({
  socketPath,
  getToken,
  handlers,
  getDuplexBus = () => null,
  auditLimit = 100,
  rateLimit,
  platform = process.platform,
  now = Date.now,
  log = () => {},
} = {}) {
  if (typeof socketPath !== 'string' || !path.isAbsolute(socketPath)) {
    throw new Error('dsh-bridge: socketPath must be an absolute path')
  }
  if (typeof getToken !== 'function') {
    throw new Error('dsh-bridge: getToken function is required')
  }
  if (!handlers || typeof handlers !== 'object') {
    throw new Error('dsh-bridge: handlers map is required')
  }

  const allowRate = createRateLimiter({ ...rateLimit, now })
  const audit = []
  let auditSeq = 0
  let server = null
  let ownsSocket = false
  let starting = null
  const connections = new Set()

  function recordAudit({ client, action, sessionId = null, workspaceId = null, status, code, startedAt }) {
    const entry = {
      id: ++auditSeq,
      at: new Date(now()).toISOString(),
      client: typeof client === 'string' && CLIENT_NAME_RE.test(client) ? client : 'unknown',
      action: typeof action === 'string' ? action.slice(0, 40) : 'unknown',
      sessionId,
      workspaceId,
      status,
      code,
      durationMs: Math.max(0, now() - startedAt),
    }
    audit.push(entry)
    if (audit.length > auditLimit) audit.splice(0, audit.length - auditLimit)
  }

  function sendJson(res, status, payload, extraHeaders = {}) {
    const body = Buffer.from(JSON.stringify(payload) + '\n', 'utf8')
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'no-store',
      ...extraHeaders,
    })
    res.end(body)
  }

  async function dispatch(method, params, { client, signal }) {
    if (!METHOD_SET.has(method)) {
      throw bridgeError('UNKNOWN_METHOD', `Unknown bridge method ${JSON.stringify(String(method).slice(0, 40))}`, 404)
    }
    const fn = handlers[method]
    if (typeof fn !== 'function') {
      throw bridgeError('METHOD_UNIMPLEMENTED', `Bridge method "${method}" is unavailable`, 501)
    }
    if ((params !== null && typeof params !== 'object') || Array.isArray(params)) {
      throw bridgeError('INVALID_PARAMS', 'Method params must be a JSON object', 400)
    }
    return await fn(params ?? {}, { client, signal })
  }

  function handleSseStream(req, res, searchParams, { client, startedAt }) {
    const bus = getDuplexBus()
    if (!bus) {
      recordAudit({ client, action: 'duplex_stream', status: 503, code: 'BRIDGE_NOT_READY', startedAt })
      sendJson(res, 503, { ok: false, error: { code: 'BRIDGE_NOT_READY', message: 'Duplex bus is not active' } })
      return
    }
    const params = queryToDuplexParams(searchParams, req.headers)
    const bufferedDuringInit = []
    let streamingLive = false
    let closed = false
    let unsubscribe = () => {}
    let pingTimer = null

    const writeFrame = (msg) => {
      if (closed || res.writableEnded) return
      res.write(`id: ${msg.seq}\nevent: message\ndata: ${JSON.stringify(msg)}\n\n`)
    }

    const closeStream = () => {
      if (closed) return
      closed = true
      if (pingTimer) clearInterval(pingTimer)
      pingTimer = null
      try { unsubscribe() } catch {}
      if (!res.writableEnded) {
        try { res.end() } catch {}
      }
    }

    try {
      unsubscribe = bus.subscribeStream({
        channel: params.channel,
        afterSeq: params.afterSeq ?? 0,
        to: params.to,
        onMessage(msg) {
          if (!streamingLive) bufferedDuringInit.push(msg)
          else writeFrame(msg)
        },
        onClose: closeStream,
      })
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 400
      const code = typeof err?.code === 'string' ? err.code : 'INVALID_STREAM_REQUEST'
      recordAudit({ client, action: 'duplex_stream', status, code, startedAt })
      sendJson(res, status, { ok: false, error: { code, message: String(err?.message ?? 'Invalid stream parameters') } })
      return
    }

    req.socket?.setTimeout?.(0)
    req.socket?.setNoDelay?.(true)
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()
    res.write(': connected\n\n')
    recordAudit({ client, action: 'duplex_stream', status: 200, code: 'STREAM_OPEN', startedAt })

    for (const msg of bufferedDuringInit.splice(0)) {
      writeFrame(msg)
    }
    streamingLive = true

    pingTimer = setInterval(() => {
      if (closed || res.writableEnded) {
        closeStream()
        return
      }
      try {
        res.write(': ping\n\n')
      } catch {
        closeStream()
      }
    }, SSE_HEARTBEAT_MS)
    pingTimer.unref?.()

    req.on('aborted', closeStream)
    req.on('close', closeStream)
    res.on('close', closeStream)
    res.on('error', closeStream)
  }

  async function handleRequest(req, res) {
    const startedAt = now()
    const rawClient = req.headers['x-dsh-bridge-client']
    const clientHeader = Array.isArray(rawClient) ? rawClient[0] : rawClient
    const client = clientHeader === undefined || clientHeader === '' ? 'cli' : String(clientHeader).trim()

    let url
    try {
      url = new URL(req.url || '/', 'http://localhost')
    } catch {
      recordAudit({ client: 'unknown', action: 'bad_url', status: 400, code: 'BAD_URL', startedAt })
      sendJson(res, 400, { ok: false, error: { code: 'BAD_URL', message: 'Invalid request URL' } })
      return
    }

    const pathname = url.pathname
    const inferredAction = pathname === '/rpc'
      ? 'rpc'
      : pathname.startsWith('/v1/')
        ? pathname.slice(4).replace(/\//g, '_')
        : pathname

    // 1. Constant-time Bearer token check BEFORE reading body.
    let expectedToken = ''
    try {
      expectedToken = getToken()
    } catch {
      expectedToken = ''
    }
    if (!verifyBearerToken(req.headers.authorization, expectedToken)) {
      req.resume()
      recordAudit({ client, action: inferredAction, status: 401, code: 'UNAUTHORIZED', startedAt })
      sendJson(
        res,
        401,
        { ok: false, error: { code: 'UNAUTHORIZED', message: 'Valid Bearer token required' } },
        { 'www-authenticate': 'Bearer realm="dsh-bridge"' },
      )
      return
    }

    // 2. Client name validation.
    if (!CLIENT_NAME_RE.test(client)) {
      req.resume()
      recordAudit({ client: 'invalid', action: inferredAction, status: 400, code: 'INVALID_CLIENT', startedAt })
      sendJson(res, 400, {
        ok: false,
        error: { code: 'INVALID_CLIENT', message: 'X-DSH-Bridge-Client must match ^[a-z0-9._-]{1,32}$' },
      })
      return
    }

    // 3. Per-client rate limit.
    if (!allowRate(client)) {
      req.resume()
      recordAudit({ client, action: inferredAction, status: 429, code: 'RATE_LIMITED', startedAt })
      sendJson(
        res,
        429,
        { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many bridge requests; retry shortly' } },
        { 'retry-after': '1' },
      )
      return
    }

    const ac = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) ac.abort()
    }
    req.on('aborted', onClose)
    res.on('close', onClose)

    // GET endpoints: /v1/health, /v1/sessions, /v1/sessions/:id[/status], /v1/duplex/messages, /v1/duplex/wait, /v1/duplex/stream
    if (req.method === 'GET') {
      if (pathname === '/v1/duplex/stream') {
        req.off('aborted', onClose)
        res.off('close', onClose)
        handleSseStream(req, res, url.searchParams, { client, startedAt })
        return
      }

      const sessionStatusMatch = /^\/v1\/sessions\/([^/]+)(?:\/status)?$/.exec(pathname)
      const getMethod = pathname === '/v1/health'
        ? 'health'
        : pathname === '/v1/sessions'
          ? 'list_sessions'
          : sessionStatusMatch
            ? 'session_status'
            : pathname === '/v1/duplex/messages'
              ? 'duplex_messages'
              : pathname === '/v1/duplex/wait'
                ? 'duplex_wait'
                : null

      if (!getMethod) {
        req.resume()
        recordAudit({ client, action: inferredAction, status: 404, code: 'NOT_FOUND', startedAt })
        sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Route not found' } })
        return
      }

      let decodedSid = null
      if (sessionStatusMatch) {
        try { decodedSid = decodeURIComponent(sessionStatusMatch[1]) } catch { decodedSid = sessionStatusMatch[1] }
      }
      const params = getMethod === 'health' || getMethod === 'list_sessions'
        ? {}
        : sessionStatusMatch
          ? { sessionId: decodedSid }
          : queryToDuplexParams(url.searchParams, req.headers)
      try {
        const result = await dispatch(getMethod, params, { client, signal: ac.signal })
        recordAudit({
          client,
          action: getMethod,
          sessionId: sanitizeAuditSessionId(params, result),
          status: 200,
          code: 'OK',
          startedAt,
        })
        sendJson(res, 200, { ok: true, result })
      } catch (err) {
        const status = Number.isInteger(err?.status) ? err.status : 500
        const code = typeof err?.code === 'string' ? err.code : 'INTERNAL_ERROR'
        recordAudit({
          client,
          action: getMethod,
          sessionId: sanitizeAuditSessionId(params, null),
          status,
          code,
          startedAt,
        })
        sendJson(res, status, { ok: false, error: { code, message: String(err?.message ?? 'Internal error') } })
      }
      return
    }

    if (req.method !== 'POST') {
      req.resume()
      recordAudit({ client, action: inferredAction, status: 405, code: 'METHOD_NOT_ALLOWED', startedAt })
      sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Expected GET or POST' } }, { allow: 'GET, POST' })
      return
    }

    const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
    if (!contentType.startsWith('application/json')) {
      req.resume()
      recordAudit({ client, action: inferredAction, status: 415, code: 'UNSUPPORTED_MEDIA_TYPE', startedAt })
      sendJson(res, 415, { ok: false, error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Expected Content-Type: application/json' } })
      return
    }

    let rawBody
    try {
      rawBody = await readBoundedBody(req, MAX_BODY_BYTES)
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 400
      const code = typeof err?.code === 'string' ? err.code : 'READ_ERROR'
      recordAudit({ client, action: inferredAction, status, code, startedAt })
      sendJson(
        res,
        status,
        { ok: false, error: { code, message: String(err?.message ?? 'Failed to read body') } },
        status === 413 ? { connection: 'close' } : {},
      )
      return
    }

    let parsed
    try {
      parsed = rawBody.trim() ? JSON.parse(rawBody) : {}
    } catch {
      recordAudit({ client, action: inferredAction, status: 400, code: 'INVALID_JSON', startedAt })
      if (pathname === '/rpc') {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Invalid JSON', data: { code: 'INVALID_JSON', status: 400 } },
        })
      } else {
        sendJson(res, 400, { ok: false, error: { code: 'INVALID_JSON', message: 'Invalid JSON body' } })
      }
      return
    }

    // JSON-RPC 2.0 endpoint: POST /rpc
    if (pathname === '/rpc') {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string') {
        recordAudit({ client, action: 'rpc', status: 400, code: 'INVALID_RPC', startedAt })
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: parsed?.id ?? null,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request', data: { code: 'INVALID_RPC', status: 400 } },
        })
        return
      }
      const rpcId = parsed.id ?? null
      const method = parsed.method
      const params = parsed.params ?? {}
      try {
        const result = await dispatch(method, params, { client, signal: ac.signal })
        recordAudit({
          client,
          action: method,
          sessionId: sanitizeAuditSessionId(params, result),
          workspaceId: sanitizeAuditWorkspace(params, result),
          status: 200,
          code: 'OK',
          startedAt,
        })
        sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, result })
      } catch (err) {
        const status = Number.isInteger(err?.status) ? err.status : 500
        const code = typeof err?.code === 'string' ? err.code : 'INTERNAL_ERROR'
        recordAudit({
          client,
          action: method,
          sessionId: sanitizeAuditSessionId(params, null),
          workspaceId: sanitizeAuditWorkspace(params, null),
          status,
          code,
          startedAt,
        })
        sendJson(res, status, {
          jsonrpc: '2.0',
          id: rpcId,
          error: {
            code: jsonRpcErrorCode(code, status),
            message: String(err?.message ?? 'Internal bridge error'),
            data: { code, status },
          },
        })
      }
      return
    }

    // REST JSON endpoints: POST /v1/sessions/:id/{prompt,wait,cancel,status}, POST /v1/sessions, POST /v1/duplex/post, and POST /v1/<method>
    if (pathname.startsWith('/v1/')) {
      const sessionActionMatch = /^\/v1\/sessions\/([^/]+)\/(prompt|wait|cancel|status)$/.exec(pathname)
      let method
      let effectiveParams = parsed
      if (sessionActionMatch) {
        let sid
        try { sid = decodeURIComponent(sessionActionMatch[1]) } catch { sid = sessionActionMatch[1] }
        const sub = sessionActionMatch[2]
        method = sub === 'prompt'
          ? 'send_prompt'
          : sub === 'wait'
            ? 'wait_turn'
            : sub === 'cancel'
              ? 'cancel_turn'
              : 'session_status'
        effectiveParams = (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
          ? { ...parsed, sessionId: sid }
          : parsed
      } else if (pathname === '/v1/sessions') {
        method = 'create_session'
      } else if (pathname === '/v1/duplex/post') {
        method = 'duplex_post'
      } else {
        method = pathname.slice(4)
      }
      try {
        const result = await dispatch(method, effectiveParams, { client, signal: ac.signal })
        recordAudit({
          client,
          action: method,
          sessionId: sanitizeAuditSessionId(effectiveParams, result),
          workspaceId: sanitizeAuditWorkspace(effectiveParams, result),
          status: 200,
          code: 'OK',
          startedAt,
        })
        sendJson(res, 200, { ok: true, result })
      } catch (err) {
        const status = Number.isInteger(err?.status) ? err.status : 500
        const code = typeof err?.code === 'string' ? err.code : 'INTERNAL_ERROR'
        recordAudit({
          client,
          action: method,
          sessionId: sanitizeAuditSessionId(effectiveParams, null),
          workspaceId: sanitizeAuditWorkspace(effectiveParams, null),
          status,
          code,
          startedAt,
        })
        sendJson(res, status, {
          ok: false,
          error: { code, message: String(err?.message ?? 'Internal bridge error') },
        })
      }
      return
    }

    recordAudit({ client, action: inferredAction, status: 404, code: 'NOT_FOUND', startedAt })
    sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Route not found' } })
  }

  async function start() {
    if (server?.listening) return
    if (starting) return await starting

    starting = (async () => {
      if (platform !== 'win32' && Buffer.byteLength(socketPath, 'utf8') > maxSocketPathBytes(platform)) {
        throw bridgeError(
          'SOCKET_PATH_TOO_LONG',
          `Unix socket path exceeds OS limit (${maxSocketPathBytes(platform)} bytes); choose a shorter stateDir`,
          500,
        )
      }
      ensurePrivateDirSync(path.dirname(socketPath), platform)

      let existingStat = null
      try {
        existingStat = fs.lstatSync(socketPath)
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err
      }

      if (existingStat) {
        if (!existingStat.isSocket() || existingStat.isSymbolicLink()) {
          throw bridgeError('INVALID_SOCKET_FILE', 'Refusing to overwrite non-socket file at bridge.sock', 500)
        }
        const alive = await probeLiveSocket(socketPath)
        if (alive) {
          throw bridgeError(
            'EADDRINUSE',
            'Another live dsh-bridge instance is already listening on bridge.sock',
            409,
          )
        }
        try {
          fs.unlinkSync(socketPath)
        } catch (err) {
          if (err?.code !== 'ENOENT') throw err
        }
      }

      const srv = http.createServer((req, res) => {
        handleRequest(req, res).catch((err) => {
          log('unexpected bridge HTTP handler error:', err?.message ?? String(err))
          if (!res.headersSent) {
            sendJson(res, 500, { ok: false, error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error' } })
          } else {
            try { res.end() } catch {}
          }
        })
      })
      srv.keepAliveTimeout = 5000
      srv.headersTimeout = 10000
      srv.requestTimeout = 310000
      srv.on('connection', (sock) => {
        connections.add(sock)
        sock.once('close', () => connections.delete(sock))
      })

      await new Promise((resolve, reject) => {
        const onError = (err) => {
          srv.off('listening', onListening)
          reject(err)
        }
        const onListening = () => {
          srv.off('error', onError)
          resolve()
        }
        srv.once('error', onError)
        srv.once('listening', onListening)
        srv.listen(socketPath)
      })

      if (platform !== 'win32') {
        fs.chmodSync(socketPath, 0o600)
      }
      server = srv
      ownsSocket = true
    })()

    try {
      await starting
    } finally {
      starting = null
    }
  }

  async function stop() {
    if (starting) {
      try { await starting } catch {}
    }
    const srv = server
    server = null
    if (!srv) return

    srv.closeIdleConnections?.()
    srv.closeAllConnections?.()
    for (const sock of connections) {
      try { sock.destroy() } catch {}
    }
    connections.clear()

    await new Promise((resolve) => {
      try {
        srv.close(() => resolve())
      } catch {
        resolve()
      }
    })

    if (ownsSocket) {
      ownsSocket = false
      try {
        const st = fs.lstatSync(socketPath)
        if (st.isSocket() && !st.isSymbolicLink()) fs.unlinkSync(socketPath)
      } catch {}
    }
  }

  return {
    start,
    stop,
    isListening: () => Boolean(server?.listening),
    socketPath: () => socketPath,
    auditEntries: () => [...audit].reverse(),
  }
}
