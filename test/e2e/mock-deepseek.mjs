// A tiny stand-in for the DeepSeek Messages API, for end-to-end tests of the plugin
// inside a real headless DeepSeek Harness. No network, no credentials, no cost.
//
// It answers POST /v1/messages with Messages-API server-sent events and logs every request body
// to <logFile> (one JSON object per line) so tests can assert what the model saw.
//
// Rules, checked in order:
//   1. Recall selector request (system starts with "You choose which saved memory files")
//      → JSON listing up to 5 paths from the manifest in the first message.
//   2. Last user turn ends with tool results → finish with a short text.
//   3. Last user text contains "REMEMBER: <slug> | <description> | <body>" and memory_write
//      is offered → call memory_write for <slug>.md, then (next request) MEMORY.md is updated
//      through memory_edit/memory_write as needed.
//   4. Background extraction prompt → call memory_write for "extracted-note.md".
//   5. Anything else → reply "OK".
// On top of these: the first reply to a last user text that contains "BIGUSAGE: <text>" reports an
// enormous input-token count, as a model does when its context window is nearly full, so the
// harness condenses the conversation before the next request. Every other reply reports 100.
//
// Usage: node mock-deepseek.mjs <port> <logFile>

import http from 'node:http'
import { appendFileSync } from 'node:fs'

const [, , portArg = '18765', logFile = 'mock-requests.jsonl'] = process.argv
let counter = 0
const spiked = new Set()

function textOfContent(content) {
  if (typeof content === 'string') return content
  return (content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
}

function lastUser(messages) {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') return messages[i]
  return undefined
}

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  res.end()
}

