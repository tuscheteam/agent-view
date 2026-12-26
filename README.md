# Agent View

One panel for every AI chat in your VS Code window. Claude Code and Codex conversations become
rows in a tree view — live status, model, running subagents, with context size and API-equivalent
cost in the hover text — with
your account's rate-limit windows drawn as bars above them.

![Agent View — chats, subagents and usage bars](docs/screenshot.jpg)

## What the rows show

| Element | Meaning |
| --- | --- |
| `Opus 5.6` | The model the chat runs on, by its name in the model menu of Claude Code or Antigravity; Codex rows show the model id. A chat whose model is not known shows nothing here |
| logo in a rounded frame | A chat on another machine; the logo names its program (Claude Code or Antigravity) |
| blue `●` badge | The agent is working right now: from your message on (also while it still thinks before the first word), through tool calls, retries and hook feedback, and while background agents, workflows or monitors it waits for still run |
| orange `?` badge | The agent asked a question (or shows a plan to approve) and is blocked on your answer. Answered questions clear at once |
| green `●` badge | The agent replied and you have not read it yet. Clears when you look at the tab, or when you reply. Right-click an open chat → **Mark as Unread** makes a read chat green again, to answer later: it stays green until you open it again (after switching to another tab) or reply in it |
| child rows with a turning circle | Subagents working in the last 2 minutes, named by their spawn description, with model, total tokens, age and cost. Codex subagents appear the same way, named by the nickname Codex gave them. The rows start closed: the arrow in front of the chat shows them, and the chat's hover text says how many agents run |
| `🕘` rows | Chats whose tab was closed; click to reopen the session. The hover text says when a chat still runs without a tab here, or sits in Claude Code's own side panel |
| "N tabs without a transcript" | Open Claude tabs with nothing to list: a new chat with no message sent yet, or a chat whose transcript is no longer on this machine (Claude Code deletes chats idle longer than `cleanupPeriodDays`, 30 days unless set). Click to show or hide them |

Hover a chat for everything else: status, time of the turn or of the last activity, context in
play against the model's window (`450k/1.0M`: the last request's input + cache), tokens, cost,
host of a remote chat, archived or not. The cost is what the session's answers (subagents
included) would cost at the list prices of the API; a Claude subscription is not billed this way.
A model without a known price shows as unknown.

