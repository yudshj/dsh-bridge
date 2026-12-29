#!/usr/bin/env node
/**
 * `@local/dsh-bridge` CLI (`dsh-bridge`)
 *
 * Commands:
 *   doctor
 *   list
 *   status <sid>
 *   send <sid> <text> [--mode steer|inject|queue] [--sender <id>] [--as-user] [--request-id <id>] [--wait] [--timeout <sec>]
 *   wait <sid> [--timeout 60] [--after <seq>]
 *   cancel <sid>
 *   create <ws> [text] [--preset <read-only|workspace-write|danger-full-access>] [--model <provider/model[:effort]>] [--wait] [--timeout <sec>]
 *   post --channel <ch> --from <peer> --to <peer> [--kind <k>] [--reply-to <id>] [--deliver-session <sid>] [--deliver-mode steer|inject|queue] [--sender <id>] [--as-user] <text>
 *   ask  --channel <ch> --from <peer> --to <peer> [--kind review_request] [--timeout 60] <text>
 *   inbox --channel <ch> [--after <seq>] [--to <peer>] [--wait <sec>] [--limit <n>]
 */

import fs from 'node:fs'
import { createBridgeClient, resolveClientOptions } from '../lib/client.js'
import { ALLOWED_PRESETS, socketPathOf, statusPathOf, tokenPathOf } from '../lib/config.js'
import { isMainModule } from '../lib/main-module.js'

const USAGE = `Usage: dsh-bridge [--json] [--client <name>] [--state-dir <dir>] [--socket <path>] <command> [options]

Session Control Commands:
  doctor                                      Inspect bridge status.json, 0600 files, and live Unix socket health
  list                                        List allowlisted DSH sessions
  status <session-id>                         Show live running / waitingForUser status of a DSH session
  send <session-id> <text> [--mode steer|inject|queue] [--sender <id>] [--as-user] [--wait]
                                              Deliver agent-message (default mode: steer) or --as-user prompt
  wait <session-id> [--timeout 60]            Wait for a turn to finish or request human input
  cancel <session-id>                         Request turn cancellation for an allowlisted session
  create <workspace> [text] [--preset <p>] [--model <provider/model[:effort]>]
                                              Create a new session (requires allowCreateSession=true in Settings)
                                              Presets: ${ALLOWED_PRESETS.join(', ')}

Full-Duplex Bus Commands:
  post --channel <ch> --from <peer> --to <peer> [--kind <k>] [--reply-to <id>] [--deliver-session <sid>] [--deliver-mode steer|inject|queue] [--sender <id>] [--as-user] <text>
  ask  --channel <ch> --from <peer> --to <peer> [--kind review_request] [--timeout 60] <text>
  inbox --channel <ch> [--after <seq>] [--to <peer>] [--wait <sec>] [--limit <n>]
`

function inspectFilePerm(filePath) {
  try {
    const st = fs.lstatSync(filePath)
    return {
      exists: true,
      modeOctal: '0' + (st.mode & 0o777).toString(8),
      private: process.platform === 'win32' || (st.mode & 0o077) === 0,
      isSocket: st.isSocket(),
      isFile: st.isFile(),
    }
  } catch {
    return { exists: false, modeOctal: null, private: false, isSocket: false, isFile: false }
  }
}

