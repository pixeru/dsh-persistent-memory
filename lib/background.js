// Recall, background extraction and consolidation.
//
//  - recall (mode "recall"): for each user message, a side request to the session's
//    model picks up to 5 memory files from the manifest; their contents are injected
//    right after the message as a durable context message.
//  - extraction: when a turn ends, a background agent forked from the conversation
//    saves whatever is worth keeping (every N turns, skipped when the agent already
//    wrote memory during the turn or the user wrote fewer than 3 words).
//  - consolidation: when enough time and sessions have passed since the last run, a
//    background agent merges, corrects and prunes the memory folder under a lock.
//
// Background agents get the memory tools plus read/glob/grep and nothing else.

import { randomUUID } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

import { dshHome } from './paths.js'
import { scanMemoryFiles, formatManifest } from './scan.js'
import { sanitizeForContext, stripHtmlComments } from './text.js'
import { SELECTOR_SYSTEM, selectorManifestMessage, selectorQueryMessage, recallMessage, extractionPrompt, consolidationPrompt, memoryUpdatedNotice } from './prompts.js'
import { acquireLock, rollbackLock, lastConsolidatedAt } from './lock.js'

const READ_TOOLS = new Set(['read', 'glob', 'grep'])
const MEMORY_TOOLS = new Set(['memory_list', 'memory_read', 'memory_write', 'memory_edit', 'memory_delete'])
const WRITE_MEMORY_TOOLS = new Set(['memory_write', 'memory_edit', 'memory_delete'])
const RECALL_FILE_LINES = 200
const RECALL_FILE_BYTES = 4096
const SCAN_THROTTLE_MS = 10 * 60 * 1000
const MIN_PROSE_WORDS = 3
const TRANSCRIPT_MESSAGES = 40
const TRANSCRIPT_CHARS = 40000

