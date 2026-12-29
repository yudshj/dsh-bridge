#!/usr/bin/env node
/**
 * Universal zero-dependency stdio MCP Server for `@local/dsh-bridge`.
 *
 * Implements newline-delimited JSON-RPC 2.0 stdio transport (MCP 2024-11-05 & 2025-03-26)
 * so Antigravity, Claude Code, and Codex CLI can drive allowlisted DSH sessions and
 * communicate bidirectionally over the Full-Duplex Message Bus.
 */

import fs from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { createBridgeClient } from '../lib/client.js'
import { ALLOWED_PRESETS } from '../lib/config.js'
import { DUPLEX_KINDS } from '../lib/duplex.js'
import { isMainModule } from '../lib/main-module.js'

const SUPPORTED_VERSIONS = ['2025-03-26', '2024-11-05']
const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let VERSION = '0.1.0'
try {
  VERSION = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8')).version ?? VERSION
} catch {}

function parseCliArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--client' && argv[i + 1]) opts.client = argv[++i]
    else if (a.startsWith('--client=')) opts.client = a.slice(9)
    else if (a === '--state-dir' && argv[i + 1]) opts.stateDir = argv[++i]
    else if (a.startsWith('--state-dir=')) opts.stateDir = a.slice(12)
    else if (a === '--socket' && argv[i + 1]) opts.socketPath = argv[++i]
    else if (a.startsWith('--socket=')) opts.socketPath = a.slice(9)
  }
  return opts
}

