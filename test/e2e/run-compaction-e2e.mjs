// End-to-end test: the memory index comes back after compaction, also when the session began
// without one. Claude Code reloads its auto-memory index whenever the conversation is condensed;
// the plugin used to do so only when it had injected a copy that compaction then hid.
//
// The session starts in a project with no memory, the agent saves a note and its index, and the
// conversation is then condensed exactly once, at a known moment: the mock model answers one prompt
// reporting an enormous input-token count, as a nearly full context window does, so the harness
// condenses the conversation before the next request. The test checks its own premises first (no
// index at the start, a compaction checkpoint in the session log), so a run in which nothing was
// condensed fails loudly instead of passing by accident.
//
// Like run-sdk-e2e.mjs it uses a throwaway DSH home and the mock DeepSeek API.
// Usage: node test/e2e/run-compaction-e2e.mjs [workRoot]

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, existsSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { resolveMemoryDir } from '../../lib/paths.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..', '..')
const appDir = process.env.DSH_APP_DIR ?? path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness')
const exe = path.join(appDir, 'DeepSeek Harness.exe')
const cli = path.join(appDir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
const workRoot = path.resolve(process.argv[2] ?? path.join(tmpdir(), `dsh-pm-compact-${Date.now()}`))
const home = path.join(workRoot, 'home')
const workspace = path.join(workRoot, 'workspace')
const mockLog = path.join(workRoot, 'mock-requests.jsonl')
const port = 19000 + Math.floor(Math.random() * 90)

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}\n`)
}
const note = (text) => process.stdout.write(`      ${text}\n`)

function env(extra = {}) {
  const base = { ...process.env }
  for (const k of Object.keys(base)) if (/^(DEEPSEEK_|DSH_)/i.test(k)) delete base[k]
  return { ...base, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home, DEEPSEEK_API_KEY: 'sk-mock-not-a-real-key', DEEPSEEK_BASE_URL: `http://127.0.0.1:${port}/anthropic`, DSH_TELEMETRY_DISABLED: '1', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', ...extra }
}

function runOnce(args, cwd = workRoot) {
  return new Promise((resolve) => {
    const child = spawn(exe, ['--expose-internals', cli, ...args], { cwd, env: env(), windowsHide: true })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { out += d })
    child.on('close', (code) => resolve({ code, out }))
    child.stdin.end()
  })
}

/** Minimal newline-delimited JSON-RPC client for `dsh --profile sdk`. */
function startSdk() {
  const child = spawn(exe, ['--expose-internals', cli, '--profile', 'sdk'], { cwd: workspace, env: env(), windowsHide: true })
  let buffer = ''
  let nextId = 1
  const pending = new Map()
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d })
  child.stdout.on('data', (d) => {
    buffer += d
    let nl
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl)
      buffer = buffer.slice(nl + 1)
      if (!line.trim()) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id !== undefined && !msg.method && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`))
        else resolve(msg.result)
      }
    }
  })
  const request = (method, params, timeoutMs = 120000) => new Promise((resolve, reject) => {
    const id = nextId++
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)) }, timeoutMs)
    pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v) }, reject: (e) => { clearTimeout(timer); reject(e) } })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`)
  })
  const stop = async () => {
    try { await request('shutdown', undefined, 30000) } catch {}
    child.stdin.end()
    await new Promise((r) => { child.once('close', r); setTimeout(() => { child.kill(); r() }, 20000) })
  }
  return { request, stop, stderr: () => stderr }
}

function requests() {
  if (!existsSync(mockLog)) return []
  if (statSync(mockLog).size > 200 * 1024 * 1024) throw new Error('mock log too large — a turn is looping')
  return readFileSync(mockLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
}
const textOf = (c) => (typeof c === 'string' ? c : (c ?? []).map((b) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? textOf(b.content) : '')).join('\n'))
const userTexts = (r) => (r.body.messages ?? []).filter((m) => m.role === 'user').map((m) => textOf(m.content))
const INDEX_MARK = '(persistent memory index'
const indexCopies = (r) => userTexts(r).join('\n').split(INDEX_MARK).length - 1

// A session log is a series of zstd frames appended one after another. Node's zstd decoders stop after
// the first frame, so each frame (they all start with the same magic number) is decoded on its own.
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
function decodeFrames(buf) {
  const starts = []
  for (let i = buf.indexOf(ZSTD_MAGIC); i !== -1; i = buf.indexOf(ZSTD_MAGIC, i + 1)) starts.push(i)
  const lines = []
  for (let k = 0; k < starts.length; k++) {
    try { lines.push(...zlib.zstdDecompressSync(buf.subarray(starts[k], k + 1 < starts.length ? starts[k + 1] : buf.length)).toString('utf8').split('\n')) } catch {}
  }
  return lines.filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}
/** Every event of a stored session. */
function sessionEvents(sessionId) {
  const root = path.join(home, 'sessions')
  if (!existsSync(root)) return []
  for (const project of readdirSync(root)) {
    const file = path.join(root, project, sessionId, 'session.v4.jsonl.zstd')
    if (existsSync(file)) return decodeFrames(readFileSync(file))
  }
  return []
}
const isCheckpoint = (e) => e?.data?.source?.kind === 'compact-checkpoint'

