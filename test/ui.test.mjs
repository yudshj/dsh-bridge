import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

/**
 * Minimal React + Cordis client harness
 * that executes bundler-free `client.js` inside a `node:vm` sandbox.
 */
function mountSettingsPage({ lang = 'en', state, action = () => ({}) }) {
  const instances = new Map()
  const effects = []
  const timers = new Map()
  const listeners = new Map()
  const calls = []
  let current = null
  let dirty = false
  let timerId = 0
  let loadedModule = null
  let Section = null
  let NavIcon = null
  let dictionaries = null
  let tree = []

  const slot = (init) => {
    const hooks = current.hooks
    const i = current.i++
    if (!(i in hooks)) hooks[i] = init()
    return [hooks, i]
  }
  const changed = (prev, deps) => (
    !prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))
  )

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(init) {
      const [hooks, i] = slot(() => (typeof init === 'function' ? init() : init))
      return [
        hooks[i],
        (v) => {
          const next = typeof v === 'function' ? v(hooks[i]) : v
          if (!Object.is(next, hooks[i])) {
            hooks[i] = next
            dirty = true
          }
        },
      ]
    },
    useRef: (init) => {
      const [hooks, i] = slot(() => ({ current: init }))
      return hooks[i]
    },
    useCallback(fn, deps) {
      const [hooks, i] = slot(() => null)
      if (changed(hooks[i], deps)) hooks[i] = { value: fn, deps }
      return hooks[i].value
    },
    useEffect(fn, deps) {
      const [hooks, i] = slot(() => null)
      const prev = hooks[i]
      if (!changed(prev, deps)) return
      const cell = (hooks[i] = { deps, cleanup: prev?.cleanup })
      effects.push(() => {
        cell.cleanup?.()
        const c = fn()
        cell.cleanup = typeof c === 'function' ? c : null
      })
    },
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  }

  function expand(node, p) {
    if (node === null || node === undefined || typeof node === 'boolean' || node === '') return []
    if (Array.isArray(node)) return node.flatMap((child, k) => expand(child, `${p}.${k}`))
    if (typeof node !== 'object') return [String(node)]
    if (typeof node.type === 'function') {
      const id = `${p}/${node.type.name}#${node.props.key ?? ''}`
      if (!instances.has(id)) instances.set(id, { hooks: [] })
      const outer = current
      current = instances.get(id)
      current.i = 0
      try {
        return expand(node.type({ ...node.props, children: node.children }), id)
      } finally {
        current = outer
      }
    }
    return [{ type: node.type, props: node.props, children: expand(node.children, `${p}>${node.type}`) }]
  }

  function render() {
    for (let round = 0; round < 20; round++) {
      dirty = false
      tree = expand(React.createElement(Section, {}), 'root')
      for (const run of effects.splice(0)) run()
      if (!dirty) return
    }
    throw new Error('render loop exceeded')
  }

  const document = {
    hidden: false,
    querySelector: () => null,
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: type => listeners.delete(type),
  }
  const window = {
    location: new URL('http://127.0.0.1:47000/settings'),
    confirm: () => true,
    __ModuleLoader__: { load: (m) => { loadedModule = m } },
  }
  const navigator = { clipboard: { writeText: async () => {} } }

  const fetch = async (url, init = {}) => {
    const endpoint = String(url).split('dsh-bridge.').pop()
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ endpoint, body })
    const r = await (endpoint === 'state' ? state() : action(body))
    const res = r && typeof r.status === 'number' && 'body' in r ? r : { status: 200, body: r }
    return { ok: res.status < 400, status: res.status, json: async () => res.body }
  }

  const context = vm.createContext({
    window,
    document,
    navigator,
    fetch,
    URL,
    URLSearchParams,
    console,
    setInterval: (fn) => {
      timers.set(++timerId, fn)
      return timerId
    },
    clearInterval: id => timers.delete(id),
  })

  vm.runInContext(fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8'), context)
  assert.equal(loadedModule.id, '@local/dsh-bridge')

  loadedModule.factory((id) => {
    assert.equal(id, 'react')
    return React
  }).apply({
    effect: fn => fn(),
    locale: {
      register: (_ns, dicts) => { dictionaries = dicts },
      bind: () => (key, params = {}) => (
        (dictionaries[lang][key] ?? key).replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m))
      ),
      subscribe: () => () => {},
      getSnapshot: () => lang,
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: (meta, component) => {
        if (meta.name === 'settings.section') Section = component
        if (meta.name === 'settings.section.icon') NavIcon = component
      },
    },
  })

  assert.equal(typeof Section, 'function')
  assert.equal(typeof NavIcon, 'function')
  render()

  const textOf = n => (typeof n === 'string' ? n : n.children.map(textOf).join(''))
  const all = (nodes = tree) => nodes.flatMap(n => (typeof n === 'string' ? [] : [n, ...all(n.children)]))
  const settle = async () => {
    for (let n = 0; n < 8; n++) {
      await new Promise(r => setImmediate(r))
      render()
    }
  }

  return {
    calls,
    document,
    listeners,
    all,
    textOf,
    settle,
    dictionaries: () => dictionaries,
    text: () => tree.map(textOf).join(''),
    switchByName: name => all().find(n => n.props?.role === 'switch' && n.props?.['data-switch'] === name),
    button: label => all().find(n => n.type === 'button' && textOf(n) === label),
    async tick() {
      for (const fn of [...timers.values()]) fn()
      await settle()
    },
  }
}

