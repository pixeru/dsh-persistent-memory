// Where persistent memory lives on disk.
//
// Resolution order (first match wins):
//   1. DSH_PERSISTENT_MEMORY_DIR            exact folder, used as given
//   2. plugin config `memoryDirectory`      (`~/` expands to the home directory)
//   3. <base>/projects/<key>/memory/        base = DSH_PERSISTENT_MEMORY_BASE_DIR, else the DSH home
//
// <key> is the canonical git root of the session's working directory (a linked
// worktree maps back to its main checkout), or the working directory itself when
// it is not inside a repository, with every non-alphanumeric character turned
// into "-". Keys longer than 200 characters keep the first 200 plus a hash.

import { homedir } from 'node:os'
import path from 'node:path'
import { existsSync, readFileSync, statSync } from 'node:fs'

export const INDEX_FILE = 'MEMORY.md'
export const MAX_KEY_LENGTH = 200

/** 32-bit rolling string hash, rendered as base-36 of its absolute value. */
export function shortHash(text) {
  let h = 0
  for (let i = 0; i < text.length; i++) h = ((h << 5) - h + text.charCodeAt(i)) | 0
  return Math.abs(h).toString(36)
}

/** Turn an absolute path into a single folder name. */
export function sanitizeKey(p) {
  const key = p.replace(/[^a-zA-Z0-9]/g, '-')
  if (key.length <= MAX_KEY_LENGTH) return key
  return `${key.slice(0, MAX_KEY_LENGTH)}-${shortHash(p)}`
}

/** The DeepSeek Harness home: $DSH_HOME, else ~/.dsh. */
export function dshHome(env = process.env) {
  const fromEnv = env.DSH_HOME?.trim()
  return fromEnv ? path.resolve(fromEnv) : path.join(homedir(), '.dsh')
}

/**
 * Validate a configured memory root. Returns the normalized folder with a
 * trailing separator, or undefined when the value is unusable (relative, too
 * short, a bare drive, a network path, or containing NUL).
 */
export function validateRoot(value, { allowTilde = false } = {}) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  let candidate = value.trim()
  if (allowTilde && (candidate.startsWith('~/') || candidate.startsWith('~\\'))) {
    const rest = candidate.slice(2)
    const rel = path.normalize(rest || '.')
    if (rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) return undefined
    candidate = path.join(homedir(), rest)
  }
  const normalized = path.normalize(candidate).replace(/[\\/]+$/, '')
  if (!path.isAbsolute(normalized)) return undefined
  if (normalized.length < 3 || /^[A-Za-z]:$/.test(normalized)) return undefined
  if (normalized.startsWith('\\\\') || normalized.startsWith('//')) return undefined
  if (normalized.includes('\0')) return undefined
  return (normalized + path.sep).normalize('NFC')
}

/** Read the `gitdir:` pointer of a `.git` file (linked worktrees and submodules). */
function readGitFilePointer(gitFile) {
  try {
    const text = readFileSync(gitFile, 'utf8')
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(text)
    if (!match) return undefined
    return path.resolve(path.dirname(gitFile), match[1])
  } catch {
    return undefined
  }
}

/**
 * For a linked worktree, follow `.git` → gitdir → commondir back to the main
 * checkout, but only when the worktree's back-link points at this `.git` file.
 */
function mainCheckoutOf(worktreeRoot, gitFile) {
  const gitDir = readGitFilePointer(gitFile)
  if (!gitDir) return undefined
  try {
    const commonRel = readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()
    const commonDir = path.resolve(gitDir, commonRel)
    const backLink = readFileSync(path.join(gitDir, 'gitdir'), 'utf8').trim()
    if (path.resolve(gitDir, backLink) !== path.resolve(gitFile)) return undefined
    if (path.basename(commonDir) !== '.git') return undefined
    return path.dirname(commonDir)
  } catch {
    return undefined
  }
}

/** Walk up from `start` to the repository root, mapping worktrees to their main checkout. */
export function canonicalGitRoot(start) {
  let dir = path.resolve(start)
  for (;;) {
    const dotGit = path.join(dir, '.git')
    if (existsSync(dotGit)) {
      try {
        if (statSync(dotGit).isFile()) return mainCheckoutOf(dir, dotGit) ?? dir
      } catch {
        return dir
      }
      return dir
    }
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/**
 * Resolve the memory folder for a working directory.
 * @returns {{ dir: string, source: 'env-override' | 'config' | 'default', keyedBy?: 'git' | 'cwd' }}
 */
export function resolveMemoryDir({ cwd, config = {}, env = process.env }) {
  const envOverride = validateRoot(env.DSH_PERSISTENT_MEMORY_DIR)
  if (envOverride) return { dir: envOverride, source: 'env-override' }
  const configured = validateRoot(config.memoryDirectory, { allowTilde: true })
  if (configured) return { dir: configured, source: 'config' }
  const base = validateRoot(env.DSH_PERSISTENT_MEMORY_BASE_DIR, { allowTilde: true }) ?? `${dshHome(env)}${path.sep}`
  const gitRoot = cwd ? canonicalGitRoot(cwd) : undefined
  const keySource = gitRoot ?? path.resolve(cwd ?? process.cwd())
  const dir = path.join(base, 'projects', sanitizeKey(keySource), 'memory') + path.sep
  return { dir: dir.normalize('NFC'), source: 'default', keyedBy: gitRoot ? 'git' : 'cwd' }
}

/** Folder names that must never be written under the memory root. */
const PROTECTED_SEGMENTS = new Set(['.git', '.dsh', '.agents', 'hooks', 'skills', 'agents', 'commands', 'node_modules', '.vscode', '.idea'])

/** Normalize a path for comparison: forward slashes, NFC, lower-case drive letter on Windows. */
function comparable(p) {
  let n = path.resolve(p).normalize('NFC')
  if (process.platform === 'win32') n = n.replace(/^[a-z]:/, (d) => d.toUpperCase())
  return n
}

/** Path of `target` relative to the memory folder, or undefined when it is outside. */
export function relativeToMemory(target, memoryDir) {
  if (!target || !memoryDir) return undefined
  const root = comparable(memoryDir)
  const file = comparable(target)
  const rel = path.relative(root, file)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return undefined
  return rel
}

/** True when `target` is a file inside the memory folder that memory writes may touch. */
export function isWritableMemoryPath(target, memoryDir) {
  const rel = relativeToMemory(target, memoryDir)
  if (rel === undefined) return false
  if (!/\.md$/i.test(rel)) return false
  const segments = rel.split(/[\\/]/)
  return !segments.slice(0, -1).some((s) => PROTECTED_SEGMENTS.has(s.toLowerCase()) || s.startsWith('.'))
}

/** True when `target` is the index file of this memory folder. */
export function isIndexPath(target, memoryDir) {
  const rel = relativeToMemory(target, memoryDir)
  return rel !== undefined && rel.toLowerCase() === INDEX_FILE.toLowerCase()
}

/** DeepSeek Harness's own session-folder name for a working directory. */
export function dshProjectKey(cwd) {
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}
