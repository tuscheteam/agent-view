# Internals & engineering notes

Design decisions and debugging findings behind the extension. User documentation lives in the [README](../README.md).


Adds three buttons to the header of the **OPEN EDITORS** pane:

| Button | Action |
| --- | --- |
| `+` | New Claude chat (`claude-vscode.editor.open`) — opens as its own tab, so it appears in the list right away |
| pin | Pin the active editor (`workbench.action.pinEditor`) |
| pinned | Unpin the active editor (`workbench.action.unpinEditor`) |

The pin and unpin buttons swap based on the built-in `activeEditorIsPinned` context key,
so only the applicable one is ever visible.

## Usage bars

A small webview sits above the chats — quota is what you check before starting work. One bar per
window, with the reset time under it. Percentages are **consumed**, not remaining.

It is a webview rather than two tree rows because a `TreeItem` description is plain
theme-coloured text: there is no way to paint a bar in a product's own colour. Fills come from the
logo files this extension already ships — Claude `#D97757` (the fill in `resources/claude.svg`),
Codex white (`resources/codex.svg`), dropping to that file's `#8E8E8E` on light themes where white
would vanish. Everything else is a VS Code theme token.

Two things that cost real debugging:

- **A CSP nonce covers `<style>` elements but not inline `style=` attributes.** With
  `style="width:12%"` the attribute is silently dropped and every bar renders full width — it
  reads as 100% used, with no console error. Widths are therefore generated as classes
  (`.w12 { width: 12% }`) inside the nonced stylesheet.
- **A second view unmerges the container.** VS Code registers extension containers with
  `mergeViewWithContainerWhenSingleView`, so while CHATS was the only view it had no pane header.
  Adding this one gives both panes their own 22 px header, and the container's minimum expanded
  height goes from 120 px to ~284 px.

## Accounts panel

Opt-in (`openEditorsTools.accounts.enabled`); code in `accounts.js` (vscode-free) and
`accountsView.js`. Measured with Claude Code 2.1.322 on 2026-11-11:

- **`/login` with a second account forks every chat.** Each transcript carries a
  `{"type":"session-owner","accountUuid":…}` line. After a login as another account, an old
  chat refuses to send ("This session belongs to another account, so nothing was sent") and
  offers Change login or "Copy to … and continue", which creates a duplicate.
- **`CLAUDE_CODE_OAUTH_TOKEN` avoids that.** In the `env` block of `~/.claude/settings.json` it
  replaces the stored login: a wrong token failed with 401, a good one answered. While it is
  set, Claude Code's owner check has no current account (`GC()` returns false with the
  variable set, so `NDe()` yields nothing) and old chats continue on the token's account.
- **A setup-token is inference-only.** Claude Code's own text says so ("limited to
  inference-only", no Remote Control, no claude.ai connectors). The free check is
  `POST /v1/messages/count_tokens`: 200 for a `/login` token, and the reply names the
  organization in `anthropic-organization-id`. On 2026-11-23 the add flow turned down a fresh
  setup-token twice (read from the terminal, then pasted) on that check. Since 0.16.2 a token
  count_tokens does not accept gets `claude -p "Reply with just: ok"` with the token as
  `CLAUDE_CODE_OAUTH_TOKEN` (`--setting-sources project --strict-mcp-config
  --no-session-persistence`, in the temp dir, about 4 s, one tiny Haiku turn on that account).
  Only that run may refuse a token: a wrong one answered "API Error: 401 OAuth access token is
  invalid". A plain `/v1/messages` call with an OAuth bearer answered 429 outside Claude Code
  on 2026-11-11, so it was no test then. On 2026-11-30 the same plain OAuth `/v1/messages`
  call with a setup-token answered 200 (LLM gateway multi-account measurement). The usage
  endpoint `/api/oauth/usage` refused a setup-token the same day with 403
  `oauth_scope_insufficient`.
- **The weekly figure rides on every reply.** Claude Code's replies carry
  `anthropic-ratelimit-unified-7d-utilization=0.34` (a fraction), `-7d-reset=1794888000`
  (epoch seconds) and `-7d-status` (`allowed`, `allowed_warning`, `rejected`). A verified Ultra
  account sends no 5-hour headers. The router records them per token fingerprint in
  `~/.agent-view/account-usage.json` (8 days, 64 entries: the `/login` access token has the
  same `sk-ant-oat01-` prefix and rotates).
- **Fable's own week rides only on Fable replies (0.16.13).** On 2026-12-08 a one-token Fable
  request with a setup-token answered `anthropic-ratelimit-unified-7d_oi-utilization=0.16`,
  `-7d_oi-reset`, `-7d_oi-status` and `-7d_oi-usage-scope`; the same request on Opus carried no
  `7d_oi` header. `oi` is a rotating code, like the bucket names of the usage endpoint, so the
  router passes the model it sent and the bar is named after its family word (`Fable`). A reply
  from another model keeps the last Fable figure in `account-usage.json`, with the time it was
  read (`seenAt`); the bar's tooltip names that age once it passes an hour, and a figure past
  its reset is dropped. The usage endpoint (the `/login` row) names the bar itself: `limits[]`
  kind `weekly_scoped` with `scope.model.display_name`.
- **Scoped windows ride in their own field.** Both sources store them as `scoped`, apart from
  `windows`, in `account-usage.json` and in the shared `claude-usage.json`. A window still on
  0.16.12 reads `windows` only, so it neither shows a Fable bar nor counts a spent Fable week
  as a spent account. When such a window runs the router or the usage lookup, it rewrites
  both files without `scoped`, so every VS Code window needs the reload. The
  Accounts panel merges both fields; the Usage panel shows `windows` only.
- **A Claude row without a Fable figure keeps an empty Fable line.** An added account gets its
  first figure from its first Fable reply, so its clock says so. The `/login` row gets it from
  the next usage lookup and shows the empty line without a note. A lookup that answered and
  listed no scoped limit (`scopedKnown`) shows no Fable line.
