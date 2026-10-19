// End-to-end test of DSH Persistent Memory inside a real headless DeepSeek Harness.
//
// Everything runs in a throwaway DSH home: the plugin is installed into that home's
// `headless` profile with DSH's own `dsh plugin ... add link:<this folder>`, and the
// DeepSeek API is replaced by test/e2e/mock-deepseek.mjs, so no credentials are used,
// nothing leaves the machine, and the user's real DSH profile is never touched.
//
// Usage: node test/e2e/run-e2e.mjs [workRoot]
// Env:   DSH_APP_DIR (default: %LOCALAPPDATA%\Programs\DeepSeek Harness)

import { spawn } from 'node:child_process'
import { mkdirSync, existsSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveMemoryDir } from '../../lib/paths.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..', '..')
const appDir = process.env.DSH_APP_DIR ?? path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness')
const exe = path.join(appDir, 'DeepSeek Harness.exe')
const cli = path.join(appDir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
const workRoot = path.resolve(process.argv[2] ?? path.join(tmpdir(), `dsh-pm-e2e-${Date.now()}`))
const home = path.join(workRoot, 'home')
const workspace = path.join(workRoot, 'workspace')
const mockLog = path.join(workRoot, 'mock-requests.jsonl')
const port = 18700 + Math.floor(Math.random() * 200)

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}\n`)
}

function baseEnv(extra = {}) {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (/^(DEEPSEEK_|DSH_)/i.test(k)) delete env[k]
  return {
    ...env,
    ELECTRON_RUN_AS_NODE: '1',
    DSH_HOME: home,
    DEEPSEEK_API_KEY: 'sk-mock-not-a-real-key',
    DEEPSEEK_BASE_URL: `http://127.0.0.1:${port}/anthropic`,
    DSH_TELEMETRY_DISABLED: '1',
    DSH_PERSISTENT_MEMORY_STDERR: '1',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    ...extra,
  }
}

