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

import { dshHome, dshProjectKey, relativeToMemory, isIndexPath } from './paths.js'
import { scanMemoryFiles, formatManifest } from './scan.js'
import { sanitizeForContext, stripHtmlComments } from './text.js'
import { SELECTOR_SYSTEM, selectorManifestMessage, selectorQueryMessage, recallMessage, extractionPrompt, consolidationPrompt, memoryUpdatedNotice } from './prompts.js'
import { acquireLock, rollbackLock, lastConsolidatedAt } from './lock.js'
import { keepBackgroundSessions, removeBackgroundSession, readSessionHeader } from './housekeeping.js'
import { liveValue } from './settings.js'

const READ_TOOLS = new Set(['read', 'glob', 'grep'])
const MEMORY_TOOLS = new Set(['memory_list', 'memory_read', 'memory_write', 'memory_edit', 'memory_delete'])
const WRITE_MEMORY_TOOLS = new Set(['memory_write', 'memory_edit', 'memory_delete'])
const RECALL_FILE_LINES = 200
const RECALL_FILE_BYTES = 4096
const SCAN_THROTTLE_MS = 10 * 60 * 1000
const MIN_PROSE_WORDS = 3
// Extraction: the new messages up to TRANSCRIPT_CHARS (newest kept), plus up to
// EARLIER_MESSAGES already-reviewed ones as context; a requested pass with nothing new
// looks at the last RECENT_MESSAGES.
const TRANSCRIPT_CHARS = 40000
const EARLIER_MESSAGES = 6
const EARLIER_CHARS = 6000
const RECENT_MESSAGES = 40

function textOf(message) {
  return (message?.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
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
    let truncated = bytesRead > RECALL_FILE_BYTES ? 'bytes' : false
    const lines = text.split('\n')
    if (lines.length > RECALL_FILE_LINES) {
      text = lines.slice(0, RECALL_FILE_LINES).join('\n')
      truncated = 'lines'
    }
    return { text: text.replace(/�+$/u, ''), truncated }
  } finally {
    await handle.close()
  }
}

