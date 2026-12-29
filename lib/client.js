import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  CLIENT_NAME_RE,
  TOKEN_RE,
  defaultStateDir,
  expandHome,
  readToken,
  socketPathOf,
  statusPathOf,
} from './config.js'
import { bridgeError } from './dsh-adapter.js'

/**
 * Resolve connection parameters for local Unix-socket clients (`mcp/server.mjs`, `bin/dsh-bridge.mjs`, tests).
 */
export function resolveClientOptions(options = {}, env = process.env) {
  const stateDir = options.stateDir
    ? path.resolve(expandHome(options.stateDir))
    : defaultStateDir(env)

  const socketPath = options.socketPath
    ? path.resolve(expandHome(options.socketPath))
    : (typeof env?.DSH_BRIDGE_SOCKET === 'string' && env.DSH_BRIDGE_SOCKET.trim()
      ? path.resolve(expandHome(env.DSH_BRIDGE_SOCKET.trim()))
      : socketPathOf(stateDir))

  const client = (options.client ?? env?.DSH_BRIDGE_CLIENT ?? 'cli').trim()
  if (!CLIENT_NAME_RE.test(client)) {
    throw bridgeError('INVALID_CLIENT', `Client name "${client}" must match ^[a-z0-9._-]{1,32}$`, 400)
  }

  const envToken = typeof env?.DSH_BRIDGE_TOKEN === 'string' ? env.DSH_BRIDGE_TOKEN.trim() : ''
  const explicitToken = typeof options.token === 'string' ? options.token : (envToken || null)

  return {
    stateDir,
    socketPath,
    client,
    explicitToken,
  }
}

function loadClientToken(resolved) {
  if (resolved.explicitToken !== null) {
    if (!TOKEN_RE.test(resolved.explicitToken)) {
      throw bridgeError('UNAUTHORIZED', 'Provided bridge token is invalid', 401)
    }
    return { token: resolved.explicitToken, fromFile: false }
  }
  try {
    return { token: readToken(resolved.stateDir).token, fromFile: true }
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw bridgeError(
        'BRIDGE_TOKEN_MISSING',
        `Bridge token not found in ${resolved.stateDir}. Enable External Leader Bridge in DSH Settings first.`,
        503,
      )
    }
    throw bridgeError('BRIDGE_TOKEN_INVALID', err?.message ?? 'Cannot read bridge token', 503)
  }
}

function mapSocketError(err, socketPath) {
  if (err?.code === 'ENOENT' || err?.code === 'ECONNREFUSED') {
    return bridgeError(
      'BRIDGE_UNAVAILABLE',
      `DSH Bridge is not listening at ${socketPath}. Ensure DSH is running and "Enable External Leader Bridge" is turned on in DSH Settings.`,
      503,
    )
  }
  if (err?.code === 'EACCES' || err?.code === 'EPERM') {
    return bridgeError('BRIDGE_PERMISSION_DENIED', `Permission denied connecting to ${socketPath}`, 403)
  }
  return bridgeError('BRIDGE_CONNECTION_FAILED', err?.message ?? String(err), 503)
}

function sendUnixHttp({ socketPath, token, client, method = 'POST', pathWithQuery, bodyObject, timeoutMs = 70_000, signal }) {
  return new Promise((resolve, reject) => {
    const payload = bodyObject !== undefined
      ? Buffer.from(JSON.stringify(bodyObject), 'utf8')
      : null

    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve(value)
    }

    const headers = {
      authorization: `Bearer ${token}`,
      'x-dsh-bridge-client': client,
      ...(payload ? {
        'content-type': 'application/json',
        'content-length': String(payload.length),
      } : {}),
    }

    const req = http.request(
      {
        socketPath,
        path: pathWithQuery,
        method,
        agent: false,
        headers,
      },
      (res) => {
        const chunks = []
        let total = 0
        res.on('data', (chunk) => {
          total += chunk.length
          if (total > 4 * 1024 * 1024) {
            req.destroy()
            finish(bridgeError('RESPONSE_TOO_LARGE', 'Bridge response exceeded 4 MiB', 502))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let body = null
          try {
            body = text ? JSON.parse(text) : null
          } catch {
            finish(bridgeError('BAD_BRIDGE_RESPONSE', `Bridge returned non-JSON (HTTP ${res.statusCode})`, 502))
            return
          }
          finish(null, { status: res.statusCode ?? 500, body })
        })
      },
    )

    const onAbort = () => {
      req.destroy()
      finish(bridgeError('REQUEST_CANCELLED', 'Bridge request cancelled', 499))
    }

    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        req.destroy()
        finish(bridgeError('BRIDGE_TIMEOUT', `Bridge socket request timed out after ${timeoutMs} ms`, 504))
      })
    }

    req.on('error', (err) => finish(mapSocketError(err, socketPath)))
    if (payload) req.end(payload)
    else req.end()
  })
}

