// End-to-end test of the long-lived host path (what the Desktop app does): one
// SDK JSON-RPC runtime, several turns in one session, background extraction after a
// turn ends, the notice telling the agent its memory changed, and resume.
//
// Like run-e2e.mjs it uses a throwaway DSH home and the mock DeepSeek API.
// Usage: node test/e2e/run-sdk-e2e.mjs [workRoot]

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, existsSync, readFileSync, writeFileSync, appendFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveMemoryDir } from '../../lib/paths.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..', '..')
const appDir = process.env.DSH_APP_DIR ?? path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness')
const exe = path.join(appDir, 'DeepSeek Harness.exe')
const cli = path.join(appDir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
const workRoot = path.resolve(process.argv[2] ?? path.join(tmpdir(), `dsh-pm-sdk-${Date.now()}`))
const home = path.join(workRoot, 'home')
const workspace = path.join(workRoot, 'workspace')
const mockLog = path.join(workRoot, 'mock-requests.jsonl')
const port = 18900 + Math.floor(Math.random() * 90)

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}\n`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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
    // No persistent-memory override: the bundle's defaults (everything automatic) apply.
    writeFileSync(path.join(home, 'profiles', 'sdk', 'cordis.patch.yml'), ['- id: session-log-deepseek', '  config:', '    enabled: false', ''].join('\n'))

    // Memory from an earlier session, so this session starts with an index in context.
    mkdirSync(memoryDir, { recursive: true })
    writeFileSync(path.join(memoryDir, 'editor-theme.md'), '---\nname: editor-theme\ndescription: The user\'s editor theme\nmetadata:\n  type: user\n---\n\nDark theme with large fonts.\n')
    writeFileSync(path.join(memoryDir, 'MEMORY.md'), '- [Editor theme](editor-theme.md) — dark, large fonts\n')

    let sdk = startSdk()
    await sdk.request('initialize', { cwd: workspace, provider: 'deepseek-official', model: 'deepseek-flash' })
    const prompt = async (text) => {
      const before = requests().length
      await sdk.request('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }] })
      await sdk.request('session/wait', { sessionId }, 180000)
      return () => requests().slice(before)
    }

    // 1 — the agent saves a memory itself; extraction must skip this turn.
    const t1 = await prompt('REMEMBER: preferred-shell | The user\'s preferred shell | The user prefers PowerShell.')
    await sleep(3000)
    check('1: memory file written in the long-lived host', existsSync(path.join(memoryDir, 'preferred-shell.md')))
    // The loaded index counts as read, so the agent could update it without reading it first.
    check('1: the agent updated the loaded MEMORY.md without reading it again', readFileSync(path.join(memoryDir, 'MEMORY.md'), 'utf8').includes('(preferred-shell.md)'))
    check('1: extraction skipped because the agent wrote memory itself', !t1().some((r) => userTexts(r).some((t) => t.includes('memory extraction helper'))))

    // 2 — an ordinary turn; extraction runs in the background after it ends.
    await prompt('Today I am refactoring the inventory module and want short answers.')
    let extracted = false
    for (let i = 0; i < 60 && !extracted; i++) { extracted = existsSync(path.join(memoryDir, 'extracted-note.md')); if (!extracted) await sleep(500) }
    check('2: with default settings, a memory was saved automatically after the turn (non-blocking)', extracted)

    // Each extraction pass reviews only the messages since the previous pass (a cursor):
    // turn 1 counts as reviewed because the agent saved memory itself.
    const reviewOf = (r) => {
      const brief = userTexts(r).find((t) => t.includes('memory extraction helper'))
      return brief === undefined ? undefined : (brief.split('messages to review (oldest first)')[1] ?? '')
    }
    const pass2 = requests().map(reviewOf).find((rv) => rv?.includes('Today I am refactoring'))
    check('2: the pass reviewed the new turn but not the turn the agent already saved from', !!pass2 && !pass2.includes('REMEMBER: preferred-shell'))

    // 3 — the next turn carries the notice that background work changed memory.
    const t3 = await prompt('Any update on that?')
    const t3main = t3().filter((r) => (r.body.tools ?? []).some((t) => t.name === 'memory_write') && !userTexts(r).some((t) => t.includes('memory extraction helper')))
    const notice = t3main.some((r) => userTexts(r).some((t) => t.includes('Background memory extraction updated your memory folder') && t.includes('extracted-note.md')))
    check('3: the main agent was told that background extraction changed its memory', notice)
    let pass3
    for (let i = 0; i < 60 && !pass3; i++) {
      pass3 = requests().map(reviewOf).find((rv) => rv?.includes('Any update on that?'))
      if (!pass3) await sleep(500)
    }
    check('3: the next pass reviewed only the messages since the previous pass', !!pass3 && !pass3.includes('Today I am refactoring') && !pass3.includes('REMEMBER: preferred-shell'))

    // 5 — a spawned subagent sees the memory index, but gets no memory instructions or tools.
    await prompt('SPAWN: SUBAGENT TASK please reply OK')
    let sub
    for (let i = 0; i < 60 && !sub; i++) {
      sub = requests().find((r) => userTexts(r).some((t) => t.startsWith('SUBAGENT TASK')))
      if (!sub) await sleep(500)
    }
    const subText = sub ? userTexts(sub).join('\n') : ''
    const subSystem = !sub ? '' : typeof sub.body.system === 'string' ? sub.body.system : (sub.body.system ?? []).map((b) => b.text ?? '').join('\n')
    check('5: a spawned subagent received the memory index', subText.includes('persistent memory index') && subText.includes('(preferred-shell.md)'), sub ? '' : 'no subagent request seen')
    check('5: the subagent got no memory instructions or memory tools', !!sub && !subSystem.includes('# Persistent memory') && !(sub.body.tools ?? []).some((t) => t.name === 'memory_write'))

    await sdk.stop()

    // 4 — resume after MEMORY.md changed on disk: the resumed session gets the current index.
    appendFileSync(path.join(memoryDir, 'MEMORY.md'), '- [Resume marker](resume-marker.md) — added while the session was closed\n')
    sdk = startSdk()
    await sdk.request('initialize', { cwd: workspace, provider: 'deepseek-official', model: 'deepseek-flash' })
    await sdk.request('session/resume', { sessionId })
    const t4 = await prompt('Hello again.')
    const t4req = t4().find((r) => (r.body.tools ?? []).some((t) => t.name === 'memory_write'))
    const indexes = t4req ? userTexts(t4req).filter((t) => t.includes('persistent memory index')) : []
    const all = t4req ? userTexts(t4req).join('\n') : ''
    const copies = all.split('(persistent memory index').length - 1
    const lastCopy = all.slice(all.lastIndexOf('(persistent memory index'))
    const firstCopy = all.slice(all.indexOf('(persistent memory index'), all.indexOf('</system-reminder>', all.indexOf('(persistent memory index')))
    check('4: the resumed session received a refreshed index with the new line', lastCopy.includes('Resume marker'), `${copies} index cop${copies === 1 ? 'y' : 'ies'} in history`)
    check('4: the earlier index stays in history unchanged (append-only, cache-friendly)', copies >= 2 && firstCopy.includes('Editor theme') && !firstCopy.includes('Resume marker'))
    await sdk.stop()

    // 6 — extraction cadence. With everyNTurns: 2 the pass runs on every second eligible turn, and a turn
    // in which the agent saved memory itself does not restart the count (Claude Code counts the eligible
    // turns since the last pass): ordinary turn (1st, skipped), agent saves memory (skipped, count stays),
    // ordinary turn (2nd, extracted).
    const cadenceWorkspace = path.join(workRoot, 'workspace-cadence')
    mkdirSync(cadenceWorkspace, { recursive: true })
    writeFileSync(path.join(home, 'profiles', 'sdk', 'cordis.patch.yml'), ['- id: session-log-deepseek', '  config:', '    enabled: false', '- id: persistent-memory', '  config:', '    extraction:', '      everyNTurns: 2', ''].join('\n'))
    sdk = startSdk()
    await sdk.request('initialize', { cwd: cadenceWorkspace, provider: 'deepseek-official', model: 'deepseek-flash' })
    const cadenceSession = `session-${randomUUID()}`
    const cadencePrompt = async (text) => {
      const before = requests().length
      await sdk.request('session/prompt', { sessionId: cadenceSession, contentBlocks: [{ type: 'text', text }] })
      await sdk.request('session/wait', { sessionId: cadenceSession }, 180000)
      await sleep(3000)
      return requests().slice(before)
    }
    const extractionSeen = (reqs) => reqs.some((r) => userTexts(r).some((t) => t.includes('memory extraction helper')))
    const c1 = await cadencePrompt('Hello there, how are you today?')
    check('6: the first eligible turn is skipped (everyNTurns: 2)', !extractionSeen(c1))
    const c2 = await cadencePrompt('REMEMBER: cadence-note | A cadence note | The user wants cadence tests.')
    check('6: no extraction after a turn in which the agent saved memory itself', !extractionSeen(c2))
    await cadencePrompt('Tell me something about the weather.')
    let cadenceRan = false
    for (let i = 0; i < 40 && !cadenceRan; i++) { cadenceRan = requests().map(reviewOf).some((rv) => rv?.includes('about the weather')); if (!cadenceRan) await sleep(500) }
    check('6: the turn in which the agent saved memory did not restart the count, so the next eligible turn is extracted', cadenceRan)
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
