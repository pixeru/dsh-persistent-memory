import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import { dshProjectKey } from '../lib/paths.js'
import { sweepBackgroundSessions, removeBackgroundSession, readSessionHeader, isBackgroundMemorySession } from '../lib/housekeeping.js'

const HOURS = 3600 * 1000

function storeSession(home, cwd, header, { ageMs = 0 } = {}) {
  const dir = path.join(home, 'sessions', dshProjectKey(cwd), header.id)
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  // Header frame, then one more frame, the way DeepSeek Harness writes session logs.
  const frames = Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session', version: 4, createdAt: 0, isSeeded: false, delegationDepth: header.parentSession ? 1 : 0, ...header })}\n`)),
    zlib.zstdCompressSync(Buffer.from('{"type":"turn/start","data":{"turn":1}}\n')),
  ])
  writeFileSync(file, frames)
  const when = new Date(Date.now() - ageMs)
  utimesSync(file, when, when)
  utimesSync(dir, when, when)
  return dir
}

function memoryFile(dir, name, origin) {
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  writeFileSync(file, `---\nname: ${name.replace('.md', '')}\ndescription: test\nmetadata:\n  node_type: memory\n  type: user\n  originSessionId: ${origin}\n  modified: 2026-10-18T00:00:00.000Z\n---\n\nBody.\n`)
  const old = new Date('2026-10-18T00:00:00Z')
  utimesSync(file, old, old)
  return file
}

test('session folders are keyed the way DeepSeek Harness names them', () => {
  assert.equal(dshProjectKey('E:\\PC\\Desktop\\Andromeda-DeadLock-Base'), '--E-PC-Desktop-Andromeda-DeadLock-Base--')
  assert.match(dshProjectKey('C:\\Users\\JP\\.dsh\\projects\\E--PC-Desktop-x\\memory\\'), /^--C-Users-JP-\.dsh-projects-E--PC-Desktop-x-memory---$/)
})

test('old background sessions are removed after their memories are re-pointed at the conversation', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'dshpm-hk-'))
  const workspace = 'E:\\Work\\game'
  const memoryDir = path.join(home, 'projects', 'E--Work-game', 'memory') + path.sep

  const oldBackground = storeSession(home, memoryDir, { id: 'session-bg-old', cwd: memoryDir, origin: 'subagent', parentSession: 'session-main' }, { ageMs: 2 * HOURS })
  const runningBackground = storeSession(home, memoryDir, { id: 'session-bg-now', cwd: memoryDir, origin: 'subagent', parentSession: 'session-main' })
  const conversation = storeSession(home, workspace, { id: 'session-main', cwd: workspace }, { ageMs: 2 * HOURS })
  const subagent = storeSession(home, workspace, { id: 'sub-1', cwd: workspace, origin: 'subagent', parentSession: 'session-main' }, { ageMs: 2 * HOURS })

  const wrong = memoryFile(memoryDir, 'prefers-short-answers.md', 'session-bg-old')
  const right = memoryFile(memoryDir, 'uses-powershell.md', 'session-main')
  const mtimeBefore = statSync(wrong).mtimeMs

  const header = await readSessionHeader(path.join(oldBackground, 'session.v4.jsonl.zstd'))
  assert.equal(header.parentSession, 'session-main', 'the header is the first frame')
  assert.ok(isBackgroundMemorySession(header, home))
  assert.ok(!isBackgroundMemorySession(await readSessionHeader(path.join(subagent, 'session.v4.jsonl.zstd')), home), 'an ordinary subagent is not ours')

  const result = await sweepBackgroundSessions({ home })
  assert.deepEqual(result, { removed: 1, repaired: 1 })
  assert.equal(existsSync(oldBackground), false, 'the finished background log is gone')
  assert.ok(existsSync(runningBackground), 'a background agent that may still be running is left alone')
  assert.ok(existsSync(conversation) && existsSync(subagent), 'conversations and subagents are never touched')
  assert.match(readFileSync(wrong, 'utf8'), /\n {2}originSessionId: session-main\n/)
  assert.equal(statSync(wrong).mtimeMs, mtimeBefore, 'repairing provenance keeps the file time')
  assert.match(readFileSync(right, 'utf8'), /originSessionId: session-main/)

  assert.equal(await removeBackgroundSession('session-bg-now', { home }), true)
  assert.equal(existsSync(path.dirname(runningBackground)), false, 'the emptied project folder is removed too')
  assert.equal(await removeBackgroundSession('../escape', { home }), false, 'ids are not paths')
})
