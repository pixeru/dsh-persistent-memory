// The consolidation lock: `<memory>/.consolidate-lock` holds the PID of the
// process running a consolidation, and its modification time records when the
// last consolidation started. A lock older than one hour, or whose PID is no
// longer alive, is stale and may be taken over.

import { promises as fsp } from 'node:fs'
import path from 'node:path'

export const LOCK_FILE = '.consolidate-lock'
export const LOCK_STALE_MS = 60 * 60 * 1000

function lockPath(memoryDir) {
  return path.join(memoryDir, LOCK_FILE)
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** Epoch ms of the last consolidation start, or 0 when none ever ran. */
export async function lastConsolidatedAt(memoryDir) {
  try {
    return (await fsp.stat(lockPath(memoryDir))).mtimeMs
  } catch {
    return 0
  }
}

/**
 * Take the lock for this process.
 * @returns {Promise<number | null>} the previous last-consolidated time (for rollback), or null when another live process holds it
 */
export async function acquireLock(memoryDir, now = Date.now()) {
  const file = lockPath(memoryDir)
  let prior = 0
  try {
    const stat = await fsp.stat(file)
    prior = stat.mtimeMs
    const holder = Number.parseInt((await fsp.readFile(file, 'utf8')).split('\n')[0], 10)
    if (now - stat.mtimeMs < LOCK_STALE_MS && pidAlive(holder) && holder !== process.pid) return null
  } catch {
    prior = 0
  }
  await fsp.mkdir(memoryDir, { recursive: true })
  await fsp.writeFile(file, `${process.pid}\n`)
  const check = Number.parseInt((await fsp.readFile(file, 'utf8')).split('\n')[0], 10)
  return check === process.pid ? prior : null
}

/** Undo a failed or cancelled run: restore the previous time, or remove a lock this run created. */
export async function rollbackLock(memoryDir, prior) {
  const file = lockPath(memoryDir)
  try {
    if (!prior) {
      await fsp.rm(file, { force: true })
    } else {
      const seconds = prior / 1000
      await fsp.utimes(file, seconds, seconds)
    }
  } catch {
    // best effort
  }
}