export function createBackgroundWorkers({ ctx, config, KIND, memoryDirFor, isSubagent, stateFor, toolDefinitions, sessionSearchTool, ops, warn, info = () => {} }) {
  const backgroundAgents = new WeakSet()
  const perSession = new WeakMap()
  const recallPending = new Map()
  const sessionState = (session) => {
    let s = perSession.get(session)
    // cursor: the last message an extraction pass has dealt with. memoryWrites counts
    // the main agent's own memory writes; writesAtCursor is the count the cursor covers.
    if (!s) perSession.set(session, (s = { cursor: undefined, failures: 0, memoryWrites: 0, writesAtCursor: 0, turnsSinceExtraction: 0, extracting: false, trailing: false, lastScanAt: 0, consolidating: false }))
    return s
  }
  const recallConfig = { maxMemories: 5, timeoutMs: 15000, sessionBudgetChars: 61440, ...(config.recall ?? {}) }
  const extractionConfig = { enabled: true, everyNTurns: 1, maxTurns: 5, ...(config.extraction ?? {}) }
  const consolidationConfig = { minHours: 24, minSessions: 5, maxTurns: 50, ...(config.consolidation ?? {}) }
  // Live: the Memory consolidation switch in Settings changes it without a restart.
  const consolidationOn = () => liveValue(config.consolidation?.enabled) ?? true

  // Track memory writes by the main agent: the memory tools, or the workspace write and
  // edit tools when the sandbox lets them reach the memory folder.
  ctx.on('tools/result', (exec, result) => {
    try {
      const agent = exec?.agent
      if (!agent || backgroundAgents.has(agent) || result?.isError) return
      const wrote = WRITE_MEMORY_TOOLS.has(exec.name)
        || ((exec.name === 'write' || exec.name === 'edit') && typeof result?.value?.path === 'string' && relativeToMemory(result.value.path, memoryDirFor(agent.session)) !== undefined)
      if (wrote) sessionState(agent.session).memoryWrites += 1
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
  /**
   * Recall messages still in the conversation: the files they showed and their size.
   * Compaction removes them, which (like a reset of what was read) lets those files
   * be recalled again and restores the session budget.
   */
  function recalledSoFar(agent, batch) {
    const files = new Set()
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
    // Not again: files recalled earlier, and files the agent has already read itself.
    const { files: already } = recalledSoFar(agent, [])
    for (const f of files) if (ops?.hasRead?.(agent.session, f.abs)) already.add(f.rel)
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
          const ageDays = Math.max(0, Math.floor((Date.now() - f.mtimeMs) / 86400000))
          memories.push({ path: f.abs, content: sanitizeForContext(stripHtmlComments(text)).trim(), truncated, ageDays })
          // A memory shown in full counts as read, so the agent can edit it directly.
          if (!truncated) await ops?.noteObserved?.(agent.session, f.abs)
        } catch {}
      }
      if (memories.length === 0) continue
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
  async function runMemoryAgent({ parent, memoryDir, prompt, maxTurns, timeoutMs, extraTools = [] }) {
    const extraNames = new Set(extraTools.map((tool) => tool?.name).filter(Boolean))
    await fsp.mkdir(memoryDir, { recursive: true })
    const route = routeFor(ctx, parent)
    if (!route) throw new Error('no model route for the background memory agent')
    const written = new Set()
    const removed = new Set()
    const sessionId = `session-${randomUUID()}`
    const handle = await ctx.agents.create({
      sessionId,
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
        for (const tool of [...toolDefinitions(child, () => memoryDir, parent), ...extraTools]) agentCtx.tools.register(tool)
        try {
          child.session.append('sandbox/mode', { mode: 'workspace-write' })
          child.session.append('approval/policy', { policy: 'never' })
          child.session.append('plan/mode', { active: false })
        } catch {}
        agentCtx.tools.guard((exec) => {
          if (READ_TOOLS.has(exec.name) || MEMORY_TOOLS.has(exec.name) || extraNames.has(exec.name) || exec.name === 'run_code') return undefined
          return `tool "${exec.name}" is not available to the background memory agent`
        })
        agentCtx.on('agent/pre-step', async (payload, next) => (payload.step > maxTurns ? { kind: 'reject' } : next()))
        agentCtx.on('tools/result', (exec, result) => {
          if (result?.isError || typeof exec.arguments?.file_path !== 'string') return
          if (exec.name === 'memory_delete') removed.add(exec.arguments.file_path)
          else if (WRITE_MEMORY_TOOLS.has(exec.name)) written.add(exec.arguments.file_path)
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
      return { stop: end, written: [...written], removed: [...removed] }
    } finally {
      clearTimeout(timer)
      await handle.dispose().catch(() => {})
      // Like a forked writer, the background agent keeps no transcript of its own.
      if (!keepBackgroundSessions()) await removeBackgroundSession(sessionId).catch((error) => warn('could not remove background session %s: %s', sessionId, error?.message ?? error))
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

  // ── extraction ───────────────────────────────────────────────────────────
  // Each pass reviews the messages since the previous one (a cursor, kept per
  // session), like a writer forked from the conversation that is told to look at
  // the most recent messages only.

  /** The conversation itself: the user's own messages, the assistant's turns and tool results. */
  const isConversation = (m) => (m?.role === 'user' && m.source?.kind === 'user') || m?.role === 'assistant' || m?.role === 'tool'

  const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s)

  /** One message as plain text for the extraction helper. */
  function renderMessage(m) {
    const blocks = Array.isArray(m?.content) ? m.content : []
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim()
    if (m.role === 'user') return text ? `User: ${clip(text, 4000)}` : ''
    if (m.role === 'assistant') {
      const calls = blocks.filter((b) => b.type === 'tool-call').map((b) => `[called ${b.name}(${clip(typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {}), 300)})]`)
      const out = [text && clip(text, 4000), ...calls].filter(Boolean).join('\n')
      return out ? `Assistant: ${out}` : ''
    }
    return text ? `Tool result${m.isError ? ' (error)' : ''}: ${clip(text, 500)}` : ''
  }

  /** Messages as text, oldest first, keeping the newest that fit in `maxChars`. */
  function renderBounded(messages, maxChars) {
    const lines = messages.map(renderMessage).filter(Boolean)
    const kept = []
    let total = 0
    for (let i = lines.length - 1; i >= 0; i--) {
      total += lines[i].length + 2
      if (total > maxChars && kept.length > 0) break
      kept.unshift(lines[i])
    }
    return { text: sanitizeForContext(kept.join('\n\n')), count: kept.length }
  }

  /**
   * The messages since the cursor — all of them on the first pass, or when
   * compaction has hidden the cursor — plus a few before it, for context.
   */
  function reviewRange(session, cursor) {
    let all = []
    try { all = session.deriveMessages().filter(isConversation) } catch {}
    let at = -1
    if (cursor?.id !== undefined) at = all.findIndex((m) => m.id === cursor.id)
    else if (cursor?.count !== undefined && cursor.count <= all.length) at = cursor.count - 1
    const last = all.at(-1)
    return {
      all,
      range: all.slice(at + 1),
      before: at >= 0 ? all.slice(Math.max(0, at + 1 - EARLIER_MESSAGES), at + 1) : [],
      end: last ? { id: last.id, count: all.length } : cursor,
    }
  }

  const words = (m) => textOf(m).trim().split(/\s+/).filter(Boolean).length
  const hasProse = (messages) => messages.some((m) => m.role === 'user' && words(m) >= MIN_PROSE_WORDS)
  const absolutePaths = (memoryDir, files) => [...new Set(files.map((f) => path.resolve(memoryDir, f)))]
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

  /**
   * Tell the main agent (and, through the notice row, the user) what a background
   * writer changed. Files the agent has in its context — the loaded index, files it
   * read — are called out of date, and its record of them is refreshed, so its next
   * edit of such a file is not refused as stale.
   */
  async function notifyParent(parent, source, files, memoryDir) {
    if (files.length === 0) return
    const memories = files.filter((f) => !isIndexPath(f, memoryDir))
    const summary = source === 'consolidation'
      ? `consolidated ${plural(files.length, 'memory file', 'memory files')}`
      : memories.length > 0 ? `saved ${plural(memories.length, 'memory', 'memories')}` : 'updated the memory index'
    const indexLoaded = (config.mode ?? 'index') === 'index'
    const stale = files.filter((f) => (indexLoaded && isIndexPath(f, memoryDir)) || ops?.hasRead?.(parent.session, f))
    for (const f of stale) {
      try { await ops?.noteObserved?.(parent.session, f) } catch {}
    }
    // The chat shows a notice as a collapsed row with this one-line summary.
    const banner = source === 'consolidation'
      ? `Improved ${plural(files.length, 'memory', 'memories')}`
      : memories.length > 0 ? `Saved ${plural(memories.length, 'memory', 'memories')}` : 'Updated the memory index'
    try {
      parent.inject(createUserMessage({
        content: [{ type: 'text', text: memoryUpdatedNotice({ source, summary, files, stale }) }],
        source: { kind: KIND, form: 'notice', summary: banner },
      }))
    } catch (error) {
      warn('could not tell the agent about updated memory: %s', error?.message ?? error)
    }
  }

  async function extract(parent, { force = false, notify = true } = {}) {
    const session = parent.session
    const state = sessionState(session)
    if (state.extracting) {
      if (force) return { kind: 'error', text: 'A background extraction is already running for this session.' }
      // Let the running pass finish, then review what arrived in the meantime.
      state.trailing = true
      return { skipped: 'coalesced' }
    }
    let { all, range, before, end } = reviewRange(session, state.cursor)
    if (!force) {
      if (!extractionConfig.enabled) return { skipped: 'disabled' }
      // The agent already saved memory from these messages itself. The cadence counter is left
      // alone: it counts eligible turns since the last pass, as it does in Claude Code.
      if (state.memoryWrites > state.writesAtCursor) {
        state.cursor = end
        state.writesAtCursor = state.memoryWrites
        return { skipped: 'agent-wrote-memory' }
      }
      if (!hasProse(range)) {
        // No message of the user's here has three words: these messages count as reviewed.
        state.cursor = end
        state.writesAtCursor = state.memoryWrites
        return { skipped: 'no-prose' }
      }
      state.turnsSinceExtraction += 1
      if (state.turnsSinceExtraction < extractionConfig.everyNTurns) return { skipped: 'cadence' }
    } else if (range.length === 0) {
      // On request with nothing new: look at the recent conversation again.
      before = []
      range = all.slice(-RECENT_MESSAGES)
    }
    if (range.length === 0) return { skipped: 'nothing-new' }
    if (inPlanMode(session)) return { kind: 'error', text: 'Plan mode is active; extraction is skipped.' }
    state.turnsSinceExtraction = 0
    state.extracting = true
    const writesAtStart = state.memoryWrites
    const memoryDir = memoryDirFor(session)
    try {
      const manifest = formatManifest(await scanMemoryFiles(memoryDir))
      const transcript = renderBounded(range, TRANSCRIPT_CHARS)
      const earlier = renderBounded(before, EARLIER_CHARS)
      const prompt = extractionPrompt({ memoryDir, manifest, messageCount: transcript.count, maxTurns: extractionConfig.maxTurns, transcript: transcript.text, earlier: earlier.text })
      const result = await ctx.agents.withoutInitiator(() => runMemoryAgent({ parent, memoryDir, prompt, maxTurns: extractionConfig.maxTurns, timeoutMs: 5 * 60 * 1000 }))
      state.cursor = end
      state.writesAtCursor = writesAtStart
      state.failures = 0
      const written = absolutePaths(memoryDir, result.written)
      if (notify) await notifyParent(parent, 'extraction', written, memoryDir)
      const saved = written.filter((f) => !isIndexPath(f, memoryDir))
      return { kind: 'success', text: saved.length > 0 ? `Background extraction saved: ${saved.map((f) => path.basename(f)).join(', ')}` : written.length > 0 ? 'Background extraction updated the memory index.' : 'Background extraction found nothing to save.' }
    } catch (error) {
      // After three failed passes over the same messages, move on.
      if (++state.failures >= 3) {
        state.cursor = end
        state.writesAtCursor = writesAtStart
        state.failures = 0
      }
      throw error
    } finally {
      state.extracting = false
    }
  }

  /** Extraction plus the trailing passes requested by turns that ended while it ran. */
  async function extractAll(parent, options) {
    let result = await extract(parent, options)
    const state = sessionState(parent.session)
    while (state.trailing) {
      state.trailing = false
      result = await extract(parent, options)
    }
    return result
  }

  /** The project's own conversations (not subagents) active since `since`, newest first. */
  async function sessionsSince(cwd, since, excludeId) {
    const root = path.join(dshHome(), 'sessions', dshProjectKey(cwd))
    let entries = []
    try { entries = await fsp.readdir(root, { withFileTypes: true }) } catch { return [] }
    const found = []
    for (const e of entries) {
      if (!e.isDirectory() || e.name === excludeId) continue
      const dir = path.join(root, e.name)
      try {
        let newest = (await fsp.stat(dir)).mtimeMs
        for (const f of await fsp.readdir(dir)) {
          try { newest = Math.max(newest, (await fsp.stat(path.join(dir, f))).mtimeMs) } catch {}
        }
        if (newest <= since) continue
        const header = await readSessionHeader(path.join(dir, 'session.v4.jsonl.zstd')).catch(() => undefined)
        const subagent = header ? Boolean(header.parentSession) || header.origin === 'subagent' : !e.name.startsWith('session-')
        if (!subagent) found.push({ id: e.name, newest })
      } catch {}
    }
    return found.sort((a, b) => b.newest - a.newest).map((f) => f.id)
  }

  async function consolidate(parent, { force = false, notify = true } = {}) {
    const session = parent.session
    const state = sessionState(session)
    if (state.consolidating) return { kind: 'error', text: 'A consolidation is already running.' }
    if (!force && !consolidationOn()) return { skipped: 'disabled' }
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
      // Stored conversations are compressed, so the agent searches them through a tool.
      const recent = sessionIds.slice(0, 50)
      const extraTools = sessionSearchTool && recent.length > 0 ? [sessionSearchTool(recent)] : []
      const prompt = consolidationPrompt({ memoryDir, workspace: cwd, sessionCount: recent.length, searchable: extraTools.length > 0 })
      const result = await ctx.agents.withoutInitiator(() => runMemoryAgent({ parent, memoryDir, prompt, maxTurns: consolidationConfig.maxTurns, timeoutMs: 20 * 60 * 1000, extraTools }))
      if (result.stop !== 'completed') {
        await rollbackLock(memoryDir, prior)
        return { kind: 'error', text: `Consolidation stopped early (${result.stop ?? 'unknown'}); it will be retried later.` }
      }
      // Consolidation reports every file it touched, deletions and the index included.
      const touched = absolutePaths(memoryDir, [...result.written, ...result.removed])
      if (notify) await notifyParent(parent, 'consolidation', touched, memoryDir)
      return { kind: 'success', text: touched.length > 0 ? `Consolidation updated: ${touched.map((f) => path.basename(f)).join(', ')}` : 'Consolidation made no changes.' }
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
      await extractAll(agent, { notify }).catch(report('extraction'))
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
