// Listing memory files, building the manifest, and backfilling a missing index.

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { INDEX_FILE } from './paths.js'
import { memoryHeader, stripInvisible, neutralizeTags } from './text.js'

export const SCAN_MAX_FILES = 200
export const HEAD_MAX_LINES = 30
export const HEAD_MAX_BYTES = 65536
export const RESERVED_TOP_DIRS = new Set(['logs', 'sessions', 'proposals', 'team'])

async function readHead(file) {
  const handle = await fsp.open(file, 'r')
  try {
    const buf = Buffer.alloc(HEAD_MAX_BYTES)
    const { bytesRead } = await handle.read(buf, 0, HEAD_MAX_BYTES, 0)
    return buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/).slice(0, HEAD_MAX_LINES).join('\n')
  } finally {
    await handle.close()
  }
}

async function walk(root, rel, out, depth) {
  if (depth > 6) return
  let entries
  try {
    entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const childRel = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (!rel && RESERVED_TOP_DIRS.has(entry.name.toLowerCase())) continue
      await walk(root, childRel, out, depth + 1)
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      if (!rel && entry.name.toLowerCase() === INDEX_FILE.toLowerCase()) continue
      out.push(childRel)
    }
  }
}

/**
 * List memory topic files, newest first (by file modification time), capped
 * at 200. Each entry carries the frontmatter header read from the file head.
 */
export async function scanMemoryFiles(memoryDir, { limit = SCAN_MAX_FILES } = {}) {
  const rels = []
  await walk(memoryDir, '', rels, 0)
  const files = []
  for (const rel of rels) {
    const abs = path.join(memoryDir, rel)
    try {
      const stat = await fsp.stat(abs)
      const header = memoryHeader(await readHead(abs))
      files.push({ rel, abs, mtimeMs: stat.mtimeMs, size: stat.size, ...header })
    } catch {
      // unreadable files are skipped, as if absent
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.rel.localeCompare(b.rel))
  return files.slice(0, limit)
}

function oneLine(text) {
  return neutralizeTags(stripInvisible(String(text ?? ''))).replace(/\s+/g, ' ').trim()
}

/** One manifest line per file: `- [type] path (ISO time): description`. */
export function formatManifest(files) {
  return files
    .map((f) => {
      const type = f.type ? `[${f.type}] ` : ''
      const when = new Date(f.mtimeMs).toISOString()
      const desc = f.description ? `: ${oneLine(f.description)}` : ''
      return `- ${type}${f.rel} (${when})${desc}`
    })
    .join('\n')
}

export const BACKFILL_LINE_CHARS = 150
export const BACKFILL_MAX_LINES = 140
export const BACKFILL_MAX_CHARS = 17500

/** Index lines generated from topic-file frontmatter when MEMORY.md is missing. */
export function buildBackfillIndex(files) {
  const lines = []
  let chars = 0
  for (const f of files) {
    if (/[[\]()\n\r]/.test(f.rel) || stripInvisible(f.rel) !== f.rel) continue
    // As in Claude Code, the link text is the file's base name; the target keeps its folder.
    const title = path.posix.basename(f.rel).replace(/\.md$/i, '')
    const link = `- [${title}](${f.rel})`
    const room = BACKFILL_LINE_CHARS - link.length - 3
    const desc = oneLine(f.description)
    let line = link
    if (desc && room > 1) line += ` — ${desc.length > room ? `${desc.slice(0, room - 1)}…` : desc}`
    if (lines.length >= BACKFILL_MAX_LINES || chars + line.length + 1 > BACKFILL_MAX_CHARS) break
    lines.push(line)
    chars += line.length + 1
  }
  return lines.join('\n')
}

/**
 * Create MEMORY.md from the topic files when it does not exist yet. Written
 * through a temporary file and a rename so a reader never sees half an index.
 * @returns {'written' | 'exists' | 'nothing' | 'failed'}
 */
export async function backfillIndex(memoryDir) {
  const indexPath = path.join(memoryDir, INDEX_FILE)
  try {
    await fsp.access(indexPath)
    return 'exists'
  } catch {}
  const files = await scanMemoryFiles(memoryDir)
  const text = buildBackfillIndex(files)
  if (!text) return 'nothing'
  const tmp = `${indexPath}.${process.pid}.${Date.now()}.tmp`
  try {
    await fsp.writeFile(tmp, `${text}\n`, { flag: 'wx' })
    try {
      await fsp.link(tmp, indexPath)
    } catch (error) {
      if (error?.code === 'EEXIST') return 'exists'
      await fsp.copyFile(tmp, indexPath, 1)
    }
    return 'written'
  } catch {
    return 'failed'
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {})
  }
}