export async function runCli(argv = process.argv.slice(2), { env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  let jsonMode = false
  const globalOpts = {}
  const rest = []

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') jsonMode = true
    else if (a === '--client' && argv[i + 1]) globalOpts.client = argv[++i]
    else if (a.startsWith('--client=')) globalOpts.client = a.slice(9)
    else if (a === '--state-dir' && argv[i + 1]) globalOpts.stateDir = argv[++i]
    else if (a.startsWith('--state-dir=')) globalOpts.stateDir = a.slice(12)
    else if (a === '--socket' && argv[i + 1]) globalOpts.socketPath = argv[++i]
    else if (a.startsWith('--socket=')) globalOpts.socketPath = a.slice(9)
    else rest.push(a)
  }

  const cmd = rest[0]
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    stdout.write(USAGE)
    return 0
  }

  const args = rest.slice(1)
  const resolved = resolveClientOptions(globalOpts, env)
  const bridge = createBridgeClient(globalOpts, env)

  const print = (obj, humanFormatter) => {
    if (jsonMode) stdout.write(JSON.stringify(obj, null, 2) + '\n')
    else stdout.write(humanFormatter(obj) + '\n')
  }

  try {
    switch (cmd) {
      case 'doctor': {
        const statusFile = inspectFilePerm(statusPathOf(resolved.stateDir))
        const tokenFile = inspectFilePerm(tokenPathOf(resolved.stateDir))
        const sockFile = inspectFilePerm(resolved.socketPath || socketPathOf(resolved.stateDir))
        const localStatus = bridge.readLocalStatus()
        let liveHealth = null
        let healthError = null
        try {
          liveHealth = await bridge.health({ timeoutMs: 5000 })
        } catch (err) {
          healthError = { code: err?.code ?? 'ERROR', message: String(err?.message ?? err) }
        }

        const resolveAgentReady = Boolean(
          liveHealth?.capabilities?.optional?.resolveAgent
          ?? localStatus?.capabilities?.optional?.resolveAgent,
        )
        const healthy = Boolean(liveHealth?.ok && liveHealth?.listening && tokenFile.private && sockFile.private)
        const report = {
          healthy,
          resolveAgentReady,
          stateDir: resolved.stateDir,
          socketPath: resolved.socketPath,
          files: {
            status: statusFile,
            token: { exists: tokenFile.exists, modeOctal: tokenFile.modeOctal, private: tokenFile.private },
            socket: { exists: sockFile.exists, modeOctal: sockFile.modeOctal, private: sockFile.private, isSocket: sockFile.isSocket },
          },
          localStatus,
          liveHealth,
          error: healthError,
        }
        print(report, (r) => {
          const lines = [
            `DSH Bridge Doctor: ${r.healthy ? 'HEALTHY' : 'NOT READY'}`,
            `  stateDir:   ${r.stateDir}`,
            `  socketPath: ${r.socketPath} (${r.files.socket.exists ? r.files.socket.modeOctal : 'missing'})`,
            `  tokenFile:  ${r.files.token.exists ? r.files.token.modeOctal : 'missing'} (never printed)`,
            `  statusFile: ${r.files.status.exists ? r.files.status.modeOctal : 'missing'}`,
          ]
          if (r.liveHealth) {
            lines.push(`  listening:  ${r.liveHealth.listening} (pid ${r.liveHealth.pid}, v${r.liveHealth.version})`)
            lines.push(`  agentRelay: resolveAgent=${r.resolveAgentReady} (defaultMode: ${r.liveHealth.defaultPromptMode ?? 'steer'})`)
            lines.push(`  createSess: ${r.liveHealth.allowCreateSession} (maxPreset: ${r.liveHealth.maxCreatePreset})`)
            lines.push(`  allSessions: ${r.liveHealth.allowAllSessions === true}`)
            lines.push(`  allowlists: ${r.liveHealth.counts.allowedSessions} session(s), ${r.liveHealth.counts.allowedWorkspaces} workspace(s)`)
          } else if (r.localStatus) {
            lines.push(`  enabled:    ${r.localStatus.enabled} (reason: ${r.localStatus.reason ?? 'none'})`)
            lines.push(`  agentRelay: resolveAgent=${r.resolveAgentReady}`)
          }
          if (r.error) lines.push(`  diagnosis:  [${r.error.code}] ${r.error.message}`)
          return lines.join('\n')
        })
        return healthy ? 0 : 1
      }

      case 'list': {
        const res = await bridge.listSessions()
        print(res, (r) => {
          if (!r.sessions.length) return 'No allowlisted sessions.'
          return r.sessions.map((s) => {
            const flags = [
              s.running ? 'running' : 'idle',
              ...(s.waitingForUser ? ['WAITING_FOR_USER'] : []),
              `via:${s.allowReason}`,
            ].join(', ')
            return `${s.sessionId}  [${flags}]${s.title ? '  ' + s.title : ''}${s.cwd ? '  (' + s.cwd + ')' : ''}`
          }).join('\n')
        })
        return 0
      }

      case 'status': {
        const sid = args[0]
        if (!sid) throw new Error('Usage: dsh-bridge status <session-id>')
        const res = await bridge.sessionStatus(sid)
        print(res, (s) => [
          `Session:        ${s.sessionId}${s.title ? ` (${s.title})` : ''}`,
          `Active/Running: ${s.active} / ${s.running}`,
          `WaitingOnUser:  ${s.waitingForUser}${s.pendingInput?.length ? ` (${s.pendingInput.join(', ')})` : ''}`,
          `Queue/Cursor:   ${s.queueLength} queued, cursor=${s.cursor}`,
          ...(s.model ? [`Model:          ${s.model}`] : []),
          ...(s.cwd ? [`Workspace CWD:  ${s.cwd}`] : []),
          ...(s.lastError ? [`Last Error:     ${s.lastError}`] : []),
        ].join('\n'))
        return 0
      }

      case 'send': {
        let wait = false
        let timeoutSec = 60
        let requestId = undefined
        let mode = undefined
        let sender = undefined
        let asUser = false
        const pos = []
        for (let i = 0; i < args.length; i++) {
          const a = args[i]
          if (a === '--wait') wait = true
          else if (a === '--as-user') asUser = true
          else if (a === '--timeout' && args[i + 1]) timeoutSec = Number(args[++i])
          else if (a === '--request-id' && args[i + 1]) requestId = args[++i]
          else if (a === '--mode' && args[i + 1]) mode = args[++i]
          else if (a.startsWith('--mode=')) mode = a.slice(7)
          else if (a === '--sender' && args[i + 1]) sender = args[++i]
          else if (a.startsWith('--sender=')) sender = a.slice(9)
          else pos.push(a)
        }
        const [sid, ...textParts] = pos
        const text = textParts.join(' ')
        if (!sid || !text.trim()) {
          throw new Error('Usage: dsh-bridge send <session-id> <text> [--mode steer|inject|queue] [--sender <id>] [--as-user] [--wait] [--timeout 60]')
        }
        const res = await bridge.sendPrompt({
          sessionId: sid,
          text,
          ...(mode !== undefined ? { mode } : {}),
          ...(sender !== undefined ? { sender } : {}),
          ...(asUser ? { asUser: true } : {}),
          ...(requestId ? { requestId } : {}),
          ...(wait ? { wait: true, timeoutMs: Math.round(timeoutSec * 1000) } : {}),
        })
        print(res, (r) => {
          const base = `Accepted ${r.delivery ?? 'agent-message'} for ${r.sessionId} (mode: ${r.mode ?? 'steer'}${r.sender ? `, sender: ${r.sender}` : ''}, requestId: ${r.requestId})`
          if (!r.turn) return base
          return `${base}\nTurn reason: ${r.turn.reason}${r.turn.finalText ? `\n\n${r.turn.finalText}` : ''}`
        })
        return 0
      }

      case 'wait': {
        let timeoutSec = 60
        let afterSeq = -1
        const pos = []
        for (let i = 0; i < args.length; i++) {
          const a = args[i]
          if (a === '--timeout' && args[i + 1]) timeoutSec = Number(args[++i])
          else if (a === '--after' && args[i + 1]) afterSeq = Number(args[++i])
          else pos.push(a)
        }
        const sid = pos[0]
        if (!sid) throw new Error('Usage: dsh-bridge wait <session-id> [--timeout 60]')
        const res = await bridge.waitTurn({
          sessionId: sid,
          timeoutMs: Math.round(timeoutSec * 1000),
          afterSeq,
        })
        print(res, (r) => {
          if (r.finalText) return `[${r.reason}] ${r.sessionId}\n${r.finalText}`
          return `[${r.reason}] ${r.sessionId} (waitingForUser=${r.waitingForUser}, running=${r.state.running})`
        })
        return 0
      }

      case 'cancel': {
        const sid = args[0]
        if (!sid) throw new Error('Usage: dsh-bridge cancel <session-id>')
        const res = await bridge.cancelTurn(sid)
        print(res, r => `Cancellation requested for ${r.sessionId} (accepted=${r.accepted})`)
        return 0
      }

      case 'create': {
        let preset = undefined
        let model = undefined
        let wait = false
        let timeoutSec = 60
        const pos = []
        for (let i = 0; i < args.length; i++) {
          const a = args[i]
          if (a === '--preset' && args[i + 1]) preset = args[++i]
          else if (a === '--model' && args[i + 1]) model = args[++i]
          else if (a === '--wait') wait = true
          else if (a === '--timeout' && args[i + 1]) timeoutSec = Number(args[++i])
          else pos.push(a)
        }
        const [ws, ...textParts] = pos
        const text = textParts.join(' ')
        if (!ws) throw new Error(`Usage: dsh-bridge create <workspace> [text] [--preset ${ALLOWED_PRESETS.join('|')}] [--model <provider/model[:effort]>]`)
        const res = await bridge.createSession({
          workspace: ws,
          ...(text.trim() ? { text } : {}),
          ...(preset ? { preset } : {}),
          ...(model ? { model } : {}),
          ...(wait ? { wait: true, timeoutMs: Math.round(timeoutSec * 1000) } : {}),
        })
        print(res, r => `Created ${r.sessionId} in ${r.workspaceId} (preset=${r.preset}${r.model ? `, model=${r.model}` : ''}, prompted=${r.prompted})`)
        return 0
      }

      case 'post':
      case 'ask': {
        const isAsk = cmd === 'ask'
        let channel = ''
        let from = globalOpts.client || env.DSH_BRIDGE_CLIENT || 'cli'
        let to = '*'
        let kind = isAsk ? 'review_request' : undefined
        let inReplyTo = undefined
        let deliverSession = undefined
        let deliverMode = undefined
        let sender = undefined
        let asUser = false
        let timeoutSec = 60
        const pos = []

        for (let i = 0; i < args.length; i++) {
          const a = args[i]
          if (a === '--channel' && args[i + 1]) channel = args[++i]
          else if (a === '--from' && args[i + 1]) from = args[++i]
          else if (a === '--to' && args[i + 1]) to = args[++i]
          else if (a === '--kind' && args[i + 1]) kind = args[++i]
          else if (a === '--reply-to' && args[i + 1]) inReplyTo = args[++i]
          else if (a === '--deliver-session' && args[i + 1]) deliverSession = args[++i]
          else if ((a === '--deliver-mode' || a === '--mode') && args[i + 1]) deliverMode = args[++i]
          else if (a.startsWith('--deliver-mode=')) deliverMode = a.slice(15)
          else if (a.startsWith('--mode=')) deliverMode = a.slice(7)
          else if (a === '--sender' && args[i + 1]) sender = args[++i]
          else if (a.startsWith('--sender=')) sender = a.slice(9)
          else if (a === '--as-user') asUser = true
          else if (a === '--timeout' && args[i + 1]) timeoutSec = Number(args[++i])
          else pos.push(a)
        }
        const text = pos.join(' ')
        if (!channel || !text.trim()) {
          throw new Error(`Usage: dsh-bridge ${cmd} --channel <ch> --from <peer> --to <peer> <text>`)
        }
        const res = await bridge.duplexPost({
          channel,
          from,
          to,
          text,
          ...(kind ? { kind } : {}),
          ...(inReplyTo ? { inReplyTo } : {}),
          ...(deliverSession ? { deliverToSession: true, sessionId: deliverSession } : {}),
          ...(deliverMode !== undefined ? { deliverMode } : {}),
          ...(sender !== undefined ? { sender } : {}),
          ...(asUser ? { asUser: true } : {}),
          ...(isAsk ? { awaitReply: true, timeoutMs: Math.round(timeoutSec * 1000) } : {}),
        })

        if (isAsk) {
          print(res, (r) => {
            if (r.timedOut || !r.reply) {
              return `[TIMEOUT] No reply received for ${r.message.id} on #${r.message.channel}`
            }
            return `[REPLY from ${r.reply.from}] (${r.reply.id} -> ${r.message.id})\n${r.reply.text}`
          })
          return res.timedOut ? 2 : 0
        }

        print(res, r => `Posted ${r.message.id} (seq=${r.message.seq}) on #${r.message.channel} [${r.message.from} -> ${r.message.to}]`)
        return 0
      }

      case 'inbox': {
        let channel = ''
        let afterSeq = 0
        let to = undefined
        let waitSec = 0
        let limit = 50
        for (let i = 0; i < args.length; i++) {
          const a = args[i]
          if (a === '--channel' && args[i + 1]) channel = args[++i]
          else if (a === '--after' && args[i + 1]) afterSeq = Number(args[++i])
          else if (a === '--to' && args[i + 1]) to = args[++i]
          else if (a === '--wait' && args[i + 1]) waitSec = Number(args[++i])
          else if (a === '--limit' && args[i + 1]) limit = Number(args[++i])
        }
        if (!channel) throw new Error('Usage: dsh-bridge inbox --channel <ch> [--after <seq>] [--to <peer>] [--wait <sec>]')
        const res = waitSec > 0
          ? await bridge.duplexWait({ channel, afterSeq, timeoutMs: Math.round(waitSec * 1000), to, limit })
          : await bridge.duplexMessages({ channel, afterSeq, limit, to })

        print(res, (r) => {
          if (!r.messages.length) return `No messages on #${r.channel} after seq ${afterSeq} (latestSeq=${r.latestSeq}).`
          return r.messages.map(m => `[seq=${m.seq} id=${m.id}] ${m.from} -> ${m.to} (${m.kind})${m.inReplyTo ? ` re:${m.inReplyTo}` : ''}\n  ${m.text}`).join('\n')
        })
        return 0
      }

      default:
        throw new Error(`Unknown command "${cmd}". Run "dsh-bridge --help" for usage.`)
    }
  } catch (err) {
    const code = typeof err?.code === 'string' ? err.code : 'ERROR'
    if (jsonMode) {
      stderr.write(JSON.stringify({ ok: false, error: { code, message: String(err?.message ?? err) } }) + '\n')
    } else {
      stderr.write(`dsh-bridge error [${code}]: ${err?.message ?? err}\n`)
    }
    return 1
  }
}

if (isMainModule(import.meta.url)) {
  runCli().then((code) => {
    process.exitCode = code
  })
}
