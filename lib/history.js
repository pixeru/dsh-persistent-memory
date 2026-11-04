// What the conversation currently holds that matters to the memory index: the newest copy of the
// index this plugin put there, and the compaction checkpoints (the summaries DeepSeek Harness writes
// in place of condensed history). Plain functions over message lists, so the decisions can be tested
// without a running harness.

/**
 * `source.kind` of the user message a compaction writes in place of the history it condenses
 * (`isCompactCheckpointSource` in @deepseek-ai/dsh-compaction/checkpoint); its `compactionId`
 * names the compaction.
 */
export const COMPACT_CHECKPOINT = 'compact-checkpoint'

/**
 * Scan a conversation, newest message first.
 * @param {Array} history the session's messages as the model will see them
 * @param {Array} batch messages about to be added to it (searched first: they are the newest)
 * @param {string} kind the `source.kind` of this plugin's own messages
 * @returns {{ visible: object | undefined, checkpoints: Set<string> }} the `source` of the newest
 *   injected index copy still in the conversation, and the ids of its compaction checkpoints
 */
export function scanHistory(history, batch, kind) {
  let visible
  for (let i = batch.length - 1; i >= 0 && visible === undefined; i--) {
    const src = batch[i]?.source
    if (src?.kind === kind && src.form === 'instructions') visible = src
  }
  const checkpoints = new Set()
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]
    const src = message?.source
    if (message?.role !== 'user') continue
    if (src?.kind === COMPACT_CHECKPOINT) checkpoints.add(String(src.compactionId ?? message.id ?? i))
    else if (visible === undefined && src?.kind === kind && src.form === 'instructions') visible = src
  }
  return { visible, checkpoints }
}

/**
 * Why the memory index should be loaded now, or undefined when the conversation already has a
 * usable copy (or, with none to lose, nothing has happened that could call for one).
 *  - `session-start`: the first look at this session in this process (new, resumed or forked);
 *  - `folder-changed`: the session moved to another memory folder;
 *  - `compacted`: no copy is in the conversation any more, and either one was injected earlier
 *    (condensing hid it) or the conversation has been condensed since the last look. The second
 *    case covers a session that began without an index: it had no copy to lose, but the agent
 *    may have written an index since, and Claude Code loads its index again after every compaction.
 * @param {{ state: { dir: string, injected: boolean, checkpoints: Set<string> } | undefined, dir: string, visible: object | undefined, checkpoints: Set<string> }} input
 * @returns {'session-start' | 'folder-changed' | 'compacted' | undefined}
 */
export function indexRefreshReason({ state, dir, visible, checkpoints }) {
  if (!state) return 'session-start'
  if (state.dir !== dir) return 'folder-changed'
  if (visible) return undefined
  if (state.injected) return 'compacted'
  for (const id of checkpoints) if (!state.checkpoints.has(id)) return 'compacted'
  return undefined
}
