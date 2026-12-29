import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ensureToken,
  loadSettings,
  mergeConfig,
  readToken,
  resolveConfig,
  rotateToken,
  saveSettings,
  settingsPathOf,
  strictestPreset,
  tokenPathOf,
  verifyBearerToken,
} from '../lib/config.js'
import { TOOLS } from '../mcp/server.mjs'
import { makeTmpDir } from './fake-dsh.mjs'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('resolveConfig enforces fail-closed defaults and strict type checking without echoing values', () => {
  const def = resolveConfig({})
  assert.equal(def.enabled, false)
  assert.equal(def.allowAllSessions, false)
  assert.equal(def.allowCreateSession, false)
  assert.equal(def.maxCreatePreset, 'workspace-write')
  assert.deepEqual(def.allowSessions, [])
  assert.deepEqual(def.allowWorkspaces, [])

  const secret = 'sensitive-secret-value-do-not-echo'
  for (const [bad, pattern] of [
    [{ enabled: 'true' }, /"enabled" must be true or false/],
    [{ allowAllSessions: 'true' }, /"allowAllSessions" must be true or false/],
    [{ allowCreateSession: 1 }, /"allowCreateSession" must be true or false/],
    [{ maxCreatePreset: 'not-a-preset' }, /"maxCreatePreset" must be one of read-only, workspace-write, danger-full-access/],
    [{ allowSessions: secret }, /"allowSessions" must be an array/],
    [{ allowSessions: [secret] }, /allowSessions\[0\] must match session-<id>/],
    [{ allowWorkspaces: ['../relative/path'] }, /allowWorkspaces\[0\] must be a valid workspace ID or absolute path/],
    [{ unknownField: secret }, /unknown config field "unknownField"/],
  ]) {
    assert.throws(
      () => resolveConfig(bad),
      err => pattern.test(err.message) && !err.message.includes(secret),
      JSON.stringify(bad),
    )
  }

  // Cordis $-prefixed metadata keys are tolerated; valid IDs and paths normalize & deduplicate.
  const ok = resolveConfig({
    $disabled: false,
    enabled: true,
    allowCreateSession: false,
    maxCreatePreset: 'read-only',
    allowSessions: ['session-example-1234', 'session-example-1234'],
    allowWorkspaces: ['ws-alpha', '/tmp/work-dir///', 'ws-alpha'],
  })
  assert.deepEqual(ok.allowSessions, ['session-example-1234'])
  assert.deepEqual(ok.allowWorkspaces, ['ws-alpha', '/tmp/work-dir'])
})

test('Full Access is opt-in, persists, and cannot override an explicit static limit', (t) => {
  const dir = makeTmpDir(t)
  const full = 'danger-full-access'
  const defaults = resolveConfig()
  assert.equal(mergeConfig(defaults).maxCreatePreset, 'workspace-write')
  assert.equal(mergeConfig(defaults).maxCreatePresetCeiling, full)
  assert.equal(strictestPreset(), 'workspace-write')
  assert.equal(strictestPreset(full), full)
  assert.equal(strictestPreset('read-only', full), 'read-only')
  saveSettings(dir, { maxCreatePreset: full })
  const saved = loadSettings(dir)
  assert.equal(saved.maxCreatePreset, full)
  assert.equal(mergeConfig(defaults, saved).maxCreatePreset, full)
  assert.equal(mergeConfig(resolveConfig({ maxCreatePreset: full })).maxCreatePreset, full)
  for (const limit of ['read-only', 'workspace-write']) {
    const configured = resolveConfig({ maxCreatePreset: limit })
    assert.equal(mergeConfig(configured, saved).maxCreatePreset, limit)
    assert.equal(mergeConfig(configured, saved).maxCreatePresetCeiling, limit)
  }
})