export const TOOLS = Object.freeze([
  {
    name: 'dsh_list_sessions',
    description: 'List accessible DSH sessions, newest first. With Allow all sessions on, use limit and offset to page through large directories. Omit both for the full list.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Sessions per page (try 20)' },
        offset: { type: 'integer', minimum: 0, description: 'Start at this zero-based offset, or use the previous nextOffset' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'dsh_session_status',
    description: 'Inspect live state of an allowlisted DSH session, including running status, queue length, cursor, and whether DSH is waiting on a human approval or ask_user_question.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'DSH session ID (e.g. session-<id>)' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'dsh_send_prompt',
    description: 'Deliver an external agent message into an allowlisted DSH session via DSH native agent-message (form="relay") attribution. Defaults to mode="steer" (injects on next step mid-turn if running, wakes immediately if idle); mode="inject" stages passive next-step context without waking an idle session; mode="queue" waits until the current turn finishes.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Allowlisted DSH session ID' },
        text: { type: 'string', description: 'Message text to deliver to the session' },
        prompt: { type: 'string', description: 'Alias for text' },
        mode: {
          type: 'string',
          enum: ['steer', 'inject', 'queue'],
          description: 'Delivery mode: "steer" (default — next-step mid-turn injection & wakes idle), "inject" (passive next-step context; does NOT wake an idle session), or "queue" (waits for next turn)',
        },
        sender: {
          type: 'string',
          description: 'Optional sender attribution ID matching ^[A-Za-z0-9._:@/-]{1,96}$ (defaults to external:<client>)',
        },
        asUser: {
          type: 'boolean',
          description: 'Optional escape hatch (default false): when true, routes through session/prompt as a user prompt bubble ("steer" or "queue" only; incompatible with "inject")',
        },
        requestId: { type: 'string', description: 'Optional idempotency key (^[A-Za-z0-9._:-]{1,128}$)' },
        wait: { type: 'boolean', description: 'If true, also wait for the turn to settle before returning' },
        timeoutMs: { type: 'integer', minimum: 1, maximum: 300000, description: 'Wait timeout in ms when wait is true (default 60000)' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'dsh_wait_turn',
    description: 'Wait for an allowlisted DSH session turn to become idle, require human input/approval, or hit timeoutMs, returning the final assistant answer when completed.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Allowlisted DSH session ID' },
        timeoutMs: { type: 'integer', minimum: 1, maximum: 300000, description: 'Maximum wait duration in ms (default 60000)' },
        afterSeq: { type: 'integer', minimum: -1, description: 'Only return assistant messages after this event sequence (default -1)' },
        maxMessages: { type: 'integer', minimum: 1, maximum: 50, description: 'Max assistant messages to include (default 1)' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'dsh_cancel_turn',
    description: 'Request cancellation of the currently running turn in an allowlisted DSH session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Allowlisted DSH session ID' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'dsh_create_session',
    description: 'Create a new DSH session inside an allowlisted workspace (requires allowCreateSession=true in DSH Settings; OFF by default), enforcing maxCreatePreset before sending any optional initial prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Allowlisted DSH workspace ID (or mapped absolute workspace path)' },
        text: { type: 'string', description: 'Optional initial prompt text' },
        prompt: { type: 'string', description: 'Alias for text' },
        mode: { type: 'string', enum: ['steer', 'inject', 'queue'], description: 'Optional delivery mode for the initial message (default "steer")' },
        sender: { type: 'string', description: 'Optional sender attribution ID (defaults to external:<client>)' },
        asUser: { type: 'boolean', description: 'Optional escape hatch (default false) to send initial prompt via session/prompt RPC' },
        preset: { type: 'string', enum: [...ALLOWED_PRESETS], description: 'Optional preset up to the bridge limit. Full Access (danger-full-access) requires explicit enablement in DSH settings.' },
        model: { type: 'string', description: 'Optional model for this session only, as provider/model or provider/model:effort (the format dsh_list_sessions reports). The DSH default model does not change.' },
        requestId: { type: 'string', description: 'Optional idempotency key for the initial prompt' },
        wait: { type: 'boolean', description: 'If true and text is provided, wait for the initial turn to finish' },
        timeoutMs: { type: 'integer', minimum: 1, maximum: 300000, description: 'Wait timeout in ms when wait is true' },
      },
      required: ['workspace'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'dsh_duplex_post',
    description: 'Post a structured message onto a full-duplex bridge channel (and optionally deliver into an allowlisted DSH session or block until an inReplyTo reply arrives).',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel name matching ^[a-z0-9._-]{1,48}$ (e.g. "coord", "reviews")' },
        to: { type: 'string', description: 'Target peer identifier or "*" broadcast' },
        text: { type: 'string', description: 'Message text (<= 64 KiB)' },
        from: { type: 'string', description: 'Optional sender peer override (defaults to this MCP client name)' },
        kind: { type: 'string', enum: [...DUPLEX_KINDS], description: 'Message kind (default "request", or "reply" when in_reply_to is set)' },
        in_reply_to: { type: 'string', description: 'Optional message ID being replied to (wakes any blocking ask/await_reply caller)' },
        await_reply: { type: 'boolean', description: 'If true, block until a message with inReplyTo === this message ID arrives' },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: 120000, description: 'Timeout in ms when await_reply is true (1000..120000, default 60000)' },
        deliver_to_session: { type: 'boolean', description: 'If true, also deliver text into session_id via RBAC-checked send_prompt' },
        deliver_mode: {
          type: 'string',
          enum: ['steer', 'inject', 'queue'],
          description: 'Delivery mode when deliver_to_session is true: "steer" (default — next-step mid-turn & wakes idle), "inject" (passive next-step, does not wake idle), or "queue" (next-turn)',
        },
        sender: { type: 'string', description: 'Optional sender attribution ID when deliver_to_session is true' },
        as_user: { type: 'boolean', description: 'Optional escape hatch (default false) for user-prompt RPC delivery when deliver_to_session is true' },
        session_id: { type: 'string', description: 'Target allowlisted DSH session ID when deliver_to_session is true (or correlation tag)' },
        metadata: { type: 'object', description: 'Optional structured JSON metadata' },
      },
      required: ['channel', 'to', 'text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'dsh_duplex_read',
    description: 'Non-blocking read of messages from a full-duplex bridge channel after a sequence cursor (including channel "events" for auto-emitted DSH session lifecycle events).',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel name (e.g. "coord" or "events")' },
        after_seq: { type: 'integer', minimum: 0, description: 'Return messages with seq > after_seq (default 0)' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum messages to return (default 50)' },
        to_filter: { type: 'string', description: 'Optional recipient filter (matches messages addressed to to_filter or "*")' },
      },
      required: ['channel'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'dsh_duplex_wait',
    description: 'Zero-polling reactive long-poll on a full-duplex bridge channel: returns immediately if matching messages exist after after_seq, otherwise wakes the millisecond a message or DSH session event arrives.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel name (e.g. "coord" or "events")' },
        after_seq: { type: 'integer', minimum: 0, description: 'Return messages with seq > after_seq (default 0)' },
        timeout_ms: { type: 'integer', minimum: 1, maximum: 60000, description: 'Long-poll wait timeout in ms (1..60000, default 30000)' },
        to_filter: { type: 'string', description: 'Optional recipient filter (matches messages addressed to to_filter or "*")' },
      },
      required: ['channel'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
])

function formatToolSuccess(result) {
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    structuredContent: result,
    isError: false,
  }
}

function formatToolError(err) {
  const payload = {
    error: {
      code: typeof err?.code === 'string' ? err.code : 'BRIDGE_ERROR',
      message: String(err?.message ?? err),
      ...(Number.isInteger(err?.status) ? { status: err.status } : {}),
    },
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: true,
  }
}

