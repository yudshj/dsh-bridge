import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Whether Node started this module directly. Both paths are resolved first: package managers
 * launch bins through symlinks, and on macOS /tmp itself is one.
 */
export function isMainModule(moduleUrl, entry = process.argv[1]) {
  if (!entry) return false
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return false
  }
}