The list is one history of both tools, newest first: open and closed Claude chats and
Codex chats, ordered by their last activity the way Claude Code's and Codex's own
histories order them. Claude chats come from Claude Code's transcripts, and a tab is
matched to its chat through the session Claude Code saved for that tab (read from VS
Code's state database, so a window reload sees exactly what the last session left).
A tab whose title matches no transcript never borrows another chat's row; only a tab
that still reads "Claude Code" may take a brand-new chat's untitled transcript, and only
a transcript Claude Code's VS Code extension wrote: `claude -p` runs that another tool
starts (a Codex chat running reviews, a script) never land on a tab. A
label Claude Code shortened ("Service worker registrat…") matches by prefix, as in
Claude Code itself. A chat at work sorts as current even while its transcript sits
still through a long tool call. Chats that Claude Code's history archives are left
out unless they run right now.

## Sections

The list is one history by recency. Sections are folders on top of it: drag a
chat onto a section node, or right-click it and pick **Move to Section…**, and
the chat leaves the flat list and sits under that section. Every other chat
stays where it was, so a list without sections looks exactly as before.

**Master chats.** A chat whose name starts with the word MASTER in capitals
("MASTER BACKEND") is the first row of its section while it is open. A master
chat names every chat it opens in lowercase only ("backend search fix"). A chat
whose given name has lowercase letters and not one capital keeps its status
badge and loses its colour: its name stays in the list's text colour, wherever
it sits. A given name is one you or an agent set (`/rename`, **Rename Chat…**,
`chats.mjs`); a title Claude Code or Antigravity made up itself never counts.
Every other chat turns blue, green or orange as before, also in a section with
a master chat. Rename a chat with a capital letter and its colour is back.

**Archive Chat** (right-click) takes a chat out of the list. A row at the bottom,
"N archived chats", shows them again; right-click one and choose **Unarchive
Chat** to keep it. An archived chat also comes back by itself when you type a
message in it (a Codex thread: when it is used again), or when you open it
from **Open Claude Session** or the Codex thread picker. Task notifications and
compaction summaries do not count as a message. **Archive All Chats in
Section** (right-click a section) archives every chat there that is not still
working, after one question.

**Open items (optional, off by default).** Claude Code deletes a transcript
after 30 days, archived or not, so a question the agent asked and nobody
answered goes with it. With `openEditorsTools.archive.collectOpenItems` on,
each chat you archive is read once in the background: Claude lists which
questions and follow-ups are still open. They appear as an "N open items" row
at the top of the chat's section, below a master chat if the section has one. Click an item to read a digest of its chat
(your messages in full, the agent's shortened, tool calls as one line); tick
it off, dismiss it, or copy it into a new chat. The digest is kept only while
its chat has an open item. The run uses your Claude account, has read-only tools that reach
only the workspace folders and the project's notes, and writes nothing into
your project. A chat you take back out of the archive takes its items with
it. **Collect Open Items from Archived Chats…** in the command palette does
the same for chats you archived earlier.

The whole chat is read, a long one in parts. A second run looks in the
memory notes, the project's plans and the code for each item before it is
filed: an item settled after the chat (the work done, dropped or overtaken)
is filed as done, with the line that shows it. The same run also keeps what
the chat found out or decided that is written down nowhere else, such as a
cause found, a setting that works or a decision you stated. A fact is kept
only when it quotes the chat word for word, and a second run checks it
against the memory notes and the project before it goes into Claude Code's
memory notes for the project, so later chats know it. Every saved fact is
listed in `~/.claude/agent-view/archive/facts.jsonl`. The memory stays
small enough to load: a new note is listed in an area note, not in
`MEMORY.md`, and a note the archive wrote that would grow past about 6000
characters is written again shorter (the old one is kept under
`~/.claude/agent-view/archive/notes-backup`). Notes you wrote yourself,
`MEMORY.md` and the area notes are never rewritten. A fact with a key, a
token or a password in it is never saved.
`openEditorsTools.archive.saveFacts` turns this off.

Items close themselves once they are settled, so the list does not only grow.
After each archived chat, and when a chat runs `chats.mjs items recheck`,
every open item is held against three things: the last report of its own
chat, facts a machine can look up (the state of a pull request, a release or
a branch on GitHub through `gh`, whether a path the item names exists), and
what your other chats wrote since. A small model
(`openEditorsTools.archive.recheckModel`, Haiku unless set) closes an item
only with words copied from that evidence; everything else stays open. An
item that names a later day ("from 30.12.") is not looked at before that day.
A chat that stopped and went on in a fork counts as one chat: work the fork
finished closes the items of the chat it came from, when the fork's last
report names that work. A fork taken off while its chat went on counts as
another chat. The last report also holds the message a chat sent to the chat
that steers it, when that chat only answered with a note.
`chats.mjs items list` shows each closed item with the reason, and an item
you open again with `items reopen` is never closed automatically again.

An item that a tool files for every
workspace, such as the weekly tidy of the project files, also comes once as a
VS Code notification; when it carries a pull request link, its button opens it.

**Fork** (right-click a Claude or Antigravity chat) opens a new chat that
carries the whole conversation so far and goes on by itself; the original stays
as it is. The fork sits in the same section under "<name> (Fork)" and opens in
front. A chat that is working is forked at its last finished answer. A Claude
fork is a copy of the chat's transcript under a new session id, the copy Claude
Code's own fork writes, with its subagent transcripts and the file backups that
rewind uses; an Antigravity fork comes from Antigravity's hub.

**New Section** in the view's title bar creates one. Right-click a section to
rename or delete it; deleting a section puts its chats back in the history and
touches nothing else. A section outlives its chats: close a chat and reopen it
and it returns to its section.

Sections can hold sections. **New Section Inside…** (right-click a section)
makes one inside it. Drag a section onto another section, or onto any row
inside it, and it moves in with its chats and the sections inside it; drag it
onto the chat list below the sections and it goes back to the top level.
**Move Section to…** and **Move to Top Level** do the same from the keyboard,
and **Move Up** and **Move Down** change the order among its neighbours. A
section shows the open items of its own chats; a section with sections inside
also says how many it holds and what all of them together left open. Deleting
a section moves the sections inside it up one level. **Archive All Chats in
Section** on such a section archives the chats of the sections inside it too,
and says so before it starts.

VS Code's tree for the list can break: stale rows sit over a black gap, and a
click answers "Actual command not found". Agent View notices when the list
stops loading the rows of an open section or an open subagent list, or when it
cannot select the open chat, and rebuilds the tree. Running chats keep running, and no window reload is needed.
**Rebuild Chats View** in the view's `...` menu does the same by hand.

## Chats an agent opens

A Claude chat that steers other chats (a master chat) can open, name and file
chats the same way you do. Agent View installs a small tool for it at
`~/.claude/agent-view/chats.mjs`:

```
node ~/.claude/agent-view/chats.mjs list [--archived]
node ~/.claude/agent-view/chats.mjs new --name "review studio" [--section "CAD ENGINE" | --no-section] [--model "<model>"] [--effort <effort>]
node ~/.claude/agent-view/chats.mjs rename --chat "<name or session id>" --name "<new name>"
node ~/.claude/agent-view/chats.mjs move --chat "<name or session id>" (--section "<section>" | --no-section)
node ~/.claude/agent-view/chats.mjs archive --chat "<name or session id>"
node ~/.claude/agent-view/chats.mjs new --kind antigravity --name "<name>" [--section "<section>" | --no-section] [--model "<model>" [--effort <effort>]] [--message-file <file>]
node ~/.claude/agent-view/chats.mjs new --host <machine> --name "<name>" --message-file <file> [--section "<section>" | --no-section] [--model "<model>"] [--effort <effort>]
node ~/.claude/agent-view/chats.mjs move --chat "<name or id>" --host <machine> [--leave-files]
node ~/.claude/agent-view/chats.mjs send --chat "<name or id>" --message-file <file>
node ~/.claude/agent-view/chats.mjs read --chat "<name or id>" [--last N]
node ~/.claude/agent-view/chats.mjs wait --chat "<name or id>" [--until idle] [--timeout <minutes>]
node ~/.claude/agent-view/chats.mjs fork --chat "<name or id>" [--name "<name>"] [--section "<section>" | --no-section] [--message-file <file>]
node ~/.claude/agent-view/chats.mjs items list [--open] [--all]
node ~/.claude/agent-view/chats.mjs items done <id> | dismiss <id> | reopen <id>
node ~/.claude/agent-view/chats.mjs items recheck [--dry-run]
node ~/.claude/agent-view/chats.mjs section new --name "<name>" [--parent "<section>"]
node ~/.claude/agent-view/chats.mjs section move --section "<section>" (--parent "<section>" | --top)
node ~/.claude/agent-view/chats.mjs section rename --section "<section>" --name "<new name>"
node ~/.claude/agent-view/chats.mjs section delete --section "<section>"
```

- **new** opens a normal Claude tab, the same one **New Claude Chat** opens,
  under the given name. A name in lowercase only keeps the chat's status
  without colour (see "Master chats" above). The chat lands in the master chat's own section unless
  `--section` names another one or `--no-section` puts it in the history. The
  tab you were on stays in front. The new chat waits for its first message; the
  answer names the address the master sends it to with SendMessage.
- **--model** and **--effort** start a new chat on another model or effort than
  your settings give every chat. A Claude chat takes a model of its model menu
  by id or label (`"Fable 5.2"`), a family name (`fable`, `opus`, `sonnet`,
  `haiku`) or a Claude model id, and an effort of `low`, `medium`, `high`,
  `xhigh` or `max`. The chat can still switch with `/model` and `/effort`, and
  its subagents keep the effort they are spawned with. Max is the exception:
  Claude Code allows it only for one process, so it holds for the chat's whole
  process and for every subagent it starts, and `/effort` cannot change it. A
  chat that works while the window reloads gets its model and effort back; an
  idle one starts again on your default effort. The values stand in the
  `.claude/settings.local.json` of the window's folder for the few seconds of
  the start (max in `claudeCode.environmentVariables`), and a `claude` started
  in that folder in those seconds takes them too. An Antigravity model
  carries its effort in its name: `--model "Gemini Carbon (High)"`, or
  `--model "Gemini Carbon" --effort high`.
- **list** shows the chats by section with the names you see, and next to each
  the address other chats reach it under and the model and effort it runs on.
  A section inside another one is listed below it, indented. Archived chats are
  left out, as in the panel; `--archived` lists them too, marked as archived.
- **--section** names a section by its name. A section inside another one is
  named by its path, `"SIDEPROJECTS/ZENCNC"`, or by its own name when no other
  section has that name; a name two sections share is refused with both paths.
- **section** makes, moves, renames and deletes sections. `section move` puts
  a section into another one (`--parent`) or back to the top level (`--top`),
  with its chats and the sections inside it; a section never goes into itself
  or a section inside it. `section delete` removes a section that holds no
  chat of the list any more: its archived chats then belong to no section, and
  the sections inside it move up one level.
- **rename** and **move** do what **Rename Chat…** and **Move to Section…** do.
- **archive** does what **Archive** does, digest and open items included when
  that setting is on. A Claude or Antigravity chat that is working, waits for
  an answer or waits for its background agents stays, and the tool says why.
  The asking chat cannot archive itself.
- **items** is the list of open items. `items list` shows this workspace's
  items with their ids, and the closed ones with who closed them and why
  (`--open` leaves those out, `--all` adds other workspaces). `items done` and
  `items dismiss` tick an item off like the buttons in the panel, and
  `items reopen` brings one back; an id may be shortened to its first
  characters. `items recheck` closes what got settled since and prints each
  closed item with its reason; `--dry-run` only says what it would close.
- **Antigravity chats** are steered through Antigravity's local hub, without
  opening them in Antigravity's window. `new --kind antigravity` opens a
  conversation under the name, in the section and in the Antigravity project
  of the section's newest Antigravity chat. `--model` takes a model id or the
  name the model picker shows, and `--message-file` sends the first message.
  `send` delivers a message; a chat that is working gets it when its turn
  ends, as with Antigravity's own input box. `read` shows the chat's state and
  its last answers (`--last N`, default 1). `wait` returns once the chat is
  done (exit 0), asks a question (exit 3), the time is up (exit 4, default
  60 minutes) or its turn stopped without an answer (exit 5). A Claude chat
  runs a long `wait` as a background command, or passes `--timeout 9` or
  less, because its shell commands end after 10 minutes. A file name `-`
  reads the message from standard input.
- **Chats on another machine** (see below) are steered with the same commands,
  because SendMessage does not reach them. `new --host <machine>` starts a
  Claude chat there on its first message, with name, section, model and
  effort, and it works on when this PC is off. `list` names the machine.
  `send`, `read` and `wait` work as for Antigravity chats, with the same exit
  codes. The chat is told which chat wrote and that this is not you. When it
  asks something, `wait` ends with 3 and `send` is refused: you answer in its
  tab. A message that holds a key, or speaks of a folder that
  `.agent-view.json` calls private, is not sent.
- **move --host** does what **Move to Remote Host…** does. It stops and names
  the files when some of the chat's work is not committed; `--leave-files`
  moves the chat without them. The same holds for commits on the main
  branch, which it never pushes, and for files outside the repository.
- **fork** does what **Fork** does, for a Claude or an Antigravity chat: the
  fork lands in the original's section under "<name> (Fork)" unless `--name`,
  `--section` or `--no-section` say otherwise, and the tab you were on stays
  in front. With `--message-file` the fork starts on that message at once;
  when the message did not arrive, the tool says why and ends with exit 6.
  The answer names the fork's id and, for a Claude fork, its SendMessage
  address. Afterwards the fork is a chat like any other.
  A Claude fork gets its first message through a SessionStart hook: Claude
  Code hands the chat's own message socket only to the chat's child
  processes, so the first fork with a message adds one entry to
  `~/.claude/settings.json` that runs `~/.claude/agent-view/fork-start.mjs`.
  For every other chat it ends at once; uninstalling Agent View removes it.
  A settings file with comments gets no hook: the fork still comes, and the
  answer says its message could not go.

The tool talks to the Agent View of an open VS Code window, so it answers only
while one runs. A chat opened by a `vscode://anthropic.claude-code/open` link
still opens in Claude Code's full-editor view, with the black page and the
other header; the tool exists to replace that link.

A chat renamed while it runs keeps its old address until it is opened again;
**list** shows both.

## Chats on another machine

Long jobs belong on a server. With `openEditorsTools.remoteHosts` set to ssh
hosts, the chats those hosts ran (Claude Code transcripts under
`~/.claude/projects` there) join this list with a frame around the logo and their host in the hover text. Click
one and it opens in the Claude panel like a local chat, while its Claude Code
runs on the host. **New Remote Chat…** starts a new one there.

What such a chat does on the host:

- It goes on when the tab, the window or the PC is closed, and shows what
  happened meanwhile when it opens again. After a dropped connection it connects
  again by itself.
- A file link opens the file of the host, for reading. `@` lists the files of
  the host, and an edit shows its diff before you allow it.
- A closed chat finishes its turn and ends 15 minutes later. **Archive Chat**
  ends it at once. A chat that waits for an answer, or whose background command
  still runs, stays up for a day at most.
- VS Code keeps one ssh connection to each host open while a window runs, and
  all chats of the host share it. The last 10 chats of a host are copied to this
  PC in the background, so a click shows one at once and adds what is new. When
  the shared connection cannot be made, a chat opens one of its own.
- One window has a chat at a time: the last one that opens it. The chat ends in
  the other window and goes on there with the next message you write in it.
- A model or an effort picked in the chat holds for that chat. It changes the
  defaults of neither machine.
- Agent View copies one file to `~/.agent-view/` on the host the first time. It
  installs no service there. `rm -r ~/.agent-view` removes it.

Claude Code has no setting for this, so Agent View changes two places in Claude
Code's own `extension.js`, only while `openEditorsTools.remoteHosts` names a
host, and takes the change back when the list is empty or
`openEditorsTools.remoteChatsInPanel` is off. Local chats start as before. The
change counts from the next start of Claude Code. When Claude Code was faster
than Agent View after an update, a click on a remote chat asks for a reload of
the window, and nothing reloads by itself.

When an update of Claude Code looks different in these places, or the setting is
off, remote chats open in a terminal, and the log says so. The chat has the same
folder, model, settings and login there as in the panel. For that, Agent View
sets in Claude Code's `~/.claude.json` on the host that its first screens are
done and that the chat's folder is trusted. An `ANTHROPIC_API_KEY` of the host is
left out, there and in the panel, unless `env` below or a start command sets one.

How chats run on a host stands in `~/.agent-view/config.json` there, all of it
optional:

| Key | Meaning |
| --- | --- |
| `cwd` | the folder a new chat starts in (the home folder) |
| `model` | the model of a new chat |
| `settings` | Claude Code settings for these chats only, such as `{"effortLevel": "xhigh"}` |
| `env` | variables for the Claude Code process |
| `claude` | the program, when `claude` is not on `PATH` |
| `start` | the command that starts the helper of a chat, as a list of words with `{node}`, `{helper}` and `{sid}`, for a host that sets limits with `systemd-run` or hands over a key |
| `terminal` | the same for a chat in a terminal; it runs `{node} {helper} interactive {sid}` and ends with it |
| `list` | the folders in `~/.claude/projects` whose chats join the list, as one pattern (all) |
| `idleMinutes` | how long an idle chat without a window stays up (15) |

A line in `~/.agent-view/user` names another Linux user these chats run as; the
ssh login needs `sudo -n` to that user. The chats the login itself ran stay in the
list and go on as the login's. What each running chat does stands in
`~/.agent-view/run/<chat>.json` of its user (`status` is `idle`, `busy`,
`waiting`, or `shell` while only a background command runs), for scripts that wait until a host is quiet.

A remote chat can be renamed: right-click it, **Rename Chat…**. The name is kept
here, so it shows even when the host is off, and the host gets the same
`custom-title` record Claude Code writes itself, so its own resume list agrees.

Transcripts are read over ssh once a minute, in the background — a render
never waits on the network. A file that changed is fetched once; one untouched
is not fetched again. A transcript too large to read in full still answers with
its title, model, host and age, without token figures. A host that is off backs off and
is tried again — the row keeps its last known state meanwhile.

The host needs `node` 18 or newer, `claude` on `PATH`, a key-based ssh login,
and one working Claude login of its own. The login of this PC is never sent
there. For root Agent View sets `IS_SANDBOX=1` (Claude Code refuses
bypass-permissions as root otherwise).

**Move to Remote Host…** in the menu of a local Claude chat sends the chat to a
host, where it goes on under the same name, in the same section, with the same
model and effort. Before it starts, a question lists the branches it pushes and
the files that are not committed: those stay on this PC. The chat ends here
first; its old row is archived as "… (moved to …)". What travels is a copy of the
transcript: old tool output is left out, and so is anything that looks like a key
or a password. A chat that keeps to this PC (see below) cannot be moved, and the
message says why. A chat that works has to finish first.

## Chats that read other chats

Agent View keeps a readable version of every chat of this workspace, open or
archived: what you and the agent wrote, the newest summary the chat made of
itself, its branches, pull requests and files. Tool output is left out. They are
in `~/.claude/agent-view/chats`, and any chat can look one up by a part of its
name:

```
node ~/.claude/agent-view/chats/bin/read-chats.cjs "review studio" "slopes 3d"
node ~/.claude/agent-view/chats/bin/read-chats.cjs --list
```

Give your agents a short skill or rule that names this command, and "read chats
X and Y" works in every new chat. A new message is in the readable version
within about a minute.

A host in `openEditorsTools.remoteHosts` gets them too when its
`~/.agent-view/config.json` says `"chats": true`, and the chats that ran there
become readable here. Before a chat leaves this machine its finished text is
searched for keys and passwords. A chat with one stays here. So does a chat that
worked with files of a private folder, or that read such a chat. The workspace
names these folders in `.agent-view.json` at its root, and nothing is sent
before that file is there: `{ "privateFolders": ["finance"] }`, or `[]` for none.
Single files with private content elsewhere go into `"privateFiles": ["my-bank-notes.md"]`.
The rules look at the tool calls of a chat and of its subagents, at programs that read
such a folder, at reports made from it, and at the messages themselves: a text that
looks like bank data stays too. Where it is not clear, a chat stays on the machine.
Where the rules are not sure (a chat only listed the folder, or heard from a chat that
worked there), a Claude run on this machine (Opus, no tools) reads the messages once the
chat was quiet for ten minutes. Only when it finds no private money at all may the chat
go, and only with exactly these messages: new ones are read again first. A chat that
opened a file of the folder, or that holds a key, is never released.
`node <extension folder>/tools/chat-release.cjs --list` shows every chat that stays with
the reason; with a chat's name instead of `--list` the reader looks at that one now.
A chat on the host that asks for one that stayed is told why it is missing. A string that only
might be a key is taken out of the copy. The files there can be read only by the
user the chats run as. When you delete a transcript, its readable versions go too;
when Claude Code cleans it up after 30 days, they stay.

A chat that takes longer than a minute to look through (more for a very large file)
stays here with that reason, and the others go on. It is tried again after an hour,
then at longer intervals. A run that goes on for half an hour ends itself and the next
one goes on from there. The log of Agent View names both, and
`~/.claude/agent-view/chats/sync.log` has the details.

`openEditorsTools.readableChats.enabled` turns this off.

## Layout

On first run the extension moves the panel to the left of the editor and opens
itself there — files, then chats, then the chat you are working in. That is a
one-time move; drag things wherever you like afterwards. Two palette commands
cover the rest: **Agent View: Show Chats Panel** brings the view back if it
gets closed, and **Agent View: Arrange as Left Column** restores the layout.
*View: Move Panel to Bottom* undoes it. **Arrange Layout: Explorer | Agent View
| Claude | Codex** restores the full four-column layout in one click — Explorer
sidebar, then this panel, then a Claude group, then a Codex group.

VS Code remembers where each view was dragged, so a view added by an update can
land in a different panel than the ones you moved. **Agent View: Reset Views**
puts Chats, Usage and Leaderboard back into one panel; the extension runs it
once by itself after the update that added the Leaderboard.

`openEditorsTools.codexOpenTarget` decides where a Codex row opens: `sidebar`
loads the thread into the Codex sidebar panel, `editor` opens it as a tab in
the Codex column, and `auto` (the default) uses the sidebar panel when one is
open — including a Codex view dragged into the editor area — or when no Codex
editor tab exists yet, and opens an editor tab otherwise.

Right-click any Claude or Codex chat for **Open in Middle** and **Open in Side
Panel**. Open in Middle puts the chat in a tab in the Claude column. For a Codex
chat, Open in Side Panel loads it into Codex's own sidebar. For a Claude chat it
moves the tab into the side column: an editor column at the right edge, made on
first use at a side panel's width (30 %) and remembered per workspace. Every Claude
move is a tab move, so a chat in the middle of a turn keeps working, and its
background shells and monitors keep running. Open in Middle moves it back.
Arrange Layout keeps the side column at the right edge. A tab dragged out of the
side column by hand leaves it. The hover text of a side-column row says "side panel".

Claude Code's own side panel is not used for this. Claude Code cannot hand a running
chat between its side panel and a tab: opening a tab on a chat its side panel holds
only reveals the side panel again. A chat that got into Claude Code's side panel
through Claude Code itself says so in its hover text. Open in Middle or Open in
Side Panel on it ends that chat's process, which this window's Claude Code must have
started (checked by parent process, name and start time), and opens it as a tab.
The transcript stays. A chat at work asks first. A chat whose process runs in
another window or a terminal is never ended.

## Buttons

Claude logo — new Claude chat as an editor tab. History icon beside it — reopen any past Claude
session. Codex logo — new Codex agent, placed next to your chats. Second history icon — open any
past Codex conversation in a tab. Refresh — re-read everything and refetch usage.

## Leaderboard

The Leaderboard panel shows AI Stupid Level's current OpenAI and Anthropic
models in two compact columns: reasoning and coding. It asks the API
sparingly: five local-time refresh slots per day (`08:00`, `11:00`,
`14:00`, `17:00`, `20:00`), two calls per slot, with the calls spaced apart for
the 1/minute limit. The API needs a key of a paid plan
([prices](https://aistupidlevel.info/pricing)): the free keys no longer
work and answer `402 plan_required`, and the panel then keeps the
last board it got. Run **Agent View: Set AI Stupid Level API Key** once; the key
is stored in VS Code SecretStorage, not in settings.
If VS Code keeps the new view hidden after an update, run **Agent View: Show
Leaderboard Panel**.

The rank colour names the provider: white for OpenAI, orange for Anthropic,
whose `claude-` prefix is dropped in the cell (hover a row for the full name),
and DeepSeek's logo blue for DeepSeek, whose `deepseek-` prefix is dropped the same way. Only the DeepSeek model the model router
serves is listed (`deepseek-v4-flash`), and only while the router is on;
`openEditorsTools.leaderboard.showDeepSeek` set to `always` or `never`
overrides that. Source, schedule, freshness and remaining quota sit behind the
view's info button.

VS Code gives every pane a 120 px minimum body, which leaves dead space under
the five Usage bars. Collapse the Usage pane (or hide it from its context
menu) and the bars move to the top of the Leaderboard pane, where they take
exactly the height they need; expand Usage again and they move back.

## Subagent recommendation

After every leaderboard refresh — and once at startup when a coding column is
already cached — the extension writes `~/.agent-view/subagent-recommendation.json`.
It names the best-scoring coding model per provider, one for Claude and one for
Codex, so an orchestrator picks its subagent model from the board instead of a
line in your memory that goes stale the next time the ranking moves.

`openEditorsTools.subagentExcludeModels` (default `["claude-fable-*",
"claude-mythos-*", "gpt-*astra*"]`) lists names the file never recommends:
flagship models priced for the orchestrator seat, not for fan-out. An entry
with `*` is a pattern that covers every version; any other entry blocks that
exact name. A change applies on the next
refresh, no reload. `openEditorsTools.subagentRecommendation.enabled` set to
`false` stops the file from being written. DeepSeek is never recommended.

Point your orchestrator at the file. One line in `CLAUDE.md` or `AGENTS.md`:

> For subagents, read `~/.agent-view/subagent-recommendation.json` and use
> `claude.model` (Claude orchestrator) or `codex.model` (Codex orchestrator) as
> the subagent model.

## Model router: OpenRouter models in Claude Code (optional, off by default)

With the router on, any Claude Code chat can switch to an OpenRouter model such as
DeepSeek V4 Flash through Claude Code's own model menu (`/model`), and back to Claude
in the same chat. Claude models keep using your Claude login; only the OpenRouter
model is billed to your OpenRouter account.

Setup:

1. Create a key at [openrouter.ai/settings/keys](https://openrouter.ai/settings/keys)
   and add credit.
2. Command palette → **Agent View: Set OpenRouter API Key**. The key lives in VS Code's
   secret storage. An `OPENROUTER_API_KEY` environment variable works too.
3. Command palette → **Agent View: Model Router: Turn On / Off**.
4. Open a new Claude chat (chats that were already open keep their old connection
   until reopened). The model menu now lists DeepSeek V4 Flash.

How it works: Agent View runs a small server on `127.0.0.1:47861` and points Claude
Code's VS Code chats at it (`ANTHROPIC_BASE_URL` in `claudeCode.environmentVariables`,
written only while the router answers). Requests for `claude-*` models pass through
to Anthropic unchanged. Requests for `vendor/model` names go to OpenRouter with:

- **zero data retention** required (`provider.zdr`), no training on prompts;
- providers headquartered in China, Hong Kong or Singapore excluded, and providers
  without a known headquarters, plus `openEditorsTools.modelRouter.ignoredProviders`;
- only providers that passed a live check: reasoning stays out of the answer, tool
  calls work, prompt cache hits. The check runs on the 16 cheapest providers for
  coding work (mostly cache reads) and re-runs weekly in the background (a few
  cents). Each request lists the qualified providers fastest first, by OpenRouter's
  median output tokens per second of the last 30 minutes (refreshed every ten
  minutes; providers without a figure come last). A provider whose prompt cache
  never hit in the check comes after all others. A chat stays on the provider that
  served it while that provider's cache is warm, so a new fastest provider takes
  over only after a pause.

The composer's effort level reaches the provider as `reasoning.effort`.
Claude Code sends it as `output_config.effort`, a field OpenRouter ignores, so the
router copies it over and drops the original. OpenRouter knows three depths:
`low`, `medium` and `high`. The levels `Extra high` and `max` both arrive as
`high`.

When no provider qualifies, a request is refused with a message instead of
letting OpenRouter choose; **Model Router: Re-check OpenRouter Providers** runs
the check again. A provider that rejects a request another provider then serves is skipped on
this machine for 14 days. One that is only busy (HTTP 429 or 5xx) rests for five
minutes.

Web search in a DeepSeek chat runs on Claude (`claude-sonnet-5`), because only
Anthropic can run that server tool. In the Chats panel a chat whose current model
is DeepSeek shows the DeepSeek logo, and the cost in its hover text is the amount OpenRouter actually
billed. **Model Router: Status** shows the port, key, provider order and the last
requests; **Model Router: Re-check OpenRouter Providers** re-runs the check.

Limits and trade-offs:

- Picking a model from Claude Code's model menu can write it into
  `~/.claude/settings.json` as the global default, and every chat that sits on
  "Default" follows it — chats you never switched then run DeepSeek too. Agent
  View guards against that: when a menu pick makes an OpenRouter model the
  global default, the previous default is put back and a message says so, while
  the chat the pick was made in keeps its model
  (`openEditorsTools.modelRouter.defaultModelGuard`, on by default). The
  `/model <id>` command applies to that session only.
- A wrong or expired OpenRouter key comes back as a clear message, never as a
  Claude login prompt.

- DeepSeek V4.1 Flash reads images and PDFs. A bare `deepseek` subagent model id resolves to it at the router.
  with a tool) reach it as a one-line note; switch to a Claude model to look at them.
- With any base URL other than Anthropic's, Claude Code sends the full conversation
  with every request, for Claude models too. The prompt cache keeps the cost the
  same; uploads are larger.
- When Claude Code already uses another gateway, Bedrock, Vertex or Foundry
  (`ANTHROPIC_BASE_URL` or `CLAUDE_CODE_USE_*` in VS Code's environment, in the
  `env` block of `~/.claude/settings.json`, or in `claudeCode.environmentVariables`),
  the router stays out and says so once.

Turning the router off, closing VS Code or uninstalling Agent View removes the
environment entry and the model menu rows, so Claude Code falls back to talking
to Anthropic directly. A `claude` started in a terminal never goes through the
router.

### Switching it all off

Every feature beyond the chat list has a switch in Settings (search
`openEditorsTools`). For a setup without DeepSeek: leave
`modelRouter.enabled` off, and the leaderboard shows no DeepSeek row
(`leaderboard.showDeepSeek` `auto`). Set `leaderboard.showDeepSeek` to
`never` to hide it even while the router runs.

## Accounts: several Claude subscriptions (optional, off by default)

For people with more than one Claude subscription, for example a second Ultra
account for the days after the first one has used its week. With one account
leave it off: there is nothing to switch.

Turn on **`openEditorsTools.accounts.enabled`** (or run **Agent View: Show
Accounts Panel**). The **Accounts** panel lists the account you signed in with
(`/login`) and every account you added, each with its weekly bar and its Fable
bar (Fable has its own weekly limit). An added account's Fable bar fills after
its first Fable reply through the model router. The account in use carries an
orange rule on its left. A note about an account's figures (how old they are,
why none shows yet) sits in the tooltip of a clock right of its name. The panel
itself has no buttons: **+** (Add Claude Account), the eye and **Refresh** sit
in its title bar, and a
right-click on an account opens **Use This Account**, **Rename Account...** and
**Remove Account...**.

- **+** opens a terminal that runs `claude setup-token`. Sign in in
  the browser with the account to add. Agent View reads the token from the
  terminal, checks it with Anthropic, stores it in VS Code's credential store
  and closes the terminal. Where the terminal output cannot be read, a password
  box asks you to paste the token. **Cancel** stops a sign-in you abandoned.
  When no token could be stored, the terminal stays open with the token in it.
- **Use This Account** switches every Claude Code chat to that account. Agent View writes the
  token as `CLAUDE_CODE_OAUTH_TOKEN` into the `env` block of
  `~/.claude/settings.json`; using the `/login` account takes it out again. New
  chats start on the new account at once, open chats after **Reload Window**
  (chats at work go on after it, see "Chats go on after a window reload").
  Chats, skills, settings and
  memory stay where they are: nothing is copied, and old chats continue on the
  new account.
- When the account in use has spent its week (or its 5-hour window), the panel
  says so and offers an account that still has room.
- While an added account runs the chats, Claude Code does not renew the
  `/login` token. The `/login` row then keeps its last figure, and its clock says
  how old it is; **Refresh** cannot read a new one. A window whose reset has passed
  reads 0 %. The figure updates once chats run on that account again.
- **Rename Account...** and **Remove Account...** exist for added accounts.
  Remove does not revoke the token; it stays valid for its year.
- The eye in the title bar blurs every account name (for a screenshot or a
  shared screen) until it is pressed again. The blurred rows hold placeholder
  text, so the names cannot be read back from the pixels; the Usage bars say
  "Added account" meanwhile.
- A token you put into the settings by hand shows as "not in this list", with
  **Add it to the list**; a switch asks before it would overwrite it.
- Turning the panel off, or uninstalling Agent View, leaves Claude Code on the
  account in use; Agent View offers to go back to `/login`, and an uninstall
  removes a token the panel wrote.

While an added account is in use, the Claude bar in Usage and Leaderboard shows
that account. A token from `claude setup-token` may only run chats; Anthropic
may refuse it the usage lookup. Its bar then comes from the rate-limit figures
on its replies, which the model router records; without the router it fills in
once the usage lookup answers. A token lasts one year.

## Quiet timeline (optional)

**Agent View: Restyle Claude Panel** collapses Claude Code's chat timeline the
way Codex renders it: tool cards (Bash IN/OUT, Write bodies) hidden, thinking
rows hidden, and only each turn's final message visible, with roomier line
spacing. It patches the stylesheet inside your installed Claude Code extension
(a `.bak` sits beside it) and re-applies itself after Claude Code updates.
**Agent View: Restore Claude Panel** puts everything back. Reload the window
after either.

How much Claude *writes* per reply is Claude Code configuration, not something
an extension can reach — see [docs/REPLY-SETUP.md](docs/REPLY-SETUP.md) for
the output style, CLAUDE.md rule and optional length hook that pair with this.

## When something looks wrong

**Agent View: Show Log** (command palette) opens a log of what the panel did —
activation, when the usage view was drawn, and every usage lookup with its
result and timing.

**Agent View: Log Open Tabs** writes one line per open tab — label, input kind
and whether the scan recognised it as Claude or Codex — into that same log.

If renames stop working after a Claude Code update, the extension re-patches
the broken call sites automatically at the next reload. To run the patch
manually, use **Agent View: Repair Claude Code Patches**; to undo it, use
**Agent View: Undo Claude Code Patches**.

Codex chat names come from `~/.codex/session_index.jsonl`, the log Codex's own window
reads, and fall back to the database only for threads the log does not name.
A chat you renamed in Codex keeps that name here even after you resume it.

`Claude token expired` in the usage rows is normal after an idle stretch: the
stored token lasts 8 hours and only Claude Code renews it. The bars come back
by themselves within a second of your next Claude message.

`as of 12m · rate-limited, next try in 6m` under the Claude bars means Anthropic
answered the usage check with HTTP 429, and the bars show the last good numbers.
Anthropic limits this check per account, and every running Claude Code chat calls
it too. Agent View then waits as long as Anthropic asks (`Retry-After`), otherwise
2 minutes, doubling up to 30. The Refresh button does not skip that wait. All VS
Code windows on the machine share one lookup through `~/.agent-view/claude-usage.json`.

## Install or update

One command per OS. It installs Agent View the first time and replaces an older
copy in place, so "already installed" needs no different line.

**macOS / Linux** (Terminal):

```sh
curl -sL -o /tmp/agent-view.vsix https://github.com/tuscheteam/agent-view/releases/latest/download/agent-view-latest.vsix && code --install-extension /tmp/agent-view.vsix --force
```

**Windows** (PowerShell):

```powershell
iwr https://github.com/tuscheteam/agent-view/releases/latest/download/agent-view-latest.vsix -OutFile $env:TEMP\agent-view.vsix; code --install-extension $env:TEMP\agent-view.vsix --force
```

If `code` is not on your PATH:

- macOS: `/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code` — or run
  *Shell Command: Install 'code' command in PATH* from the command palette once.
- Windows: `& "$env:LOCALAPPDATA\Programs\Microsoft VS Code\bin\code.cmd"`.
- VSCodium, Insiders: same path with the variant's folder name.

Then reload the window: command palette (`Cmd/Ctrl+Shift+P`) → *Developer: Reload
Window*. No terminal? Download `agent-view-latest.vsix` from
[Releases](https://github.com/tuscheteam/agent-view/releases) and use the
Extensions view → `···` → *Install from VSIX…*.

Sideloaded extensions do not auto-update. Click *Watch → Custom → Releases* on
the repo to hear about new versions.

### First run

1. Command palette → **Agent View: Set OpenRouter API Key**. The key is the
   friend's own (a shared key bills the owner).
2. **Agent View: Model Router** on (Config → `openEditorsTools.modelRouter.enabled`).
   Chats opened from then on list the DeepSeek models in `/model`.
3. If the "deepseek subagents" offer appears, choose **Re-apply**. It patches
   Claude Code's own binary once per Claude Code version.
4. Open the Agent View panel: View → Open View… → *Agent View*, or click the
   icon in the panel bar.

### Uninstall

Removes the Claude Code environment entries, the model-menu rows and the
subagent patch (standard VS Code, Insiders and VSCodium installs).

## What to know before you start

- **An idle chat's effort resets to your default after a window reload or restart**, and
  with older versions of Claude Code its model too (2.1.354 keeps the model). A chat that
  was at work gets both back. The Chats panel shows the model a chat runs on now, and its
  tooltip prints the exact `/model` line to switch back.
- **Subagents get a default model of their own** while the router is on
  (`modelRouter.subagentModel`, the cheap DeepSeek flash). A chat that names a model,
  an Opus reviewer in a Claude chat for example, keeps it. Turn on
  `modelRouter.forceSubagentModel` when nothing may bill to Claude: every subagent then
  runs the DeepSeek model, whatever a chat asks for.
- **Switching a chat between Claude and DeepSeek keeps the whole history.** One
  transcript per chat; each request carries it to whichever model is current. Two
  details differ: thinking blocks are not shared across providers (Claude's signed
  blocks stay with Claude, DeepSeek's stay with DeepSeek), and a model that cannot read
  images gets a one-line note in place of each image for that request. The transcript
  keeps the original, so switching back to a Claude model shows the image again.
- **DeepSeek V4.1 Flash 1214 reads images**; the cheaper 0731 flash used for
  subagents reads text only, and so does DeepSeek V4 Pro.
- **Your own OpenRouter key.** A shared key bills its owner.
- **The DeepSeek subagent option needs a patch** to Claude Code's own binary, which
  each Claude Code update removes; Agent View offers the re-apply while the router runs.
- **Sideloaded, so it does not auto-update.** Watch the repo's releases.

## Requirements

- VS Code ≥ 1.90
- [Claude Code](https://marketplace.visualstudio.com/items?itemName=Anthropic.claude-code) extension, signed in
- [Codex (ChatGPT)](https://marketplace.visualstudio.com/items?itemName=openai.chatgpt) extension — optional; Codex rows and buttons appear only if present

## DeepSeek chats and subagents

Three DeepSeek models sit in Claude Code's model menu while the router is on:

- **DeepSeek V4.1 Flash 1214** reads images. Use it for chats. It replaced the
  first V4.1 Flash on 2026-12-19; a chat or setting that still names
  `deepseek/deepseek-v4.1-flash` runs on 1214, and so does a subagent requested as
  `deepseek-v4.1-flash`.
- **DeepSeek V4 Flash 0731** is cheaper and text-only. A subagent requested as
  plain `deepseek` runs on it.
- **DeepSeek V4 Pro** is text-only and billed higher per token than either
  flash. Seven zero-data-retention providers serve it, so it qualifies like the
  others.

A pick from the model menu becomes the global default (Agent View puts the
previous default back, see `modelRouter.defaultModelGuard`). The Chats panel shows the model a chat runs on
now. Its tooltip names the last reply's model and the `/model` command that
switches back.

`deepseek` as a subagent model needs a small patch to Claude Code's own
binary, because the Agent tool accepts only a fixed list of model names. Every
Claude Code update ships a fresh binary without the patch. While the router is
on, Agent View notices this after an update and offers to re-apply it once per
version. The palette commands **Agent View: Claude Code: Check DeepSeek Subagent
Patch** and **Re-apply DeepSeek Subagent Patch** do the same on demand.

The patch swaps one string in place: the Agent tool's model list
`sonnet, opus, haiku, fable` becomes `deepseek, opus, haiku`, so subagents can no
longer ask for sonnet or fable. The other copies of that list in the binary stay
untouched, and the result is verified after writing. The new binary is written
next to the old one and renamed into place, so open chats keep the old binary
until they are reopened. On macOS it gets an ad-hoc signature first. Undoing
writes the original list back (`node tools/patch-claude.cjs --undo`), and
uninstalling Agent View does the same. Patching Anthropic's file is a
workaround: Anthropic support does not cover a patched binary.

## Remote-SSH

The extension runs where the chats run, so in a Remote-SSH window it has to be
installed on the remote. Either use the Extensions view → `···` → *Install from
VSIX…* while connected, or from a shell on the remote:

```sh
~/.vscode-server/bin/*/bin/code-server --install-extension agent-view-*.vsix
```

It then reads that machine's `~/.claude` and `~/.codex`, and shows only chats
running there.

## Chats go on after a window reload

A window reload ends every Claude chat of the window. Claude Code brings back only the chat
in the tab you see, and at your default effort. Agent View starts all the others again that
were at work, so you can reload while chats are running:

- **Who goes on.** A chat in the middle of a turn; a chat whose background agent, monitor or
  shell was still running (a shell counts for an hour, or when the chat started it after your
  last message, so an old dev server wakes nobody); and a chat that waits to hear from a
  working chat, such as a master chat. A chat that was idle, had asked you something or was
  stopped by you stays as it is.
- **How.** The tabs of these chats come to the front one after the other, each for half a
  second, because Claude Code starts a chat only when its tab is shown. Then the tab you had
  in front comes back, or the one you clicked meanwhile. Each chat runs on the model and
  effort it had.
- **What a chat is told.** That the window was reloaded, which of its commands, background
  agents and shells were stopped, and that it must check how far its last step got before it
  repeats it, so that a deploy or an e-mail does not go out twice. A message it had not read
  yet comes with it word for word.
- **Never twice.** Each window keeps its own list of working chats, and the list is used
  once. A window that was closed for more than ten minutes starts nothing, and a turn that
  five reloads in a row cut off waits for you.
- The same happens after a crash of VS Code, after **Restart Extensions** and when you quit
  VS Code and open it again within ten minutes.
- **Limits.** The window needs an open folder. The chat in front can start on your default
  effort when several windows reload in the same moment, when several editor groups show
  working chats, or when Claude Code starts before Agent View (it can do so while the Agent
  View panel is hidden). A chat in another window that waited for one of these chats is told that it
  "exited" and has to ask again.
- Codex and Antigravity chats are left alone. Antigravity takes its interrupted chats up
  again by itself. A Codex turn stops, and Codex offers no way to continue it from outside.

Switch it off with `openEditorsTools.chats.continueAfterReload`.

## Settings

| Setting | Default | Effect |
| --- | --- | --- |
| `openEditorsTools.codexClosedDays` | `30` | Codex chats quiet for this many days collapse into one "older Codex chats hidden" row (click it to show all). `0` lists every Codex chat |
| `openEditorsTools.remoteHosts` | `[]` | ssh hosts whose Claude Code chats join this list. Read once a minute in the background; a click opens the chat in the Claude panel |
| `openEditorsTools.remoteChatsInPanel` | `true` | Open remote chats in the Claude panel. Off: in a terminal, and Claude Code's files stay unchanged |
| `openEditorsTools.archive.collectOpenItems` | `false` | Read each archived chat once in the background, keep a digest of it and list its unanswered questions and follow-ups under its section. A few headless Claude runs per archived chat (a long chat in parts, then a check of what it found) |
| `openEditorsTools.readableChats.enabled` | `true` | Keep a readable version of every chat, so that other chats can look up what it learned |
| `openEditorsTools.archive.saveFacts` | `true` | With collectOpenItems on: also keep facts that exist only in the archived chat (quoted from it and checked) in Claude Code's memory notes of the project |
| `openEditorsTools.archive.openItemsModel` | `opus` | Model for that run, as `claude --model` takes it |
| `openEditorsTools.closedChatHours` | `720` | How long closed Claude chats stay listed. 720 hours (30 days) matches how long Claude Code keeps a transcript. `0` hides them |
| `openEditorsTools.recentFirst` | `false` | Move the editor you just activated to the top of its group |
| `openEditorsTools.codexOpenTarget` | `auto` | Where a Codex row opens: `sidebar` panel, `editor` tab, or `auto` |
| `openEditorsTools.chats.continueAfterReload` | `true` | Start every Claude chat again that was at work when the window reloaded, on its model and effort. Switching off Claude Code's own `claudeCode.continueAfterReload` switches this off too |
| `openEditorsTools.chats.showBackgroundTasks` | `true` | Spinner rows for background shells, agents, workflows and monitors a chat waits on. A shell row goes when the command ends: Claude Code appends its outcome to the task's output file, and the shell process itself is checked, so a killed wait loop stops showing as running |
| `openEditorsTools.chats.showCrossProviderSubagents` | `true` | Codex runs started from a Claude chat (and the reverse) as subagent rows |
| `openEditorsTools.leaderboard.showDeepSeek` | `auto` | DeepSeek row on the leaderboard: `auto` (while the router is on), `always`, `never` |
| `openEditorsTools.subagentRecommendation.enabled` | `true` | Write `~/.agent-view/subagent-recommendation.json` |
| `openEditorsTools.subagentExcludeModels` | `["claude-fable-*", "claude-mythos-*", "gpt-*astra*"]` | Models never recommended as subagents (`*` matches any version) |
| `openEditorsTools.claudeCodeAutoRepair` | `true` | Re-apply the chat-rename fix to new Claude Code installs at startup |
| `openEditorsTools.accounts.enabled` | `false` | Accounts panel: switch all Claude Code chats between several Claude subscriptions |
| `openEditorsTools.modelRouter.enabled` | `false` | Run the model router (OpenRouter models in Claude Code) |
| `openEditorsTools.modelRouter.pickerModels` | `["deepseek/deepseek-v4.1-flash-1214", "deepseek/deepseek-v4-flash-0731", "deepseek/deepseek-v4-pro"]` | OpenRouter models listed in Claude Code's model menu |
| `openEditorsTools.modelRouter.requireZeroDataRetention` | `true` | `false` also admits non-ZDR providers into the ranking and probes (re-check provider order for it to take effect) |
| `openEditorsTools.modelRouter.ignoredProviders` | Chinese / HK / SG providers | OpenRouter provider slugs never used |
| `openEditorsTools.modelRouter.subagentModel` | `deepseek/deepseek-v4-flash-0731` | Default model for a subagent that does not name one |
| `openEditorsTools.modelRouter.forceSubagentModel` | `false` | Force every subagent onto that model, ignoring a named model |
| `openEditorsTools.modelRouter.port` | `47861` | Local router port |
| `openEditorsTools.modelRouter.serverToolModel` | `claude-sonnet-5` | Claude model that runs web search for OpenRouter chats |
| `openEditorsTools.externalFiles.enabled` | `false` | Close local file tabs as soon as they open (e.g. from chat links) and hand them to their external OS app. Chat tabs, terminals, diffs, VS Code settings and Remote-SSH files stay in VS Code |
| `openEditorsTools.externalFiles.copyPath` | `true` | Copy the local file path to the clipboard whenever a file is redirected externally |
| `openEditorsTools.externalFiles.codeAction` | `editor` | How to handle code, config and script files (`.py`, `.js`, `.ts`, `.json`, `.ps1`, `.sh`, etc.): `editor` (Notepad / TextEdit so scripts are never executed), `reveal` (file manager), or `stay` (keep in VS Code) |
| `openEditorsTools.externalFiles.codeEditor` | `""` | Custom executable (or macOS app name) for `codeAction: "editor"` |
| `openEditorsTools.externalFiles.apps` | `{}` | Per-extension overrides (executable path, or `default`, `editor`, `reveal`, `vscode`) |
| `openEditorsTools.externalFiles.excludeFiles` | VS Code user settings & `*.code-workspace` | Basenames or globs that always stay inside VS Code |

## Privacy

Everything runs locally. Concretely, the extension:

- reads Claude Code's OAuth token from `~/.claude/.credentials.json` and sends it to exactly one
  endpoint, `https://api.anthropic.com/api/oauth/usage`, to fetch your own rate-limit numbers —
  the same call Claude Code's `/usage` makes;
- reads Claude session transcripts under `~/.claude/projects/` (local files);
- opens Codex's local thread database `~/.codex/state_5.sqlite` read-only, and spawns
  `codex app-server` locally to read rate limits — Codex handles its own credentials;
- sends your AI Stupid Level API key only to `https://aistupidlevel.info/api/v1/models`
  for the reasoning and coding leaderboard calls — one fetch per time slot across all
  your windows (windows share `~/.agent-view/leaderboard-cache.json`), so the free
  tier's ten daily calls are never exceeded by having two windows open;
- caches usage for 5 minutes; the Claude lookup is shared by all windows on the machine
  through `~/.agent-view/claude-usage.json` and backs off after a rate-limit answer;
- with the model router on: passes Claude requests to `api.anthropic.com` unchanged, sends
  requests for OpenRouter models with your OpenRouter key to `openrouter.ai`, reads
  OpenRouter's public provider lists and model cards, sends short test prompts (arithmetic
  and a weather tool call, about one cent per check) when it re-checks providers, and logs
  per-reply costs to `~/.agent-view/router-usage.jsonl` and provider checks to
  `~/.agent-view/router-providers.json`; `~/.agent-view/router-secret` lets the routers of
  several VS Code windows recognise each other. Your Claude login is never sent to OpenRouter;
- with the Accounts panel on: keeps the tokens of added Claude accounts in VS Code's credential
  store, writes the one in use into `~/.claude/settings.json`, checks a token with
  `https://api.anthropic.com/v1/messages/count_tokens` (free) or, when that check does not
  accept a setup-token, with one short `claude -p` turn on that account, and asks
  `https://api.anthropic.com/api/oauth/profile` and `/api/oauth/usage` for its name and usage.
  The model router stores the rate-limit figures of replies per token fingerprint (never the
  token) in `~/.agent-view/account-usage.json`;
- with open items on: sends each archived chat to Claude in headless `claude -p` runs (a long chat in parts, then a check of the items and facts it found)
  on your own account, and keeps the digest in `~/.claude/agent-view/archive/digests` while the chat
  has an open item. A chat on a
  remote host is read over your ssh login first. The list of open items and a log line per chat stay
  in the same folder. The check that closes settled items reads the last part of your recent Claude
  transcripts on this machine, sends the passages that speak of an open item to Claude in the same
  kind of run, and asks GitHub through your `gh` login for the pull requests, releases and branches
  an item names;
- with readable chats on: keeps what you and the agent wrote in every chat in
  `~/.claude/agent-view/chats`, and copies it over your ssh login to a remote host only when that
  host's `~/.agent-view/config.json` says `"chats": true`, never a chat with a key or a password in it;
- when you choose **Move to Remote Host…**: pushes the branches of that chat to their git remote and
  copies its transcript over your ssh login to that host, without old tool output and without keys;
- when an agent runs `chats.mjs new --host` or `chats.mjs send` for a chat on a remote host: passes its
  message and the name of the asking chat over your ssh login to that host, never one that looks as if
  it held a key;
- sends nothing anywhere else.

## Trademarks

The Claude name and logo are trademarks of Anthropic, PBC. The ChatGPT/Codex name and logo are
trademarks of OpenAI. The DeepSeek name and logo are trademarks of DeepSeek; the logo file comes
from LobeHub's icon set. They are used here to identify those products; the logo files are not
covered by this project's MIT licence, and this project is not affiliated with or endorsed by
Anthropic, OpenAI or DeepSeek.

## More

Design notes and the debugging history live in [docs/INTERNALS.md](docs/INTERNALS.md).
