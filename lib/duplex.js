/**
 * Full-Duplex Bidirectional Message Bus (`@local/dsh-bridge`).
 *
 * Provides append-only private JSONL channels (`<stateDir>/channels/<channel>.jsonl`, `0600`),
 * zero-latency reactive long-poll wakeups (`wait`), blocking request-reply (`awaitReply` / `inReplyTo`),
 * and Server-Sent Events (`stream`) so DSH sessions and external harnesses (Antigravity,
 * Claude Code, Codex CLI) can collaborate in both directions without polling loops.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { SESSION_ID_RE, ensurePrivateDirSync, writeAtomicSync } from './config.js'
import { bridgeError } from './dsh-adapter.js'

export const CHANNEL_NAME_RE = /^[a-z0-9._-]{1,48}$/
export const PEER_NAME_RE = /^[a-z0-9._:-]{1,64}$/
export const TO_TARGET_RE = /^(\*|[a-z0-9._:-]{1,64})$/
export const MESSAGE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

export const DUPLEX_KINDS = Object.freeze([
  'request',
  'reply',
  'review_request',
  'blocker',
  'status',
  'event',
])
const KIND_SET = new Set(DUPLEX_KINDS)

export const MAX_MESSAGE_BYTES = 65_536 // 64 KiB cap per message
export const DEFAULT_RETENTION = 1_000
export const MAX_CHANNELS = 128
export const MIN_AWAIT_REPLY_MS = 1_000
export const MAX_AWAIT_REPLY_MS = 120_000
export const MIN_WAIT_MS = 1
export const MAX_WAIT_MS = 60_000

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)

export function validateChannelName(raw) {
  if (typeof raw !== 'string' || !CHANNEL_NAME_RE.test(raw.trim())) {
    throw bridgeError('INVALID_CHANNEL', 'channel must match ^[a-z0-9._-]{1,48}$', 400)
  }
  return raw.trim()
}

export function validatePeerName(raw, field = 'from') {
  if (typeof raw !== 'string' || !PEER_NAME_RE.test(raw.trim())) {
    throw bridgeError('INVALID_PEER', `"${field}" must match ^[a-z0-9._:-]{1,64}$`, 400)
  }
  return raw.trim()
}

export function validateToTarget(raw) {
  if (typeof raw !== 'string' || !TO_TARGET_RE.test(raw.trim())) {
    throw bridgeError('INVALID_RECIPIENT', '"to" must be "*" or match ^[a-z0-9._:-]{1,64}$', 400)
  }
  return raw.trim()
}

function matchesToFilter(msg, toFilter) {
  if (!toFilter) return true
  return msg.to === toFilter || msg.to === '*'
}

export function createDuplexBus({
  stateDir,
  maxMessagesPerChannel = DEFAULT_RETENTION,
  activityLimit = 50,
  platform = process.platform,
  now = () => Date.now(),
} = {}) {
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) {
    throw new Error('dsh-bridge: createDuplexBus requires an absolute stateDir')
  }

  const channelsDir = path.join(stateDir, 'channels')
  const channels = new Map() // channelName -> ChannelState
  const replyWaiters = new Map() // messageId -> Set<ReplyWaiter>
  const recentActivity = [] // metadata-only entries for Settings UI (never holds text/metadata)
  let closed = false

  function channelFilePath(name) {
    return path.join(channelsDir, `${name}.jsonl`)
  }

  function assertSafeChannelFile(filePath) {
    const st = fs.lstatSync(filePath)
    if (!st.isFile() || st.isSymbolicLink()) {
      throw bridgeError('UNSAFE_CHANNEL_FILE', 'Channel log is not a regular file', 500)
    }
    if (platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw bridgeError('UNSAFE_CHANNEL_FILE', 'Channel log must be private (chmod 600)', 500)
    }
    return st
  }

  function loadChannelFromDisk(name) {
    const file = channelFilePath(name)
    let st
    try {
      st = assertSafeChannelFile(file)
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { messages: [], lastSeq: 0, linesOnDisk: 0 }
      }
      throw err
    }

    // Read existing lines to recover monotonic `seq` and tail buffer.
    if (st.size === 0) return { messages: [], lastSeq: 0, linesOnDisk: 0 }
    const text = fs.readFileSync(file, 'utf8')
    const lines = text.split('\n')
    const messages = []
    let lastSeq = 0
    let linesOnDisk = 0
    for (const rawLine of lines) {
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      linesOnDisk++
      try {
        const obj = JSON.parse(trimmed)
        if (obj && typeof obj === 'object' && Number.isSafeInteger(obj.seq) && obj.seq > lastSeq) {
          lastSeq = obj.seq
          messages.push(obj)
          if (messages.length > maxMessagesPerChannel) {
            messages.shift()
          }
        }
      } catch {
        // Ignore truncated trailing line from a prior crash.
      }
    }
    return { messages, lastSeq, linesOnDisk }
  }

  function getOrOpenChannel(name, { createIfMissing = true } = {}) {
    let ch = channels.get(name)
    if (ch) return ch
    const fileExists = fs.existsSync(channelFilePath(name))
    if (!createIfMissing && !fileExists) return null
    if (channels.size >= MAX_CHANNELS && !fileExists) {
      throw bridgeError('TOO_MANY_CHANNELS', `Maximum channel count (${MAX_CHANNELS}) reached`, 429)
    }
    const loaded = loadChannelFromDisk(name)
    ch = {
      name,
      messages: loaded.messages,
      lastSeq: loaded.lastSeq,
      linesOnDisk: loaded.linesOnDisk,
      waiters: new Set(),
      streams: new Set(),
    }
    channels.set(name, ch)
    return ch
  }

  function appendToChannelDisk(ch, msg, serializedLine) {
    ensurePrivateDirSync(channelsDir, platform)
    const file = channelFilePath(ch.name)
    if (fs.existsSync(file)) {
      assertSafeChannelFile(file)
    }
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0)
    const fd = fs.openSync(file, flags, 0o600)
    try {
      fs.writeFileSync(fd, serializedLine, 'utf8')
      if (platform !== 'win32') fs.fchmodSync(fd, 0o600)
    } finally {
      try { fs.closeSync(fd) } catch {}
    }
    ch.linesOnDisk++

    // Compact JSONL file atomically if disk line count grows past 2x memory retention.
    if (ch.linesOnDisk > maxMessagesPerChannel * 2) {
      const compacted = ch.messages.map(m => JSON.stringify(m)).join('\n') + '\n'
      writeAtomicSync(file, compacted, { mode: 0o600, platform })
      ch.linesOnDisk = ch.messages.length
    }
  }

  function recordActivity(msg, deliveredToSession = false) {
    recentActivity.push({
      seq: msg.seq,
      id: msg.id,
      channel: msg.channel,
      from: msg.from,
      to: msg.to,
      kind: msg.kind,
      inReplyTo: msg.inReplyTo ?? null,
      sessionId: msg.sessionId ?? null,
      deliveredToSession: Boolean(deliveredToSession),
      ts: msg.ts,
    })
    if (recentActivity.length > activityLimit) {
      recentActivity.splice(0, recentActivity.length - activityLimit)
    }
  }

  function appendMessage({
    channel: rawChannel,
    from: rawFrom,
    to: rawTo,
    kind: rawKind,
    inReplyTo: rawInReplyTo,
    sessionId: rawSessionId,
    text,
    metadata,
    deliveredToSession = false,
  }) {
    if (closed) throw bridgeError('BRIDGE_STOPPED', 'Duplex bus is closed', 503)

    const channel = validateChannelName(rawChannel)
    const from = validatePeerName(rawFrom, 'from')
    const to = validateToTarget(rawTo ?? (rawKind === 'event' ? '*' : ''))

    let inReplyTo = undefined
    if (rawInReplyTo !== undefined && rawInReplyTo !== null && rawInReplyTo !== '') {
      if (typeof rawInReplyTo !== 'string' || !MESSAGE_ID_RE.test(rawInReplyTo.trim())) {
        throw bridgeError('INVALID_IN_REPLY_TO', 'inReplyTo must match ^[A-Za-z0-9._:-]{1,128}$', 400)
      }
      inReplyTo = rawInReplyTo.trim()
    }

    const defaultKind = inReplyTo ? 'reply' : 'request'
    const kind = rawKind == null || rawKind === '' ? defaultKind : String(rawKind).trim()
    if (!KIND_SET.has(kind)) {
      throw bridgeError('INVALID_KIND', `kind must be one of ${DUPLEX_KINDS.join(', ')}`, 400)
    }

    let sessionId = undefined
    if (rawSessionId !== undefined && rawSessionId !== null && rawSessionId !== '') {
      if (typeof rawSessionId !== 'string' || !SESSION_ID_RE.test(rawSessionId.trim())) {
        throw bridgeError('INVALID_SESSION_ID', 'sessionId must match session-<id>', 400)
      }
      sessionId = rawSessionId.trim()
    }

    if (typeof text !== 'string' || !text.trim()) {
      throw bridgeError('EMPTY_TEXT', 'Message "text" must be a non-empty string', 400)
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_MESSAGE_BYTES) {
      throw bridgeError('MESSAGE_TOO_LARGE', `Message text exceeds ${MAX_MESSAGE_BYTES} bytes`, 413)
    }

    let cleanMetadata = undefined
    if (metadata !== undefined && metadata !== null) {
      if (!isPlainObject(metadata)) {
        throw bridgeError('INVALID_METADATA', '"metadata" must be a plain JSON object', 400)
      }
      cleanMetadata = metadata
    }

    const ch = getOrOpenChannel(channel, { createIfMissing: true })
    const nextSeq = ch.lastSeq + 1
    const msg = {
      seq: nextSeq,
      id: `msg-${crypto.randomUUID()}`,
      channel,
      from,
      to,
      kind,
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(sessionId ? { sessionId } : {}),
      text,
      ...(cleanMetadata ? { metadata: cleanMetadata } : {}),
      ts: new Date(now()).toISOString(),
    }

    const serializedLine = JSON.stringify(msg) + '\n'
    if (Buffer.byteLength(serializedLine, 'utf8') > MAX_MESSAGE_BYTES) {
      throw bridgeError('MESSAGE_TOO_LARGE', `Serialized duplex message exceeds ${MAX_MESSAGE_BYTES} bytes`, 413)
    }

    appendToChannelDisk(ch, msg, serializedLine)
    ch.lastSeq = nextSeq
    ch.messages.push(msg)
    if (ch.messages.length > maxMessagesPerChannel) {
      ch.messages.shift()
    }

    recordActivity(msg, deliveredToSession)

    // 1. Wake any blocking `awaitReply` callers waiting on `msg.inReplyTo`.
    if (inReplyTo) {
      const rset = replyWaiters.get(inReplyTo)
      if (rset) {
        for (const rw of [...rset]) {
          if (rw.channel === channel) rw.resolve(msg)
        }
      }
    }

    // 2. Wake any long-poll `wait` callers on this channel.
    for (const w of [...ch.waiters]) {
      if (msg.seq > w.afterSeq && matchesToFilter(msg, w.toFilter)) {
        w.wake()
      }
    }

    // 3. Push to any live SSE stream subscribers on this channel.
    for (const sub of [...ch.streams]) {
      if (matchesToFilter(msg, sub.toFilter)) {
        sub.push(msg)
      }
    }

    return msg
  }

  function readMessages({ channel: rawChannel, afterSeq = 0, limit = 50, to } = {}) {
    const channel = validateChannelName(rawChannel)
    const seq = afterSeq === undefined || afterSeq === null || afterSeq === '' ? 0 : Number(afterSeq)
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw bridgeError('INVALID_AFTER_SEQ', 'afterSeq must be an integer >= 0', 400)
    }
    const maxItems = limit === undefined || limit === null || limit === '' ? 50 : Number(limit)
    if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > 500) {
      throw bridgeError('INVALID_LIMIT', 'limit must be an integer between 1 and 500', 400)
    }
    const toFilter = to !== undefined && to !== null && to !== ''
      ? validatePeerName(String(to), 'to')
      : null

    const ch = getOrOpenChannel(channel, { createIfMissing: false })
    if (!ch) {
      return { channel, latestSeq: 0, messages: [], hasMore: false }
    }

    const matched = []
    let hasMore = false
    for (const m of ch.messages) {
      if (m.seq <= seq) continue
      if (!matchesToFilter(m, toFilter)) continue
      if (matched.length >= maxItems) {
        hasMore = true
        break
      }
      matched.push(m)
    }

    return {
      channel,
      latestSeq: ch.lastSeq,
      messages: matched,
      hasMore,
    }
  }

  function waitForMessages({ channel: rawChannel, afterSeq = 0, timeoutMs = 30_000, to, limit = 50 } = {}, signal) {
    if (closed) return Promise.reject(bridgeError('BRIDGE_STOPPED', 'Duplex bus is closed', 503))

    const channel = validateChannelName(rawChannel)
    const seq = afterSeq === undefined || afterSeq === null || afterSeq === '' ? 0 : Number(afterSeq)
    if (!Number.isSafeInteger(seq) || seq < 0) {
      return Promise.reject(bridgeError('INVALID_AFTER_SEQ', 'afterSeq must be an integer >= 0', 400))
    }
    const waitMs = timeoutMs === undefined || timeoutMs === null || timeoutMs === '' ? 30_000 : Number(timeoutMs)
    if (!Number.isSafeInteger(waitMs) || waitMs < MIN_WAIT_MS || waitMs > MAX_WAIT_MS) {
      return Promise.reject(
        bridgeError('INVALID_TIMEOUT', `timeoutMs must be an integer between ${MIN_WAIT_MS} and ${MAX_WAIT_MS}`, 400),
      )
    }
    const toFilter = to !== undefined && to !== null && to !== ''
      ? validatePeerName(String(to), 'to')
      : null

    const immediate = readMessages({ channel, afterSeq: seq, limit, to: toFilter })
    if (immediate.messages.length > 0) {
      return Promise.resolve({
        channel,
        reason: 'messages',
        timedOut: false,
        latestSeq: immediate.latestSeq,
        messages: immediate.messages,
        hasMore: immediate.hasMore,
      })
    }

    const ch = getOrOpenChannel(channel, { createIfMissing: true })

    return new Promise((resolve, reject) => {
      let settled = false
      const waiter = {
        afterSeq: seq,
        toFilter,
        wake() {
          if (settled) return
          cleanup()
          const res = readMessages({ channel, afterSeq: seq, limit, to: toFilter })
          resolve({
            channel,
            reason: 'messages',
            timedOut: false,
            latestSeq: res.latestSeq,
            messages: res.messages,
            hasMore: res.hasMore,
          })
        },
        close() {
          if (settled) return
          cleanup()
          reject(bridgeError('BRIDGE_STOPPED', 'Duplex bus stopped', 503))
        },
      }

      function onAbort() {
        if (settled) return
        cleanup()
        reject(bridgeError('REQUEST_CANCELLED', 'Duplex wait cancelled', 499))
      }

      const timer = setTimeout(() => {
        if (settled) return
        cleanup()
        resolve({
          channel,
          reason: 'timeout',
          timedOut: true,
          latestSeq: ch.lastSeq,
          messages: [],
          hasMore: false,
        })
      }, waitMs)

      function cleanup() {
        settled = true
        clearTimeout(timer)
        ch.waiters.delete(waiter)
        signal?.removeEventListener('abort', onAbort)
      }

      ch.waiters.add(waiter)
      if (signal) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  function waitForReply({ channel, messageId, timeoutMs = 60_000 }, signal) {
    if (closed) return Promise.reject(bridgeError('BRIDGE_STOPPED', 'Duplex bus is closed', 503))

    const waitMs = timeoutMs === undefined || timeoutMs === null || timeoutMs === '' ? 60_000 : Number(timeoutMs)
    if (!Number.isSafeInteger(waitMs) || waitMs < MIN_AWAIT_REPLY_MS || waitMs > MAX_AWAIT_REPLY_MS) {
      return Promise.reject(
        bridgeError(
          'INVALID_TIMEOUT',
          `awaitReply timeoutMs must be an integer between ${MIN_AWAIT_REPLY_MS} and ${MAX_AWAIT_REPLY_MS}`,
          400,
        ),
      )
    }

    // Check if reply already landed before listener registration.
    const ch = getOrOpenChannel(channel, { createIfMissing: true })
    const existing = ch.messages.find(m => m.inReplyTo === messageId)
    if (existing) {
      return Promise.resolve({ timedOut: false, reply: existing })
    }

    return new Promise((resolve, reject) => {
      let settled = false
      let set = replyWaiters.get(messageId)
      if (!set) {
        set = new Set()
        replyWaiters.set(messageId, set)
      }

      const entry = {
        channel,
        resolve(replyMsg) {
          if (settled) return
          cleanup()
          resolve({ timedOut: false, reply: replyMsg })
        },
        close() {
          if (settled) return
          cleanup()
          reject(bridgeError('BRIDGE_STOPPED', 'Duplex bus stopped', 503))
        },
      }

      function onAbort() {
        if (settled) return
        cleanup()
        reject(bridgeError('REQUEST_CANCELLED', 'awaitReply cancelled', 499))
      }

      const timer = setTimeout(() => {
        if (settled) return
        cleanup()
        resolve({ timedOut: true, reply: null })
      }, waitMs)

      function cleanup() {
        settled = true
        clearTimeout(timer)
        set.delete(entry)
        if (set.size === 0) replyWaiters.delete(messageId)
        signal?.removeEventListener('abort', onAbort)
      }

      set.add(entry)
      if (signal) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  /**
   * Subscribe an SSE consumer to `<channel>`. Replays messages after `afterSeq`
   * immediately and pushes future matching messages live. Returns unsubscribe fn.
   */
  function subscribeStream({ channel: rawChannel, afterSeq = 0, to, onMessage, onClose } = {}) {
    if (closed) throw bridgeError('BRIDGE_STOPPED', 'Duplex bus is closed', 503)
    const channel = validateChannelName(rawChannel)
    const seq = afterSeq === undefined || afterSeq === null || afterSeq === '' ? 0 : Number(afterSeq)
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw bridgeError('INVALID_AFTER_SEQ', 'afterSeq must be an integer >= 0', 400)
    }
    const toFilter = to !== undefined && to !== null && to !== ''
      ? validatePeerName(String(to), 'to')
      : null

    const ch = getOrOpenChannel(channel, { createIfMissing: true })
    for (const m of ch.messages) {
      if (m.seq > seq && matchesToFilter(m, toFilter)) {
        onMessage(m)
      }
    }

    const sub = {
      toFilter,
      push: onMessage,
      close: () => {
        ch.streams.delete(sub)
        onClose?.()
      },
    }
    ch.streams.add(sub)
    return () => {
      ch.streams.delete(sub)
    }
  }

  function hasSubscribers(channelName) {
    if (typeof channelName !== 'string' || !CHANNEL_NAME_RE.test(channelName)) return false
    const ch = channels.get(channelName)
    return Boolean(ch && (ch.waiters.size > 0 || ch.streams.size > 0))
  }

  /**
   * Auto-emit a DSH session lifecycle event (`session_idle`, `session_waiting_input`, `session_error`)
   * onto `"events"` and onto `<sessionChannel>` if subscribed.
   */
  function emitSessionEvent({ sessionId, event, detail = null }) {
    if (closed) return null
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return null
    const metadata = {
      event,
      ...(detail && isPlainObject(detail) ? detail : {}),
    }
    const primary = appendMessage({
      channel: 'events',
      from: 'dsh',
      to: '*',
      kind: 'event',
      sessionId,
      text: event,
      metadata,
    })

    const sessionChannel = sessionId.toLowerCase()
    if (CHANNEL_NAME_RE.test(sessionChannel) && hasSubscribers(sessionChannel)) {
      try {
        appendMessage({
          channel: sessionChannel,
          from: 'dsh',
          to: '*',
          kind: 'event',
          sessionId,
          text: event,
          metadata,
        })
      } catch {}
    }
    return primary
  }

  function stats() {
    let activeWaiters = 0
    let activeStreams = 0
    const channelList = []
    for (const ch of channels.values()) {
      activeWaiters += ch.waiters.size
      activeStreams += ch.streams.size
      channelList.push({
        name: ch.name,
        latestSeq: ch.lastSeq,
        buffered: ch.messages.length,
        subscribers: ch.waiters.size + ch.streams.size,
      })
    }
    let pendingReplies = 0
    for (const s of replyWaiters.values()) pendingReplies += s.size
    return {
      activeChannels: channels.size,
      activeWaiters,
      activeStreams,
      pendingReplies,
      channels: channelList,
      recentEvents: [...recentActivity].reverse(),
    }
  }

  function close() {
    closed = true
    for (const ch of channels.values()) {
      for (const w of [...ch.waiters]) w.close()
      ch.waiters.clear()
      for (const s of [...ch.streams]) s.close()
      ch.streams.clear()
    }
    for (const set of replyWaiters.values()) {
      for (const rw of [...set]) rw.close()
      set.clear()
    }
    replyWaiters.clear()
  }

  return {
    appendMessage,
    readMessages,
    waitForMessages,
    waitForReply,
    subscribeStream,
    hasSubscribers,
    emitSessionEvent,
    stats,
    close,
  }
}
