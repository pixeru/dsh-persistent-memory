import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createMemoryOperations, MemoryToolError } from '../lib/memory-tools.js'

const fresh = () => mkdtempSync(path.join(tmpdir(), 'dshmem-tools-')) + path.sep

test('write creates and stamps; overwrite requires a read of the current content', async () => {
  const dir = fresh()
  const ops = createMemoryOperations({ sessionIdOf: (s) => s.id })
  const session = { id: 'sess-1' }
  const r = await ops.write({ memoryDir: dir, session, filePath: 'user-role.md', content: '---\nname: User Role\ndescription: role\nmetadata:\n  type: user\n---\n\nAnimator.\n' })
  assert.equal(r.operation, 'create')
  const saved = readFileSync(path.join(dir, 'user-role.md'), 'utf8')
  assert.match(saved, /^---\nname: user-role\ndescription: role\nmetadata:\n {2}node_type: memory\n {2}type: user\n {2}originSessionId: sess-1\n {2}modified: \d{4}-/)

  // same session wrote it, so it may overwrite without another read
  await ops.write({ memoryDir: dir, session, filePath: 'user-role.md', content: saved.replace('Animator.', 'Technical animator.') })

  // another session must read first
  const other = { id: 'sess-2' }
  await assert.rejects(ops.write({ memoryDir: dir, session: other, filePath: 'user-role.md', content: 'x' }), MemoryToolError)
  await ops.read({ memoryDir: dir, session: other, filePath: 'user-role.md' })
  await ops.write({ memoryDir: dir, session: other, filePath: 'user-role.md', content: readFileSync(path.join(dir, 'user-role.md'), 'utf8') })
  assert.match(readFileSync(path.join(dir, 'user-role.md'), 'utf8'), /originSessionId: sess-1/, 'origin is preserved on later writes')

  // an outside change invalidates the observation
  writeFileSync(path.join(dir, 'user-role.md'), 'changed elsewhere')
  await assert.rejects(ops.edit({ memoryDir: dir, session: other, filePath: 'user-role.md', oldString: 'changed', newString: 'x' }), /has not been read/)
})

test('edit replaces literally, enforces uniqueness, and refreshes modified', async () => {
  const dir = fresh()
  const ops = createMemoryOperations({ sessionIdOf: () => 's' })
  const session = {}
  await ops.write({ memoryDir: dir, session, filePath: 'n.md', content: '---\nname: n\ndescription: d\nmetadata:\n  type: project\n---\nA A\n' })
  await assert.rejects(ops.edit({ memoryDir: dir, session, filePath: 'n.md', oldString: 'A', newString: 'B' }), /matches 2 places/)
  const r = await ops.edit({ memoryDir: dir, session, filePath: 'n.md', oldString: 'A', newString: '$&B', replaceAll: true })
  assert.match(r.text, /2 replacements/)
  assert.match(readFileSync(path.join(dir, 'n.md'), 'utf8'), /\n\$&B \$&B\n$/)
})

test('index writes report the size against the load limit', async () => {
  const dir = fresh()
  const ops = createMemoryOperations()
  const session = {}
  const r = await ops.write({ memoryDir: dir, session, filePath: 'MEMORY.md', content: '- [a](a.md) — x\n'.repeat(170) })
  assert.match(r.text, /approaching its 200-line load limit/)
  const over = await ops.write({ memoryDir: dir, session, filePath: 'MEMORY.md', content: '- [a](a.md) — x\n'.repeat(233) })
  assert.match(over.text, /Error: this write left the memory index at MEMORY\.md at 233 lines/)
})