test('allowAllSessions supports old settings, explicit overrides and strict on-disk validation', (t) => {
  const dir = makeTmpDir(t)
  const config = resolveConfig({ allowAllSessions: true })
  fs.writeFileSync(settingsPathOf(dir), '{"version":1,"enabled":true}', { mode: 0o600 })
  const old = loadSettings(dir)
  assert.equal(old.allowAllSessions, null)
  assert.equal(mergeConfig(config, old).allowAllSessions, true)
  assert.equal(mergeConfig(config, old).allowAllSessionsSource, 'config')
  saveSettings(dir, { ...old, allowAllSessions: false })
  const merged = mergeConfig(config, loadSettings(dir))
  assert.equal(merged.allowAllSessions, false)
  assert.equal(merged.allowAllSessionsSource, 'ui')
  fs.writeFileSync(settingsPathOf(dir), '{"version":1,"allowAllSessions":"true"}')
  assert.throws(() => loadSettings(dir), /"allowAllSessions" in settings.json must be boolean/)
})

test('settings.json persistence, 0600/0700 permissions, static vs UI merge, and token rotation', (t) => {
  const stateDir = path.join(makeTmpDir(t), 'state')

  // Saving settings creates 0700 stateDir and 0600 settings.json atomically.
  saveSettings(stateDir, {
    enabled: true,
    allowCreateSession: false,
    maxCreatePreset: 'workspace-write',
    allowSessions: ['session-ui-1'],
    allowWorkspaces: ['/workspace/ui-path/'],
  })

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700)
    assert.equal(fs.statSync(settingsPathOf(stateDir)).mode & 0o777, 0o600)
  }

  const loaded = loadSettings(stateDir)
  assert.equal(loaded.enabled, true)
  assert.equal(loaded.allowCreateSession, false)
  assert.deepEqual(loaded.allowSessions, ['session-ui-1'])
  assert.deepEqual(loaded.allowWorkspaces, ['/workspace/ui-path'])

  // Merge static row config (`maxCreatePreset: 'read-only'`) with UI overrides:
  // static ceiling cannot be widened to 'workspace-write', and sources are tracked clearly.
  const staticCfg = resolveConfig({
    stateDir,
    enabled: false,
    maxCreatePreset: 'read-only',
    allowSessions: ['session-cfg-1'],
    allowWorkspaces: ['ws-cfg-1'],
  })
  const merged = mergeConfig(staticCfg, loaded)
  assert.equal(merged.enabled, true)
  assert.equal(merged.enabledSource, 'ui')
  assert.equal(merged.maxCreatePreset, 'read-only', 'static read-only ceiling cannot be widened by UI')
  assert.deepEqual(merged.sessionEntries, [
    { id: 'session-cfg-1', source: 'config' },
    { id: 'session-ui-1', source: 'ui' },
  ])
  assert.deepEqual(merged.workspaceEntries, [
    { value: 'ws-cfg-1', kind: 'id', source: 'config' },
    { value: '/workspace/ui-path', kind: 'path', source: 'ui' },
  ])

  // Token generation, 0600 check, constant-time bearer verification, and rotation.
  const tok1 = ensureToken(stateDir)
  assert.ok(tok1.token.length >= 43)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(tokenPathOf(stateDir)).mode & 0o777, 0o600)
  }
  assert.equal(ensureToken(stateDir).token, tok1.token, 'ensureToken preserves existing valid token')
  assert.equal(verifyBearerToken(`Bearer ${tok1.token}`, tok1.token), true)
  assert.equal(verifyBearerToken(`Bearer ${tok1.token}x`, tok1.token), false)
  assert.equal(verifyBearerToken(`Basic ${tok1.token}`, tok1.token), false)
  assert.equal(verifyBearerToken('', tok1.token), false)

  const tok2 = rotateToken(stateDir)
  assert.notEqual(tok2.token, tok1.token)
  assert.equal(readToken(stateDir).token, tok2.token)
  assert.equal(verifyBearerToken(`Bearer ${tok1.token}`, tok2.token), false)
  assert.equal(verifyBearerToken(`Bearer ${tok2.token}`, tok2.token), true)

  // World-readable token or settings.json is rejected on POSIX (fail-closed).
  if (process.platform !== 'win32') {
    fs.chmodSync(tokenPathOf(stateDir), 0o644)
    assert.throws(() => readToken(stateDir), /chmod 600/)
    fs.chmodSync(tokenPathOf(stateDir), 0o600)

    fs.chmodSync(settingsPathOf(stateDir), 0o644)
    assert.throws(() => loadSettings(stateDir), /chmod 600/)
  }
})

