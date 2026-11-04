// Text handling for memory files: sanitizing, index truncation, frontmatter.

import path from 'node:path'

export const INDEX_MAX_LINES = 200
export const INDEX_MAX_CHARS = 25000
export const NEAR_CAP_RATIO = 0.8
export const COMPACT_TARGET_RATIO = 0.7

// Characters kept even though Unicode classifies them as format/ignorable:
// ZWNJ, ZWJ, and the text/emoji variation selectors.
const KEEP = new Set([0x200c, 0x200d, 0xfe0e, 0xfe0f])
const INVISIBLE = /^[\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}]$/u

function isInvisible(ch) {
  const cp = ch.codePointAt(0)
  if (KEEP.has(cp) || cp === 0x09 || cp === 0x0a || cp === 0x0d) return false
  return cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || INVISIBLE.test(ch)
}

/** Normalize newlines and drop control, private-use and invisible characters. */
export function stripInvisible(text) {
  let out = ''
  for (const ch of String(text).replace(/\r\n?|[\u{2028}\u{2029}]/gu, '\n')) {
    if (!isInvisible(ch)) out += ch
  }
  return out
}

/** True when the text contains characters that stripInvisible would remove. */
export function hasInvisible(text) {
  for (const ch of String(text).replace(/\r\n?/g, '\n')) if (isInvisible(ch)) return true
  return false
}

// Harness framing tags that memory content must never be able to open or close.
const FRAME_TAGS = /<(\/?)(system-reminder|system_reminder|memory-index|recalled-memory|function_results|tool_use_error)\b/gi

/** Escape harness framing tags so stored text cannot break out of its frame. */
export function neutralizeTags(text) {
  return String(text).replace(FRAME_TAGS, (_m, slash, tag) => `&lt;${slash}${tag}`)
}

/** Full sanitization applied to anything injected into the model's context. */
export function sanitizeForContext(text) {
  return neutralizeTags(stripInvisible(text))
}

/** Remove `<!-- ... -->` comments (they are notes for humans, not for the model). */
export function stripHtmlComments(text) {
  return String(text).replace(/<!--[\s\S]*?-->/g, '')
}

/** Line and character counts of trimmed text. Characters are UTF-16 units. */
export function measure(text) {
  const trimmed = String(text).trim()
  const lineCount = trimmed === '' ? 0 : trimmed.split('\n').length
  return { trimmed, lineCount, charCount: trimmed.length }
}

/** Size in KB with one decimal, without a trailing ".0" (4096 → "4KB", 25000 → "24.4KB"). */
export function formatSize(chars) {
  return `${Number((chars / 1024).toFixed(1))}KB`
}