test('notes after a write follow the mode: index size when the index is loaded, file checks in recall mode', async () => {
  const fm = (description) => `---\nname: x\n${description === undefined ? '' : `description: ${description}\n`}metadata:\n  type: user\n---\n\n`
  // Recall mode: no index notes, but size, continuation and description checks.
  const dir = fresh()
  const recall = createMemoryOperations({ indexNotices: () => false, fileNotices: () => true })
  const session = {}
  const index = await recall.write({ memoryDir: dir, session, filePath: 'MEMORY.md', content: '- [a](a.md) — x\n'.repeat(233) })
  assert.doesNotMatch(index.text, /load limit/)
  const big = await recall.write({ memoryDir: dir, session, filePath: 'big.md', content: `${fm('A big file')}${'z'.repeat(5000)}\n` })
  assert.match(big.text, /Error: this write left the memory file at big\.md at [\d.]+KB, over its 4KB recall limit.*under 2\.8KB now/s)
  const near = await recall.write({ memoryDir: dir, session, filePath: 'near.md', content: `${fm('Nearly full')}${'z'.repeat(3300)}\n` })
  assert.match(near.text, /approaching its 4KB recall limit/)
  await recall.write({ memoryDir: dir, session, filePath: 'deploy.md', content: `${fm('How we deploy')}Steps.\n` })
  const part = await recall.write({ memoryDir: dir, session, filePath: 'deploy-2.md', content: `${fm('More on deploying')}More steps.\n` })
  assert.match(part.text, /`deploy-2\.md` looks like a continuation of `deploy\.md`/)
  const nodesc = await recall.write({ memoryDir: dir, session, filePath: 'nodesc.md', content: `${fm()}Fact.\n` })
  assert.match(nodesc.text, /has no frontmatter `description`/)
  const longdesc = await recall.write({ memoryDir: dir, session, filePath: 'long.md', content: `${fm('d'.repeat(320))}Fact.\n` })
  assert.match(longdesc.text, /`description` is 320 characters/)
  const edit = await recall.edit({ memoryDir: dir, session, filePath: 'nodesc.md', oldString: 'Fact.', newString: 'Fact two.' })
  assert.doesNotMatch(edit.text, /description/, 'description checks run on full writes only')

  // Index mode: index notes, no file checks.
  const dir2 = fresh()
  const indexed = createMemoryOperations()
  const quiet = await indexed.write({ memoryDir: dir2, session, filePath: 'big.md', content: `${fm('A big file')}${'z'.repeat(5000)}\n` })
  assert.doesNotMatch(quiet.text, /recall limit/)
})

test('a memory file two or more days old says how old it is when read', async () => {
  const dir = fresh()
  const ops = createMemoryOperations()
  const session = {}
  writeFileSync(path.join(dir, 'old.md'), '---\nname: old\ndescription: x\nmetadata:\n  type: user\n---\n\nOld fact.\n')
  writeFileSync(path.join(dir, 'new.md'), '---\nname: new\ndescription: x\nmetadata:\n  type: user\n---\n\nNew fact.\n')
  const threeDaysAgo = new Date(Date.now() - 3 * 86400000 - 60000)
  utimesSync(path.join(dir, 'old.md'), threeDaysAgo, threeDaysAgo)
  const old = await ops.read({ memoryDir: dir, session, filePath: 'old.md' })
  assert.match(old.content, /^<system-reminder>This memory is 3 days old\. Memories are snapshots[^\n]*<\/system-reminder>\n---\nname: old/)
  const recent = await ops.read({ memoryDir: dir, session, filePath: 'new.md' })
  assert.match(recent.content, /^---\nname: new/, 'no note under two days')
  assert.equal(ops.hasRead(session, path.join(dir, 'old.md')), true)
  assert.equal(ops.hasRead(session, path.join(dir, 'missing.md')), false)
})

test('paths are confined to .md files inside the memory folder', async () => {
  const dir = fresh()
  const ops = createMemoryOperations()
  const session = {}
  await assert.rejects(ops.write({ memoryDir: dir, session, filePath: '../escape.md', content: 'x' }), /outside the memory folder/)
  await assert.rejects(ops.write({ memoryDir: dir, session, filePath: 'notes.txt', content: 'x' }), /must be \.md files/)
  await assert.rejects(ops.write({ memoryDir: dir, session, filePath: 'skills/x.md', content: 'x' }), /reserved sub-folders/)
  await assert.rejects(ops.write({ memoryDir: dir, session, filePath: 'a​.md', content: 'x' }), /invisible/)
  await ops.write({ memoryDir: dir, session, filePath: 'topic/deep.md', content: 'nested ok' })
  assert.ok(existsSync(path.join(dir, 'topic', 'deep.md')))
  const del = await ops.remove({ memoryDir: dir, filePath: 'topic/deep.md' })
  assert.match(del.text, /Deleted memory file topic\/deep\.md/)
  await assert.rejects(ops.remove({ memoryDir: dir, filePath: 'topic/deep.md' }), /does not exist/)
})

test('list shows the index status and the manifest', async () => {
  const dir = fresh()
  const ops = createMemoryOperations()
  await ops.write({ memoryDir: dir, session: {}, filePath: 'a.md', content: '---\nname: a\ndescription: alpha\nmetadata:\n  type: reference\n---\n' })
  const out = await ops.list({ memoryDir: dir })
  assert.match(out.text, /^MEMORY\.md: \(missing\)\n- \[reference\] a\.md \(.+\): alpha$/)
})