function textOf(message) {
  return (message?.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
}

/** DeepSeek Harness's own session-folder name for a project directory. */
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

function routeFor(ctx, agent) {
  const logged = agent?.session?.requestHeader?.()?.config
  if (logged?.provider && logged?.model) return { provider: logged.provider, model: logged.model, reasoningEffort: logged.reasoningEffort }
  const o = agent?.options
  if (o?.provider && o?.model) return { provider: o.provider, model: o.model, reasoningEffort: o.reasoningEffort }
  const d = ctx.get('agentDefaultModel')?.currentSelection?.()
  if (d?.provider && d?.model) return d
  return undefined
}

async function readBounded(file) {
  const handle = await fsp.open(file, 'r')
  try {
    const buf = Buffer.alloc(RECALL_FILE_BYTES + 1)
    const { bytesRead } = await handle.read(buf, 0, RECALL_FILE_BYTES + 1, 0)
    let text = buf.subarray(0, Math.min(bytesRead, RECALL_FILE_BYTES)).toString('utf8')
    let truncated = bytesRead > RECALL_FILE_BYTES
    const lines = text.split('\n')
    if (lines.length > RECALL_FILE_LINES) {
      text = lines.slice(0, RECALL_FILE_LINES).join('\n')
      truncated = true
    }
    return { text: text.replace(/�+$/u, ''), truncated }
  } finally {
    await handle.close()
  }
}

export function createBackgroundWorkers({ ctx, config, KIND, memoryDirFor, isSubagent, stateFor, toolDefinitions, ops, warn, info = () => {} }) {
  const backgroundAgents = new WeakSet()
  const perSession = new WeakMap()
  const recallPending = new Map()
  const sessionState = (session) => {
    let s = perSession.get(session)
    if (!s) perSession.set(session, (s = { turnsSinceExtraction: 0, extracting: false, wroteMemoryThisTurn: false, lastScanAt: 0, consolidating: false, surfaced: new Set() }))
    return s
  }
  const recallConfig = { maxMemories: 5, timeoutMs: 15000, sessionBudgetChars: 61440, ...(config.recall ?? {}) }
  const extractionConfig = { enabled: true, everyNTurns: 1, maxTurns: 5, ...(config.extraction ?? {}) }
  const consolidationConfig = { enabled: true, minHours: 24, minSessions: 5, maxTurns: 50, ...(config.consolidation ?? {}) }

  // Track memory writes by the main agent during the current turn.
  ctx.on('tools/result', (exec, result) => {
    try {
      const agent = exec?.agent
      if (!agent || backgroundAgents.has(agent) || result?.isError) return
      if (WRITE_MEMORY_TOOLS.has(exec.name)) sessionState(agent.session).wroteMemoryThisTurn = true
    } catch {}
  })

  // ── side request ─────────────────────────────────────────────────────────
  async function sideQuery(agent, { system, prompt, maxTokens = 1024, timeoutMs, signal }) {
    const route = recallConfig.provider && recallConfig.model ? { provider: recallConfig.provider, model: recallConfig.model } : routeFor(ctx, agent)
    if (!route) throw new Error('no model route for the memory side request')
    const deadline = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])])
    const call = await ctx.llm.prepareCall({ provider: route.provider, model: route.model, maxTokens }, deadline, (controls, model) => {
      const least = model?.reasoning?.efforts?.[0]?.id
      return least === undefined ? controls : { ...controls, reasoningEffort: least }
    })
    const options = { ...call.config, system, messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }], signal: deadline }
    let text = ''
    let finish
    for await (const chunk of call.stream(options)) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason
    }
    if (!finish || finish.kind === 'error' || finish.kind === 'aborted') throw new Error(finish?.failure?.message ?? 'side request did not finish')
    return text
  }

  // ── recall ───────────────────────────────────────────────────────────────
  function recalledSoFar(agent, batch) {
    const files = new Set(sessionState(agent.session).surfaced)
    let chars = 0
    const scan = (m) => {
      if (m?.source?.kind === KIND && m.source.form === 'recall') {
        chars += textOf(m).length
        for (const f of m.source.files ?? []) files.add(f)
      }
    }
    try { for (const m of agent.session.deriveMessages()) scan(m) } catch {}
    for (const m of batch) scan(m)
    return { files, chars }
  }

  async function selectFor(agent, query, signal) {
    const dir = memoryDirFor(agent.session)
    const files = await scanMemoryFiles(dir)
    if (files.length === 0) return { dir, chosen: [] }
    const known = new Map(files.map((f) => [f.rel, f]))
    const { files: already } = recalledSoFar(agent, [])
    const manifest = formatManifest(files)
    const alreadyLine = already.size > 0 ? `\n\nAlready returned for earlier messages (do not choose again): ${[...already].join(', ')}` : ''
    const prompt = `${selectorManifestMessage(manifest)}${alreadyLine}\n\n${selectorQueryMessage(query)}`
    const raw = await sideQuery(agent, { system: SELECTOR_SYSTEM, prompt, maxTokens: 512, timeoutMs: recallConfig.timeoutMs, signal })
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    let picked = []
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(raw.slice(start, end + 1))
        picked = Array.isArray(parsed?.selected_memories) ? parsed.selected_memories : []
      } catch {}
    }
    const chosen = picked
      .map((p) => String(p).replace(/^\[\w+\]\s*/, '').trim())
      .filter((p) => known.has(p) && !already.has(p))
      .slice(0, recallConfig.maxMemories)
      .map((p) => known.get(p))
    return { dir, chosen }
  }

  function startRecall(agent, message) {
    if (recallPending.has(message.id)) return recallPending.get(message.id)
    const query = textOf(message).trim()
    const promise = (query.split(/\s+/).filter(Boolean).length < 2 && !/[぀-ヿ㐀-鿿가-힯]/u.test(query))
      ? Promise.resolve({ chosen: [] })
      : selectFor(agent, query.slice(0, 8000)).catch((error) => {
        warn('memory recall failed: %s', error?.message ?? error)
        return { chosen: [] }
      })
    recallPending.set(message.id, promise)
    setTimeout(() => recallPending.delete(message.id), 10 * 60 * 1000).unref?.()
    return promise
  }

  if ((config.mode ?? 'index') === 'recall') {
    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      try {
        if (!agent || isSubagent(agent) || backgroundAgents.has(agent)) return
        if (message?.source?.kind !== 'user' || !stateFor(agent.session).on) return
        startRecall(agent, message)
      } catch {}
    })
  }

  async function recallInto(agent, messages, signal) {
    if ((config.mode ?? 'index') !== 'recall') return messages
    let out = messages
    for (const message of messages) {
      if (message?.source?.kind !== 'user') continue
      const { chars } = recalledSoFar(agent, out)
      if (chars >= recallConfig.sessionBudgetChars) break
      const pending = startRecall(agent, message)
      const result = await Promise.race([pending, new Promise((resolve) => {
        const onAbort = () => resolve({ chosen: [] })
        signal?.addEventListener?.('abort', onAbort, { once: true })
      })])
      if (!result?.chosen?.length) continue
      const memories = []
      for (const f of result.chosen) {
        try {
          const { text, truncated } = await readBounded(f.abs)
          const ageDays = Math.floor((Date.now() - f.mtimeMs) / 86400000)
          memories.push({ path: f.abs, content: sanitizeForContext(stripHtmlComments(text)).trim(), truncated, ageDays })
        } catch {}
      }
      if (memories.length === 0) continue
      const state = sessionState(agent.session)
      for (const f of result.chosen) state.surfaced.add(f.rel)
      const recall = createUserMessage({
        content: [{ type: 'text', text: recallMessage(memories) }],
        source: { kind: KIND, form: 'recall', files: result.chosen.map((f) => f.rel) },
      })
      const at = out.indexOf(message) + 1
      out = out.toSpliced(at, 0, recall)
    }
    return out
  }

  // ── background agents ────────────────────────────────────────────────────
  async function runMemoryAgent({ parent, memoryDir, prompt, maxTurns, timeoutMs }) {
    await fsp.mkdir(memoryDir, { recursive: true })
    const route = routeFor(ctx, parent)
    if (!route) throw new Error('no model route for the background memory agent')
    const written = new Set()
    const handle = await ctx.agents.create({
      sessionId: `session-${randomUUID()}`,
      parentAgent: parent,
      meta: {
        cwd: memoryDir,
        parentSession: parent.id,
        delegationDepth: (parent.session.header.delegationDepth ?? 0) + 1,
        origin: 'subagent',
        isSeeded: false,
      },
      agentOptions: { provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}) },
      setup: async (agentCtx, child) => {
        backgroundAgents.add(child)
        try {
          await agentCtx.get('agentPresets')?.mount?.(agentCtx)
        } catch (error) {
          warn('memory agent could not compose a preset: %s', error?.message ?? error)
        }
        for (const tool of toolDefinitions(child, () => memoryDir)) agentCtx.tools.register(tool)
        try {
          child.session.append('sandbox/mode', { mode: 'workspace-write' })
          child.session.append('approval/policy', { policy: 'never' })
          child.session.append('plan/mode', { active: false })
        } catch {}
        agentCtx.tools.guard((exec) => {
          if (READ_TOOLS.has(exec.name) || MEMORY_TOOLS.has(exec.name) || exec.name === 'run_code') return undefined
          return `tool "${exec.name}" is not available to the background memory agent`
        })
        agentCtx.on('agent/pre-step', async (payload, next) => (payload.step > maxTurns ? { kind: 'reject' } : next()))
        agentCtx.on('tools/result', (exec, result) => {
          if (!result?.isError && WRITE_MEMORY_TOOLS.has(exec.name) && typeof exec.arguments?.file_path === 'string') written.add(exec.arguments.file_path)
        })
      },
    })
    const timer = setTimeout(() => {
      try { handle.agent.cancel({ kind: 'hook', reason: 'background memory agent timed out' }) } catch {}
    }, timeoutMs)
    try {
      handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: KIND, form: 'task' } }))
      await handle.agent.whenIdle()
      const own = handle.agent.session.ownEvents?.() ?? []
      const end = own.findLast((e) => e?.type === 'turn/end')?.data?.reason?.kind
      return { stop: end, written: [...written] }
    } finally {
      clearTimeout(timer)
      await handle.dispose().catch(() => {})
    }
  }

  function inPlanMode(session) {
    try {
      for (let seq = session.seq - 1, n = 0; seq >= 0 && n < 5000; seq--, n++) {
        const e = session.eventAt(seq)
        if (e?.type === 'plan/mode') return e.data?.active === true
      }
    } catch {}
    return false
  }

  function turnHadProse(session) {
    try {
      for (let seq = session.seq - 1, n = 0; seq >= 0 && n < 20000; seq--, n++) {
        const e = session.eventAt(seq)
        if (e?.type === 'turn/start') break
        if (e?.type === 'user/message' && e.data?.source?.kind === 'user' && textOf(e.data).trim().split(/\s+/).filter(Boolean).length >= MIN_PROSE_WORDS) return true
      }
    } catch {}
    return false
  }

  /**
   * The recent conversation as plain text for the extraction helper: the user's own
   * messages, the assistant's text and tool calls, and short tool results. Context
   * injected by plugins (this one included) is left out. Bounded from the end.
   */
  function recentTranscript(session, { maxMessages = TRANSCRIPT_MESSAGES, maxChars = TRANSCRIPT_CHARS } = {}) {
    let messages = []
    try { messages = session.deriveMessages() } catch {}
    const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s)
    const lines = []
    for (const m of messages) {
      const blocks = Array.isArray(m?.content) ? m.content : []
      if (m.role === 'user') {
        if (m.source?.kind !== 'user') continue
        const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim()
        if (text) lines.push(`User: ${clip(text, 4000)}`)
      } else if (m.role === 'assistant') {
        const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim()
        const calls = blocks.filter((b) => b.type === 'tool-call').map((b) => `[called ${b.name}(${clip(String(b.arguments ?? ''), 300)})]`)
        const out = [text && clip(text, 4000), ...calls].filter(Boolean).join('\n')
        if (out) lines.push(`Assistant: ${out}`)
      } else if (m.role === 'tool') {
        const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim()
        if (text) lines.push(`Tool result${m.isError ? ' (error)' : ''}: ${clip(text, 500)}`)
      }
    }
    const recent = lines.slice(-maxMessages)
    let total = 0
    const kept = []
    for (let i = recent.length - 1; i >= 0; i--) {
      total += recent[i].length + 1
      if (total > maxChars && kept.length > 0) break
      kept.unshift(recent[i])
    }
    return { text: sanitizeForContext(kept.join('\n\n')), count: kept.length }
  }

  async function notifyParent(parent, source, files, memoryDir) {
    if (files.length === 0) return
    try {
      parent.inject(createUserMessage({
        content: [{ type: 'text', text: memoryUpdatedNotice({ source, files, memoryDir }) }],
        source: { kind: KIND, form: 'notice', summary: `${source} updated memory` },
      }))
    } catch (error) {
      warn('could not tell the agent about updated memory: %s', error?.message ?? error)
    }
  }

  async function extract(parent, { force = false, notify = true } = {}) {
    const session = parent.session
    const state = sessionState(session)
    if (state.extracting) return { kind: 'error', text: 'A background extraction is already running for this session.' }
    if (!force) {
      if (!extractionConfig.enabled) return { skipped: 'disabled' }
      const wrote = state.wroteMemoryThisTurn
      state.wroteMemoryThisTurn = false
      if (wrote) { state.turnsSinceExtraction = 0; return { skipped: 'agent-wrote-memory' } }
      if (!turnHadProse(session)) return { skipped: 'no-prose' }
      state.turnsSinceExtraction += 1
      if (state.turnsSinceExtraction < extractionConfig.everyNTurns) return { skipped: 'cadence' }
    }
    if (inPlanMode(session)) return { kind: 'error', text: 'Plan mode is active; extraction is skipped.' }
    state.turnsSinceExtraction = 0
    state.extracting = true
    const memoryDir = memoryDirFor(session)
    try {
      const manifest = formatManifest(await scanMemoryFiles(memoryDir))
      const transcript = recentTranscript(session)
      if (transcript.count === 0) return { skipped: 'empty-conversation' }
      const prompt = extractionPrompt({ memoryDir, manifest, lookback: transcript.count, maxTurns: extractionConfig.maxTurns, transcript: transcript.text })
      const result = await ctx.agents.withoutInitiator(() => runMemoryAgent({ parent, memoryDir, prompt, maxTurns: extractionConfig.maxTurns, timeoutMs: 5 * 60 * 1000 }))
      if (notify) await notifyParent(parent, 'extraction', result.written, memoryDir)
      return { kind: 'success', text: result.written.length ? `Background extraction saved: ${result.written.join(', ')}` : 'Background extraction found nothing to save.' }
    } finally {
      state.extracting = false
    }
  }

  async function sessionsSince(cwd, since, excludeId) {
    const root = path.join(dshHome(), 'sessions', dshProjectKey(cwd))
    let entries = []
    try { entries = await fsp.readdir(root, { withFileTypes: true }) } catch { return [] }
    const ids = []
    for (const e of entries) {
      if (!e.isDirectory() || !e.name.startsWith('session-')) continue
      const id = e.name
      if (id === excludeId) continue
      try {
        const stat = await fsp.stat(path.join(root, id))
        let newest = stat.mtimeMs
        for (const f of await fsp.readdir(path.join(root, id))) {
          try { newest = Math.max(newest, (await fsp.stat(path.join(root, id, f))).mtimeMs) } catch {}
        }
        if (newest > since) ids.push(id)
      } catch {}
    }
    return ids
  }

  async function consolidate(parent, { force = false, notify = true } = {}) {
    const session = parent.session
    const state = sessionState(session)
    if (state.consolidating) return { kind: 'error', text: 'A consolidation is already running.' }
    if (!force && !consolidationConfig.enabled) return { skipped: 'disabled' }
    const memoryDir = memoryDirFor(session)
    const last = await lastConsolidatedAt(memoryDir)
    const cwd = session.header?.cwd ?? process.cwd()
    let sessionIds = []
    if (!force) {
      if ((Date.now() - last) / 3600000 < consolidationConfig.minHours) return { skipped: 'too-soon' }
      if (Date.now() - state.lastScanAt < SCAN_THROTTLE_MS) return { skipped: 'scan-throttle' }
      state.lastScanAt = Date.now()
      sessionIds = await sessionsSince(cwd, last, session.id)
      if (sessionIds.length < consolidationConfig.minSessions) return { skipped: 'sessions' }
    } else {
      sessionIds = await sessionsSince(cwd, last, session.id)
    }
    const prior = await acquireLock(memoryDir)
    if (prior === null) return { kind: 'error', text: 'Another process is consolidating this memory folder.' }
    state.consolidating = true
    try {
      const prompt = consolidationPrompt({ memoryDir, sessionsDir: path.join(dshHome(), 'sessions', dshProjectKey(cwd)), sessionIds: sessionIds.slice(0, 50) })
      const result = await ctx.agents.withoutInitiator(() => runMemoryAgent({ parent, memoryDir, prompt, maxTurns: consolidationConfig.maxTurns, timeoutMs: 20 * 60 * 1000 }))
      if (result.stop !== 'completed') {
        await rollbackLock(memoryDir, prior)
        return { kind: 'error', text: `Consolidation stopped early (${result.stop ?? 'unknown'}); it will be retried later.` }
      }
      if (notify) await notifyParent(parent, 'consolidation', result.written, memoryDir)
      return { kind: 'success', text: result.written.length ? `Consolidation updated: ${result.written.join(', ')}` : 'Consolidation made no changes.' }
    } catch (error) {
      await rollbackLock(memoryDir, prior)
      throw error
    } finally {
      state.consolidating = false
    }
  }

  // The host stopping (quitting the app, ending an SDK runtime) is not a failure.
  const report = (what) => (error) => {
    const message = error?.message ?? String(error)
    if (/agent loop is not active|lifecycle disposed|inactive context/.test(message)) info('%s skipped: the host is shutting down', what)
    else warn('%s failed: %s', what, message)
  }

  async function afterTurn(agent, turnEnd, { notify = true } = {}) {
    try {
      if (turnEnd?.reason?.kind !== 'completed') return
      if (!stateFor(agent.session).on) return
      await extract(agent, { notify }).catch(report('extraction'))
      await consolidate(agent, { notify }).catch(report('consolidation'))
    } catch (error) {
      warn('background memory work failed: %s', error?.message ?? error)
    }
  }

  return {
    isBackgroundAgent: (agent) => backgroundAgents.has(agent),
    recallInto,
    afterTurn,
    runExtractionNow: async (agent) => {
      try {
        const r = await extract(agent, { force: true })
        return r.kind ? r : { kind: 'success', text: 'Extraction skipped.' }
      } catch (error) {
        return { kind: 'error', text: `Extraction failed: ${error?.message ?? error}` }
      }
    },
    runConsolidationNow: async (agent) => {
      try {
        const r = await consolidate(agent, { force: true })
        return r.kind ? r : { kind: 'success', text: 'Consolidation skipped.' }
      } catch (error) {
        return { kind: 'error', text: `Consolidation failed: ${error?.message ?? error}` }
      }
    },
  }
}
