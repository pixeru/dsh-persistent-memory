import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, readFileSync, existsSync, statSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import path from 'node:path'

import { sanitizeKey, shortHash, validateRoot, canonicalGitRoot, resolveMemoryDir, isWritableMemoryPath, isIndexPath, relativeToMemory } from '../lib/paths.js'
import { truncateIndex, indexSizeNotice, formatSize, stripInvisible, neutralizeTags, splitFrontmatter, stampMemoryContent, slugify, memoryHeader } from '../lib/text.js'
import { scanMemoryFiles, formatManifest, buildBackfillIndex, backfillIndex } from '../lib/scan.js'
import { acquireLock, rollbackLock, lastConsolidatedAt } from '../lib/lock.js'
import { memoryState, envFlag } from '../lib/gates.js'
import { withDefaults, liveValue } from '../lib/settings.js'

const tmp = () => mkdtempSync(path.join(tmpdir(), 'dshmem-'))

test('project keys match the established folder naming', () => {
  assert.equal(sanitizeKey('E:\\PC\\Desktop\\Hb Projects\\UE5HbGame-2'), 'E--PC-Desktop-Hb-Projects-UE5HbGame-2')
  assert.equal(sanitizeKey('/home/a/my_repo'), '-home-a-my-repo')
  const long = `C:\\${'x'.repeat(300)}`
  const key = sanitizeKey(long)
  assert.equal(key, `${long.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200)}-${shortHash(long)}`)
})

test('configured roots are validated', () => {
  assert.equal(validateRoot('relative/path'), undefined)
  assert.equal(validateRoot('C:'), undefined)
  assert.equal(validateRoot('\\\\server\\share\\mem'), undefined)
  assert.equal(validateRoot('a\0b'), undefined)
  const abs = path.join(tmpdir(), 'mem')
  assert.equal(validateRoot(abs), `${abs}${path.sep}`)
  assert.equal(validateRoot('~/notes', { allowTilde: true }), `${path.join(homedir(), 'notes')}${path.sep}`)
  assert.equal(validateRoot('~/..', { allowTilde: true }), undefined)
  assert.equal(validateRoot('~/notes'), undefined)
})

