// DSH Persistent Memory — persistent, file-based memory for DeepSeek Harness agents.
//
// For every main (non-subagent) agent the plugin:
//  - resolves a per-project memory folder (paths.js) and creates it on demand;
//  - adds a "Memory" system-prompt section telling the agent how to save memories;
//  - injects MEMORY.md (bounded to 200 lines / 25,000 characters) once per session as
//    a durable context message, again after compaction hides it, and refreshed on
//    resume when the file changed;
//  - gives it memory_list/read/write/edit/delete tools confined to that folder, which
//    stamp provenance into frontmatter and report when the index nears its limit;
//  - optionally recalls relevant memories per message, extracts memories in the
//    background when turns end, and consolidates the folder periodically;
//  - adds a /memory command.
//
// `enabled` is a live setting: the "Auto memory" switch in Settings → General (the
// browser half, client.js) and /memory on|off save it to the active profile, and it
// takes effect without a restart.

import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { promises as fsp, realpathSync, existsSync } from 'node:fs'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands/brand'

import { INDEX_FILE, resolveMemoryDir, relativeToMemory, isWritableMemoryPath, isIndexPath } from './paths.js'
import { truncateIndex, stripHtmlComments, splitFrontmatter, sanitizeForContext, measure, indexSizeNotice, memoryFileNotice, stampMemoryContent, INDEX_MAX_LINES, INDEX_MAX_CHARS, formatSize } from './text.js'
import { backfillIndex, scanMemoryFiles } from './scan.js'
import { memoryState } from './gates.js'
import { withDefaults, liveValue } from './settings.js'
import { memoryInstructions, indexMessage, pauseNotice, memoryAgeNote } from './prompts.js'
import { createMemoryOperations, MemoryToolError, ageInDays } from './memory-tools.js'
import { lastConsolidatedAt } from './lock.js'
import { createBackgroundWorkers } from './background.js'
import { keepBackgroundSessions, sweepBackgroundSessions } from './housekeeping.js'
import { createLog } from './log.js'

export const name = 'persistent-memory'
export const KIND = 'persistent-memory'
const PACKAGE_ID = 'dsh-persistent-memory'

export const inject = ['systemPrompt', 'tools', 'agents', 'llm']

export const Config = z.object({
  enabled: z.boolean().default(true).description('Auto memory: save and recall memories across conversations. A live setting, changed by the "Auto memory" switch in Settings → General or /memory on|off. DSH_DISABLE_PERSISTENT_MEMORY=1 turns it off for one launch; =0 forces it on.').volatile(),
  memoryDirectory: z.string().description('Use this folder for memory instead of the per-project default under the DeepSeek Harness home. "~/" is expanded.'),
  promptStyle: z.union([z.const('classic'), z.const('compact')]).default('classic').description('classic: the full memory instructions, with worked examples for each memory type. compact: a short version for models that need less guidance.'),
  mode: z.union([z.const('index'), z.const('recall')]).default('index').description('index: load MEMORY.md into every conversation. recall: skip the index and select up to 5 relevant memory files for each message.'),
  recall: z.object({
    provider: z.string().description('Provider for the selection request. Empty: the session\'s own provider.'),
    model: z.string().description('Model for the selection request. Empty: the session\'s own model.'),
    maxMemories: z.natural().default(5),
    timeoutMs: z.natural().default(15000),
    sessionBudgetChars: z.natural().default(61440),
  }).default({}),
  extraction: z.object({
    enabled: z.boolean().default(true).description('Automatically save what is worth remembering: after a turn ends, a background agent reviews the conversation and writes memories the main agent did not.'),
    everyNTurns: z.natural().min(1).default(1),
    maxTurns: z.natural().min(1).default(5),
  }).default({}),
  consolidation: z.object({
    enabled: z.boolean().default(true).description('Memory consolidation: merge, correct and prune the memory folder in the background once enough time and sessions have passed. A live setting, changed by the "Memory consolidation" switch in Settings → General.').volatile(),
    minHours: z.number().min(0).default(24),
    minSessions: z.natural().default(5),
    maxTurns: z.natural().min(1).default(50),
  }).default({}),
})

export { withDefaults, liveValue }