function reply(res, model, blocks, stop, inputTokens = 100) {
  const events = [{ type: 'message_start', message: { id: `msg_${++counter}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: inputTokens, output_tokens: 0 } } }]
  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } })
    } else {
      events.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: `toolu_${counter}_${index}`, name: block.name, input: {} } })
      events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })
    }
    events.push({ type: 'content_block_stop', index })
  })
  events.push({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } })
  events.push({ type: 'message_stop' })
  sse(res, events)
}

function decide(body) {
  const messages = body.messages ?? []
  const system = typeof body.system === 'string' ? body.system : textOfContent(body.system)
  const tools = new Set((body.tools ?? []).map((t) => t.name))
  const user = lastUser(messages)
  const userText = textOfContent(user?.content)
  const hasToolResults = (user?.content ?? []).some?.((b) => b.type === 'tool_result')

  if (system.startsWith('You choose which saved memory files')) {
    const manifest = textOfContent(messages[0]?.content)
    const paths = [...manifest.matchAll(/^- (?:\[\w+\] )?(\S+\.md) \(/gm)].map((m) => m[1]).slice(0, 5)
    return { blocks: [{ type: 'text', text: JSON.stringify({ selected_memories: paths }) }], stop: 'end_turn' }
  }
  const allText = messages.map((m) => [textOfContent(m.content), ...(Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_result').map((b) => textOfContent(b.content)) : [])].join('\n')).join('\n')
  const firstUserText = textOfContent(messages.find((m) => m.role === 'user')?.content)
  if (firstUserText.includes('# Memory consolidation') && tools.has('memory_read')) {
    // Step 1 probes the guard with a workspace write (must be denied), then read, then rewrite.
    const calls = messages.filter((m) => m.role === 'assistant').flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_use') : [])).length
    if (calls === 0) return { blocks: [{ type: 'tool_use', name: 'write', input: { file_path: 'guard-test.md', content: 'should never be written' } }], stop: 'tool_use' }
    if (calls === 1) return { blocks: [{ type: 'tool_use', name: 'memory_read', input: { file_path: 'MEMORY.md' } }], stop: 'tool_use' }
    if (calls === 2) {
      return {
        blocks: [{ type: 'tool_use', name: 'memory_write', input: { file_path: 'MEMORY.md', content: '## Profile\n- [Favorite color](favorite-color.md) — teal (consolidated)\n- [Extracted note](extracted-note.md) — background extraction test (consolidated)\n' } }],
        stop: 'tool_use',
      }
    }
    return { blocks: [{ type: 'text', text: 'Consolidated the memory index.' }], stop: 'end_turn' }
  }
  const toolCalls = messages.filter((m) => m.role === 'assistant').flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_use') : [])).length
  const lastResults = hasToolResults ? user.content.filter((b) => b.type === 'tool_result') : []
  const lastFailed = lastResults.some((b) => b.is_error === true || textOfContent(b.content).startsWith('Error'))
  if (hasToolResults && (lastFailed || toolCalls >= 8)) return { blocks: [{ type: 'text', text: lastFailed ? 'Stopping: the tool reported an error.' : 'Stopping: tool budget reached.' }], stop: 'end_turn' }
  if (hasToolResults) {
    const firstUser = messages.find((m) => m.role === 'user' && textOfContent(m.content).startsWith('REMEMBER: '))
    const remembered = firstUser && /REMEMBER: ([a-z0-9-]+) \| ([^|]+) \|/.exec(textOfContent(firstUser.content))
    const indexAlreadyListsIt = remembered && allText.includes('persistent memory index') && allText.includes(`(${remembered[1]}.md)`)
    if (remembered && !indexAlreadyListsIt && allText.includes(`Created memory file ${remembered[1]}.md`) && !/(Created|Updated) memory file MEMORY\.md/.test(allText)) {
      return {
        blocks: [{ type: 'tool_use', name: 'memory_write', input: { file_path: 'MEMORY.md', content: `- [${remembered[2].trim()}](${remembered[1]}.md) — saved by the end-to-end test\n` } }],
        stop: 'tool_use',
      }
    }
    return { blocks: [{ type: 'text', text: 'Done.' }], stop: 'end_turn' }
  }
  if (userText.includes('memory extraction helper') && tools.has('memory_write')) {
    return {
      blocks: [{ type: 'tool_use', name: 'memory_write', input: { file_path: 'extracted-note.md', content: '---\nname: extracted-note\ndescription: Saved by the background extraction helper\nmetadata:\n  type: project\n---\n\nThe user tested background extraction.\n' } }],
      stop: 'tool_use',
    }
  }
  // SPAWN: <task> — start a subagent with that one-line task.
  const spawn = /^SPAWN: ([^\n]+)/.exec(userText)
  if (spawn && tools.has('subagent')) {
    return { blocks: [{ type: 'tool_use', name: 'subagent', input: { description: 'memory index check', prompt: spawn[1].trim() } }], stop: 'tool_use' }
  }
  const remember = /^REMEMBER: ([a-z0-9-]+) \| ([^|]+) \| (.+)/.exec(userText)
  if (remember && tools.has('memory_write')) {
    const [, slug, description, body] = remember
    if (!allText.includes(`Created memory file ${slug}.md`)) {
      return {
        blocks: [
          { type: 'text', text: `Saving ${slug}.` },
          { type: 'tool_use', name: 'memory_write', input: { file_path: `${slug}.md`, content: `---\nname: ${slug}\ndescription: ${description.trim()}\nmetadata:\n  type: user\n---\n\n${body.trim()}\n` } },
        ],
        stop: 'tool_use',
      }
    }
  }
  return { blocks: [{ type: 'text', text: 'OK' }], stop: 'end_turn' }
}

const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (chunk) => { raw += chunk })
  req.on('end', () => {
    try {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'deepseek-flash', type: 'model', display_name: 'DeepSeek Flash' }], has_more: false }))
        return
      }
      const body = raw ? JSON.parse(raw) : {}
      appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), path: req.url, body })}\n`)
      if (!String(req.url).endsWith('/messages')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      const big = /BIGUSAGE: ([^\n]+)/.exec(textOfContent(lastUser(body.messages ?? [])?.content))
      const spike = big !== null && !spiked.has(big[1])
      if (spike) spiked.add(big[1])
      const { blocks, stop } = decide(body)
      reply(res, body.model ?? 'deepseek-flash', blocks, stop, spike ? 50_000_000 : 100)
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: String(error?.message ?? error) } }))
    }
  })
})

server.listen(Number(portArg), '127.0.0.1', () => process.stderr.write(`mock-deepseek listening on ${portArg}\n`))