export function createBridgeClient(options = {}, env = process.env) {
  const resolved = resolveClientOptions(options, env)

  async function requestWithRotationRetry(execFn) {
    let tokenInfo = loadClientToken(resolved)
    let res = await execFn(tokenInfo.token)
    if (res.status === 401 && tokenInfo.fromFile) {
      const refreshed = loadClientToken(resolved)
      if (refreshed.token !== tokenInfo.token) {
        tokenInfo = refreshed
        res = await execFn(tokenInfo.token)
      }
    }
    return res
  }

  async function call(method, params = {}, { timeoutMs, signal } = {}) {
    const needsLongWait = method === 'wait_turn'
      || method === 'duplex_wait'
      || (method === 'duplex_post' && (params?.awaitReply || params?.await_reply))
      || (method === 'create_session' && params?.wait)
      || (method === 'send_prompt' && params?.wait)
    const requestedWait = Number(params?.timeoutMs ?? params?.timeout_ms ?? 60_000)
    const effectiveTimeout = timeoutMs ?? (needsLongWait ? Math.max(70_000, requestedWait + 15_000) : 30_000)

    const res = await requestWithRotationRetry(token => sendUnixHttp({
      socketPath: resolved.socketPath,
      token,
      client: resolved.client,
      method: 'POST',
      pathWithQuery: '/rpc',
      bodyObject: {
        jsonrpc: '2.0',
        id: 1,
        method,
        params: params ?? {},
      },
      timeoutMs: effectiveTimeout,
      signal,
    }))

    const body = res.body
    if (res.status === 200 && body && body.jsonrpc === '2.0' && !body.error) {
      return body.result
    }

    const errCode = body?.error?.data?.code ?? body?.error?.code ?? `HTTP_${res.status}`
    const errMsg = body?.error?.message ?? `Bridge request failed with HTTP ${res.status}`
    throw bridgeError(String(errCode), String(errMsg), res.status)
  }

  async function requestRest(httpMethod, routePath, { query, body, timeoutMs = 30_000, signal } = {}) {
    const qs = query ? new URLSearchParams(
      Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== ''),
    ).toString() : ''
    const pathWithQuery = qs ? `${routePath}?${qs}` : routePath

    const res = await requestWithRotationRetry(token => sendUnixHttp({
      socketPath: resolved.socketPath,
      token,
      client: resolved.client,
      method: httpMethod,
      pathWithQuery,
      bodyObject: body,
      timeoutMs,
      signal,
    }))

    if (res.status === 200 && res.body?.ok === true) {
      return res.body.result
    }
    const errCode = res.body?.error?.code ?? `HTTP_${res.status}`
    const errMsg = res.body?.error?.message ?? `Bridge request failed with HTTP ${res.status}`
    throw bridgeError(String(errCode), String(errMsg), res.status)
  }

  /**
   * Open a live Server-Sent Events subscription to `GET /v1/duplex/stream`.
   * Resolves once HTTP 200 SSE headers arrive, returning `{ close(), done }`.
   */
  function duplexStream({ channel, afterSeq = 0, to, onMessage, signal } = {}) {
    const tokenInfo = loadClientToken(resolved)
    const qs = new URLSearchParams({
      channel: String(channel ?? ''),
      afterSeq: String(afterSeq ?? 0),
      ...(to ? { to: String(to) } : {}),
    }).toString()

    return new Promise((resolve, reject) => {
      let opened = false
      let resolveDone
      const done = new Promise((r) => { resolveDone = r })

      const req = http.request(
        {
          socketPath: resolved.socketPath,
          path: `/v1/duplex/stream?${qs}`,
          method: 'GET',
          agent: false,
          headers: {
            accept: 'text/event-stream',
            authorization: `Bearer ${tokenInfo.token}`,
            'x-dsh-bridge-client': resolved.client,
          },
        },
        (res) => {
          if (res.statusCode !== 200) {
            const chunks = []
            res.on('data', c => chunks.push(c))
            res.on('end', () => {
              let parsed = null
              try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
              const code = parsed?.error?.code ?? `HTTP_${res.statusCode}`
              const msg = parsed?.error?.message ?? `SSE stream rejected (HTTP ${res.statusCode})`
              reject(bridgeError(String(code), String(msg), res.statusCode ?? 500))
              resolveDone()
            })
            return
          }

          opened = true
          const decoder = new StringDecoder('utf8')
          let buffer = ''

          const processBlock = (block) => {
            let eventType = 'message'
            const dataLines = []
            for (const rawLine of block.split('\n')) {
              const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
              if (!line || line.startsWith(':')) continue
              if (line.startsWith('event:')) eventType = line.slice(6).trim()
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
            }
            if (eventType === 'message' && dataLines.length > 0) {
              try {
                const msg = JSON.parse(dataLines.join('\n'))
                onMessage?.(msg)
              } catch {}
            }
          }

          res.on('data', (chunk) => {
            buffer += decoder.write(chunk)
            let idx
            while ((idx = buffer.indexOf('\n\n')) !== -1) {
              const block = buffer.slice(0, idx)
              buffer = buffer.slice(idx + 2)
              if (block.trim()) processBlock(block)
            }
          })

          res.on('end', () => {
            signal?.removeEventListener('abort', close)
            resolveDone()
          })
          res.on('close', () => {
            signal?.removeEventListener('abort', close)
            resolveDone()
          })

          resolve({ close, done })
        },
      )

      function close() {
        try { req.destroy() } catch {}
        resolveDone()
      }

      if (signal) {
        if (signal.aborted) {
          close()
          reject(bridgeError('REQUEST_CANCELLED', 'SSE stream cancelled', 499))
          return
        }
        signal.addEventListener('abort', close, { once: true })
      }

      req.on('error', (err) => {
        signal?.removeEventListener('abort', close)
        resolveDone()
        if (!opened) reject(mapSocketError(err, resolved.socketPath))
      })
      req.end()
    })
  }

  function readLocalStatus() {
    try {
      return JSON.parse(fs.readFileSync(statusPathOf(resolved.stateDir), 'utf8'))
    } catch {
      return null
    }
  }

  return {
    stateDir: resolved.stateDir,
    socketPath: resolved.socketPath,
    client: resolved.client,
    call,
    requestRest,
    readLocalStatus,
    health: (opts) => call('health', {}, opts),
    listSessions: (params = {}, opts) => call('list_sessions', params, opts),
    sessionStatus: (sessionId, opts) => call('session_status', { sessionId }, opts),
    sendPrompt: (params, opts) => call('send_prompt', params, opts),
    promptSession: (sessionId, body = {}, opts = {}) => {
      const needsLongWait = body?.wait === true
      const requestedWait = Number(body?.timeoutMs ?? 60_000)
      const timeoutMs = opts.timeoutMs ?? (needsLongWait ? Math.max(70_000, requestedWait + 15_000) : 30_000)
      return requestRest('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/prompt`, {
        body,
        timeoutMs,
        signal: opts.signal,
      })
    },
    waitTurn: (params, opts) => call('wait_turn', params, opts),
    cancelTurn: (sessionId, opts) => call('cancel_turn', { sessionId }, opts),
    createSession: (params, opts) => call('create_session', params, opts),
    duplexPost: (params, opts = {}) => {
      const awaitReply = params?.awaitReply === true || params?.await_reply === true
      const timeoutMs = opts.timeoutMs ?? (
        awaitReply ? Math.max(30_000, Number(params?.timeoutMs ?? params?.timeout_ms ?? 60_000) + 15_000) : 30_000
      )
      return requestRest('POST', '/v1/duplex/post', { body: params, timeoutMs, signal: opts.signal })
    },
    duplexMessages: (query, opts = {}) => requestRest('GET', '/v1/duplex/messages', {
      query,
      timeoutMs: opts.timeoutMs ?? 30_000,
      signal: opts.signal,
    }),
    duplexWait: (query, opts = {}) => {
      const waitMs = Number(query?.timeoutMs ?? 30_000)
      return requestRest('GET', '/v1/duplex/wait', {
        query,
        timeoutMs: opts.timeoutMs ?? Math.max(30_000, waitMs + 15_000),
        signal: opts.signal,
      })
    },
    duplexStream,
  }
}