/** Subagents and forked children are not main agents. */
export function isSubagent(agent) {
  const header = agent?.session?.header ?? {}
  return header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0 || (agent?.options?.subagentDepth ?? 0) > 0 || (header.parentSession !== undefined && header.isSeeded === true)
}

export function apply(ctx, rawConfig) {
  const config = withDefaults(rawConfig)
  const log = createLog()
  const warn = (...args) => log.warn(...args)

  // ── per-session state ───────────────────────────────────────────────────
  const dirCache = new Map()
  const indexState = new WeakMap()
  const pausedSessions = new WeakMap()
  const managedAgents = new WeakSet()
  const pinnedDirs = new WeakMap()
  // Memories a background agent writes are stamped with the conversation it works for.
  const originSessions = new WeakMap()
  const ops = createMemoryOperations({
    sessionIdOf: (session) => originSessions.get(session) ?? session?.id ?? 'unknown',
    // Index size notes when the index is loaded; per-file notes in recall mode.
    indexNotices: () => (config.mode ?? 'index') === 'index',
    fileNotices: () => (config.mode ?? 'index') === 'recall',
  })

  const cwdOf = (session) => {
    try {
      return ctx.get('workingDirectory')?.get(session) ?? session?.header?.cwd ?? process.cwd()
    } catch {
      return session?.header?.cwd ?? process.cwd()
    }
  }
  const memoryDirFor = (session) => {
    const cwd = cwdOf(session)
    let resolved = dirCache.get(cwd)
    if (!resolved) dirCache.set(cwd, (resolved = resolveMemoryDir({ cwd, config })))
    return resolved.dir
  }

  const pausedFromHistory = (session) => {
    try {
      const messages = session.deriveMessages()
      for (let i = messages.length - 1; i >= 0; i--) {
        const src = messages[i]?.source
        if (src?.kind === KIND && src.form === 'notice' && typeof src.paused === 'boolean') return src.paused
      }
    } catch {}
    return false
  }
  const isPaused = (session) => {
    if (!pausedSessions.has(session)) pausedSessions.set(session, pausedFromHistory(session))
    return pausedSessions.get(session)
  }
  const stateFor = (session) => memoryState({ config, paused: session ? isPaused(session) : false })
  const enabledFor = (agent) => Boolean(agent) && managedAgents.has(agent) && stateFor(agent.session).on

  // ── system prompt: memory instructions ───────────────────────────────────
  ctx.systemPrompt.section({
    name: 'persistent-memory:instructions',
    order: 3500,
    interpolate: false,
    text: ({ agent }) => {
      try {
        if (!agent) return ''
        const pinned = pinnedDirs.get(agent)
        if (pinned === undefined && !enabledFor(agent)) return ''
        const dir = pinned ?? memoryDirFor(agent.session)
        return memoryInstructions({ dir, style: config.promptStyle ?? 'classic', mode: config.mode ?? 'index', tools: true })
      } catch (error) {
        warn('memory instructions unavailable: %s', error?.message ?? error)
        return ''
      }
    },
  })

  // ── memory tools ─────────────────────────────────────────────────────────
  const textOutput = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }
  const toolDefinitions = (agent, dirResolver) => {
    const session = agent.session
    const dirFor = dirResolver ?? (() => memoryDirFor(session))
    const guard = () => {
      if (!dirResolver && !stateFor(session).on) throw new MemoryToolError('persistent memory is paused or turned off for this session')
      return dirFor()
    }
    const run = async (fn) => {
      try {
        return await fn(guard())
      } catch (error) {
        if (error instanceof MemoryToolError) throw new Error(error.message)
        throw error
      }
    }
    const text = textOutput
    return [
      defineTool({
        name: 'memory_list',
        description: 'List the files in your persistent memory folder, newest first, with their type and description.',
        parameters: {},
        output: text,
        execute: () => run(async (dir) => `Memory folder: ${dir}\n${(await ops.list({ memoryDir: dir })).text}`),
      }),
      defineTool({
        name: 'memory_read',
        description: 'Read a file from your persistent memory folder. Paths are relative to the memory folder (absolute paths inside it also work).',
        parameters: { file_path: { type: 'string', required: true, description: 'Memory file, e.g. "MEMORY.md" or "user-role.md"' } },
        output: text,
        execute: (args) => run(async (dir) => (await ops.read({ memoryDir: dir, session, filePath: args.file_path })).content),
      }),
      defineTool({
        name: 'memory_write',
        description: 'Create a memory file, or replace one you have read, in your persistent memory folder. Only .md files inside the memory folder can be written.',
        parameters: {
          file_path: { type: 'string', required: true, description: 'Memory file path relative to the memory folder; emit this before content' },
          content: { type: 'string', required: true, description: 'The complete file content, starting with the memory frontmatter' },
        },
        output: text,
        execute: (args) => run(async (dir) => (await ops.write({ memoryDir: dir, session, filePath: args.file_path, content: args.content })).text),
      }),
      defineTool({
        name: 'memory_edit',
        description: 'Replace exact text in a memory file you have read. old_string must match exactly once unless replace_all is true.',
        parameters: {
          file_path: { type: 'string', required: true, description: 'Memory file path relative to the memory folder; emit this first' },
          old_string: { type: 'string', required: true, description: 'Exact text to replace' },
          new_string: { type: 'string', required: true, description: 'Replacement text' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence' },
        },
        output: text,
        execute: (args) => run(async (dir) => (await ops.edit({ memoryDir: dir, session, filePath: args.file_path, oldString: args.old_string, newString: args.new_string, replaceAll: args.replace_all === true })).text),
      }),
      defineTool({
        name: 'memory_delete',
        description: 'Delete a memory file that turned out to be wrong or obsolete. Remove its line from MEMORY.md as well.',
        parameters: { file_path: { type: 'string', required: true, description: 'Memory file path relative to the memory folder' } },
        output: text,
        execute: (args) => run(async (dir) => (await ops.remove({ memoryDir: dir, filePath: args.file_path })).text),
      }),
    ]
  }

  // ── conversation search for the consolidation agent ──────────────────────
  // Stored conversations are compressed, so instead of grepping log files the
  // consolidation agent searches the ones in its brief through the session-query service.
  const snippet = (text, query) => {
    const flat = String(text).replace(/\s+/g, ' ').trim()
    const at = Math.max(0, flat.toLowerCase().indexOf(query.toLowerCase().split(/\s+/)[0]))
    const start = Math.max(0, at - 120)
    return `${start > 0 ? '…' : ''}${flat.slice(start, start + 300)}${start + 300 < flat.length ? '…' : ''}`
  }
  const sessionSearchTool = (sessionIds) => defineTool({
    name: 'session_search',
    description: 'Search this project\'s recent conversations (those held since the last consolidation) for user or assistant messages containing a literal phrase, case-insensitively. Returns dated snippets, newest conversations first.',
    parameters: {
      query: { type: 'string', required: true, description: 'Literal phrase to look for' },
      limit: { type: 'number', description: 'Maximum snippets to return (default 10, at most 30)' },
    },
    output: textOutput,
    execute: async (args) => {
      const query = String(args.query ?? '').trim()
      if (!query) throw new Error('query must be a non-empty phrase')
      const max = Math.min(Math.max(Math.trunc(Number(args.limit)) || 10, 1), 30)
      const sessionQuery = ctx.get('sessionQuery')
      if (typeof sessionQuery?.filterEvents !== 'function') return 'Conversation search is not available in this DeepSeek Harness profile.'
      const lines = []
      for (const id of sessionIds) {
        if (lines.length >= max) break
        let documents = []
        try {
          documents = await sessionQuery.filterEvents(id, [{ kind: 'type', values: ['user/message', 'assistant/message'] }, { kind: 'text', text: query }])
        } catch {
          continue
        }
        for (const d of documents) {
          if (lines.length >= max) break
          const body = String(d?.text ?? '')
          // Context injected by plugins (the memory index among it) is not conversation.
          if (!body || body.trimStart().startsWith('<system-reminder>')) continue
          const when = typeof d.time === 'number' ? new Date(d.time).toISOString() : String(d.time ?? '')
          lines.push(`[${id} ${when}] ${d.type === 'user/message' ? 'user' : 'assistant'}: ${snippet(body, query)}`)
        }
      }
      return lines.length > 0 ? lines.join('\n') : `No message in those conversations contains "${query}".`
    },
  })

  const background = createBackgroundWorkers({
    ctx,
    config,
    KIND,
    memoryDirFor,
    isSubagent,
    stateFor,
    sessionSearchTool,
    toolDefinitions: (child, dirResolver, parent) => {
      pinnedDirs.set(child, dirResolver())
      if (parent?.session?.id) originSessions.set(child.session, parent.session.id)
      return toolDefinitions(child, dirResolver)
    },
    ops,
    warn,
    info: (...args) => log.info(...args),
  })

  ctx.on('agent/created', ({ agent }) => {
    try {
      if (!agent || isSubagent(agent) || background.isBackgroundAgent(agent)) return
      managedAgents.add(agent)
      for (const tool of toolDefinitions(agent)) agent.ctx.tools.register(tool)
    } catch (error) {
      warn('could not prepare persistent memory for agent %s: %s', agent?.id, error?.message ?? error)
    }
  })

  // The memory tools stay registered on main agents but are offered to the model only
  // while memory is on for the session: when it is off (the Settings switch, /memory
  // off, a pause, or the environment) they are left out of the request's tool list,
  // which is assembled before every step. A call that still arrives is refused.
  const MEMORY_TOOLS = new Set(['memory_list', 'memory_read', 'memory_write', 'memory_edit', 'memory_delete'])
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const assembly = await next()
    try {
      const agent = context?.agent
      if (!agent || !managedAgents.has(agent) || stateFor(agent.session).on) return assembly
      const tools = assembly.tools.filter((tool) => !MEMORY_TOOLS.has(tool.name))
      return tools.length === assembly.tools.length ? assembly : { ...assembly, tools }
    } catch (error) {
      warn('memory tools not filtered: %s', error?.message ?? error)
      return assembly
    }
  }, { prepend: true })

  // ── index injection ─────────────────────────────────────────────────────
  const visibleIndexSource = (agent, batch) => {
    for (let i = batch.length - 1; i >= 0; i--) {
      const src = batch[i]?.source
      if (src?.kind === KIND && src.form === 'instructions') return src
    }
    try {
      const messages = agent.session.deriveMessages()
      for (let i = messages.length - 1; i >= 0; i--) {
        const src = messages[i]?.source
        if (messages[i]?.role === 'user' && src?.kind === KIND && src.form === 'instructions') return src
      }
    } catch {}
    return undefined
  }

  const loadIndex = async (dir) => {
    await fsp.mkdir(dir, { recursive: true })
    const indexPath = path.join(dir, INDEX_FILE)
    let raw
    try {
      raw = await fsp.readFile(indexPath, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      const outcome = await backfillIndex(dir)
      if (outcome !== 'written') return { indexPath, content: '', digest: 'empty' }
      raw = await fsp.readFile(indexPath, 'utf8')
    }
    const prepared = stripHtmlComments(splitFrontmatter(raw.slice(0, 4 * 1024 * 1024)).body)
    const bounded = truncateIndex(prepared)
    const content = sanitizeForContext(bounded.content)
    const digest = createHash('sha1').update(content).digest('hex')
    return { indexPath, content, digest }
  }

  // Subagents see the index too, as part of the user's context — except plan- and
  // explore-style ones — but get no memory instructions or tools. (Forked subagents
  // inherit the copy already in their parent's history.)
  const indexReader = (agent) => Boolean(agent) && !managedAgents.has(agent) && isSubagent(agent) && !background.isBackgroundAgent(agent)
    && !/explore|plan/i.test(String(agent.session?.header?.agentPreset ?? '')) && stateFor(agent.session).on

  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    if (decision.messages.length === 0 && (step === 1 || messages.length > 0)) return decision
    const main = enabledFor(agent)
    const indexMode = (config.mode ?? 'index') === 'index'
    if (!main && !(indexMode && indexReader(agent))) return decision
    let out = decision.messages
    try {
      const dir = memoryDirFor(agent.session)
      if (indexMode) {
        // The index is loaded when a session starts (or resumes) in this process, when
        // compaction has hidden the copy that was injected, and when the memory folder
        // changes — never in the middle of ordinary work, so writes made during the
        // conversation do not re-inject it (the agent already knows what it wrote).
        const state = indexState.get(agent.session)
        const visible = visibleIndexSource(agent, out)
        const reason = !state ? 'session-start' : state.dir !== dir ? 'folder-changed' : state.injected && !visible ? 'compacted' : undefined
        if (reason) {
          const index = await loadIndex(dir)
          const stale = !visible || visible.dir !== dir || visible.digest !== index.digest
          let injected = Boolean(visible && visible.dir === dir)
          if (stale && index.content) {
            const message = createUserMessage({
              content: [{ type: 'text', text: indexMessage({ indexPath: index.indexPath, content: index.content }) }],
              source: { kind: KIND, form: 'instructions', baseline: true, dir, digest: index.digest },
            })
            const at = out.findLastIndex((m) => messages.includes(m)) + 1
            out = out.toSpliced(at, 0, message)
            injected = true
          }
          // Like an instructions file, the loaded index counts as read, so the agent can
          // edit it without reading it again first.
          if (main && injected) await ops.noteObserved(agent.session, index.indexPath)
          indexState.set(agent.session, { dir, injected })
        }
      } else {
        await fsp.mkdir(dir, { recursive: true })
      }
      if (main) out = await background.recallInto(agent, out, signal)
    } catch (error) {
      if (signal.aborted) throw error
      warn('persistent memory context skipped: %s', error?.message ?? error)
      return decision
    }
    return out === decision.messages ? decision : { ...decision, messages: out }
  }, { prepend: true })

  // ── generic file tools writing into the memory folder (only when the sandbox allows it) ──
  const realDirs = new Map()
  const realMemoryDir = (dir) => {
    if (!realDirs.has(dir)) {
      try { realDirs.set(dir, realpathSync.native(dir) + path.sep) } catch { return dir }
    }
    return realDirs.get(dir)
  }

  // A memory file opened with the read tool says how old it is, inside the result
  // itself, once it is two days old.
  const withAgeNote = async (exec, result, downstream) => {
    const target = [result?.value?.path, exec.arguments?.file_path, exec.arguments?.path].find((p) => typeof p === 'string')
    if (!target || downstream.value !== undefined) return downstream
    const dir = memoryDirFor(exec.agent.session)
    const abs = path.resolve(dir, target)
    if (relativeToMemory(abs, dir) === undefined && relativeToMemory(abs, realMemoryDir(dir)) === undefined) return downstream
    const age = memoryAgeNote(await ageInDays(abs))
    if (!age) return downstream
    const content = downstream.content ?? result.content ?? []
    return { ...downstream, content: [{ type: 'text', text: `<system-reminder>${age}</system-reminder>` }, ...content] }
  }

  const noticeContext = (text, summary) => createUserMessage({
    content: [{ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` }],
    source: { kind: KIND, form: 'notice', summary },
  })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next()
    try {
      if (downstream?.kind !== 'accept' || result?.isError || !exec?.agent) return downstream
      // Any agent reading a memory file gets the age note; writes are the main agent's.
      if (exec.name === 'read') return stateFor(exec.agent.session).on ? await withAgeNote(exec, result, downstream) : downstream
      if (!enabledFor(exec.agent)) return downstream
      if (exec.name !== 'write' && exec.name !== 'edit') return downstream
      const target = result?.value?.path
      const real = realMemoryDir(memoryDirFor(exec.agent.session))
      if (!target || !isWritableMemoryPath(target, real)) return downstream
      const current = await fsp.readFile(target, 'utf8')
      const stamped = stampMemoryContent(current, { sessionId: exec.agent.session.id })
      if (stamped !== current) {
        await fsp.writeFile(target, stamped, 'utf8')
        const fs = ctx.get('fs')
        if (fs) {
          const resolved = await fs.resolve(target, { signal: exec.signal })
          const stat = await fs.stat(resolved, exec.signal)
          if (stat?.version) ctx.emit('fs/observed', resolved, { kind: 'present', version: stat.version }, exec)
        }
        await ops.noteObserved(exec.agent.session, target)
      }
      // One note at most: the index size when the index is loaded, or in recall mode the
      // memory file's size, continuation name or description.
      const indexMode = (config.mode ?? 'index') === 'index'
      let context
      if (isIndexPath(target, real)) {
        const notice = indexMode ? indexSizeNotice(stamped) : null
        if (notice) context = noticeContext(notice.text, notice.level === 'over' ? 'Memory index over its limit' : 'Memory index near its limit')
      } else if (!indexMode) {
        const rel = relativeToMemory(target, real) ?? path.basename(target)
        const text = memoryFileNotice(stamped, rel.split(path.sep).join('/'), { fullWrite: exec.name === 'write', siblingExists: (name) => existsSync(path.join(path.dirname(target), name)) })
        if (text) context = noticeContext(text, 'Memory file check')
      }
      if (!context) return downstream
      return { ...downstream, additionalContexts: [...(downstream.additionalContexts ?? []), context] }
    } catch (error) {
      warn('memory post-write processing skipped: %s', error?.message ?? error)
      return downstream
    }
  })

  // The read tool observing a memory file counts as reading it for memory_write/memory_edit.
  ctx.on('fs/observed', (target, observation, actor) => {
    try {
      const agent = actor?.agent
      if (!agent || observation?.kind !== 'present') return
      const dir = pinnedDirs.get(agent) ?? (managedAgents.has(agent) ? memoryDirFor(agent.session) : undefined)
      const file = target?.targetKey ?? target?.displayPath
      if (dir && file && relativeToMemory(file, realMemoryDir(dir)) !== undefined) {
        ops.noteObserved(agent.session, file).catch(() => {})
      }
    } catch {}
  })

  // ── end of turn: background extraction and consolidation ───────────────
  // In-flight work is tracked so that shutdown (e.g. a one-shot headless run, which
  // exits right after its turn) waits for it, bounded by DRAIN_MS.
  const DRAIN_MS = 60_000
  const inFlight = new Set()
  const backgroundWanted = () => Boolean(config.extraction?.enabled || config.consolidation?.enabled)
  // One-shot headless runs stop the agent loop as soon as the final turn ends, so
  // there the work runs before the turn closes (the run waits for it, like a
  // print-mode drain). Interactive hosts keep it fully in the background.
  const isOneShot = () => {
    try { return Boolean(ctx.get('headlessStartup')) } catch { return false }
  }
  ctx.on('agent/turn-stopping', async ({ agent }) => {
    try {
      if (!isOneShot() || !backgroundWanted() || !enabledFor(agent)) return
      await background.afterTurn(agent, { reason: { kind: 'completed' } }, { notify: false })
    } catch (error) {
      warn('turn-stopping memory work failed: %s', error?.message ?? error)
    }
  })
  ctx.on('session/event', (session, event) => {
    try {
      if (event?.type !== 'turn/end' || isOneShot()) return
      const agent = ctx.agents.get?.(session.id)
      if (!agent || !enabledFor(agent) || !backgroundWanted()) return
      // Never append from inside a session/event listener: continue on a later tick,
      // but register the work now so a shutdown that starts meanwhile still waits for it.
      let release
      const gate = new Promise((resolve) => { release = resolve })
      const work = gate
        .then(() => (disposing ? undefined : background.afterTurn(agent, event.data)))
        .catch((error) => warn('background memory work failed: %s', error?.message ?? error))
        .finally(() => inFlight.delete(work))
      inFlight.add(work)
      setTimeout(release, 0)
    } catch (error) {
      warn('turn-end hook failed: %s', error?.message ?? error)
    }
  })
  let disposing = false
  ctx.effect(() => async () => {
    disposing = true
    if (inFlight.size === 0) return log.flush()
    log.info('waiting up to %d ms for %d background memory task(s)', DRAIN_MS, inFlight.size)
    await Promise.race([Promise.allSettled([...inFlight]), new Promise((resolve) => setTimeout(resolve, DRAIN_MS).unref?.())])
    await log.flush()
  })

  // ── live on/off ─────────────────────────────────────────────────────────
  // The Settings switch and /memory on|off update `enabled` in place; each session
  // picks the change up at its next step (tools, instructions, index, background work).
  ctx.on('loader/volatile-update', (paths) => {
    if (!Array.isArray(paths)) return
    const changed = (...path) => paths.some((p) => Array.isArray(p) && p.join('.') === path.join('.'))
    if (changed('enabled')) log.info('auto memory turned %s', config.enabled ? 'on' : 'off')
    if (changed('consolidation', 'enabled')) log.info('memory consolidation turned %s', config.consolidation.enabled ? 'on' : 'off')
  })
  // The settings service addresses this plugin by its profile entry id.
  const entryId = () => ctx.fiber?.entry?.options?.id ?? name
  const STATE_TEXT = {
    paused: 'off, paused for this session (/memory resume)',
    'env-off': 'off, turned off by DSH_DISABLE_PERSISTENT_MEMORY',
    'env-forced': 'on, forced on by DSH_DISABLE_PERSISTENT_MEMORY=0',
    'config-off': 'off, turned off in Settings → General (or /memory off)',
    default: 'on',
  }

  // ── /memory ─────────────────────────────────────────────────────────────
  const describe = async (agent) => {
    const session = agent.session
    const state = stateFor(session)
    const dir = memoryDirFor(session)
    const lines = [`Auto memory: ${STATE_TEXT[state.reason] ?? (state.on ? 'on' : 'off')}`, `Folder: ${dir}`, `Mode: ${config.mode ?? 'index'}`]
    try {
      const raw = await fsp.readFile(path.join(dir, INDEX_FILE), 'utf8')
      const m = measure(stripHtmlComments(splitFrontmatter(raw).body))
      lines.push(`Index: ${m.lineCount}/${INDEX_MAX_LINES} lines (${Math.round((m.lineCount / INDEX_MAX_LINES) * 100)}%), ${formatSize(m.charCount)}/${formatSize(INDEX_MAX_CHARS)} (${Math.round((m.charCount / INDEX_MAX_CHARS) * 100)}%)`)
    } catch {
      lines.push('Index: no MEMORY.md yet')
    }
    const files = await scanMemoryFiles(dir).catch(() => [])
    lines.push(`Memory files: ${files.length}${files.length === 200 ? '+' : ''}`)
    lines.push(`Background extraction: ${config.extraction?.enabled ? `on (every ${config.extraction.everyNTurns ?? 1} turn(s))` : 'off'}`)
    const last = await lastConsolidatedAt(dir)
    lines.push(`Consolidation: ${config.consolidation?.enabled ? 'on' : 'off'}; last run ${last ? new Date(last).toISOString() : 'never'}`)
    lines.push(`Plugin log: ${log.file}`)
    return lines.join('\n')
  }

  /** Open the memory folder in the system's file manager, on the machine DeepSeek Harness runs on. */
  const openFolder = (dir) => new Promise((resolve) => {
    const [command, args] = process.platform === 'win32' ? ['explorer.exe', [dir]] : process.platform === 'darwin' ? ['open', [dir]] : ['xdg-open', [dir]]
    try {
      const child = spawn(command, args, { detached: true, stdio: 'ignore' })
      child.once('error', () => resolve(false))
      child.once('spawn', () => {
        child.unref()
        resolve(true)
      })
    } catch {
      resolve(false)
    }
  })

  const USAGE = 'Usage: /memory [status | on | off | consolidation on|off | list | path | open | pause | resume | rebuild-index | extract | consolidate]'
  ctx.inject(['commands'], (c) => {
    c.commands.register({
      definitionId: CommandDefinitionId(PACKAGE_ID),
      name: 'memory',
      description: 'Show or manage persistent memory for this project',
      input: { hint: 'status | on | off | consolidation on|off | list | path | open | pause | resume | rebuild-index | extract | consolidate' },
      handler: async ({ agent, rawInput }) => {
        try {
          const [sub = 'status', arg] = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean)
          if (!agent) return { kind: 'error', text: 'No agent is attached to this command.' }
          const session = agent.session
          const dir = memoryDirFor(session)
          switch (sub) {
            case 'status':
              return { kind: 'success', text: await describe(agent) }
            case 'list': {
              const out = await ops.list({ memoryDir: dir })
              return { kind: 'success', text: `${dir}\n${out.text.split('\n').slice(0, 60).join('\n')}` }
            }
            case 'path':
              return { kind: 'success', text: dir }
            case 'open':
              await fsp.mkdir(dir, { recursive: true })
              return (await openFolder(dir))
                ? { kind: 'success', text: `Opened ${dir}` }
                : { kind: 'error', text: `Could not open a file manager here. The memory folder is ${dir}` }
            case 'consolidation': {
              // The same setting as the Memory consolidation switch in Settings.
              if (arg !== 'on' && arg !== 'off') return { kind: 'error', text: `Usage: /memory consolidation on|off (it is ${config.consolidation.enabled ? 'on' : 'off'})` }
              const settings = ctx.get('settings')
              if (typeof settings?.mutate !== 'function') {
                return { kind: 'error', text: `This profile has no settings service. Set \`consolidation: { enabled: ${arg === 'on'} }\` on the ${entryId()} row in the profile's cordis.patch.yml instead.` }
              }
              await settings.mutate(entryId(), [{ op: 'set', path: ['consolidation', 'enabled'], value: arg === 'on' }])
              return { kind: 'success', text: arg === 'on' ? 'Memory consolidation is on.' : 'Memory consolidation is off. Memories are still saved; they are just not tidied up in the background.' }
            }
            case 'on':
            case 'off': {
              // The same setting as the Settings switch: saved to the active profile, applied live.
              const enabled = sub === 'on'
              const settings = ctx.get('settings')
              if (typeof settings?.update !== 'function') {
                return { kind: 'error', text: `This profile has no settings service. Set \`enabled: ${enabled}\` on the ${entryId()} row in the profile's cordis.patch.yml instead.` }
              }
              await settings.update(entryId(), { enabled })
              const state = stateFor(session)
              const lines = [enabled ? 'Auto memory is on.' : 'Auto memory is off. Your memory files are kept; nothing is loaded or saved until you turn it back on.']
              if (state.on !== enabled) lines.push(`For now it stays ${STATE_TEXT[state.reason] ?? (state.on ? 'on' : 'off')}.`)
              return { kind: 'success', text: lines.join(' ') }
            }
            case 'pause':
            case 'resume': {
              const paused = sub === 'pause'
              pausedSessions.set(session, paused)
              agent.inject(createUserMessage({
                content: [{ type: 'text', text: pauseNotice(paused) }],
                source: { kind: KIND, form: 'notice', summary: paused ? 'persistent memory paused' : 'persistent memory resumed', paused },
              }))
              return { kind: 'success', text: paused ? 'Persistent memory is paused for this session.' : 'Persistent memory is active again for this session.' }
            }
            case 'rebuild-index': {
              const outcome = await backfillIndex(dir)
              const texts = { written: `Created ${path.join(dir, INDEX_FILE)} from the memory files.`, exists: 'MEMORY.md already exists; nothing rebuilt.', nothing: 'No memory files to index yet.', failed: 'Could not write MEMORY.md.' }
              return { kind: 'success', text: texts[outcome] }
            }
            case 'extract':
              return await background.runExtractionNow(agent)
            case 'consolidate':
              return await background.runConsolidationNow(agent)
            default:
              return { kind: 'error', text: USAGE }
          }
        } catch (error) {
          warn('/memory failed: %s', error?.message ?? error)
          return { kind: 'error', text: `Persistent memory command failed: ${error?.message ?? error}` }
        }
      },
    })
  })

  // Background-agent logs left by earlier runs: repair the provenance they broke, then
  // remove them (see housekeeping.js). Delayed so it never slows startup.
  if (!keepBackgroundSessions()) {
    const sweep = setTimeout(() => {
      sweepBackgroundSessions()
        .then((r) => {
          if (r.removed || r.repaired) log.info('removed %d leftover background session(s); re-pointed %d memory file(s) at their conversation', r.removed, r.repaired)
        })
        .catch((error) => warn('background session sweep failed: %s', error?.message ?? error))
    }, 15_000)
    sweep.unref?.()
    ctx.effect(() => () => clearTimeout(sweep))
  }

  log.info('persistent memory loaded (auto memory %s, mode %s, extraction %s, consolidation %s)', config.enabled ? 'on' : 'off', config.mode ?? 'index', config.extraction?.enabled ? 'on' : 'off', config.consolidation?.enabled ? 'on' : 'off')
}
