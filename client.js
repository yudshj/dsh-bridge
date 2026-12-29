/**
 * Browser Settings UI for `@local/dsh-bridge` (External Leader Bridge).
 * Bundler-free IIFE loaded by DSH Web / DSH Desktop via `window.__ModuleLoader__`.
 */
(function dshBridgeClient() {
  if (typeof window === 'undefined' || window.__ModuleLoader__ === undefined) return
  const ID = '@local/dsh-bridge'
  const NS = 'dsh-bridge'
  const presetLabels = {
    'read-only': 'presetReadOnly',
    'workspace-write': 'presetWorkspaceWrite',
    'danger-full-access': 'presetFullAccess',
  }

  const en = {
    nav: 'External Leader Bridge',
    title: 'External Leader Bridge',
    intro: 'Connect local clients to DSH sessions and the full-duplex message bus through a private Unix socket (0600 + Bearer token). Each client uses a non-owner remoteAccess peer.',
    loading: 'Loading bridge status…',
    loadFailed: 'Could not load bridge status: {message}',
    refreshFailed: 'Could not refresh status: {message}. Showing last known state.',
    dismiss: 'Dismiss',
    fromConfig: 'From plugin config',
    fromUi: 'Saved in Settings',
    masterTitle: 'Enable External Leader Bridge',
    masterDesc: 'Starts the local Unix socket listener and registers the non-owner external-leader policy.',
    masterAria: 'Enable External Leader Bridge',
    stateListening: 'Listening',
    stateDisabled: 'Off',
    stateWaitingCaps: 'Waiting for DSH capabilities',
    stateError: 'Error',
    socketLabel: 'Unix socket',
    tokenLabel: 'Bearer token',
    tokenReady: 'Ready (0600)',
    tokenPending: 'Generated when enabled',
    tokenUpdated: 'updated {time}',
    deliveryModeInfo: 'Delivery: native agent-message ({mode} default; supports steer / inject / queue)',
    rotateToken: 'Rotate Bridge Token',
    rotatingToken: 'Rotating…',
    tokenRotatedMsg: 'Bridge token rotated. Local MCP/CLI clients reading the token file pick it up automatically.',
    confirmRotate: 'Rotate the local bridge Bearer token now? Processes using a pinned DSH_BRIDGE_TOKEN environment variable must reload it.',
    capsTitle: 'DSH Host Capabilities',
    capRequired: 'required',
    capOptional: 'optional',
    capOk: 'ready',
    capMissing: 'missing',
    policyTitle: 'Session Creation Policy',
    createToggleTitle: 'Allow creating new sessions (create_session)',
    createToggleDesc: 'OFF by default. When enabled, external leaders may only create sessions inside allowlisted workspaces below, restricted to maxCreatePreset.',
    createToggleAria: 'Allow creating new sessions',
    badgeDefaultOff: 'Default: OFF',
    presetLabel: 'Default permission limit for new sessions',
    presetCeilingNote: 'Static config ceiling: {ceiling}',
    presetOption: '{name} ({id})',
    presetReadOnly: 'Read Only',
    presetWorkspaceWrite: 'Workspace Write',
    presetFullAccess: 'Full Access',
    fullAccessWarning: 'New sessions can modify files outside the workspace and run commands without approval. Existing sessions keep their permissions.',
    sessionsTitle: 'Session access',
    allSessionsTitle: 'Allow all sessions',
    allSessionsOn: 'Enabled',
    allSessionsUnavailable: 'Reload the bridge component in Plugins to use this switch. If the host cannot reload it, restart DSH.',
    allSessionsDesc: 'Let connected clients inspect, prompt, wait on, and cancel every current and future top-level session. Creation still requires an allowed workspace.',
    allSessionsActive: 'All top-level sessions are accessible. Turn this off to restore the saved session and workspace lists.',
    sessionsHelp: 'Allow individual session IDs below or grant access by workspace.',
    sessionsEmpty: 'No individual session IDs allowlisted yet.',
    sessionPlaceholder: 'session-<id>',
    addSession: 'Allow session',
    quickSessionsTitle: 'Quick-add active DSH sessions',
    allowBtn: 'Allow',
    removeBtn: 'Remove',
    runningBadge: 'running',
    waitingBadge: 'waiting for user',
    workspacesTitle: 'Allowed Workspaces',
    workspacesHelp: 'Accepts DSH workspace IDs or absolute workspace paths. Required for create_session when session creation is enabled.',
    workspacesEmpty: 'No workspaces allowlisted yet.',
    workspacePlaceholder: 'workspace-id or /absolute/path/to/workspace',
    addWorkspace: 'Allow workspace',
    quickWorkspacesTitle: 'Quick-add detected workspaces',
    duplexTitle: 'Full-Duplex Message Bus',
    duplexSummary: '{channels} active channel(s) · {waiters} waiter(s) · {streams} SSE stream(s) · {replies} pending reply(s)',
    duplexEmpty: 'No recent duplex messages yet.',
    duplexDelivered: 'delivered to session',
    setupTitle: 'External Harness Setup (No Inline Secrets)',
    setupHelp: 'The MCP server reads the private 0600 token file locally on startup—never paste the raw token into config files.',
    copyBtn: 'Copy',
    copiedBtn: 'Copied',
    auditTitle: 'Recent Bridge Audit (Metadata Only)',
    auditEmpty: 'No bridge requests recorded in this session yet.',
  }

  const zh = {
    nav: '外部主控桥接',
    title: '外部主控桥接（External Leader Bridge）',
    intro: '本机客户端通过私有 Unix 域套接字（0600 + Bearer 令牌）访问 DSH 会话和全双工消息总线。每个客户端使用独立的非 owner 身份。',
    loading: '正在读取桥接状态…',
    loadFailed: '无法读取桥接状态：{message}',
    refreshFailed: '无法刷新状态：{message}（当前显示最近一次已知状态）。',
    dismiss: '知道了',
    fromConfig: '来自插件配置',
    fromUi: '设置页已保存',
    masterTitle: '启用外部主控桥接（Enable External Leader Bridge）',
    masterDesc: '启动本机 Unix 域套接字监听，并注册非 owner 的 external-leader 访问控制策略。',
    masterAria: '启用外部主控桥接',
    stateListening: '监听中',
    stateDisabled: '已关闭',
    stateWaitingCaps: '等待 DSH 宿主能力就绪',
    stateError: '异常',
    socketLabel: 'Unix 套接字',
    tokenLabel: 'Bearer 令牌',
    tokenReady: '已就绪（0600）',
    tokenPending: '首次启用时自动生成',
    tokenUpdated: '更新于 {time}',
    deliveryModeInfo: '消息投递：原生 agent-message（默认 {mode}；支持 steer / inject / queue）',
    rotateToken: '轮换桥接令牌',
    rotatingToken: '正在轮换…',
    tokenRotatedMsg: '桥接令牌已轮换。直接读取本地令牌文件的 MCP / CLI 客户端会自动无缝切换。',
    confirmRotate: '确定立即轮换本机桥接 Bearer 令牌吗？通过环境变量 DSH_BRIDGE_TOKEN 固定旧令牌的进程需要重新加载。',
    capsTitle: 'DSH 宿主能力探测',
    capRequired: '必需',
    capOptional: '可选增强',
    capOk: '可用',
    capMissing: '缺失',
    policyTitle: '新建会话策略',
    createToggleTitle: '允许新建会话（create_session）',
    createToggleDesc: '默认关闭（OFF）。开启后，外部主控仅能在下方白名单工作区内创建新会话，并强制受限于最大权限预设上限。',
    createToggleAria: '允许新建会话',
    badgeDefaultOff: '默认关闭',
    presetLabel: '新建会话默认权限上限',
    presetCeilingNote: '静态配置上限：{ceiling}',
    presetOption: '{name}（{id}）',
    presetReadOnly: '仅可查看',
    presetWorkspaceWrite: '工作区内修改',
    presetFullAccess: '完全权限',
    fullAccessWarning: '新会话可以修改工作区外的文件，并且无需审批即可执行命令。已有会话的权限保持不变。',
    sessionsTitle: '会话访问权限',
    allSessionsTitle: '允许所有会话',
    allSessionsOn: '已开启',
    allSessionsUnavailable: '请在插件管理中重新加载桥接组件以使用此开关。若宿主不支持热加载，请重启 DSH。',
    allSessionsDesc: '允许已接入的客户端查看现有和今后的所有主会话、发送消息、等待回复和取消运行。新建会话仍受工作区白名单限制。',
    allSessionsActive: '已放行所有主会话。关闭后自动恢复下方保存的会话和工作区白名单。',
    sessionsHelp: '可按会话 ID 单独放行，也可通过下方工作区白名单批量放行。',
    sessionsEmpty: '尚未单独添加允许的会话 ID。',
    sessionPlaceholder: 'session-<id>',
    addSession: '添加会话',
    quickSessionsTitle: '快捷添加当前活跃的 DSH 会话',
    allowBtn: '允许',
    removeBtn: '移除',
    runningBadge: '运行中',
    waitingBadge: '等待用户确认',
    workspacesTitle: '允许的工作区白名单（Allowed Workspaces）',
    workspacesHelp: '支持填写 DSH 工作区 ID 或工作区绝对路径。当开启允许新建会话时，只能在这些工作区内创建。',
    workspacesEmpty: '尚未添加允许的工作区。',
    workspacePlaceholder: '工作区 ID 或 /绝对路径/工作区',
    addWorkspace: '添加工作区',
    quickWorkspacesTitle: '快捷添加已识别工作区',
    duplexTitle: '全双工消息总线（Full-Duplex Bus）',
    duplexSummary: '{channels} 个活跃通道 · {waiters} 个长轮询等待 · {streams} 条 SSE 流 · {replies} 个待回复请求',
    duplexEmpty: '暂无近期全双工通信事件。',
    duplexDelivered: '已投递至会话',
    setupTitle: '外部主控接入配置（不含明文密钥）',
    setupHelp: 'MCP 服务在本机启动时直接读取 0600 私有令牌文件，切勿将令牌明文写入外部配置文件。',
    copyBtn: '复制',
    copiedBtn: '已复制',
    auditTitle: '近期桥接审计记录（仅元数据）',
    auditEmpty: '本次运行尚无外部调用记录。',
  }

  const CSS = `
.dshb-root{display:flex;flex-direction:column;gap:16px;padding:4px 0 28px;color:var(--dsw-alias-label-primary);font-size:14px;line-height:1.5}
.dshb-title{margin:0;font-size:16px;font-weight:600}
.dshb-subtitle{margin:0;font-size:14px;font-weight:600}
.dshb-muted{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px}
.dshb-card{display:flex;flex-direction:column;gap:10px;padding:14px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
.dshb-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.dshb-grow{flex:1;min-width:200px}
.dshb-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dshb-code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;word-break:break-all}
.dshb-pre{margin:0;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;overflow-x:auto;white-space:pre-wrap;word-break:break-all}
.dshb-dot{display:inline-block;width:8px;height:8px;margin-right:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#999)}
.dshb-dot[data-state=listening]{background:var(--dsw-alias-state-success-primary,#2a2)}
.dshb-dot[data-state=waiting]{background:var(--dsw-alias-state-warning-primary,#d90)}
.dshb-dot[data-state=error]{background:var(--dsw-alias-state-error-primary,#d33)}
.dshb-badges{display:flex;flex-wrap:wrap;gap:6px}
.dshb-badge{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);font-size:12px;color:var(--dsw-alias-label-secondary)}
.dshb-badge[data-ok=true]{border-color:rgba(34,160,60,.35);color:var(--dsw-alias-label-primary)}
.dshb-badge[data-ok=false][data-req=true]{border-color:var(--dsw-alias-state-error-primary,#d33);color:var(--dsw-alias-state-error-primary,#d33)}
.dshb-tag{display:inline-block;padding:1px 7px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);font-size:11px;color:var(--dsw-alias-label-secondary)}
.dshb-list{display:flex;flex-direction:column;gap:6px;margin:0;padding:0;list-style:none}
.dshb-item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2)}
.dshb-form{display:flex;gap:8px;flex-wrap:wrap}
.dshb-input,.dshb-select{height:32px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;min-width:220px;flex:1}
.dshb-select{flex:0 1 auto;min-width:160px;max-width:100%}
.dshb-button{position:relative;height:30px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer}
.dshb-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2))}
.dshb-button:disabled{opacity:.5;cursor:default}
.dshb-button[data-primary=true]{border-color:transparent;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary,#2454c6));color:var(--dsw-alias-label-primary-foreground,#fff)}
.dshb-switch{position:relative;flex:none;width:38px;height:22px;padding:0;border:0;border-radius:11px;background:var(--dsw-alias-border-l2,#ccc);cursor:pointer;transition:background .15s}
.dshb-switch[aria-checked=true]{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary,#2454c6))}
.dshb-switch::after{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-bg-base,#fff);box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .15s}
.dshb-switch[aria-checked=true]::after{transform:translateX(16px)}
.dshb-switch:disabled{opacity:.5;cursor:default}
.dshb-alert{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary,#d33);font-size:13px}
.dshb-ok{margin:0;color:var(--dsw-alias-state-success-primary,#2a2);font-size:13px}
@media (prefers-reduced-motion:reduce){.dshb-switch,.dshb-switch::after{transition:none}}
`

  function apiUrl(endpoint) {
    const link = typeof document !== 'undefined' ? document.querySelector('link[rel="manifest"]') : null
    const base = link?.href ? new URL('./', link.href) : new URL('/', window.location.href)
    return new URL(`api/dsh-bridge.${endpoint}`, base).href
  }

  async function callApi(endpoint, body) {
    const response = await fetch(apiUrl(endpoint), {
      method: body ? 'POST' : 'GET',
      credentials: 'same-origin',
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
    return data
  }

  const fmtTime = iso => (iso ? new Date(iso).toLocaleTimeString() : '')

  function buildSnippets(setup = {}) {
    const mcpPath = setup.mcpServerPath || '/path/to/dsh-bridge/mcp/server.mjs'
    const pluginDir = mcpPath.replace(/[\\/]mcp[\\/]server\.mjs$/, '/antigravity-plugin')
    const setupPath = mcpPath.replace(/[\\/]mcp[\\/]server\.mjs$/, '/bin/setup-antigravity.mjs')
    const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'"
    const envBlock = setup.customStateDir ? `,\n      "env": { "DSH_BRIDGE_STATE_DIR": ${JSON.stringify(setup.customStateDir)} }` : ''
    const envPrefix = setup.customStateDir ? `DSH_BRIDGE_STATE_DIR=${JSON.stringify(setup.customStateDir)} ` : ''
    const tomlEnv = setup.customStateDir ? `\nenv = { DSH_BRIDGE_STATE_DIR = ${JSON.stringify(setup.customStateDir)} }` : ''
    return [
      {
        id: 'antigravity-plugin',
        label: 'Antigravity Plugins Manager (Recommended)',
        code: `node ${shellQuote(setupPath)} && mkdir -p ~/.gemini/config/plugins && ln -s ${shellQuote(pluginDir)} ~/.gemini/config/plugins/dsh-bridge`,
      },
      {
        id: 'antigravity',
        label: 'Antigravity (mcp_config.json)',
        code: `{\n  "mcpServers": {\n    "dsh-bridge": {\n      "command": "node",\n      "args": [${JSON.stringify(mcpPath)}, "--client", "antigravity"]${envBlock}\n    }\n  }\n}`,
      },
      {
        id: 'claude-code',
        label: 'Claude Code',
        code: `${envPrefix}claude mcp add dsh-bridge -- node ${mcpPath} --client claude-code`,
      },
      {
        id: 'codex',
        label: 'Codex CLI (~/.codex/config.toml)',
        code: `[mcp_servers.dsh_bridge]\ncommand = "node"\nargs = [${JSON.stringify(mcpPath)}, "--client", "codex"]\ntool_timeout_sec = 320${tomlEnv}`,
      },
    ]
  }

  window.__ModuleLoader__.load({
    id: ID,
    factory(require) {
      const React = require('react')
      const h = React.createElement
      const { useCallback, useEffect, useRef, useState, useSyncExternalStore } = React
      let translate = key => key
      let localeSubscribe = () => () => {}
      let localeSnapshot = () => undefined

      function Section() {
        useSyncExternalStore(localeSubscribe, localeSnapshot)
        const t = translate
        const [data, setData] = useState(undefined)
        const [loadError, setLoadError] = useState('')
        const [actionError, setActionError] = useState('')
        const [notice, setNotice] = useState('')
        const [pending, setPending] = useState({})
        const [sessionInput, setSessionInput] = useState('')
        const [workspaceInput, setWorkspaceInput] = useState('')
        const [copied, setCopied] = useState('')
        const version = useRef(0)
        const polling = useRef(false)

        const refresh = useCallback(async (force = false) => {
          if (polling.current || (!force && document.hidden)) return
          polling.current = true
          const v = ++version.current
          try {
            const next = await callApi('state')
            if (v === version.current) {
              setData(next)
              setLoadError('')
            }
          } catch (e) {
            if (v === version.current) setLoadError(String(e?.message ?? e))
          } finally {
            polling.current = false
          }
        }, [])

        useEffect(() => {
          void refresh(true)
          const timer = setInterval(() => void refresh(), 2500)
          const onVisible = () => { if (!document.hidden) void refresh() }
          document.addEventListener('visibilitychange', onVisible)
          return () => {
            clearInterval(timer)
            document.removeEventListener('visibilitychange', onVisible)
          }
        }, [refresh])

        const act = async (scope, body) => {
          setPending(p => ({ ...p, [scope]: true }))
          setActionError('')
          setNotice('')
          version.current++
          try {
            const r = await callApi('action', body)
            version.current++
            setData(r)
            setLoadError('')
            if (r.tokenRotated) setNotice(t('tokenRotatedMsg'))
            return true
          } catch (e) {
            setActionError(String(e?.message ?? e))
            return false
          } finally {
            setPending(p => {
              const next = { ...p }
              delete next[scope]
              return next
            })
          }
        }

        const header = h('div', null,
          h('h2', { className: 'dshb-title' }, t('title')),
          h('p', { className: 'dshb-muted' }, t('intro')))

        if (data === undefined) {
          return h('div', { className: 'dshb-root' },
            h('style', null, CSS),
            header,
            loadError
              ? h('div', { className: 'dshb-alert', role: 'alert' }, h('span', null, t('loadFailed', { message: loadError })))
              : h('p', { className: 'dshb-muted' }, t('loading')))
        }

        const caps = data.capabilities || { required: {}, optional: {}, ready: false }
        const runtimeState = !data.enabled
          ? 'disabled'
          : data.listening
            ? 'listening'
            : !caps.ready
              ? 'waiting'
              : 'error'
        const runtimeLabel = runtimeState === 'listening'
          ? t('stateListening')
          : runtimeState === 'disabled'
            ? t('stateDisabled')
            : runtimeState === 'waiting'
              ? t('stateWaitingCaps')
              : t('stateError')

        const capItems = [
          { name: 'typertGateway', ok: Boolean(caps.required?.typertGateway), req: true },
          { name: 'connection', ok: Boolean(caps.required?.connection), req: true },
          { name: 'remoteAccess', ok: Boolean(caps.required?.remoteAccess), req: true },
          { name: 'resolveAgent', ok: Boolean(caps.optional?.resolveAgent), req: false },
          { name: 'permissionPresets', ok: Boolean(caps.optional?.permissionSetPreset || caps.optional?.permissionPresets), req: false },
          { name: 'sessionController', ok: Boolean(caps.optional?.sessionController), req: false },
          { name: 'sessionProjections', ok: Boolean(caps.optional?.sessionProjections), req: false },
        ]

        const supportsAllSessions = typeof data.allowAllSessions === 'boolean'
        const presetIds = Object.keys(presetLabels)
        const ceiling = presetIds.includes(data.maxCreatePresetCeiling) ? data.maxCreatePresetCeiling : 'workspace-write'
        const ceilingRank = presetIds.indexOf(ceiling)
        const presetName = id => t('presetOption', { name: t(presetLabels[id]), id })
        const quickSessions = (data.liveSessions || []).filter(s => !s.alreadyAllowed)
        const quickWorkspaces = (data.liveWorkspaces || []).filter(w => !w.alreadyAllowed)
        const duplex = data.duplex || { activeChannels: 0, activeWaiters: 0, activeStreams: 0, pendingReplies: 0, recentEvents: [] }
        const snippets = buildSnippets(data.setup)

        return h('div', { className: 'dshb-root' },
          h('style', null, CSS),
          header,

          loadError && h('div', { className: 'dshb-alert', role: 'status' },
            h('span', null, t('refreshFailed', { message: loadError }))),

          actionError && h('div', { className: 'dshb-alert', role: 'alert' },
            h('span', null, actionError),
            h('button', { type: 'button', className: 'dshb-button', onClick: () => setActionError('') }, t('dismiss'))),

          notice && h('p', { className: 'dshb-ok', role: 'status' }, notice),

          // 1. Master Switch & Live Status Card
          h('section', { className: 'dshb-card' },
            h('div', { className: 'dshb-row' },
              h('div', { className: 'dshb-grow' },
                h('div', { className: 'dshb-subtitle' },
                  t('masterTitle'), ' ',
                  h('span', { className: 'dshb-tag' }, data.enabledSource === 'ui' ? t('fromUi') : t('fromConfig'))),
                h('p', { className: 'dshb-muted' }, t('masterDesc'))),
              h('button', {
                type: 'button',
                role: 'switch',
                'data-switch': 'enabled',
                className: 'dshb-switch',
                'aria-checked': Boolean(data.enabled),
                'aria-label': t('masterAria'),
                disabled: Boolean(pending.enabled),
                onClick: () => void act('enabled', { action: 'setEnabled', enabled: !data.enabled }),
              })),
            h('div', { className: 'dshb-meta' },
              h('span', { 'aria-live': 'polite' },
                h('span', { className: 'dshb-dot', 'data-state': runtimeState }),
                runtimeLabel,
                data.reason && data.enabled && !data.listening ? ` (${data.reason})` : ''),
              h('span', null, `${t('socketLabel')}: `, h('code', { className: 'dshb-code' }, data.socketPath || '')),
              h('span', null, `${t('tokenLabel')}: ${data.tokenReady ? t('tokenReady') : t('tokenPending')}`,
                data.tokenUpdatedAt ? ` · ${t('tokenUpdated', { time: fmtTime(data.tokenUpdatedAt) })}` : ''),
              h('span', null, t('deliveryModeInfo', { mode: data.defaultPromptMode || 'steer' })),
              h('button', {
                type: 'button',
                className: 'dshb-button',
                disabled: Boolean(pending.rotateToken),
                onClick: () => {
                  if (typeof window.confirm === 'function' && !window.confirm(t('confirmRotate'))) return
                  void act('rotateToken', { action: 'rotateToken' })
                },
              }, pending.rotateToken ? t('rotatingToken') : t('rotateToken'))),
            h('div', null,
              h('div', { className: 'dshb-muted' }, t('capsTitle')),
              h('div', { className: 'dshb-badges' },
                capItems.map(c => h('span', {
                  key: c.name,
                  className: 'dshb-badge',
                  'data-ok': String(c.ok),
                  'data-req': String(c.req),
                }, `${c.name}: ${c.ok ? t('capOk') : t('capMissing')} (${c.req ? t('capRequired') : t('capOptional')})`))))),

          // 2. Session Creation Policy Card (`allowCreateSession` OFF by default)
          h('section', { className: 'dshb-card' },
            h('div', { className: 'dshb-subtitle' }, t('policyTitle')),
            h('div', { className: 'dshb-row' },
              h('div', { className: 'dshb-grow' },
                h('div', null,
                  h('strong', null, t('createToggleTitle')), ' ',
                  h('span', { className: 'dshb-tag' }, t('badgeDefaultOff')), ' ',
                  h('span', { className: 'dshb-tag' }, data.allowCreateSessionSource === 'ui' ? t('fromUi') : t('fromConfig'))),
                h('p', { className: 'dshb-muted' }, t('createToggleDesc'))),
              h('button', {
                type: 'button',
                role: 'switch',
                'data-switch': 'allowCreateSession',
                className: 'dshb-switch',
                'aria-checked': Boolean(data.allowCreateSession),
                'aria-label': t('createToggleAria'),
                disabled: Boolean(pending.allowCreateSession),
                onClick: () => void act('allowCreateSession', {
                  action: 'setAllowCreateSession',
                  allowCreateSession: !data.allowCreateSession,
                }),
              })),
            h('div', { className: 'dshb-row' },
              h('label', { className: 'dshb-muted', htmlFor: 'dshb-create-preset' },
                t('presetLabel'),
                ceiling !== 'danger-full-access' && h('span', { style: { display: 'block' } }, t('presetCeilingNote', { ceiling: presetName(ceiling) }))),
              h('select', {
                id: 'dshb-create-preset',
                className: 'dshb-select',
                value: data.maxCreatePreset || 'workspace-write',
                disabled: Boolean(pending.preset) || ceiling === 'read-only',
                onChange: e => void act('preset', { action: 'setMaxCreatePreset', maxCreatePreset: e.target.value }),
              },
              presetIds.map((id, rank) => h('option', {
                key: id, value: id, disabled: rank > ceilingRank,
              }, presetName(id))))),
            data.maxCreatePreset === 'danger-full-access' &&
              h('p', { className: 'dshb-alert', role: 'status' }, t('fullAccessWarning'))),

          // 3. Session access and saved ID allowlist
          h('section', { className: 'dshb-card' },
            h('div', { className: 'dshb-subtitle' }, t('sessionsTitle')),
            h('div', { className: 'dshb-row' },
              h('div', { className: 'dshb-grow' },
                h('div', null,
                  h('strong', null, t('allSessionsTitle')), ' ',
                  h('span', { className: 'dshb-tag' }, t(data.allowAllSessions ? 'allSessionsOn' : 'badgeDefaultOff')), ' ',
                  h('span', { className: 'dshb-tag' }, data.allowAllSessionsSource === 'ui' ? t('fromUi') : t('fromConfig'))),
                h('p', { className: 'dshb-muted', id: 'dshb-all-help' }, t(supportsAllSessions ? 'allSessionsDesc' : 'allSessionsUnavailable'))),
              h('button', {
                type: 'button',
                role: 'switch',
                'data-switch': 'allowAllSessions',
                className: 'dshb-switch',
                'aria-checked': Boolean(data.allowAllSessions),
                'aria-label': t('allSessionsTitle'),
                'aria-describedby': 'dshb-all-help',
                disabled: !supportsAllSessions || Boolean(pending.allowAllSessions),
                onClick: () => void act('allowAllSessions', {
                  action: 'setAllowAllSessions',
                  allowAllSessions: !data.allowAllSessions,
                }),
              })),
            h('p', { className: 'dshb-muted', role: 'status' }, t(data.allowAllSessions ? 'allSessionsActive' : 'sessionsHelp')),
            (data.sessions || []).length === 0
              ? h('p', { className: 'dshb-muted' }, t('sessionsEmpty'))
              : h('ul', { className: 'dshb-list' },
                (data.sessions || []).map(s => h('li', { key: s.id, className: 'dshb-item' },
                  h('div', { className: 'dshb-grow' },
                    h('code', { className: 'dshb-code' }, s.id),
                    s.title ? ` — ${s.title}` : '',
                    ' ',
                    h('span', { className: 'dshb-tag' }, s.source === 'config' ? t('fromConfig') : t('fromUi')),
                    s.running ? h('span', { className: 'dshb-tag' }, ` · ${t('runningBadge')}`) : null,
                    s.waitingForUser ? h('span', { className: 'dshb-tag' }, ` · ${t('waitingBadge')}`) : null),
                  s.source === 'ui' && h('button', {
                    type: 'button',
                    className: 'dshb-button',
                    disabled: Boolean(pending[`rm:${s.id}`]),
                    onClick: () => void act(`rm:${s.id}`, { action: 'removeSession', sessionId: s.id }),
                  }, t('removeBtn'))))),
            h('form', {
              className: 'dshb-form',
              'data-form': 'addSession',
              onSubmit: async (ev) => {
                ev.preventDefault()
                const clean = sessionInput.trim()
                if (!clean || pending.addSession) return
                if (await act('addSession', { action: 'addSession', sessionId: clean })) setSessionInput('')
              },
            },
            h('input', {
              className: 'dshb-input',
              type: 'text',
              autoComplete: 'off',
              spellCheck: false,
              placeholder: t('sessionPlaceholder'),
              value: sessionInput,
              onChange: e => setSessionInput(e.target.value),
            }),
            h('button', {
              type: 'submit',
              className: 'dshb-button',
              'data-primary': true,
              disabled: Boolean(pending.addSession) || !sessionInput.trim(),
            }, t('addSession'))),
            quickSessions.length > 0 && h('div', null,
              h('div', { className: 'dshb-muted' }, t('quickSessionsTitle')),
              h('ul', { className: 'dshb-list' },
                quickSessions.slice(0, 12).map(s => h('li', { key: s.sessionId, className: 'dshb-item' },
                  h('div', { className: 'dshb-grow' },
                    h('code', { className: 'dshb-code' }, s.sessionId),
                    s.title ? ` — ${s.title}` : '',
                    s.cwd ? h('div', { className: 'dshb-muted' }, s.cwd) : null),
                  h('button', {
                    type: 'button',
                    className: 'dshb-button',
                    disabled: Boolean(pending[`qa:${s.sessionId}`]),
                    onClick: () => void act(`qa:${s.sessionId}`, { action: 'addSession', sessionId: s.sessionId }),
                  }, t('allowBtn'))))))),

          // 4. Allowed Workspaces Card
          h('section', { className: 'dshb-card' },
            h('div', { className: 'dshb-subtitle' }, t('workspacesTitle')),
            h('p', { className: 'dshb-muted' }, t('workspacesHelp')),
            (data.workspaces || []).length === 0
              ? h('p', { className: 'dshb-muted' }, t('workspacesEmpty'))
              : h('ul', { className: 'dshb-list' },
                (data.workspaces || []).map(w => h('li', { key: w.value, className: 'dshb-item' },
                  h('div', { className: 'dshb-grow' },
                    h('code', { className: 'dshb-code' }, w.value),
                    ' ',
                    h('span', { className: 'dshb-tag' }, w.source === 'config' ? t('fromConfig') : t('fromUi'))),
                  w.source === 'ui' && h('button', {
                    type: 'button',
                    className: 'dshb-button',
                    disabled: Boolean(pending[`rmw:${w.value}`]),
                    onClick: () => void act(`rmw:${w.value}`, { action: 'removeWorkspace', workspace: w.value }),
                  }, t('removeBtn'))))),
            h('form', {
              className: 'dshb-form',
              'data-form': 'addWorkspace',
              onSubmit: async (ev) => {
                ev.preventDefault()
                const clean = workspaceInput.trim()
                if (!clean || pending.addWorkspace) return
                if (await act('addWorkspace', { action: 'addWorkspace', workspace: clean })) setWorkspaceInput('')
              },
            },
            h('input', {
              className: 'dshb-input',
              type: 'text',
              autoComplete: 'off',
              spellCheck: false,
              placeholder: t('workspacePlaceholder'),
              value: workspaceInput,
              onChange: e => setWorkspaceInput(e.target.value),
            }),
            h('button', {
              type: 'submit',
              className: 'dshb-button',
              'data-primary': true,
              disabled: Boolean(pending.addWorkspace) || !workspaceInput.trim(),
            }, t('addWorkspace'))),
            quickWorkspaces.length > 0 && h('div', null,
              h('div', { className: 'dshb-muted' }, t('quickWorkspacesTitle')),
              h('ul', { className: 'dshb-list' },
                quickWorkspaces.slice(0, 12).map(w => h('li', { key: w.id, className: 'dshb-item' },
                  h('div', { className: 'dshb-grow' },
                    h('code', { className: 'dshb-code' }, w.id),
                    w.name ? ` — ${w.name}` : '',
                    w.path ? h('div', { className: 'dshb-muted' }, w.path) : null),
                  h('button', {
                    type: 'button',
                    className: 'dshb-button',
                    disabled: Boolean(pending[`qaw:${w.id}`]),
                    onClick: () => void act(`qaw:${w.id}`, { action: 'addWorkspace', workspace: w.id }),
                  }, t('allowBtn'))))))),

          // 5. Full-Duplex Message Bus Activity (Metadata Only)
          h('section', { className: 'dshb-card' },
            h('div', { className: 'dshb-subtitle' }, t('duplexTitle')),
            h('p', { className: 'dshb-muted' }, t('duplexSummary', {
              channels: duplex.activeChannels || 0,
              waiters: duplex.activeWaiters || 0,
              streams: duplex.activeStreams || 0,
              replies: duplex.pendingReplies || 0,
            })),
            (duplex.recentEvents || []).length === 0
              ? h('p', { className: 'dshb-muted' }, t('duplexEmpty'))
              : h('ul', { className: 'dshb-list' },
                (duplex.recentEvents || []).slice(0, 10).map(ev => h('li', { key: `${ev.channel}-${ev.seq}`, className: 'dshb-item' },
                  h('div', { className: 'dshb-meta' },
                    h('code', { className: 'dshb-code' }, `#${ev.channel}`),
                    h('span', null, `${ev.from} → ${ev.to}`),
                    h('span', { className: 'dshb-tag' }, ev.kind),
                    ev.sessionId ? h('code', { className: 'dshb-code' }, ev.sessionId) : null,
                    ev.deliveredToSession ? h('span', { className: 'dshb-tag' }, t('duplexDelivered')) : null,
                    h('span', null, fmtTime(ev.ts))))))),

          // 6. Copyable Setup Snippets (Never prints raw token!)
          h('section', { className: 'dshb-card' },
            h('div', { className: 'dshb-subtitle' }, t('setupTitle')),
            h('p', { className: 'dshb-muted' }, t('setupHelp')),
            snippets.map(sn => h('div', { key: sn.id },
              h('div', { className: 'dshb-row' },
                h('strong', null, sn.label),
                h('button', {
                  type: 'button',
                  className: 'dshb-button',
                  onClick: () => {
                    try { void navigator?.clipboard?.writeText?.(sn.code) } catch {}
                    setCopied(sn.id)
                  },
                }, copied === sn.id ? t('copiedBtn') : t('copyBtn'))),
              h('pre', { className: 'dshb-pre' }, sn.code)))),

          // 7. Recent Bridge Audit Entries
          h('section', { className: 'dshb-card' },
            h('div', { className: 'dshb-subtitle' }, t('auditTitle')),
            (data.audit || []).length === 0
              ? h('p', { className: 'dshb-muted' }, t('auditEmpty'))
              : h('ul', { className: 'dshb-list' },
                (data.audit || []).slice(0, 12).map(a => h('li', { key: a.id, className: 'dshb-item' },
                  h('div', { className: 'dshb-meta' },
                    h('span', null, fmtTime(a.at)),
                    h('strong', null, a.client),
                    h('code', { className: 'dshb-code' }, a.action),
                    a.sessionId ? h('code', { className: 'dshb-code' }, a.sessionId) : null,
                    h('span', { className: 'dshb-tag' }, `HTTP ${a.status} · ${a.code}`),
                    h('span', null, `${a.durationMs} ms`)))))))
      }

      function NavIcon({ size }) {
        return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
          h('rect', { x: 1.5, y: 2.5, width: 4.5, height: 11, rx: 1, stroke: 'currentColor', strokeWidth: 1.2 }),
          h('rect', { x: 10, y: 2.5, width: 4.5, height: 11, rx: 1, stroke: 'currentColor', strokeWidth: 1.2 }),
          h('path', { d: 'M6 8h4M8.5 6.2L10.3 8 8.5 9.8', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' }))
      }

      return {
        inject: ['slots', 'locale'],
        apply(ctx) {
          ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'dsh-bridge: dictionaries')
          translate = ctx.locale.bind(NS)
          localeSubscribe = listener => ctx.locale.subscribe(listener)
          localeSnapshot = () => ctx.locale.getSnapshot()
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section', id: 'dsh-bridge', order: 28, label: () => translate('nav'), locale: NS,
          }, Section))
          ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
            name: 'settings.section.icon', id: 'dsh-bridge',
          }, NavIcon))
        },
      }
    },
  })
})()