function baseView(overrides = {}) {
  return {
    name: '@local/dsh-bridge',
    version: '0.1.0',
    stateDir: '/path/to/state/dsh-bridge',
    socketPath: '/path/to/state/dsh-bridge/bridge.sock',
    enabled: true,
    enabledSource: 'ui',
    active: true,
    listening: true,
    reason: null,
    allowAllSessions: false,
    allowAllSessionsSource: 'config',
    allowCreateSession: false,
    allowCreateSessionSource: 'config',
    maxCreatePreset: 'workspace-write',
    maxCreatePresetCeiling: 'workspace-write',
    tokenReady: true,
    tokenUpdatedAt: '2026-12-28T13:00:00.000Z',
    capabilities: {
      ready: true,
      missingRequired: [],
      required: { typertGateway: true, connection: true, remoteAccess: true },
      optional: { permissionPresets: true, permissionSetPreset: true, sessionController: true, sessionProjections: true },
    },
    sessions: [
      { id: 'session-cfg-1', source: 'config', title: 'Static Session', running: false, waitingForUser: false },
      { id: 'session-ui-2', source: 'ui', title: 'UI Session', running: true, waitingForUser: true },
    ],
    workspaces: [
      { value: 'ws-static', kind: 'id', source: 'config' },
    ],
    liveSessions: [
      { sessionId: 'session-quick-3', title: 'Quick Candidate', cwd: '/repo', alreadyAllowed: false },
    ],
    liveWorkspaces: [],
    duplex: {
      activeChannels: 2,
      activeWaiters: 1,
      activeStreams: 1,
      pendingReplies: 0,
      channels: [],
      recentEvents: [
        { seq: 1, id: 'msg-1', channel: 'coord', from: 'dsh-worker', to: 'antigravity', kind: 'review_request', sessionId: 'session-ui-2', deliveredToSession: false, ts: '2026-12-28T13:10:00.000Z' },
      ],
    },
    audit: [
      { id: 1, at: '2026-12-28T13:10:01.000Z', client: 'antigravity', action: 'session_status', sessionId: 'session-ui-2', status: 200, code: 'OK', durationMs: 3 },
    ],
    setup: {
      mcpServerPath: '/path/to/dsh-bridge/mcp/server.mjs',
      cliPath: '/path/to/dsh-bridge/bin/dsh-bridge.mjs',
      customStateDir: null,
    },
    ...overrides,
  }
}

test('Each preset shows its localized DSH name and the exact ID used by MCP', async () => {
  const ids = ['read-only', 'workspace-write', 'danger-full-access']
  for (const [lang, labels] of Object.entries({
    zh: ['仅可查看（read-only）', '工作区内修改（workspace-write）', '完全权限（danger-full-access）'],
    en: ['Read Only (read-only)', 'Workspace Write (workspace-write)', 'Full Access (danger-full-access)'],
  })) {
    const page = mountSettingsPage({ lang, state: () => baseView({ maxCreatePresetCeiling: ids[2] }) })
    await page.settle()
    const options = page.all().find(node => node.props.id === 'dshb-create-preset').children
    assert.deepEqual(options.map(option => option.props.value), ids)
    assert.deepEqual(options.map(page.textOf), labels)
  }
})

test('New session permissions offer Full Access only when allowed and show its scope', async () => {
  const full = 'danger-full-access'
  let view = baseView({ maxCreatePresetCeiling: full })
  const page = mountSettingsPage({
    lang: 'zh',
    state: () => view,
    action(body) {
      assert.equal(body.action, 'setMaxCreatePreset')
      return (view = { ...view, maxCreatePreset: body.maxCreatePreset })
    },
  })
  await page.settle()
  const select = () => page.all().find(node => node.props.id === 'dshb-create-preset')
  const option = () => select().children.find(node => node.props.value === full)
  assert.equal(select().props.value, 'workspace-write')
  assert.equal(option().props.disabled, false)
  assert.equal(page.textOf(option()), '完全权限（danger-full-access）')
  select().props.onChange({ target: { value: full } })
  await page.settle()
  assert.equal(select().props.value, full)
  assert.match(page.text(), /工作区外的文件/)
  view = baseView({ maxCreatePresetCeiling: 'workspace-write' })
  await page.tick()
  assert.equal(option().props.disabled, true)
  assert.doesNotMatch(page.text(), /工作区外的文件/)
  view = baseView({ maxCreatePresetCeiling: 'read-only', maxCreatePreset: 'read-only' })
  await page.tick()
  assert.equal(select().props.disabled, true)
})