function run(args, { input, cwd = workspace, env = {}, timeoutMs = 240000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(exe, ['--expose-internals', cli, ...args], { cwd, env: baseEnv(env), windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

function requests() {
  if (!existsSync(mockLog)) return []
  if (statSync(mockLog).size > 200 * 1024 * 1024) throw new Error(`mock request log exceeded 200 MB — a turn is looping (${mockLog})`)
  return readFileSync(mockLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
}
const textOf = (content) => (typeof content === 'string' ? content : (content ?? []).map((b) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? textOf(b.content) : '')).join('\n'))
const systemOf = (req) => (typeof req.body.system === 'string' ? req.body.system : textOf(req.body.system))
const userTexts = (req) => (req.body.messages ?? []).filter((m) => m.role === 'user').map((m) => textOf(m.content))
const toolNames = (req) => (req.body.tools ?? []).map((t) => t.name)

/** `null` keeps the bundle's own defaults (no override row at all). */
function setPluginConfig(config) {
  const patch = ['- id: session-log-deepseek', '  config:', '    enabled: false']
  if (config !== null) patch.push('- id: persistent-memory', `  config: ${JSON.stringify(config)}`)
  writeFileSync(path.join(home, 'profiles', 'headless', 'cordis.patch.yml'), `${patch.join('\n')}\n`)
}
const OFF = { extraction: { enabled: false }, consolidation: { enabled: false } }
const extractionRequests = (reqs) => reqs.filter((r) => userTexts(r).some((t) => t.includes('memory extraction helper')))

async function task(text, opts) {
  const before = requests().length
  const r = await run(['--profile', 'headless', '--json', '-'], { input: text, ...opts })
  return { ...r, newRequests: requests().slice(before) }
}

async function main() {
  // cli.js lives inside app.asar, which only the Electron runtime can read; check the archive itself.
  for (const p of [exe, path.join(appDir, 'resources', 'app.asar')]) if (!existsSync(p)) throw new Error(`DeepSeek Harness not found: ${p}`)
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  process.stdout.write(`work root: ${workRoot}\n`)

  const mock = spawn(process.execPath, [path.join(here, 'mock-deepseek.mjs'), String(port), mockLog], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
  await new Promise((resolve) => mock.stderr.once('data', resolve))

  try {
    const install = await run(['plugin', '--profile', 'headless', 'add', `link:${pluginDir}`], { cwd: workRoot })
    check('plugin installs into an isolated headless profile', install.code === 0, install.code === 0 ? '' : (install.stderr || install.stdout).slice(-800))
    const profilePkg = JSON.parse(readFileSync(path.join(home, 'profiles', 'headless', 'package.json'), 'utf8'))
    check('bundle is selected in the profile', profilePkg.dsh?.profile?.bundles?.includes('dsh-persistent-memory'), JSON.stringify(profilePkg.dsh?.profile?.bundles))

    const memoryDir = resolveMemoryDir({ cwd: workspace, env: { DSH_HOME: home } }).dir

    // A — default settings. The agent saves a memory through memory_write and indexes it;
    //     the automatic extractor stands down because the agent already saved memory.
    setPluginConfig(null)
    const a = await task('REMEMBER: favorite-color | The user\'s favorite color | The user\'s favorite color is teal.')
    check('A: headless turn completes', a.code === 0, a.code === 0 ? '' : a.stderr.slice(-1500))
    const first = a.newRequests.find((r) => r.path.endsWith('/messages'))
    check('A: memory instructions are in the system prompt', !!first && systemOf(first).includes('# Persistent memory') && systemOf(first).includes(memoryDir.replace(/[\\/]$/, '')), first ? '' : 'no model request seen')
    check('A: memory tools are offered to the model', !!first && ['memory_list', 'memory_read', 'memory_write', 'memory_edit', 'memory_delete'].every((t) => toolNames(first).includes(t)), first ? toolNames(first).join(', ') : '')
    const topic = path.join(memoryDir, 'favorite-color.md')
    const saved = existsSync(topic) ? readFileSync(topic, 'utf8') : ''
    check('A: the memory file was written by memory_write', saved.includes('The user\'s favorite color is teal.'), topic)
    check('A: the CLI-side stamp added node_type, originSessionId and modified', /metadata:\n {2}node_type: memory\n {2}type: user\n {2}originSessionId: \S+\n {2}modified: \d{4}-\d\d-\d\dT/.test(saved), saved.split('\n').slice(0, 9).join(' | '))
    check('A: MEMORY.md was created with the pointer line', existsSync(path.join(memoryDir, 'MEMORY.md')) && readFileSync(path.join(memoryDir, 'MEMORY.md'), 'utf8').includes('(favorite-color.md)'))
    check('A: the automatic extractor stood down because the agent saved memory itself', extractionRequests(a.newRequests).length === 0)

    // B — default settings, a new session: the index is loaded, and with no request from
    //     the user a background agent saves a memory automatically when the turn ends.
    const b = await task('What do you remember about me?')
    check('B: headless turn completes', b.code === 0, b.code === 0 ? '' : b.stderr.slice(-1500))
    const bReq = b.newRequests.find((r) => r.path.endsWith('/messages'))
    // The DeepSeek adapter merges consecutive user messages into one wire message,
    // so the prompt and the injected index arrive as one text; check order within it.
    const merged = bReq ? userTexts(bReq).find((t) => t.includes('persistent memory index')) : undefined
    const indexAt = merged ? merged.indexOf('<system-reminder>\nThe user\'s persistent memory for this project') : -1
    const indexBlock = indexAt >= 0 ? merged.slice(indexAt) : ''
    check('B: MEMORY.md is injected as a <system-reminder> context message, framed like the workspace instructions', indexBlock.includes('Treat it like the workspace instructions') && indexBlock.includes('Contents of') && indexBlock.includes('(favorite-color.md)'), merged ? merged.slice(Math.max(0, indexAt), indexAt + 200).replace(/\n/g, ' ⏎ ') : 'not found')
    check('B: the index follows the user prompt in history', indexAt > 0 && merged.indexOf('What do you remember') >= 0 && merged.indexOf('What do you remember') < indexAt)
    const extractReq = extractionRequests(b.newRequests)[0]
    check('B: with default settings a background extractor started automatically', !!extractReq)
    check('B: the extractor saw the memory manifest', !!extractReq && userTexts(extractReq).some((t) => t.includes('favorite-color.md')))
    check('B: the extractor saw the turn it extracts from', !!extractReq && userTexts(extractReq).some((t) => t.includes('User: What do you remember about me?')))
    check('B: plugin-injected context (the memory index) is left out of the excerpt', !!extractReq && !userTexts(extractReq).some((t) => t.includes('messages to review (oldest first)') && t.split('messages to review (oldest first)')[1].includes('persistent memory index')))
    check('B: a memory was saved automatically, without being asked', existsSync(path.join(memoryDir, 'extracted-note.md')))

    // C — cadence: with everyNTurns 2 the first eligible turn of a session is skipped.
    setPluginConfig({ extraction: { enabled: true, everyNTurns: 2 }, consolidation: { enabled: false } })
    const c = await task('Please note that I am testing the cadence setting today.')
    check('C: headless turn completes', c.code === 0, c.code === 0 ? '' : c.stderr.slice(-1500))
    check('C: everyNTurns is honoured (first eligible turn skipped)', extractionRequests(c.newRequests).length === 0)

    // D — recall mode: no index; a side request selects files; their content is injected.
    setPluginConfig({ mode: 'recall', ...OFF })
    const d = await task('Which color should I use for the new theme?')
    check('D: headless turn completes', d.code === 0, d.code === 0 ? '' : d.stderr.slice(-1500))
    const selector = d.newRequests.find((r) => systemOf(r).startsWith('You choose which saved memory files'))
    check('D: a selection request listed the memory manifest', !!selector && textOf(selector.body.messages?.[0]?.content).includes('favorite-color.md'))
    const dMain = d.newRequests.find((r) => toolNames(r).includes('memory_write'))
    const recalled = dMain ? userTexts(dMain).find((t) => t.includes('Retrieved because it may be relevant')) : undefined
    check('D: the selected memory content was injected', !!recalled && recalled.includes('favorite color is teal'), recalled ? recalled.slice(0, 160).replace(/\n/g, ' ⏎ ') : 'not found')
    check('D: the index is not injected in recall mode', !!dMain && !userTexts(dMain).some((t) => t.includes('persistent memory index')))

    // F — consolidation under the lock, with the time/session gates opened for the test.
    setPluginConfig({ extraction: { enabled: false }, consolidation: { enabled: true, minHours: 0, minSessions: 0, maxTurns: 10 } })
    const startedAt = Date.now()
    const f = await task('Thanks, that is all for now today.')
    check('F: headless turn completes', f.code === 0, f.code === 0 ? '' : f.stderr.slice(-1500))
    const dreamReq = f.newRequests.find((r) => userTexts(r).some((t) => t.includes('# Memory consolidation')))
    check('F: a consolidation agent was started with the consolidation brief', !!dreamReq)
    check('F: the consolidation agent is offered the memory tools', !!dreamReq && toolNames(dreamReq).includes('memory_write'))
    const denied = f.newRequests.some((r) => (r.body.messages ?? []).some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result' && textOf(b.content).includes('tool "write" is not available to the background memory agent'))))
    check('F: the background agent\'s guard denied a workspace write', denied)
    check('F: the denied write left no file behind', !existsSync(path.join(workspace, 'guard-test.md')) && !existsSync(path.join(memoryDir, 'guard-test.md')))
    const lock = path.join(memoryDir, '.consolidate-lock')
    check('F: the consolidation lock records this run', existsSync(lock) && statSync(lock).mtimeMs >= startedAt - 1000 && readFileSync(lock, 'utf8').trim() !== '')
    const index = existsSync(path.join(memoryDir, 'MEMORY.md')) ? readFileSync(path.join(memoryDir, 'MEMORY.md'), 'utf8') : ''
    check('F: MEMORY.md was rewritten after a read (read-before-overwrite honoured)', index.includes('(consolidated)'), index.split('\n').slice(0, 3).join(' | '))

    // E — DSH_DISABLE_PERSISTENT_MEMORY=1 turns everything off for one launch, including
    //     the automatic writers (defaults otherwise).
    setPluginConfig(null)
    const e = await task('Hello there, this is a quick check.', { env: { DSH_DISABLE_PERSISTENT_MEMORY: '1' } })
    check('E: headless turn completes', e.code === 0, e.code === 0 ? '' : e.stderr.slice(-1500))
    const eReq = e.newRequests.find((r) => r.path.endsWith('/messages'))
    check('E: no memory section, tools or index when disabled', !!eReq && !systemOf(eReq).includes('# Persistent memory') && !toolNames(eReq).includes('memory_write') && !userTexts(eReq).some((t) => t.includes('persistent memory index')))
    check('E: no automatic extraction when disabled', extractionRequests(e.newRequests).length === 0)
  } finally {
    mock.kill()
  }

  const failed = results.filter((r) => !r.ok)
  process.stdout.write(`\n${results.length - failed.length}/${results.length} checks passed. Work root kept at ${workRoot}\n`)
  const logFile = path.join(home, 'logs', 'persistent-memory.log')
  if (existsSync(logFile)) process.stdout.write(`plugin log:\n${readFileSync(logFile, 'utf8').split('\n').slice(-15).join('\n')}\n`)
  process.exitCode = failed.length ? 1 : 0
}

main().catch((error) => {
  process.stdout.write(`ERROR ${error?.stack ?? error}\n`)
  process.exitCode = 2
})