- **The note sits in a clock (0.16.13).** A line under the bars ("Read 2d ago. Updates once
  chats run on this account.", or why a row has no figure) became the tooltip of a Lucide clock
  right of the account name, at Tom's request. The row's screen-reader label carries the same
  text. While names are hidden, an address quoted in the note is masked like the name.
- **The `/login` token expires while an added account runs.** Claude Code renews
  `~/.claude/.credentials.json` only when it uses that token. On 2026-12-01 the token had
  expired on 2026-11-29 and the `/login` row still showed 97 % "due" 3.5 h after its weekly
  reset. Agent View does not renew the token itself: a refresh rotates the refresh token
  under Claude Code. The row settles windows past their reset to 0 % and names the figure's
  age.
- **Reading the token from `setup-token`.** Shell integration's `executeCommand` +
  `read()` returns the raw output. A narrow terminal wraps the token, so
  `tokenCandidates` offers joined and unjoined variants and the checks above pick the one that
  works. The terminal is disposed once the token is stored; when nothing was stored it stays
  open, because the token may be on screen there and nowhere else. The token never reaches a
  log.
- **Antigravity weekly quota row.** When Google Antigravity is installed or running, the panel
  also shows its signed-in account and weekly Gemini usage bar below the Claude accounts. Quota
  comes from `RetrieveUserQuotaSummary` and email/plan from `GetUserStatus` on the local hub in
  `~/.gemini/antigravity/daemon/hub_<port>.json` (with `agy usage --json` as offline fallback
  and `~/.agent-view/antigravity-usage.json` as disk cache). The row uses `webviewSection:
  'antigravity'` so Claude's Use/Rename/Remove menu and switch notices never apply to it, and it
  respects the panel's name-blur eye toggle.


## The CHATS view

A separate tree (Explorer → **Chats**, draggable next to OPEN EDITORS) with one row per open
Claude chat: `MY-PROJECT   12m · 450k/1.0M · $12.34` — last activity, context in play against the
model's window, and what the session's tokens would cost at list API rates. Hover for the full
breakdown (model, assistant turns, input/output, cache reads, 5m and 1h cache writes).

The built-in OPEN EDITORS rows can't carry any of this: Claude chats are
`createWebviewPanel("claudeVSCodePanel")` tabs with no URI, so a `FileDecorationProvider` badge
has nothing to attach to, and the row context menu (`MenuId.OpenEditorsContext`) is not exposed
to extensions.

### Codex chats

Codex conversations sit in the same list. The ChatGPT extension opens one as a custom editor
(`chatgpt.conversationEditor`) whose URI is `openai-codex://route/local/<conversationId>` —
unlike a Claude chat, the tab carries a real id, so rows key off that instead of the title.

Thread metadata comes from the `threads` table in `~/.codex/state_5.sqlite`, opened **read-only**
(Codex owns that database and may be writing it). It gives title, model, reasoning effort,
`tokens_used` and last-update time. `node:sqlite` is only unflagged from Node 23 on and the
extension host may be older, so there is a fallback to `~/.codex/session_index.jsonl`, which
carries names and timestamps but no token counts. The row tooltip names which source it read.

**Thread names have two stores.** `threads.name` in sqlite is a mirror. `session_index.jsonl` is an
append-only log with one `{id, thread_name, updated_at}` record per naming event, and the newest
record per id is the name Codex's own window shows. Since 2026-09-19 a rename reaches only the log,
and a thread that had a mirrored name loses it when Codex resumes the chat and re-derives the row
from its rollout (name NULL, title back to the first message). The panel therefore reads the log
first (`readNameLog`, cached on mtime+size, tail-read past 8 MiB) and falls back to `threads.name`,
then `threads.title`. Each entry records its `titleSource` (`log`, `name`, `title`) for debugging.
`tests/codextitles.js` pins this, including a check against the real install.

#### The black Codex panel

The ChatGPT extension's own **New Codex Agent** opens the editor at route
`/extension/panel`. The webview's router has no such route — its table is
`/local/:conversationId` and `/hotkey-window/thread/:conversationId` — so it falls back to
`/`, finds no component, and paints an empty page. The console says so outright: *"Matched leaf
route at location `/` does not have an element or Component … resulting in an 'empty' page."*
The logo appears for a moment (the app boots) and then the tab goes black.

Nothing local fixes it — not GPU rendering, not the webview cache. It's an upstream routing bug.

The editor host itself is fine, which the two buttons here exploit:

- **Open Codex Conversation in Tab** opens `openai-codex://route/local/<id>` through
  `vscode.openWith`. That URI carries its own route, so the tab renders.
- **New Codex Agent** (this extension's) lets the sidebar create the thread, watches `~/.codex`
  for the id that appears, then opens that in a tab. If no thread is persisted within 20 s —
  they usually only appear once they carry a message — it says so and leaves the sidebar open.

**No cost column on Codex rows.** These are OpenAI models and this extension has no verified
price list for them; an invented rate would be worse than none.

Status dots are Claude-only — the Codex thread record has no pending-tool or liveness signal to
derive them from.

### Antigravity chats

Google Antigravity conversations (`antigravity.js`) join the same newest-first list. Live
conversations come from `POST /product.v1.ConversationService/ListConversations` on the running
hub discovered from `~/.gemini/antigravity/daemon/hub_<port>.json` (PID-checked), enriched with
read-only SQLite metadata (`~/.gemini/antigravity/conversation_summaries.db`), view timestamps
(`~/.gemini/antigravity/annotations/<id>.pbtxt`), and model/context stats
(`~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`, where context in
play is `input_tokens + cache_read_tokens`). When the hub is not running, the index falls back
to SQLite (excluding headless `default-cli-project` runs) and annotations, and never marks a
conversation as running.

Antigravity rows carry status badges through `ChatDecorations` (`claude-chat:/antigravity:<id>`):
blue while `RUN_STATE_RUNNING` or `RUN_STATE_CANCELLING`, orange `?` when waiting for user input,
and green when `lastReplyAt` is newer than `last_user_view_time` (or after **Mark as Unread**).
Clicking a row runs `antigravity.openConversation` with its conversation ID. Renaming also calls
`ConversationService/UpdateConversation` so Antigravity's own sidebar updates.

A hub that misses a list call is busy, not gone (0.16.14). On 2026-12-09, with one or two chats
running, `ListConversations` took 0.3 to 2.5 s against a 2.5 s timeout. A one-second sample
caught both running chats reading idle at the same moment while SQLite still said running, which
fits a missed call; the output channel now logs each first miss, every tenth, and the recovery,
so the next case shows in the log. A miss used to send the list to the SQLite fallback, which
called every chat idle: a working chat turned green (its latest reply was newer than its last
view) or white, the 10-second poll for running chats stopped, and the chat turned blue again
only when a later database write woke the list.

Now the hub's last list stands in for up to a minute after its last answer, rebuilt with fresh
SQLite rows and transcripts; a SQLite row written after that answer decides the run state. Past
the minute the list comes from SQLite and trusts its `CASCADE_RUN_STATUS_RUNNING` while the hub
is trusted: it answered within the last ten minutes, or its last call timed out (a closed port
refuses at once, a slow hub times out). The list, the trust and the minute belong to one hub
file and process id; another hub starts over. A hub file whose process id another program reused
is trusted only if that program takes the connection and never answers.

A chat that waits on its own background task is still working (0.16.14). On 2026-12-09 the
agent started a deploy as a background task ("Tool is running as a background task with task id
..." in the transcript), replied "Ich deploye ...", and the run went idle in the hub and in SQLite
while SQLite's `not_fully_idle` stayed 1. When the task ended, a `SYSTEM_MESSAGE` step woke the
agent and the run went back to running. Antigravity cleared `not_fully_idle` together with the
run on every real finish that day. A chat or subagent row with `not_fully_idle = 1` that is not
`killed` therefore reads as running while the hub is trusted, with two limits: the row must be
newer than the hub file (a row from before Antigravity started is left over from a crash), and
the row, the transcript or a log under `brain/<id>/.system_generated/tasks/` must have moved in
the last 30 minutes (a dev server left running does not keep its chat blue).

### Closed chats

The live rows mirror open tabs, so closing a tab used to silently drop the chat from the panel —
the session itself lives on in the transcripts. Rows with a history icon are exactly those:
sessions active within the last 48 hours (setting `openEditorsTools.closedChatHours`, 0 hides
them) whose tab is gone. Clicking one reopens the session — `claude-vscode.editor.open` takes a
session id; the extension keys its panel registry on it, which is how its own sessions list opens
old sessions. Codex closed threads reopen through their `openai-codex://route/local/<id>` URI.

Newest transcript wins when several share a title, and a chat never appears twice — an open tab
suppresses its closed row.

### Two open chats with one name (0.16.30)

Claude Code never gives two of its tabs in a window the same label. A chat whose name another
Claude tab already shows gets trailing spaces until its label is free ("MASTER API", then
"MASTER API "), and `panelTabSessions` saves each tab's session under that exact label. The list is
ordered by when Claude Code bound each session to a panel, not by tab order. Agent View trimmed the
labels, so the two tabs had one title, and they took the saved sessions in list order. With
`openEditorsTools.recentFirst` each clicked tab moves to the front of its group, so the pairing
flipped on every click. On 2026-12-20 an archived master chat still had its tab open, and every
other click on the new master chat's row opened the archived chat.

The resolver now settles the certain tabs first: a tab opened here (`boundTabs`), then a tab whose
exact label is in the saved list once and is the current title of that session's transcript. An
entry Claude Code only guessed (`inferred: true`) does not count; Claude Code does not open a
session from one either. An entry whose transcript is gone settles its tab as a tab without a
transcript, so the tab takes no other chat of that name. An entry whose label is a name the chat
had before a rename leaves the list, since another chat may carry that name now. The other tabs
follow in tab order with the title rules as before. A tab whose saved entry VS Code has not written
yet (the state database is flushed on VS Code's own schedule) takes the newest transcript of its
title that no other tab holds.

Left open: in the minute before VS Code writes the list, two cases can still pair a tab with the
wrong chat until the write. One is a chat that takes a name whose tab was closed a moment ago. The
other is a chat reopened beside an open chat of the same name, when Claude Code moves the padding
to the older tab. The old resolver got both wrong too.

`tests/samenametest.js` replays the case with the real order of Claude Code's list: ten clicks on
the row, each followed by the tab move, open the new chat ten times. It also covers a third chat of
the name, a rename, a lost transcript, shortened labels, a second editor group and a tab opened
here.

### Status dots

| Badge | Meaning |
| --- | --- |
| orange `?` | The agent asked a multiple-choice question (`AskUserQuestion`) or shows a plan to approve (`ExitPlanMode`) and is blocked on your answer |
| blue `●` | The agent is working right now (`running`), or its turn ended while background agents, workflows or monitors it waits for still run (`background`) |
| green `●` | A reply you have not read (`unread`), or a chat you set to **Mark as Unread** (`marked`) |

A read, finished chat stays unmarked: it is the resting state.

**Mark as Unread** (right-click an open Claude chat) stores `{ at, armed, label }` per session in
globalState (`openEditorsTools.markedUnread`, newest 500). The mark is set unarmed, so reading on
in the tab you marked it from does not clear it. It is armed when another tab comes to the front
of the active group (a tab event, which also fires while the Chats view is hidden; `label` is the
tab's label for that), when a render finds the chat's tab not in front, or when the chat has no tab
here (closed). A window that only lost focus arms nothing. Looking at the tab again (in front,
window focused) after that clears the mark, and so does a reply you type (`lastTypedAt` after the
mark). A running chat or an open question still shows its own badge. globalState is shared by
every window, so a flush applies only this window's changed marks onto what is stored and adopts
the result: one window clearing or setting a mark does not undo another's.

State is derived from these signals (`parseRecords`, `stateOf`, `withBackground`):

- **Only the conversation's own records count.** Claude Code 2.1.330 also logs every request
  body as an `api-request-blob` record: the conversation so far, old `tool_use` blocks included.
  Read as calls, those replays reopened answered questions. Across 107 transcripts (2026-11-24)
  that showed a stale `?` for 53 h while the agents worked. Records with `isSidechain` belong to
  a subagent and are skipped too.
- **Open calls belong to the newest answer.** Each `tool_use` id clears when its `tool_result`
  lands. Every call is answered before the next request, so calls of an older answer (`message.id`)
  that are still open are leftovers of an aborted turn and are dropped. A prompt or an interrupt
  (`[Request interrupted by user`) also clears them.
- **Awake.** An answer is written only once it is complete, so after a prompt the first record of
  the turn can be minutes away. The parser keeps `awake`: true after any input (prompt, task
  notification, injected context, hook feedback, tool result), an `api-request` record (a request
  sent) or a `system` `api_error` (a retry); false after an answer with a final stop reason
  (`end_turn`, `stop_sequence`, `max_tokens`, `refusal`), an interrupt or a local command
  (`system` `local_command`, `<local-command-stdout>`). A slash command's echo and the
  local-command caveat change nothing. Before this, a chat showed "done" for 25 h of work in the
  same 107 transcripts (mostly the thinking time after a prompt and compaction).
- **Background.** A turn that ended while the chat's background agents, workflows, tasks or
  monitors still run reads `background` (blue): the agent goes on when they report back. A
  subagent counts only when it wrote after the chat's last reply (a foreground agent finishes
  before it). Background shells and persistent monitors stay out, since they never report back.
- **`~/.claude/sessions/<pid>.json`**, which exists only while a session's process is alive. A
  closed or crashed chat is idle no matter what its transcript's last turn looked like. Claude
  Code 2.1.330 also keeps its own word there: `status` `busy` (a request or delegated work
  running), `idle`, or `waiting` with `waitingFor` (a dialog, a permission, an input it needs),
  stamped `statusUpdatedAt`. `waiting` reads as `?`. `busy` and `idle` count only when stamped
  after the transcript's last write: `idle` then ends a turn the transcript left open (a killed
  request, a failed retry), `busy` covers what writes no record (a stop hook running). `idle`
  never hides an open question.

`node tests/tools/status-replay.js [days]` replays the transcripts of the last days record by
record through `readTranscript` and `stateOf` and compares the badge with what the whole transcript
proves afterwards. On 2026-11-24, 107 transcripts and 1233 h on screen: 0.16.3 showed the right
state 93.4 % of the time (53 h stale `?`, 25.6 h "done" while working), 0.16.4 99.7 %; most of the
rest is blue for sessions a reload killed, which the live-process check turns idle.
`tests/statustest.js` holds one synthetic case per rule. The saved parse states are version 3;
states saved by version 2 still hold replayed calls and are read again from the start.

Status rides as a `FileDecorationProvider` badge on a synthetic `claude-chat:` URI rather than a
tinted icon, because the row icon is the Claude asterisk — an SVG VS Code renders as-is and will
not recolor.

The numbers come from Claude Code's own transcripts in
`~/.claude/projects/<slug>/<session-id>.jsonl`. Each carries a `custom-title` record holding the
exact tab label — that is what lines a transcript up with a tab — plus one `usage` block per
assistant message. Files are cached by mtime+size, so a refresh only re-reads what changed
(multi-megabyte transcripts parse in on the order of 100 ms).

Cost is what the answers would cost at the list prices of the API. A Claude subscription is not
billed this way.

- **Prices** stand in `PRICING` in `chatCost.js`, with the date they were read: input and output per
  model, cache reads at 0.1x input or the model's own price, cache writes at 1.25x (5 minutes) and
  2x (1 hour), fast mode at 2x where the list has it, US-only processing at 1.1x, $0.01 per web
  search, and the higher prices of Haiku 5.5 over 100,000 prompt tokens. A new model needs a row. A
  model without one shows as "unknown (no price known for ...)": up to 0.16.38 it borrowed the
  price of Opus 5 or of a model with a shorter name.
- **Counting** is `UsageCount` in `tools/remote-holder.js`, so this PC and the other machines count
  with the same code. One answer is several records with the same message id, and the last one
  holds the final number. A fork begins with a copy of its chat: the copied answers name that chat
  (`requestSessionId`, `forkedFrom`) and count there. Agent View's own fork also copies the
  transcripts of the subagents; their records name the old chat in `sessionId`. The first answer in the transcript of a
  subagent of the kind "fork" is one of its chat's.
- **The parse cache** holds token counts per model and no prices, so a changed price works at once.
  States of version 5 held finished sums; `countInBackground` reads those transcripts again.
  It also counts the subagents of chats without an open tab.
- **Transcripts are read in pieces** (`wholeLines`). V8 refuses a string over 512 MB, and up to
  0.16.38 a transcript of that size counted as $0 when it was read from its start.
- **A remote chat** has its subagents, and the beginning of a long transcript, only on its host. The
  host counts (`usage` in `tools/remote-holder.js`), and the row says so until the answer is there.
- **OpenRouter answers** cost what the router's log says OpenRouter billed. Before that line is
  there, the cost is unknown.
- **What is missing:** Claude Code keeps no record of some of its requests (compaction, reading web
  search results, the checks of auto mode). Compared with Claude Code's own cost record
  (`cost-state` in a transcript) on about 25 chats on 2026-12-26, the figure here was 1 to 6 percent
  lower in most, and up to 14 percent in a chat with 459 web searches.

Clicking a row focuses that chat. There is no API to activate an arbitrary tab and a webview tab
has no URI to re-open, so it focuses the owning editor group and then jumps by tab index.

### A click on a row that was just repainted (0.16.37)

"Actual command not found, wanted to execute openEditorsTools.focusChat /54984" came up 23 times
between 2026-12-11 and 2026-12-23, without a broken tree: the Agent View log shows no rebuild around
any of them, and the last one fell into ten minutes with no root render at all.
- **Cause.** VS Code (read in 1.151.1, `CommandsConverter.toInternal`) keeps a row command with
  arguments in a table of the extension host, under "<command> /<number>". `_refreshNode` drops the
  old number on every repaint, before the window has the new one. A click that waits while the
  extension host builds the list, or that the window handles before the repaint, still carries the
  old number.
- **Wrong chat.** The arguments were the group and tab index at the last build. With `recentFirst`
  moving each clicked tab to the front, a click before the next build opened another chat.
- **Fix.** A command without arguments travels by its name and has no table entry. `rowCommands`
  gives every chat its own command (`_openEditorsTools.row:claude:<session>`), which stays registered
  for the life of the window. What it does is looked up at the click: the newest build of the list
  says it, and `showTab()` finds the tab by its Tab object, at its position of that moment. A Claude
  chat whose tab is gone goes through `reopenClaudeSession`.
- **Fewer repaints.** Tokens, cost and age in the hover text change with every transcript write. A
  row where only that text changed is repainted at most every 30 s (`TOOLTIP_REPAINT_MS`).
- `tests/rowclicktest.js` holds a copy of VS Code's table and clicks rows drawn before the repaint.
  In two real VS Code windows with writing chats, the same clicks gave the error and wrong chats on
  0.16.36 and neither on 0.16.37.

### Subagent rows, the spinner and a tree that broke for good (0.16.7)

On 2026-11-13, 2026-11-23, 2026-11-29 and 2026-11-30 the Chats view broke the same way:
- Scrolling showed stale rows over a black gap.
- A click answered "Actual command not found, wanted to execute openEditorsTools.focusChat".
- The renderer log filled with `TreeError [openEditorsTools.chats] Invalid tree location`: 1,840 entries
  on 2026-11-29/30, one per refresh. Each came from `AsyncDataTree.setChildren`, asking `isCollapsed`
  for a row the tree had lost.
- Only a window reload repaired it. VS Code keeps the lost row under its stable id, so every later
  refresh trips over it, and the stale rows keep commands the extension host had already dropped.

What is known about the cause:
- **The broken state.** In VS Code 1.147, `createTreeNode` writes a row into the tree's node map
  before `spliceSimple` attaches it to its parent. A splice that throws partway leaves a mapped row
  that its parent does not list, which is the "Invalid tree location" state. The throw that started
  it is not in any log: on 2026-11-30 the first entry was the TreeError itself, at 06:20:50.
- **Blocked extension host.** Each time, the extension host hung around the first error, and VS
  Code's CPU profiles put `readSubagentSummary` on top. It read every growing subagent transcript
  whole on each refresh. Claude Code 2.1.330 writes an `api-request-blob` record with the full
  request body for every turn, so a busy workflow agent reaches 40 MB with 25 messages.
- **Not the spinner.** An adversarial review (2026-11-30) read VS Code's code: every repaint fired
  through `onDidChangeTreeData` waits for the previous one, and a row refresh waits for a running
  root refresh, so the old one-parent-per-tick repaint cannot overlap a root render.

Since 0.16.7:
- **Incremental subagent reads.**
  - A subagent summary keeps its byte offset and tally, and a grown file is read from the offset on.
    Both fields are non-enumerable, so the parse-state file does not store them.
  - The read runs in 16 MB chunks. An `api-request-blob` line is dropped without decoding, also
    across passes while it is still being written.
  - A failed read keeps the previous summary and retries on the next refresh.
  - A router ledger move reprices the routed (DeepSeek) messages in memory, with no file read.
  - On the 40 largest subagent transcripts of a day (464 MB), the whole-file parse took 1.8 s per
    refresh; a read after an append takes about 1 ms.
- **Recovery without a reload.** `rebuildView()` in `register()` disposes the tree view, awaits
  the dispose, and creates a new one. VS Code then builds a fresh tree for the same view id. It
  runs in three cases:
  - **Watchdog:** after a root render, VS Code fetches the children of every expanded row, and a
    broken tree fetches none. A row counts once its children were fetched in this tree's life and
    while the user has not collapsed it. Two root renders in a row without such a fetch rebuild the
    tree.
  - **Reveal:** a reveal that fails with "Invalid tree location" rebuilds the tree.
  - **Command:** Rebuild Chats View in the view's `...` menu.
  Automatic rebuilds are at least 60 s apart, and each one is logged in the Agent View output.
- **Spinner.** Until 0.16.38 a 200 ms tick repainted the child rows. Since then the icon turns by
  itself (`loading~spin`), and a stalled background task shows `debug-pause`.

### The popup of a row that works (0.16.39)

Reported on 2026-12-26: the popup of a subagent showed for a split second, and a long popup had to be
scrolled, which closes it.
- **Cause.** Every repaint of a row makes VS Code build the row's popup anew (`IconLabel.setupHover`
  disposes the old one), and with a still mouse it does not come back. The spinner repainted each
  child row five times a second. A repaint of a chat also redraws its child rows, and a root render
  redraws all of them. A repaint in the half second before a popup opens keeps it from opening.
- **Fewer repaints.** The icon turns by CSS. The grey text of a row is repainted at most every 10 s
  (`TEXT_REPAINT_MS`), its popup text at most every 30 s. Subagents of a chat keep the order on
  screen; they came sorted by their last write, and each swap was a root render.
- **The open popup.** VS Code calls `resolveTreeItem` when a popup opens, once per paint of the row
  and only for a markdown text (`getTreeItem` turns plain texts into one). A click on a row without a
  command calls it too, so sections and groups are left out. `_holdRow()` then keeps the row and the rows above it from being
  repainted for grey text or popup text. A change of name, icon or menu still shows at once.
  `releaseHover()` paints what waited. VS Code reports no closing popup, so the hold ends with the
  next popup, another tab in front, the window losing the focus, or after 2 min
  (`HOVER_HOLD_MS`). Child rows that come or go wait 30 s at most (`HOVER_CHILDREN_MS`).
- **What still closes it.** A chat that comes, goes or moves in the list, and a changed badge.
  Going from a child row back to its chat gives no new signal, so there the 2 min count from the
  popup of the child row.
- **Height.** VS Code cuts a popup at half the window height (`_maxHeightRatioRelativeToWindow`) and
  500 px of text width, and gives an extension no setting for either. `_item()` therefore puts values
  that belong together on one line. A window 1103 px high leaves 551 px.
- `tests/spinnertest.js` covers the hold and the order of the child rows.

### Loading bar and sections that opened again (0.16.11)

Two complaints from 2026-12-06: the loading bar over the Chats list showed every few seconds, and
sections the user had closed opened again, all of them every half hour or so.
- **Loading bar.** VS Code 1.147 wraps every `getChildren` of a custom tree in
  `withProgress({ location: viewId })` with no delay, so each root render shows the bar for as long
  as the build takes. Every transcript write asked for a root render: the Agent View log of
  2026-12-03 to 2026-12-06 counted about 116,000 root renders, one every two seconds.
- **Sections.** VS Code keeps a closed row closed only while its tree lives. A new tree takes each
  row's own `collapsibleState`, and every section row said `Expanded`. Three tree rebuilds by the
  watchdog in those days reopened all sections at once. A section left empty for a moment came back
  open the same way. `reveal()` also opens every row above its target, so the selection following
  the open chat reopened the chat's section on each tab switch.

Since 0.16.11:
- **In-place updates.** `refresh()` builds the list in `_buildRoot()` without touching the tree.
  When the same rows stand in the same order and nesting, `_patch()` copies the new fields onto the
  rows VS Code already shows and fires only the rows whose label, description, tooltip, icon,
  context value, URI or command changed (a tooltip alone at most every 30 s, since 0.16.37, and grey text alone at most every 10 s, since 0.16.39). A leaf repaint fetches no children, so no bar shows. A
  row that came, went or moved still gets a root render, which builds the list anew.
- **Closed sections are stored.** `sectionStore.state.collapsed` (workspace state) lists the
  sections the user closed, written from `onDidCollapseElement` and `onDidExpandElement`. A section
  row is built `Collapsed` from it, so a reload, a rebuild or an emptied section keeps it closed.
- **Selection.** A chat in a closed section selects the section row. Opening the section moves the
  selection onto the chat. A chat row whose subagent list the user closed is no longer expanded by
  the selection either.
- Rows inside a closed section are repainted like any other. VS Code keeps them while the section
  is closed and shows them unchanged when it opens, without asking for them again.
- Each root fetch carries a number, and only the newest one replaces the rows: VS Code keeps only
  the fetch that started last. A root fetch that fails releases the renders waiting behind it, and
  a render parked behind a root fetch VS Code never makes runs once the 10 s wait is over.
- Limits: a chat row with subagent rows is no leaf, so repainting it makes VS Code fetch its
  children, and the loading bar flashes briefly. The broken-tree watchdog runs after root renders
  only, which are now rare; a reveal that fails on a broken tree still rebuilds it at once.
- Every 10 minutes the Agent View log counts root renders and in-place updates.

### The list jumped back to a working chat (0.16.12)

Complaint from 2026-12-08: while a chat worked, scrolling the Chats list down was impossible, because
the list jumped back to that chat at once, even with its section closed.
- **Cause.** `syncSelection()` revealed the open chat after every update whenever its row had child
  rows, to open a subagent list that had just appeared. VS Code's `reveal()` scrolls the list until
  the row is visible, and with 0.16.11 an update came every two seconds or so. A failed reveal also
  reset the last target, so a failing reveal ran again, and scrolled, on every update.
- **Reveal once.** The selection now goes to the open chat once per change of that chat: a tab
  switch, a new chat's first row, the chat moving into or out of a closed section, or a rebuilt
  tree. The key is the chat's row key, not the row id. A non-chat tab (a file, a diff waiting for
  approval) leaves the key and the mark alone, so coming back to the chat scrolls nothing. Closing
  the open chat's section marks the section row at once, while it is still on screen. A failed
  reveal is logged and not retried.
- `placementTarget()` strips the suffix before it reads the session id from a row id.
- **Parent rows open by themselves.** A row with child rows gets the id suffix `#rows`. VS Code
  keeps a row's open state per id and builds an unknown row from its `collapsibleState`, so a chat
  whose first subagent starts is a new row and opens without a reveal. Child row ids keep the base
  id. A subagent list the user closed is remembered per chat for the window's life
  (`provider.collapsedRows`) and built closed. Since 0.16.26 these rows are built closed and
  `collapsedRows` is gone (see "Master chats and closed subagent lists").
- **Trade-off.** When the open chat's row gains or loses child rows, VS Code builds it anew and its
  selection mark is gone until the next tab switch. Marking it again would scroll the list.

### Chats an agent opens (0.16.15)

Complaint from 2026-12-10: the PLANVEC MASTER chat opened chats that looked different (a black page
and another header), carried names the master could not match to Tom's, and landed outside the
section Tom worked in.
- **Why they looked different.** The master opened chats with the link
  `vscode://anthropic.claude-code/open?prompt=…`. Claude Code's link handler creates its panel with
  the full-editor flag, which is the black view with the other header, and only prefills the prompt.
  `claude-vscode.editor.open` without arguments opens the normal tab that **New Claude Chat** opens.
- **Why the names differed.** Chats reach each other (ListAgents, SendMessage) through the name in
  the peer registry, `~/.claude/sessions/<pid>.json`. A chat started without a name gets a derived
  one such as `coding-2d`. Agent View's names live in its own `chatNames` store and never reach the
  registry. Claude Code renames through the SDK's `rename_session` request, which another extension
  cannot send.
- **Name at start.** The CLI takes `CLAUDE_CODE_SESSION_NAME` from its environment as the registry
  name (source `user`). The extension builds each new process's environment from
  `claudeCode.environmentVariables` at launch (`resolveBinaryFor` reads the setting on every call).
  `withSessionNameEnv()` adds the entry to the global value, opens the tab, waits for the new
  registry record and removes the entry in `finally`, with retries when settings.json cannot be
  written at that moment.
- **One start at a time, across windows.** The setting is shared by every window, so a start holds
  `~/.claude/agent-view/launch.lock` from before the entry goes in until after it comes out. The
  lock is created exclusively and holds the owner's pid and time; a lock whose owner is dead, or
  that is older than 60 s, is moved aside and removed. Every chat Agent View starts by hand (the
  section **+** button, **New Claude Chat**, a closed chat opened again, the side panel) goes through
  `openClaudeChatByHand()`: it waits while another window holds the lock, because a chat started
  then would take the name, and then holds the lock itself until its own process is up (at most
  6 s), so no window puts a name into the setting while it starts.
- **A name left behind.** A window that ended mid-start, or a settings write from the model router
  built from an older read, can leave the entry in the setting; every later chat in every window
  would then start under that name. `healSessionNameEnv()` removes it at activation, a moment after
  each change of the setting and once a minute, but never while any window holds the lock.
- **Title before the first message.** A new chat has no transcript until its first message.
  `writeTitleBeforeFirstMessage()` appends a `custom-title` line to the transcript path the session
  will use. The CLI adopts it when it first writes the transcript, sends `session_title_changed`
  (the tab label follows) and skips its own generated title.
- **Finding the new process.** `waitForNewSession()` takes a new `claude-vscode` registry record
  only when its session has no transcript yet (a chat opened again has one), and its process is
  `claude`, a direct child of this extension host and created after the open (`ownClaudeProcess()`;
  on 2026-12-10 every running chat on Tom's machine had the extension host as its parent). A chat
  another window starts during the wait is never taken, whatever its name. The record is accepted
  after it has stood alone for 0.8 s. When a second new chat shows up in this window meanwhile (a
  second record, or a second new Claude tab beside the one the open produced), the request fails
  and nothing is written: Claude Code gives the plain name to whichever chat registers first, so
  the name cannot tell the two apart. When no process registers within 20 s, the tab the open
  produced is closed while it still has the default label, so a late process cannot keep the name.
- **Model and effort at the start (0.16.31).** `new --model/--effort` sends the request
  `new-claude`, which an older window refuses instead of opening the chat on the defaults. The
  window resolves the model (a menu row of `modelPicker.options` by id or label, a family name
  through `ANTHROPIC_DEFAULT_<FAMILY>_MODEL` of the settings env, the folder's files before the
  user's and a `[1m]` there kept, or a `claude-…` id; a DeepSeek row needs the model router on).
  Under the start lock it writes `model` and `effortLevel` into the window folder's
  `.claude/settings.local.json`, the settings layer that wins over the project and user files, and
  takes them out once the process has registered. A mark at `~/.claude/agent-view/launch-settings.json`
  holds what the file held before: the cleanup writes the old text back byte for byte when nobody
  wrote the file meanwhile, and otherwise removes only the start values (or puts the user's own value
  back), so a permission Claude Code saved there meanwhile stays. A window that ended mid-start
  leaves the mark; the next start, and the heal at start and once a minute in any window from
  0.16.31, puts the file back (an older window does not). Tried with Claude Code 2.1.353 on
  2026-12-20: both values hold for the process from its start, a later change of the file does not
  move a running chat, `/model` and `/effort` still switch, and a subagent keeps the effort it is
  spawned with.
  Effort max is the exception. Claude Code's settings take `effortLevel` low to xhigh only and drop
  max, which it allows for one process only. Max therefore goes into `claudeCode.environmentVariables`
  as `CLAUDE_CODE_EFFORT_LEVEL=max` beside the session name, named in the same mark, and comes out
  with it when its value is still max. That variable holds for the whole process: the chat cannot
  change its effort, its Agent tool loses the effort field, and every subagent and every `claude`
  it runs works at max; the answer says so. A variable `ANTHROPIC_MODEL` or
  `CLAUDE_CODE_EFFORT_LEVEL` the user set in `claudeCode.environmentVariables`, in VS Code's own
  environment or in the `env` of a settings file wins over the start values, so a start against one
  is refused, as is a start when the folder's file does not parse. When Claude Code opens the chat
  in another folder (a window with several folders), the answer says it runs on the defaults.
  Every Claude Code process that starts in that folder during the few seconds of a start takes the
  values too: a chat from Claude Code's own New Session button, a `claude` in a terminal, a
  `claude -p` another chat runs without `--model` or `--effort`. Effort max reaches every chat VS
  Code starts in those seconds. Claude Code writes the effort of each answer as a top-level `effort` on the
  assistant record (parse state version 4); `list` shows it with the row's model. Before the first
  answer a chat shows what it was started on, kept in memory per session with its pid
  (`launchedWith`): a process Claude Code starts again by itself runs on the default effort, and an
  open tab without a process shows no effort. A chat that worked during a window reload gets both
  values back (see "Chats go on after a window reload").
  An Antigravity model id carries its effort (`gemini-4-carbon-high`, label "Gemini Carbon (High)"),
  so `--effort` picks the row of the family the model names, also beside a model of the family's
  name without levels; with an effort the request is `new-antigravity-effort`, which an older window
  refuses instead of ignoring the effort.
- **Tab binding.** The rows match tabs to sessions by title, and a new tab is titled "Claude Code"
  until its first message. `boundTabs` ties the tab opened here to its session until its label
  changes to something else, so the row shows the chat's name once and the tab counts as open.
- **Request inbox.** `tools/chats.mjs` is copied to `~/.claude/agent-view/chats.mjs` when its text
  changes. It writes `<id>.json` into `~/.claude/agent-view/requests/` with the requester's session
  id, cwd and pid, then polls for `<id>.result.json`. Every window watches the folder
  (`agentRequests.js`). A window claims a request at once when its tabs hold the requesting chat or
  its Claude Code runs that chat's process (a process check, so a hidden view does not matter); a
  window open on the requester's folder after 5 s, one open on a folder above it half a second
  later per level, so the closest window wins; any window after 9 s. The delays leave room for a
  process check that starts PowerShell cold.
- **Claiming.** A claim is `<id>.claim`, created exclusively. A rename does not work here: on
  Windows two processes that opened a file before either renamed it both succeed, and a test with
  two processes saw one request carried out twice. The window touches the claim file every 2 s while
  it works, and the tool keeps waiting while the file is fresh (up to 5 minutes). A request no window
  took within 20 s is given up: the tool creates the claim file itself, so no window opens the chat
  after the tool reported a failure. A window whose claim succeeds but finds the request file
  already gone (another window finished it and removed its claim) skips it. A `new` request older
  than 4 minutes when its turn comes is refused. Requests, answers and stray files older than
  10 minutes are removed.
- **Answers from the live list.** `list`, `rename`, `move` and `archive` build the list afresh
  (`provider.currentListing()`), because a hidden Chats view does not render. `--chat` matches an id
  or an id start of at least 8 characters, then a shown name (a tab label Claude Code shortened
  matches the full title), then an address. A string that is one chat's name and another chat's
  address is refused.
- **Antigravity chats for agents.** The hub (`hub_<port>.json`) serves both
  `product.v1.ConversationService` and `exa.language_server_pb.LanguageServerService`, checked on
  2026-12-18 against Antigravity's language server 2.41.2 with own test conversations.
  `CreateConversation` takes `title`, `projectId`, `model` (a `modelId` from
  `GetCascadeModelConfigData`, such as `gemini-4-neon-high`) and `prompt: [{ text }]`; with a prompt
  the conversation starts at once. `SendUserCascadeMessage` takes `cascadeId` (the conversation id),
  `items: [{ text }]` and `deliveryStrategy: MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE`, which queues a
  message behind a running turn; it answers in about 20 ms, before the turn runs. Field names came
  from the protobuf descriptors inside `language_server.exe`. `read` parses
  `brain/<id>/.system_generated/logs/transcript.jsonl` from its last 8 MB: answers are `MODEL` /
  `PLANNER_RESPONSE` steps with text. A chat counts as answered when such a step follows the newest
  `USER_INPUT` and is its last `MODEL` step: a progress note followed by tool steps is no answer.
  Without a live hub nothing is "done", because the index then reads every chat as idle. An idle
  chat without an answer is "stopped" (a cancelled turn, a model error). `wait` runs `read` every
  5 s in the tool, by the chat's id after the first answer, and wants "done" or "stopped" twice in
  a row, so a message queued behind a turn that just ended is not missed. `new --kind antigravity`
  goes to the window as its own request `new-antigravity`, so a window from before 0.16.21 refuses
  it instead of opening a Claude chat. A create call that timed out looks for a new conversation
  under the same title before it reports a failure. The conversation is not opened in Antigravity's
  window.
- **Archive.** `archive` runs `archiveChats()`, the same function as the Archive click and Archive
  Section: the key goes into `archivedChats` (this window's workspace state) and, with
  `archive.collectOpenItems` on, the chat is queued for the archive worker. It refuses the requester
  itself (`from.sessionId`) and a chat whose state is `running`, `question` or `background`. A
  Claude chat whose tab sits in another window or the side panel shows here as `claude-closed`; its
  state comes from `stateOf()` with Claude Code's registry status. `list` gets every chat with its
  `archived` flag, and the tool drops the archived ones unless `--archived` is given.
- **Section.** Without `--section` the new chat goes to the requester's section; a name is matched
  without regard to case; a missing section is refused with the list of sections. Since 0.16.24 a
  section inside another one is named by its path (see "Sections inside sections").
- **Limits.** A rename of a running chat changes Agent View's name and the transcript title, but not
  the registry name, so the chat keeps its old address until it is reopened; `list` prints both. A
  chat started with Claude Code's own buttons in another window during the second or two of a start
  takes the name, and the chat Agent View opened gets an address with a suffix; the answer names
  that address.
- **Tests.** Tests that read the real Claude folder set `AGENT_VIEW_AGENT_REQUESTS=off`, so they
  neither install the tool there nor answer a real master chat's requests.

### What archived chats leave open (0.16.17)

Chats piled up in the sections because archiving one felt like losing its context. Five archived
chats were measured against the repository and Claude's notes: nearly every decision and finding was
recorded there already. What existed only in the chats were questions the agent had asked and nobody
answered, and work set for later. Claude Code deletes a transcript after `cleanupPeriodDays` (30
unless set) whether the chat is archived or not, so those items had a deadline nobody saw.

`archiveItems.js` keeps them. It is off unless `openEditorsTools.archive.collectOpenItems` is on,
because each archived chat costs one Claude run.

- **Queue.** `Archive Chat` and `Archive All Chats in Section` write one job file per chat into
  `~/.claude/agent-view/archive/queue`: the row key, the transcript (a local file, or host and path
  for a remote chat), the section, and the workspace. Files, as with agent requests: every window
  shares them, and a window that closes loses nothing.
- **Worker.** One process drains the queue: the editor's own binary run as Node
  (`ELECTRON_RUN_AS_NODE`), detached and hidden, so a long transcript never holds up the window.
  `worker.lock` is created exclusively, holds the worker's process id and a random token, and is
  touched every 20 s. A second worker that finds it exits. A lock nobody touched for three minutes
  is taken over only when its process is gone as well, because a worker that parses a transcript of
  several hundred megabytes, or a machine that slept, misses beats and still runs. After two hours
  the process id is no longer believed. Before each chat the worker checks that the token in the
  file is its own and stops when it is not; it deletes the lock only while it owns it. A window
  starts the worker on archive, at startup and every five minutes while the queue holds a chat that
  is due, whatever the setting says by then. One run reads no chat twice. A chat that leaves the
  archive is taken off the queue and its open items leave the list.
- **Digest.** The transcript is streamed and reduced to the user's messages in full, the agent's
  text shortened and tool calls as one line. Tool output, subagent transcripts and what the harness
  injects stay out. A question dialog keeps its question and the chosen answer, because an
  unanswered one is exactly what the run looks for. Claude, Codex and Antigravity transcripts each
  have a reader. The digest goes to `digests/` only when the run found something open, and it is
  deleted once the chat's last item is ticked off or dismissed, or the chat leaves the archive
  (0.16.18). Kept for every chat, digests would pile up by the thousand with nobody reading them.
  The worker also removes, under its lock, every digest no open item points to, which clears the
  ones earlier versions kept. A delete never leaves the archive folder, whatever the list names.
- **Extract.** One `claude -p` run with the digest on standard input: `--tools Read,Grep,Glob`,
  `--setting-sources user` (the account in use, no project settings), `--settings` with
  `disableAllHooks` (no hooks at all), `--strict-mcp-config`, `--no-session-persistence` and
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. It starts in an empty folder (`run/`) and may read the
  workspace folders and the project's notes to drop what was settled since.
  `--permission-mode manual` keeps the read tools inside those folders even when the user's own
  default is auto mode: a headless run cannot ask, so a read anywhere else is refused (checked live:
  a file in an added folder was read, one beside it was refused). It lists at most fifteen items. A
  failed run leaves the chat queued, waits 30 minutes and gives up after three tries. A usage limit
  stops the whole run instead: every queued chat waits an hour and none loses a try. A remote
  transcript comes over ssh with compression and a 15 minute limit.
- **Shown as text.** Item texts come out of a transcript, so the tooltip adds them with
  `appendText`: a link or a command in them stays letters. The click passes the item alone, since a
  row that points back at its group cannot be compared when the tree is patched.
- **List.** `open-items.json` holds every item with its chat, section, workspace and state. An item
  belongs to the workspace it was archived in, because section ids do. An item with scope `*` shows in
  every workspace: `tools/project-docs-tidy/tidy.mjs` files its weekly pull request that way, with a
  note under `notes/` as the file a click opens. Such an item also comes once as a notification
  (0.16.19): `notifyToolItems` runs at start, after each change of the list and when a window comes
  to the front. Only the window in front claims an item, by creating `notes/<id>.notified` with `wx`,
  so of several open windows only one shows it. Its button opens the item's `context` when that is an
  https link, else the note. Once the item is closed or gone the mark is deleted (after 10 seconds, and
  never while the list does not parse), so an item that opens again comes again. Tests that read the
  real transcripts set `AGENT_VIEW_ARCHIVE_DIR` to a temporary folder, so they write no mark into the
  real list. A second run for the same
  chat replaces what was open and leaves closed items closed. `log.jsonl` has one line per chat:
  what was found, where the digest is, what the run cost.
- **Tree.** A section's first child is "N open items" (since 0.16.26 below its master chats),
  closed until opened, with one row per item.
  It is not a chat row: a drop on it does nothing, and it has no row key.
- **Not done on purpose.** The run writes no file in the project. Up to 0.16.24 it wrote no memory
  note either; since 0.16.25 it saves checked facts (see "Whole chats and their facts").
- **Tests.** `tests/archiveitemstest.js`; Claude and ssh are stand-in processes.

### Open items close themselves (0.16.23)

The list only grew. On 2026-12-18 it held items a chat's own last report had called finished, and
items another chat had settled hours later: a release that the steering chat published after the
user's go. Three causes, each with its own fix.

- **The digest hid the report.** A chat that works for a steering chat sends its report with
  `SendMessage`, and the digest showed that call as `[tool SendMessage: ]`. The message text is now
  an agent part at full length. The last 20,000 characters of a chat also stay at the first level
  of shortening however long the chat is, because the end says what is open.
- **The extract did not weigh the last report.** What the agent said after the user's last message
  goes into the prompt a second time, in a `<final_report>` block. When it says that nothing is
  open, the prompt tells Claude to list nothing the report covers, including a limit of its checks,
  a step it tells the user to take and a step it hands to the steering chat. An unanswered
  question, work the report does not cover and a follow-up set for a later day still become items.
- **Nothing looked at an item again.** `itemsCheck.js` gathers evidence per open item:
  - the end of its own chat (from the digest), only for items filed before this version
    (`extract` below 2). The extract now reads the last report itself; an item it files all the
    same is one the report does not cover, and a second model reading the same report must not
    overrule that;
  - fact lines from `gh` and `git`: the state of a pull request named by link or by "PR #n", a
    release named by link or by version next to a repository, a branch (local, and its pull
    requests), and whether a path exists. Every value comes out of a transcript, so it is matched
    against a narrow pattern and passed as an argument without a shell. A path cut at a space can
    only show that something exists; "does not exist" needs a path between backticks or quotes.
    A bare number that two of the repositories in question know gives no fact, because nobody
    can tell which one the item means. 120 lookups per run at most; an item whose lookups no
    longer fit waits for the next run, because half its facts would be another evidence, and the
    items looked at longest ago come first, so the limit never hits the same items every run.
    A pull request's title stands behind the statement as `[title: …]` and is left out when a
    quote is compared: its author typed it;
  - messages other chats wrote since the item came up. The last 8 MB of every Claude transcript
    changed in that time are read (measured on 79 chats of 16 days: the last 18 hours of the
    median chat, about a second for all of them), plus the summary and last report the archive
    log keeps of each chat it read. A chat that steers others is never archived, so reading only
    archived chats would miss the one that settles most items. A message is taken when it shares
    at least three of the item's distinctive words, one of them a name or a number, carrying a
    fifth of their weight; a word few messages hold weighs more. Six messages per item at most.
    A message whose start stands in the item's own digest is left out: the report a chat sent
    with `SendMessage` stands in the steering chat's transcript too, and a fork carries the whole
    chat under a new id. Without that, a chat's own report came back as "another chat's" word.
- **The verdict.** One `claude -p` run without tools per six items, ten runs per worker run at
  most, on `openEditorsTools.archive.recheckModel` (Haiku unless set). It answers done or open and
  must quote the words that settle the item. `quoteHolds` then looks for the quote in that item's
  evidence, word for word and in one piece, inside one fact line, the own end or one message. A
  quote with words left out fails, because the word left out may be the "not". Of a fact line
  most must be quoted ("exists on this machine" is not "does not exist on this machine"). A quote
  from another chat must share a word with the item, so the closing line every chat ends on
  ("Fertig, nichts offen") settles no item of another chat, and it must not stand in the item's
  own digest: a steering chat that passes a report on speaks the own chat's words. Of the own
  end only the last report counts, the text after the last message of the user or the steering
  chat; an earlier "nothing open" was followed by more work. An item whose quote fails stays
  open. A failed run, an answer without verdicts and an item the answer leaves out close nothing
  and mark nothing as checked.
- **When.** For a chat's fresh items before they are filed, so an item that is settled already
  never shows; such an item is kept as done with its reason. For the whole list after each worker
  run that read a chat, and when `recheck.request.json` asks for it (`chats.mjs items recheck`). An
  item is put to the model again only when its evidence changed (`checked.hash`), so an archive
  with nothing new costs no run. A usage limit skips the recheck. A recheck that stops with an
  error writes the error into its result file, so `chats.mjs items recheck` ends with it and does
  not wait for a run that is over.
- **The list is never written from a failed read.** `readItems` answers "no items" when the file
  cannot be read, which is right for showing it. Every change that writes the list back reads it
  with `readItemsToChange`: it waits for a scanner that holds the file, and stops the change when
  the read still fails. Before that, one such moment would have left only the current chat's
  items in the list. A file that is no list is kept as `open-items.json.unreadable`.
- **What never closes.** An item that names a later day, in its text or in the `due` field the
  extract fills, is not looked at before that day. A day without a year counts only after a word
  that announces it ("ab dem 30.12.", "from 30.12.", "due 30.12."), because "3.12." alone is as
  often a version.
  An item someone set back to open (`noAutoClose`) stays open. Items a tool filed are that tool's.
- **For agents.** `chats.mjs items list | done | dismiss | reopen | recheck` go through the request
  folder like the other commands. A closed item carries `closedBy` (user, agent, recheck, archive)
  and `closedWhy`, and `items list` prints both.
- **Tests.** `tests/archiveitemstest.js` (cases t to y) and `tests/agentchatstest.js` (case 16);
  Claude, `gh` and `git` are stand-in processes.

### Sections inside sections (0.16.24)

- **State.** Each entry of `sectionStore.state.sections` carries `parent` (null at the top level).
  The array stays flat; its order is the order among the sections of one parent. `load()` puts a
  section back at the top level when its parent is gone, is itself, or closes a ring of sections
  inside each other: such a section is reached from the top by nothing, and its chats would vanish
  with it. A window running an older Agent View drops `parent` on its next save.
- **Tree.** Only top-level sections go to the root; every other section node sits once in its
  parent's `subagentItems`, after the "N open items" group and before the chats, with
  `parentItem` set like a chat's. Ids stay `section:<id>`, so a moved section keeps its
  open-or-closed state; the move changes the tree's shape, and `_patch` falls back to a root
  render. A nested section has `contextValue` `chatSectionInner`, which only **Move to Top Level**
  tells apart. The description counts its own chats ("empty" only with no chats and no sections
  inside), the sections inside it, and the open items of it and all sections inside it. Each item
  is listed only in its own section's group, so the sum on a parent is the only place it counts
  twice, as a total.
- **Drop.** A section dropped on a section, or on any row inside one (`sectionOfTarget` walks up
  `parentItem`), goes inside it, last (`nest`). A drop on any row below the sections (a chat, the
  loose open items, the archived chats) or on empty space takes it to the top level, last
  (`moveToEnd`). A drop on itself or on a section inside it is refused (`isWithin`). A section or a
  chat dragged together with a section around it stays where it is in that one. The order among
  neighbours changes through **Move Up** and **Move Down** (`shift`): VS Code tells a drop which
  row it landed on, not above or below it, so one gesture cannot both nest and reorder.
- **Delete and archive.** `remove()` moves the sections directly inside the deleted one up to its
  own parent. **Archive All Chats in Section** takes the chats of every section inside it too
  (`familyOf`), and its question says so.
- **Selection.** A chat whose section sits inside a closed section marks the outermost closed
  section row: `reveal()` opens every row above its target, so revealing the chat or the inner
  section would open the section the user closed.
- **For agents.** `sectionName()` is the path ("SIDEPROJECTS / ZENCNC"); for top-level sections it
  is the name, so answers and stored open items of flat lists read as before. `--section` takes a
  path (slashes, spaces around them and case do not matter), a name only one section has, or a
  section id; a name sections in different places share is refused with the paths, and of
  sections with the same path the first in the order wins, as before sections nested. **New
  Section**, **New Section Inside…** and **Rename Section** refuse "/" and a second section of the
  same name beside it, as the agent commands do. `items list` names an item's section by its path
  now and falls back to the name stored at archive time when the section is gone. `list` sends
  `sections` as paths in tree order, `tree` with id, parent and depth, and `sectionId` per chat;
  the tool indents by depth and matches chats by id. `chats.mjs section new | move | rename |
  delete` refuse a name with "/", a second section of the same name in one parent, a move into
  itself or a section inside it, and a delete while a chat of the list (not archived) sits in the
  section.
- **Tests.** `tests/sectionnesttest.js` (store, tree, drop, commands, selection),
  `tests/sectionstest.js` case o5, and `tests/agentchatstest.js` (the section commands).

### Whole chats and their facts (0.16.25)

An audit on 2026-12-18 read 42 archived chats in full with independent agents and checked every
finding. The archive run had found about half of the items that were really still open. Most of the
missed ones were in text the run never saw: the digest cut each agent reply after 1500 characters,
and long chats lost their middle. The rest were kinds the prompt did not name: work the user said
they would do themselves, a defect the agent left as "separate issue, not blocking", and work built
on a branch or preview that was never merged or deployed. The audit also found facts that existed
only in the chats, such as settings that work, causes found and decisions stated.

- **Whole chat.** The first rendering level keeps every message whole. A chat that does not fit in
  one prompt (`MAX_PROMPT_CHARS`, 250,000 characters) is cut at message borders (`chunkParts`) and
  read in parts, oldest first. Each part's run gets what the runs before it returned (`<so_far>`)
  and returns the whole list again, updated. Only the run for the last part has the read tools and
  the agent's last report. A single message longer than half a part is shortened. A part whose run
  fails fails the whole chat, which is then tried again like any failed run; what the runs before
  it cost stays in the queue entry (`spentUsd`) and goes into the log line at the end. A chat of
  more than `MAX_PARTS` (12) parts, as much as the digest keeps, is read from its last 12, and
  the log line says how many were left out (`skippedParts`); without that cap one very long chat
  could hold the queue for hours.
- **Prompt.** The task list names the kinds the audit found missing, and a step the agent handed
  to the user that the result waits for (a purchase, a setting only the user can reach, a test on
  another machine). It leaves out a known limit or caveat the agent reported without a promise to
  fix it ("Grenzen", "not checked", "P3"); a test on 2026-12-19 found such notes were most of the
  items that were no items at all. It lists at most fifteen items and twelve facts: a long chat
  read in full had ten real items and the old cap of ten cut some off.
- **Item check.** A test on 2026-12-19 read the 42 chats again and a judge compared the result
  with the audit: the extract found about 85% of the real items, but about a third of what it
  filed had been settled after the chat (the project parked, a card moved to Done, the code
  changed). The extract looks only briefly. `checkItems` runs a second `claude -p` at high effort
  with the same read tools, which tries to refute each item in the memory notes, the project state
  and plan files and the code. It settles an item only on a line it quotes from a file, and
  `lineHolds` checks that the line stands in that file and that the file lies in a folder the run
  could read (drive letters compared without case). A quote under 20 characters settles nothing,
  and neither does a line that carries this chat's own fact mark: the facts are written after the
  items are filed, but a chat archived a second time finds its first facts in the notes. A
  settled item is filed as done (`closedBy: 'archive'`) with the file and the line as the reason,
  so it is on record and the user can open it again. A failed check leaves every item open. The
  older settle check (`judgeItems`, other chats and lookups) then runs on what is left.
- **Facts.** Only with a memory folder in the job (`memoryDir`) and `archive.saveFacts` on. The
  folder is the project's own beside the transcript, else the workspace's (a chat in a git worktree
  has none of its own). Codex, Antigravity and remote chats have no Claude memory folder, so their
  facts go into the workspace's: the Chats view lists only the workspace's chats, and the
  workspace's Claude chats are the ones that read them. Each fact carries a quote, and
  `evidenceHolds` drops a fact whose quote is not in the chat: a model that invents a quote has invented the fact too. A second `claude -p` run
  at high effort, with read tools on the memory folder and the workspace, tries to refute each fact
  and says where a kept one goes: an existing note, or a new note listed in an `area-*.md` note or
  in `MEMORY.md`. The check sees each quote with 1500 characters of the chat on either side
  (`contextOf`). With the quote alone it dropped correct facts in the first test run, because a
  fact said more than its few quoted words. When the chat supports only part of a fact, the check
  returns that part as `text`, and the part is saved. The check also searches READMEs, skills and
  code comments, and drops the result of one task (a count, a list, a one-off fix) unless a later
  chat must not do it again: in the test, about a third of the saved facts were written in the
  code already and some were of use for that day only. Facts are written after the items are
  checked and filed. A fact or quote with a key, a token or a password in it (`SECRET`) never
  reaches the check. A check that does not answer (a usage limit, no JSON) leaves the facts in
  the queue entry (`pendingFacts`): the chat counts as read, and a later worker run repeats only
  the fact check, up to three times, then logs `facts-failed`. `writeFact` accepts only a plain
  file name inside the memory folder. `MEMORY.md` and the `area-*.md` notes are indexes
  (`isIndexName`): a fact the check puts into one gets a note of its own listed there, and no new
  note gets an index's name. It appends to an existing note, writes a new note with `wx`, and
  skips a fact whose text any note holds already. Descriptions are written as JSON strings, which
  YAML reads with their backslashes and quotes intact. A folder without `MEMORY.md`
  gets one, because Claude Code loads a note only through it. Two facts that the check puts into
  the same new note share that note. A note the check names that is not there is created under
  that name; without any name the note is named after the fact's first words. Every saved fact
  goes to `facts.jsonl` with its quote, and the log line counts them.
- **Memory size.** Every chat loads `MEMORY.md`, and Claude Code reads only its first 200 lines;
  a note that keeps getting facts would grow without end. Three rules keep both in bounds. A new
  note is listed in the `area-*.md` note the check names. Without one it goes into `MEMORY.md`
  only while the folder has no area notes and the index has fewer than `INDEX_ROOM_LINES` (100)
  lines; else into `area-archived-chats.md`, the archive's own area note, which `MEMORY.md`
  names once (`indexFor`). In a `MEMORY.md` of 190 lines or more that line goes to the top, where
  Claude Code still reads it. A note the archive writes carries `source: agent-view-archive` in its
  frontmatter. When a fact would push such a note past `NOTE_MAX_CHARS` (6000), `condenseNote`
  has Claude write the note's text again, shorter: repeats merged, a fact dropped only when a
  later one replaces it, every name, path, number, date and link kept. The new fact is added
  after that text word for word, so the run cannot drop it. The old note goes to `notes-backup/`
  in the archive folder first. Nothing changes when the answer is too long, shorter than a third
  of the old text (at most 1500 characters asked), misses a link `](x.md)` of the old text, or
  when the note changed on disk while the run worked; the fact then gets a note of its own. An
  index is never shortened: in the review of this release a test answer of a few lines passed
  the old checks and would have dropped most links of the archive's own index. A note
  without the mark was written by hand and is never rewritten: when a fact would overfill it,
  its facts from archived chats go into one note beside it (`<name>-more.md`), which carries the
  mark and is kept short like any note of the archive. In a test against a copy of the real
  memory folder, `MEMORY.md` stayed unchanged and every new note was listed in an area note.
- **Tests.** `tests/archiveitemstest.js` cases g7b, z and zz (zz17 to zz25 for the review fixes).

### Master chats and closed subagent lists (0.16.26)

Request from 2026-12-19: a section with a master chat showed the status colours of every chat the
master chat runs, the master chat sat somewhere in the middle of its section, and every chat with a
subagent opened its subagent list by itself.

- **Master chat.** `isMasterName()` reads the row's label: the word MASTER in capitals at the start
  ("MASTER BACKEND"). "Master data cleanup", "MASTERPLAN" and "BACKEND MASTER" are no master chats. The
  chat must be filed in a section, must not be archived and must be open: a tab in this window, a
  chat that runs without a tab, or an Antigravity chat, which has no tab. A closed master chat is
  listed for as long as `closedChatHours` says and runs nothing in that time. A master chat at the
  root of the list changes nothing.
- **First row.** `buildSection()` in `_buildRoot()` puts the master chats of a section first, above
  the open items, the sections inside and the other chats. Several master chats keep their order
  by last activity among themselves.
- **No colour for the chats it runs.** A chat counts as run by a master chat when its section, or a
  section around it, holds one. `ChatDecorations.replace(pairs, muted)` stores the status of such a
  chat with the suffix `|muted`, and `provideFileDecoration()` then returns the badge and the
  tooltip without a colour, so VS Code draws the name and the badge in the list's text colour. The
  suffix makes a chat that gains or loses its master chat a changed row, which is repainted. A
  master chat always keeps its colour, also below another master chat. `decorations.replace()` moved
  below the section assignment in `_buildRoot()`, because the sections decide the colour now.
  Since 0.16.29 the chat's given name alone decides the colour (see "Quiet chats by their
  lowercase name").
- **Subagent lists start closed.** Every chat row with child rows (subagents, cross-provider
  threads, background tasks) is built `Collapsed`. A row with child rows has the id suffix `#rows`
  (see 0.16.12), so a chat whose first subagent starts is a new row and stays closed. A list the
  user opens stays open while the row keeps its child rows. A new tree builds it closed again.
  `provider.collapsedRows` is gone: there is nothing left to remember.
- **Watchdog.** A root row counted for the broken-tree watchdog when it was built `Expanded`. A
  chat row at the root is built closed now, so it counts once the user opened it (`expandedIds`
  in `register()`, cleared with each new tree). A row that left the root is forgotten there and in
  `fetchedIds`: a chat whose subagents ended and started again is a new, closed row, and the id
  from before made the watchdog rebuild a healthy tree (found in the review). A list with no open
  section and no opened subagent list gives the watchdog nothing to check; a broken tree is then
  noticed by the reveal that fails on the next tab switch.
- **Tests.** `tests/mastertest.js`; `tests/sectioncollapsetest.js` cases s1 and s2;
  `tests/rebuildtest.js` cases r0, r1 and r7.

### Items of a chat that went on in a fork (0.16.28)

On 2026-12-20 a master chat continued two chats that had stopped before their last report with
`chats.mjs fork`. Both forks finished and reported "Fertig, nichts offen" to the master chat, and
all four chats were archived. Four items of the two originals stayed open, and
`items recheck --dry-run` closed none. The check took each fork for another chat: two items found
no message of it at all, because a fork's report shares few distinctive words with an item, and
for the other two the model read the fork's "Fertig, nichts offen" as the closing line of a
different chat.

- **Which chat a fork carries on.** Claude Code marks every answer a fork copied with the session
  it came from (`requestSessionId`, or `forkedFrom.sessionId` in its own `--fork-session`), and
  Agent View's fork writes the same mark. `itemsCheck.forkOrigin()` reads a transcript from its
  start up to the first answer without the mark, the fork's first answer of its own. It returns
  the chats the transcript was forked from (a fork of a fork names both), the time of the newest
  answer it copied from each of them, and the time of its first answer of its own. A chat that is
  no fork stops at its first answer.
- **A fork that carries the chat on, and a branch.** A fork counts as the chat going on when it
  copied the chat up to the chat's last answer: the chat had stopped, and the fork took it over
  as it was. A fork taken off earlier is a branch for something else, and so is a later fork of
  that branch; its messages count as another chat's. For a fork of a fork, the fork in between
  must have stopped when it was copied too. The time of the chat's last answer comes from its
  transcript where the pass read it, else from the last answer line of its digest; while it is
  not known, no fork counts. A line the harness wrote itself, such as "API Error: …", is no
  answer here, because a fork does not mark it. Of the forks that said something, the two that
  started last are shown. On the real case both forks had copied their chat up to its last
  answer to the millisecond.
- **Cost.** Reading 231 transcripts of 45 days up to their first answer took about a second
  (measured 2026-12-20): a chat that starts with pictures has its first answer megabytes in, and a
  fork of a large chat holds all of it before its own. A finished read does not change any more,
  so `forks.json` in the archive folder keeps it, keyed by transcript path, as long as the
  transcript is there. A read that did not reach a first answer of its own, such as a fork that
  has not answered yet, is kept with the byte where it stopped, and the next pass reads on from
  there.
- **Evidence.** `loadPool()` maps each chat to its forks, with the messages each fork wrote after
  the time it copied up to. What a fork copied is not counted as the fork's messages. The task a
  fork gets when it starts comes without the tag of a message between chats; the parser reads it
  as a message of the chat that steers this one, and a subagent's report stays out. `judgeItems()`
  shows the end of each fork that carries the chat on in `<own_chat_end>`, after the chat's own
  end where that is still shown, oldest fork first. The fork's words count as the own chat's
  words: `related()` skips the fork's messages and the copies of them in other chats, such as the
  master chat's.
- **The quote.** A quote from a fork's last report closes an item only when it shares a word with
  the item, the same rule as for a message of another chat. "Fertig, nichts offen" ends every
  report and names no item. The project name in front of an item ("Project: …") does not count
  as a shared word, because most lines of the fork name the project too.
- **The last report.** The small model took "the last report" for the last message alone: one
  fork reported two removed web server routes to the master chat, said "Fertig, nichts offen",
  and later answered a note of the master chat about a cleanup run with a second "Fertig, nichts
  offen" that did not name the routes. The last report is what the agent wrote after the last
  message of the user or the steering chat. When the agent sent a report to the steering chat
  after the user's last message, and the agent's last words after each note that chat sent
  afterwards say that nothing is open, or there are none, the last report starts at the sent
  report and holds all the agent wrote from there. A note that hands out more work ends the
  earlier report: the agent's answer to it is the last report, also when the steering chat
  later asks for the state and gets no answer. Words that open with "Ich arbeite noch" or
  "Still working" never count as "nothing open". `reportOfParts()` applies the rule to parts and
  `reportSpanIn()` to a digest, which it cuts only at the lines `renderParts()` writes. A line
  `[The last report starts here]` marks the start in the evidence. The extract's `<final_report>`
  and the log's `final` use the same report, of a fork only from what the fork wrote itself.
- **After the transcript is gone.** The log line of an archived fork carries `forkOf`, `forkedAt`,
  `forkCopied` and `forkStartedAt`. When the transcript is deleted, the summary and last report the
  log kept stand in for the fork's end.
- **Result on the real case.** In dry runs with Haiku on the real transcripts, three of the four
  items closed in every run with a quote from a fork's last report. The fourth asks for the final
  report and for closing a question about the red notification badge. The master chat had closed
  that question inside the original chat before the fork, and the fork's report names the red
  dot only in passing, so the model closed that item in some runs and left it open in others.
- **Tests.** `tests/forkitemstest.js`: the case built from synthetic transcripts, a branch taken
  off while its chat went on and forked again later, a chat that stopped on an API error, notes
  that hand out more work, the cache, and the four real transcripts of 2026-12-20, read only,
  where they are on the machine.

### Quiet chats by their lowercase name (0.16.29)

Correction from 2026-12-20: some sections hold a master chat and, beside it, chats the user opened
and steers directly. Since 0.16.26 those lost their colours as well, because the master chat's
presence switched off the colour of every chat in its section.

- **Rule.** `isQuietName()` (in `chatFork.js`, so the fork name can use it) reads a chat's given
  name: a name with at least one lowercase letter and no capital letter (Unicode classes `Ll`, `Lu`
  and `Lt`) is quiet. "backend search fix" and "grüße 2" are quiet; "DHL KANBAN" and "Fix login
  bug" are not. A name without letters, or in a script without letter case such as Thai or
  Chinese, keeps its colour. The rule holds in every section and at the root, with or without a
  master chat.
- **Given names only.** A Claude chat's given name is its last `custom-title` record (written by
  `/rename`, by Agent View's rename, and by `chats.mjs new` before the first message), or else the
  name Agent View stored for it. An Antigravity chat's given name is the name Agent View stored, or
  else its annotation title. Claude Code's own `ai-title` and a title Antigravity made from the
  first message never count: about one in thirty of Claude Code's titles on this machine was
  lowercase, and those are chats the user opened. `transcriptSummary()` now passes `customTitle`
  on, and the row builders put the given name on each row as `givenName`.
- **Rename inside Claude Code.** The row showed the name Agent View stored even after a `/rename`
  in Claude Code, because the stored name came first. `namedLabel()` shows the transcript's custom
  title once one exists, so a rename to a name with capitals brings the colour back.
- **Forks.** A fork made without `--name` of a quiet chat is called "<name> (fork)" in lowercase,
  so it stays quiet; every other fork keeps "(Fork)".
- **Who names the chats.** The master-chat skill tells a master chat to open, fork and rename every
  chat with a lowercase name.
- **Code.** `_buildRoot()` builds the quiet set from `givenName`, keyed by session id for Claude
  chats and by the row key for Antigravity chats, and hands it to `decorations.replace(pairs,
  muted)`. The `|muted` suffix stays, so a rename from lowercase to a name with a capital, or back,
  repaints the row. `masterSections` and `underMaster` are gone; the master chat still sits first
  in its section.
- **Tests.** `tests/mastertest.js` cases q, a2 to a4 and c to c5; `tests/antigravitytest.js` case
  4e2; `tests/forktest.js` (fork names).

### Chats go on after a window reload (0.16.33)

**What a reload does (Claude Code 2.1.354, tried in a separate VS Code window on 2026-12-22).**

- The extension host ends and with it every Claude process of the window: tool calls, background
  agents, background shells and monitors.
- VS Code revives the tab in front of each editor group. A chat in any other tab has no process, no
  record in `~/.claude/sessions` and no message address until its tab is shown. The old `uds:`
  addresses are dead, the names stay.
- When a remembered tab is shown, Claude Code goes on with an unfinished turn by itself: the cut
  tool call gets the result "This command was cut off…", then a meta user row "Continue from where
  you left off." It refuses when the chat had loaded a skill with hooks (the bundled `claude-api`
  skill is one), after two continues of the same turn, when the newest message is older than an
  hour, after the stop button and while a question is open.
- A chat whose turn was over while a background agent or shell ran is only told about the loss and
  stays idle.
- The model is kept, the effort is not: it falls back to `modelSettings` or the default.
- Requests made with `notify_when_idle` live in the memory of both processes and are gone. Messages
  still in a chat's queue are gone too. A request to a chat that is idle already is answered at once.

**The list.** `reloadResume.js` keeps `working-chats.json` in the window's own `storageUri`: written every
10 s, 3 s after a tab closed (a chat somebody just closed must not count) and in `deactivate`, which
awaits it and also writes the notes (below). Each entry has the reason (`why`), model, effort, transcript,
start time, background tasks and the names it waits for. `pickWorking()` decides: `turn`, `background`,
`waits` (an open idle request on a working chat) and `asked` (it sent a working chat its task; it only
needs its process and address back, so it gets no note). A chat whose user stopped the last turn is left
out even when its background work still runs, and so is a chat whose tab was closed in the last seconds.
New parser fields: `idleSubs`, `askers` and `stopped`. They are optional in the disk cache, so
`PARSE_STATE_VERSION` stays and no transcript is read again.

**The start.** `claim()` runs synchronously in `register()`: it reads and deletes the list, looks at the
end of each transcript again (after a crash the list is up to ten seconds old: a chat can have finished,
asked its user or been stopped since), leaves out a chat that a terminal has resumed, and writes a note
per chat to `~/.claude/agent-view/reload-notes/<session id>.json`. `run()` then puts model and effort of
the chat in front into the folder's `settings.local.json` (the launch settings of 0.16.31, under the start
lock), and shows the hidden tabs with `claude-vscode.editor.open`, grouped by model and effort, working
chats before waiting ones. While tabs are shown (`revealing`) no chat counts as read, no "Mark as Unread"
is armed and `recentFirst` moves nothing.

**The note.** `tools/fork-start.mjs`, the SessionStart hook that forks use, prints the note as
`additionalContext`, so it stands before Claude Code's own "Continue". A detached copy watches the chat's
status in the session registry: `busy` for a second means it went on by itself (receipt `continued`); idle
for 8 s (3 s when the turn had been over) means it did not, and the note goes out as a message over the
chat's own socket (`sent`). A waiting chat's message is held until all others are up (`.go`), so its new
idle request finds them. The hook leaves a note that is newer than its own process: that process is one
the reload is about to end. It takes no note older than ten minutes (`until`), so a tab opened later wakes
nothing.

**Twice.** The list is deleted before anything starts. Chats that are not up yet stay in the file, so a
second reload in between takes them again; a chat whose note already has a receipt is taken again only
when its transcript is still unfinished. The same turn (same last answer) is started at most five times. A
list older than ten minutes starts nothing.

The extension host of the old window lives on for a second or two beside the new one. From `flush()` on
(`gone`) it writes no list, shows no tab and drops no note, takes its start values out of the settings
file and gives the start lock back. Before that, two reloads five seconds apart left the lock with the
old process, and the chat in front started on the default effort.

**Activation.** Agent View activates on `*`, and earlier when its Chats view shows. Claude Code can still
be faster (its own tab event comes first; `*` extensions followed 0.3 to 6 s later in the logs of one PC
with many extensions). For that case `flush()` leaves the notes already, and the hook stands since the
first time a chat worked: the chat in front gets its note, `claim()` finds it up and leaves it alone, and
only its effort falls back to the default. `onWebviewPanel:claudeVSCodePanel` would come early enough, but
Claude Code looks for that event in other extensions, takes such an extension for a second Claude Code
build and then no longer brings back its dead tabs after a restart of the extension host.
`tests/reloadresumetest.js` guards this.

**Limits.** Start values stand once per folder: of several editor groups that show working chats, only one
chat's effort can be given, and a second window that starts chats in the same moment holds the start lock.
The model stays right in both cases. A window without a folder has no storage and no settings file for the
values. A waiting chat in another window is not touched: Claude Code tells it that the chat "exited".
`/loop` timers end with the process.

**Other agents.** Antigravity's `agy --hub` ends with the extension host, and the new hub takes
interrupted conversations up again by itself within two seconds, on their model. Codex's `app-server` ends
as well; the restored tab loads the thread and does not go on, and the Codex extension has no command to
continue it.

- **Tests.** `tests/reloadresumetest.js`.

### Remote chats in the Claude panel (0.16.35)

The panel starts one claude process per chat and talks to it in JSON lines over
stdin and stdout. For a chat on a host that process is `tools/remote-wrapper.js`
instead. It sends the lines over ssh to `tools/remote-holder.js` on the host,
and the holder owns the real claude process.

- `remotePanel.js` changes two places in Claude Code's `extension.js` (`patchText`):
  where it answers a request of its webview and where it picks the program of a
  chat. Both ask `globalThis.__agentViewRemote` first and go on as always on
  `undefined`. `remoteClaude.prepare()` makes the change and sets that object while
  `extension.js` loads (0.16.38). VS Code calls `activate()` only when the module and
  the stored state of the extension are there, in a busy start seconds after the
  request, and a restored Claude tab makes Claude Code load meanwhile. With the change
  in `activate()`, 0.16.37 came about 0.4 s too late in four of four test starts.
- A restored tab can ask for Claude Code even before `*`. That matters only for a file
  that came unchanged, and the watcher in `register()` changes the file of an update 0.2 s
  after VS Code has moved it into place. `whereToOpen()` covers the rest: `panel`,
  `reload` (the change is in the file, the running Claude Code lacks it: `askReload`)
  or `terminal` (it does not fit, or the setting is off).
- `remote-holder.js terminal <chat>` runs a chat in a terminal. `skipFirstRun` writes
  `~/.claude.json` under the lock folder that Claude Code uses too, and leaves it alone
  when it cannot have the lock.
- `claudeProcessWrapper`, Claude Code's own setting, holds for all chats of the
  window and switches features off for local ones, so it was no way to do this.
- The panel reads history from `~/.claude/projects/<window folder>/<chat>.jsonl`.
  A remote chat has a copy there (`tools/remote-mirror.js`): the last 6 MB first,
  older pieces when the panel asks for older messages.
- A tab can start its process before its first request, and Claude Code starts
  processes that belong to no tab. `_meet` gives a new remote chat only to an
  unseen object with a `panelTab`. A tab whose next word names a local chat gives
  it back, and a tab that switches to a local chat is a local tab again (`_leave`).
- Each wrapper has an id of its own and numbers its lines. The holder counts them
  per wrapper, so a message arrives once after a drop. A wrapper that another
  window displaces hears `__taken` and ends. A message that a closing tab still
  owes goes over with a detached `remote-wrapper.js deliver`.
- The panel can start the process while it still reads the history. The wrapper
  waits for that (`Mirror.isReading`) before it says how far the copy went, and
  the holder sends only what came after it.
- After `/clear` the holder listens under the new id, so the old chat can run
  again beside it.
- An empty tab comes back after a reload with its title alone, so the title of a
  new remote chat names the host.
- `resolve_session_request` leaves out chats that a program started
  (`entrypoint: sdk-cli`), and the panel then opens an empty local chat. For
  remote chats `includeProgrammaticSessions` is true during that request.
- The panel lends model lists and settings of one tab to the next and keeps them
  for the next window. `_adopt` stops that for remote tabs.
- Claude Code can ask the program around it for a login token
  (`oauth_token_refresh`, `host_auth_token_refresh`). The panel would answer with
  the token of this PC. The wrapper refuses such a request, and `envForHost` does
  not pass on the variables that announce it.
- `/model x` in a chat writes the default of the Linux user, and with it that of
  every job there. The holder puts `model`, `effortLevel` and `fastMode` back after
  the turn (`keepSettings`).
- The holder answers requests that only the window can answer with an error after
  a minute without a window, so a turn does not hang.
- An ssh child on Windows can end without a `close` event. `whenOver` also listens
  to `exit` and `error` and gives up on a connection that says nothing for 45 s.
- A new ssh connection takes about 3 s here, and Windows ssh cannot share one.
  `tools/remote-link.js keep` is a detached program that holds one connection per
  host and starts `remote-holder.js link` at its other end. `Mux` puts many lines
  over it: each may have 256 KB on the way, they take turns, and `bulk` goes last.
  `link` starts an `attach` or `serve` process for each line. The program ends with
  VS Code, or a minute after its last user, so an update of VS Code is not held up.
- The program listens on a pipe with a random name. Name and key stand in
  `link-<version>.json` in the user's folder, because every local user can open a
  named pipe on Windows.
- It asks for a sign of life every 20 s and at once after sleep. The host side
  ends after 90 s of silence. `dial` falls back to an ssh of its own when the
  shared connection is refused or takes 12 s.
- The panel can draw a history that is not final (`session_so_far`, Claude Code uses
  it for long local chats). `_showCopy` sends the copy that way while `sync` asks the
  host. The real answer replaces it, so nothing is lost or doubled.
- A new wrapper sends the panel's first lines without waiting for the greeting of
  the holder. The holder drops a line whose number it has seen.
- `fetchAhead` keeps copies of the newest chats in `remote/ahead`. They become the
  chat's own copy at the click (`copyReady`).
- A host user in `~/.agent-view/user` gives two lists: that user's chats and those
  of the ssh login. A place `host#login` in the code means the login's own.
- "Chats go on after a window reload" leaves remote chats out: they never stopped.

## Most-recent-first ordering

`openEditorsTools.recentFirst` (default `false`) slides the editor you just activated to
the top of its group, so the list reads most-recent-first.

VS Code offers nothing for this: `explorer.openEditors.sortOrder` takes only
`editorOrder`, `alphabetical` and `fullPath`, and unpinning everything changes nothing —
pinned editors are merely forced to the front of the group, they are not a sort mode.

Pinned tabs are skipped, so your hand-sorted pinned block stays put and only the rest
reshuffles. If the `moveActiveEditor` call is ever rejected, the setting turns itself off
rather than firing on every tab switch.

## Why buttons and not a right-click menu

VS Code builds a view's header toolbar from `MenuId.ViewTitle`, filtered by the `view`
context key that every ViewPane sets to its own id — so `view/title` with
`when: view == workbench.explorer.openEditorsView` lands in the OPEN EDITORS header.

The per-row context menu is a different menu, `MenuId.OpenEditorsContext`, which is
internal: the extension-facing name `openEditorsContext` does not exist in the workbench
bundle's menu schema. No extension can add entries there. Hence: click a row to make that
editor active, then use the header button.

Because of that, all actions target the **active** editor, not the row under the cursor.

## Install

Package and install a `.vsix`, then run `Developer: Reload Window`:

```sh
npx @vscode/vsce package
code --install-extension agent-view-<version>.vsix --force
```

Copying files into a new `tuscheteam.agent-view-<version>` folder does **not**
install it. VS Code 1.139 scanned such folders while the copy was still running,
logged `Unable to read file ...package.json`, never retried, and kept loading the
version listed in `~/.vscode/extensions/extensions.json`. Check that file (or the
extension host log) after an install to see which folder actually runs.

Do **not** delete the folder without also removing its `extensions.json` entry, or
`code --install-extension` fails with `Please restart VS Code before reinstalling`.