async function executeToolCall(bridge, name, args = {}, signal) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    const err = new Error('Tool arguments must be an object')
    err.rpcCode = -32602
    throw err
  }

  switch (name) {
    case 'dsh_list_sessions': {
      const { limit, offset = 0 } = args
      if (!Number.isSafeInteger(offset) || offset < 0 ||
          (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 500))) {
        const err = new Error('Expected a non-negative integer offset and a limit between 1 and 500')
        err.rpcCode = -32602
        throw err
      }
      const result = await bridge.listSessions({}, { signal })
      const total = result.sessions.length
      const sessions = result.sessions.slice(offset, limit === undefined ? undefined : offset + limit)
      const next = offset + sessions.length
      return { ...result, sessions, total, nextOffset: next < total ? next : null }
    }

    case 'dsh_session_status': {
      if (typeof args.sessionId !== 'string' || !args.sessionId.trim()) {
        const err = new Error('"sessionId" is required')
        err.rpcCode = -32602
        throw err
      }
      return await bridge.sessionStatus(args.sessionId.trim(), { signal })
    }

    case 'dsh_send_prompt': {
      const text = args.text ?? args.prompt
      if (typeof args.sessionId !== 'string' || !args.sessionId.trim() || typeof text !== 'string' || !text.trim()) {
        const err = new Error('"sessionId" and non-empty "text" (or "prompt") are required')
        err.rpcCode = -32602
        throw err
      }
      return await bridge.sendPrompt({
        sessionId: args.sessionId.trim(),
        text,
        ...(args.mode !== undefined ? { mode: args.mode } : {}),
        ...(args.sender !== undefined ? { sender: args.sender } : {}),
        ...(args.asUser !== undefined ? { asUser: args.asUser } : {}),
        ...(args.requestId ? { requestId: args.requestId } : {}),
        ...(args.wait === true ? { wait: true } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
      }, { signal })
    }

    case 'dsh_wait_turn': {
      if (typeof args.sessionId !== 'string' || !args.sessionId.trim()) {
        const err = new Error('"sessionId" is required')
        err.rpcCode = -32602
        throw err
      }
      return await bridge.waitTurn({
        sessionId: args.sessionId.trim(),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        ...(args.afterSeq !== undefined ? { afterSeq: args.afterSeq } : {}),
        ...(args.maxMessages !== undefined ? { maxMessages: args.maxMessages } : {}),
      }, { signal })
    }

    case 'dsh_cancel_turn': {
      if (typeof args.sessionId !== 'string' || !args.sessionId.trim()) {
        const err = new Error('"sessionId" is required')
        err.rpcCode = -32602
        throw err
      }
      return await bridge.cancelTurn(args.sessionId.trim(), { signal })
    }

    case 'dsh_create_session': {
      if (typeof args.workspace !== 'string' || !args.workspace.trim()) {
        const err = new Error('"workspace" is required')
        err.rpcCode = -32602
        throw err
      }
      const text = args.text ?? args.prompt
      return await bridge.createSession({
        workspace: args.workspace.trim(),
        ...(text !== undefined ? { text } : {}),
        ...(args.mode !== undefined ? { mode: args.mode } : {}),
        ...(args.sender !== undefined ? { sender: args.sender } : {}),
        ...(args.asUser !== undefined ? { asUser: args.asUser } : {}),
        ...(args.preset !== undefined ? { preset: args.preset } : {}),
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.requestId !== undefined ? { requestId: args.requestId } : {}),
        ...(args.wait === true ? { wait: true } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
      }, { signal })
    }

    case 'dsh_duplex_post': {
      if (typeof args.channel !== 'string' || typeof args.to !== 'string' || typeof args.text !== 'string') {
        const err = new Error('"channel", "to", and "text" are required strings')
        err.rpcCode = -32602
        throw err
      }
      const deliverMode = args.deliver_mode ?? args.deliverMode
      const asUser = args.as_user ?? args.asUser
      return await bridge.duplexPost({
        channel: args.channel,
        to: args.to,
        text: args.text,
        ...(args.from !== undefined ? { from: args.from } : {}),
        ...(args.kind !== undefined ? { kind: args.kind } : {}),
        ...(args.in_reply_to !== undefined ? { inReplyTo: args.in_reply_to } : {}),
        ...(args.await_reply !== undefined ? { awaitReply: args.await_reply } : {}),
        ...(args.timeout_ms !== undefined ? { timeoutMs: args.timeout_ms } : {}),
        ...(args.deliver_to_session !== undefined ? { deliverToSession: args.deliver_to_session } : {}),
        ...(deliverMode !== undefined ? { deliverMode } : {}),
        ...(args.sender !== undefined ? { sender: args.sender } : {}),
        ...(asUser !== undefined ? { asUser } : {}),
        ...(args.session_id !== undefined ? { sessionId: args.session_id } : {}),
        ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
      }, { signal })
    }

    case 'dsh_duplex_read': {
      if (typeof args.channel !== 'string') {
        const err = new Error('"channel" is required')
        err.rpcCode = -32602
        throw err
      }
      return await bridge.duplexMessages({
        channel: args.channel,
        afterSeq: args.after_seq ?? 0,
        limit: args.limit ?? 50,
        ...(args.to_filter ? { to: args.to_filter } : {}),
      }, { signal })
    }

    case 'dsh_duplex_wait': {
      if (typeof args.channel !== 'string') {
        const err = new Error('"channel" is required')
        err.rpcCode = -32602
        throw err
      }
      return await bridge.duplexWait({
        channel: args.channel,
        afterSeq: args.after_seq ?? 0,
        timeoutMs: args.timeout_ms ?? 30_000,
        ...(args.to_filter ? { to: args.to_filter } : {}),
      }, { signal })
    }

    default: {
      const err = new Error(`Unknown tool "${String(name)}"`)
      err.rpcCode = -32602
      throw err
    }
  }
}

