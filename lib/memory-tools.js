// Model-facing memory tools. DeepSeek Harness confines the general file tools to
// the session workspace, and the memory folder lives outside it, so memory files
// are written through these tools instead. They act only on `.md` files inside
// the session's memory folder and stamp provenance before anything is written.

import { promises as fsp, existsSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { INDEX_FILE, isWritableMemoryPath, relativeToMemory } from './paths.js'
import { stampMemoryContent, indexSizeNotice, memoryFileNotice, stripInvisible, hasInvisible } from './text.js'
import { scanMemoryFiles, formatManifest } from './scan.js'
import { memoryAgeNote } from './prompts.js'

const MAX_FILE_CHARS = 100 * 1024
const READ_MAX_CHARS = 64 * 1024
const DAY_MS = 86400000

/** Whole days since a file was last modified (by its file time, as recall measures it). */
export async function ageInDays(abs, now = Date.now()) {
  try {
    return Math.max(0, Math.floor((now - (await fsp.stat(abs)).mtimeMs) / DAY_MS))
  } catch {
    return 0
  }
}

export class MemoryToolError extends Error {}

/** Resolve a model-supplied path to an absolute path inside the memory folder. */
export function resolveMemoryFile(memoryDir, filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') throw new MemoryToolError('file_path must be a non-empty string')
  if (hasInvisible(filePath)) throw new MemoryToolError('file_path contains invisible or control characters')
  const raw = filePath.trim()
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(memoryDir, raw)
  if (relativeToMemory(abs, memoryDir) === undefined) throw new MemoryToolError(`"${raw}" is outside the memory folder ${memoryDir}`)
  return abs
}

function requireWritable(memoryDir, abs) {
  if (!isWritableMemoryPath(abs, memoryDir)) {
    throw new MemoryToolError('memory files must be .md files inside the memory folder, outside hidden or reserved sub-folders')
  }
}

const caseKey = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))

/**
 * Refuse targets that would leave the memory folder through a link: the target
 * itself must not be a symbolic link, and its nearest existing parent folder
 * must resolve inside the real memory folder.
 */
async function requireNoEscape(memoryDir, abs) {
  await fsp.mkdir(memoryDir, { recursive: true })
  const realRoot = await fsp.realpath(memoryDir)
  try {
    if ((await fsp.lstat(abs)).isSymbolicLink()) throw new MemoryToolError('memory files may not be symbolic links')
  } catch (error) {
    if (error instanceof MemoryToolError) throw error
  }
  let dir = path.dirname(abs)
  for (;;) {
    try {
      const real = await fsp.realpath(dir)
      const rel = path.relative(caseKey(realRoot), caseKey(real))
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new MemoryToolError('the target folder resolves outside the memory folder')
      return
    } catch (error) {
      if (error instanceof MemoryToolError) throw error
      const parent = path.dirname(dir)
      if (parent === dir) return
      dir = parent
    }
  }
}