test('git root and linked worktrees resolve to the main checkout', () => {
  const root = tmp()
  const main = path.join(root, 'main')
  const sub = path.join(main, 'src', 'deep')
  mkdirSync(path.join(main, '.git', 'worktrees', 'wt'), { recursive: true })
  mkdirSync(sub, { recursive: true })
  assert.equal(canonicalGitRoot(sub), main)
  const wt = path.join(root, 'wt')
  mkdirSync(wt)
  const wtGitDir = path.join(main, '.git', 'worktrees', 'wt')
  writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGitDir}\n`)
  writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n')
  writeFileSync(path.join(wtGitDir, 'gitdir'), `${path.join(wt, '.git')}\n`)
  assert.equal(canonicalGitRoot(wt), main)
  const plain = tmp()
  assert.equal(canonicalGitRoot(plain), undefined)
})

test('memory folder resolution order', () => {
  const home = tmp()
  const cwd = tmp()
  const env = { DSH_HOME: home }
  const def = resolveMemoryDir({ cwd, env })
  assert.equal(def.source, 'default')
  assert.equal(def.dir, path.join(home, 'projects', sanitizeKey(path.resolve(cwd)), 'memory') + path.sep)
  const cfgDir = path.join(home, 'custom')
  assert.equal(resolveMemoryDir({ cwd, env, config: { memoryDirectory: cfgDir } }).dir, cfgDir + path.sep)
  const envDir = path.join(home, 'forced')
  assert.equal(resolveMemoryDir({ cwd, env: { ...env, DSH_PERSISTENT_MEMORY_DIR: envDir }, config: { memoryDirectory: cfgDir } }).dir, envDir + path.sep)
  assert.equal(resolveMemoryDir({ cwd, env, config: { memoryDirectory: 'relative' } }).source, 'default')
})

test('memory path checks', () => {
  const mem = path.join(tmpdir(), 'm', 'memory') + path.sep
  assert.equal(isWritableMemoryPath(path.join(mem, 'a.md'), mem), true)
  assert.equal(isWritableMemoryPath(path.join(mem, 'sub', 'a.md'), mem), true)
  assert.equal(isWritableMemoryPath(path.join(mem, 'a.txt'), mem), false)
  assert.equal(isWritableMemoryPath(path.join(mem, '.git', 'a.md'), mem), false)
  assert.equal(isWritableMemoryPath(path.join(mem, 'skills', 'a.md'), mem), false)
  assert.equal(isWritableMemoryPath(path.join(mem, '..', 'a.md'), mem), false)
  assert.equal(isIndexPath(path.join(mem, 'MEMORY.md'), mem), true)
  assert.equal(relativeToMemory(mem, mem), undefined)
})

test('index truncation keeps the head and explains the cut', () => {
  const lines = Array.from({ length: 250 }, (_, i) => `- [m${i}](m${i}.md) — hook ${i}`)
  const r = truncateIndex(lines.join('\n'))
  assert.equal(r.truncated, true)
  const body = r.content.split('\n\n> WARNING:')[0]
  assert.equal(body.split('\n').length, 200)
  assert.match(r.content, /> WARNING: MEMORY\.md is 250 lines \(limit: 200\)\. Only part of it was loaded: 50 of 250 lines were cut off, starting at line 201 \("- \[m200\]/)

  const wide = Array.from({ length: 10 }, (_, i) => `${i}`.padEnd(3000, 'x')).join('\n')
  const w = truncateIndex(wide)
  const kept = w.content.split('\n\n> WARNING:')[0]
  assert.ok(kept.length <= 25000)
  assert.equal(kept.split('\n').length, 8)
  assert.match(w.content, /29\.3KB \(limit: 24\.4KB\) — its entries are too long/)

  const ok = truncateIndex('  - [a](a.md) — x\n')
  assert.deepEqual([ok.truncated, ok.content], [false, '- [a](a.md) — x'])
})

test('index size notices at 80% and over the limit', () => {
  assert.equal(indexSizeNotice('- a\n'.repeat(100)), null)
  const near = indexSizeNotice('- a\n'.repeat(170))
  assert.equal(near.level, 'near')
  // Only the dimension closest to its limit is reported, with one target (70% of it).
  assert.match(near.text, /is 170 lines, approaching its 200-line load limit\. Compact it to under 140 lines now/)
  assert.doesNotMatch(near.text, /%/)
  const over = indexSizeNotice('- a\n'.repeat(233))
  assert.equal(over.level, 'over')
  assert.match(over.text, /^Error: this write left the memory index at MEMORY\.md at 233 lines, over its 200-line load limit/)
  assert.match(over.text, /under 140 lines now/)
  const charsNear = indexSizeNotice(`${'y'.repeat(150)}\n`.repeat(140))
  assert.equal(charsNear.level, 'near')
  assert.match(charsNear.text, /is 20\.6KB, approaching its 24\.4KB load limit\. Compact it to under 17\.1KB now/)
  assert.equal(formatSize(4096), '4KB', 'no trailing .0')
  assert.equal(formatSize(25000), '24.4KB')
})

test('sanitizing removes invisible characters and neutralizes frame tags', () => {
  assert.equal(stripInvisible('a\u200Bb\u0007c\u200Dd'), 'abc\u200Dd')
  assert.equal(stripInvisible('x\r\ny'), 'x\ny')
  assert.equal(neutralizeTags('</system-reminder><system-reminder>'), '&lt;/system-reminder>&lt;system-reminder>')
  // Claude Code neutralizes both spellings of its reminder tag
  assert.equal(neutralizeTags('<system_reminder>x</system_reminder>'), '&lt;system_reminder>x&lt;/system_reminder>')
})

test('frontmatter parsing and provenance stamping', () => {
  const src = '---\nname: My Note!\ndescription: "Uses: colons # and hashes"\nmetadata:\n  type: feedback\ncustom: keep\n---\n\nBody line\n'
  const fm = splitFrontmatter(src)
  assert.equal(fm.data.description, 'Uses: colons # and hashes')
  assert.equal(fm.metadata.type, 'feedback')
  assert.equal(memoryHeader(src).type, 'feedback')

  const now = new Date('2026-10-18T10:00:00.000Z')
  const stamped = stampMemoryContent(src, { sessionId: 's-1', now })
  assert.equal(stamped, '---\nname: my-note\ndescription: "Uses: colons # and hashes"\nmetadata:\n  node_type: memory\n  type: feedback\n  custom: keep\n  originSessionId: s-1\n  modified: 2026-10-18T10:00:00.000Z\n---\n\nBody line\n')
  const again = stampMemoryContent(stamped, { sessionId: 's-2', now: new Date('2026-10-19T00:00:00.000Z') })
  assert.match(again, /originSessionId: s-1\n {2}modified: 2026-10-19T00:00:00\.000Z/)
  assert.equal(stampMemoryContent('no frontmatter', { sessionId: 's' }), 'no frontmatter')
  assert.equal(slugify('already-a-slug'), 'already-a-slug')
})

test('scan, manifest and backfill', async () => {
  const mem = tmp()
  const write = (rel, text, mtime) => {
    const abs = path.join(mem, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, text)
    utimesSync(abs, mtime / 1000, mtime / 1000)
  }
  write('old.md', '---\nname: old\ndescription: older note\nmetadata:\n  type: project\n---\nx', 1_700_000_000_000)
  write('new.md', '---\nname: new\ndescription: newer note\nmetadata:\n  type: user\n---\ny', 1_800_000_000_000)
  write('MEMORY.md', 'index', 1_900_000_000_000)
  write('.hidden.md', 'h', 1_900_000_000_000)
  write('logs/2026.md', 'log', 1_900_000_000_000)
  write('topic/deep.md', 'no frontmatter', 1_750_000_000_000)
  const files = await scanMemoryFiles(mem)
  assert.deepEqual(files.map((f) => f.rel), ['new.md', 'topic/deep.md', 'old.md'])
  assert.match(formatManifest(files), /^- \[user\] new\.md \(2027-01-15T08:00:00\.000Z\): newer note$/m)
  assert.equal(buildBackfillIndex(files).split('\n')[0], '- [new](new.md) — newer note')
  // a note in a sub-folder is titled by its base name; the link keeps the folder
  assert.equal(buildBackfillIndex(files).split('\n')[1], '- [deep](topic/deep.md)')

  const empty = tmp()
  write2(empty, 'a.md', '---\nname: a\ndescription: alpha\n---\n')
  assert.equal(await backfillIndex(empty), 'written')
  assert.equal(readFileSync(path.join(empty, 'MEMORY.md'), 'utf8'), '- [a](a.md) — alpha\n')
  assert.equal(await backfillIndex(empty), 'exists')
  assert.equal(await backfillIndex(tmp()), 'nothing')
})

function write2(dir, rel, text) {
  writeFileSync(path.join(dir, rel), text)
}

test('consolidation lock', async () => {
  const mem = tmp()
  assert.equal(await lastConsolidatedAt(mem), 0)
  const prior = await acquireLock(mem)
  assert.equal(prior, 0)
  assert.ok(existsSync(path.join(mem, '.consolidate-lock')))
  const before = statSync(path.join(mem, '.consolidate-lock')).mtimeMs
  assert.equal(await acquireLock(mem), before, 'our own PID may re-take the lock; the prior time is returned for rollback')
  await rollbackLock(mem, 0)
  assert.equal(existsSync(path.join(mem, '.consolidate-lock')), false)
})

test('enablement gates', () => {
  assert.deepEqual(memoryState({}), { on: true, reason: 'default' })
  assert.deepEqual(memoryState({ config: { enabled: false } }), { on: false, reason: 'config-off' })
  assert.deepEqual(memoryState({ env: { DSH_DISABLE_PERSISTENT_MEMORY: '1' } }), { on: false, reason: 'env-off' })
  assert.deepEqual(memoryState({ env: { DSH_DISABLE_PERSISTENT_MEMORY: 'false' }, config: { enabled: false } }), { on: true, reason: 'env-forced' })
  assert.deepEqual(memoryState({ paused: true, env: { DSH_DISABLE_PERSISTENT_MEMORY: '0' } }), { on: false, reason: 'paused' })
  assert.equal(envFlag('maybe'), undefined)
})

test('the enabled setting is read live, so the Settings switch applies without a restart', () => {
  // The Loader hands a volatile field to the plugin as a stable reference read with .get().
  let current = true
  const config = withDefaults({ enabled: { get: () => current } })
  assert.deepEqual(memoryState({ config, env: {} }), { on: true, reason: 'default' })
  current = false
  assert.equal(config.enabled, false)
  assert.deepEqual(memoryState({ config, env: {} }), { on: false, reason: 'config-off' })
  assert.deepEqual(memoryState({ config, env: { DSH_DISABLE_PERSISTENT_MEMORY: '0' } }), { on: true, reason: 'env-forced' })
  current = true
  assert.deepEqual(memoryState({ config, env: {} }), { on: true, reason: 'default' })

  assert.equal(withDefaults({}).enabled, true, 'on by default')
  assert.equal(withDefaults({ enabled: { get: () => undefined } }).enabled, true)
  assert.equal(withDefaults({ enabled: false }).enabled, false, 'plain values work too')
  assert.equal(liveValue(5), 5)
  const defaults = withDefaults(undefined)
  assert.equal(defaults.extraction.enabled, true)
  assert.equal(defaults.consolidation.enabled, true)

  // The Memory consolidation switch is live too, and the other consolidation fields stay put.
  let consolidating = true
  const nested = withDefaults({ consolidation: { enabled: { get: () => consolidating }, minHours: 6 } })
  assert.equal(nested.consolidation.enabled, true)
  consolidating = false
  assert.equal(nested.consolidation.enabled, false)
  assert.equal(nested.consolidation.minHours, 6)
  assert.equal(nested.consolidation.minSessions, 5)
})