test('Settings UI (client.js): bilingual key parity, live switches (enabled & allowCreateSession), allowlist controls, and stale-poll immunity', async () => {
  let currentView = baseView()
  let delayedPollResolve = null
  let pollCount = 0

  const page = mountSettingsPage({
    lang: 'en',
    state: () => {
      pollCount++
      if (pollCount === 2) {
        return new Promise((r) => { delayedPollResolve = () => r(baseView({ allowCreateSession: false })) })
      }
      return currentView
    },
    action: async (body) => {
      if (body.action === 'setAllowCreateSession') {
        currentView = baseView({
          allowCreateSession: body.allowCreateSession,
          allowCreateSessionSource: 'ui',
        })
      } else if (body.action === 'setAllowAllSessions') {
        currentView = { ...currentView, allowAllSessions: body.allowAllSessions, allowAllSessionsSource: 'ui' }
      } else if (body.action === 'setEnabled') {
        currentView = baseView({ enabled: body.enabled, listening: body.enabled })
      } else if (body.action === 'addSession') {
        currentView = baseView({
          sessions: [...currentView.sessions, { id: body.sessionId, source: 'ui', title: 'Quick Candidate' }],
        })
      } else if (body.action === 'rotateToken') {
        currentView = { ...currentView, tokenRotated: true }
      }
      return currentView
    },
  })

  await page.settle()

  // 1. Bilingual dictionaries define identical sorted key sets
  const { en, zh } = page.dictionaries()
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())

  // 2. Initial render: master enabled ON, allowCreateSession OFF by default, static vs UI badges, duplex metadata, snippets
  assert.equal(page.switchByName('enabled').props['aria-checked'], true)
  assert.equal(page.switchByName('allowAllSessions').props['aria-checked'], false)
  assert.equal(page.switchByName('allowCreateSession').props['aria-checked'], false)
  const txt = page.text()
  assert.match(txt, /Default: OFF/)
  assert.match(txt, /From plugin config/)
  assert.match(txt, /Saved in Settings/)
  assert.match(txt, /#coord/)
  assert.match(txt, /dsh-worker → antigravity/)
  assert.match(txt, /claude mcp add dsh-bridge/)
  assert.match(txt, /\[mcp_servers\.dsh_bridge\]/)
  assert.ok(txt.includes("node '/path/to/dsh-bridge/bin/setup-antigravity.mjs'"))
  assert.ok(txt.includes("ln -s '/path/to/dsh-bridge/antigravity-plugin'"))
  assert.doesNotMatch(txt, /DSH_BRIDGE_TOKEN=/, 'never prints raw token in setup snippets')

  // Only the UI-sourced session has a Remove button (1 Remove button, not 2!)
  const removeButtons = page.all().filter(n => n.type === 'button' && page.textOf(n) === 'Remove')
  assert.equal(removeButtons.length, 1)

  // 3. Stale poll started before toggling allowCreateSession ON cannot overwrite the user's toggle!
  await page.tick() // starts poll #2 (held open)
  page.switchByName('allowCreateSession').props.onClick()
  await page.settle()
  assert.equal(page.switchByName('allowCreateSession').props['aria-checked'], true)
  delayedPollResolve()
  await page.settle()
  assert.equal(page.switchByName('allowCreateSession').props['aria-checked'], true, 'stale poll was dropped')

  page.switchByName('allowAllSessions').props.onClick()
  await page.settle()
  assert.equal(page.switchByName('allowAllSessions').props['aria-checked'], true)
  assert.match(page.text(), /All top-level sessions are accessible/)
  page.switchByName('allowAllSessions').props.onClick()
  await page.settle()
  assert.equal(page.switchByName('allowAllSessions').props['aria-checked'], false)
  assert.equal(page.switchByName('allowCreateSession').props['aria-checked'], true)

  // 4. Quick-add live session button & token rotation
  page.button('Allow').props.onClick()
  await page.settle()
  assert.ok(page.calls.some(c => c.endpoint === 'action' && c.body?.action === 'addSession' && c.body?.sessionId === 'session-quick-3'))

  page.button('Rotate Bridge Token').props.onClick()
  await page.settle()
  assert.match(page.text(), /Bridge token rotated/)

  // 5. Chinese locale renders cleanly too
  const zhPage = mountSettingsPage({ lang: 'zh', state: () => baseView() })
  await zhPage.settle()
  assert.match(zhPage.text(), /外部主控桥接/)
  assert.match(zhPage.text(), /允许新建会话/)
  assert.equal(zhPage.switchByName('allowAllSessions').props['aria-label'], '允许所有会话')
  assert.match(zhPage.text(), /默认关闭/)

  const legacy = mountSettingsPage({ lang: 'en', state: () => baseView({ allowAllSessions: undefined }) })
  await legacy.settle()
  assert.equal(legacy.switchByName('allowAllSessions').props.disabled, true)
  assert.match(legacy.text(), /Reload the bridge component/)
})
