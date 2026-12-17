# Short replies — the part the extension cannot do

The quiet timeline (Agent View: *Restyle Claude Panel*) hides tool cards and
in-between messages. How MUCH Claude writes per reply is Claude Code
configuration, per machine. Two optional pieces, strongest first:

## 1. Output style (biggest effect)

Save as `~/.claude/output-styles/concise.md` (in this repository the file is
`tools/agent-sync/claude-output-styles/concise.md`):

```markdown
---
name: Concise
description: Short replies in plain sentences - 120 words, 6 bullets
---

Hard ceiling per reply: 120 words, 6 bullets. Write short on the FIRST pass -
replies stream to screen, so an over-long draft is already seen.
The ceiling also holds for the final report after a long run.
Exempt from the ceiling: a handover or paste-ready text the user asked for.
Write that in full sentences in short sections.

Shape: one lead line with the outcome, then bullets. Each bullet is a whole,
plain sentence that the reader understands without having seen the work:
what happened, or what they must do.
When the items do not fit in 120 words as plain sentences, report fewer items
and put the rest into a report page. Never shorten the sentences instead.
Call things by the names the reader uses. Never coin a label or a code for a
fix, check or finding and use it as if the reader knew it.
Explain a term the reader may not know in one plain sentence.
A number only when the reader needs it to judge or act. Do not count things.
Paths and commands in `inline code` only when the reader must open or type them.
One short line before the first tool call; no recaps and no closing summary.
Expand only when the user explicitly asks ("explain", "why", "walk me through").
```

Then in `~/.claude/settings.json` add:

```json
{ "outputStyle": "Concise" }
```

Applies to new chats immediately; running chats pick it up next restart.

## 2. CLAUDE.md rule (project-level reinforcement)

Add to your project's `CLAUDE.md`:

```markdown
## Replies
- First line states the state, then at most 6 bullets and 120 words in plain sentences.
- Detail goes to a report page or the commit message, not into the chat.
- Expand only when explicitly asked ("explain", "why", "walk me through").
```

## No enforcement hook

An earlier version of this page offered a Stop hook that bounced a reply over a
word count. It was removed: every long reply then appeared twice, once as the
draft and once as the shortened text. The rule works as prose.
