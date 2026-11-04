# DSH Persistent Memory

Automatic, persistent, file-based memory for [DeepSeek Harness](https://harness.deepseek.com) agents.

The agent remembers what matters across conversations with nothing for you to do:
- it saves facts about you, your feedback and your projects as it works, in plain Markdown files, one folder per project;
- a background helper saves anything the agent missed when a turn ends;
- the folder is tidied up periodically.

An index of the notes is loaded into every new conversation, so each session starts already knowing what earlier ones learned.

- **Automatic by default.** The agent saves memories on its own initiative. After each turn, background extraction saves what the agent didn't. Background consolidation merges, corrects and prunes the folder. You never have to say "remember this", though you can.
- **On/off switches.** **Settings → General → Auto memory** turns memory on or off for every session, right away, with no restart. `/memory on` and `/memory off` do the same from the chat. **Memory consolidation**, just below it, controls the periodic background tidy-up.
- **Per-project memory folder.** Notes live under the DeepSeek Harness home. Git worktrees and sub-folders of one repository share one folder.
- **Index in every session.** `MEMORY.md` is loaded at session start, bounded to 200 lines and 25,000 characters.
- **Memory tools.** `memory_list`, `memory_read`, `memory_write`, `memory_edit` and `memory_delete`, confined to the memory folder.
- **Provenance and hygiene.** Notes are stamped automatically. The agent is warned before the index outgrows what can be loaded. Invisible characters and fake framing tags are filtered out of anything injected into context.
- **Optional recall mode.** Instead of loading the index, the plugin picks the relevant notes for each message.
- **A `/memory` command** for status, listing, pausing and running maintenance on demand.

## How it works

### Turning auto memory on and off

Open **Settings → General** and use the **Auto memory** switch. It sits with DeepSeek Harness's own preferences, next to "Upload Session Log". `/memory off` and `/memory on` change the same setting from the chat, and the switch shows the result.

The **Memory consolidation** switch below it turns the periodic background tidy-up on or off (see [Automatic saving](#automatic-saving)). It is greyed out while auto memory is off, because nothing is consolidated then.

The change applies to every session at its next step; nothing restarts. While auto memory is off:
- the agent gets no memory instructions;
- `MEMORY.md` is not loaded;
- the memory tools are not offered;
- nothing is extracted or consolidated.

Your memory files stay where they are, and turning memory back on picks up where it left off. In a session that was already running, DeepSeek Harness adds the memory instructions as a system message and offers the memory tools again.

The setting is saved in the active profile's `cordis.patch.yml`, for the desktop app `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`:

```yaml
- id: persistent-memory
  name: dsh-persistent-memory
  config:
    enabled: false
```

Other ways to turn memory off:
- `/memory pause` turns it off for the current session only.
- `DSH_DISABLE_PERSISTENT_MEMORY=1` turns it off for one launch.
- `DSH_DISABLE_PERSISTENT_MEMORY=0` keeps it on whatever the switch says.

When more than one applies, the first in this order wins: a session pause, then the environment variable, then the switch.

### The memory folder

For a session working in `E:\Projects\my-game`, memory lives in:

```
%USERPROFILE%\.dsh\projects\E--Projects-my-game\memory\
```

The folder name is the repository's root path (or the working folder outside a repository) with every character other than a letter or digit replaced by `-`. A linked git worktree uses its main checkout's folder. You can choose a different folder with the `memoryDirectory` setting or the `DSH_PERSISTENT_MEMORY_DIR` environment variable.

### What the agent is told

A **Persistent memory** section in the system prompt explains the rules:

- where the folder is, and that it should be built up over time without being asked;
- one fact per file, with frontmatter;
- the four memory types, each with when to save it, how to use it and worked examples. Feedback covers confirmed approaches as well as corrections, with the reason;
- what not to save: code structure, version-control history, fix recipes, anything in AGENTS.md, short-lived task details and secrets. This holds even when the user asks; the agent saves what was non-obvious instead;
- the two-step save: the file, then a one-line pointer in `MEMORY.md`;
- when to consult memory:
  - always when the user asks to check or recall something;
  - never when the user says to ignore it;
  - with stale memories in mind: what the agent sees now wins over what a memory says;
- to check that a file, function or flag a memory names still exists before recommending it.

`promptStyle: compact` swaps in a much shorter version of the same rules.

The index is presented like the workspace instructions, so the guidance it holds (feedback memories above all) is followed. Memories recalled into a message in recall mode are background context to verify, not instructions.

Subagents don't get the memory section or the memory tools, but they see the index as part of the user's context, so they work the way the user wants too. Plan- and explore-style subagents are the exception, and forked subagents already inherit the copy in their parent's history.

### Memory files

```markdown
---
name: preferred-shell
description: The user works in PowerShell on Windows
metadata:
  type: user          # user | feedback | project | reference
---

The user prefers PowerShell for scripts and one-liners.
```

When a note is first written, the plugin rewrites its frontmatter:
- `name` is normalized to a short slug;
- `node_type: memory` is placed first under `metadata`;
- `originSessionId` (the session that wrote it) and `modified` (an ISO time) are added.

Later writes only refresh `modified`.

### The index: `MEMORY.md`

`MEMORY.md` holds one line per note, such as `- [Preferred shell](preferred-shell.md) — PowerShell`.

**When it is loaded.** At the start of every session it is added to the conversation as a context message. It is loaded again when:
- the conversation was compacted and no copy is left in it, including when the session began without an index (the agent may have written one since);
- the session resumes and the file changed in the meantime;
- the session moves to another project.

It is not re-sent after every edit; the agent already knows what it wrote. Once loaded, the index counts as read, so the agent can edit it directly.

**Size limits.** Only the first 200 lines are loaded, then the text is cut at the last line break before 25,000 characters, and a warning explains what was left out. The beginning always survives, so keep the most important entries near the top. After each write to `MEMORY.md`, the agent is told:
- when the index passes 80% of either limit, with 70% given as the target to compact to;
- when the index goes over a limit, as an explicit error.

**Missing index.** If `MEMORY.md` is missing but notes exist, it is rebuilt from their frontmatter when the session starts.

### Memory tools

DeepSeek Harness only lets the regular `write` and `edit` tools change files inside the session's workspace, and the memory folder lives outside it. So the agent saves memories with the plugin's own tools:

| Tool | What it does |
|---|---|
| `memory_list` | Lists notes, newest first, with type and description |
| `memory_read` | Reads a note |
| `memory_write` | Creates a note, or replaces one it has read |
| `memory_edit` | Replaces exact text in a note it has read |
| `memory_delete` | Deletes a note |

The rules these tools enforce:
- They only touch `.md` files inside the memory folder, never in hidden or reserved sub-folders, and never through symbolic links.
- They follow the same read-before-overwrite rule as the workspace tools: reading a note with `memory_read`, or with the regular `read` tool, allows changing it.
- Reads, `glob` and `grep` of the memory folder also work with the regular tools.

### Automatic saving

Memory is written automatically in three ways, all on by default:

1. **The agent saves as it works.** Its instructions tell it to save anything durable on its own initiative, without being asked.
2. **Background extraction after each turn** (`extraction`).
   - When a turn ends, a background agent reviews the messages since its previous pass (up to 40,000 characters, with a few earlier messages for context) and saves anything worth remembering. If a turn ends while it is still working, it runs again afterwards for the new messages.
   - It stands down when the agent already saved memory itself since the previous pass, and when none of your new messages has at least three words. Those messages then count as reviewed.
   - It runs on every `everyNTurns`-th eligible turn (default: every one).
   - The main agent is told afterwards which notes changed, so it doesn't rely on a stale index. The session's Trajectory view shows this as a **Saved N memories** notice. Deletions aren't counted, and the index alone doesn't count as a memory.
3. **Consolidation** (`consolidation`, the **Memory consolidation** switch in Settings → General).
   - It runs once at least `minHours` (24) have passed since the last run and `minSessions` (5) of this project's own conversations have happened since. Subagents don't count.
   - A background agent merges duplicates, corrects or removes outdated notes, and rewrites the index.
   - To check facts that may have drifted, it searches those recent conversations with a `session_search` tool. Session logs are stored compressed, so it can't read them directly.
   - A lock file, `.consolidate-lock`, makes sure only one process consolidates a folder at a time; its time records the last run.
   - Afterwards the Trajectory view shows an **Improved N memories** notice, counting every file it touched.

**How background agents are confined.**
- They only get read/search tools and the memory tools; every other tool is refused for them.
- They don't appear in the sidebar.
- They use the session's own model, so each extraction is one short background conversation with that model.
- What they save is stamped with the conversation they worked for, not with their own session.
- They keep no transcript: when one finishes, its own session log is removed. Set `DSH_PERSISTENT_MEMORY_KEEP_BACKGROUND_SESSIONS=1` to keep them for debugging. Logs left behind by version 0.1.0 are removed automatically a little after startup, once their memories have been re-stamped with the right conversation.
- In one-shot headless runs (`dsh --profile headless "…"`) they run before the turn closes, because the process exits right after it. In the desktop app they run in the background without delaying you.

### Optional recall mode

With `mode: recall`, the index is not loaded. Instead, for each message you send:
- A short side request to the session's model picks up to 5 relevant notes from a list of names and descriptions.
- Their contents, up to 200 lines / 4 KB each, are added right after your message. Notes older than two days come with an age warning. A note shown in full counts as read, so the agent can edit it straight away.
- Notes already shown, or already read by the agent, are not chosen again, and a session stops recalling after about 60,000 characters of recalled text. Compaction resets both.
- Because only the first 4 KB of a note is recalled, each write in this mode is checked. The agent is warned when a note nears or passes 4 KB or 200 lines, looks like a `-2` continuation of another note, or has a missing or overlong description. The index size warnings are skipped, because no index is loaded.

### `/memory`

| Command | What it does |
|---|---|
| `/memory` or `/memory status` | Whether memory is on (and what turned it off), the folder, index size against its limits, the file count, background settings, and the log location |
| `/memory on`, `/memory off` | Turn auto memory on or off for every session, like the Settings switch |
| `/memory consolidation on`, `/memory consolidation off` | Turn background consolidation on or off, like the Memory consolidation switch |
| `/memory open` | Open the memory folder in the file manager of the machine DeepSeek Harness runs on |
| `/memory list` | The index status and the newest notes |
| `/memory path` | The memory folder |
| `/memory pause`, `/memory resume` | Turn memory off and on for this session only |
| `/memory rebuild-index` | Create `MEMORY.md` from the notes if it is missing |
| `/memory extract` | Run a background extraction now |
| `/memory consolidate` | Run a consolidation now |

## Install

The plugin is a DeepSeek Harness bundle. Install it from this folder:

- **Desktop app:** open **Plugins** in the sidebar, choose **Add plugin**, and enter
  ```
  link:E:\PC\Desktop\dsh-persistent-memory
  ```
  The plugin starts right away.
- **Command line:** fully quit the desktop app from the tray first, then run:
  ```powershell
  & "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add "link:E:\PC\Desktop\dsh-persistent-memory"
  ```

Once installed, the **Auto memory** switch appears in **Settings → General**. With `link:`, the profile uses this folder directly. After changing the code, restart the app, or turn the plugin off and on in **Plugins**. To uninstall, remove it from **Plugins**; your memory files stay where they are.

## Configure

Everything works out of the box, and auto memory itself is switched in **Settings → General**. To change anything else, override it in your profile's `cordis.patch.yml` (for the desktop app, `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`). Settings you leave out keep their defaults, and the Settings switch keeps the fields you set by hand. For example, to extract only every third turn and use the longer instructions:

```yaml
- id: persistent-memory
  config:
    promptStyle: classic        # compact | classic (longer instructions)
    mode: index                 # index | recall
    extraction:
      enabled: true
      everyNTurns: 3
    consolidation:
      enabled: true
```

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Auto memory on or off for every session. A live setting, changed without a restart by the Settings switch and `/memory on`/`off` |
| `memoryDirectory` | — | Use this folder instead of the per-project default (`~/` allowed) |
| `promptStyle` | `classic` | `classic`: the full memory instructions with worked examples. `compact`: a short version |
| `mode` | `index` | `index`: load `MEMORY.md` into every session. `recall`: select relevant notes per message instead |
| `recall.provider`, `recall.model` | session's own | Model for recall selection |
| `recall.maxMemories` | `5` | Notes recalled per message |
| `recall.timeoutMs` | `15000` | Time limit for the selection request |
| `recall.sessionBudgetChars` | `61440` | Recalled text per session before recall stops |
| `extraction.enabled` | `true` | Automatic background extraction after turns |
| `extraction.everyNTurns` | `1` | Run on every Nth eligible turn |
| `extraction.maxTurns` | `5` | Step limit for the extraction agent |
| `consolidation.enabled` | `true` | Automatic periodic consolidation. A live setting, changed without a restart by the Memory consolidation switch |
| `consolidation.minHours` | `24` | Hours since the last consolidation |
| `consolidation.minSessions` | `5` | Other sessions in this project since the last consolidation |
| `consolidation.maxTurns` | `50` | Step limit for the consolidation agent |

**Environment variables:**
- `DSH_DISABLE_PERSISTENT_MEMORY=1` turns memory off for one launch; `=0` forces it on, overriding the Settings switch.
- `DSH_PERSISTENT_MEMORY_DIR` sets the exact memory folder.
- `DSH_PERSISTENT_MEMORY_BASE_DIR` replaces the DeepSeek Harness home as the base for per-project folders.
- `DSH_PERSISTENT_MEMORY_STDERR=1` also prints the plugin log to stderr.
- `DSH_PERSISTENT_MEMORY_KEEP_BACKGROUND_SESSIONS=1` keeps the session logs of background extraction and consolidation agents instead of removing them when they finish.

## Files

| Path | What it is |
|---|---|
| `%USERPROFILE%\.dsh\projects\<project>\memory\` | Your notes and `MEMORY.md` |
| `…\memory\.consolidate-lock` | Consolidation lock; its time records the last consolidation |
| `%USERPROFILE%\.dsh\logs\persistent-memory.log` | Plugin log (capped at about 1 MB) |

## Development

```powershell
npm test                              # unit tests (Node 24)
node test/e2e/run-e2e.mjs <workdir>   # one-shot runs inside a real headless DeepSeek Harness
node test/e2e/run-sdk-e2e.mjs <workdir>   # multi-turn runs in a long-lived SDK runtime
node test/e2e/run-compaction-e2e.mjs <workdir>   # the index after the conversation is compacted
```

The end-to-end tests install the plugin into a throwaway DeepSeek Harness home and answer model requests with `test/e2e/mock-deepseek.mjs`, a local stand-in for the DeepSeek API. They use no credentials, send nothing over the network, and never touch your real profile. On Windows, pass a short work folder (for example `C:\Users\<you>\AppData\Local\Temp\dshpm`), because package installs fail on paths longer than 260 characters.

## Limits

- **No memory browser.** Besides the two switches, the app has no memory UI. To see what is saved, use `/memory list` or `/memory open`.
- **Background notices show in Trajectory only.** The "Saved N memories" and "Improved N memories" notices reach the agent at its next step. In the app, they are visible in a session's **Trajectory** view but not in the Chat view, and DeepSeek Harness offers plugins no other way to show them.
- **Extraction reads a copy.** The extraction agent gets a text copy of the new messages (up to 40,000 characters) and a few earlier ones, not the live conversation with every tool result in full.
- **Recall costs a request.** Recall selection uses one extra model request per message.
- **Consolidation's session count.** Sessions are counted from the DeepSeek Harness session folder of the session's original project directory.
- **Quitting cuts work short.** Quitting the app while background work runs cancels it; it runs again after a later turn.