test('package manifests, cordis.patch.yml, bilingual READMEs, and Antigravity plugin bundle meet strict schema', () => {
  const cordisPatch = fs.readFileSync(path.join(ROOT_DIR, 'cordis.patch.yml'), 'utf8')
  assert.match(cordisPatch, /enabled:\s*false/)
  assert.match(cordisPatch, /allowAllSessions:\s*false/)
  assert.match(cordisPatch, /allowCreateSession:\s*false/)

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@local/dsh-bridge')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dependencies, undefined, 'zero runtime dependencies')

  // Bilingual README mutual line-1 link check
  const readmeEn = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8').split('\n')[0]
  const readmeZh = fs.readFileSync(path.join(ROOT_DIR, 'README.zh.md'), 'utf8').split('\n')[0]
  assert.match(readmeEn, /README\.zh\.md/)
  assert.match(readmeZh, /README\.md/)

  // Antigravity Plugin Bundle exact schema check
  const agyDir = path.join(ROOT_DIR, 'antigravity-plugin')
  const pluginJson = JSON.parse(fs.readFileSync(path.join(agyDir, 'plugin.json'), 'utf8'))
  const allowedKeys = ['description', 'displayName', 'logo', 'name', 'suggestedPrompts', 'version']
  assert.deepEqual(Object.keys(pluginJson).sort(), allowedKeys)
  assert.equal(pluginJson.name, 'dsh-bridge')
  assert.equal(pluginJson.displayName, 'DSH Bridge')
  assert.equal(pluginJson.logo, 'assets/logo.svg')
  assert.equal(Array.isArray(pluginJson.suggestedPrompts), true)
  assert.equal(pluginJson.suggestedPrompts.length, 3)

  const logoSvg = fs.readFileSync(path.join(agyDir, pluginJson.logo), 'utf8')
  assert.match(logoSvg, /<svg[^>]+viewBox="0 0 128 128"/)

  const mcpConfig = JSON.parse(fs.readFileSync(path.join(agyDir, 'mcp_config.json.sample'), 'utf8'))
  assert.deepEqual(Object.keys(mcpConfig), ['mcpServers'])
  assert.deepEqual(Object.keys(mcpConfig.mcpServers), ['dsh-bridge'])
  assert.equal(mcpConfig.mcpServers['dsh-bridge'].command, 'node')
  const [serverPath, ...serverArgs] = mcpConfig.mcpServers['dsh-bridge'].args
  assert.equal(serverPath, '/path/to/dsh-bridge/mcp/server.mjs')
  assert.deepEqual(serverArgs, ['--client', 'antigravity'])
  assert.equal(mcpConfig.mcpServers['dsh-bridge'].env, undefined, 'never embeds inline secrets')

  const skillMd = fs.readFileSync(path.join(agyDir, 'skills', 'dsh-bridge', 'SKILL.md'), 'utf8')
  assert.match(skillMd, /^---\nname:\s*dsh-bridge\ndescription:/)
  for (const tool of TOOLS) {
    assert.ok(skillMd.includes(tool.name), `SKILL.md documents ${tool.name}`)
  }
})

test('Antigravity setup resolves the clone path and never overwrites a local configuration', t => {
  const dir = path.join(fs.realpathSync(makeTmpDir(t)), 'bridge with spaces')
  const script = 'bin/setup-antigravity.mjs'
  const sample = 'antigravity-plugin/mcp_config.json.sample'
  for (const file of [script, sample]) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.copyFileSync(path.join(ROOT_DIR, file), path.join(dir, file))
  }
  const run = () => execFileSync(process.execPath, [path.join(dir, script)])
  const target = path.join(dir, 'antigravity-plugin/mcp_config.json')
  run()
  const local = JSON.parse(fs.readFileSync(target, 'utf8'))
  assert.deepEqual(local.mcpServers['dsh-bridge'].args, [path.join(dir, 'mcp/server.mjs'), '--client', 'antigravity'])
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600)
  fs.writeFileSync(target, '{"custom":true}')
  run()
  assert.equal(fs.readFileSync(target, 'utf8'), '{"custom":true}')
  assert.deepEqual(fs.readFileSync(path.join(dir, sample)), fs.readFileSync(path.join(ROOT_DIR, sample)))
})
