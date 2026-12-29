#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const sample = new URL('../antigravity-plugin/mcp_config.json.sample', import.meta.url)
const target = new URL('../antigravity-plugin/mcp_config.json', import.meta.url)
const config = JSON.parse(readFileSync(sample, 'utf8'))
config.mcpServers['dsh-bridge'].args[0] = fileURLToPath(new URL('../mcp/server.mjs', import.meta.url))

try {
  writeFileSync(target, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  console.log('Created antigravity-plugin/mcp_config.json')
} catch (error) {
  if (error.code !== 'EEXIST') throw error
  console.log('Kept existing antigravity-plugin/mcp_config.json')
}