async function readIfExists(abs) {
  try {
    return await fsp.readFile(abs, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

async function atomicWrite(abs, text) {
  await fsp.mkdir(path.dirname(abs), { recursive: true })
  const tmp = `${abs}.${randomUUID()}.tmp`
  try {
    await fsp.writeFile(tmp, text, 'utf8')
    await fsp.rename(tmp, abs)
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {})
  }
}

function displayPath(memoryDir, abs) {
  return relativeToMemory(abs, memoryDir)?.split(path.sep).join('/') ?? abs
}

/**
 * At most one note after a write: the index size against its load limit (when the
 * index is loaded into conversations), or, in recall mode, a memory file's size,
 * continuation name or description.
 */
function afterWriteNotes(memoryDir, abs, text, { indexNotices, fileNotices, fullWrite }) {
  const rel = displayPath(memoryDir, abs)
  if (rel.toLowerCase() === INDEX_FILE.toLowerCase()) {
    const notice = indexNotices() ? indexSizeNotice(text) : null
    return notice ? `\n\n${notice.text}` : ''
  }
  if (!fileNotices()) return ''
  const notice = memoryFileNotice(text, rel, { fullWrite, siblingExists: (name) => existsSync(path.join(path.dirname(abs), name)) })
  return notice ? `\n\n${notice}` : ''
}

/**
 * Tool bodies, independent of the tool registry so they can be tested directly.
 * `observed` tracks, per session, the content each memory file had when the
 * agent last read or wrote it — the same read-before-overwrite rule the
 * workspace file tools follow.
 */
export function createMemoryOperations({ sessionIdOf = () => 'unknown', indexNotices = () => true, fileNotices = () => false } = {}) {
  const notes = { indexNotices, fileNotices }
  const observed = new WeakMap()
  const seen = (session) => {
    let map = observed.get(session)
    if (!map) {
      const inner = new Map()
      map = {
        get: (p) => inner.get(caseKey(p)),
        set: (p, v) => inner.set(caseKey(p), v),
      }
      observed.set(session, map)
    }
    return map
  }

  return {
    async read({ memoryDir, session, filePath }) {
      const abs = resolveMemoryFile(memoryDir, filePath)
      const text = await readIfExists(abs)
      if (text === null) {
        seen(session).set(abs, null)
        throw new MemoryToolError(`${displayPath(memoryDir, abs)} does not exist in the memory folder`)
      }
      seen(session).set(abs, text)
      const shown = text.length > READ_MAX_CHARS ? `${text.slice(0, READ_MAX_CHARS)}\n… (truncated at ${READ_MAX_CHARS} characters)` : text
      // Like any memory file that is opened: say how old it is once it is two days old.
      const age = memoryAgeNote(await ageInDays(abs))
      return { path: abs, content: age ? `<system-reminder>${age}</system-reminder>\n${shown}` : shown }
    },

    async list({ memoryDir }) {
      const files = await scanMemoryFiles(memoryDir)
      const index = await readIfExists(path.join(memoryDir, INDEX_FILE))
      const header = index === null ? 'MEMORY.md: (missing)' : `MEMORY.md: ${index.trim().split('\n').length} lines`
      return { folder: memoryDir, text: `${header}\n${formatManifest(files) || '(no memory files yet)'}` }
    },

    async write({ memoryDir, session, filePath, content }) {
      if (typeof content !== 'string') throw new MemoryToolError('content must be a string')
      if (content.length > MAX_FILE_CHARS) throw new MemoryToolError(`content is ${content.length} characters; a memory file may hold at most ${MAX_FILE_CHARS}`)
      const abs = resolveMemoryFile(memoryDir, filePath)
      requireWritable(memoryDir, abs)
      await requireNoEscape(memoryDir, abs)
      const current = await readIfExists(abs)
      const map = seen(session)
      if (current !== null && map.get(abs) !== current) {
        throw new MemoryToolError(`${displayPath(memoryDir, abs)} already exists and has not been read in its current form — read it with memory_read first, then retry`)
      }
      const text = stampMemoryContent(stripInvisible(content), { sessionId: sessionIdOf(session) })
      await atomicWrite(abs, text)
      map.set(abs, text)
      const verb = current === null ? 'Created' : 'Updated'
      return { path: abs, operation: current === null ? 'create' : 'update', text: `${verb} memory file ${displayPath(memoryDir, abs)}${afterWriteNotes(memoryDir, abs, text, { ...notes, fullWrite: true })}` }
    },

    async edit({ memoryDir, session, filePath, oldString, newString, replaceAll = false }) {
      if (typeof oldString !== 'string' || oldString === '') throw new MemoryToolError('old_string must be a non-empty string')
      if (typeof newString !== 'string') throw new MemoryToolError('new_string must be a string')
      if (oldString === newString) throw new MemoryToolError('old_string and new_string must differ')
      const abs = resolveMemoryFile(memoryDir, filePath)
      requireWritable(memoryDir, abs)
      await requireNoEscape(memoryDir, abs)
      const current = await readIfExists(abs)
      if (current === null) throw new MemoryToolError(`${displayPath(memoryDir, abs)} does not exist; create it with memory_write`)
      const map = seen(session)
      if (map.get(abs) !== current) throw new MemoryToolError(`${displayPath(memoryDir, abs)} has not been read in its current form — read it with memory_read first, then retry`)
      const count = current.split(oldString).length - 1
      if (count === 0) throw new MemoryToolError('old_string was not found in the file')
      if (count > 1 && !replaceAll) throw new MemoryToolError(`old_string matches ${count} places; add surrounding context to make it unique, or set replace_all`)
      const replaced = replaceAll ? current.split(oldString).join(newString) : current.replace(oldString, () => newString)
      const text = stampMemoryContent(stripInvisible(replaced), { sessionId: sessionIdOf(session) })
      await atomicWrite(abs, text)
      map.set(abs, text)
      return { path: abs, text: `Updated memory file ${displayPath(memoryDir, abs)}${replaceAll && count > 1 ? ` (${count} replacements)` : ''}${afterWriteNotes(memoryDir, abs, text, { ...notes, fullWrite: false })}` }
    },

    async remove({ memoryDir, filePath }) {
      const abs = resolveMemoryFile(memoryDir, filePath)
      requireWritable(memoryDir, abs)
      await requireNoEscape(memoryDir, abs)
      try {
        await fsp.rm(abs)
      } catch (error) {
        if (error?.code === 'ENOENT') throw new MemoryToolError(`${displayPath(memoryDir, abs)} does not exist`)
        throw error
      }
      return { path: abs, text: `Deleted memory file ${displayPath(memoryDir, abs)}. Remove its line from MEMORY.md if it has one.` }
    },

    /** Record that a session saw a file's current content through another path (e.g. the read tool). */
    async noteObserved(session, abs) {
      seen(session).set(abs, await readIfExists(abs))
    },

    /** Whether the session has read (or written) this memory file. */
    hasRead(session, abs) {
      return typeof seen(session).get(abs) === 'string'
    },
  }
}