function clip(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/**
 * Bound the index the same way on every load: keep the first 200 lines, then
 * cut at the last line break before 25,000 characters, then explain the cut.
 * The beginning always survives; entries at the end are what get lost.
 */
export function truncateIndex(text) {
  const { trimmed, lineCount, charCount } = measure(text)
  const overLines = lineCount > INDEX_MAX_LINES
  const overChars = charCount > INDEX_MAX_CHARS
  if (!overLines && !overChars) return { content: trimmed, lineCount, charCount, truncated: false }

  let kept = overLines ? trimmed.split('\n').slice(0, INDEX_MAX_LINES).join('\n') : trimmed
  if (kept.length > INDEX_MAX_CHARS) {
    const lastBreak = kept.lastIndexOf('\n', INDEX_MAX_CHARS)
    kept = kept.slice(0, lastBreak > 0 ? lastBreak : INDEX_MAX_CHARS)
  }
  const keptLines = trimmed[kept.length] === '\n' ? kept.split('\n').length : 0
  const nextStart = kept.length + 1
  const nextEnd = trimmed.indexOf('\n', nextStart)
  const firstCut = trimmed.slice(nextStart, nextEnd < 0 ? undefined : nextEnd).trim()

  const where = keptLines === 0
    ? `everything after the first ${kept.length} characters of line 1 was cut off`
    : `${lineCount - keptLines} of ${lineCount} lines were cut off, starting at line ${keptLines + 1}${firstCut ? ` ("${clip(firstCut, 80)}")` : ''}`
  const size = overChars && !overLines
    ? `${formatSize(charCount)} (limit: ${formatSize(INDEX_MAX_CHARS)}) — its entries are too long`
    : overLines && !overChars
      ? `${lineCount} lines (limit: ${INDEX_MAX_LINES})`
      : `${lineCount} lines and ${formatSize(charCount)}`
  const warning = `> WARNING: ${INDEX_FILE_LABEL} is ${size}. Only part of it was loaded: ${where}. Keep index entries to one line of under about 200 characters; move detail into topic files.`
  return { content: `${kept}\n\n${warning}`, lineCount, charCount, truncated: true }
}

const INDEX_FILE_LABEL = 'MEMORY.md'

/**
 * Size check after the index was written. Returns a notice for the model when the
 * index reaches 80% of either limit (or goes over it), or null when it is
 * comfortable. Only the dimension closest to its limit is reported, with one
 * target: 70% of that limit.
 */
export function indexSizeNotice(text) {
  const { lineCount, charCount } = measure(stripHtmlComments(splitFrontmatter(text).body))
  const lineRatio = lineCount / INDEX_MAX_LINES
  const charRatio = charCount / INDEX_MAX_CHARS
  const ratio = Math.max(lineRatio, charRatio)
  if (ratio < NEAR_CAP_RATIO) return null
  const byLines = lineRatio >= charRatio
  const sizeDesc = byLines ? `${lineCount} lines` : formatSize(charCount)
  const capDesc = byLines ? `${INDEX_MAX_LINES}-line` : formatSize(INDEX_MAX_CHARS)
  const targetDesc = byLines ? `${Math.floor(INDEX_MAX_LINES * COMPACT_TARGET_RATIO)} lines` : formatSize(Math.floor(INDEX_MAX_CHARS * COMPACT_TARGET_RATIO))
  const how = 'keep one line per entry, move detail into topic files, and merge or drop stale entries.'
  if (ratio > 1) {
    return {
      level: 'over',
      text: `Error: this write left the memory index at ${INDEX_FILE_LABEL} at ${sizeDesc}, over its ${capDesc} load limit. The write succeeded, but everything past the limit is dropped each time the index is loaded — the entries at its end are already invisible to future conversations. Rewrite it to under ${targetDesc} now: ${how}`,
    }
  }
  return {
    level: 'near',
    text: `The memory index at ${INDEX_FILE_LABEL} is ${sizeDesc}, approaching its ${capDesc} load limit. Compact it to under ${targetDesc} now: ${how}`,
  }
}

// ── Memory files in recall mode ─────────────────────────────────────────────

const RECALL_MAX_CHARS = 4096
const RECALL_MAX_LINES = 200
const DESCRIPTION_MAX = 300

/**
 * Checks after a memory file (not the index) was written, in recall mode, where only
 * the first 4 KB / 200 lines of a file are shown and the description decides whether
 * it is chosen. At most one notice, in this order: size, continuation file, description
 * (the description checks only for a full write). Returns null when all is well.
 */
export function memoryFileNotice(text, relPath, { fullWrite = false, siblingExists = () => false } = {}) {
  const { lineCount } = measure(text)
  const charCount = String(text).length
  const lineRatio = lineCount / RECALL_MAX_LINES
  const charRatio = charCount / RECALL_MAX_CHARS
  const ratio = Math.max(lineRatio, charRatio)
  if (ratio >= NEAR_CAP_RATIO) {
    const byLines = lineRatio >= charRatio
    const sizeDesc = byLines ? `${lineCount} lines` : formatSize(charCount)
    const capDesc = byLines ? `${RECALL_MAX_LINES}-line` : formatSize(RECALL_MAX_CHARS)
    const targetDesc = byLines ? `${Math.floor(RECALL_MAX_LINES * COMPACT_TARGET_RATIO)} lines` : formatSize(Math.floor(RECALL_MAX_CHARS * COMPACT_TARGET_RATIO))
    if (ratio > 1) {
      return `Error: this write left the memory file at ${relPath} at ${sizeDesc}, over its ${capDesc} recall limit. The write succeeded, but recall shows only the first ${byLines ? `${RECALL_MAX_LINES} lines` : formatSize(RECALL_MAX_CHARS)} of a memory file, so everything after that is invisible unless the file is opened. Rewrite it to under ${targetDesc} now: keep one fact per file, split distinct facts into their own files, and summarize instead of appending. Do not continue it in a "-2" file.`
    }
    return `The memory file at ${relPath} is ${sizeDesc}, approaching its ${capDesc} recall limit. Keep it to one fact under ${targetDesc}: summarize instead of appending, and split distinct facts into their own files.`
  }
  const base = path.basename(relPath)
  const part = /^(.*)-(\d+)\.md$/i.exec(base)
  if (part && Number(part[2]) >= 2) {
    const [, stem, n] = part
    const previous = Number(n) - 1
    const candidates = [`${stem}.md`, `${stem}-${previous}.md`, `${stem}-${String(previous).padStart(n.length, '0')}.md`]
    if (candidates.some((name) => siblingExists(name))) {
      return `\`${base}\` looks like a continuation of \`${stem}.md\`. Recall treats every file on its own and shows only its first 4 KB, so chained parts are rarely found. Fold the lasting facts back into \`${stem}.md\` (summarized to under 4 KB), or give this file its own one-fact name and description.`
    }
  }
  if (fullWrite) {
    const description = splitFrontmatter(text).data.description
    if (description === undefined || String(description).trim() === '') {
      return 'This memory file has no frontmatter `description`, so recall cannot reliably choose it in future sessions. Add the frontmatter block (name, description, metadata.type) at the top.'
    }
    if (String(description).length > DESCRIPTION_MAX) {
      return `This memory file's \`description\` is ${String(description).length} characters. Recall matches on it as a one-line summary; shorten it to one specific line (about 150 characters) that says what question the file answers.`
    }
  }
  return null
}

// ── Frontmatter ─────────────────────────────────────────────────────────────

const FRONTMATTER = /^\u{FEFF}?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u

function unquote(value) {
  const v = value.trim()
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try { return JSON.parse(v) } catch { return v.slice(1, -1) }
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'")
  return v.replace(/\s+#.*$/, '').trim()
}

/**
 * Split a document into frontmatter and body. The parser understands the
 * memory format (flat keys plus one `metadata:` map); anything else marks the
 * frontmatter as `complex`, and callers then avoid rewriting it wholesale.
 */
export function splitFrontmatter(text) {
  const src = String(text)
  const match = FRONTMATTER.exec(src)
  if (!match) return { has: false, data: {}, metadata: {}, extra: {}, body: src, complex: false, raw: '' }
  const data = {}
  const metadata = {}
  const extra = {}
  let complex = false
  let inMetadata = false
  for (const line of match[1].split(/\r?\n/)) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    const indented = /^[ \t]+/.test(line)
    const kv = /^\s*([A-Za-z0-9_.-]+):(?:\s+(.*))?$/.exec(line)
    if (!kv) { complex = true; continue }
    const [, key, rawValue = ''] = kv
    if (indented) {
      if (inMetadata) metadata[key] = unquote(rawValue)
      else complex = true
      continue
    }
    inMetadata = false
    if (key === 'metadata') {
      if (rawValue.trim() !== '') complex = true
      inMetadata = true
      continue
    }
    if (rawValue.trim() === '' || /^[|>]/.test(rawValue.trim())) complex = true
    if (key === 'name' || key === 'description' || key === 'type') data[key] = unquote(rawValue)
    else extra[key] = unquote(rawValue)
  }
  return { has: true, data, metadata, extra, body: src.slice(match[0].length), complex, raw: match[0] }
}

/** Frontmatter fields the memory scan cares about. */
export function memoryHeader(text) {
  const fm = splitFrontmatter(text)
  const type = fm.metadata.type ?? fm.data.type
  return {
    name: fm.data.name || undefined,
    description: fm.data.description || undefined,
    type: ['user', 'feedback', 'project', 'reference'].includes(type) ? type : undefined,
    modified: fm.metadata.modified || undefined,
  }
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export function slugify(name) {
  const n = String(name ?? '').trim()
  if (SLUG.test(n)) return n
  return n.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

function yamlValue(value) {
  const v = String(value)
  if (v === '' || /^[\s]|[\s]$/.test(v) || /[:#]\s|^[-?:,[\]{}#&*!|>'"%@`]|\s#|[\n\r\t]/.test(v) || /^(true|false|null|yes|no|on|off|~)$/i.test(v) || /^[\d.+-]+$/.test(v)) {
    return JSON.stringify(v)
  }
  return v
}

/** Serialize memory frontmatter with `node_type` first under `metadata`. */
export function renderFrontmatter({ name, description, metadata }) {
  const lines = ['---', `name: ${yamlValue(slugify(name))}`]
  if (description !== undefined && description !== null && description !== '') lines.push(`description: ${yamlValue(description)}`)
  const meta = { node_type: 'memory', ...Object.fromEntries(Object.entries(metadata).filter(([k, v]) => k !== 'node_type' && v != null && v !== '')) }
  lines.push('metadata:')
  for (const [k, v] of Object.entries(meta)) lines.push(`  ${k}: ${yamlValue(v)}`)
  lines.push('---')
  return `${lines.join('\n')}\n`
}

function setModifiedLine(text, iso) {
  const fm = FRONTMATTER.exec(text)
  if (!fm) return text
  const block = fm[1]
  const lines = block.split(/\r?\n/)
  const idx = lines.findIndex((l) => /^[ \t]+modified:/.test(l))
  if (idx >= 0) {
    lines[idx] = lines[idx].replace(/modified:.*$/, `modified: ${iso}`)
  } else {
    const metaIdx = lines.findIndex((l) => /^metadata:\s*$/.test(l))
    if (metaIdx < 0) return text
    lines.splice(metaIdx + 1, 0, `  modified: ${iso}`)
  }
  const start = fm[0].indexOf(block)
  const rebuiltHead = fm[0].slice(0, start) + lines.join('\n') + fm[0].slice(start + block.length)
  return rebuiltHead + text.slice(fm[0].length)
}

/**
 * Provenance stamp for a memory file being written.
 *  - first stamp (no originSessionId yet): rebuild the frontmatter — slug the
 *    name, move unknown top-level keys under metadata, put node_type first,
 *    add originSessionId and modified;
 *  - later writes: only refresh the modified line;
 *  - no frontmatter, or frontmatter too complex to rebuild safely: unchanged,
 *    except that a complex block still gets its modified line refreshed.
 */
export function stampMemoryContent(content, { sessionId, now = new Date() }) {
  const text = String(content)
  const fm = splitFrontmatter(text)
  if (!fm.has) return text
  const iso = now.toISOString()
  if (fm.metadata.originSessionId) return setModifiedLine(text, iso)
  if (fm.complex) return setModifiedLine(text, iso)
  const metadata = { ...fm.metadata, ...fm.extra }
  if (fm.data.type && !metadata.type) metadata.type = fm.data.type
  metadata.originSessionId = sessionId
  metadata.modified = iso
  const body = fm.body.replace(/^\n+/, '')
  return `${renderFrontmatter({ name: fm.data.name ?? '', description: fm.data.description, metadata })}\n${body}`
}
