// Whether persistent memory is on.
//
// Checked top to bottom, first match wins:
//   1. memory paused for this session (/memory pause)          → off
//   2. DSH_DISABLE_PERSISTENT_MEMORY = 1/true/yes/on           → off
//      DSH_DISABLE_PERSISTENT_MEMORY = 0/false/no/off          → forced on (skips 3)
//   3. the `enabled` setting (default true): the Auto memory switch in
//      Settings → General, or /memory on|off; read live on every check

const TRUTHY = new Set(['1', 'true', 'yes', 'on'])
const FALSY = new Set(['0', 'false', 'no', 'off'])

/** Parse an environment flag: true, false, or undefined when unset or unrecognized. */
export function envFlag(value) {
  if (typeof value !== 'string') return undefined
  const v = value.trim().toLowerCase()
  if (TRUTHY.has(v)) return true
  if (FALSY.has(v)) return false
  return undefined
}

/**
 * @returns {{ on: boolean, reason: 'paused' | 'env-off' | 'env-forced' | 'config-off' | 'default' }}
 */
export function memoryState({ config = {}, env = process.env, paused = false }) {
  if (paused) return { on: false, reason: 'paused' }
  const disabled = envFlag(env.DSH_DISABLE_PERSISTENT_MEMORY)
  if (disabled === true) return { on: false, reason: 'env-off' }
  if (disabled === false) return { on: true, reason: 'env-forced' }
  if (config.enabled === false) return { on: false, reason: 'config-off' }
  return { on: true, reason: 'default' }
}