export function startMcpServer({ argv = process.argv.slice(2), env = process.env, stdin = process.stdin, stdout = process.stdout } = {}) {
  const cliOpts = parseCliArgs(argv)
  const bridge = createBridgeClient(
    {
      client: cliOpts.client || env.DSH_BRIDGE_CLIENT || 'antigravity',
      stateDir: cliOpts.stateDir,
      socketPath: cliOpts.socketPath,
    },
    env,
  )

  const inFlight = new Map() // requestIdKey -> AbortController
  let stdinEnded = false

  function writeMessage(payload) {
    stdout.write(JSON.stringify(payload) + '\n')
  }

  function maybeExitOnDrain() {
    if (stdinEnded && inFlight.size === 0) {
      // Allow stdout buffer to flush cleanly.
    }
  }

  async function handleSingleMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
      return {
        jsonrpc: '2.0',
        id: msg?.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 message' },
      }
    }

    // Notifications carry no `id` and never produce a response.
    if (!Object.hasOwn(msg, 'id') || msg.id === undefined) {
      if (msg.method === 'notifications/cancelled' || msg.method === '$/cancelRequest') {
        const targetId = msg.params?.requestId ?? msg.params?.id
        if (targetId !== undefined) {
          const ac = inFlight.get(JSON.stringify(targetId))
          ac?.abort()
        }
      }
      return null
    }

    const id = msg.id
    const method = msg.method
    const params = msg.params ?? {}

    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : ''
      const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0]
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: '@local/dsh-bridge',
            version: VERSION,
          },
          instructions: 'Use dsh_list_sessions with limit 20 to find DSH sessions. Use dsh_send_prompt and dsh_wait_turn for turns. For duplex messaging, listen with dsh_duplex_wait and reply using dsh_duplex_post with in_reply_to set to the incoming message ID. Keep the listener active while an outbound request is pending. If tools run sequentially, post without await_reply and process incoming messages with wait.',
        },
      }
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} }
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
    }

    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: [] } }
    }

    if (method === 'prompts/list') {
      return { jsonrpc: '2.0', id, result: { prompts: [] } }
    }

    if (method === 'tools/call') {
      const toolName = params?.name
      if (typeof toolName !== 'string' || !toolName) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'tools/call requires params.name' },
        }
      }
      const key = JSON.stringify(id)
      const ac = new AbortController()
      inFlight.set(key, ac)
      try {
        const result = await executeToolCall(bridge, toolName, params.arguments ?? {}, ac.signal)
        return { jsonrpc: '2.0', id, result: formatToolSuccess(result) }
      } catch (err) {
        if (typeof err?.rpcCode === 'number') {
          return { jsonrpc: '2.0', id, error: { code: err.rpcCode, message: err.message } }
        }
        return { jsonrpc: '2.0', id, result: formatToolError(err) }
      } finally {
        inFlight.delete(key)
        maybeExitOnDrain()
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    }
  }

  async function processLine(rawLine) {
    const trimmed = rawLine.trim()
    if (!trimmed) return
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      writeMessage({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      })
      return
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Empty batch' } })
        return
      }
      const responses = (await Promise.all(parsed.map(item => handleSingleMessage(item)))).filter(Boolean)
      if (responses.length > 0) writeMessage(responses)
      return
    }

    const response = await handleSingleMessage(parsed)
    if (response) writeMessage(response)
  }

  const decoder = new StringDecoder('utf8')
  let buffer = ''

  stdin.on('data', (chunk) => {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let nl
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl)
      buffer = buffer.slice(nl + 1)
      void processLine(line)
    }
  })

  stdin.on('end', () => {
    stdinEnded = true
    buffer += decoder.end()
    if (buffer.trim()) {
      void processLine(buffer)
      buffer = ''
    }
    maybeExitOnDrain()
  })

  return { bridge }
}

if (isMainModule(import.meta.url)) {
  startMcpServer()
}