async function main() {
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  process.stdout.write(`work root: ${workRoot}\n`)
  const mock = spawn(process.execPath, [path.join(here, 'mock-deepseek.mjs'), String(port), mockLog], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
  await new Promise((resolve) => mock.stderr.once('data', resolve))
  const memoryDir = resolveMemoryDir({ cwd: workspace, env: { DSH_HOME: home } }).dir
  const sessionId = `session-${randomUUID()}`
  try {
    const install = await runOnce(['plugin', '--profile', 'sdk', 'add', `link:${pluginDir}`])
    check('plugin installs into an isolated sdk profile', install.code === 0, install.code === 0 ? '' : install.out.slice(-600))
    // Background extraction and consolidation off, so the mock only ever sees the main agent and the
    // compaction summarizer. A tiny verbatim tail, so that a compaction condenses everything but the
    // last moments of this short conversation; the pressure trigger stays at its default, far away.
    writeFileSync(path.join(home, 'profiles', 'sdk', 'cordis.patch.yml'), [
      '- id: session-log-deepseek',
      '  config:',
      '    enabled: false',
      '- id: persistent-memory',
      '  config:',
      '    extraction:',
      '      enabled: false',
      '    consolidation:',
      '      enabled: false',
      '- id: compaction-basic',
      '  config:',
      '    retainTokens: 32',
      '',
    ].join('\n'))
    check('premise: the project starts with no memory at all', !existsSync(memoryDir) || readdirSync(memoryDir).length === 0)

    const sdk = startSdk()
    await sdk.request('initialize', { cwd: workspace, provider: 'deepseek-official', model: 'deepseek-flash' })
    const prompt = async (text) => {
      const before = requests().length
      await sdk.request('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }] })
      await sdk.request('session/wait', { sessionId }, 180000)
      return requests().slice(before)
    }

    // Turn 1: the agent saves a note and creates the index; there was no index to load at the start.
    const t1 = await prompt('REMEMBER: first-note | A first note | The user keeps notes about the compaction test.')
    const firstMain = t1.find((r) => (r.body.tools ?? []).some((t) => t.name === 'memory_write'))
    check('premise: the first request carried no index (the session began without one)', !!firstMain && indexCopies(firstMain) === 0)
    check('premise: the agent saved the note and created MEMORY.md', existsSync(path.join(memoryDir, 'first-note.md')) && existsSync(path.join(memoryDir, 'MEMORY.md')) && readFileSync(path.join(memoryDir, 'MEMORY.md'), 'utf8').includes('(first-note.md)'))
    const t2 = await prompt('What do you know about me?')
    check('premise: the index is not shown while the session is still uncondensed', !t2.some((r) => indexCopies(r) > 0))

    // One compaction: the mock reports a nearly full window in its reply to this prompt, so the
    // harness condenses the conversation before the next request (the next prompt).
    await prompt('BIGUSAGE: please answer briefly.')
    const t4 = await prompt('And what do I like to write notes about?')
    const events = sessionEvents(sessionId)
    const checkpoints = events.filter(isCheckpoint)
    const compactionTypes = [...new Set(events.map((e) => e.type).filter((t) => typeof t === 'string' && t.startsWith('compaction/')))]
    check('premise: the harness condensed the conversation once (one checkpoint in the session log)', checkpoints.length === 1, `${checkpoints.length} checkpoint(s); compaction events seen: ${compactionTypes.join(', ') || 'none'}`)
    if (checkpoints.length === 0) note(`events by type: ${JSON.stringify(Object.fromEntries(events.reduce((m, e) => m.set(e.type, (m.get(e.type) ?? 0) + 1), new Map())))}`)

    // The model must be shown the index the agent wrote, from the first request after compaction on.
    const t5 = await prompt('One more question please.')
    const main4 = t4.filter((r) => (r.body.tools ?? []).some((t) => t.name === 'memory_write')).at(-1)
    const main5 = t5.filter((r) => (r.body.tools ?? []).some((t) => t.name === 'memory_write')).at(-1)
    const copies4 = main4 ? indexCopies(main4) : -1
    const copies5 = main5 ? indexCopies(main5) : -1
    check('the index is shown again right after compaction, though the session began without one', copies4 === 1 && userTexts(main4).join('\n').includes('(first-note.md)'), `${copies4} index cop${copies4 === 1 ? 'y' : 'ies'} in the next request`)
    check('and it is not repeated on later turns', copies5 === 1, `${copies5} cop${copies5 === 1 ? 'y' : 'ies'} in the request after that`)

    await sdk.stop()
  } finally {
    mock.kill()
  }
  const failed = results.filter((r) => !r.ok).length
  process.stdout.write(`\n${results.length - failed}/${results.length} checks passed. Work root kept at ${workRoot}\n`)
  process.exitCode = failed ? 1 : 0
}

main().catch((error) => {
  process.stdout.write(`ERROR ${error?.stack ?? error}\n`)
  process.exitCode = 2
})
