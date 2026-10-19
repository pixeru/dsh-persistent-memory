// Housekeeping for the plugin's own background agents.
//
// DeepSeek Harness stores every agent session it creates, including the short-lived
// agents that extract and consolidate memories. Their logs repeat parts of the user's
// conversation and are of no use once the agent has finished, so the plugin removes
// each one when its run ends: a background memory writer keeps no transcript of its own.
// DSH_PERSISTENT_MEMORY_KEEP_BACKGROUND_SESSIONS=1 keeps them, for debugging.
//
// Version 0.1.0 also stamped the memories a background agent wrote with that agent's own
// session id instead of the conversation it worked for. When the plugin loads, it sweeps
// background logs left behind by earlier runs: each log's header (the first zstd frame)
// names the conversation, memory files pointing at the background session are pointed at
// that conversation, and then the log is removed.

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { dshHome, relativeToMemory } from './paths.js'
import { envFlag } from './gates.js'

const LOG_FILE = 'session.v4.jsonl.zstd'
const ORIGIN_LINE = /^([ \t]+originSessionId:[ \t]*)(\S+)[ \t]*$/m

export const keepBackgroundSessions = (env = process.env) => envFlag(env.DSH_PERSISTENT_MEMORY_KEEP_BACKGROUND_SESSIONS) === true

const sessionsRoot = (home) => path.join(home, 'sessions')

async function removeDir(dir) {
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

/** Remove a project folder under sessions/ once it holds nothing. */
async function removeIfEmpty(dir) {
  try {
    if ((await fsp.readdir(dir)).length === 0) await fsp.rmdir(dir)
  } catch {}
}

/** Remove one finished background session's folder, wherever DeepSeek Harness filed it. */
export async function removeBackgroundSession(sessionId, { home = dshHome() } = {}) {
  if (typeof sessionId !== 'string' || !/^[\w.-]+$/.test(sessionId)) return false
  const root = sessionsRoot(home)
  let keys = []
  try { keys = await fsp.readdir(root) } catch { return false }
  for (const key of keys) {
    const dir = path.join(root, key, sessionId)
    try { await fsp.access(dir) } catch { continue }
    await removeDir(dir)
    await removeIfEmpty(path.join(root, key))
    return true
  }
  return false
}

/** A stored session's header: the first JSON line of its first zstd frame. */
export async function readSessionHeader(file) {
  if (typeof zlib.zstdDecompressSync !== 'function') return undefined
  const handle = await fsp.open(file, 'r')
  try {
    // The header frame is small; 64 KiB covers it with plenty of room.
    const buf = Buffer.alloc(64 * 1024)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    let text
    try {
      text = zlib.zstdDecompressSync(buf.subarray(0, bytesRead)).toString('utf8')
    } catch {
      // A first frame longer than the buffer: read the whole file instead.
      text = zlib.zstdDecompressSync(await fsp.readFile(file)).toString('utf8')
    }
    const header = JSON.parse(text.split('\n', 1)[0])
    return header?.type === 'session' ? header : undefined
  } finally {
    await handle.close()
  }
}

/** True when a session header belongs to one of this plugin's background memory agents. */
export function isBackgroundMemorySession(header, home = dshHome()) {
  if (header?.origin !== 'subagent' || typeof header.cwd !== 'string') return false
  const rel = relativeToMemory(header.cwd, path.join(home, 'projects'))
  return rel !== undefined && /(^|[\\/])memory[\\/]?$/i.test(rel)
}

async function newestMtime(dir) {
  let newest = (await fsp.stat(dir)).mtimeMs
  for (const name of await fsp.readdir(dir)) {
    try { newest = Math.max(newest, (await fsp.stat(path.join(dir, name))).mtimeMs) } catch {}
  }
  return newest
}

async function* memoryFiles(dir) {
  let entries = []
  try { entries = await fsp.readdir(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) yield* memoryFiles(full)
    else if (e.isFile() && /\.md$/i.test(e.name)) yield full
  }
}

/** Point memory files stamped with a background session id at the conversation it worked for. */
async function repairOrigins(home, parents) {
  let repaired = 0
  let projects = []
  try { projects = await fsp.readdir(path.join(home, 'projects')) } catch { return 0 }
  for (const project of projects) {
    for await (const file of memoryFiles(path.join(home, 'projects', project, 'memory'))) {
      try {
        const text = await fsp.readFile(file, 'utf8')
        const match = ORIGIN_LINE.exec(text.slice(0, 4096))
        const parent = match && parents.get(match[2])
        if (!parent) continue
        const stat = await fsp.stat(file)
        await fsp.writeFile(file, text.replace(ORIGIN_LINE, `$1${parent}`), 'utf8')
        // Provenance is not an edit: keep the file's time, which recall and staleness read.
        await fsp.utimes(file, stat.atime, stat.mtime)
        repaired++
      } catch {}
    }
  }
  return repaired
}

/**
 * Remove background memory sessions left by earlier runs (older than `minAgeMs`, so a
 * run still going in another process is left alone), after repairing the provenance of
 * the memories they wrote.
 * @returns {{ removed: number, repaired: number }}
 */
export async function sweepBackgroundSessions({ home = dshHome(), minAgeMs = 60 * 60 * 1000, now = Date.now() } = {}) {
  const root = sessionsRoot(home)
  const found = []
  let keys = []
  try { keys = await fsp.readdir(root, { withFileTypes: true }) } catch { return { removed: 0, repaired: 0 } }
  for (const key of keys) {
    // Background agents run in a memory folder, which DeepSeek Harness keys like any other.
    if (!key.isDirectory() || !/-memory-+$/i.test(key.name)) continue
    let sessions = []
    try { sessions = await fsp.readdir(path.join(root, key.name), { withFileTypes: true }) } catch { continue }
    for (const s of sessions) {
      if (!s.isDirectory()) continue
      const dir = path.join(root, key.name, s.name)
      try {
        if (now - (await newestMtime(dir)) < minAgeMs) continue
        const header = await readSessionHeader(path.join(dir, LOG_FILE))
        if (!isBackgroundMemorySession(header, home)) continue
        found.push({ dir, key: path.join(root, key.name), id: header.id, parent: typeof header.parentSession === 'string' ? header.parentSession : undefined })
      } catch {}
    }
  }
  if (found.length === 0) return { removed: 0, repaired: 0 }
  const parents = new Map(found.filter((f) => f.parent).map((f) => [f.id, f.parent]))
  const repaired = parents.size > 0 ? await repairOrigins(home, parents) : 0
  let removed = 0
  for (const f of found) {
    try {
      await removeDir(f.dir)
      removed++
      await removeIfEmpty(f.key)
    } catch {}
  }
  return { removed, repaired }
}
