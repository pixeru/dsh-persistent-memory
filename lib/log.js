// Plugin diagnostics. DeepSeek Harness keeps ctx.logger output in memory only, so
// warnings also go to <DSH home>/logs/persistent-memory.log (capped at ~1 MB, one
// rotation) and to stderr. Never stdout: headless --json and the SDK own it.

import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import path from 'node:path'
import { format } from 'node:util'
import { dshHome } from './paths.js'

const MAX_BYTES = 1024 * 1024

export function createLog({ home = dshHome(), stderr = process.env.DSH_PERSISTENT_MEMORY_STDERR === '1' } = {}) {
  const file = path.join(home, 'logs', 'persistent-memory.log')
  let chain = Promise.resolve()
  const write = (level, args) => {
    const line = `${new Date().toISOString()} ${level} ${format(...args)}\n`
    if (stderr) {
      try { process.stderr.write(`[persistent-memory] ${line}`) } catch {}
    }
    chain = chain
      .then(async () => {
        await mkdir(path.dirname(file), { recursive: true })
        try {
          if ((await stat(file)).size > MAX_BYTES) await rename(file, `${file}.1`)
        } catch {}
        await appendFile(file, line)
      })
      .catch(() => {})
  }
  return {
    file,
    info: (...args) => write('INFO', args),
    warn: (...args) => write('WARN', args),
    flush: () => chain,
  }
}
