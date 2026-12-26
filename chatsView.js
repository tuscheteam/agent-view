const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { promisify } = require('util');
const execFileAsync = promisify(require('child_process').execFile);
const { UsageCache, watchCredentials } = require('./usage');
const { RemoteChats, shellQuote, renameCommand } = require('./remoteChats');
const { asOwner, placeOf, helperCommand, sshEnv } = require('./tools/remote-ssh');
const { isRecent, UUID: CHAT_ID } = require('./remotePanel');
const moveChat = require('./moveChat');
const remoteWords = require('./tools/remote-words');
const { writePins, fingerprintOfText } = require('./modelPins');
const { resolveAliasedModel } = require('./router');
const { ratesFor, contextLimitOf, isRoutedModel, routerCosts, billOf, resultOf, sumOf, mergeCounts, isOwn, ownSubagents, usageContribution, formatCost, costText, UsageCount } = require('./chatCost');
const { wholeLines, subagentFiles, chatOfSubagent } = require('./tools/remote-holder');
const restyle = require('./restyle');
const claudeFix = require('./claudeFix');
const { UsageViewProvider } = require('./usageView');
const { AccountsViewProvider, NAMES_HIDDEN_CONTEXT, claudeExecutable } = require('./accountsView');
const accountsCore = require('./accounts');
const { LeaderboardCache, DEFAULT_SUBAGENT_EXCLUDE, visibleRows } = require('./leaderboard');
const { LeaderboardViewProvider, infoLines } = require('./leaderboardView');
const { AntigravityIndex, AntigravityWorkspaceState, antigravityStateOf, antigravityDir, transcriptFileOf, readReplies } = require('./antigravity');
const agentRequests = require('./agentRequests');
const archiveItems = require('./archiveItems');
const chatFork = require('./chatFork');
const { ReadableChats } = require('./readableChats');
const reloadResume = require('./reloadResume');

// A CHATS tree of our own, because the built-in OPEN EDITORS rows cannot carry
// extra information: Claude chats are createWebviewPanel("claudeVSCodePanel")
// tabs with no URI, so even a FileDecorationProvider badge has nothing to
// attach to, and MenuId.OpenEditorsContext is not exposed to extensions.
//
// The numbers come from Claude Code's own session transcripts —
// ~/.claude/projects/<slug>/<session-id>.jsonl — which carry a `custom-title`
// record holding the exact tab label, plus one `usage` block per assistant
// message. That title record is what lets us line a transcript up with a tab.

// Feature switches (package.json, all default on). Read on every use, so a
// change applies at the next refresh without a reload.
function settingOn(key) {
	return vscode.workspace.getConfiguration('openEditorsTools').get(key, true) !== false;
}

// A field JSON.stringify skips: the parse-state file never stores it.
const hidden = (obj, key, value) => Object.defineProperty(obj, key, { value, writable: true, enumerable: false, configurable: true });

// ~/.claude/projects/c--Users-alice-projects-my-app — every
// character that is not alphanumeric becomes a hyphen, drive colon and
// underscores included.
function projectDirFor(workspacePath) {
	const root = path.join(claudeConfigDir(), 'projects');
	const slug = workspacePath.replace(/[^a-zA-Z0-9]/g, '-');
	const exact = path.join(root, slug);
	if (fs.existsSync(exact)) return exact;
	// Case can differ on the drive letter depending on who reported the path.
	try {
		const match = fs.readdirSync(root).find((d) => d.toLowerCase() === slug.toLowerCase());
		if (match) return path.join(root, match);
	} catch (_) { /* no projects dir yet */ }
	return null;
}

function claudeConfigDir() {
	return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

// Streamed line by line: long-running sessions grow transcripts into the
// tens of megabytes, and
// reading those whole would spike memory every refresh.
function stampOf(record, fallback) {
	const ms = Date.parse(record.timestamp || '');
	return Number.isNaN(ms) ? fallback : ms;
}

// ── Transcript parsing ─────────────────────────────────────────────────────
// A transcript only ever grows, and the biggest ones here run to tens of
// megabytes; parsing them whole on every render cost seconds. The state below
// is everything a parse learns, so the next pass reads only what was added
// since — and it is written to disk, so a window reload carries on from where
// the last one stopped.
// 2: the state also carries the chat's first user message, which names the
// chat for the model pin.
// 3: open tool calls come from the conversation alone (states saved by 2 hold
// calls replayed from request logs), and the state carries whether the agent
// is awake.
// 4: the state carries the effort of the newest answer.
// 5: states saved by 4 hold costs at wrong rates for Fable 5.2, Opus 5.6,
// Sonnet 5.5 and Haiku 5.5.
// 6: the state holds token counts per model (UsageCount) and no price, so a
// price that changes in chatCost.js needs no new version. States saved by 5
// still load: their sum stays on screen until countInBackground() has read
// the transcript again (`old`).
const PARSE_STATE_VERSION = 6;

// Why an answer ended. These end the agent's turn; tool_use (and a record
// written before its stop reason is known) means it goes on.
const FINAL_STOPS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);
// Tools that wait for the person: a multiple-choice question, a plan to approve.
const QUESTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

function messageText(message) {
	const c = message && message.content;
	if (typeof c === 'string') return c;
	return Array.isArray(c) ? c.map((b) => (b && b.type === 'text' ? b.text || '' : '')).join('\n') : '';
}

// What a user record does to the agent, measured on 107 transcripts
// (2026-11-24): 'wake' (a prompt, a task notification, injected context, a
// tool result: an answer follows), 'end' (an interrupt, a local command's
// output: nothing follows) or null (bookkeeping such as a slash command's
// echo or the local-command caveat).
function userRecordEffect(record) {
	const message = record.message;
	if (Array.isArray(message.content) && message.content.some((b) => b && b.type === 'tool_result')) return 'wake';
	// A compaction summary quotes the old conversation, tags included; the
	// agent goes on after it.
	if (record.isCompactSummary) return 'wake';
	const text = messageText(message).trimStart();
	if (/^\[Request interrupted by user/.test(text)) return 'end';
	// Anchored: a prompt that merely mentions such a tag is still a prompt.
	if (/^(<local-command-(stdout|stderr)>|<bash-(stdout|stderr)>)/.test(text)) return 'end';
	if (/^(<local-command-caveat>|Caveat: The messages below were generated by the user while running local commands)/.test(text)) return null;
	if (/^(<command-name>|<bash-input>)/.test(text)) return null;
	return 'wake';
}

function freshParseState() {
	return {
		// What the answers used (tools/remote-holder.js).
		count: new UsageCount(),
		// The sum of a state saved by version 5, until it is counted again.
		old: null,
		pending: new Map(),
		// tool_use id -> id of the answer that made the call, and the newest
		// answer's id: calls of an older answer are leftovers of an aborted turn.
		pendingMsg: new Map(),
		lastMsgId: null,
		// True from an input or a request sent until the turn ends: the agent
		// is working even before the first answer of the turn is written.
		awake: false,
		titles: new Set(),
		customTitle: null,
		aiTitle: null,
		model: null,
		entrypoint: null,
		modelAt: 0,
		// The effort of the newest answer, as Claude Code writes it beside the
		// answer (2.1.353: a top-level "effort" on each assistant record).
		effort: null,
		effortAt: 0,
		pickedModel: null,
		pickedAt: 0,
		contextTokens: 0,
		lastStop: null,
		lastReplyAt: 0,
		lastUserAt: 0,
		lastTypedAt: 0,
		bgTasks: new Map(),
		bgFinished: new Set(),
		bgLabels: new Map(),
		toolInputs: new Map(),
		// Chats this one asked to be told about (SendMessage with
		// notify_when_idle), by the name or address it used, and chats that
		// sent it a message: what a window reload has to join again
		// (reloadResume.js). Name -> time, and name -> { from, at }.
		idleSubs: new Map(),
		askers: new Map(),
		// The person stopped the last turn and nothing came after that.
		stopped: false,
		// The byte after the last complete line that was read; skipping: it lies
		// inside a logged request body.
		offset: 0,
		skipping: false,
		// What the person typed first. It names the chat when a reload gives
		// the session a new id, which is what the model pin hangs on.
		firstUser: null,
	};
}

function addTotals(a, b) {
	return {
		input: (a.input || 0) + (b.input || 0),
		output: (a.output || 0) + (b.output || 0),
		cacheRead: (a.cacheRead || 0) + (b.cacheRead || 0),
		write5m: (a.write5m || 0) + (b.write5m || 0),
		write1h: (a.write1h || 0) + (b.write1h || 0),
	};
}

function sumsOf(st) {
	const now = resultOf(st.count);
	if (!st.old) return now;
	return { ...now, totals: addTotals(st.old.totals, now.totals), cost: (st.old.cost || 0) + now.cost, messages: (st.old.messages || 0) + now.messages, routed: Boolean(st.old.routed) || now.routed };
}

// The text of a tool_result block.
function resultText(block) {
	return typeof block.content === 'string' ? block.content
		: Array.isArray(block.content) ? block.content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n') : '';
}

// The records of one pass, applied to the state. Every field here survives a
// pass, which is what lets the next pass start at the byte offset.
function parseRecords(st, lines) {
	// tool_use id -> tool name, cleared when the matching tool_result lands.
	// Whatever is still here at EOF is what the agent is waiting on.
	const { pending, pendingMsg, titles, bgTasks, bgFinished, bgLabels, toolInputs } = st;

	for (const line of lines) {
		if (!line || line.startsWith('{"type":"api-request-blob"')) continue;
		let record;
		try { record = JSON.parse(line); } catch (_) { continue; }
		// Claude Code also logs every request body (api-request-blob): the
		// conversation so far, tool calls included. Only the chat's own records
		// speak for it, and a subagent's records (isSidechain) speak for the
		// subagent. Replayed AskUserQuestion calls kept answered questions
		// "open" for 48 hours across 107 transcripts.
		if (record.type === 'api-request-blob') continue;
		const own = (record.type === 'user' || record.type === 'assistant') && !record.isSidechain;
		if (own && record.type === 'assistant' && record.message && record.message.id && record.message.id !== st.lastMsgId) {
			// Every call is answered before the next request, so calls of an
			// older answer that are still open belong to an aborted turn.
			for (const [id, msgId] of pendingMsg) {
				if (msgId !== record.message.id) { pending.delete(id); pendingMsg.delete(id); toolInputs.delete(id); }
			}
			st.lastMsgId = record.message.id;
		}

		if (record.entrypoint) st.entrypoint = record.entrypoint;
		if (record.type === 'custom-title' && record.customTitle) { st.customTitle = record.customTitle; titles.add(record.customTitle); }
		else if (record.type === 'ai-title' && record.aiTitle) { st.aiTitle = record.aiTitle; titles.add(record.aiTitle); }

		// A confirmed model switch arrives as a user message or as a system
		// record, both carrying Claude Code's own stdout line.
		if (!record.isSidechain && line.includes('Set model to')) {
			const text = typeof record.content === 'string' ? record.content
				: record.message && typeof record.message.content === 'string' ? record.message.content : '';
			const picked = /<local-command-stdout>Set model to `([^`]+)`/.exec(text);
			if (picked) { st.pickedModel = picked[1]; st.pickedAt = stampOf(record, st.pickedAt); }
		}

		const message = record.message;
		let resultInfo = null;
		// The launch message names the task's own output file; the record that
		// follows the tool result says where. Read from the result text, not
		// guessed from the project slug, which changes case between machines.
		let resultOutputPath = null;
		if (own && message && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (block.type === 'tool_result') {
					const named = /Output is being written to:\s*(.+?)\.output/.exec(resultText(block));
					if (named) resultOutputPath = `${named[1]}.output`;
				}
				if (block.type === 'tool_use') {
					pending.set(block.id, block.name);
					pendingMsg.set(block.id, message.id || null);
					const input = block.input || {};
					toolInputs.set(block.id, {
						name: block.name,
						description: input.description || null,
						command: typeof input.command === 'string' ? input.command.slice(0, 4000) : null,
						...(block.name === 'SendMessage' && input.notify_when_idle === true && input.to ? { tellWhenIdle: String(input.to) } : {}),
					});
					if (block.name === 'TaskStop' || block.name === 'KillShell') {
						const stopped = input.task_id || input.shell_id;
						if (stopped) { bgTasks.delete(stopped); bgFinished.add(stopped); }
					}
				} else if (block.type === 'tool_result') {
					pending.delete(block.tool_use_id);
					pendingMsg.delete(block.tool_use_id);
					const asked = toolInputs.get(block.tool_use_id);
					if (asked && asked.tellWhenIdle && resultText(block).includes('Subscribed')) st.idleSubs.set(asked.tellWhenIdle, stampOf(record, 0));
					if (!resultInfo) resultInfo = asked || { name: null, description: null };
					toolInputs.delete(block.tool_use_id);
				}
			}
		}
		if (resultInfo && record.toolUseResult) {
			const task = backgroundLaunch(record.toolUseResult, resultInfo, stampOf(record, 0), resultOutputPath);
			if (task && (task.resumed || !bgFinished.has(task.id))) {
				if (task.resumed) {
					bgFinished.delete(task.id);
					if (bgLabels.has(task.id)) task.label = bgLabels.get(task.id);
				}
				delete task.resumed;
				bgLabels.set(task.id, task.label);
				bgTasks.set(task.id, task);
			}
		}
		if (line.includes('task-notification')) {
			for (const id of finishedTaskIds(record)) { bgTasks.delete(id); bgFinished.add(id); }
		}
		// The one notice an idle request brings ends it. It names the chat; a
		// request made by address has no name to match, so the oldest one ends.
		if (record.type === 'queue-operation' && record.operation === 'enqueue' && typeof record.content === 'string') {
			const told = /^\[Cross-session idle notice\] "(.+?)", which you asked/.exec(record.content);
			if (told && !st.idleSubs.delete(told[1])) {
				const byAddress = [...st.idleSubs.keys()].find((to) => to.startsWith('uds:'));
				if (byAddress) st.idleSubs.delete(byAddress);
			}
		}
		const origin = record.origin || (record.attachment && record.attachment.origin);
		if (origin && origin.kind === 'peer' && origin.name && !record.isSidechain) {
			st.askers.delete(origin.name);
			st.askers.set(String(origin.name), { from: String(origin.from || ''), at: stampOf(record, 0) });
			if (st.askers.size > 12) st.askers.delete(st.askers.keys().next().value);
		}
		if (own && message && message.role === 'assistant' && message.stop_reason !== undefined) {
			st.lastStop = message.stop_reason;
			if (message.stop_reason === 'end_turn') st.lastReplyAt = stampOf(record, st.lastReplyAt);
		}
		// Awake: from an input or a request sent until an answer ends the turn.
		// An answer is written only once it is complete, so after a prompt the
		// first record can be minutes away; until then the prompt says "working".
		if (own && record.type === 'assistant' && message) { st.awake = !FINAL_STOPS.has(message.stop_reason); st.stopped = false; }
		else if (own && record.type === 'user' && message) {
			const effect = userRecordEffect(record);
			if (effect === 'end') st.awake = false;
			else if (effect === 'wake') st.awake = true;
			if (effect === 'end') st.stopped = st.stopped || messageText(message).trimStart().startsWith('[Request interrupted by user');
			else if (effect === 'wake') st.stopped = false;
			// A prompt the person typed (not a tool result, not injected context,
			// not a task notification) starts a new turn: a call still open from
			// the last one was abandoned with it. So does an interrupt.
			if (effect === 'end' || (effect === 'wake' && !record.isMeta && !record.isCompactSummary
				&& (!record.origin || record.origin.kind === 'human')
				&& !(Array.isArray(message.content) && message.content.some((b) => b && b.type === 'tool_result')))) {
				pending.clear();
				pendingMsg.clear();
				toolInputs.clear();
			}
		} else if (record.type === 'api-request') st.awake = true;
		else if (record.type === 'system' && record.subtype === 'api_error') st.awake = true;
		else if (record.type === 'system' && record.subtype === 'local_command') st.awake = false;
		// A real turn you typed. Tool results and injected context also arrive as
		// role "user", so they are excluded — they prove nothing about reading.
		if (record.type === 'user' && !record.isMeta && !record.isSidechain && message
			&& !(Array.isArray(message.content) && message.content.some((b) => b.type === 'tool_result'))) {
			st.lastUserAt = stampOf(record, st.lastUserAt);
			// Typed by a person: task notifications and compaction summaries also
			// arrive as plain user records (an archive must not end on those).
			if ((!record.origin || record.origin.kind === 'human') && !record.isCompactSummary) st.lastTypedAt = stampOf(record, st.lastTypedAt);
			if (!st.firstUser) {
				const first = typeof message.content === 'string' ? message.content
					: Array.isArray(message.content) ? message.content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join(' ') : '';
				const cleaned = String(first).replace(/\s+/g, ' ').trim();
				if (cleaned) st.firstUser = cleaned.slice(0, 400);
			}
		}

		const answer = st.count.add(record);
		if (!answer) continue;

		// Last one wins, so the row follows a mid-chat model switch. `<synthetic>`
		// marks a replayed turn, not a model, and must not overwrite it. A
		// sidechain record is a SUBAGENT turn: it does not speak for the chat.
		if (!record.isSidechain && message.model && message.model !== '<synthetic>') { st.model = message.model; st.modelAt = stampOf(record, st.modelAt); }
		if (!record.isSidechain && typeof record.effort === 'string' && record.effort) { st.effort = record.effort; st.effortAt = stampOf(record, st.effortAt); }

		// Context in play is whatever the most recent request carried, not the
		// running total — cache reads replay the same prefix every turn.
		const [, input, , cacheRead, write5m, write1h] = answer.t;
		st.contextTokens = input + cacheRead + write5m + write1h;
	}
}

function transcriptSummary(st) {
	const sums = sumsOf(st);
	return {
		title: st.customTitle || st.aiTitle,
		// The name a person or an agent gave the chat; the ai-title is Claude
		// Code's own and never makes a chat quiet (isQuietName).
		customTitle: st.customTitle || null,
		titles: st.titles,
		entrypoint: st.entrypoint,
		model: st.model,
		modelAt: st.modelAt,
		effort: st.effort,
		effortAt: st.effortAt,
		pickedModel: st.pickedModel,
		pickedAt: st.pickedAt,
		contextTokens: st.contextTokens,
		contextLimit: contextLimitOf(st.model),
		cost: sums.cost,
		// Models without a known price: name -> answers.
		unpriced: sums.unpriced,
		// Answers a fork copied from its chat; they are counted there.
		copied: sums.copied,
		messages: sums.messages,
		totals: sums.totals,
		routed: sums.routed,
		lastStop: st.lastStop,
		lastReplyAt: st.lastReplyAt,
		lastUserAt: st.lastUserAt,
		lastTypedAt: st.lastTypedAt,
		firstUser: st.firstUser,
		pendingTools: [...st.pending.values()],
		awake: st.awake,
		backgroundTasks: [...st.bgTasks.values()],
		idleSubs: [...st.idleSubs].map(([to, at]) => ({ to, at })),
		askers: [...st.askers].map(([name, a]) => ({ name, ...a })),
		stopped: st.stopped,
	};
}

// Parse a transcript, from the beginning or from where its state left off.
// The returned summary carries the state for the next pass. A long one is read
// in pieces with a pause between them, so the window stays alive. incomplete:
// the file could not be read to its end this time.
async function readTranscript(file, seed, { bytes = undefined, pause = () => new Promise((r) => setImmediate(r)) } = {}) {
	const st = seed || freshParseState();
	let size = 0;
	try { size = fs.statSync(file).size; } catch (_) { /* gone */ }
	if (size < st.offset) {
		// The file shrank: rotated or rewritten. Start over rather than
		// stitching two unrelated histories together.
		const fresh = freshParseState();
		for (const key of Object.keys(fresh)) st[key] = fresh[key];
	}
	let incomplete = false;
	if (size > st.offset) {
		let fd;
		try {
			fd = fs.openSync(file, 'r');
			let first = true;
			for (const text of wholeLines(fd, st, size, bytes)) {
				if (!first) await pause();
				first = false;
				// One by one: a record of an unknown shape costs only itself.
				for (const line of text.split('\n')) try { parseRecords(st, [line]); } catch (_) { /* the next one */ }
			}
		} catch (_) { incomplete = true; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) { /* closed */ } }
	}
	const summary = transcriptSummary(st);
	summary.parseState = st;
	if (incomplete) summary.incomplete = true;
	return summary;
}

// What a state looks like on disk: the answers collapse into their sums, the
// maps into pairs.
function serializeState(st) {
	return {
		v: PARSE_STATE_VERSION,
		count: st.count.save(billOf),
		...(st.old ? { old: st.old } : {}),
		titles: [...st.titles],
		customTitle: st.customTitle,
		aiTitle: st.aiTitle,
		model: st.model,
		entrypoint: st.entrypoint,
		modelAt: st.modelAt,
		effort: st.effort,
		effortAt: st.effortAt,
		pickedModel: st.pickedModel,
		pickedAt: st.pickedAt,
		contextTokens: st.contextTokens,
		lastStop: st.lastStop,
		lastReplyAt: st.lastReplyAt,
		lastUserAt: st.lastUserAt,
		lastTypedAt: st.lastTypedAt,
		firstUser: st.firstUser || null,
		pending: [...st.pending],
		pendingMsg: [...st.pendingMsg],
		lastMsgId: st.lastMsgId,
		awake: st.awake,
		bgTasks: [...st.bgTasks],
		bgFinished: [...st.bgFinished],
		bgLabels: [...st.bgLabels],
		toolInputs: [...st.toolInputs],
		idleSubs: [...st.idleSubs],
		askers: [...st.askers],
		stopped: st.stopped,
		offset: st.offset,
		...(st.skipping ? { skipping: true } : {}),
	};
}

function hydrateState(saved) {
	if (!saved || (saved.v !== PARSE_STATE_VERSION && saved.v !== 5)) return null;
	const st = freshParseState();
	if (saved.v === 5) st.old = { totals: saved.totals, cost: saved.cost, messages: saved.messages, routed: saved.routed };
	else { st.count = new UsageCount(saved.count); st.old = saved.old || null; }
	st.titles = new Set(saved.titles || []);
	st.customTitle = saved.customTitle || null;
	st.aiTitle = saved.aiTitle || null;
	st.model = saved.model || null;
	st.entrypoint = saved.entrypoint || null;
	st.modelAt = saved.modelAt || 0;
	st.effort = saved.effort || null;
	st.effortAt = saved.effortAt || 0;
	st.pickedModel = saved.pickedModel || null;
	st.pickedAt = saved.pickedAt || 0;
	st.contextTokens = saved.contextTokens || 0;
	st.lastStop = saved.lastStop || null;
	st.lastReplyAt = saved.lastReplyAt || 0;
	st.lastUserAt = saved.lastUserAt || 0;
	st.lastTypedAt = saved.lastTypedAt || 0;
	st.firstUser = saved.firstUser || null;
	st.pending = new Map(saved.pending || []);
	st.pendingMsg = new Map(saved.pendingMsg || []);
	st.lastMsgId = saved.lastMsgId || null;
	st.awake = !!saved.awake;
	st.bgTasks = new Map(saved.bgTasks || []);
	st.bgFinished = new Set(saved.bgFinished || []);
	st.bgLabels = new Map(saved.bgLabels || []);
	st.toolInputs = new Map(saved.toolInputs || []);
	st.idleSubs = new Map(saved.idleSubs || []);
	st.askers = new Map(saved.askers || []);
	st.stopped = !!saved.stopped;
	// Version 5 kept the beginning of an unfinished line beside the offset.
	st.offset = Math.max(0, (saved.offset || 0) - Buffer.byteLength(saved.leftover || ''));
	st.skipping = !!saved.skipping;
	return st;
}

// ── Background tasks ───────────────────────────────────────────────────────
// Shells run with run_in_background (or moved there after their timeout),
// async agents, workflows and monitors keep working after the chat's turn
// ends. The chat resumes when a <task-notification> reports them done, so
// until then it is waiting, even with no subagent row on screen.
// A launch is recognised by the structured toolUseResult on the tool_result
// record, never by result text: a transcript that merely prints another
// chat's launch message must not gain a phantom task.
function backgroundLaunch(result, info, at, outputPath = null) {
	if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
	const description = info && info.description;
	if (result.backgroundTaskId) {
		return {
			id: String(result.backgroundTaskId),
			kind: 'shell',
			label: description || 'background command',
			command: (info && info.command) || null,
			outputPath: outputPath || null,
			startedAt: at,
		};
	}
	if (result.status === 'async_launched' && result.agentId) {
		return { id: String(result.agentId), kind: 'agent', label: result.description || description || 'background agent', startedAt: at };
	}
	if (result.status === 'async_launched' && result.taskId) {
		const workflow = result.taskType === 'local_workflow';
		return {
			id: String(result.taskId),
			kind: workflow ? 'workflow' : 'task',
			label: result.workflowName || result.summary || description || (workflow ? 'workflow' : 'background task'),
			summary: result.summary || null,
			runId: result.runId || null,
			startedAt: at,
		};
	}
	if (result.resumedAgentId) {
		return { id: String(result.resumedAgentId), kind: 'agent', label: description || 'resumed agent', startedAt: at, resumed: true };
	}
	if (result.taskId && typeof result.timeoutMs === 'number') {
		return {
			id: String(result.taskId),
			kind: 'monitor',
			label: description || 'monitor',
			startedAt: at,
			persistent: Boolean(result.persistent),
			until: result.persistent ? null : at + result.timeoutMs,
		};
	}
	return null;
}

// Task ids a record reports as finished. Notifications arrive as queue
// operations, queued_command attachments and user turns; tool results are
// skipped because they may quote another chat's notifications. Monitor events
// carry no status and "running" is a progress report, so neither ends a task.
const NOTIFICATION_RE = /<task-notification>([\s\S]*?)<\/task-notification>/g;
function finishedTaskIds(record) {
	let text = '';
	if (record.type === 'queue-operation' && typeof record.content === 'string') {
		text = record.content;
	} else if (record.type === 'attachment' && record.attachment && record.attachment.type === 'queued_command') {
		text = JSON.stringify(record.attachment);
	} else if (record.type === 'user' && record.message) {
		const content = record.message.content;
		if (typeof content === 'string') text = content;
		else if (Array.isArray(content)) text = content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
	}
	const ids = [];
	if (!text) return ids;
	for (const match of text.matchAll(NOTIFICATION_RE)) {
		const id = /<task-id>([^<\\]+)<\/task-id>/.exec(match[1]);
		const status = /<status>([a-z_]+)<\/status>/.exec(match[1]);
		if (id && status && status[1] !== 'running') ids.push(id[1].trim());
	}
	return ids;
}

// Background work dies with the process that launched it, and a UI stop
// leaves no transcript marker, so a task is shown only while its session's
// process is alive and was already alive when the task started. The age cap
// bounds what a silent UI stop can leave behind; a persistent monitor is meant
// to live as long as its session, so the cap skips it.
const BG_TASK_MAX_AGE_MS = 24 * 3600000;

// A shell's own end. Claude Code writes each background command's output to a
// file it names in the launch message and appends the outcome as the last
// line. A shell killed together with its supervisor never gets that line, and
// its empty file read as "still running" for hours. So two checks: the line
// ends the row at once, and a task whose session process has no live child
// process at all cannot be running either — a background command IS a child
// process.
const TASK_END_RE = /\[(exited with code -?\d+|killed|terminated:[^\]]*|timed out[^\]]*)\]\s*$/;

// Where a session's task files live: the folder the launch message named, or
// — for a transcript that predates that message — any folder under the tmp
// root that holds the session id. A miss is remembered for a minute: the tmp
// root holds a folder per project the CLI ever ran in.
const taskDirs = new Map();
const TASK_DIR_MISS_MS = 60000;
let tmpSlugs = { at: 0, names: [] };
function taskDirsFor(sessionId) {
	if (!sessionId) return [];
	const known = taskDirs.get(sessionId);
	if (known && (known.dirs.length || Date.now() - known.at < TASK_DIR_MISS_MS)) return known.dirs;
	const root = path.join(os.tmpdir(), 'claude');
	if (Date.now() - tmpSlugs.at > TASK_DIR_MISS_MS) {
		try { tmpSlugs = { at: Date.now(), names: fs.readdirSync(root) }; } catch (_) { tmpSlugs = { at: Date.now(), names: [] }; }
	}
	const found = [];
	for (const name of tmpSlugs.names) {
		const dir = path.join(root, name, sessionId, 'tasks');
		try {
			if (fs.statSync(dir).isDirectory()) found.push(dir);
		} catch (_) { /* another project's folder */ }
	}
	taskDirs.set(sessionId, { at: Date.now(), dirs: found });
	return found;
}

// The task's output file: the path the launch message named, else the file of
// that name in any of the session's task folders.
function taskOutputFile(task, sessionId) {
	if (task.outputPath) {
		try { if (fs.statSync(task.outputPath).isFile()) return task.outputPath; } catch (_) { /* moved */ }
	}
	for (const dir of taskDirsFor(sessionId)) {
		const file = path.join(dir, `${task.id}.output`);
		try { if (fs.statSync(file).isFile()) return file; } catch (_) { /* another folder */ }
	}
	return null;
}

// A shell that is still alive but has not written a byte for minutes is a
// wait loop, not work. A DeepSeek orchestrator leaves those behind: the
// process tree says "running" for hours while nothing happens.
const TASK_QUIET_MS = 180000;
function taskQuietFor(task, sessionId, now = Date.now()) {
	const file = taskOutputFile(task, sessionId);
	if (!file) return 0;
	try { return Math.max(0, now - fs.statSync(file).mtimeMs); } catch (_) { return 0; }
}

function shellTaskEnded(task, sessionId) {
	const file = taskOutputFile(task, sessionId);
	if (!file) return false;
	let stat;
	try { stat = fs.statSync(file); } catch (_) { return false; }
	const size = Math.min(stat.size, 400);
	if (!size) return false;
	try {
		const fd = fs.openSync(file, 'r');
		try {
			const buffer = Buffer.alloc(size);
			fs.readSync(fd, buffer, 0, size, stat.size - size);
			return TASK_END_RE.test(buffer.toString('utf8'));
		} finally { fs.closeSync(fd); }
	} catch (_) { return false; }
}

// One process tree for every row, refreshed in the background: a tree refresh
// must not wait on PowerShell, and the last tree is close enough. Only pids
// and parents are read — command lines differ in quoting and encoding between
// the shell that runs a task and the transcript.
const PROCESS_LIST_MS = 15000;
const processList = { at: 0, takenAt: 0, procs: null, pending: false };
function refreshProcessList() {
	if (processList.pending || Date.now() - processList.at < PROCESS_LIST_MS) return;
	processList.pending = true;
	const done = (text) => {
		const procs = new Map();
		if (text) {
			for (const line of text.split(/\r?\n/)) {
				const m = /^(\d+)\|(\d+)$/.exec(line.trim());
				if (m) procs.set(Number(m[1]), Number(m[2]));
			}
		}
		processList.procs = procs.size ? procs : null;
		processList.takenAt = Date.now();
		processList.at = Date.now();
		processList.pending = false;
	};
	const query = process.platform === 'win32'
		? execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
			'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)|$($_.ParentProcessId)" }'],
			{ timeout: 20000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }).then((r) => String(r.stdout || ''))
		: execFileAsync('ps', ['-Ao', 'pid=,ppid='], { timeout: 10000, maxBuffer: 16 * 1024 * 1024 })
			.then((r) => String(r.stdout || '').split('\n').map((l) => l.trim().split(/\s+/).reverse().join('|')).join('\n'));
	query.then(done).catch(() => done(null));
}

// Does this process still have a child or grandchild? A background command is
// one, however it was spelled. Null when the tree could not be read.
function hasLiveDescendants(pid) {
	if (!processList.procs) return null;
	const seen = new Set();
	const queue = [];
	for (const [child, parent] of processList.procs) if (parent === pid) queue.push(child);
	while (queue.length) {
		const next = queue.pop();
		if (seen.has(next)) continue;
		seen.add(next);
		for (const [child, parent] of processList.procs) if (parent === next) queue.push(child);
	}
	return seen.size > 0;
}

function shellTaskRunning(task, sessionId, sessionPid) {
	if (shellTaskEnded(task, sessionId)) return false;
	if (!sessionPid) return true;
	// A tree read before the task started says nothing about it.
	if (!processList.procs || processList.takenAt < task.startedAt) return true;
	const kids = hasLiveDescendants(sessionPid);
	return kids === null ? true : kids;
}

function liveBackgroundTasks(data, processStartedAt, now = Date.now(), ctx = {}) {
	if (!data || !data.backgroundTasks || !data.backgroundTasks.length) return [];
	if (processStartedAt === undefined || processStartedAt === null) return [];
	if (data.backgroundTasks.some((t) => t.kind === 'shell')) refreshProcessList();
	return data.backgroundTasks.filter((t) => t.startedAt >= processStartedAt
		&& (t.persistent || now - t.startedAt < BG_TASK_MAX_AGE_MS)
		&& (!t.until || now < t.until)
		&& (t.kind !== 'shell' || !!remoteOf(data.sessionId) || shellTaskRunning(t, data.sessionId, ctx.pid)));
}

// ── Subagents ──────────────────────────────────────────────────────────────
// Each subagent writes its own transcript under the session's directory:
//   <session>/subagents/agent-*.jsonl                (Agent-tool spawns)
//   <session>/subagents/workflows/wf_*/agent-*.jsonl (Workflow runs)
// A file still being written is a subagent still working — there is no other
// completion record to read, and none is needed: mtime within the window says
// "running", and the first line's prompt text names the agent.
const SUBAGENT_ACTIVE_MS = 120000;

// Child rows show this icon while they work. VS Code turns it with CSS, so a
// row that works needs no repaint. Up to 0.16.38 a 200 ms timer wrote the next
// frame into every child label, and each of those repaints closed the popup of
// the row under the mouse.
const WORKING_ICON = 'loading~spin';

const REFRESH_COALESCE_MS = 120;

// A requested root refresh that never lands (a throw inside getChildren, a
// disposed view) would otherwise park every later render; past this age the
// next one goes ahead.
const ROOT_PENDING_MAX_MS = 10000;
// After a row was unknown to VS Code, it is marked once more.
const REVEAL_AGAIN_MS = 1000;
// Broken-tree watchdog (see rebuildView in register): how long after a root
// render the child fetches must have arrived, how many silent renders in a row
// rebuild the tree, and the least time between two automatic rebuilds.
const TREE_CHECK_MS = 5000;
const TREE_STRIKES = 2;
const TREE_REBUILD_GAP_MS = 60000;
// Row fields an in-place update leaves alone: the row's identity, its place
// in the tree and whether VS Code shows it open (VS Code keeps that itself).
const PATCH_KEEP = new Set(['id', 'collapsibleState', 'subagentItems', 'parentItem', 'paintedTooltip', 'tooltipAt', 'paintedText', 'textAt']);
// Appended to the id of a row while it has child rows, so VS Code builds the
// row anew, open, when its first child row appears (see _buildRoot).
const PARENT_ID_SUFFIX = '#rows';
// The hover text of a running chat (tokens, cost, age) changes with every
// transcript write. A row where nothing else changed is repainted for its
// hover text at most this often.
const TOOLTIP_REPAINT_MS = 30000;
// The same for the grey text of a row (time, tokens, cost of a subagent). A
// repaint in the half second before a popup opens also keeps it from opening,
// and with one every 2 s about a third of the popups never came.
const TEXT_REPAINT_MS = 10000;
// VS Code closes the popup of a row when it repaints the row. It tells an
// extension when a popup opens (resolveTreeItem) and never when it closes, so
// the row keeps its text from then on until another popup opens, another tab
// comes to the front, the window loses the focus, or this time has passed.
const HOVER_HOLD_MS = 120000;
// A subagent or background task that comes or goes needs a root render, which
// repaints every row. While a popup is open it waits this long at most.
const HOVER_CHILDREN_MS = 30000;
const tooltipKeyOf = (item) => {
	const t = item.tooltip;
	return t && typeof t === 'object' ? `md:${t.value}` : String(t === undefined || t === null ? '' : t);
};
// Everything VS Code draws for a row in the list, as one string: two rows with
// the same key look the same, so a repaint can be skipped. The hover text is
// compared on its own (tooltipKeyOf).
function visibleKeyOf(item) {
	const icon = (i) => {
		if (!i) return '';
		if (typeof i === 'string') return i;
		if (i.id !== undefined) return `theme:${i.id}:${i.color && i.color.id ? i.color.id : ''}`;
		if (i.light || i.dark) return `pair:${icon(i.light)}|${icon(i.dark)}`;
		return `uri:${String(i)}`;
	};
	const text = (t) => (t && typeof t === 'object' ? `md:${t.value}` : String(t === undefined || t === null ? '' : t));
	const json = (v) => { try { return JSON.stringify(v); } catch (_) { return String(Math.random()); } };
	const label = item.label && typeof item.label === 'object' ? json(item.label) : String(item.label === undefined ? '' : item.label);
	const cmd = item.command ? `${item.command.command}|${json(item.command.arguments || [])}` : '';
	return [
		label, text(item.description), icon(item.iconPath), item.contextValue || '',
		item.resourceUri ? String(item.resourceUri) : '', cmd,
		item.checkboxState === undefined ? '' : json(item.checkboxState),
		item.accessibilityInformation ? json(item.accessibilityInformation) : '',
	].join('\u0001');
}
const subagentCache = new Map();
let subagentDirty = false;

// Claude Code writes agent-<id>.meta.json next to each subagent transcript at
// spawn time: {"agentType","description","workflowPhase","model",...}. The
// description is the one-line name the spawner gave the agent — a far better
// row label than a heading fished out of the prompt. The file never changes
// after spawn, so a successful parse is cached for the life of the process; a
// missing file (older Claude Code builds) or a malformed one reads as null and
// stays silent.
const subagentMetaCache = new Map();

function readSubagentMeta(transcriptFile) {
	const metaFile = transcriptFile.replace(/\.jsonl$/, '.meta.json');
	if (subagentMetaCache.has(metaFile)) return subagentMetaCache.get(metaFile);
	let meta = null;
	try {
		const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
		if (parsed && typeof parsed === 'object') meta = parsed;
	} catch (_) { /* absent or malformed — the prompt-derived name covers it */ }
	// Only a parsed meta is cached: the transcript can appear a beat before the
	// meta file during spawn, and a cached null would hide it forever.
	if (meta) subagentMetaCache.set(metaFile, meta);
	return meta;
}

// Subagents bill against the same account as the chat that spawned them, and
// their transcripts carry the same per-message `usage` and `model` fields — but
// they are separate files, so a parent chat's own transcript understates what
// the work cost.
// The description cut to a child row's width, or null.
function metaName(meta) {
	if (!meta || typeof meta.description !== 'string' || !meta.description.trim()) return null;
	const desc = meta.description.trim();
	// Same cap style as threadLabel, tighter: a child row shares its line
	// with model/tokens/age/cost.
	if (desc.length <= 40) return desc;
	let cut = desc.slice(0, 39);
	// The cut can land inside a surrogate pair; a lone high surrogate
	// renders as U+FFFD in the tree, so drop it before the ellipsis.
	if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
	return `${cut.trimEnd()}…`;
}

// A running subagent's transcript grows every few seconds, and Claude Code
// 2.1.330 writes an api-request-blob record holding the whole request body for
// every turn, so a busy workflow agent reaches tens of megabytes. Reading each
// one whole on every refresh blocked the extension host for up to 4 s (CPU
// profiles of 2026-11-30, readSubagentSummary on top), and a refresh that slow
// left the row repaints racing the root render. So a summary keeps
// its read offset and its tally, and a grown file is read from the offset on.
// The offset and the counts go into the parse-state file too, so a reload
// carries on from there. wholeLines (tools/remote-holder.js) reads in pieces
// and drops a long api-request-blob line without decoding it.
//
// A caller may still hold the previous summary, so each update is a fresh
// object. Returns null when nothing is new.
function subagentUpdate(file, stat, cached) {
	const ledgerMoved = !!(cached && cached.routed && routerCosts().mtimeMs !== cached.ledgerMtimeMs);
	// A summary built before meta.json landed must not stick for a transcript
	// that never changes again: on such a hit, re-check for the meta file once
	// per refresh and rebuild only when it has appeared.
	if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size
		&& (cached._metaApplied || !readSubagentMeta(file)) && !ledgerMoved) return null;

	// Grown in place: carry on from the stored offset. A shorter file and a
	// summary saved by version 5 (no counts) read from the start. A moved
	// router ledger only prices again what is counted already.
	const resume = !!(cached && cached.at && stat.size >= cached.at.offset);
	const summary = resume ? { ...cached, at: { ...cached.at } } : {
		mtimeMs: stat.mtimeMs,
		size: stat.size,
		model: null,
		name: null,
		// From the spawn meta file: what kind of agent this is (general-purpose,
		// Explore, workflow-subagent), which workflow phase spawned it, and the
		// model it was requested with — the transcript only knows the model once
		// the first assistant message lands.
		kind: null,
		phase: null,
		metaModel: null,
		at: { offset: 0, skipping: false },
	};
	const count = resume ? cached._count || new UsageCount(cached.count) : new UsageCount();
	hidden(summary, '_count', count);
	hidden(summary, '_promptName', resume ? cached._promptName || cached.name : null);
	if (!summary._metaApplied) {
		const meta = readSubagentMeta(file);
		summary._metaApplied = !!meta;
		if (meta) {
			if (typeof meta.agentType === 'string') summary.kind = meta.agentType;
			if (typeof meta.workflowPhase === 'string') summary.phase = meta.workflowPhase;
			if (typeof meta.model === 'string') summary.metaModel = meta.model;
			summary._metaName = metaName(meta);
		}
	}
	count.fork = summary.kind === 'fork';
	count.chat = chatOfSubagent(file);

	const consume = (text) => {
		for (const line of text.split('\n')) {
			if (!line) continue;
			// Only assistant records carry usage and the model, and the first user
			// record names the agent. Everything else, the api-request-blob records
			// above all, is skipped before JSON.parse.
			const wantUser = !summary._promptName && line.includes('"type":"user"');
			if (!wantUser && !count.wants(line)) continue;
			let record;
			try { record = JSON.parse(line); } catch (_) { continue; }
			if (record.type !== 'assistant' && record.type !== 'user') continue;
			const message = record.message;
			if (!message) continue;

			if (!summary._promptName && message.role === 'user') hidden(summary, '_promptName', promptLabel(message.content));
			// `<synthetic>` is what a replayed or cached turn reports; it is not a
			// model. A sidechain record is a SUBAGENT turn stored in the same file,
			// so its model must not become the chat's own: an Opus chat whose
			// subagent ran DeepSeek would otherwise wear the DeepSeek logo.
			if (count.add(record) && !record.isSidechain && message.model && message.model !== '<synthetic>') summary.model = message.model;
		}
	};
	const finish = () => {
		summary.mtimeMs = stat.mtimeMs;
		summary.size = stat.size;
		summary.name = summary._metaName || summary._promptName || null;
		Object.assign(summary, resultOf(count));
		summary.count = count.save(billOf);
		summary.ledgerMtimeMs = summary.routed ? routerCosts().mtimeMs : 0;
		subagentCache.set(file, summary);
		subagentDirty = true;
		return summary;
	};
	return { summary, consume, finish };
}

function readSubagentSummary(file, stat) {
	const cached = subagentCache.get(file);
	const update = subagentUpdate(file, stat, cached);
	if (!update) return cached;
	const { summary, consume, finish } = update;
	let fd;
	try {
		if (summary.at.offset < stat.size) {
			fd = fs.openSync(file, 'r');
			for (const text of wholeLines(fd, summary.at, stat.size)) consume(text);
		}
	} catch (_) {
		// Vanished or locked: keep the previous summary and try again next time.
		// The counts in memory may hold a part of this read; the saved ones do not.
		if (cached) hidden(cached, '_count', null);
		return cached || Object.assign(summary, resultOf(new UsageCount()));
	} finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) { /* already closed */ } }
	return finish();
}

// The same for countInBackground(): in small pieces, and also when only the
// counts are missing (a summary saved by version 5). Null when it cannot be
// read now.
async function countSubagent(file, stat, { bytes, pause }) {
	const cached = subagentCache.get(file);
	// The copy leaves the counts in memory out: a refresh may add to them.
	const known = cached && cached.count ? { ...cached } : undefined;
	const update = subagentUpdate(file, stat, known);
	if (!update) return cached;
	let fd;
	try {
		fd = fs.openSync(file, 'r');
		for (const text of wholeLines(fd, update.summary.at, stat.size, bytes)) { update.consume(text); await pause(); }
	} catch (_) { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) { /* closed */ } }
	// A refresh was faster.
	const now = subagentCache.get(file);
	if (now && now !== cached && now.count) return now;
	const done = update.finish();
	// The saved counts are enough to go on from; every answer of every closed
	// chat would stay in memory.
	hidden(done, '_count', null);
	return done;
}

// Naming an agent is harder than it looks. Fanned-out agents share a long
// briefing and differ only near the end, so the first line labels them all
// identically (the shared briefing headline, once per auditor). The
// workflow journal is no help either — its records carry an agentId and a hash,
// no label.
//
// What does distinguish them is the last heading of the briefing, which is
// where the per-agent assignment sits: "YOUR AREA: webhook + automation
// scripts", "YOUR JOB: verify another agent's change list". Prefer that, then
// an explicit task line, then the first line that is not shared boilerplate.
const PROMPT_BOILERPLATE = /^(repo root|context|cwd|working directory|you are|read carefully)\b/i;
const PROMPT_ASSIGNMENT = /^(your (area|job|task|assignment|slice|scope)|task|objective|goal)\b[:\s]/i;

function promptLabel(content) {
	let text = content;
	if (Array.isArray(text)) {
		const block = text.find((b) => b.type === 'text' && b.text);
		text = block ? block.text : null;
	}
	if (typeof text !== 'string') return null;

	const clean = (line) => line.replace(/^[#>*\-\s]+/, '').replace(/[*`]/g, '').trim();
	const lines = text.split('\n');
	const headings = lines.filter((l) => /^#{1,6}\s/.test(l.trim())).map(clean);

	const assignment = [...headings].reverse().find((h) => PROMPT_ASSIGNMENT.test(h))
		|| lines.map(clean).find((l) => PROMPT_ASSIGNMENT.test(l))
		|| headings[headings.length - 1];
	if (assignment) return assignment.slice(0, 70);

	const body = lines.map(clean)
		.filter((l) => l.length > 12 && !PROMPT_BOILERPLATE.test(l) && !/^[-=]+$/.test(l));
	return body.length ? body[0].slice(0, 70) : null;
}

// Every subagent of a session, running or finished — the parent's totals need
// all of them, while the child rows only show the ones still writing.
function allSubagentFiles(projectDir, sessionId) {
	const base = path.join(projectDir, sessionId, 'subagents');
	return subagentFiles(base).flatMap((file) => {
		const dir = path.dirname(file);
		// runId ties a workflow's agents to the workflow task that launched them.
		try { return [{ file, id: path.basename(file).replace(/^agent-|\.jsonl$/g, ''), runId: dir === base ? null : path.basename(dir), stat: fs.statSync(file) }]; } catch (_) { return []; /* vanished */ }
	});
}

function subagentsFor(projectDir, sessionId, now = Date.now()) {
	const all = allSubagentFiles(projectDir, sessionId).map((entry) => {
		const summary = readSubagentSummary(entry.file, entry.stat);
		return { id: entry.id, runId: entry.runId, ...summary, running: now - entry.stat.mtimeMs <= SUBAGENT_ACTIVE_MS };
	});
	all.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return {
		all,
		n: all.filter(isOwn).length,
		running: all.filter((a) => a.running),
		...sumOf(all),
	};
}

// The chats of this list that run on another machine (remotePanel.js); null
// without a host in openEditorsTools.remoteHosts.
let remotePanel = null;
const remoteOf = (sessionId) => (remotePanel && sessionId ? remotePanel.of(sessionId) : null);

// A session writes ~/.claude/sessions/<pid>.json while its process is alive.
// Needed because an unanswered tool_use also survives a crashed or closed
// chat, which would otherwise read as "running" forever. Maps session id to
// the earliest start time among its live processes (0 when a record carries
// none), which dates the background tasks that process can still own.
function liveSessionIds() {
	const ids = new Map();
	// Sessions every record of which names a front end other than Claude
	// Code's VS Code extension (a `claude -p` run, a terminal chat). The
	// record knows from process start; the transcript only from its first
	// user turn.
	ids.foreign = new Set();
	// sessionId -> pid of the registry record, the root of that session's
	// process tree (a background command runs under it).
	ids.pid = new Map();
	// sessionId -> Claude Code's own word on the session: status 'busy'
	// (a request or delegated work running), 'idle', or 'waiting' (a dialog or
	// an input it needs, named in waitingFor), and when it was written.
	ids.status = new Map();
	// sessionId -> the name other chats address it by (ListAgents and
	// SendMessage), from the newest record that names it.
	ids.name = new Map();
	// sessionId -> the address its messages go to, "uds:<pipe or socket>".
	ids.address = new Map();
	const nameAt = new Map();
	const fromVscode = new Set();
	const dir = path.join(claudeConfigDir(), 'sessions');
	let names;
	try { names = fs.readdirSync(dir); } catch (_) { return ids; }
	for (const name of names) {
		if (!name.endsWith('.json')) continue;
		try {
			const rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
			if (!rec.sessionId) continue;
			const started = Number(rec.startedAt) || 0;
			const known = ids.get(rec.sessionId);
			ids.set(rec.sessionId, known === undefined ? started : Math.min(known, started));
			if (rec.pid && !ids.pid.has(rec.sessionId)) ids.pid.set(rec.sessionId, Number(rec.pid));
			if (typeof rec.messagingSocketPath === 'string') ids.address.set(rec.sessionId, `uds:${rec.messagingSocketPath}`);
			if (typeof rec.name === 'string' && rec.name && !(nameAt.get(rec.sessionId) > started)) {
				ids.name.set(rec.sessionId, rec.name);
				nameAt.set(rec.sessionId, started);
			}
			const at = Number(rec.statusUpdatedAt) || 0;
			const seenStatus = ids.status.get(rec.sessionId);
			if (typeof rec.status === 'string' && at && (!seenStatus || at > seenStatus.at)) {
				ids.status.set(rec.sessionId, { status: rec.status, waitingFor: typeof rec.waitingFor === 'string' ? rec.waitingFor : null, at });
			}
			if (rec.entrypoint && rec.entrypoint !== 'claude-vscode') ids.foreign.add(rec.sessionId);
			else fromVscode.add(rec.sessionId);
		} catch (_) { /* being written right now */ }
	}
	for (const id of fromVscode) ids.foreign.delete(id);
	// A chat on another machine that is open in a panel here: the same facts,
	// noted by the program that stands in for its process.
	ids.remote = new Set();
	for (const rec of remotePanel ? remotePanel.live() : []) {
		if (ids.has(rec.sessionId)) continue;
		ids.remote.add(rec.sessionId);
		ids.set(rec.sessionId, Number(rec.startedAt) || 0);
		ids.pid.set(rec.sessionId, Number(rec.pid));
		if (rec.status) ids.status.set(rec.sessionId, { status: rec.status, waitingFor: rec.waitingFor || null, at: Number(rec.statusUpdatedAt) || 0 });
	}
	return ids;
}

// The registry record of one live session: its process id, whether it is
// between turns, when it started, and how many live records name it (a
// terminal `claude --resume` or another window adds one). A record whose
// process is gone is a leftover of a crash or a kill and does not count; with
// `includeDead` the newest leftover comes back when nothing runs. Null when
// no record qualifies.
function liveSessionRecord(sessionId, includeDead = false) {
	const dir = path.join(claudeConfigDir(), 'sessions');
	let names;
	try { names = fs.readdirSync(dir); } catch (_) { return null; }
	const recs = [];
	for (const name of names) {
		if (!name.endsWith('.json')) continue;
		try {
			const file = path.join(dir, name);
			const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
			if (rec.sessionId !== sessionId) continue;
			const pid = Number(rec.pid) || 0;
			recs.push({ pid, status: String(rec.status || ''), startedAt: Number(rec.startedAt) || 0, procStart: String(rec.procStart || ''), file, dir, running: !!pid && processTools.alive(pid) });
		} catch (_) { /* being written right now */ }
	}
	const running = recs.filter((r) => r.running);
	const pool = running.length ? running : (includeDead ? recs : []);
	if (!pool.length) return null;
	const best = pool.reduce((x, y) => (y.startedAt > x.startedAt ? y : x));
	return { ...best, count: running.length || 1 };
}

// ── Naming a chat at its start ─────────────────────────────────────────────
// Claude Code reads CLAUDE_CODE_SESSION_NAME when its process starts and
// registers under that name, the name ListAgents shows and SendMessage takes
// (read in 2.1.337, tried with a stream-json start on 2026-12-10). The VS Code
// extension hands each new process the variables in
// claudeCode.environmentVariables, read fresh at every start.
const SESSION_NAME_ENV = 'CLAUDE_CODE_SESSION_NAME';
// A model and an effort reach a new chat through the settings file of its
// folder, .claude/settings.local.json, which wins over the project and user
// files: `model` and `effortLevel` stand there for the one start and come out
// once the process has registered (withLaunchSettings). Claude Code reads both
// when its process starts and keeps them for that process; a later change of
// the file does not move a running chat. The chat can still switch with
// /model and /effort, and a subagent keeps the effort it is spawned with
// (tried with 2.1.353 on 2026-12-20). A window reload starts the chat again:
// one that worked gets its model and effort back the same way
// (reloadResume.js), any other starts on the default effort. The variables
// below would win over the file, so a start against one the user set is
// refused.
// Effort max cannot stand in a settings file: Claude Code takes low to xhigh
// there and drops max, which it allows only for one chat. Max goes through
// CLAUDE_CODE_EFFORT_LEVEL in claudeCode.environmentVariables for the start,
// beside the session name. That variable holds for the whole process: the
// chat cannot change its effort, its Agent tool loses its effort field, and
// every subagent and every claude it runs works at max too (tried with
// 2.1.353 on 2026-12-20). The answer says so.
const MODEL_ENV = 'ANTHROPIC_MODEL';
const EFFORT_ENV = 'CLAUDE_CODE_EFFORT_LEVEL';
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const FILE_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
// What an agent started a chat on, by session id: { model, effort, pid }.
// Only for that process: a chat Claude Code starts again by itself runs on
// the defaults, so the pid must still match.
const launchedWith = new Map();
const launchOf = (sessionId, live) => {
	const l = sessionId ? launchedWith.get(sessionId) : null;
	if (!l) return null;
	const pid = live && live.pid ? live.pid.get(sessionId) : undefined;
	return pid && pid === l.pid ? l : null;
};
const NEW_CHAT_WAIT_MS = 20000;
// A chat this window started is taken once it has stood alone this long, so a
// second chat started here at the same moment shows up and nothing is guessed.
const OWN_SETTLE_MS = 800;

function sessionRecords() {
	const dir = path.join(claudeConfigDir(), 'sessions');
	let names;
	try { names = fs.readdirSync(dir); } catch (_) { return []; }
	const out = [];
	for (const name of names) {
		if (!name.endsWith('.json')) continue;
		try {
			const rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
			if (!rec || !rec.sessionId) continue;
			out.push({
				pid: Number(rec.pid) || 0, sessionId: String(rec.sessionId), name: typeof rec.name === 'string' ? rec.name : null,
				startedAt: Number(rec.startedAt) || 0, entrypoint: rec.entrypoint || null, cwd: typeof rec.cwd === 'string' ? rec.cwd : null,
			});
		} catch (_) { /* being written right now */ }
	}
	return out;
}

// Whether a process is a chat this window's Claude Code started: a process
// named claude whose parent is this extension host (Claude Code spawns its
// CLI from here; another window, a terminal or another tool gives another
// parent). With notBefore, the process must also have started at or after
// that time (Windows reports its creation time; elsewhere this part is
// skipped). Null when the process could not be inspected.
const FILETIME_EPOCH_MS = 11644473600000;
async function ownClaudeProcess(pid, notBefore = 0) {
	const f = await processTools.facts(pid);
	if (!f) return null;
	const image = path.basename(String(f.image)).replace(/\.exe$/i, '').toLowerCase();
	if (image !== 'claude' || f.ppid !== process.pid) return false;
	if (notBefore && f.start && Number(f.start) / 1e4 - FILETIME_EPOCH_MS < notBefore - 500) return false;
	return true;
}

// Where a session's transcript lives, or would live.
function transcriptPathFor(rec) {
	const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
	const cwd = rec.cwd || (folder && folder.uri.fsPath);
	if (!cwd) return null;
	const dir = projectDirFor(cwd) || path.join(claudeConfigDir(), 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
	return path.join(dir, `${rec.sessionId}.jsonl`);
}

const SAME_MOMENT_ERROR = 'another Claude chat started in this window at the same moment, and Agent View cannot tell which one it opened; check the Chats list and try again';

// The registry record of the chat that just opened: a session that was not
// there before, from the VS Code extension, without a transcript yet (a chat
// opened again has one), run by a process this window started after the open.
// Chats other windows start in the meantime are never taken, whatever name
// they carry. When this window shows a second new chat at the same moment
// (two records, or othersOpened() says another tab came), nothing is guessed:
// that throws. Claude Code gives the plain name to whichever chat registers
// first, so the name tells nothing here.
async function waitForNewSession(beforeIds, name, startedAt, { waitMs = NEW_CHAT_WAIT_MS, isOwn = ownClaudeProcess, othersOpened = () => false } = {}) {
	const deadline = Date.now() + waitMs;
	const verdict = new Map(); // pid: undefined while asked, then true, false or null
	let pick = null;
	let pickSince = 0;
	while (Date.now() < deadline) {
		const fresh = sessionRecords().filter((r) => {
			if (beforeIds.has(r.sessionId) || (r.entrypoint && r.entrypoint !== 'claude-vscode') || r.startedAt < startedAt - 2000) return false;
			const file = transcriptPathFor(r);
			return !(file && fs.existsSync(file));
		});
		for (const r of fresh) {
			if (verdict.has(r.pid) && verdict.get(r.pid) !== null) continue;
			verdict.set(r.pid, undefined);
			Promise.resolve().then(() => isOwn(r.pid, startedAt)).then(
				(v) => verdict.set(r.pid, v === null && !processTools.alive(r.pid) ? false : v),
				() => verdict.set(r.pid, null));
		}
		const own = fresh.filter((r) => verdict.get(r.pid) === true);
		const asking = fresh.some((r) => verdict.get(r.pid) === undefined);
		if (own.length > 1 || othersOpened()) throw new Error(SAME_MOMENT_ERROR);
		if (own.length === 1 && !asking) {
			if (!pick || pick.sessionId !== own[0].sessionId) { pick = own[0]; pickSince = Date.now(); }
			else if (Date.now() - pickSince >= OWN_SETTLE_MS) return own[0];
		} else if (!own.length) pick = null;
		await sleep(200);
	}
	return null;
}

// Every chat Agent View starts by hand (a button, a row, the side panel)
// opens through here. It waits while another window starts a chat for an
// agent, whose name sits in the shared setting meanwhile, and then holds the
// start lock itself until its own process is up (at most HAND_HOLD_MS), so no
// window puts a name into the setting while this chat starts. A lock that
// stays taken for 30 s is ignored: the chat opens anyway.
const HAND_HOLD_MS = 6000;
// A chat on another machine: in the panel, or in a terminal when the change of
// remotePanel.js does not fit this Claude Code. The helper on the host starts
// the chat there too (tools/remote-holder.js, "terminal"), so its folder, its
// settings and its login are those of the panel.
const remoteInPanel = () => !!remotePanel && remotePanel.wanted() && remotePanel.ready();
async function openRemoteTerminal(host, label, sessionId, login = false) {
	if (!CHAT_ID.test(String(sessionId))) throw new Error('not a chat id');
	if (!remotePanel) throw new Error('the part of Agent View for remote chats did not start; its log says why');
	const place = placeOf(host, login);
	// Any question brings the helper to a host that lacks it.
	await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Connecting to ${host}…` }, () => remotePanel.host(place).call('status'));
	remotePanel.d.log(`remote ${host}: chat ${String(sessionId).slice(0, 8)} opens in a terminal`);
	const env = sshEnv();
	const terminal = vscode.window.createTerminal({
		name: `${host}${label}`, shellPath: 'ssh', shellArgs: ['-t', '--', host, asOwner(place, helperCommand(remotePanel.helper, `terminal ${sessionId}`))],
		...(env === process.env ? {} : { env: { HOME: env.HOME, USERPROFILE: env.USERPROFILE } }),
	});
	terminal.show();
}
async function openRemoteChat(host, sessionId, cwd = null, login = false) {
	const inTerminal = () => openRemoteTerminal(host, ` · ${String(sessionId).slice(0, 8)}`, sessionId, login);
	const where = remotePanel ? await remotePanel.whereToOpen() : 'terminal';
	if (where === 'reload') { remotePanel.askReload(`a click on the chat ${String(sessionId).slice(0, 8)} on ${host}`); return false; }
	if (where === 'terminal') return inTerminal();
	const place = placeOf(host, login);
	const held = async (r) => {
		const pick = await vscode.window.showWarningMessage(`This chat is open in a terminal on ${host} (process ${r.heldElsewhere.pid}). Open it here and end it there?`, 'Open Here');
		if (!pick) return false;
		try {
			if (!(await remotePanel.host(place).call('release', { sid: sessionId })).released) throw new Error('the process there did not end');
			return await openRemoteChat(host, sessionId, cwd, login);
		} catch (err) { vscode.window.showErrorMessage(`Could not open the chat on ${host}: ${err.message}`); return false; }
	};
	// Claude Code opens an empty local chat for an id without a transcript here,
	// so the copy comes first. One that is here shows at once, and what is new
	// is asked for meanwhile.
	if (remotePanel.copyReady(sessionId)) {
		remotePanel.sync(sessionId, place).then((r) => (r.heldElsewhere && !r.running ? held(r) : undefined)).catch((err) => remotePanel.d.log(`remote ${host}: ${err.message}`));
	} else {
		const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Loading the chat from ${host}…` }, () => remotePanel.sync(sessionId, place))
			.catch((err) => { if (err.code === 'LOCAL_CHAT') return null; throw err; });
		// The panel would open the local chat with this id.
		if (!r) return inTerminal();
		if (!r.found) throw new Error('its transcript is no longer there');
		if (r.heldElsewhere && !r.running) return held(r);
	}
	remotePanel.add(sessionId, host, 'claude', login);
	const column = claudeColumn();
	if (column !== null) await focusGroup(column);
	return vscode.commands.executeCommand('claude-vscode.editor.open', sessionId);
}
async function openClaudeChatByHand(...args) {
	const remote = remoteOf(args[0]);
	if (remote) return openRemoteChat(remote.host, args[0], null, !!remote.login);
	const lockFile = agentRequests.launchLockFileIn(claudeConfigDir());
	let release = null;
	if (process.env.AGENT_VIEW_AGENT_REQUESTS !== 'off') {
		const busy = agentRequests.launchLockHolder(lockFile);
		const taking = agentRequests.acquireLaunchLock(lockFile, 30000).catch(() => null);
		if (busy && typeof vscode.window.setStatusBarMessage === 'function') {
			vscode.window.setStatusBarMessage('Agent View: waiting for a chat an agent is opening', taking);
		}
		release = await taking;
	}
	const beforeIds = new Set(sessionRecords().map((r) => r.sessionId));
	const startedAt = Date.now();
	try {
		return await vscode.commands.executeCommand('claude-vscode.editor.open', ...args);
	} finally {
		if (release) {
			(async () => {
				const until = Date.now() + HAND_HOLD_MS;
				const asked = new Set();
				let up = false;
				while (!up && Date.now() < until) {
					for (const r of sessionRecords()) {
						if (beforeIds.has(r.sessionId) || asked.has(r.pid)) continue;
						asked.add(r.pid);
						if (await ownClaudeProcess(r.pid, startedAt).catch(() => null)) { up = true; break; }
					}
					if (!up) await sleep(250);
				}
			})().catch(() => {}).finally(release);
		}
	}
}

const envEntries = () => {
	const cfg = vscode.workspace.getConfiguration('claudeCode');
	const cur = ((typeof cfg.inspect === 'function' ? cfg.inspect('environmentVariables') : null) || {}).globalValue;
	return { cfg, cur: Array.isArray(cur) ? cur : null };
};
const hasSessionNameEnv = () => {
	const { cur } = envEntries();
	return !!cur && cur.some((e) => e && e.name === SESSION_NAME_ENV);
};

// Every entry this extension may have put into claudeCode.environmentVariables
// comes out again; nobody sets one session name for every chat on purpose.
async function dropSessionNameEnv() {
	const { cfg, cur } = envEntries();
	if (!cur || !cur.some((e) => e && e.name === SESSION_NAME_ENV)) return false;
	const rest = cur.filter((e) => !(e && e.name === SESSION_NAME_ENV));
	await cfg.update('environmentVariables', rest.length ? rest : undefined, vscode.ConfigurationTarget.Global);
	return true;
}

// Why a start on a model or an effort cannot work, or null: a variable that
// gives every chat its model or effort and wins over the settings file. It
// can stand in claudeCode.environmentVariables, in VS Code's own environment
// (Claude chats inherit it) or in the `env` of a Claude Code settings file.
function launchConflict(launch, workspaceDir) {
	const wanted = [launch && launch.model ? MODEL_ENV : null, launch && launch.effort ? EFFORT_ENV : null].filter(Boolean);
	if (!wanted.length) return null;
	const what = (name) => (name === MODEL_ENV ? 'model' : 'effort');
	const { cur } = envEntries();
	for (const name of wanted) {
		if ((cur || []).some((e) => e && e.name === name)) {
			return `claudeCode.environmentVariables sets ${name} for every chat, and that wins over a start value; take it out there to start a chat on its own ${what(name)}`;
		}
		if (process.env[name]) {
			return `VS Code runs with ${name} in its environment, which every Claude chat inherits and which wins over a start value; start VS Code without it to start a chat on its own ${what(name)}`;
		}
	}
	const files = workspaceDir ? [settingsLocalOf(workspaceDir), path.join(workspaceDir, '.claude', 'settings.json')] : [];
	files.push(path.join(claudeConfigDir(), 'settings.json'));
	for (const file of files) {
		const json = readSettingsFile(file);
		const env = json && json.env && typeof json.env === 'object' ? json.env : null;
		const name = env && wanted.find((n) => Object.prototype.hasOwnProperty.call(env, n));
		if (name) return `${file} sets ${name} in its env for every chat, and that wins over a start value; take it out there to start a chat on its own ${what(name)}`;
	}
	return null;
}

// ── Model and effort at a chat's start ─────────────────────────────────────
// The start values stand in the folder's settings.local.json (effort max in
// claudeCode.environmentVariables) from just before the open until the
// process has registered. A mark beside the start lock says what the file
// held before and which variable was added, so the cleanup puts both back
// exactly, also after a window ended mid-start (any window from 0.16.31 heals
// it once no start runs).
const settingsLocalOf = (dir) => path.join(dir, '.claude', 'settings.local.json');
const launchSettingsMarkFile = () => path.join(claudeConfigDir(), 'agent-view', 'launch-settings.json');
const parseSettingsText = (text) => JSON.parse(String(text).replace(/^\uFEFF/, ''));
const isSettingsObject = (json) => !!json && typeof json === 'object' && !Array.isArray(json);

// Writes the mark, then the file. -> the mark, or null when the start names
// neither a model nor an effort.
function putLaunchSettings(dir, launch) {
	const keys = {};
	const env = {};
	if (launch && launch.model) keys.model = launch.model;
	if (launch && launch.effort) {
		if (FILE_EFFORTS.includes(launch.effort)) keys.effortLevel = launch.effort;
		else env[EFFORT_ENV] = launch.effort;
	}
	if (!Object.keys(keys).length && !Object.keys(env).length) return null;
	const markFile = launchSettingsMarkFile();
	const at = Date.now();
	fs.mkdirSync(path.dirname(markFile), { recursive: true });
	if (!Object.keys(keys).length) {
		const mark = { file: null, env, at, pid: process.pid };
		fs.writeFileSync(markFile, JSON.stringify(mark));
		return mark;
	}
	const file = settingsLocalOf(dir);
	let raw = null;
	try { raw = fs.readFileSync(file, 'utf8'); } catch (err) {
		if (err.code !== 'ENOENT') throw new Error(`${file} cannot be read (${err.message}), so the start model and effort cannot go there`);
	}
	let json = {};
	if (raw !== null && raw.trim()) {
		try { json = parseSettingsText(raw); } catch (_) { json = null; }
		if (!isSettingsObject(json)) throw new Error(`${file} holds no valid settings, so the start model and effort cannot go there; fix that file`);
	}
	const prev = {};
	for (const key of Object.keys(keys)) if (Object.prototype.hasOwnProperty.call(json, key)) prev[key] = json[key];
	const dirCreated = !fs.existsSync(path.dirname(file));
	const written = `${JSON.stringify({ ...json, ...keys }, null, 2)}\n`;
	const mark = { file, raw, keys, prev, dirCreated, written, env: Object.keys(env).length ? env : null, at, pid: process.pid };
	fs.writeFileSync(markFile, JSON.stringify(mark));
	if (dirCreated) fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, written);
	return mark;
}

// The mark as it stands: null when there is none, {} when it does not parse
// (the cleanup then only removes it).
function readLaunchMark() {
	let text;
	try { text = fs.readFileSync(launchSettingsMarkFile(), 'utf8'); } catch (err) {
		if (err.code === 'ENOENT') return null;
		throw err;
	}
	try { const mark = JSON.parse(text); return isSettingsObject(mark) ? mark : {}; } catch (_) { return {}; }
}

// A variable of the mark goes into claudeCode.environmentVariables beside the
// name, and out again only while it still holds the value put there.
async function putLaunchEnv(env) {
	const { cfg, cur } = envEntries();
	const base = (cur || []).filter((e) => !(e && Object.prototype.hasOwnProperty.call(env, e.name)));
	await cfg.update('environmentVariables', [...base, ...Object.entries(env).map(([name, value]) => ({ name, value }))], vscode.ConfigurationTarget.Global);
}
async function dropLaunchEnv(env) {
	const { cfg, cur } = envEntries();
	if (!cur) return;
	const rest = cur.filter((e) => !(e && Object.prototype.hasOwnProperty.call(env, e.name) && e.value === env[e.name]));
	if (rest.length === cur.length) return;
	await cfg.update('environmentVariables', rest.length ? rest : undefined, vscode.ConfigurationTarget.Global);
}

// The whole cleanup: the variable, then the file and the mark.
async function takeLaunchStart() {
	const mark = readLaunchMark();
	if (mark === null) return false;
	if (isSettingsObject(mark.env)) await dropLaunchEnv(mark.env);
	return takeLaunchSettings();
}

// Puts the file back: the text it had when nobody wrote it since, else only
// the start values come out (or the user's own value goes back), so a
// permission Claude Code saved there meanwhile stays. A value someone changed
// meanwhile is theirs and stays. Throws while the file does not parse (being
// written): the mark stays for the next try. -> whether a mark was there
function takeLaunchSettings() {
	const markFile = launchSettingsMarkFile();
	let text;
	try { text = fs.readFileSync(markFile, 'utf8'); } catch (err) {
		if (err.code === 'ENOENT') return false;
		throw err;
	}
	let mark = null;
	try { mark = JSON.parse(text); } catch (_) { mark = null; }
	const { file, raw = null, keys = {}, prev = {}, dirCreated = false, written = null } = isSettingsObject(mark) ? mark : {};
	let cur = null;
	if (typeof file === 'string' && file) {
		try { cur = fs.readFileSync(file, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
	}
	if (cur !== null && cur === written) {
		if (raw === null) {
			fs.unlinkSync(file);
			if (dirCreated) { try { fs.rmdirSync(path.dirname(file)); } catch (_) { /* holds other files now */ } }
		} else fs.writeFileSync(file, raw);
	} else if (cur !== null) {
		let json = null;
		try { json = parseSettingsText(cur); } catch (_) { json = null; }
		if (!isSettingsObject(json)) throw new Error(`${file} does not parse right now`);
		let changed = false;
		for (const [key, value] of Object.entries(keys)) {
			if (JSON.stringify(json[key]) !== JSON.stringify(value)) continue;
			if (Object.prototype.hasOwnProperty.call(prev, key)) json[key] = prev[key];
			else delete json[key];
			changed = true;
		}
		if (changed) fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
	}
	fs.unlinkSync(markFile);
	return true;
}
const hasLaunchSettings = () => fs.existsSync(launchSettingsMarkFile());

// The start values stand where they go only while fn opens the chat; a
// failed cleanup is tried again, and the heal in register() catches the rest.
async function withLaunchSettings(dir, launch, fn, log = null) {
	const mark = putLaunchSettings(dir, launch);
	if (!mark) return fn();
	try {
		if (mark.env) await putLaunchEnv(mark.env);
		return await fn();
	} finally {
		for (let i = 0; ; i++) {
			try { await takeLaunchStart(); break; } catch (err) {
				if (i >= 4) { if (log) log(`agent chat: could not take the start model and effort out of ${settingsLocalOf(dir)}: ${err.message}`); break; }
				await sleep(500);
			}
		}
	}
}

// The name is in the setting only while the one new process starts: Claude
// Code reads it at that moment, and every later chat must start without it.
// A failed removal (settings.json unsaved or broken at that moment) is tried
// again; the cleanup in register() catches whatever still stays.
async function withSessionNameEnv(name, fn, log = null) {
	const { cfg, cur } = envEntries();
	const base = cur ? cur.filter((e) => !(e && e.name === SESSION_NAME_ENV)) : [];
	await cfg.update('environmentVariables', [...base, { name: SESSION_NAME_ENV, value: name }], vscode.ConfigurationTarget.Global);
	try {
		return await fn();
	} finally {
		for (let i = 0; ; i++) {
			try { await dropSessionNameEnv(); break; } catch (err) {
				if (i >= 4) { if (log) log(`agent chat: could not take the session name out of claudeCode.environmentVariables: ${err.message}`); break; }
				await sleep(500);
			}
		}
	}
}

// A name nobody is starting a chat under: a window that ended mid-start left
// it, or another program wrote the setting back with it. Left alone while any
// window holds the start lock (agentRequests.js).
async function healSessionNameEnv(lockFile) {
	if (!hasSessionNameEnv()) return false;
	if (lockFile && agentRequests.launchLockHolder(lockFile)) return false;
	return dropSessionNameEnv();
}

// The title goes into the transcript before the chat's first message. Claude
// Code reads it when it first writes the transcript, reports it to the tab and
// skips its own generated title (tried 2026-12-10: the record came back with
// session_title_changed and no ai-title followed).
function writeTitleBeforeFirstMessage(rec, name) {
	const file = transcriptPathFor(rec);
	if (!file) return null;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.appendFileSync(file, `${JSON.stringify({ type: 'custom-title', customTitle: name, sessionId: rec.sessionId })}\n`);
		return file;
	} catch (_) { return null; }
}

// Ending one Claude process. Claude Code keeps a channel on every session its
// side panel ever showed, and answers each later open of such a session by
// showing it in the side panel again. The channel closes when the process
// ends, which is the only release there is. Overridable so a test can end a
// stand-in process without matching the real image name.
const processTools = {
	alive(pid) {
		try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
	},
	// What a pid is, in one call: { image, ppid, start } with start as the
	// Windows FILETIME the registry stores in procStart ('' off Windows), or
	// null when the process cannot be inspected (gone, or the query failed).
	async facts(pid) {
		try {
			if (process.platform === 'win32') {
				const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
					`$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}'; if ($p) { '{0}|{1}|{2}' -f $p.Name, $p.ParentProcessId, $p.CreationDate.ToFileTimeUtc() }`],
					{ timeout: 10000, windowsHide: true });
				const m = /^(.*)\|(\d+)\|(\d+)$/.exec(stdout.trim());
				return m ? { image: m[1], ppid: Number(m[2]), start: m[3] } : null;
			}
			const out = (await execFileAsync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { timeout: 5000 })).stdout.trim();
			const m = /^(\d+)\s+(.+)$/.exec(out);
			return m ? { image: m[2], ppid: Number(m[1]), start: '' } : null;
		} catch (_) { return null; }
	},
	// The whole tree on Windows: a hard kill of the parent alone leaves its MCP
	// servers running.
	async kill(pid) {
		if (process.platform === 'win32') {
			try { await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 8000, windowsHide: true }); } catch (_) { /* gone already */ }
			return;
		}
		try { process.kill(pid, 'SIGTERM'); } catch (_) { /* gone already */ }
	},
};

// Whose process runs a session. 'own' when this window's Claude Code started
// it: one live record, a process named claude, started when the record says,
// and a direct child of this extension host (Claude Code spawns its CLI from
// the extension host; a terminal, another window or another tool gives
// another parent). 'foreign' when it is someone else's, 'unknown' when the
// process could not be inspected, 'none' when nothing runs.
async function claudeProcessOwner(sessionId, rec = liveSessionRecord(sessionId)) {
	if (!rec || !rec.pid || !processTools.alive(rec.pid)) return { owner: 'none', rec };
	if (rec.count > 1) return { owner: 'foreign', rec };
	const f = await processTools.facts(rec.pid);
	if (!f) return { owner: 'unknown', rec };
	const image = path.basename(String(f.image)).replace(/\.exe$/i, '').toLowerCase();
	if (image !== 'claude') return { owner: 'foreign', rec };
	if (rec.procStart && f.start && Math.abs(Number(f.start) - Number(rec.procStart)) > 5e7) return { owner: 'foreign', rec };
	if (f.ppid !== process.pid) return { owner: 'foreign', rec };
	return { owner: 'own', rec };
}

// 'ended' when the session's process was stopped, 'gone' when none ran,
// 'unknown' when the process could not be inspected, and 'refused' when it is
// not this window's Claude Code process (a stale record whose pid another
// program reuses, another start time, another parent, several live records)
// or survives the kill.
async function endClaudeProcess(sessionId) {
	const rec = liveSessionRecord(sessionId, true);
	if (!rec) return 'gone';
	// A killed process cannot remove its own record, nor its key file.
	const dropRecord = () => {
		try { fs.unlinkSync(rec.file); } catch (_) { /* already removed */ }
		try {
			for (const name of fs.readdirSync(rec.dir)) {
				if (name.startsWith(`${rec.pid}.`) && name.endsWith('.key')) fs.unlinkSync(path.join(rec.dir, name));
			}
		} catch (_) { /* nothing to remove */ }
	};
	if (!rec.pid || !processTools.alive(rec.pid)) { dropRecord(); return 'gone'; }
	const { owner } = await claudeProcessOwner(sessionId, rec);
	if (owner === 'unknown') return 'unknown';
	if (owner !== 'own') return 'refused';
	await processTools.kill(rec.pid);
	for (let i = 0; i < 20 && processTools.alive(rec.pid); i++) await new Promise((r) => setTimeout(r, 150));
	if (processTools.alive(rec.pid)) return 'refused';
	dropRecord();
	return 'ended';
}

// Settings files, parsed and cached by mtime.
const settingsCache = new Map();
function readSettingsFile(file) {
	let stat;
	try { stat = fs.statSync(file); } catch (_) { settingsCache.delete(file); return null; }
	const hit = settingsCache.get(file);
	if (hit && hit.mtimeMs === stat.mtimeMs) return hit.json;
	let json = null;
	try { json = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (_) { return hit ? hit.json : null; }
	settingsCache.set(file, { mtimeMs: stat.mtimeMs, json });
	return json;
}

// The model a new chat process starts on, or null for Claude Code's built-in
// default. The VS Code panel keeps no model per chat: a menu pick writes the
// user setting, and every chat process starts on the first "model" found in
// project-local, project, then user settings (managed policy aside),
// including a chat that a window reload restored.
function claudeDefaultModel(workspaceDir) {
	const files = workspaceDir
		? [path.join(workspaceDir, '.claude', 'settings.local.json'), path.join(workspaceDir, '.claude', 'settings.json')]
		: [];
	files.push(path.join(claudeConfigDir(), 'settings.json'));
	for (const file of files) {
		const json = readSettingsFile(file);
		if (json && typeof json.model === 'string' && json.model.trim()) return json.model.trim();
	}
	return null;
}

// Model ids listed in Claude Code's model menu (user settings). They carry the
// "[1m]" context suffix that transcript records leave out.
function pickerModelIds() {
	const json = readSettingsFile(path.join(claudeConfigDir(), 'settings.json'));
	const options = json && json.modelPicker && Array.isArray(json.modelPicker.options) ? json.modelPicker.options : [];
	return options.map((o) => o && o.model).filter((m) => typeof m === 'string');
}

const bareModelId = (m) => String(m || '').replace(/\[[^\]]*\]$/, '');
// The menu row a transcript model belongs to: the same id, or the id the
// router maps it to (an older DeepSeek id to its successor).
const samePickerModel = (row, model) => bareModelId(row) === bareModelId(model) || bareModelId(row) === resolveAliasedModel(bareModelId(model));

// The model behind the name of a Claude row: the label the model menu gives it
// ("Opus 5.6"), else the name read out of the id ("claude-opus-4-8" is
// "Opus 4.8"), else the id without its vendor. A pick Claude Code recorded by
// display text stays as it is. null: not known, the row then shows nothing.
function claudeModelName(model) {
	const bare = bareModelId(String(model || '').trim());
	if (!bare || bare.startsWith('<') || /^default$/i.test(bare)) return null;
	const json = readSettingsFile(path.join(claudeConfigDir(), 'settings.json'));
	const options = json && json.modelPicker && Array.isArray(json.modelPicker.options) ? json.modelPicker.options : [];
	const row = options.find((o) => o && typeof o.model === 'string' && typeof o.label === 'string' && o.label.trim() && samePickerModel(o.model, bare));
	if (row) return row.label.trim();
	const word = (w) => w[0].toUpperCase() + w.slice(1).toLowerCase();
	if (CLAUDE_FAMILIES.includes(bare.toLowerCase())) {
		// A name never breaks the list: settings that lead nowhere leave the word.
		let id = '';
		try { id = bareModelId(resolveClaudeModel(bare)); } catch (_) { /* a menu row the router would have to serve */ }
		return !id || CLAUDE_FAMILIES.includes(id.toLowerCase()) ? word(bare) : claudeModelName(id);
	}
	const named = /(?:^|[./])claude-([a-z]+)-(\d{1,2})(?!\d)(?:[-.](\d{1,2})(?!\d))?/i.exec(bare);
	if (named) return `${word(named[1])} ${named[2]}${named[3] ? `.${named[3]}` : ''}`;
	const older = /(?:^|[./])claude-(\d{1,2})(?:[-.](\d{1,2}))?-([a-z]+)/i.exec(bare);
	if (older) return `${word(older[3])} ${older[1]}${older[2] ? `.${older[2]}` : ''}`;
	return bare.split('/').pop();
}

// A plain popup text as markdown, line by line.
function plainHover(text) {
	const md = new vscode.MarkdownString();
	text.split('\n').forEach((line, i) => {
		if (i) md.appendMarkdown('  \n');
		md.appendText(line);
	});
	return md;
}

// A subagent or a background task of a chat.
const isChildRow = (it) => it.contextValue === 'subagent' || it.contextValue === 'backgroundTask';

// One more line in the hover text of a row, whichever form it has.
function addHoverLine(item, text) {
	if (item.tooltip && typeof item.tooltip === 'object') item.tooltip.appendMarkdown(`\n\n${text}`);
	else item.tooltip = [item.tooltip, text].filter(Boolean).join('\n');
}

// The model a chat an agent opens starts on, from what the agent typed: a row
// of the model menu by its id or its label ("Fable 5.2"), a family name
// (fable, opus, sonnet, haiku; the id the env of Claude Code's settings gives
// the family when it gives one, the folder's files before the user's, as
// Claude Code reads them), or a Claude model id. A DeepSeek row of the menu
// needs the model router. -> the id the process gets.
const CLAUDE_FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'];
function resolveClaudeModel(wanted, workspaceDir = null) {
	const text = String(wanted || '').trim();
	if (!text) return null;
	const w = text.toLowerCase();
	const json = readSettingsFile(path.join(claudeConfigDir(), 'settings.json'));
	const options = (json && json.modelPicker && Array.isArray(json.modelPicker.options) ? json.modelPicker.options : [])
		.filter((o) => o && typeof o.model === 'string');
	const row = options.find((o) => o.model.toLowerCase() === w)
		|| options.find((o) => bareModelId(o.model).toLowerCase() === w)
		|| options.find((o) => typeof o.label === 'string' && o.label.trim().toLowerCase() === w);
	if (row) {
		if (isRoutedModel(row.model) && !vscode.workspace.getConfiguration('openEditorsTools').get('modelRouter.enabled', false)) {
			throw new Error(`${row.model} runs through Agent View's model router, which is off in this window; switch openEditorsTools.modelRouter.enabled on, or give a Claude model`);
		}
		return row.model;
	}
	const family = /^([a-z]+)(\[1m\])?$/.exec(w);
	if (family && CLAUDE_FAMILIES.includes(family[1])) {
		const key = `ANTHROPIC_DEFAULT_${family[1].toUpperCase()}_MODEL`;
		const files = workspaceDir ? [settingsLocalOf(workspaceDir), path.join(workspaceDir, '.claude', 'settings.json')] : [];
		const envs = [...files.map(readSettingsFile), json].map((j) => (j && j.env && typeof j.env === 'object' ? j.env : {}));
		const hit = envs.find((env) => typeof env[key] === 'string' && env[key].trim());
		const fromEnv = (hit ? hit[key] : process.env[key] || '').trim();
		if (!fromEnv) return w;
		// The family's own window ([1m]) stays unless the agent named one.
		return family[2] ? `${bareModelId(fromEnv)}${family[2]}` : fromEnv;
	}
	if (/^claude-[a-z0-9][a-z0-9.-]*(\[1m\])?$/.test(w)) return w;
	const menu = options.map((o) => (typeof o.label === 'string' && o.label.trim() ? `${o.label.trim()} (${o.model})` : o.model));
	throw new Error(`no Claude model "${text}"; give ${menu.length ? `a model of the menu: ${menu.join(', ')}; ` : ''}a family name (${CLAUDE_FAMILIES.join(', ')}) or a Claude model id`);
}
function resolveClaudeEffort(wanted) {
	const text = String(wanted || '').trim();
	if (!text) return null;
	const w = text.toLowerCase();
	if (!CLAUDE_EFFORTS.includes(w)) throw new Error(`no effort "${text}"; the efforts are ${CLAUDE_EFFORTS.join(', ')}`);
	return w;
}

// The model a chat runs on right now, which can differ from the model of its
// last reply. The latest of three events wins: the last reply, the last
// confirmed /model pick, and the start of the chat's process (a process that
// started after both runs on the global default). A tab with no live process
// starts one on the global default with its next message.
//   -> { model, reason: 'reply' | 'picked' | 'restarted' }
function currentModelOf(data, liveStart, defaultModel) {
	if (!data) return { model: null, reason: 'reply' };
	if (liveStart === undefined || liveStart === null) return { model: defaultModel, reason: 'restarted' };
	const replyAt = data.modelAt || 0;
	const pickedAt = data.pickedAt || 0;
	if (liveStart > replyAt && liveStart > pickedAt) return { model: defaultModel, reason: 'restarted' };
	// Claude Code records a pick by display text: "Default (Opus 5.6)",
	// "Opus 5.6", or the id for a menu row it does not name.
	if (pickedAt > replyAt) return { model: /^default\b/i.test(String(data.pickedModel)) ? defaultModel : data.pickedModel, reason: 'picked' };
	return { model: data.model, reason: 'reply' };
}

// currentModelOf for a row, with two things it does not know. The model router
// puts a chat that ran on one of its models back on it after a restart (the
// pin rememberModels writes wins over the default Claude Code sends), and a
// pick of the default names the model when the settings do not.
function rowModelOf(data, liveStart, defaultModel) {
	const now = currentModelOf(data, liveStart, defaultModel);
	if (!data) return now;
	const picked = (data.pickedAt || 0) > (data.modelAt || 0) ? data.pickedModel : null;
	// Another machine has its own default, and a chat there keeps its model.
	if (now.reason === 'restarted' && remoteOf(data.sessionId)) return { model: picked || data.model, reason: 'reply' };
	if (now.reason === 'restarted') {
		const last = picked || data.model;
		if (isRoutedModel(last) && vscode.workspace.getConfiguration('openEditorsTools').get('modelRouter.enabled', false)) return { model: last, reason: 'pinned' };
	}
	if (now.reason === 'picked' && !now.model) {
		const named = /\(([^)]+)\)/.exec(String(picked));
		if (named) return { model: named[1], reason: 'picked' };
	}
	return now;
}

// Only states that want something from you earn a dot. A chat you have already
// read is the resting state and stays unmarked, or every row would carry a
// badge and none of them would mean anything.
// reg: Claude Code's registry status for the session ({ status, at }, from
// liveSessionIds), or null.
function stateOf(entry, live, seen, reg) {
	if (!entry) return 'unknown';
	const resting = () => (seen && seen.isMarked && seen.isMarked(entry) ? 'marked' : seen && seen.isUnread(entry) ? 'unread' : 'idle');
	if (!live) return resting();
	// Claude Code says it waits for the person: a dialog, a permission, an input.
	if (reg && reg.status === 'waiting') return 'question';
	// Awake comes from the parser: an input or a request sent wakes the agent,
	// a final answer, an interrupt or a local command ends the turn. A summary
	// without the field (an older caller) falls back to the last stop reason.
	let awake = entry.awake !== undefined ? entry.awake : entry.lastStop === 'tool_use';
	// Open calls are those of the newest answer only (the parser drops older
	// ones), so an open question is one the agent is waiting on right now.
	const asking = awake && (entry.pendingTools || []).some((name) => QUESTION_TOOLS.has(name));
	// Claude Code's own status counts when it was written after the
	// transcript's last record: 'idle' then ends a turn the transcript left
	// open (a killed request, a failed retry), 'busy' covers what writes no
	// record (a stop hook running, delegated work). An open question stays.
	if (reg && reg.at && entry.lastActivity && reg.at > entry.lastActivity) {
		if (reg.status === 'busy') awake = true;
		else if (reg.status === 'idle' && !asking) awake = false;
	}
	if (!awake) return resting();
	return asking ? 'question' : 'running';
}

// A turn that ended while background agents, workflows or monitors of the
// chat still run: the agent picks up again when they report back, so the chat
// shows as working. A subagent counts only when it wrote after the chat's last
// reply: a foreground agent finishes before that reply. Background shells and
// persistent monitors stay out: a dev server or a watch never reports back.
const WAKING_TASK_KINDS = new Set(['agent', 'workflow', 'task', 'monitor']);
function withBackground(state, live, subs, tasks, lastReplyAt = 0) {
	if (!live || (state !== 'idle' && state !== 'unread' && state !== 'marked')) return state;
	const wroteAt = (s) => s.mtimeMs || s.lastActivity || 0;
	const waiting = (subs || []).some((s) => !lastReplyAt || !wroteAt(s) || wroteAt(s) > lastReplyAt)
		|| (tasks || []).some((t) => WAKING_TASK_KINDS.has(t.kind) && !t.persistent);
	return waiting ? 'background' : state;
}

// A tab label and a transcript title compare the way Claude Code compares
// them: whitespace collapsed, case ignored, and a label it shortened (24
// characters plus "…", its panel-title limit) matching any title it begins.
function titleKey(text) { return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase(); }
function titleMatches(key, title) {
	const t = titleKey(title);
	if (!key || !t) return false;
	if (key.endsWith('…')) {
		const prefix = key.slice(0, -1).trim();
		return prefix !== '' && t !== prefix && t.startsWith(prefix);
	}
	return key === t;
}
function entryCarries(entry, key) {
	if (!entry) return false;
	return [...(entry.titles || (entry.title ? [entry.title] : []))].some((t) => titleMatches(key, t));
}

// Cached by mtime+size so a refresh only re-reads transcripts that actually
// changed; without it every tab switch would re-parse the whole store.
class TranscriptIndex {
	// Parsing states survive a reload: a window that starts again reads only
	// what the transcripts gained while it was gone.
	setStateFile(file) {
		this.stateFile = file;
		try {
			const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
			this.stateFileAt = fs.statSync(file).mtimeMs;
			if (!saved || (saved.v !== PARSE_STATE_VERSION && saved.v !== 5)) return;
			if (saved.files) this.states = new Map(Object.entries(saved.files));
			for (const [file, summary] of Object.entries(saved.sub || {})) {
				// The prices may have changed since.
				if (summary.count) Object.assign(summary, resultOf(new UsageCount(summary.count)));
				subagentCache.set(file, summary);
			}
			this.onHost = new Map(Object.entries(saved.onHost || {}));
		} catch (_) { /* first run, or a file another version wrote */ }
	}

	rememberState(file, state) {
		if (!state || !this.states) return;
		this.states.set(file, serializeState(state));
		this.stateDirty = true;
	}

	// Called at the end of a scan: a few hundred kilobytes, a few
	// milliseconds, and the next window starts warm.
	flushStates() {
		if (!this.stateDirty && !subagentDirty) return;
		this.stateDirty = false;
		subagentDirty = false;
		this.saveStates();
	}

	// Every window writes this one file. What another window wrote since is
	// newer for the chats of its folder.
	_takeOthers() {
		let saved;
		try {
			if (fs.statSync(this.stateFile).mtimeMs === this.stateFileAt) return;
			saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
		} catch (_) { return; }
		if (!saved || saved.v !== PARSE_STATE_VERSION) return;
		for (const [file, state] of Object.entries(saved.files || {})) if (!this.byFile.has(file)) this.states.set(file, state);
		for (const [file, summary] of Object.entries(saved.sub || {})) {
			const mine = subagentCache.get(file);
			if (summary.count && !(mine && mine.count)) subagentCache.set(file, Object.assign(summary, resultOf(new UsageCount(summary.count))));
		}
		for (const [sid, there] of Object.entries(saved.onHost || {})) if (!((this.onHost.get(sid) || {}).at >= there.at)) this.onHost.set(sid, there);
	}

	saveStates() {
		if (!this.stateFile || !this.states) return;
		try {
			this._takeOthers();
			fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
			const tmp = `${this.stateFile}.${process.pid}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify({ v: PARSE_STATE_VERSION, files: Object.fromEntries(this.states), sub: Object.fromEntries(subagentCache), onHost: Object.fromEntries(this.onHost) }));
			fs.renameSync(tmp, this.stateFile);
			this.stateFileAt = fs.statSync(this.stateFile).mtimeMs;
		} catch (_) { /* the in-memory states still serve this window */ }
	}

	// What the list is built from, in one string: cheap enough on every file
	// event, exact enough to know when nothing moved.
	stamp() {
		const parts = [];
		for (const [file, entry] of this.byFile) parts.push(`${file}:${entry.mtimeMs}:${entry.size}`);
		parts.sort();
		return `${parts.join('|')}#${this.byFile.size}`;
	}

	constructor() {
		this.byFile = new Map();
		this.byTitle = new Map();
		this.scanning = null;
		// Parsing states, by file: what a resumed parse starts from.
		this.states = new Map();
		this.stateFile = null;
		this.stateTimer = null;
		// File -> the read of it that runs: two at once would share a state.
		this.reading = new Map();
		// Chat -> what its subagents cost, for chats without an open tab
		// (countInBackground), and what the host of a remote chat counted.
		this.subSums = new Map();
		this.onHost = new Map();
		this.counting = false;
		this.pruned = false;
		this.stateFileAt = 0;
	}

	async refresh(workspacePath) {
		if (this.scanning) return this.scanning;
		this.scanning = this._scan(workspacePath).finally(() => { this.scanning = null; });
		return this.scanning;
	}

	// The entry of one transcript, read again only where the file grew. Null
	// when it is gone.
	_entryOf(file) {
		if (!this.reading.has(file)) this.reading.set(file, this._read(file).finally(() => this.reading.delete(file)));
		return this.reading.get(file);
	}

	async _read(file) {
		let stat;
		try { stat = fs.statSync(file); } catch (_) { return null; }
		const cached = this.byFile.get(file);
		let entry;
		// A chat that used OpenRouter models is re-read when the router's
		// cost log moves on, since its billed costs land there after the reply.
		if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size
			&& !(cached.routed && routerCosts().mtimeMs !== cached.ledgerMtimeMs)) {
			entry = cached;
		} else {
			try {
				// Only the bytes added since the last pass are parsed. The state
				// comes from this window if it has it, else from the disk cache a
				// previous window wrote.
				entry = await readTranscript(file, (cached && cached.parseState) || (this.states && hydrateState(this.states.get(file))) || undefined);
			} catch (_) {
				return null;
			}
			this._keep(file, entry, stat);
		}
		entry.file = file;
		entry.lastActivity = stat.mtimeMs;
		return entry;
	}

	_keep(file, entry, stat) {
		entry.ledgerMtimeMs = entry.routed ? routerCosts().mtimeMs : 0;
		// A read that broke off goes on at the next refresh.
		entry.mtimeMs = entry.incomplete ? 0 : stat.mtimeMs;
		entry.size = stat.size;
		entry.sessionId = path.basename(file).replace(/\.jsonl$/, '');
		entry.file = file;
		entry.lastActivity = stat.mtimeMs;
		this.rememberState(file, entry.parseState);
		this.byFile.set(file, entry);
	}

	// What a chat cost: { own, subs, total, missing }. subs is null before the
	// subagents are counted; the caller passes them for a chat with an open tab.
	// missing says what the total lacks: 'subagents', 'part' (only a part of a
	// remote chat is on this PC) or null.
	costOf(data, subagents = null) {
		const remote = remoteOf(data.sessionId);
		const host = data.host || (remote && remote.host) || null;
		let own = data;
		let subs = subagents;
		let part = !!data.partial || !!(remote && remotePanel.isPart(data.sessionId));
		if (host) {
			const there = this.onHost.get(data.sessionId);
			subs = there ? { n: there.n, ...resultOf(new UsageCount(there.subs)) } : null;
			if (there && (part || there.at >= data.lastActivity)) { own = resultOf(new UsageCount(there.main)); part = false; }
		} else if (!subs) {
			const sum = this.subSums.get(data.sessionId);
			subs = sum && sum.at === data.lastActivity ? sum : null;
		}
		return { own, subs, host, total: sumOf(subs ? [own, subs] : [own]), missing: part ? 'part' : subs ? null : 'subagents' };
	}

	// Reads in the background what no refresh reads: the chats whose sum an
	// older version saved, and the subagents of chats without an open tab. They
	// are tens of gigabytes, so it takes small pieces and rests as long as each
	// one took. Newest chats first. -> whether anything changed.
	async countInBackground(pause = (ms) => new Promise((r) => setTimeout(r, ms))) {
		if (this.counting) return false;
		this.counting = true;
		let changed = false;
		let from = Date.now();
		const rest = async () => {
			if (Date.now() - from < 25) return;
			await pause(Math.min(500, Date.now() - from));
			from = Date.now();
		};
		const bytes = 512 * 1024;
		try {
			for (const { file } of [...this.byFile.values()].filter((e) => e.file).sort((a, b) => b.lastActivity - a.lastActivity)) {
				const was = this.byFile.get(file);
				if (!was) continue;
				if (was.parseState && was.parseState.old) {
					let stat;
					try { stat = fs.statSync(file); } catch (_) { continue; }
					const entry = await readTranscript(file, undefined, { bytes, pause: rest });
					// A refresh reads the same file in this moment: it must not end
					// after this and put the old sum back.
					if (this.reading.has(file)) await this.reading.get(file);
					if (!entry.incomplete && this.byFile.has(file)) { this._keep(file, entry, stat); changed = true; }
				}
				const { sessionId, lastActivity } = this.byFile.get(file) || was;
				const known = this.subSums.get(sessionId);
				// A subagent can write on for hours while its chat waits for it.
				if (Date.now() - lastActivity < SUBAGENT_ACTIVE_MS || (known && known.at === lastActivity && Date.now() - lastActivity > 86400000)) continue;
				const all = [];
				let complete = true;
				for (const sub of allSubagentFiles(path.dirname(file), sessionId)) {
					const sum = await countSubagent(sub.file, sub.stat, { bytes, pause: rest });
					if (sum) all.push(sum); else complete = false;
				}
				const sum = { at: lastActivity, n: all.filter(isOwn).length, ...sumOf(all) };
				if (complete && JSON.stringify(sum) !== JSON.stringify(known)) { this.subSums.set(sessionId, sum); this.stateDirty = true; changed = true; }
				await rest();
			}
			// Once per window: transcripts that Claude Code has deleted.
			for (const files of this.pruned ? [] : [this.states, subagentCache]) {
				let n = 0;
				for (const file of [...files.keys()]) {
					if (!fs.existsSync(file)) { files.delete(file); this.stateDirty = true; }
					if (++n % 200 === 0) await rest();
				}
			}
			this.pruned = true;
		} finally { this.counting = false; }
		this.flushStates();
		return changed;
	}

	async _scan(workspacePath) {
		const dir = workspacePath && projectDirFor(workspacePath);
		if (!dir) return;

		let files;
		try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch (_) { return; }

		const titles = new Map();
		// A transcript deleted on disk (Claude Code's cleanup, a manual delete)
		// leaves the index too; a cached entry outliving its file stayed
		// matchable and took a tab's row.
		const present = new Set(files.map((name) => path.join(dir, name)));
		for (const file of [...this.byFile.keys()]) if (path.dirname(file) === dir && !present.has(file)) this.byFile.delete(file);
		for (const name of files) {
			const entry = await this._entryOf(path.join(dir, name));
			if (!entry) continue;

			// Index under every title the session ever carried, so a tab whose
			// label is an earlier name still finds its transcript. Newest entry
			// wins when sessions share a title.
			for (const t of entry.titles || (entry.title ? [entry.title] : [])) {
				const key = titleKey(t);
				const existing = titles.get(key);
				if (!existing || entry.lastActivity > existing.lastActivity) titles.set(key, entry);
			}
		}
		this.flushStates();

		this.byTitle = titles;
	}

	// The newest transcript that carries this tab label, optionally skipping
	// sessions already shown by another row.
	lookup(label, claimed = null) {
		const key = titleKey(label);
		if (!key) return undefined;
		const exact = this.byTitle.get(key);
		if (exact && !(claimed && claimed.has(exact.sessionId))) return exact;
		let best = null;
		for (const entry of this.byFile.values()) {
			if (claimed && claimed.has(entry.sessionId)) continue;
			if (!entryCarries(entry, key)) continue;
			if (!best || entry.lastActivity > best.lastActivity) best = entry;
		}
		return best || (claimed ? undefined : exact);
	}

	entryFor(sessionId) {
		for (const entry of this.byFile.values()) if (entry.sessionId === sessionId) return entry;
		return undefined;
	}

	// Fallback for tabs the title index cannot place: a brand-new chat has no
	// title record yet, and a just-renamed chat has a label no record carries.
	// Candidates are unclaimed transcripts that are either running right now
	// (their session id appears in ~/.claude/sessions) or untitled and recent.
	// Live beats recent: a running session's transcript belongs to SOME open
	// tab, however old its last write.
	// `untitledOnly` is for a tab that still carries Claude Code's default label:
	// a chat that has a title would show it, so a titled transcript is not its
	// own. `exclude` holds sessions known to run outside any tab (the side
	// panel); without it a fresh "Claude Code" tab took the side-panel chat's
	// row and the chat vanished from the list. A transcript written by another
	// front end (a `claude -p` run, a terminal chat) is never a tab's own: an
	// empty "Claude Code" tab borrowed the newest `claude -p` review a Codex
	// chat had started, and showed it as running for days.
	unclaimedSince(cutoffMs, claimed, live, { untitledOnly = false, exclude = null } = {}) {
		let best = null;
		const rank = (entry) => (live && live.has(entry.sessionId) ? 1 : 0);
		for (const entry of this.byFile.values()) {
			if (claimed.has(entry.sessionId)) continue;
			if (exclude && exclude.has(entry.sessionId)) continue;
			if (untitledOnly && entry.title) continue;
			if (entry.entrypoint && entry.entrypoint !== 'claude-vscode') continue;
			if (live && live.foreign && live.foreign.has(entry.sessionId)) continue;
			const isLive = live && live.has(entry.sessionId);
			if (!isLive && (entry.title || entry.lastActivity < cutoffMs)) continue;
			if (!best || rank(entry) > rank(best)
				|| (rank(entry) === rank(best) && entry.lastActivity > best.lastActivity)) best = entry;
		}
		if (best) claimed.add(best.sessionId);
		return best;
	}
}

// ── Codex ──────────────────────────────────────────────────────────────────
// The ChatGPT extension opens a conversation as a custom editor whose URI is
// openai-codex://route/local/<conversationId> (or /remote/), and keeps thread
// metadata in ~/.codex/state_5.sqlite. Unlike Claude, the tab carries a real
// URI, so rows key off the conversation id rather than the title.
const CODEX_VIEW_TYPE = 'chatgpt.conversationEditor';
// A Codex chat can also run inside Codex's own sidebar view (no editor tab),
// and a CLOUD task writes nothing locally at all while it works — thread row,
// recency and rollout file all sit still (measured 146 minutes stale on an
// actively working chat). Liveness is therefore unprovable from disk; a
// recently touched thread gets the benefit of the doubt and renders as a live
// row. Local work keeps the row honest through the rollout file's mtime.
const CODEX_LIVE_MS = 3 * 60 * 60 * 1000;
// Codex keeps every chat in its own sidebar, and its threads cost nothing to
// list (one sqlite table, already loaded). A pinned thread always shows; the
// rest fall outside the window only after codexClosedDays. Zero = no window.
function codexInWindow(thread, cutoff) {
	if (!thread) return false;
	if (thread.pinned) return true;
	return !cutoff || thread.lastActivity >= cutoff;
}
const CODEX_SCHEME = 'openai-codex';
const CODEX_AUTHORITY = 'route';

// node:sqlite is unflagged from Node 23 on; the extension host may be older,
// in which case we fall back to the plain-JSONL index below.
let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) { /* fallback path */ }

// ── Claude Code's saved state ─────────────────────────────────────────────
// Claude Code keeps three facts in VS Code's state databases that a title
// match can only guess at:
//   - which session each tab holds (workspace key "Anthropic.claude-code",
//     panelTabSessions: [{ sessionId, title }]),
//   - which session its side panel shows (the side-panel webview's saved
//     state, { sessionID }),
//   - which sessions its own history hides (global key, hiddenSessionIds: its
//     archive).
// VS Code flushes these files on its own schedule, so a live change shows up
// within a minute or so. A window reload reads exactly what the last session
// left, which is the moment the title match failed most: restored tabs whose
// transcript Claude Code had deleted took the rows of unrelated live chats.
const CLAUDE_STATE_KEY = 'Anthropic.claude-code';
const SIDE_PANEL_KEYS = ['memento/webviewView.claudeVSCodeSidebarSecondary', 'memento/webviewView.claudeVSCodeSidebar'];
class ClaudeCodeState {
	constructor() {
		this.workspaceFile = null;
		this.globalFile = null;
		this.workspaceMtime = -1;
		this.globalMtime = -1;
		this.tabSessions = [];
		this.sidePanelSession = null;
		this.archived = new Set();
	}

	// The two directories hold VS Code's state.vscdb files: the workspace one
	// is the parent of this extension's storageUri, the global one the parent
	// of its globalStorageUri.
	configure(workspaceStorageDir, globalStorageDir) {
		this.workspaceFile = workspaceStorageDir ? path.join(workspaceStorageDir, 'state.vscdb') : null;
		this.globalFile = globalStorageDir ? path.join(globalStorageDir, 'state.vscdb') : null;
		this.workspaceMtime = -1;
		this.globalMtime = -1;
	}

	static read(file, keys) {
		const out = new Map();
		if (!DatabaseSync || !file) return out;
		let db;
		try {
			db = new DatabaseSync(file, { readOnly: true });
			const stmt = db.prepare('SELECT value FROM ItemTable WHERE key = ?');
			for (const key of keys) {
				const row = stmt.get(key);
				if (row && row.value !== undefined && row.value !== null) out.set(key, String(row.value));
			}
		} catch (_) { /* locked mid-write or not there: keep the last good read */ return null; } finally {
			try { if (db) db.close(); } catch (_) { /* already closed */ }
		}
		return out;
	}

	refresh() {
		const one = (file) => { try { return fs.statSync(file).mtimeMs; } catch (_) { return -1; } };
		const mtime = (file) => (file ? Math.max(one(file), one(`${file}-wal`)) : -1);
		const wsMtime = mtime(this.workspaceFile);
		if (wsMtime !== this.workspaceMtime) {
			const got = ClaudeCodeState.read(this.workspaceFile, [CLAUDE_STATE_KEY, ...SIDE_PANEL_KEYS]);
			if (got) {
				this.workspaceMtime = wsMtime;
				let tabs = [];
				try {
					const v = JSON.parse(got.get(CLAUDE_STATE_KEY) || '{}');
					// `label` keeps the title exactly as saved: the trailing
					// spaces Claude Code adds to a repeated name tell the tabs
					// apart (see the resolver in _buildRoot).
					if (Array.isArray(v.panelTabSessions)) {
						tabs = v.panelTabSessions.filter((t) => t && typeof t.sessionId === 'string')
							.map((t) => ({ sessionId: t.sessionId, title: String(t.title || '').trim().toLowerCase(), label: String(t.title || ''), inferred: t.inferred === true }));
					}
				} catch (_) { /* unreadable value: no tab facts */ }
				this.tabSessions = tabs;
				let side = null;
				let sideAt = -1;
				for (const key of SIDE_PANEL_KEYS) {
					try {
						const outer = JSON.parse(got.get(key) || '{}');
						const inner = typeof outer.webviewState === 'string' ? JSON.parse(outer.webviewState) : outer.webviewState;
						if (inner && typeof inner.sessionID === 'string') {
							const at = Number(inner.sessionUpdatedAt) || 0;
							if (at > sideAt) { side = inner.sessionID; sideAt = at; }
						}
					} catch (_) { /* no side-panel state */ }
				}
				this.sidePanelSession = side;
			}
		}
		const glMtime = mtime(this.globalFile);
		if (glMtime !== this.globalMtime) {
			const got = ClaudeCodeState.read(this.globalFile, [CLAUDE_STATE_KEY]);
			if (got) {
				this.globalMtime = glMtime;
				let hidden = [];
				try {
					const v = JSON.parse(got.get(CLAUDE_STATE_KEY) || '{}');
					if (Array.isArray(v.hiddenSessionIds)) hidden = v.hiddenSessionIds.filter((x) => typeof x === 'string');
				} catch (_) { /* unreadable value: nothing archived */ }
				this.archived = new Set(hidden);
			}
		}
	}

	// The sessions Claude Code saved for its tabs, as a fresh list per render:
	// each tab takes one. Titles repeat ("Claude Code"), and either side may be
	// the shortened form, so entries match by the title rule, not by key.
	tabSessionPool() {
		return this.tabSessions.map((t) => ({ sessionId: t.sessionId, title: titleKey(t.title), label: t.label, inferred: t.inferred }));
	}
}
const claudeState = new ClaudeCodeState();

function codexDir() {
	// CODEX_HOME is Codex's own override for ~/.codex; honouring it also lets
	// tests point the index at a fixture directory.
	return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

// Codex bumps its schema by renaming the database (state_5.sqlite →
// state_6.sqlite) and leaves the old file behind, so a pinned filename goes
// stale on the next bump. Pick the highest N present.
function codexStateDb() {
	let best = null;
	let bestN = -1;
	try {
		for (const name of fs.readdirSync(codexDir())) {
			const m = /^state_(\d+)\.sqlite$/.exec(name);
			if (m && Number(m[1]) > bestN) { bestN = Number(m[1]); best = path.join(codexDir(), name); }
		}
	} catch (_) { /* no ~/.codex at all */ }
	return best;
}

// The guardian prompt preamble. Codex's guardian review threads open to an
// empty chat; on builds that store them with thread_source NULL and no
// parseable source blob, this first line of their title is the only marker
// left to drop them by.
const CODEX_GUARDIAN_PREAMBLE = 'The following is the Codex agent history';

function isGuardianTitle(text) {
	return typeof text === 'string' && text.startsWith(CODEX_GUARDIAN_PREAMBLE);
}

function codexConversationId(uri) {
	if (!uri || uri.scheme !== CODEX_SCHEME || uri.authority !== CODEX_AUTHORITY) return null;
	const parts = uri.path.replace(/^\//, '').split('/');
	if (parts.length < 2) return null;
	return (parts[0] === 'local' || parts[0] === 'remote') ? parts[1] : null;
}

// Codex records a subagent as a thread of its own, alongside the chat that
// spawned it: same table, same shape, `thread_source` = "subagent" and a
// `source` JSON naming the parent. One conversation that fans out to nine
// helpers therefore stores ten threads, and listing the table as-is showed
// nine phantom chats, each titled with the parent's first message.
// Codex keeps a thread's name in two places. threads.name in state_5.sqlite is
// a mirror; ~/.codex/session_index.jsonl is an append-only log with one record
// per naming event ({id, thread_name, updated_at}) and is what Codex's own
// window reads, so the newest record per id is the name. Since 2026-09-19 a
// rename reaches only the log, and a thread that had a mirrored name loses it
// the moment Codex resumes and re-derives the row from its rollout (name NULL,
// title back to the first message). Trusting sqlite alone made a renamed chat
// fall back to "# Handover — 2026-09-19 …" in the panel while Codex showed
// "ORDER-FLOW".
const NAME_LOG_MAX_BYTES = 8 * 1024 * 1024;
const nameLogCache = { file: null, mtimeMs: -1, size: -1, names: new Map() };

// Newest non-empty name per thread id. Cached on mtime+size, so the 45 s sweep
// and every tab event cost one stat, not a parse. A log past 8 MiB is read
// from its tail: older threads then fall back to the sqlite name, which beats
// loading a multi-megabyte file on every refresh.
function readNameLog() {
	const file = path.join(codexDir(), 'session_index.jsonl');
	let stat;
	try { stat = fs.statSync(file); } catch (_) { return new Map(); }
	if (nameLogCache.file === file && nameLogCache.mtimeMs === stat.mtimeMs && nameLogCache.size === stat.size) {
		return nameLogCache.names;
	}
	let text = '';
	try {
		if (stat.size <= NAME_LOG_MAX_BYTES) {
			text = fs.readFileSync(file, 'utf8');
		} else {
			const fd = fs.openSync(file, 'r');
			try {
				const buf = Buffer.alloc(NAME_LOG_MAX_BYTES);
				fs.readSync(fd, buf, 0, NAME_LOG_MAX_BYTES, stat.size - NAME_LOG_MAX_BYTES);
				text = buf.toString('utf8');
			} finally { fs.closeSync(fd); }
			text = text.slice(text.indexOf('\n') + 1); // first line is cut mid-record
		}
	} catch (_) { return nameLogCache.file === file ? nameLogCache.names : new Map(); }
	const names = new Map();
	for (const raw of text.replace(/^\uFEFF/, '').split('\n')) {
		const line = raw.trim();
		if (!line) continue;
		try {
			const rec = JSON.parse(line);
			const name = typeof rec.thread_name === 'string' ? rec.thread_name.trim() : '';
			// A record without a name says nothing; it must not blank a name an
			// earlier record set.
			if (!rec.id || !name) continue;
			names.set(rec.id, { name, updatedAt: rec.updated_at ? Date.parse(rec.updated_at) || 0 : 0 });
		} catch (_) { /* partial or corrupt line */ }
	}
	nameLogCache.file = file;
	nameLogCache.mtimeMs = stat.mtimeMs;
	nameLogCache.size = stat.size;
	nameLogCache.names = names;
	return names;
}

class CodexIndex {
	constructor() {
		this.byId = new Map();
		this.subagentsByParent = new Map();
		// codex exec rows: threads spawned via CLI (e.g. by a Claude
		// orchestrator running codex exec "prompt"). Kept separately so
		// they never appear as standalone chats but can be matched to a
		// Claude parent by time overlap.
		this.execById = new Map();
		this.source = 'none';
		this.sourceFile = null; // basename of the sqlite db actually read
	}

	subagentsFor(threadId, activeSince) {
		const all = this.subagentsByParent.get(threadId) || [];
		return all.filter((sub) => sub.lastActivity >= activeSince);
	}

	refresh() {
		if (DatabaseSync) {
			if (this._fromDatabase()) return;
			// The database exists but could not be read (locked mid-write, WAL
			// unreadable, a newer schema). Falling back to the JSONL index here
			// would replace a full chat list with a stale handful — the
			// "chats disappeared" report. Keep the last good read instead.
			if (this.source === 'sqlite' && this.byId.size) return;
		}
		this._fromSessionIndex();
	}

	_fromDatabase() {
		const file = codexStateDb();
		if (!file) return false;
		let db;
		try {
			// Read-only, always: Codex owns this database and may be writing it.
			db = new DatabaseSync(file, { readOnly: true });
			// Older Codex builds ship fewer columns; selecting a column that is
			// not there throws, which used to dump the whole install on the
			// JSONL fallback. Ask the schema first; a missing column simply
			// reads as null on every row.
			const have = new Set(db.prepare('PRAGMA table_info(threads)').all().map((c) => c.name));
			const wanted = ['id', 'name', 'title', 'tokens_used', 'model', 'reasoning_effort',
				'updated_at_ms', 'archived', 'thread_source', 'source', 'agent_nickname',
				'agent_path', 'rollout_path', 'recency_at_ms', 'first_user_message', 'is_pinned'];
			const cols = wanted.filter((c) => have.has(c));
			if (!cols.includes('id')) return false;
			const rows = db.prepare(`SELECT ${cols.join(', ')} FROM threads`).all();
			const names = readNameLog();
			const next = new Map();
			const children = new Map();
			const exec = new Map();
			for (const row of rows) {
				// codex exec rows: kept for cross-provider matching instead
				// of dropped. A Claude orchestrator spawns OpenAI subagents
				// via codex exec; those render as children of the Claude chat.
				if (row.source === 'exec') {
					if (isGuardianTitle(row.name) || isGuardianTitle(row.title) || isGuardianTitle(row.first_user_message)) continue;
					const logged = names.get(row.id);
					exec.set(row.id, {
						id: row.id,
						title: (logged && logged.name) || row.name || row.title,
						tokens: Number(row.tokens_used) || 0,
						model: row.model,
						lastActivity: Number(row.updated_at_ms) || 0,
						name: row.agent_nickname || threadLabel(row.name || row.title) || 'codex exec',
					});
					continue;
				}
				// Last-resort guard for guardian rows a build stored with
				// neither thread_source='subagent' nor a parseable source blob.
				if (isGuardianTitle(row.name) || isGuardianTitle(row.title) || isGuardianTitle(row.first_user_message)) continue;
				const logged = names.get(row.id);
				const entry = {
					title: (logged && logged.name) || row.name || row.title,
					// Where the label came from, for the diagnostics and the tests: a
					// panel that shows a first-message title should be traceable to a
					// missing log record, not to a guess.
					titleSource: logged ? 'log' : row.name ? 'name' : 'title',
					tokens: Number(row.tokens_used) || 0,
					model: row.model,
					effort: row.reasoning_effort,
					lastActivity: Number(row.updated_at_ms) || 0,
					archived: !!row.archived,
					pinned: !!row.is_pinned,
					// For the digest of an archived thread (archiveItems.js).
					rolloutPath: row.rollout_path || null,
				};
				// updated_at_ms stalls the moment work goes to the cloud; the
				// rollout file keeps moving for local work. Take the newest of
				// the three signals.
				try {
					if (row.rollout_path) {
						const mtime = fs.statSync(row.rollout_path).mtimeMs;
						if (mtime > entry.lastActivity) entry.lastActivity = mtime;
					}
				} catch (_) { /* rollout gone or unreadable */ }
				if (Number(row.recency_at_ms) > entry.lastActivity) entry.lastActivity = Number(row.recency_at_ms);
				// Some builds leave thread_source NULL on subagent rows, so the
				// source blob is an equal authority on what spawned the thread.
				if (row.thread_source === 'subagent' || subagentSource(row.source)) {
					const parent = parentThreadId(row.source);
					// A subagent with no traceable parent is dropped rather than
					// listed: it is still not a chat anyone opened.
					if (!parent) continue;
					entry.id = row.id;
					entry.name = row.agent_nickname
						|| (row.agent_path ? String(row.agent_path).split('/').filter(Boolean).pop() : null)
						|| (row.model === 'codex-auto-review' ? 'review' : 'agent');
					const list = children.get(parent) || [];
					list.push(entry);
					children.set(parent, list);
					continue;
				}
				next.set(row.id, entry);
			}
			for (const list of children.values()) list.sort((a, b) => b.lastActivity - a.lastActivity);
			this.byId = next;
			this.subagentsByParent = children;
			this.execById = exec;
			this.source = 'sqlite';
			this.sourceFile = path.basename(file);
			return true;
		} catch (_) {
			return false; // locked, WAL unreadable, or an older schema
		} finally {
			if (db) { try { db.close(); } catch (_) { /* already gone */ } }
		}
	}

	// Names and timestamps only — enough to render a row when sqlite is out of
	// reach, just without token counts.
	_fromSessionIndex() {
		const next = new Map();
		for (const [id, { name, updatedAt }] of readNameLog()) {
			// Same guardian guard as the sqlite path — the JSONL index has
			// no thread_source field to filter on.
			if (isGuardianTitle(name)) continue;
			next.set(id, { title: name, titleSource: 'log', tokens: 0, lastActivity: updatedAt });
		}
		this.byId = next;
		this.source = 'index';
	}

	lookup(id) { return id ? this.byId.get(id) : undefined; }
}

// One line, first sentence, no markdown — a Codex thread's title is whatever
// the user typed first, newlines and all.
function threadLabel(title) {
	if (!title) return '(untitled)';
	const flat = String(title).replace(/\s+/g, ' ').replace(/^[#>*\-\s]+/, '').trim();
	const stop = flat.search(/[.?!](\s|$)/);
	const line = stop > 20 ? flat.slice(0, stop + 1) : flat;
	return line.length > 72 ? `${line.slice(0, 71)}…` : line;
}

function codexUri(conversationId) {
	return vscode.Uri.parse(`${CODEX_SCHEME}://${CODEX_AUTHORITY}/local/${conversationId}`);
}

// The extension's own new-panel command. Its /extension/panel/new route used to
// paint an empty page — the URI parser read uri.fsPath, mangling the route into
// backslashes on Windows (upstream openai/codex#21863) — which is why an earlier
// version of this command detoured through the sidebar and watched ~/.codex for
// the new thread id. With the route bug patched in the installed bundle
// (upstream openai/codex#21863), the route resolves and the panel opens as a normal editor tab, which
// is exactly the Claude behaviour. The tab lands in CHATS via codexTabs() as
// soon as the conversation exists.
const CODEX_EXTENSION_ID = 'openai.chatgpt';
const ANTIGRAVITY_EXTENSION_ID = 'google.google-antigravity';
const antigravityState = new AntigravityWorkspaceState();

function antigravityInWindow(entry, cutoff, activeId) {
	if (!entry) return false;
	if (entry.pinned) return true;
	if (activeId && entry.id === activeId) return true;
	if (entry.waitingQuestion || entry.runState === 'RUN_STATE_RUNNING' || entry.runState === 'RUN_STATE_CANCELLING') return true;
	return !cutoff || entry.lastActivity >= cutoff;
}

function requireAntigravity() {
	if (vscode.extensions.getExtension(ANTIGRAVITY_EXTENSION_ID)) return true;
	vscode.window.showWarningMessage('This needs the Google Antigravity extension, which is not installed.');
	return false;
}

async function openAntigravityConversation(conversationId) {
	if (!requireAntigravity()) return false;
	try {
		await vscode.commands.executeCommand('antigravity.openConversation', conversationId);
		return true;
	} catch (_) {
		try {
			await vscode.commands.executeCommand('antigravity.panel.focus');
		} catch (err) {
			vscode.window.showErrorMessage(`Could not open Antigravity conversation — ${err.message}`);
		}
		return false;
	}
}

async function newAntigravityChat() {
	if (!requireAntigravity()) return false;
	try {
		await vscode.commands.executeCommand('antigravity.startNewConversation');
		return true;
	} catch (err) {
		vscode.window.showErrorMessage(`Could not start a new Antigravity chat: ${err.message}`);
		return false;
	}
}

// register() hands over its Output-channel logger so the free-function Codex
// commands can trace the sidebar route they navigate to.
let codexLog = null;

// Codex features are dead weight without the extension that owns the data, so
// name it rather than failing quietly on a missing command or an absent
// ~/.codex.
function requireCodex() {
	if (vscode.extensions.getExtension(CODEX_EXTENSION_ID)) return true;
	vscode.window.showWarningMessage('This needs the Codex (ChatGPT) extension, which is not installed.');
	return false;
}

async function newCodexInTab() {
	if (!requireCodex()) return;
	// createNewPanel picks its own column — the active text editor's, else
	// ViewColumn.Active — so a new agent lands wherever the last file was open
	// rather than beside the chats. Note where it belongs first: the Codex
	// column, else the group right of the Claude column, else wherever the
	// panel opened.
	const codexCol = codexColumn();
	const claudeCol = claudeColumn();
	const side = sideColumnIndex();
	// The column right of the Claude column, unless that is the side column.
	const right = claudeCol === null ? -1
		: vscode.window.tabGroups.all.findIndex((g, i) => columnPosition(i) === columnPosition(claudeCol) + 1);
	// No column right of the Claude column: the agent goes into the Claude
	// column and one step right, which makes the Codex column.
	const makeRight = codexCol === null && claudeCol !== null && right === -1;
	const targetIndex = codexCol !== null ? codexCol
		: right !== -1 && right !== side ? right
		: claudeCol;
	const before = new Set(codexTabs().map((t) => t.tab));
	await vscode.commands.executeCommand('chatgpt.newCodexPanel');
	if (targetIndex === null) return;

	// The panel is created asynchronously and, since the 26.59 build, can take
	// several seconds to register as a tab. Wait for a Codex tab that was not
	// there before, in any group — it need not be the active one.
	let fresh = null;
	for (let attempt = 0; attempt < 100 && !fresh; attempt++) {
		await new Promise((r) => setTimeout(r, 150));
		fresh = codexTabs().find((t) => !before.has(t.tab)) || null;
	}
	if (!fresh) return;
	if (fresh.groupIndex === targetIndex && !makeRight) return;

	// Activate it where it is, then move it into the target column.
	await vscode.commands.executeCommand('openEditorsTools.focusChat', fresh.groupIndex, fresh.tabIndex);
	if (fresh.groupIndex !== targetIndex) await moveActiveEditorToGroup(targetIndex);
	if (makeRight) await vscode.commands.executeCommand('moveActiveEditor', { to: 'right', by: 'group' });
}

// Which surface a Codex thread opens on: navigate the existing Codex sidebar
// panel, or open a fresh editor tab. Some users keep the Codex chat as the
// sidebar view (placed in the editor area), others run a single conversation
// panel — so the choice is a setting with an auto default. In "auto" the
// sidebar wins whenever a Codex sidebar view is already on screen (codexTabs()
// flags a dragged-out view view:true) OR no Codex conversation editor tab
// exists at all, so a single-panel layout never grows a third surface. With a
// conversation editor tab open and no sidebar view, "auto" keeps opening tabs.
function resolveCodexTarget() {
	const setting = vscode.workspace.getConfiguration('openEditorsTools').get('codexOpenTarget', 'auto');
	if (setting === 'sidebar' || setting === 'editor') return setting;
	const tabs = codexTabs();
	const hasSidebarView = tabs.some((t) => t.view === true);
	const hasConversationEditor = tabs.some((t) => t.view !== true && t.conversationId);
	return (hasSidebarView || !hasConversationEditor) ? 'sidebar' : 'editor';
}

// Load a thread into the existing Codex sidebar panel. The extension registers
// a UriHandler whose handleUri posts navigate-to-route to the sidebar webview,
// so opening vscode://openai.chatgpt/local/<id> routes that panel to the
// thread rather than spawning a tab. chatgpt.openSidebar first reveals the view
// wherever it lives (side bar or editor area); both steps are best-effort, so a
// one-time "Allow … to open this URI" prompt or a missing command cannot
// strand the caller.
async function openCodexInSidebar(conversationId) {
	try { await vscode.commands.executeCommand('chatgpt.openSidebar'); } catch (_) { /* reveal is best-effort */ }
	const route = `vscode://${CODEX_EXTENSION_ID}/local/${conversationId}`;
	if (codexLog) codexLog(`codex sidebar route: ${route}`);
	await vscode.env.openExternal(vscode.Uri.parse(route));
}

// Open a thread as a Codex custom-editor tab in the Codex column — the group
// most Codex conversation tabs already sit in, else one group right of the
// Claude column (ViewColumn is 1-based, so Claude group index N is column
// N + 2), else wherever the host puts it.
async function openCodexInEditor(conversationId) {
	await vscode.commands.executeCommand('vscode.openWith', codexUri(conversationId), CODEX_VIEW_TYPE, codexViewColumn());
}

// Where a Codex editor tab opens: the Codex column, else the column right of
// the Claude column (a new one when there is none), never the side column;
// with the side column next to the Claude column, the Claude column itself.
function codexViewColumn() {
	const codexCol = codexColumn();
	if (codexCol !== null) return columnPosition(codexCol);
	const claudeCol = claudeColumn();
	if (claudeCol === null) return undefined;
	const side = sideColumnIndex();
	const next = columnPosition(claudeCol) + 1;
	return side !== null && columnPosition(side) === next ? columnPosition(claudeCol) : next;
}

// ── Right-click placement ──────────────────────────────────────────────────
// Every chat row offers Open in Middle and Open in Side Panel. For a Codex
// chat the side panel is Codex's own sidebar view. For a Claude chat it is an
// editor column at the right edge, the side column. Claude Code 2.1.289
// cannot hand a running process between its own side panel and a tab: a tab
// opened on a chat its side panel holds only reveals the side panel, or
// starts a second process after asking. A tab moved between editor columns
// keeps its webview and its process. So every Claude move is a tab move, and
// a running turn, its background shells and its monitors keep going.

// A Codex thread as a tab in the Claude column, the middle of the
// three-column layout. openCodexInEditor targets the Codex column.
async function openCodexInMiddle(conversationId) {
	const claudeCol = claudeColumn();
	const viewColumn = claudeCol !== null ? vscode.window.tabGroups.all[claudeCol].viewColumn : undefined;
	await vscode.commands.executeCommand('vscode.openWith', codexUri(conversationId), CODEX_VIEW_TYPE, viewColumn);
}

// Moves that rewrite claudeCode.preferredLocation or end a process run one
// at a time; two overlapping ones would restore the setting under each other.
let sidePanelMoves = Promise.resolve();
let placementLog = () => {};
let transcriptIndex = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The Claude sessions whose tabs live in the side column, kept per workspace
// so the column is known again after a window reload.
const SIDE_COLUMN_KEY = 'openEditorsTools.sideColumnSessions';
// A new side column takes this share of the editor width, like a side panel.
const SIDE_COLUMN_SHARE = 0.3;
const sideColumnSessions = new Set();
let sideColumnStore = null;
function loadSideColumn(store) {
	sideColumnStore = store || null;
	sideColumnSessions.clear();
	try {
		const saved = store ? store.get(SIDE_COLUMN_KEY, []) : [];
		for (const id of Array.isArray(saved) ? saved : []) if (typeof id === 'string') sideColumnSessions.add(id);
	} catch (_) { /* nothing saved */ }
}
function saveSideColumn() {
	if (!sideColumnStore) return;
	Promise.resolve(sideColumnStore.update(SIDE_COLUMN_KEY, [...sideColumnSessions])).catch(() => {});
}

// Which session a Claude tab shows: the last render's answer, else the one
// transcript its label names. A tab that moved is a new Tab object, so the
// render map can be one move behind.
function ownerOfTab(tab) {
	const known = lastTabOwners.get(tab);
	if (known) return known;
	if (!transcriptIndex) return null;
	const key = titleKey(tab.label);
	if (!key || /^claude code$/.test(key)) return null;
	let owner = null;
	for (const entry of transcriptIndex.byFile.values()) {
		if (!entryCarries(entry, key)) continue;
		if (owner && owner !== entry.sessionId) return null;
		owner = entry.sessionId;
	}
	return owner;
}
function isSideTab(t) {
	const sid = ownerOfTab(t.tab);
	return !!sid && sideColumnSessions.has(sid);
}
// The right-most editor group, by column.
function rightmostGroup() {
	const all = vscode.window.tabGroups.all;
	let best = -1;
	for (let i = 0; i < all.length; i++) if (best === -1 || columnPosition(i) > columnPosition(best)) best = i;
	return best === -1 ? null : best;
}
// The side column's group index, or null. It lives at the right edge: the
// right-most group, when that group holds a side chat and is not the only
// group (a lone group is the middle, whatever it holds).
function sideColumnIndex() {
	if (vscode.window.tabGroups.all.length < 2) return null;
	const right = rightmostGroup();
	return claudeTabs().some((t) => t.groupIndex === right && isSideTab(t)) ? right : null;
}
// Moves and layouts in flight: the side list is not pruned meanwhile, since a
// tab on its way still sits in its old group.
let placementsInFlight = 0;
// Tabs come to the front for a moment so that Claude Code starts their chats
// again (reloadResume.js). Nobody reads them then: no chat counts as read and
// no tab moves to the top.
let revealing = 0;
async function whilePlacing(fn) {
	placementsInFlight++;
	try { return await fn(); } finally { placementsInFlight--; }
}
// Where a session's tab sits now, or null.
function sessionTab(sessionId) {
	return claudeTabs().find((t) => ownerOfTab(t.tab) === sessionId) || null;
}
// Focus a session's tab and confirm it is the active one: a row's saved
// indices can be stale, and a group past the fifth has no focus command.
async function focusSessionTab(sessionId) {
	const t = sessionTab(sessionId);
	if (!t) return null;
	await vscode.commands.executeCommand('openEditorsTools.focusChat', t.groupIndex, t.tabIndex);
	const active = activeClaudeTab();
	if (!active || ownerOfTab(active.tab) !== sessionId) {
		placementLog(`placement: could not focus the tab of ${sessionId}`);
		return null;
	}
	return active;
}

// A new side column narrows to a side panel's width. Only a flat row of
// columns is resized; a nested layout is left as the user built it.
async function sizeSideColumn() {
	try {
		const layout = await vscode.commands.executeCommand('vscode.getEditorLayout');
		if (!layout || layout.orientation !== 0 || !Array.isArray(layout.groups) || layout.groups.length < 2) return;
		if (layout.groups.some((g) => Array.isArray(g.groups) && g.groups.length)) return;
		const sizes = layout.groups.map((g) => Number(g.size) > 0 ? Number(g.size) : 1);
		const total = sizes.reduce((a, b) => a + b, 0);
		const last = sizes.length - 1;
		const rest = total - sizes[last];
		const groups = sizes.map((size, i) => ({ size: i === last ? total * SIDE_COLUMN_SHARE : (size / rest) * total * (1 - SIDE_COLUMN_SHARE) }));
		await vscode.commands.executeCommand('vscode.setEditorLayout', { orientation: 0, groups });
	} catch (err) {
		placementLog(`side column: resize skipped — ${err.message}`);
	}
}

// A Claude tab moves into the side column: the existing one, or a new editor
// group at the right edge. The tab moves, so the chat keeps running.
function moveTabToSideColumn(sessionId) {
	return whilePlacing(async () => {
		const side = sideColumnIndex();
		const wasMember = sideColumnSessions.has(sessionId);
		const tab = await focusSessionTab(sessionId);
		if (!tab) return false;
		if (side !== null && tab.groupIndex === side && wasMember) return true;
		sideColumnSessions.add(sessionId);
		try {
			if (side !== null) {
				if (tab.groupIndex !== side) await moveActiveEditorToGroup(side);
			} else {
				// No side column yet. Into the right-most group, then one
				// further right, which makes the new group.
				if (tab.groupIndex !== rightmostGroup()) await vscode.commands.executeCommand('moveActiveEditor', { to: 'last', by: 'group' });
				await vscode.commands.executeCommand('moveActiveEditor', { to: 'right', by: 'group' });
				await sizeSideColumn();
				placementLog(`side column: new column for ${sessionId}`);
			}
		} catch (err) {
			if (!wasMember) sideColumnSessions.delete(sessionId);
			throw err;
		}
		saveSideColumn();
		return true;
	});
}

// A chat that sits between turns can give its process up; one that works on a
// turn, or still owns a background shell, agent or monitor, cannot (those die
// with the process).
function chatIsBusy(sessionId, rec) {
	if (rec.status !== 'idle') return true;
	const entry = transcriptIndex && transcriptIndex.entryFor(sessionId);
	return liveBackgroundTasks(entry, rec.startedAt, Date.now(), { pid: rec.pid }).length > 0;
}

// Claude Code's side panel switches to a fresh, empty chat: the one way to
// make it stop showing a session (activating it with no session id starts a
// new one, read in 2.1.289). Claude Code routes an open there only when the
// open is programmatic with 'honor-preferred-location' and
// claudeCode.preferredLocation is "sidebar", so the setting is flipped for
// that one call and put back. False when a workspace setting pins chats out
// of the side panel, or Claude Code refused.
async function showFreshChatInSidePanel() {
	const cfg = () => vscode.workspace.getConfiguration('claudeCode');
	const inspected = cfg().inspect('preferredLocation') || {};
	for (const v of [inspected.workspaceValue, inspected.workspaceFolderValue]) {
		if (v !== undefined && v !== 'sidebar') return false;
	}
	const prev = inspected.globalValue;
	const flip = cfg().get('preferredLocation') !== 'sidebar';
	if (flip) await cfg().update('preferredLocation', 'sidebar', vscode.ConfigurationTarget.Global);
	try {
		await openClaudeChatByHand(undefined, undefined, undefined, undefined, undefined,
			{ programmatic: 'honor-preferred-location' });
		if (claudeState.sidePanelSession) claudeState.sidePanelSession = null;
		return true;
	} catch (err) {
		placementLog(`side panel: fresh chat failed — ${err.message}`);
		return false;
	} finally {
		if (flip) await cfg().update('preferredLocation', prev, vscode.ConfigurationTarget.Global);
	}
}

// A tab in this window shows the session: its label carries the session's
// title. Read live from the tab strip, not from the last render.
let lastTabOwners = new Map();
// Tabs Agent View opened for a session it already knows: a chat an agent asked
// for gets its session id from the registry before its first message, and its
// tab keeps Claude Code's default label until that message arrives. Without
// this the tab would show as an empty chat and the titled transcript as a
// closed one. A tab that took another label or another session drops out.
const boundTabs = new Map();
function activeClaudeTab() {
	const groups = vscode.window.tabGroups.all;
	const g = groups.findIndex((x) => x.isActive);
	if (g === -1) return null;
	return claudeTabs().find((t) => t.groupIndex === g && groups[g].activeTab === t.tab) || null;
}
function tabShowsSession(sessionId) {
	const entry = transcriptIndex && transcriptIndex.entryFor(sessionId);
	if (!entry || !entry.title) return false;
	return claudeTabs().some((t) => {
		const owner = lastTabOwners.get(t.tab);
		return (owner === undefined || owner === sessionId) && entryCarries(entry, titleKey(t.tab.label));
	});
}

// A Claude session opened as a tab in the Claude column. 'tab' when a tab
// came (more Claude tabs than before, or one that carries the session's
// title), 'no-tab' when Claude Code put it elsewhere (its side panel),
// 'error' when the open threw. A user who picked "sidebar" for new chats
// keeps it: after a plain open Claude Code records "panel", unawaited.
// `keepInSide`: the caller moves the tab into the side column next, so no
// middle is split off for it.
async function openClaudeInMiddleTab(sessionId, { keepInSide = false } = {}) {
	const column = claudeColumn();
	const side = sideColumnIndex();
	// No middle yet (every Claude tab in the side column): the tab opens in
	// the side column, and once it is there it splits off into a new middle.
	// A group made ahead of the open would stay behind, empty, if it failed.
	const splitOff = column === null && side !== null && !keepInSide;
	if (column !== null) await focusGroup(column);
	else if (side !== null) await focusGroup(side);
	const tabsBefore = claudeTabs().length;
	const location = () => (vscode.workspace.getConfiguration('claudeCode').inspect('preferredLocation') || {}).globalValue;
	const prevLocation = location();
	const settle = async (done, rounds) => { for (let i = 0; i < rounds && !done(); i++) await sleep(250); };
	const tabCame = () => claudeTabs().length > tabsBefore || tabShowsSession(sessionId);
	try {
		await openClaudeChatByHand(sessionId);
	} catch (err) {
		vscode.window.showErrorMessage(`Could not open the chat in the middle — ${err.message}`);
		return 'error';
	}
	if (prevLocation === 'sidebar') {
		await settle(() => location() !== 'sidebar', 6);
		if (location() !== 'sidebar') await vscode.workspace.getConfiguration('claudeCode').update('preferredLocation', 'sidebar', vscode.ConfigurationTarget.Global);
	}
	// Claude Code creates the tab inside the open itself; three seconds also
	// cover a slow window.
	await settle(tabCame, 12);
	if (!tabCame()) return 'no-tab';
	if (splitOff) await splitOffMiddle(sessionId);
	return 'tab';
}

// A Claude tab in the side column, not a member of it, becomes the middle: a
// new group directly left of the side column (the neighbour there may be the
// Codex column), then the side column back to a side panel's width.
async function splitOffMiddle(sessionId) {
	const active = activeClaudeTab();
	if (active && !ownerOfTab(active.tab)) lastTabOwners.set(active.tab, sessionId);
	const tab = await focusSessionTab(sessionId);
	if (!tab || tab.groupIndex !== sideColumnIndex()) return;
	await vscode.commands.executeCommand('workbench.action.newGroupLeft');
	if (!(await focusSessionTab(sessionId))) return;
	await vscode.commands.executeCommand('moveActiveEditor', { to: 'left', by: 'group' });
	await sizeSideColumn();
}

// A chat in Claude Code's own side panel (put there through Claude Code's
// UI) moving to a tab. Claude Code answers every open of such a chat by
// showing it in the side panel, for as long as the side panel shows it or
// keeps a process on it, and it has no hand-over. So, as the one way out: end
// the chat's process (its transcript stays), open it as a tab, and check that
// a tab came. When the side panel showed the chat, Claude Code revealed and
// resumed it there instead; the second round switches the side panel to a
// fresh chat (now certain to replace this one) and tries again. The first
// round never does: Claude Code's saved state can be a minute old, and a
// fresh chat in place of whatever the side panel shows now would discard its
// draft. A chat at work, or one that still runs background work, asks first,
// and is checked again right before each step that would stop it.
const middleMoves = new Set();
function moveOutOfSidePanel(sessionId) {
	const run = sidePanelMoves.then(() => moveOutOfSidePanelNow(sessionId));
	sidePanelMoves = run.catch(() => {});
	return run;
}
async function moveOutOfSidePanelNow(sessionId) {
	let consented = false;
	const askIfBusy = async () => {
		const rec = liveSessionRecord(sessionId);
		if (consented || !rec || !chatIsBusy(sessionId, rec)) return true;
		const pick = await vscode.window.showWarningMessage(
			'This chat is working, or still runs background work. Moving it out of the side panel stops all of it.',
			{ modal: true }, 'Move anyway');
		consented = pick === 'Move anyway';
		return consented;
	};
	for (let round = 0; round < 2; round++) {
		// Round 2 ends the process Claude Code resumed while revealing the
		// chat; a turn typed into it since is asked about anew.
		if (round > 0) consented = false;
		if (!(await askIfBusy())) return false;
		if (round > 0) {
			if (!(await showFreshChatInSidePanel())) break;
			await sleep(700);
			if (!(await askIfBusy())) return false;
		}
		const result = await endClaudeProcess(sessionId);
		placementLog(`middle: end side-panel process of ${sessionId} -> ${result} (round ${round + 1})`);
		if (result === 'refused' || result === 'unknown') {
			vscode.window.showInformationMessage(result === 'unknown'
				? 'Agent View could not inspect the process that runs this chat, so it left it running. Try Open in Middle again in a moment.'
				: 'Agent View could not tell for certain which process runs this chat, so it left it running. Close the chat in the side panel, or reload the window, to free it.');
			return false;
		}
		if (claudeState.sidePanelSession === sessionId) claudeState.sidePanelSession = null;
		if (result === 'ended') await sleep(600);
		const opened = await openClaudeInMiddleTab(sessionId);
		if (opened === 'tab') return true;
		if (opened === 'error') return false;
	}
	vscode.window.showInformationMessage('Claude Code kept this chat in its side panel. Switch the side panel to another chat, then use Open in Middle again.');
	return false;
}

// A chat tab that is already open moves into the Claude column, so no second
// editor opens on the same thread. Same move as newCodexInTab. A tab leaving
// the side column leaves its list; with every Claude tab in the side column,
// the middle is a new group left of it.
async function moveTabToClaudeColumn(groupIndex, tabIndex, sessionId = null) {
	return whilePlacing(async () => {
		const target = claudeColumn();
		let tab = { groupIndex, tabIndex };
		if (sessionId) {
			tab = await focusSessionTab(sessionId);
			if (!tab) return;
		} else {
			await vscode.commands.executeCommand('openEditorsTools.focusChat', groupIndex, tabIndex);
		}
		const fromSide = !!sessionId && sideColumnSessions.delete(sessionId);
		if (fromSide) saveSideColumn();
		if (target === tab.groupIndex) return;
		if (target === null) {
			// Every Claude tab sat in the side column: the middle is a new,
			// empty group directly left of it (the neighbour there may be the
			// Codex column).
			if (fromSide && sessionId) {
				await vscode.commands.executeCommand('workbench.action.newGroupLeft');
				if (!(await focusSessionTab(sessionId))) return;
				await vscode.commands.executeCommand('moveActiveEditor', { to: 'left', by: 'group' });
				if (vscode.window.tabGroups.all.length > 1 && sideColumnIndex() !== null) await sizeSideColumn();
			}
			return;
		}
		await moveActiveEditorToGroup(target);
	});
}

// What a right-clicked row points at, or null for rows that are not chats.
const CLAUDE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function placementTarget(item) {
	if (!item) return null;
	if (item.contextValue === 'claudeChat' || item.contextValue === 'closedClaudeChat') {
		// A row with child rows carries PARENT_ID_SUFFIX after the session id.
		const id = String(item.id || '').replace(/^(?:chat|closed):/, '').replace(PARENT_ID_SUFFIX, '');
		return CLAUDE_SESSION_ID.test(id) ? { kind: 'claude', sessionId: id } : null;
	}
	if ((item.contextValue === 'codexChat' || item.contextValue === 'closedCodexChat') && item.conversationId) {
		return { kind: 'codex', conversationId: item.conversationId };
	}
	return null;
}

// "New Codex Agent" honouring the same target choice: in the sidebar a fresh
// chat is chatgpt.newChat once the view is revealed; in an editor tab it is the
// panel path newCodexInTab already drives.
async function newCodexChat() {
	if (!requireCodex()) return;
	if (resolveCodexTarget() === 'sidebar') {
		try { await vscode.commands.executeCommand('chatgpt.openSidebar'); } catch (_) { /* reveal is best-effort */ }
		await vscode.commands.executeCommand('chatgpt.newChat');
		return;
	}
	await newCodexInTab();
}

// The spawn record lives in a JSON blob rather than a column:
//   {"subagent":{"thread_spawn":{"parent_thread_id":"…","agent_nickname":"…"}}}
// with a second shape, {"subagent":{"other":"guardian"}}, for Codex's own
// review passes — those name no parent and are simply not listed.
function subagentSource(source) {
	if (typeof source !== 'string' || source[0] !== '{') return null;
	try {
		const parsed = JSON.parse(source);
		if (!parsed || typeof parsed !== 'object' || !('subagent' in parsed)) return null;
		return parsed.subagent || {};
	} catch (_) { return null; }
}

function parentThreadId(source) {
	const spawn = subagentSource(source);
	return (spawn && spawn.thread_spawn && spawn.thread_spawn.parent_thread_id) || null;
}

// The Codex extension also ships two webview VIEWS (chatgpt.sidebarView and
// chatgpt.sidebarSecondaryView, both titled "Codex"; the title becomes the
// thread name once a chat is open). VS Code lets a view be dragged into the
// editor area, where its tab carries NO recognised input — tab.input is
// undefined — and only the view title survives as the label. Matching that
// label against the thread index is the one way left to recognise such a tab;
// without it an open "POLARITY" view was listed as a closed thread and
// codexColumn() overlooked its group, so openCodexHere's claudeColumn()+2
// fallback kept creating new groups. Set by the ChatsProvider constructor.
let codexIndexForTabs = null;

// A thread id for a view-tab label, null for the "Codex" home view, undefined
// when the label names no Codex thread. Only the Codex index is consulted, so
// a Claude chat sharing the title cannot collide — Claude tabs always carry a
// webview input and never reach this lookup.
function codexViewThreadId(label) {
	const key = String(label || '').trim().toLowerCase();
	if (!key) return undefined;
	if (key === 'codex') return null;
	if (!codexIndexForTabs) return undefined;
	for (const [id, thread] of codexIndexForTabs.byId) {
		if (thread.title && String(thread.title).trim().toLowerCase() === key) return id;
	}
	return undefined;
}

function codexTabs() {
	const out = [];
	const viewTabs = [];
	vscode.window.tabGroups.all.forEach((group, groupIndex) => {
		group.tabs.forEach((tab, tabIndex) => {
			const input = tab.input;
			if (input && input.viewType === CODEX_VIEW_TYPE) {
				// A fresh "New Codex Agent" tab has route /extension/panel/new — no
				// conversation id yet (it gets one server-side once the chat starts,
				// but the tab URI never changes). conversationId stays null for it;
				// the row still belongs in the list, or new agents would be invisible
				// exactly like closed tabs used to be.
				out.push({ tab, groupIndex, tabIndex, conversationId: codexConversationId(input.uri) });
				return;
			}
			// A Codex view dragged into the editor area: no usable input, so the
			// label is the evidence. These are ordinary editor tabs — herding and
			// focus commands treat them like any Codex conversation tab. The
			// guard mirrors _logUnrecognisedTabs: a tab with a viewType OR a uri
			// is an ordinary editor, so a file named after a thread ("notes.md")
			// cannot be claimed as a Codex view.
			if (input && (input.viewType !== undefined || input.uri !== undefined)) return;
			const matched = codexViewThreadId(tab.label);
			if (matched === undefined) return;
			viewTabs.push({ tab, groupIndex, tabIndex, conversationId: matched, view: true });
		});
	});
	// A thread can be on screen twice — its conversation tab plus a dragged-out
	// view, or both sidebar views sharing one title. Each duplicate would get
	// item.id codex:<threadId>, and the tree throws on a repeated id, so only
	// the first appearance of a thread survives. Conversation tabs win: their
	// URI names the thread outright, a view tab only label-matches it.
	const seen = new Set(out.map((t) => t.conversationId).filter(Boolean));
	for (const v of viewTabs) {
		if (v.conversationId && seen.has(v.conversationId)) continue;
		if (v.conversationId) seen.add(v.conversationId);
		out.push(v);
	}
	return out;
}

function claudeTabs() {
	const out = [];
	vscode.window.tabGroups.all.forEach((group, groupIndex) => {
		group.tabs.forEach((tab, tabIndex) => {
			const input = tab.input;
			// VS Code namespaces extension webview view types, so the stored
			// value is "mainThreadWebview-claudeVSCodePanel".
			if (!input || typeof input.viewType !== 'string') return;
			if (!input.viewType.includes('claudeVSCodePanel')) return;
			out.push({ tab, groupIndex, tabIndex });
		});
	});
	return out;
}

// ── Columns ────────────────────────────────────────────────────────────────
// The layout this extension is built for keeps every Claude chat in one editor
// group and every Codex conversation in the group to its right. "The Claude
// column" is wherever most Claude tabs already sit — moving the majority
// toward a single stray would churn the whole layout instead of correcting
// the one tab that drifted.
function columnOf(tabs) {
	if (!tabs.length) return null;
	const counts = new Map();
	for (const t of tabs) counts.set(t.groupIndex, (counts.get(t.groupIndex) || 0) + 1);
	const max = Math.max(...counts.values());
	const tied = [...counts.keys()].filter((g) => counts.get(g) === max).sort((a, b) => a - b);
	if (tied.length === 1) return tied[0];
	// Tie: the group actively showing one of these tabs is the one in use,
	// then the leftmost.
	const groups = vscode.window.tabGroups.all;
	const active = tied.find((g) => tabs.some(
		(t) => t.groupIndex === g && groups[g] && groups[g].activeTab === t.tab));
	return active !== undefined ? active : tied[0];
}

// The middle: where most Claude tabs sit, side-column tabs not counted. Null
// when every Claude tab sits in the side column; a group left of it can be
// the Codex column, so no guess is made.
function claudeColumn() {
	return columnOf(claudeTabs().filter((t) => !isSideTab(t)));
}

// Conversation tabs only: the "New Codex Agent" home page has no conversation
// id and says nothing about where conversations live.
function codexColumn() { return columnOf(codexTabs().filter((t) => t.conversationId)); }

// VS Code ships focus-Nth-group commands only up to the fifth; a higher index
// stays unfocused rather than focusing the wrong group.
const FOCUS_GROUP_COMMANDS = [
	'workbench.action.focusFirstEditorGroup',
	'workbench.action.focusSecondEditorGroup',
	'workbench.action.focusThirdEditorGroup',
	'workbench.action.focusFourthEditorGroup',
	'workbench.action.focusFifthEditorGroup',
];

// Indices here are tabGroups.all indices, which follow creation order. The
// focus-Nth-group commands and moveActiveEditor's 'position' count columns
// left to right; a group's viewColumn is that count. They differ once a group
// was added to the left of another.
function columnPosition(index) {
	const g = vscode.window.tabGroups.all[index];
	return g && g.viewColumn ? g.viewColumn : index + 1;
}
async function focusGroup(index) {
	const cmd = FOCUS_GROUP_COMMANDS[columnPosition(index) - 1];
	if (cmd) await vscode.commands.executeCommand(cmd);
}
// Focus a column by its left-to-right position (1-based).
async function focusColumn(pos) {
	const cmd = FOCUS_GROUP_COMMANDS[pos - 1];
	if (cmd) await vscode.commands.executeCommand(cmd);
}
// The active editor moves into the group at this index. moveActiveEditor's
// 'left' and 'right' go one group only and ignore a value (read in VS Code's
// source); 'position' takes the absolute column.
async function moveActiveEditorToGroup(index) {
	await vscode.commands.executeCommand('moveActiveEditor', { to: 'position', by: 'group', value: columnPosition(index) });
}

// There is no API to activate an arbitrary tab, and a webview tab has no URI
// to re-open — so focus the owning group, then jump by index.
async function activateTab(groupIndex, tabIndex) {
	await focusGroup(groupIndex);
	await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', tabIndex);
}

// ── Row clicks ─────────────────────────────────────────────────────────────
// VS Code (read in 1.151) keeps a row command WITH arguments in a table of the
// extension host, under "<command> /<number>", and gives the row a new number
// on every repaint. The old number is dropped before the window has the new
// one, so a click that lands during a repaint answered "Actual command not
// found, wanted to execute openEditorsTools.focusChat /54984" (23 times in
// December 2026). A command WITHOUT arguments travels by its name alone and has
// no such table. So every row gets a command of its own, named after its chat,
// and what the click does is looked up when it runs: the newest build of the
// list says it. The leading underscore keeps the names out of the Keyboard
// Shortcuts editor. A name stays registered until the window closes, because a
// row the window still shows can be older than the list.
const ROW_COMMAND = '_openEditorsTools.row:';
const rowCommands = {
	runs: new Map(),
	registered: [],
	clicks: 0, // counts row clicks: an older one gives way (see showTab)
	of(key, title, run) {
		const command = `${ROW_COMMAND}${key}`;
		if (!this.runs.has(command)) {
			this.registered.push(vscode.commands.registerCommand(command, () => {
				this.clicks += 1;
				const now = this.runs.get(command);
				return now ? now() : undefined;
			}));
		}
		this.runs.set(command, run);
		return { command, title };
	},
	dispose() {
		for (const d of this.registered.splice(0)) { try { d.dispose(); } catch (_) { /* gone */ } }
		this.runs.clear();
	},
};
// A tab with no chat id yet (a new chat) gets its command by the tab itself.
const tabNumbers = new WeakMap();
let lastTabNumber = 0;
function tabKey(tab) {
	if (!tabNumbers.has(tab)) tabNumbers.set(tab, ++lastTabNumber);
	return `tab:${tabNumbers.get(tab)}`;
}
// Where a tab sits right now, or null when it is gone.
function tabPosition(tab) {
	const all = vscode.window.tabGroups.all;
	for (let groupIndex = 0; groupIndex < all.length; groupIndex++) {
		const tabIndex = all[groupIndex].tabs.indexOf(tab);
		if (tabIndex !== -1) return { groupIndex, tabIndex };
	}
	return null;
}
// Brings a tab to the front, wherever it sits by now. False when it is gone or
// VS Code did not focus its group: openEditorAtIndex counts in the focused
// group, so going on would open another chat. When another row is clicked
// meanwhile, that click decides and this one stops, which counts as done.
async function showTab(tab) {
	const click = rowCommands.clicks;
	for (let attempt = 0; attempt < 2; attempt++) {
		const at = tabPosition(tab);
		if (!at) return false;
		await focusGroup(at.groupIndex);
		if (rowCommands.clicks !== click) return true;
		// recentFirst may be moving the tab clicked before this one.
		const now = tabPosition(tab);
		if (!now) return false;
		if (vscode.window.tabGroups.all[now.groupIndex].isActive === false) continue;
		await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', now.tabIndex);
		if (rowCommands.clicks !== click) return true;
		const group = vscode.window.tabGroups.all.find((g) => g.isActive);
		if (group && group.activeTab === tab) return true;
	}
	return false;
}
// A Claude chat: its tab, else Claude Code brings up the session itself (it
// focuses the panel that holds the session, or opens the closed chat).
async function showClaudeChat(sessionId, tab) {
	if (tab && await showTab(tab)) return;
	const moved = sessionTab(sessionId);
	if (moved && moved.tab !== tab && await showTab(moved.tab)) return;
	await vscode.commands.executeCommand('openEditorsTools.reopenClaudeSession', sessionId);
}
async function showCodexChat(conversationId, tab) {
	if (tab && await showTab(tab)) return;
	const moved = codexTabs().find((t) => t.conversationId === conversationId);
	if (moved && moved.tab !== tab && await showTab(moved.tab)) return;
	await vscode.commands.executeCommand('openEditorsTools.openCodexHere', conversationId);
}
// A new chat has no id to look for. A tab moved to another column is a new Tab
// object, so a tab that is gone may still be there under the same name: taken
// when only one tab carries it.
async function showNewChat(tab, tabs) {
	if (await showTab(tab)) return;
	const same = tabs().filter((t) => t.tab.label === tab.label);
	if (same.length === 1 && same[0].tab !== tab) await showTab(same[0].tab);
}

function formatAge(ms) {
	if (!ms) return '';
	const mins = Math.floor((Date.now() - ms) / 60000);
	if (mins < 1) return 'just now';
	if (mins < 60) return `${mins}m`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours}h`;
	const days = Math.floor(hours / 24);
	return days === 1 ? 'yesterday' : `${days}d`;
}

function formatTokens(n) {
	if (!n) return '0';
	if (n >= 1000000) return `${(n / 1000000).toFixed(n >= 10000000 ? 0 : 1)}M`;
	if (n >= 1000) return `${Math.round(n / 1000)}k`;
	return String(n);
}

// How long the agent has been working on the current turn (live), or how long
// the last one took: your last message to the reply that answered it.
// A turn is not over when the orchestrator ends its message while subagents
// it spawned are still writing — the work is theirs until they stop. So the
// turn runs while any subagent is active, and once settled it ends at the
// later of the reply and the last subagent write.
function turnDuration(data, running, subagents) {
	if (!data || !data.lastUserAt) return null;
	const subs = subagents || { all: [], running: [] };
	const live = running || (subs.running && subs.running.length > 0);
	const lastSubWrite = (subs.all || []).reduce((m, a) => Math.max(m, a.mtimeMs || 0), 0);
	const end = live ? Date.now() : Math.max(data.lastReplyAt || 0, lastSubWrite);
	if (!end || end <= data.lastUserAt) return null;
	return formatSpan(end - data.lastUserAt);
}

function formatSpan(ms) {
	const secs = Math.max(0, Math.round(ms / 1000));
	if (secs < 60) return `${secs}s`;
	const mins = Math.floor(secs / 60);
	if (mins < 60) return `${mins}m ${String(secs % 60).padStart(2, '0')}s`;
	return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

// What a cost lacks, as an addition to it (TranscriptIndex.costOf).
function missingText({ missing, host }) {
	if (missing === 'part') return ` for a part of the chat; the rest on ${host} is not counted yet`;
	return missing ? ', its subagents not counted yet' : '';
}
// The cost of a chat in one line, for the rows whose hover text is short.
function costLine(price) {
	if (price.missing === 'part' && !price.own.cost) return `not counted yet on ${price.host}`;
	const n = price.subs ? price.subs.n : 0;
	return `${costText(price.total)}${n ? ` (${n} subagent${n > 1 ? 's' : ''}: ${costText(price.subs)})` : ''}${missingText(price)}`;
}

// Status shows as a file decoration rather than a coloured icon, because the
// row icon is the Claude asterisk — an SVG VS Code renders as-is and will not
// tint. A decoration rides alongside it, so both survive.
const CHAT_SCHEME = 'claude-chat';

const DECORATION = {
	question: {
		badge: '?',
		color: 'charts.orange',
		tooltip: 'Waiting for your answer',
	},
	running: {
		badge: '●',
		color: 'charts.blue',
		tooltip: 'Agent is working',
	},
	// The turn ended, but background work the agent waits for still runs.
	background: {
		badge: '●',
		color: 'charts.blue',
		tooltip: 'Agent is waiting for its background work and goes on when it reports back',
	},
	unread: {
		badge: '●',
		color: 'charts.green',
		tooltip: 'New reply you have not read',
	},
	// Set with right-click → Mark as Unread; clears when you open the chat
	// again or reply in it.
	marked: {
		badge: '●',
		color: 'charts.green',
		tooltip: 'Marked as unread',
	},
};

// A chat whose name starts with the word MASTER in capitals ("MASTER BACKEND")
// runs other chats. It sits first in its section.
function isMasterName(label) {
	return /^MASTER(?:\s|$)/.test(String(label || '').trim());
}

// A chat whose given name has lowercase letters and not one capital ("backend
// search fix") was opened by a master chat, which reports on it. Its status
// keeps its badge and loses its colour. A chat with at least one capital
// letter keeps its colour: the user opened it. Only a name a person or an
// agent gave counts (a custom title, a name stored here, an Antigravity
// annotation), never a title Claude Code or Antigravity made up.
const isQuietName = chatFork.isQuietName;

// The name a chat row shows. A name stored here stands for a custom title the
// transcript does not hold yet; once the transcript holds one, that one wins,
// so a rename inside Claude Code (/rename) shows too.
function namedLabel(stored, data, fallback) {
	if (stored && data && data.customTitle) return data.customTitle;
	return stored || fallback;
}

// The status of a chat whose colour is switched off carries this suffix, so a
// chat renamed from lowercase to a name with capitals, or back, is repainted
// like any other change.
const MUTED_SUFFIX = '|muted';

class ChatDecorations {
	constructor() {
		this.states = new Map();
		this._onDidChangeFileDecorations = new vscode.EventEmitter();
		this.onDidChangeFileDecorations = this._onDidChangeFileDecorations.event;
	}

	// muted: the ids whose badge stays and whose colour goes.
	replace(pairs, muted) {
		const next = new Map();
		for (const [sessionId, state] of pairs) {
			if (sessionId) next.set(sessionId, state && muted && muted.has(sessionId) ? `${state}${MUTED_SUFFIX}` : state);
		}
		// Fire only for rows that actually changed, so an unrelated refresh
		// doesn't repaint the whole tree.
		const changed = [];
		for (const [id, state] of next) {
			if (this.states.get(id) !== state) changed.push(id);
		}
		for (const id of this.states.keys()) {
			if (!next.has(id)) changed.push(id);
		}
		this.states = next;
		if (changed.length) {
			this._onDidChangeFileDecorations.fire(changed.map((id) => uriFor(id)));
		}
	}

	provideFileDecoration(uri) {
		if (uri.scheme !== CHAT_SCHEME) return undefined;
		const state = String(this.states.get(uri.path.replace(/^\//, '')) || '');
		const muted = state.endsWith(MUTED_SUFFIX);
		const spec = DECORATION[muted ? state.slice(0, -MUTED_SUFFIX.length) : state];
		if (!spec) return undefined;
		const decoration = { badge: spec.badge, tooltip: spec.tooltip, propagate: false };
		// Without a colour VS Code draws the name and the badge in the list's own text colour.
		if (!muted) decoration.color = new vscode.ThemeColor(spec.color);
		return decoration;
	}
}

// What you have already read, per session, surviving reloads and restarts in
// globalState. VS Code exposes no "user looked at this webview" event, so the
// panel infers it: a chat is read while its tab is the active one in the
// active group and the window has focus. Two more things count as reading —
// your own last turn in the transcript (you cannot type a reply to something
// you did not read), and first sight of a session, since a fresh install must
// not light up every chat in the history at once.
const SEEN_KEY = 'openEditorsTools.seen';
const MARKS_KEY = 'openEditorsTools.markedUnread';
const SEEN_MAX = 500;

class SeenStore {
	constructor(memento) {
		this.memento = memento;
		this.map = new Map(Object.entries(memento ? memento.get(SEEN_KEY, {}) : {}));
		// "Mark as Unread": sessionId -> { at, armed, label }. A mark holds until
		// the chat is looked at again after it was set, or until you reply in it.
		// armed: the chat's tab left the front at least once since the mark, so
		// reading on in the tab you marked it from does not clear it. label: the
		// tab's label, which lets the tab events arm it with the view hidden.
		this.marks = new Map(Object.entries(memento ? memento.get(MARKS_KEY, {}) : {}));
		// Marks changed in this window. globalState is shared by every window,
		// so a flush writes only these onto what is stored (2026-11-24 review).
		this.marksChanged = new Set();
		this.dirty = false;
	}

	_markChanged(sessionId) {
		this.marksChanged.add(sessionId);
		this.dirty = true;
	}

	markUnread(sessionId, label) {
		if (!sessionId) return;
		this.marks.set(sessionId, { at: Date.now(), armed: false, label: label || null });
		this._markChanged(sessionId);
	}

	isMarked(entry) {
		const m = entry && this.marks.get(entry.sessionId);
		return !!m && !((entry.lastTypedAt || 0) > m.at);
	}

	// A chat whose tab is not the one in front, or that has no tab here.
	arm(sessionId) {
		const m = this.marks.get(sessionId);
		if (!m || m.armed) return;
		m.armed = true;
		this._markChanged(sessionId);
	}

	// The tab in front changed (a tab event, view shown or not): marks set on
	// any other tab are armed.
	armAllBut(frontLabel) {
		for (const [id, m] of this.marks) {
			if (!m.armed && m.label && m.label !== frontLabel) { m.armed = true; this._markChanged(id); }
		}
	}

	// Called for every session the panel knows about, so an unseen id gets its
	// baseline before it can ever count as unread.
	seed(entry) {
		if (!entry || this.map.has(entry.sessionId)) return;
		this.map.set(entry.sessionId, entry.lastActivity || Date.now());
		this.dirty = true;
	}

	mark(sessionId, when) {
		if (!sessionId) return;
		// Looked at again after the tab had left the front: the mark is done.
		const m = this.marks.get(sessionId);
		if (m && m.armed) { this.marks.delete(sessionId); this._markChanged(sessionId); }
		const at = when || Date.now();
		if ((this.map.get(sessionId) || 0) >= at) return;
		this.map.set(sessionId, at);
		this.dirty = true;
	}

	isUnread(entry) {
		if (!entry || !entry.lastReplyAt) return false;
		const floor = Math.max(this.map.get(entry.sessionId) || 0, entry.lastUserAt || 0);
		return entry.lastReplyAt > floor;
	}

	flush() {
		if (!this.dirty || !this.memento) return;
		this.dirty = false;
		// Newest first, capped — the store would otherwise grow for the life of
		// the install, one entry per session ever opened.
		const kept = [...this.map.entries()].sort((a, b) => b[1] - a[1]).slice(0, SEEN_MAX);
		this.map = new Map(kept);
		this.memento.update(SEEN_KEY, Object.fromEntries(kept));
		// Another window may have set or cleared marks since this one loaded:
		// apply only this window's changes to what is stored, then adopt it.
		const stored = new Map(Object.entries(this.memento.get(MARKS_KEY, {}) || {}));
		const changed = this.marksChanged.size > 0;
		for (const id of this.marksChanged) {
			const m = this.marks.get(id);
			if (m) stored.set(id, m);
			else stored.delete(id);
		}
		this.marksChanged.clear();
		const marks = [...stored.entries()].sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, SEEN_MAX);
		this.marks = new Map(marks);
		if (changed) this.memento.update(MARKS_KEY, Object.fromEntries(marks));
	}
}

function uriFor(sessionId) {
	return vscode.Uri.parse(`${CHAT_SCHEME}:/${sessionId}`);
}

// ── Sections ───────────────────────────────────────────────────────────────
// The list is one history, newest first. Sections are folders on top of it:
// a chat dropped into one leaves the flat list and sits under the section.
// Nothing is moved on disk — this is a view, so a section outlives a chat
// being closed and reopened, and a stale entry is ignored rather than shown.
const SECTIONS_KEY = 'openEditorsTools.chatSections';
const sectionStore = {
	// collapsed: the sections the user closed. VS Code forgets a closed row
	// whenever it builds the tree anew (a window reload, a tree rebuild, a
	// section that was empty for a moment) and then opens it from the row's
	// own state, so the state has to live here.
	state: { sections: [], assign: {}, collapsed: [] },
	context: null,
	load(context) {
		if (context) this.context = context;
		const raw = this.context && this.context.workspaceState ? this.context.workspaceState.get(SECTIONS_KEY) : undefined;
		const state = raw && typeof raw === 'object' ? raw : {};
		const sections = Array.isArray(state.sections)
			? state.sections.filter((x) => x && x.id && x.name).map((x) => ({ id: String(x.id), name: String(x.name), parent: x.parent ? String(x.parent) : null }))
			: [];
		const ids = new Set(sections.map((x) => x.id));
		// A section inside one that is gone, inside itself, or in a ring of
		// sections inside each other would be reached from the top by nothing
		// and vanish with its chats: it comes back at the top level instead.
		const parentOf = new Map(sections.map((x) => [x.id, x.parent]));
		for (const sec of sections) {
			if (sec.parent && !ids.has(sec.parent)) { sec.parent = null; parentOf.set(sec.id, null); }
		}
		// A ring is broken at the first of its sections in the order; a
		// section that only hangs off a ring keeps its parent.
		for (const sec of sections) {
			const seen = new Set([sec.id]);
			for (let up = parentOf.get(sec.id); up; up = parentOf.get(up)) {
				if (up === sec.id) { sec.parent = null; parentOf.set(sec.id, null); break; }
				if (seen.has(up)) break;
				seen.add(up);
			}
		}
		const assign = {};
		for (const [key, id] of Object.entries(state.assign || {})) {
			// A chat pointing at a section that no longer exists goes back to the
			// list instead of vanishing.
			if (ids.has(String(id))) assign[key] = String(id);
		}
		const collapsed = Array.isArray(state.collapsed) ? [...new Set(state.collapsed.map(String))].filter((id) => ids.has(id)) : [];
		this.state = { sections, assign, collapsed };
		return this.state;
	},
	isCollapsed(id) {
		return Array.isArray(this.state.collapsed) && this.state.collapsed.includes(id);
	},
	setCollapsed(id, collapsed) {
		if (!id || !this.byId(id)) return false;
		if (!Array.isArray(this.state.collapsed)) this.state.collapsed = [];
		const has = this.state.collapsed.includes(id);
		if (collapsed === has) return false;
		if (collapsed) this.state.collapsed.push(id);
		else this.state.collapsed = this.state.collapsed.filter((x) => x !== id);
		this.save();
		return true;
	},
	save() {
		const store = this.context && this.context.workspaceState;
		if (!store) return;
		Promise.resolve(store.update(SECTIONS_KEY, this.state)).catch(() => {});
	},
	// parentId puts the new section inside another one, last among its
	// sections; without one it goes to the top level, last.
	newSection(name, parentId = null) {
		// A stamp alone collides: two sections made in the same millisecond got
		// one id, and a drop then moved the wrong one — or none at all.
		const id = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
		this.state.sections.push({ id, name, parent: parentId && this.byId(parentId) ? parentId : null });
		this.save();
		return id;
	},
	rename(id, name) {
		const sec = this.state.sections.find((x) => x.id === id);
		if (!sec) return false;
		sec.name = name;
		this.save();
		return true;
	},
	// The sections inside it move up one level, into its own parent, with
	// their chats; its own chats go back to the list.
	remove(id) {
		const gone = this.byId(id);
		if (!gone) return;
		for (const sec of this.state.sections) if (sec.parent === id) sec.parent = gone.parent || null;
		this.state.sections = this.state.sections.filter((x) => x.id !== id);
		for (const [key, val] of Object.entries(this.state.assign)) if (val === id) delete this.state.assign[key];
		if (Array.isArray(this.state.collapsed)) this.state.collapsed = this.state.collapsed.filter((x) => x !== id);
		this.save();
	},
	// Takes beforeId's place in the order, beside it in the same parent.
	move(id, beforeId) {
		const from = this.state.sections.findIndex((x) => x.id === id);
		const to = this.state.sections.findIndex((x) => x.id === beforeId);
		if (from === -1 || to === -1 || from === to || this.isWithin(beforeId, id)) return false;
		const target = this.state.sections[to];
		const [sec] = this.state.sections.splice(from, 1);
		sec.parent = target.parent || null;
		this.state.sections.splice(to, 0, sec);
		this.save();
		return true;
	},
	// The last place at the top level: a section dropped on the chat list
	// below the sections goes there, out of any section it was in.
	moveToEnd(id) {
		const from = this.state.sections.findIndex((x) => x.id === id);
		if (from === -1) return false;
		const sec = this.state.sections[from];
		if (!sec.parent && from === this.state.sections.length - 1) return false;
		this.state.sections.splice(from, 1);
		sec.parent = null;
		this.state.sections.push(sec);
		this.save();
		return true;
	},
	// Puts a section inside another one, last among its sections. Never into
	// itself or a section inside it: that ring would hide them all.
	nest(id, parentId) {
		const from = this.state.sections.findIndex((x) => x.id === id);
		if (from === -1 || !this.byId(parentId) || this.isWithin(parentId, id)) return false;
		const sec = this.state.sections[from];
		if (sec.parent === parentId) return false;
		this.state.sections.splice(from, 1);
		sec.parent = parentId;
		this.state.sections.push(sec);
		this.save();
		return true;
	},
	// One step up or down among the sections of the same parent.
	shift(id, step) {
		const sec = this.byId(id);
		if (!sec) return false;
		const siblings = this.childrenOf(sec.parent || null);
		const at = siblings.indexOf(sec);
		const other = siblings[at + step];
		if (!other) return false;
		const i = this.state.sections.indexOf(sec);
		const j = this.state.sections.indexOf(other);
		this.state.sections[i] = other;
		this.state.sections[j] = sec;
		this.save();
		return true;
	},
	byId(id) { return this.state.sections.find((x) => x.id === id) || null; },
	// The sections directly inside parentId (null: the top level), in order.
	childrenOf(parentId) { return this.state.sections.filter((x) => (x.parent || null) === (parentId || null)); },
	// True when id is ancestorId or lies somewhere inside it.
	isWithin(id, ancestorId) {
		const seen = new Set();
		for (let at = id; at && !seen.has(at); at = (this.byId(at) || {}).parent) {
			if (at === ancestorId) return true;
			seen.add(at);
		}
		return false;
	},
	// The section and every section inside it, at any depth.
	familyOf(id) { return this.state.sections.filter((x) => this.isWithin(x.id, id)).map((x) => x.id); },
	// "SIDEPROJECTS / ZENCNC": the names from the top level down.
	pathOf(id) {
		const names = [];
		const seen = new Set();
		for (let sec = this.byId(id); sec && !seen.has(sec.id); sec = sec.parent ? this.byId(sec.parent) : null) {
			names.unshift(sec.name);
			seen.add(sec.id);
		}
		return names.join(' / ');
	},
	// Every section, parents before the sections inside them, with its depth.
	inTreeOrder() {
		const out = [];
		const seen = new Set();
		const walk = (parentId, depth) => {
			for (const sec of this.childrenOf(parentId)) {
				if (seen.has(sec.id)) continue;
				seen.add(sec.id);
				out.push({ sec, depth });
				walk(sec.id, depth + 1);
			}
		};
		walk(null, 0);
		return out;
	},
	assign(key, id) {
		if (!key) return;
		if (!id) delete this.state.assign[key];
		else this.state.assign[key] = id;
		this.save();
	},
	sectionOf(key) {
		const id = key && this.state.assign[key];
		return id && this.state.sections.some((x) => x.id === id) ? id : null;
	},
};

// Names given to chats that run elsewhere. Kept here rather than only on the
// host: the row must read the same when the host is off, and the host gets the
// record too so Claude Code's own resume list agrees.
const REMOTE_NAMES_KEY = 'openEditorsTools.remoteNames';
const remoteNames = {
	state: {},
	context: null,
	load(context) {
		if (context) this.context = context;
		const raw = this.context && this.context.workspaceState ? this.context.workspaceState.get(REMOTE_NAMES_KEY) : null;
		this.state = raw && typeof raw === 'object' ? { ...raw } : {};
		return this.state;
	},
	get(host, sessionId) {
		return this.state[`${host}:${sessionId}`] || null;
	},
	set(host, sessionId, name) {
		const key = `${host}:${sessionId}`;
		if (name) this.state[key] = name;
		else delete this.state[key];
		const store = this.context && this.context.workspaceState;
		if (store) Promise.resolve(store.update(REMOTE_NAMES_KEY, this.state)).catch(() => {});
	},
};

// Names given to chats that run here. A local chat is renamed by the same
// custom-title record Claude Code writes itself, so the tab title follows; the
// store is the fallback that keeps the row right when the transcript is gone.
const CHAT_NAMES_KEY = 'openEditorsTools.chatNames';
const chatNames = {
	state: {},
	context: null,
	load(context) {
		if (context) this.context = context;
		const raw = this.context && this.context.workspaceState ? this.context.workspaceState.get(CHAT_NAMES_KEY) : null;
		this.state = raw && typeof raw === 'object' ? { ...raw } : {};
		return this.state;
	},
	get(key) { return (key && this.state[key]) || null; },
	set(key, name) {
		if (!key) return;
		if (name) this.state[key] = name;
		else delete this.state[key];
		const store = this.context && this.context.workspaceState;
		if (store) Promise.resolve(store.update(CHAT_NAMES_KEY, this.state)).catch(() => {});
	},
};

// Hidden chats. Claude Code archives a chat by id in its own state; a chat on
// another host, a Codex thread and a local chat all get the same treatment
// here, keyed by the row key, and the title bar can show them again.
//
// An archived chat used to stay hidden for good, even once it was reopened and
// worked in again (2026-11-17: SEMRUSH 11, reopened through the session picker,
// ran in a tab and was nowhere in the list). Archiving is a statement about the
// chat as it was then, so it ends when the chat is used again: a message typed
// after the archive time (a Codex thread: any activity), or opening it from a
// picker, brings it back. The archive time sits beside the key list. Entries
// from before it get the time of the first load that saw them; on that load,
// one that is open in a tab and was typed in during the last day was already
// in use again (the bug above) and comes back.
const ARCHIVED_KEY = 'openEditorsTools.archivedChats';
const ARCHIVED_AT_KEY = 'openEditorsTools.archivedChatsAt';
// A message stamped within this margin of the archive click belongs to the turn
// that was running when the chat was archived. A Codex thread only reports its
// last write, so a turn that was still finishing gets longer.
const ARCHIVE_SLACK_MS = 5000;
const ARCHIVE_SLACK_CODEX_MS = 10 * 60 * 1000;
const LEGACY_REVIVE_MS = 24 * 3600 * 1000;
const archivedChats = {
	state: [],
	at: {},
	// Keys stamped by this load because they had no time yet.
	legacy: new Set(),
	context: null,
	shown: false,
	load(context) {
		if (context) this.context = context;
		const ws = this.context && this.context.workspaceState;
		const raw = ws ? ws.get(ARCHIVED_KEY) : null;
		const at = ws ? ws.get(ARCHIVED_AT_KEY) : null;
		this.state = Array.isArray(raw) ? raw.filter((x) => typeof x === 'string') : [];
		this.at = at && typeof at === 'object' && !Array.isArray(at) ? { ...at } : {};
		this.legacy = new Set();
		const now = Date.now();
		let stamped = false;
		for (const key of this.state) if (!Number.isFinite(this.at[key])) { this.at[key] = now; this.legacy.add(key); stamped = true; }
		for (const key of Object.keys(this.at)) if (!this.state.includes(key)) { delete this.at[key]; stamped = true; }
		if (stamped) this.save();
		return this.state;
	},
	has(key) { return Boolean(key) && this.state.includes(key); },
	archivedAt(key) { return Number.isFinite(this.at[key]) ? this.at[key] : Infinity; },
	// Why a row leaves the archive in this render, or null. The legacy check
	// looks at messages typed in the day before this window loaded; it lasts
	// for this window only, because the stamp is saved.
	reviveReason(key, row) {
		if (!this.has(key) || !row || !row.data) return null;
		if (row.kind === 'codex' || row.kind === 'codex-live' || row.kind === 'codex-closed') {
			return Number(row.data.lastActivity) > this.archivedAt(key) + ARCHIVE_SLACK_CODEX_MS ? 'the thread was used after it was archived' : null;
		}
		if (row.kind === 'antigravity') {
			const typedAt = Number(row.data.lastTypedAt) || 0;
			if (typedAt > this.archivedAt(key) + ARCHIVE_SLACK_MS) return 'a message was typed after it was archived';
			if ((row.state === 'running' || row.state === 'question') && Number(row.data.lastActivity) > this.archivedAt(key) + ARCHIVE_SLACK_MS) return 'the chat is active after it was archived';
			return null;
		}
		const typedAt = Number(row.data.lastTypedAt) || 0;
		if (typedAt > this.archivedAt(key) + ARCHIVE_SLACK_MS) return 'a message was typed after it was archived';
		if (this.legacy.has(key) && row.kind === 'claude' && row.tab && typedAt > this.archivedAt(key) - LEGACY_REVIVE_MS) return 'it is open in a tab and was written in during the last day';
		return null;
	},
	add(key, now = Date.now()) {
		if (!key || this.has(key)) return;
		this.state.push(key);
		this.at[key] = now;
		this.save();
	},
	remove(key) {
		const i = this.state.indexOf(key);
		if (i === -1) return false;
		this.state.splice(i, 1);
		delete this.at[key];
		this.legacy.delete(key);
		this.save();
		// Back in the list: the chat is not read for open items, and the ones
		// it left are in the chat itself again.
		try { if (archiveItems.forgetChat(claudeConfigDir(), key)) openItems.cache = { mtimeMs: -1, size: -1, items: [] }; } catch (_) { /* the list keeps them */ }
		return true;
	},
	save() {
		const store = this.context && this.context.workspaceState;
		if (!store) return;
		Promise.resolve(store.update(ARCHIVED_KEY, this.state)).catch(() => {});
		Promise.resolve(store.update(ARCHIVED_AT_KEY, this.at)).catch(() => {});
	},
};

// What archived chats left open (archiveItems.js): questions nobody answered
// and work set for later. The worker writes the list, every window reads it,
// and the tree shows the open ones under the section their chat was filed in.
// A list belongs to a workspace, because section ids do: another workspace's
// items never show here.
const openItems = {
	cache: { mtimeMs: -1, size: -1, items: [] },
	file() { return archiveItems.pathsIn(claudeConfigDir()).items; },
	all() {
		let stat;
		try { stat = fs.statSync(this.file()); } catch (_) { this.cache = { mtimeMs: -1, size: -1, items: [] }; return []; }
		if (stat.mtimeMs !== this.cache.mtimeMs || stat.size !== this.cache.size) {
			this.cache = { mtimeMs: stat.mtimeMs, size: stat.size, items: archiveItems.readItems(this.file()).items };
		}
		return this.cache.items;
	},
	// Section id -> open items, oldest first. null holds the items of chats
	// that sat in no section, or whose section is gone. An item with scope "*"
	// (filed by a tool, not a chat: the weekly tidy of the project files)
	// shows in every workspace.
	bySection(scope, sectionExists) {
		const out = new Map();
		for (const it of this.all()) {
			if (it.status !== 'open' || (it.scope !== '*' && (it.scope || null) !== (scope || null))) continue;
			const id = it.sectionId && sectionExists(it.sectionId) ? it.sectionId : null;
			if (!out.has(id)) out.set(id, []);
			out.get(id).push(it);
		}
		for (const list of out.values()) list.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
		return out;
	},
	setStatus(id, status, by = 'user') {
		const ok = archiveItems.setItemStatus(this.file(), id, status, Date.now(), { by });
		this.cache = { mtimeMs: -1, size: -1, items: [] };
		return ok;
	},
};

// The workspace an open item belongs to: the workspace file, or the folder.
function archiveScope() {
	const ws = vscode.workspace;
	if (ws.workspaceFile) return String(ws.workspaceFile.toString ? ws.workspaceFile.toString() : ws.workspaceFile).toLowerCase();
	const folder = ws.workspaceFolders && ws.workspaceFolders[0];
	return folder && folder.uri && folder.uri.fsPath ? String(folder.uri.fsPath).toLowerCase() : null;
}

// One open item as text for the clipboard: enough for a new chat to pick it up.
function openItemText(it) {
	return [
		`${it.kind === 'question' ? 'Open question' : 'Open task'} from the archived chat "${it.chat || it.key}"${it.date ? ` (${it.date})` : ''}: ${it.text}`,
		it.context ? `Context: ${it.context}` : null,
		it.digest ? `Digest of that chat: ${it.digest}` : null,
	].filter(Boolean).join('\n');
}

// An item a tool filed for every workspace (scope "*": the weekly tidy's pull
// request, or its failure) also comes as a notification, once. The first window
// that sees it creates notes/<id>.notified exclusively, so every other window
// stays quiet. The mark goes when the item is no longer open, so an item that
// opens again (a pull request left open for two weeks) comes again.
function notifyToolItems() {
	const p = archiveItems.pathsIn(claudeConfigDir());
	// The list is read here, not through openItems: a list that is there but
	// unreadable reads as empty there, and that must not wipe every mark (each
	// open item would then come a second time).
	let items = [];
	try { items = JSON.parse(fs.readFileSync(p.items, 'utf8')).items; } catch (err) { if (!err || err.code !== 'ENOENT') return; }
	if (!Array.isArray(items)) return;
	// Only the window in front claims an item, so the message lands where the
	// user looks. A window that comes to the front later takes what is left.
	const focused = !!(vscode.window.state && vscode.window.state.focused);
	const open = new Set();
	for (const it of items) {
		if (!it || !it.id || !it.text || it.status !== 'open' || it.scope !== '*') continue;
		open.add(`${archiveItems.fileNameOf(it.id)}.notified`);
		if (!focused) continue;
		const mark = path.join(p.notes, `${archiveItems.fileNameOf(it.id)}.notified`);
		try {
			fs.mkdirSync(p.notes, { recursive: true });
			fs.writeFileSync(mark, String(Date.now()), { flag: 'wx' });
		} catch (_) { continue; }
		const url = /^https:\/\/\S+$/.test(String(it.context || '')) ? it.context : null;
		const action = url ? (/\/pull\/\d+/.test(url) ? 'Open Pull Request' : 'Open Link') : 'Show Details';
		Promise.resolve(vscode.window.showInformationMessage(it.text, action)).then((pick) => {
			if (pick !== action) return;
			if (url) return vscode.env.openExternal(vscode.Uri.parse(url));
			if (it.digest && fs.existsSync(it.digest)) return vscode.window.showTextDocument(vscode.Uri.file(it.digest), { preview: true });
		}).catch(() => {});
	}
	let names = [];
	try { names = fs.readdirSync(p.notes); } catch (_) { return; }
	for (const name of names) {
		if (!name.endsWith('.notified') || open.has(name)) continue;
		const mark = path.join(p.notes, name);
		// A fresh mark may come from a window that read a newer list than this one.
		try { if (Date.now() - fs.statSync(mark).mtimeMs > 10000) fs.unlinkSync(mark); } catch (_) { /* gone */ }
	}
}

// The key a chat keeps across renders and restarts. A session id is stable;
// a tab's position is not, so the key never comes from the tab. `host` is on
// a row whose chat runs on another machine: its key is the one of its row
// before it was opened here.
function chatRowKey(row) {
	if (!row) return null;
	if ((row.kind === 'claude' || row.kind === 'claude-closed') && row.data && row.data.sessionId) return row.host ? `remote:${row.host}:${row.data.sessionId}` : `claude:${row.data.sessionId}`;
	if (row.kind === 'antigravity' && row.conversationId) return `antigravity:${row.conversationId}`;
	if (row.conversationId) return `codex:${row.conversationId}`;
	if (row.kind === 'remote' && row.data) return `remote:${row.data.host}:${row.data.sessionId}`;
	return null;
}

function pendingKindOf(row) {
	if (!row) return null;
	if (row.kind === 'claude' || row.kind === 'claude-closed') return 'claude';
	if (row.kind === 'codex' || row.kind === 'codex-live' || row.kind === 'codex-closed') return 'codex';
	if (row.kind === 'antigravity') return 'antigravity';
	if (row.kind === 'remote') return 'remote';
	return null;
}

function rowIdOf(row) {
	if (!row) return null;
	if ((row.kind === 'claude' || row.kind === 'claude-closed') && row.data) return row.data.sessionId || null;
	if (row.kind === 'antigravity') return row.conversationId || null;
	if (row.conversationId) return row.conversationId;
	if (row.kind === 'remote' && row.data) return row.data.sessionId || null;
	return null;
}

// Pending auto-file assignments for chats started from inside a section.
// Antigravity (via CreateConversation) and remote chats (pre-assigned UUID) file
// immediately; Claude and Codex only get a session/thread id on the first
// message, so their newly opened tab (or next new id) is bound to the section
// as soon as it appears.
const PENDING_SECTION_TTL_MS = 15 * 60 * 1000;
const PENDING_TAB_GRACE_MS = 5000;
class PendingSectionQueue {
	constructor() {
		this.entries = [];
	}

	clear() {
		this.entries = [];
	}

	hasTab(tab) {
		return Boolean(tab) && this.entries.some((p) => p.tab === tab);
	}

	add({ kind, sectionId, beforeIds, tab = null, at = Date.now() }) {
		if (!kind || !sectionId) return null;
		const entry = { kind, sectionId, beforeIds: new Set(beforeIds || []), tab, at };
		this.entries.push(entry);
		return entry;
	}

	claim(rows, openTabs, now = Date.now()) {
		if (!this.entries.length) return [];
		const liveTabs = new Set(openTabs || []);
		const claimed = [];
		const assignedKeys = new Set();

		this.entries = this.entries.filter((p) => {
			if (now - p.at > PENDING_SECTION_TTL_MS) return false;
			if (!sectionStore.byId(p.sectionId)) return false;
			if (p.tab && !liveTabs.has(p.tab) && now - p.at > PENDING_TAB_GRACE_MS) return false;
			return true;
		});

		// Pass 1: exact tab match so two parallel new chats in different sections never cross-file.
		for (let i = 0; i < this.entries.length;) {
			const p = this.entries[i];
			if (!p.tab) { i++; continue; }
			const row = rows.find((r) => r.tab === p.tab);
			const key = row ? chatRowKey(row) : null;
			const id = row ? rowIdOf(row) : null;
			if (key && id && !p.beforeIds.has(id) && !sectionStore.sectionOf(key) && !assignedKeys.has(key)) {
				sectionStore.assign(key, p.sectionId);
				assignedKeys.add(key);
				claimed.push({ key, sectionId: p.sectionId });
				this.entries.splice(i, 1);
				continue;
			}
			i++;
		}

		// Pass 2: tabless match (Antigravity fallback, Codex sidebar, Claude side panel).
		for (let i = 0; i < this.entries.length;) {
			const p = this.entries[i];
			if (p.tab) { i++; continue; }
			const match = rows.find((r) => {
				if (pendingKindOf(r) !== p.kind) return false;
				const key = chatRowKey(r);
				const id = rowIdOf(r);
				if (!key || !id || p.beforeIds.has(id)) return false;
				if (sectionStore.sectionOf(key) || assignedKeys.has(key)) return false;
				const stamp = (r.data && (r.data.createTime || r.data.lastActivity)) || 0;
				return stamp >= p.at - 5000;
			});
			if (match) {
				const key = chatRowKey(match);
				sectionStore.assign(key, p.sectionId);
				assignedKeys.add(key);
				claimed.push({ key, sectionId: p.sectionId });
				this.entries.splice(i, 1);
				continue;
			}
			i++;
		}

		return claimed;
	}
}
const pendingSections = new PendingSectionQueue();

// Age, tokens and running agents of a Codex row, for its hover text.
function codexFigures(data, agents = 0) {
	return [
		agents ? `Working now: ${agents} agent${agents > 1 ? 's' : ''}` : null,
		formatAge(data.lastActivity) && `Last activity: ${formatAge(data.lastActivity)}`,
		data.tokens ? `Tokens used: ${data.tokens.toLocaleString()}` : null,
	].filter(Boolean).join('\n');
}

class ChatsProvider {
	constructor(index, extensionUri, decorations, seen) {
		this.index = index;
		this.decorations = decorations;
		this.seen = seen;
		// sessionId -> label of its open tab, from the last render: a "Mark as
		// Unread" keeps it so tab events can arm the mark without a render.
		this.tabLabels = new Map();
		// The Claude asterisk, so a row reads the same as the tab it points at.
		// A codicon would render monochrome and look nothing like OPEN EDITORS.
		this.icon = vscode.Uri.joinPath(extensionUri, 'resources', 'claude.svg');
		this.codexIcon = vscode.Uri.joinPath(extensionUri, 'resources', 'codex.svg');
		this.deepseekIcon = vscode.Uri.joinPath(extensionUri, 'resources', 'deepseek.svg');
		this.antigravityIcon = vscode.Uri.joinPath(extensionUri, 'resources', 'antigravity.svg');
		// A chat on another machine: the logo of its program in a rounded frame.
		// VS Code draws one 16 px icon per row, so both share it.
		const remoteIcon = (kind) => ({
			light: vscode.Uri.joinPath(extensionUri, 'resources', `remote-${kind}-light.svg`),
			dark: vscode.Uri.joinPath(extensionUri, 'resources', `remote-${kind}-dark.svg`),
		});
		this.remoteIcons = { claude: remoteIcon('claude'), antigravity: remoteIcon('antigravity') };
		this.codex = new CodexIndex();
		this.antigravity = new AntigravityIndex();
		// codexTabs() is a free function shared by commands that run outside
		// any provider, so it reaches the thread index through this ref.
		codexIndexForTabs = this.codex;
		this._onDidChangeTreeData = new vscode.EventEmitter();
		this.onDidChangeTreeData = this._onDidChangeTreeData.event;
		// Rendered top-level items, and the tab each one stands for. The tree
		// selection is driven from these — see syncSelection() in register().
		this.items = [];
		this.itemByTab = new Map();
		// The row whose popup is open (see HOVER_HOLD_MS): the row, the ids of it
		// and the rows above it, the rows whose repaint waits, and the timer.
		this._hover = null;
		// The tree view, set by register().
		this.view = null;
		// register() watches for a broken tree through these (see rebuildView).
		this.onRootRendered = null;
		this.onChildrenFetched = null;
		// _render(): a build in progress, another render asked for meanwhile,
		// a root render asked of VS Code and not yet fetched, and a root render
		// requested whatever the comparison says.
		this._rendering = false;
		this._renderAgain = false;
		this._awaitingRoot = false;
		this._awaitingRootSince = 0;
		this._fullRender = false;
		this._rootSeq = 0;
		this._parkTimer = null;
		this._tooltipTimer = null;
		// "N open items" rows the user opened, by row id; they start closed.
		this.openGroupsExpanded = new Set();
		// Counted for the 10-minute line in the Agent View log.
		this.renderStats = { root: 0, inPlace: 0, repainted: 0 };
		// Labels of tabs the scan could not classify, as last logged — the
		// "unrecognised tabs" diagnostic line fires only when this set changes.
		this._lastUnrecognised = '';
		this.log = null; // register() hands over the Output-channel logger
		this._onDidRender = new vscode.EventEmitter();
		this.onDidRender = this._onDidRender.event;
	}

	// The last model each chat ran on, for the router's pin file. A chat that
	// moved back to a Claude model loses its pin, so the next reload follows
	// the switch instead of undoing it.
	rememberModels(rows) {
		if (!rows || !rows.length) return;
		const pins = { sessions: {}, chats: {} };
		const known = [];
		for (const row of rows) {
			if (row.kind !== 'claude' && row.kind !== 'claude-closed') continue;
			if (!row.data || !row.data.sessionId || remoteOf(row.data.sessionId)) continue;
			// A /model pick is an explicit choice and arrives before the reply
			// that would otherwise overwrite it.
			const picked = row.data.pickedModel && row.data.pickedAt > row.data.modelAt ? row.data.pickedModel : null;
			const model = picked || row.data.model;
			if (!model) continue;
			known.push(row.data.sessionId);
			const fp = fingerprintOfText(row.data.firstUser);
			if (!isRoutedModel(model)) { pins.sessions[row.data.sessionId] = null; if (fp) pins.chats[fp] = null; continue; }
			// The picker id carries the context window ("[1m]"); the transcript
			// only knows what the provider answered with.
			const picker = pickerModelIds().find((m) => samePickerModel(m, model));
			pins.sessions[row.data.sessionId] = picker || model;
			if (fp) pins.chats[fp] = picker || model;
		}
		if (known.length) writePins(pins);
	}

	// A file write that changes nothing visible costs a render, and an active
	// chat writes constantly. Compare what the list is built from first.
	refreshIfChanged() {
		const cStamp = typeof this.index.stamp === 'function' ? this.index.stamp() : null;
		const aStamp = this.antigravity && typeof this.antigravity.stamp === 'function' ? this.antigravity.stamp() : '';
		const stamp = cStamp !== null ? `${cStamp}|${aStamp}` : null;
		if (stamp !== null && stamp === this._lastStamp) return;
		this._lastStamp = stamp;
		this.refresh();
	}

	// A tab event: arm every "Mark as Unread" set on a tab other than the one
	// now in front of the active group. Works with the Chats view hidden.
	armMarks() {
		if (revealing) return;
		const group = vscode.window.tabGroups.all.find((g) => g.isActive);
		const front = group && group.activeTab ? group.activeTab.label : null;
		this.seen.armAllBut(front);
		this.seen.flush();
	}

	refresh(full) {
		// The one place a render is requested. Calls that arrive within a moment
		// of each other collapse into one render: a burst of file events used to
		// queue a render per event, and the tree sat with its progress bar on
		// while they drained. full asks for a root render even when no row
		// changed (a new tree view needs its rows).
		if (full) this._fullRender = true;
		if (this._refreshTimer) return;
		this._refreshTimer = setTimeout(() => {
			this._refreshTimer = null;
			this._render().catch((err) => {
				this._rendering = false;
				if (this.log) this.log(`render failed: ${err && err.message ? err.message : err}`);
				this._fireRoot();
			});
		}, REFRESH_COALESCE_MS);
	}

	// VS Code asks this when the popup of a row opens (once per paint of the
	// row). The popup text is on the row already; the question itself says that
	// the mouse rests there, so the row and the rows above it keep still. A
	// click on a section asks the same, so rows that only group are left out.
	resolveTreeItem(item, element) {
		if (element.command || isChildRow(element)) this._holdRow(element);
		// A row without a popup text shows its name.
		if (item.tooltip === undefined) item.tooltip = item.label && typeof item.label === 'object' ? item.label.label : item.label;
		return item;
	}

	_holdRow(row) {
		const last = this._hover;
		if (last && last.row === row) return;
		const ids = new Set();
		for (let at = row, n = 0; at && n < 50; at = at.parentItem, n++) ids.add(at.id);
		const hover = { row, ids, at: Date.now(), late: new Set(), childrenLate: false, timer: setTimeout(() => this.releaseHover(), HOVER_HOLD_MS) };
		if (typeof hover.timer.unref === 'function') hover.timer.unref();
		const freed = this._endHover();
		this._hover = hover;
		// The next popup does not extend the wait of a child row.
		if (last && last.childrenLate) Object.assign(hover, { at: last.at, childrenLate: true });
		// A row above the new one stays still: its repaint would redraw the rows
		// below it too.
		for (const it of freed) if (ids.has(it.id)) hover.late.add(it);
		this._repaintRows(freed.filter((it) => !ids.has(it.id)));
	}

	// Ends the hold. -> the rows to repaint: those that waited, and the row
	// itself, because VS Code asks again only for a freshly painted row.
	_endHover() {
		const hover = this._hover;
		if (!hover) return [];
		this._hover = null;
		clearTimeout(hover.timer);
		return [...hover.late.add(hover.row)];
	}

	releaseHover() {
		const childrenLate = this._hover && this._hover.childrenLate;
		this._repaintRows(this._endHover());
		if (childrenLate) this.refresh();
	}

	_markPainted(row, at = Date.now()) {
		row.paintedText = row.description;
		row.textAt = at;
		row.paintedTooltip = tooltipKeyOf(row);
		row.tooltipAt = at;
	}

	_repaintRows(rows) {
		if (!rows.length) return;
		for (const it of rows) this._markPainted(it);
		this._onDidChangeTreeData.fire(rows);
	}

	// VS Code reports an opening popup (resolveTreeItem) for markdown texts only.
	getTreeItem(element) {
		if (typeof element.tooltip !== 'string' || !element.tooltip) return element;
		return Object.create(element, { tooltip: { value: plainHover(element.tooltip), writable: true, enumerable: true } });
	}

	// Drag a chat onto a section to file it there. VS Code puts the dragged
	// elements on the transfer under the tree's own mime type, whose spelling
	// is the view id lowercased; that payload is the only one that survives
	// the drop. Anything the controller sets in handleDrag is a fallback.
	sectionDragAndDrop() {
		const mime = 'application/vnd.code.tree.openeditorstools.chats';
		const ownMime = 'application/vnd.code.tree.openEditorsTools.chats';
		const provider = this;
		const log = (line) => { if (provider.log) provider.log(line); };
		const read = (dataTransfer, type) => {
			try {
				const item = dataTransfer && dataTransfer.get ? dataTransfer.get(type) : null;
				const value = item && item.value;
				if (Array.isArray(value)) return value.filter(Boolean);
				if (typeof value === 'string') {
					const parsed = JSON.parse(value);
					return Array.isArray(parsed) ? parsed.filter(Boolean) : [];
				}
				return [];
			} catch (_) { return []; }
		};
		// The section a drop lands in. A section node is the section; a chat row
		// inside one counts as that section, so the whole block is a target and
		// not only the one header line; a chat row at the root is "back to the
		// list".
		// Any row inside a section (a chat, an open item, a subagent) counts as
		// that section; empty space below the list counts as the list.
		const sectionOfTarget = (target) => {
			if (!target) return { id: null, node: null };
			for (let at = target, n = 0; at && n < 50; at = at.parentItem, n++) {
				if (at.sectionId) return { id: at.sectionId, node: at };
			}
			// A row below the sections (a chat, the loose open items, the
			// archived chats) is the list too.
			return { id: null, node: null };
		};
		return {
			dragMimeTypes: [mime, ownMime],
			dropMimeTypes: [mime, ownMime],
			handleDrag(items, dataTransfer) {
				// Kept so a drop still has something to file when VS Code hands
				// over its own payload instead of this one.
				provider.lastDragged = items;
				// VS Code relays this transfer to the drop as strings, so the
				// dragged rows travel as JSON, not as objects the host would
				// flatten to "[object Object]".
				const refs = items.filter(Boolean).map((i) => (i.sectionId ? { sectionId: i.sectionId } : { rowKey: i.rowKey }));
				try { dataTransfer.set(ownMime, new vscode.DataTransferItem(JSON.stringify(refs))); } catch (_) { /* older host */ }
				const names = items.map((i) => (i && i.sectionId) ? `section:${i.sectionId}` : (i && i.rowKey) || '?');
				log(`drag: ${names.join(', ')}`);
				setTimeout(() => { if (provider.lastDragged === items) provider.lastDragged = null; }, 30000);
			},
			handleDrop: async (target, dataTransfer) => {
				const dest = sectionOfTarget(target);
				if (!dest) { log('drop: no target'); return; }
				let dragged = read(dataTransfer, mime);
				if (!dragged.length) dragged = read(dataTransfer, ownMime);
				if (!dragged.length) dragged = provider.lastDragged || [];
				provider.lastDragged = null;
				if (!dragged.length) { log('drop: nothing on the transfer'); return; }
				let changed = false;
				const done = [];
				const draggedSections = new Set(dragged.filter((i) => i && i.sectionId).map((i) => i.sectionId));
				for (const item of dragged) {
					if (!item) continue;
					// A section dropped on a section goes inside it, last; on the
					// chat list below the sections it goes back to the top level,
					// last. Its chats and its own sections go with it. Move Up and
					// Move Down in its menu change the order.
					if (item.sectionId) {
						const sec = sectionStore.byId(item.sectionId);
						if (!sec) continue;
						// Dragged along with a section it sits in: it moves with that one.
						let up = sec.parent;
						for (let n = 0; up && n < 50 && !draggedSections.has(up); n++) up = (sectionStore.byId(up) || {}).parent;
						if (up) continue;
						if (dest.id && sectionStore.isWithin(dest.id, item.sectionId)) {
							if (dest.id !== item.sectionId) done.push(`section ${item.sectionId} refused: ${dest.id} lies inside it`);
							continue;
						}
						if (dest.id) {
							if (sectionStore.nest(item.sectionId, dest.id)) { changed = true; done.push(`section ${item.sectionId} into ${dest.id}`); }
						} else if (sectionStore.moveToEnd(item.sectionId)) {
							changed = true;
							done.push(`section ${item.sectionId} to the top level`);
						}
						continue;
					}
					if (!item.rowKey) continue;
					// Dragged along with its section: it moves with that one.
					const home = sectionStore.sectionOf(item.rowKey);
					if (home && [...draggedSections].some((s) => sectionStore.isWithin(home, s))) continue;
					// A chat already where it was dropped is a no-op, not a refresh.
					if (sectionStore.state.assign[item.rowKey] === dest.id || (!dest.id && !sectionStore.state.assign[item.rowKey])) continue;
					sectionStore.assign(item.rowKey, dest.id);
					changed = true;
					done.push(`${item.rowKey} -> ${dest.id || 'list'}`);
				}
				log(`drop on ${dest.id ? `section:${dest.id}` : 'list'}: ${done.length ? done.join(', ') : 'no change'}`);
				if (changed && provider.refresh) provider.refresh();
			},
		};
	}

	// reveal() walks upward from the target, so children must name their row.
	getParent(element) { return element.parentItem || null; }

	async getChildren(element) {
		// Child level: the subagents attached to a chat row, or the chats a
		// section holds.
		if (element) {
			if (this.onChildrenFetched) this.onChildrenFetched(element);
			return element.subagentItems || [];
		}

		// VS Code keeps only the root fetch that started last; an older one
		// that finishes later must not replace the rows on screen.
		const seq = ++this._rootSeq;
		let built;
		try {
			built = await this._buildRoot();
		} catch (err) {
			// A failed root fetch must not park later renders behind it.
			if (seq === this._rootSeq) {
				this._awaitingRoot = false;
				this._afterRender();
			}
			throw err;
		}
		if (seq !== this._rootSeq) return built.items;
		return this._commitRoot(built);
	}

	// Everything a root render shows, built without touching the tree. The
	// result becomes the new root (_commitRoot) or, when no row came, went or
	// moved, new text on the rows VS Code already shows (_render).
	async _buildRoot() {
		const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
		await Promise.all([
			this.index.refresh(folder ? folder.uri.fsPath : null),
			this.antigravity.refresh().catch((err) => { if (this.log) this.log(`antigravity refresh failed: ${err && err.message ? err.message : err}`); }),
		]);

		this.codex.refresh();
		antigravityState.refresh();
		const live = liveSessionIds();
		const defaultModel = claudeDefaultModel(folder && folder.uri.fsPath);

		const projectDir = folder && projectDirFor(folder.uri.fsPath);
		claudeState.refresh();
		const untitledCutoff = Date.now() - 3600000;
		// Chats in the side panel have no tab, whatever their transcript says:
		// the ones Agent View put there, and the one Claude Code's saved state
		// says its side panel shows.
		const statedSide = claudeState.sidePanelSession && live.has(claudeState.sidePanelSession) ? claudeState.sidePanelSession : null;
		const sideHeld = new Set();
		if (statedSide) sideHeld.add(statedSide);
		// "Claude Code (host)": a new chat on another machine (remotePanel.js).
		const DEFAULT_TAB_LABEL = /^claude code( \([^)]+\))?$/i;

		// Which transcript each tab shows. Claude Code's saved session for the
		// tab's title comes first when that transcript carries the title (two
		// tabs can share one); then the newest transcript with the title; then
		// the saved session alone, whose transcript may be gone. Only a tab that
		// still carries the default label may take an untitled transcript: a
		// brand-new chat writes one before it gets a title. Letting any unmatched
		// tab take a live transcript gave a tab whose own transcript Claude Code
		// had deleted the row of an unrelated live chat, which then vanished.
		const claimed = new Set();
		const pool = claudeState.tabSessionPool();
		const samTitle = (key, saved) => saved === key || titleMatches(key, saved) || titleMatches(saved, key);
		const takeSaved = (key, test) => {
			const i = pool.findIndex((e) => samTitle(key, e.title) && !claimed.has(e.sessionId) && (!test || test(e.sessionId)));
			return i === -1 ? null : pool.splice(i, 1)[0].sessionId;
		};
		const dropSaved = (sid) => {
			const i = pool.findIndex((e) => e.sessionId === sid);
			if (i !== -1) pool.splice(i, 1);
		};
		const openNow = claudeTabs();
		for (const tab of [...boundTabs.keys()]) if (!openNow.some((t) => t.tab === tab)) boundTabs.delete(tab);
		// Tabs whose session is certain go first, so no other tab's title
		// match takes it: a tab opened here (boundTabs), then a tab whose exact
		// label Claude Code saved. Claude Code gives each open Claude tab a
		// label no other Claude tab carries (a second chat named "MASTER API"
		// becomes "MASTER API ": spaces are added until the label is free) and saves
		// each tab's session under that exact label. Trimmed, the two labels
		// were one, and same-named tabs took the saved sessions in the order of
		// Claude Code's list, which is not the tab order. With recentFirst
		// moving each clicked tab to the front, the pairing flipped on every
		// click, and every other click on a row opened the other chat of that
		// name (2026-12-20, an archived chat's tab still open).
		const sure = new Map();
		const facts = openNow.map((t) => {
			const key = titleKey(t.tab.label);
			return { t, key, isDefault: DEFAULT_TAB_LABEL.test(key) };
		});
		for (const f of facts) {
			const bound = boundTabs.get(f.t.tab);
			if (!bound || claimed.has(bound)) continue;
			const entry = this.index.entryFor(bound);
			if (entry && (f.isDefault || entryCarries(entry, f.key))) {
				claimed.add(bound);
				dropSaved(bound);
				sure.set(f.t.tab, { ...f, data: entry, saved: bound });
			} else if (entry) boundTabs.delete(f.t.tab);
		}
		const labelUses = new Map();
		for (const t of openNow) labelUses.set(t.tab.label, (labelUses.get(t.tab.label) || 0) + 1);
		// An entry Claude Code only guessed (`inferred`) is no fact; Claude
		// Code itself does not open a session from one.
		for (const f of facts) {
			if (sure.has(f.t.tab) || f.isDefault || labelUses.get(f.t.tab.label) !== 1) continue;
			const exact = pool.filter((e) => e.label === f.t.tab.label);
			if (exact.length !== 1 || exact[0].inferred || claimed.has(exact[0].sessionId)) continue;
			const sid = exact[0].sessionId;
			const entry = this.index.entryFor(sid);
			// Its transcript is gone (Claude Code's cleanup): the tab shows that,
			// and the newest other chat of the name keeps its own row.
			if (!entry) {
				claimed.add(sid);
				dropSaved(sid);
				sure.set(f.t.tab, { ...f, data: null, saved: sid });
				continue;
			}
			// The chat has been renamed since VS Code last wrote the list: the
			// label is a name it had before, and another chat may carry it now.
			if (!titleMatches(f.key, entry.title)) {
				if (entryCarries(entry, f.key)) dropSaved(sid);
				continue;
			}
			claimed.add(sid);
			dropSaved(sid);
			sure.set(f.t.tab, { ...f, data: entry, saved: sid });
		}
		const resolved = facts.map(({ t, key, isDefault }) => {
			const known = sure.get(t.tab);
			if (known) return known;
			const carried = takeSaved(key, (sid) => entryCarries(this.index.entryFor(sid), key));
			if (carried) {
				claimed.add(carried);
				return { t, key, isDefault, data: this.index.entryFor(carried), saved: carried };
			}
			const hit = isDefault ? undefined : this.index.lookup(key, claimed);
			if (hit) {
				claimed.add(hit.sessionId);
				dropSaved(hit.sessionId);
				return { t, key, isDefault, data: hit, saved: hit.sessionId };
			}
			// A tab still on the default label holds a chat without a title; a
			// saved entry whose transcript has one is a stale record of another
			// tab that got its title since.
			const saved = takeSaved(key, isDefault ? (sid) => { const e = this.index.entryFor(sid); return !e || !e.title; } : null);
			if (saved) claimed.add(saved);
			return { t, key, isDefault, data: saved ? this.index.entryFor(saved) || null : null, saved };
		});
		for (const r of resolved) {
			if (r.data || !r.isDefault) continue;
			r.data = this.index.unclaimedSince(untitledCutoff, claimed, live, { untitledOnly: true, exclude: sideHeld });
			// The tab of a new chat on another machine says so in its label.
			if (r.data && !!remoteOf(r.data.sessionId) !== r.key.endsWith(')')) r.data = null;
		}

		// The one chat you are actually looking at right now, if any.
		const activeGroup = vscode.window.tabGroups.all.find((g) => g.isActive);
		const activeTab = vscode.window.state.focused && activeGroup && !revealing ? activeGroup.activeTab : null;

		const rows = resolved.map(({ t, isDefault, data }) => {
			// A tab with no transcript: an empty new chat (it still carries the
			// default label, which a first message replaces), or a titled chat
			// whose transcript is no longer on this machine.
			const noTranscript = data ? null : (isDefault ? 'empty' : 'gone');
			this.seen.seed(data);
			if (data) this.tabLabels.set(data.sessionId, t.tab.label);
			if (data && t.tab === activeTab) this.seen.mark(data.sessionId);
			// A tab that is not the one in front (another tab got picked): a
			// "Mark as Unread" set on it now clears when it is opened again. A
			// window that merely lost focus does not count.
			else if (data && !revealing && !(activeGroup && activeGroup.activeTab === t.tab)) this.seen.arm(data.sessionId);
			const isLive = !!(data && live.has(data.sessionId));
			let state = stateOf(data, isLive, this.seen, isLive && live.status ? live.status.get(data.sessionId) : null);
			// Every chat gets the subagent scan, not just running ones: their
			// tokens count towards the chat's total whether or not they are
			// still working. Summaries are cached by mtime+size, so a settled
			// session costs one readdir.
			const subagents = (projectDir && data)
				? subagentsFor(projectDir, data.sessionId)
				: { all: [], running: [], cost: 0, messages: 0 };
			// A background agent, or a workflow's agents, still writing already
			// have subagent rows; the task row takes over once they go quiet.
			const tasks = data && settingOn('chats.showBackgroundTasks')
				? liveBackgroundTasks(data, live.get(data.sessionId), Date.now(), { pid: live.pid && live.pid.get(data.sessionId) })
					.filter((task) => !subagents.running.some((s) => (task.kind === 'agent' && s.id === task.id)
						|| (task.kind === 'workflow' && task.runId && s.runId === task.runId)))
				: [];
			state = withBackground(state, isLive, subagents.running, tasks, data && data.lastReplyAt);
			return { ...t, kind: 'claude', data, state, subagents, subs: subagents.running, tasks, noTranscript,
				// A process an agent started on a model runs on it until its first answer says so.
				current: rowModelOf(data, data && live.has(data.sessionId) ? live.get(data.sessionId) : null, (data && (launchOf(data.sessionId, live) || {}).model) || defaultModel) };
		});
		// Cross-provider: a Codex exec thread that wrote within the last
		// SUBAGENT_ACTIVE_MS is shown under the Claude session closest to
		// it in time. Settled exec threads drop out two minutes after
		// their last write, exactly like native subagent rows — a
		// message-count-scaled window here once attached every judge
		// thread of the day to a long idle session and made it look busy.
		const XPROV_PARENT_WINDOW_MS = 30 * 60 * 1000;
		const xprovActiveCutoff = Date.now() - SUBAGENT_ACTIVE_MS;
		const showXprov = settingOn('chats.showCrossProviderSubagents');
		for (const exec of showXprov ? this.codex.execById.values() : []) {
			if (exec.lastActivity < xprovActiveCutoff) continue;
			let best = null;
			let bestGap = XPROV_PARENT_WINDOW_MS;
			for (const row of rows) {
				if (row.kind !== 'claude' || !row.data) continue;
				const gap = Math.abs(exec.lastActivity - row.data.lastActivity);
				if (gap < bestGap) { best = row; bestGap = gap; }
			}
			if (best) {
				if (!best.xprovSubs) best.xprovSubs = [];
				best.xprovSubs.push(exec);
			}
		}

		const openSessionIds = new Set(rows.filter((r) => r.kind === 'claude' && r.data).map((r) => r.data.sessionId));

		this.hasRunningSubagents = rows.some((r) => (r.subs && r.subs.length) || (r.tasks && r.tasks.length));
		// Decorations are replaced below once Antigravity rows are built too.
		this.seen.flush();

		// Codex threads carry no pending-tool or liveness signal, so they never
		// take a status dot — only Claude rows do.
		for (const t of codexTabs()) {
			const subs = t.conversationId
				? this.codex.subagentsFor(t.conversationId, Date.now() - SUBAGENT_ACTIVE_MS)
				: [];
			rows.push({ ...t, kind: 'codex', data: this.codex.lookup(t.conversationId), subs });
		}

		// Cross-provider reverse: an orphan Claude session (no tab) that
		// wrote within the last SUBAGENT_ACTIVE_MS is likely a claude -p
		// subagent — shown under the Codex thread closest to it in time,
		// and dropped two minutes after its last write like every other
		// subagent row.
		const matchedClaudeSessions = new Set();
		const codexRows = rows.filter((r) => r.kind === 'codex' || r.kind === 'codex-live');
		for (const entry of showXprov ? this.index.byFile.values() : []) {
			if (openSessionIds.has(entry.sessionId)) continue;
			if (entry.lastActivity < xprovActiveCutoff) continue;
			let best = null;
			let bestGap = XPROV_PARENT_WINDOW_MS;
			for (const cxRow of codexRows) {
				if (!cxRow.data) continue;
				const gap = Math.abs(entry.lastActivity - cxRow.data.lastActivity);
				if (gap < bestGap) { best = cxRow; bestGap = gap; }
			}
			if (best) {
				matchedClaudeSessions.add(entry.sessionId);
				if (!best.xprovSubs) best.xprovSubs = [];
				best.xprovSubs.push({
					id: entry.sessionId,
					name: entry.title || 'claude -p',
					model: entry.model,
					price: this.index.costOf(entry),
					messages: entry.messages || 0,
					totals: entry.totals || { input: 0, output: 0, cacheRead: 0, write5m: 0, write1h: 0 },
					lastActivity: entry.lastActivity,
				});
			}
		}

		this.hasRunningSubagents = this.hasRunningSubagents || rows.some((r) => (r.kind === 'codex' || r.kind === 'codex-live') && r.subs && r.subs.length);

		// Chats whose tab was closed. The list above mirrors open tabs, so
		// closing a tab used to silently drop the chat from the panel even
		// though its session lives on in the transcripts. These rows come from
		// the transcript index instead, and clicking one reopens the session —
		// claude-vscode.editor.open takes a session id (the panel registry is
		// keyed on it), which is how the extension's own sessions list opens
		// them.
		// The side column follows its tabs: a chat closed, or dragged out of
		// the right-edge column by hand, leaves it. Not while a move runs (a
		// tab on its way still sits in its old group), and not before any tab
		// exists (a window still restoring).
		const claudeRows = rows.filter((r) => r.kind === 'claude' && r.data);
		lastTabOwners = new Map(claudeRows.map((r) => [r.tab, r.data.sessionId]));
		if (!placementsInFlight && claudeTabs().length) {
			const sideIdx = sideColumnIndex();
			let sideChanged = false;
			for (const sid of [...sideColumnSessions]) {
				const r = claudeRows.find((x) => x.data.sessionId === sid);
				if (!r || r.groupIndex !== sideIdx) { sideColumnSessions.delete(sid); sideChanged = true; }
			}
			if (sideChanged) saveSideColumn();
		}
		for (const r of claudeRows) r.inSide = sideColumnSessions.has(r.data.sessionId);
		// The session Claude Code's saved state names for its side panel labels
		// a row and keeps tabs off it. Nothing ends a process because of it: a
		// saved state can be old (the same session resumed in a terminal is
		// live too).

		const hours = vscode.workspace.getConfiguration('openEditorsTools').get('closedChatHours', 720);
		if (hours > 0) {
			const cutoff = Date.now() - hours * 3600000;
			const closedEntries = [];
			for (const entry of this.index.byFile.values()) {
				if (!entry.title || entry.lastActivity < cutoff) continue;
				// A transcript claimed by an open tab is not a closed chat, even
				// when its stored title differs from the tab label — the rename
				// case produced a phantom closed row of the chat's old name.
				if (claimed.has(entry.sessionId)) continue;
				if (matchedClaudeSessions.has(entry.sessionId)) continue;
				// Claude Code's history leaves archived chats out; so does this list,
				// unless the chat runs right now.
				if (claudeState.archived.has(entry.sessionId) && !live.has(entry.sessionId)) continue;
				closedEntries.push(entry);
			}
			for (const entry of closedEntries) {
				// Seeded but never marked unread: you closed the tab, so a dot on
				// a closed row would be noise rather than news.
				this.seen.seed(entry);
				// No tab here: a mark set on it is armed, so opening it clears it.
				this.seen.arm(entry.sessionId);
				// A live process with no tab here: the chat sits in the side
				// panel, another window or a terminal. Not closed.
				const isLive = live.has(entry.sessionId);
				// The model a running one is on; a closed one shows its last.
				const runs = isLive ? rowModelOf(entry, live.get(entry.sessionId), (launchOf(entry.sessionId, live) || {}).model || defaultModel).model : entry.model;
				rows.push({ kind: 'claude-closed', data: entry, live: isLive, side: isLive && sideHeld.has(entry.sessionId), runs });
			}
			const openCodexIds = new Set(rows.filter((r) => r.kind === 'codex').map((r) => r.conversationId));
			const liveSince = Date.now() - CODEX_LIVE_MS;
			// Codex gets its own window. Its sidebar keeps weeks of chats, and one
			// that vanished from this panel after 48 quiet hours read as lost even
			// though Codex still lists it. What the window hides is counted and
			// offered at the bottom, never dropped in silence.
			const codexDays = vscode.workspace.getConfiguration('openEditorsTools').get('codexClosedDays', 30);
			const codexCutoff = codexDays > 0 ? Date.now() - codexDays * 86400e3 : 0;
			let codexHidden = 0;
			for (const [id, thread] of this.codex.byId) {
				if (thread.archived || !thread.title) continue;
				if (openCodexIds.has(id)) continue;
				if (!codexInWindow(thread, codexCutoff)) { codexHidden++; continue; }
				if (thread.lastActivity >= liveSince) {
					const subs = this.codex.subagentsFor(id, Date.now() - SUBAGENT_ACTIVE_MS);
					rows.push({ kind: 'codex-live', conversationId: id, data: thread, subs });
					continue;
				}
				rows.push({ kind: 'codex-closed', conversationId: id, data: thread });
			}
			if (codexHidden) rows.push({ kind: 'codex-hidden', count: codexHidden, days: codexDays });
		}

		// Antigravity chats live in Antigravity's sidebar panel (one active
		// conversation at a time, plus recent history in the hub/SQLite). All
		// active, running, pinned and in-window conversations join this list
		// regardless of closedChatHours, with their own antigravityClosedDays
		// window mirroring Codex.
		const agyDays = vscode.workspace.getConfiguration('openEditorsTools').get('antigravityClosedDays', 30);
		const agyCutoff = agyDays > 0 ? Date.now() - agyDays * 86400e3 : 0;
		const activeAgyId = antigravityState.activeConversationId;
		const agyHidden = [];
		for (const [id, entry] of this.antigravity.byId) {
			if (entry.archived) continue;
			if (!antigravityInWindow(entry, agyCutoff, activeAgyId)) { agyHidden.push(entry); continue; }
			const isActivePanel = !!(activeAgyId && activeAgyId === id);
			const state = antigravityStateOf(entry, this.seen, isActivePanel);
			const subs = this.antigravity.subagentsFor(id, Date.now() - SUBAGENT_ACTIVE_MS);
			rows.push({ kind: 'antigravity', conversationId: id, data: entry, state, activeInPanel: isActivePanel, subs });
		}
		if (agyHidden.length) rows.push({ kind: 'antigravity-hidden', count: agyHidden.length, entries: agyHidden, days: agyDays });
		this.hasRunningSubagents = this.hasRunningSubagents || rows.some((r) => r.kind === 'antigravity' && r.subs && r.subs.length);
		this.hasRunningAntigravity = rows.some((r) => r.kind === 'antigravity' && (r.state === 'running' || r.state === 'question'));
		// One row for a chat on another machine: that of its tab or its running
		// panel, else the one from the host's own list, which knows more than
		// the copy of the transcript here.
		const remoteEntries = this.remote ? this.remote.entries() : [];
		const onHost = new Map(remoteEntries.map((e) => [e.sessionId, e]));
		// Goes on without a window: its helper on the host says what it does.
		const stateThere = (e) => (e && e.run && e.run.status === 'busy' ? 'running' : e && e.run && e.run.status === 'waiting' ? 'question' : undefined);
		for (const r of rows) {
			const chat = (r.kind === 'claude' || r.kind === 'claude-closed') && r.data ? remoteOf(r.data.sessionId) : null;
			if (!chat) continue;
			r.host = chat.host;
			// A tab that was not looked at since the window started has no process.
			if (r.kind === 'claude' && !live.has(r.data.sessionId)) r.state = stateThere(onHost.get(r.data.sessionId)) || r.state;
		}
		for (let i = rows.length - 1; i >= 0; i--) if (rows[i].host && rows[i].kind === 'claude-closed' && !rows[i].live && onHost.has(rows[i].data.sessionId)) rows.splice(i, 1);
		// Handed to the decorations further down, with the chats whose given
		// name is quiet (isQuietName).
		const decorationPairs = rows.map((r) => (r.kind === 'antigravity'
			? [`antigravity:${r.conversationId}`, r.state]
			: [r.kind === 'claude' && r.data ? r.data.sessionId : null, r.state]));

		// Chats from the hosts in openEditorsTools.remoteHosts join the history
		// before it is sorted, so they take their place by age like any other
		// row. The cache fills in the background; this pass only reads it.
		if (this.remote) {
			this.remote.tick();
			const remoteCutoff = hours > 0 ? Date.now() - hours * 3600000 : 0;
			const shown = new Set(rows.filter((r) => r.host).map((r) => r.data.sessionId));
			for (const entry of remoteEntries) {
				if (entry.lastActivity < remoteCutoff || shown.has(entry.sessionId)) continue;
				const state = stateThere(entry);
				rows.push({ kind: 'remote', data: entry, state });
				if (state) decorationPairs.push([entry.sessionId, state]);
			}
		}

		// Tabs without a transcript have nothing to show in a history: an empty
		// new chat, or a chat whose transcript is no longer on this machine.
		// They fold into one row at the bottom, which shows them on a click.
		const transcriptless = rows.filter((r) => r.kind === 'claude' && r.noTranscript);
		if (transcriptless.length && !this.showTranscriptless) {
			for (const r of transcriptless) rows.splice(rows.indexOf(r), 1);
		}
		if (transcriptless.length) {
			rows.push({ kind: 'claude-hidden', tabs: transcriptless.map((r) => ({ label: r.tab.label, why: r.noTranscript })), shown: !!this.showTranscriptless });
		}

		// One history, newest first: Claude and Codex chats, open or closed,
		// ordered by their last activity the way each tool's own history orders
		// them. A closed chat from 40 minutes ago sits above a tab idle since
		// yesterday. Rows with nothing to date (transcriptless tabs, the fold
		// rows) sort last.
		const nowMs = Date.now();
		const activity = (row) => {
			if (!row.data) return 0;
			if (row.state === 'running' || row.state === 'question' || (row.subs && row.subs.length) || (row.tasks && row.tasks.length)) return nowMs;
			return row.data.lastActivity || 0;
		};
		rows.sort((a, b) => activity(b) - activity(a));

		// Usage lives in its own webview above this tree — see usageView.js.
		const items = rows.map((row) => {
			const item = row.kind === 'codex' ? this._codexItem(row)
				: row.kind === 'codex-live' ? this._codexLiveItem(row)
				: row.kind === 'claude-closed' ? this._closedClaudeItem(row.data, row.live, row.side, row.runs)
				: row.kind === 'codex-hidden' ? this._hiddenCodexItem(row)
				: row.kind === 'antigravity-hidden' ? this._hiddenAntigravityItem(row)
				: row.kind === 'claude-hidden' ? this._hiddenClaudeItem(row)
				: row.kind === 'codex-closed' ? this._closedCodexItem(row)
				: row.kind === 'antigravity' ? this._antigravityItem(row)
				: row.kind === 'remote' ? this._remoteItem(row)
				: this._item(row);
			item.expandable = Boolean(item.subagentItems && item.subagentItems.length);
			// A row with child rows (subagents, background tasks) carries an id
			// of its own. VS Code keeps a row's open state per id and builds a
			// row it does not know from its collapsibleState, and every chat
			// row says Collapsed: a chat whose first subagent starts is a new
			// row and stays closed. A list the user opens stays open while
			// the row keeps its child rows. A new tree, or the next subagent
			// after the last one ended, builds it closed again.
			if (item.expandable) item.id = `${item.id}${PARENT_ID_SUFFIX}`;
			return { item, tab: row.tab };
		});
		// Auto-file newly created chats started from a section before building the
		// section tree, so they appear inside their section on the very first render.
		const openTabRefs = [...claudeTabs().map((t) => t.tab), ...codexTabs().map((t) => t.tab)];
		const filed = pendingSections.claim(rows, openTabRefs);
		if (filed.length && this.log) {
			for (const f of filed) this.log(`section: auto-filed ${f.key} into ${f.sectionId}`);
		}

		// Sections sit above the history, in the order they were made. A chat
		// assigned to one leaves the flat list; unassigned chats stay where
		// they were, so a list without sections looks exactly as before.
		const sections = sectionStore.state;
		const keyed = items.map((x, i) => {
			const row = rows[i];
			const key = chatRowKey(row);
			x.item.rowKey = key;
			// Using the chat again ends the archive.
			const revive = key ? archivedChats.reviveReason(key, row) : null;
			if (revive) {
				archivedChats.remove(key);
				if (this.log) this.log(`archive: ${x.item.label} is back in the list, ${revive}`);
			}
			if (archivedChats.has(key)) {
				x.item.contextValue = `${x.item.contextValue}Archived`;
				addHoverLine(x.item, 'Archived.');
			}
			return { item: x.item, key, row };
		});
		// Archived chats leave the list unless the title bar asks for them; a
		// row at the bottom says how many there are and shows them on a click.
		const archivedCount = keyed.filter((k) => archivedChats.has(k.key)).length;
		// Nothing left to show: the next archive starts hidden again.
		if (!archivedCount) archivedChats.shown = false;
		const visible = archivedChats.shown ? keyed : keyed.filter((k) => !archivedChats.has(k.key));
		// The master chats (see isMasterName) that sit first in their section.
		// A master chat does so while it is open: it has a tab in this window,
		// it runs without one, or it is an Antigravity chat, which has no tab.
		// A closed or archived master chat sorts by age like the others, also
		// while the archive is shown.
		const sectionOf = (key) => (key && sections.assign[key] && sectionStore.byId(sections.assign[key]) ? sections.assign[key] : null);
		const isOpen = (row) => Boolean(row) && (row.kind === 'claude' || row.kind === 'codex' || row.kind === 'codex-live'
			|| row.kind === 'antigravity' || (row.kind === 'claude-closed' && Boolean(row.live)));
		const masterKeys = new Set(visible.filter((k) => sectionOf(k.key) && isOpen(k.row) && !archivedChats.has(k.key) && isMasterName(k.item.label)).map((k) => k.key));
		// The given name alone decides the colour (see isQuietName), in a section or
		// not, with or without a master chat. The decorations are keyed by
		// session id for Claude chats and by the row key for Antigravity chats.
		const muted = new Set(keyed.filter((k) => k.key && isQuietName(k.item.givenName))
			.map((k) => (k.key.startsWith('antigravity:') ? k.key : rowIdOf(k.row) || k.key)));
		this.decorations.replace(decorationPairs, muted);
		const placed = new Set();
		// What archived chats left open sits above the chats of its section (only
		// a master chat sits higher), so a section whose chats are all archived
		// still shows what they left behind.
		const openBySection = openItems.bySection(archiveScope(), (id) => !!sectionStore.byId(id));
		// A section holds, in this order, its master chats, what its archived
		// chats left open, the sections inside it, and its other chats. Only the
		// top level goes to the root; every other section sits in its parent once.
		const built = new Set();
		const buildSection = (sec) => {
			built.add(sec.id);
			const inSection = visible.filter((k) => k.key && sections.assign[k.key] === sec.id);
			for (const k of inSection) placed.add(k.key);
			const masters = inSection.filter((k) => masterKeys.has(k.key)).map((k) => k.item);
			const children = [...masters, ...inSection.filter((k) => !masterKeys.has(k.key)).map((k) => k.item)];
			const group = this._openItemsGroup(openBySection.get(sec.id), sec.id);
			const inner = sectionStore.childrenOf(sec.id).filter((s) => !built.has(s.id)).map(buildSection);
			// A master chat is the first row of its section, above everything else.
			const kids = [...masters, ...(group ? [group] : []), ...inner, ...children.slice(masters.length)];
			const open = sectionStore.isCollapsed(sec.id) ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded;
			const node = new vscode.TreeItem(sec.name, kids.length ? open : vscode.TreeItemCollapsibleState.None);
			node.id = `section:${sec.id}`;
			node.contextValue = sec.parent ? 'chatSectionInner' : 'chatSection';
			node.iconPath = new vscode.ThemeIcon('folder');
			// Its own chats and open items; a section with sections inside also
			// says how many, and what all of them together left open.
			const ownOpen = group ? group.openItems.length : 0;
			const allOpen = ownOpen + inner.reduce((n, s) => n + s.openTotal, 0);
			const chatsText = children.length ? String(children.length) : inner.length ? null : 'empty';
			const innerText = inner.length ? `${inner.length} section${inner.length === 1 ? '' : 's'}` : null;
			node.description = [chatsText, innerText, allOpen ? `${allOpen} open` : null].filter(Boolean).join(' · ');
			node.tooltip = `${sectionStore.pathOf(sec.id)}: ${children.length} chat(s)${inner.length ? `, ${inner.length} section(s) inside` : ''}${allOpen ? `, ${allOpen} open item(s) from archived chats${inner.length ? ' in it and its sections' : ''}` : ''}. Click + or right-click to start a new chat here, or drag a chat or a section onto this section.`;
			// reveal() walks upward from a chat, so a filed chat names its section.
			for (const child of kids) child.parentItem = node;
			node.subagentItems = kids;
			node.expandable = kids.length > 0;
			node.sectionId = sec.id;
			node.openTotal = allOpen;
			return node;
		};
		const sectionItems = sectionStore.childrenOf(null).map(buildSection);
		const rootChats = visible.filter((k) => !(k.key && placed.has(k.key))).map((k) => k.item);
		const looseOpen = this._openItemsGroup(openBySection.get(null), null);
		if (looseOpen) rootChats.push(looseOpen);
		if (archivedCount) rootChats.push(this._archivedFoldItem(archivedCount, archivedChats.shown));
		// The row each tab points at; a later entry for the same tab wins.
		const tabTargets = items.filter((x) => x.tab).map((x) => [x.tab, x.item]);
		const foldItem = items.find((x) => x.item.id === 'claude-hidden');
		if (foldItem && !this.showTranscriptless) for (const r of transcriptless) tabTargets.push([r.tab, foldItem.item]);
		// An open tab of a hidden archived chat points at the archive row, so
		// selection sync never reveals an item that is not in the tree.
		const archiveFold = rootChats.find((it) => it.id === 'archived-fold');
		if (archiveFold && !archivedChats.shown) {
			keyed.forEach((k, i) => { if (archivedChats.has(k.key) && items[i].tab) tabTargets.push([items[i].tab, archiveFold]); });
		}
		// The list as it stands, for agents that ask Agent View for it.
		const listing = keyed.map((k, i) => ({ key: k.key, row: rows[i], label: k.item.label, archived: archivedChats.has(k.key) }));
		return { items: [...sectionItems, ...rootChats], rows, tabTargets, listing };
	}

	// The list as it stands now, for an agent's request. Built afresh, because
	// a hidden Chats view renders nothing and the list it showed last can be
	// old; the tree on screen stays as it is.
	async currentListing() {
		const built = await this._buildRoot();
		return built.listing || [];
	}

	// A new root list: VS Code replaces every row.
	_commitRoot(built) {
		this._endHover();
		this.renderStats.root += 1;
		this.items = built.items;
		this._applyTables(built, (item) => item);
		this._awaitingRoot = false;
		this._onDidRender.fire();
		if (this.onRootRendered) this.onRootRendered(this.items);
		this._afterRender();
		return this.items;
	}

	// The lookups the commands and the selection read, pointed at the rows
	// the tree holds. resolve() maps a freshly built row to the row on screen.
	_applyTables(built, resolve) {
		const { rows } = built;
		this.listing = built.listing || [];
		this.rememberModels(rows);
		this.itemByTab = new Map(built.tabTargets.map(([tab, item]) => [tab, resolve(item)]));
		// For the right-click placement commands: which tab holds a session,
		// and whether that chat is mid-turn.
		lastTabOwners = new Map(rows.filter((r) => r.kind === 'claude' && r.data).map((r) => [r.tab, r.data.sessionId]));
		this.claudeTabBySession = new Map(rows.filter((r) => r.kind === 'claude' && r.data)
			.map((r) => [r.data.sessionId, { tab: r.tab, running: r.state === 'running' || r.state === 'question' || !!(r.tab && r.tab.isDirty) }]));
		this.liveTabless = new Set(rows.filter((r) => r.kind === 'claude-closed' && r.live).map((r) => r.data.sessionId));
		this._logUnrecognisedTabs();
	}

	// VS Code shows its loading bar over the list for as long as a root
	// render takes, and an active chat used to cause one every couple of
	// seconds (each transcript write). Now the list is built here first. When
	// the same rows stand in the same order, only the rows whose text, icon or
	// tooltip changed are repainted, which needs no root fetch. A row that came,
	// went or moved still gets a root render.
	async _render() {
		if (this._rendering) { this._renderAgain = true; return; }
		// A root render is on its way: the next comparison starts from its rows.
		// Should VS Code never fetch it, the parked render runs once the wait
		// has run out.
		const waited = Date.now() - this._awaitingRootSince;
		if (this._awaitingRoot && waited < ROOT_PENDING_MAX_MS) {
			this._renderAgain = true;
			if (!this._parkTimer) {
				this._parkTimer = setTimeout(() => {
					this._parkTimer = null;
					if (this._renderAgain) { this._renderAgain = false; this.refresh(); }
				}, ROOT_PENDING_MAX_MS - waited + 50);
			}
			return;
		}
		const hidden = !this.view || this.view.visible === false;
		if (this._fullRender || hidden || !this.items.length) {
			this._fullRender = false;
			this._fireRoot();
			return;
		}
		this._rendering = true;
		let built = null;
		try {
			built = await this._buildRoot();
		} catch (err) {
			if (this.log) this.log(`render failed, asking for a root render: ${err && err.message ? err.message : err}`);
		} finally {
			this._rendering = false;
		}
		const patch = built && !this._fullRender && this.view && this.view.visible !== false ? this._patch(this.items, built.items) : null;
		if (!patch) {
			// The root fetch builds the list again: it must show the state at
			// the moment VS Code asks, not the one compared here.
			this._fullRender = false;
			this._fireRoot();
		} else {
			this.renderStats.inPlace += 1;
			this.renderStats.repainted += patch.changed.length;
			this._applyTables(built, (item) => patch.pairs.get(item) || item);
			this._onDidRender.fire();
			if (patch.changed.length) this._onDidChangeTreeData.fire(patch.changed);
		}
		this._afterRender();
	}

	_fireRoot() {
		if (this.view && this.view.visible !== false) {
			this._awaitingRoot = true;
			this._awaitingRootSince = Date.now();
		}
		this._onDidChangeTreeData.fire();
	}

	_afterRender() {
		if (!this._renderAgain) return;
		this._renderAgain = false;
		this.refresh();
	}

	// The child rows of a chat (subagents, background tasks) come sorted by
	// their last write, so two that work swap places every few seconds. They
	// keep the order on screen, and while a popup is open also their number.
	_keepChildren(oldList, newList) {
		const hover = this._hover && Date.now() - this._hover.at < HOVER_CHILDREN_MS ? this._hover : null;
		// A chat has another id while it has child rows (PARENT_ID_SUFFIX).
		const idOf = (it) => String(it.id).replace(PARENT_ID_SUFFIX, '');
		const olds = new Map(oldList.map((it) => [idOf(it), it]));
		for (const n of newList) {
			const o = olds.get(idOf(n));
			if (!o) continue;
			const was = o.subagentItems || [];
			const now = n.subagentItems || [];
			const first = was[0] || now[0];
			if (!first) continue;
			if (!isChildRow(first)) { this._keepChildren(was, now); continue; }
			const fresh = new Map(now.map((it) => [it.id, it]));
			const same = fresh.size === was.length && was.every((it) => fresh.has(it.id));
			if (!same && !hover) continue;
			if (!same) {
				hover.childrenLate = true;
				n.id = o.id;
				n.collapsibleState = o.collapsibleState;
				n.expandable = o.expandable;
			}
			n.subagentItems = was.map((it) => fresh.get(it.id) || it);
		}
	}

	// Copies a fresh build onto the rows on screen when both have the same
	// rows in the same places (ids, order, nesting, expandable or not).
	// Returns null otherwise. changed lists the rows whose visible fields
	// differ, also inside a closed section: VS Code keeps those rows and
	// shows them as they were when the section opens again, so they must be
	// repainted too. A row the tree does not hold is dropped by VS Code.
	// A row where only the grey text or the hover text changed waits until its
	// last repaint is TEXT_REPAINT_MS or TOOLTIP_REPAINT_MS old; _tooltipTimer
	// brings the text that waits. The row whose popup is open waits until the
	// popup is gone. A change of name, icon or menu shows at once.
	_patch(oldList, newList) {
		this._keepChildren(oldList, newList);
		const shape = (list) => (list || []).map((it) => `${it.id}${it.collapsibleState ? '+' : '-'}(${shape(it.subagentItems)})`).join(',');
		if (!oldList.length || shape(oldList) !== shape(newList)) return null;
		const pairs = new Map();
		const changed = [];
		const at = Date.now();
		let wait = Infinity;
		const hover = this._hover;
		const walk = (olds, news) => {
			olds.forEach((o, i) => {
				const n = news[i];
				pairs.set(n, o);
				const before = visibleKeyOf(o);
				const greyText = o.description;
				if (o.paintedTooltip === undefined) { o.paintedTooltip = tooltipKeyOf(o); o.paintedText = greyText; }
				for (const k of Object.keys(o)) if (!PATCH_KEEP.has(k) && !Object.prototype.hasOwnProperty.call(n, k)) delete o[k];
				for (const k of Object.keys(n)) if (!PATCH_KEEP.has(k)) o[k] = n[k];
				const newText = o.description !== o.paintedText;
				const newTooltip = tooltipKeyOf(o) !== o.paintedTooltip;
				const due = Math.min(newText ? (o.textAt || 0) + TEXT_REPAINT_MS : Infinity, newTooltip ? (o.tooltipAt || 0) + TOOLTIP_REPAINT_MS : Infinity) - at;
				if (visibleKeyOf({ ...o, description: greyText }) !== before || (due <= 0 && !(hover && hover.ids.has(o.id)))) {
					this._markPainted(o, at);
					changed.push(o);
				} else if (hover && hover.ids.has(o.id)) {
					if (newText || newTooltip) hover.late.add(o);
				} else wait = Math.min(wait, due);
				walk(o.subagentItems || [], n.subagentItems || []);
			});
		};
		walk(oldList, newList);
		// A repaint of the row or of one above it closed the popup.
		if (hover && changed.some((it) => hover.ids.has(it.id))) {
			for (const it of this._endHover()) if (!changed.includes(it)) { this._markPainted(it, at); changed.push(it); }
			if (hover.childrenLate) wait = 0;
		} else if (hover && hover.childrenLate) wait = Math.min(wait, Math.max(0, hover.at + HOVER_CHILDREN_MS - at));
		if (this._tooltipTimer) { clearTimeout(this._tooltipTimer); this._tooltipTimer = null; }
		if (wait < Infinity) {
			this._tooltipTimer = setTimeout(() => { this._tooltipTimer = null; this.refresh(); }, wait + 50);
			if (typeof this._tooltipTimer.unref === 'function') this._tooltipTimer.unref();
		}
		return { pairs, changed };
	}

	// Diagnostic trail for tabs the scan cannot classify — a webview view
	// dragged into the editor area arrives with tab.input undefined, and one
	// such tab hid an open Codex thread behind a "closed" row. Logged only
	// when the set changes, so the channel stays readable.
	_logUnrecognisedTabs() {
		const labels = [];
		vscode.window.tabGroups.all.forEach((group) => {
			group.tabs.forEach((tab) => {
				const input = tab.input;
				// An input with a viewType or a uri is an ordinary editor the
				// scan already understands or skips on purpose.
				if (input && (input.viewType !== undefined || input.uri !== undefined)) return;
				if (codexViewThreadId(tab.label) !== undefined) return;
				labels.push(tab.label);
			});
		});
		const key = labels.join(' | ');
		if (key === this._lastUnrecognised) return;
		this._lastUnrecognised = key;
		if (key && this.log) this.log(`unrecognised tabs: ${key}`);
	}

	// A chat on another machine. Nothing local can show it in a tab, so a
	// click opens the same session there in a terminal: the chat continues
	// where its work runs.
	_remoteItem(row) {
		const data = row.data;
		const title = remoteNames.get(data.host, data.sessionId) || data.title || `chat ${String(data.sessionId).slice(0, 8)}`;
		const item = new vscode.TreeItem(title, vscode.TreeItemCollapsibleState.None);
		item.id = `remote:${data.host}:${data.sessionId}`;
		item.contextValue = 'remoteChat';
		// The rename command needs the row's own record, not the item.
		item.remoteRow = data;
		if (row.state) item.resourceUri = uriFor(data.sessionId);
		// data.kind names the program; only Claude Code runs remotely so far.
		const antigravity = data.kind === 'antigravity';
		item.iconPath = this.remoteIcons[antigravity ? 'antigravity' : 'claude'];
		item.description = (antigravity ? this.antigravity.modelName(data.model) : claudeModelName(data.model)) || '';
		const md = new vscode.MarkdownString();
		md.appendMarkdown(`**${title}** _(${data.host})_\n\n`);
		md.appendMarkdown(`| | |\n|---|---|\n`);
		md.appendMarkdown(`| Agent | ${antigravity ? 'Antigravity' : 'Claude Code'} |\n`);
		md.appendMarkdown(`| Host | ${data.host} |\n`);
		md.appendMarkdown(`| Session | \`${data.sessionId}\` |\n`);
		if (data.model) md.appendMarkdown(`| Model | \`${data.model}\` |\n`);
		md.appendMarkdown(`| Last activity | ${formatAge(data.lastActivity)} |\n`);
		if (data.messages) md.appendMarkdown(`| Replies | ${data.messages} |\n`);
		// Of a long transcript only both ends are here.
		if (!data.partial) md.appendMarkdown(`| Context | ${formatTokens(data.contextTokens)} |\n`);
		if (!antigravity) md.appendMarkdown(`| API-equivalent cost | ${costLine(this.index.costOf(data))} |\n`);
		md.appendMarkdown(`\n_Click to continue this chat${remotePanel && remotePanel.opensIn() !== 'terminal' ? '' : ` in a terminal on ${data.host}`}._`);
		item.tooltip = md;
		item.command = rowCommands.of(`remote:${data.host}:${data.sessionId}`, 'Continue on the host',
			() => vscode.commands.executeCommand('openEditorsTools.openRemoteChat', data.host, data.sessionId, data.cwd, !!data.login));
		return item;
	}

	_closedClaudeItem(data, live = false, inSidePanel = false, model = data.model) {
		const host = (remoteOf(data.sessionId) || {}).host;
		const stored = host ? remoteNames.get(host, data.sessionId) : chatNames.get(`claude:${data.sessionId}`);
		const item = new vscode.TreeItem(namedLabel(stored, data, data.title), vscode.TreeItemCollapsibleState.None);
		item.givenName = data.customTitle || stored || null;
		item.id = `closed:${data.sessionId}`;
		item.chatData = data;
		// The logo, open or closed — a row says which agent it is before it
		// says how old it is; the hover text carries the state.
		item.iconPath = host ? this.remoteIcons.claude : this.icon;
		item.contextValue = 'closedClaudeChat';
		item.description = claudeModelName(model) || '';
		item.tooltip = inSidePanel
			? `${data.title} — in Claude Code's own side panel. Click to show it there. Right-click → Open in Middle or Open in Side Panel moves it into a tab; Claude Code cannot hand a running chat out of its side panel, so that move restarts the chat's process (its transcript stays).`
			: live
				? `${data.title} — running without a tab in this window (another window, a terminal or Claude Code's own side panel). Click to open it here in a tab; a chat in Claude Code's side panel opens there.`
				: `${data.title} — closed. Click to reopen this session in a tab.`;
		addHoverLine(item, [
			formatAge(data.lastActivity) && `Last activity: ${formatAge(data.lastActivity)}`,
			data.contextTokens ? `Context: ${formatTokens(data.contextTokens)}${data.contextLimit ? `/${formatTokens(data.contextLimit)}` : ''}` : null,
			`API-equivalent cost: ${costLine(this.index.costOf(data))}`,
		].filter(Boolean).join('\n'));
		item.command = rowCommands.of(`claude:${data.sessionId}`, 'Reopen session',
			() => vscode.commands.executeCommand('openEditorsTools.reopenClaudeSession', data.sessionId));
		return item;
	}

	// Running in Codex's sidebar: no tab to focus, so a click opens the thread
	// as a tab beside the Claude chat instead.
	_codexLiveItem(row) {
		const { data, conversationId, subs } = row;
		const xprovSubs = row.xprovSubs || [];
		const allSubs = [...(subs || []), ...xprovSubs.map((xs) => ({ ...xs, isXprov: true }))];
		const item = new vscode.TreeItem(data.title, allSubs.length
			? vscode.TreeItemCollapsibleState.Collapsed
			: vscode.TreeItemCollapsibleState.None);
		item.id = `codex-live:${conversationId}`;
		item.conversationId = conversationId;
		item.iconPath = this.codexIcon;
		item.contextValue = 'codexChat';
		item.command = rowCommands.of(`codex:${conversationId}`, 'Open thread',
			() => vscode.commands.executeCommand('openEditorsTools.openCodexHere', conversationId));
		if (allSubs.length) {
			item.subagentItems = allSubs.map((sub) => {
				const label = sub.isXprov ? (sub.name || 'claude -p') : sub.name;
				const child = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
				child.iconPath = new vscode.ThemeIcon(WORKING_ICON);
				child.id = sub.isXprov ? `${item.id}:xprov:${sub.id}` : `${item.id}:agent:${sub.id}`;
				child.parentItem = item;
				child.contextValue = 'subagent';
				if (sub.isXprov) {
					const xModel = sub.model ? sub.model.replace(/^claude-/, '') : null;
					child.description = [xModel, sub.messages ? `${sub.messages} turns` : null, formatAge(sub.lastActivity), sub.messages ? costText(sub.price.total, true) : null].filter(Boolean).join(' · ');
					const xmd = new vscode.MarkdownString();
					xmd.appendMarkdown(`**${label}** _(cross-provider)_\n\n| | |\n|---|---|\n| Provider | Claude (Anthropic) |\n`);
					if (sub.model) xmd.appendMarkdown(`| Model | \`${sub.model}\` |\n`);
					if (sub.messages) xmd.appendMarkdown(`| Turns | ${sub.messages} |\n`);
					xmd.appendMarkdown(`| API-equivalent cost | ${costLine(sub.price)} |\n`);
					xmd.appendMarkdown(`\n_Claude session matched to this Codex thread by time overlap._`);
					child.tooltip = xmd;
				} else {
					child.description = [sub.model, sub.tokens ? `${formatTokens(sub.tokens)} tok` : null, formatAge(sub.lastActivity)].filter(Boolean).join(' · ');
					child.tooltip = `${sub.name} — Codex subagent of this thread. The row disappears once its thread is idle for 2 minutes.`;
				}
				return child;
			});
		}
		item.description = data.model || '';
		item.tooltip = `${data.title} — running in the Codex sidebar. Click to open it.`;
		addHoverLine(item, codexFigures(data, allSubs.length));
		return item;
	}

	// "N open items" with one row per item below it. Closed until the user
	// opens it: the chats of a section come first.
	_openItemsGroup(list, sectionId) {
		if (!list || !list.length) return null;
		const n = list.length;
		const id = `open-items:${sectionId || 'list'}`;
		const group = new vscode.TreeItem(`${n} open item${n === 1 ? '' : 's'}`,
			this.openGroupsExpanded.has(id) ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
		group.id = id;
		group.iconPath = new vscode.ThemeIcon('checklist');
		group.contextValue = 'openItems';
		group.tooltip = 'Questions nobody answered and work left for later, collected from the chats archived here. Tick one off when it is settled.';
		group.openItems = list;
		group.subagentItems = list.map((it) => {
			const row = new vscode.TreeItem(it.text, vscode.TreeItemCollapsibleState.None);
			row.id = `open-item:${it.id}`;
			row.iconPath = new vscode.ThemeIcon(it.kind === 'question' ? 'question' : 'circle-large-outline');
			row.contextValue = 'openItem';
			row.description = [it.chat, it.date].filter(Boolean).join(' · ');
			const md = new vscode.MarkdownString();
			// The texts come out of a transcript: as plain text, never as markdown,
			// so a link or a command in them stays letters.
			md.appendMarkdown(`**${it.kind === 'question' ? 'Open question' : 'Open task'}**\n\n`);
			md.appendText(`${it.text}\n\n`);
			if (it.context) md.appendText(`${it.context}\n\n`);
			md.appendText(`From the archived chat "${it.chat || it.key}"${it.date ? `, ${it.date}` : ''}. Click to read the digest of that chat.`);
			row.tooltip = md;
			row.openItem = it;
			row.parentItem = group;
			row.command = rowCommands.of(`open-item:${it.id}`, 'Open Chat Digest',
				() => vscode.commands.executeCommand('openEditorsTools.openItemDigest', { openItem: it }));
			return row;
		});
		return group;
	}

	// The way back to archived chats: the title-bar toggle alone was easy to
	// miss, and a chat that disappeared looked lost.
	_archivedFoldItem(n, shown) {
		const item = new vscode.TreeItem(shown ? `Hide ${n} archived chat${n === 1 ? '' : 's'}` : `${n} archived chat${n === 1 ? '' : 's'}`, vscode.TreeItemCollapsibleState.None);
		item.id = 'archived-fold';
		item.iconPath = new vscode.ThemeIcon('archive');
		item.contextValue = 'archivedFold';
		const md = new vscode.MarkdownString();
		md.appendMarkdown(shown
			? 'Archived chats are listed with "archived" in their row. Opening a closed one brings it back; right-click any of them and choose **Unarchive Chat** to bring it back without opening it.\n\nClick to hide them again.'
			: 'Chats you archived. One comes back on its own when you type a message in it or open it from **Open Claude Session**.\n\nClick to show them; right-click one and choose **Unarchive Chat** to keep it in the list.');
		item.tooltip = md;
		item.command = { command: 'openEditorsTools.toggleArchivedChats', title: shown ? 'Hide archived chats' : 'Show archived chats' };
		return item;
	}

	// Not a chat: what the Codex window hid, with the setting behind it and the
	// one click that shows everything. Silence was the bug this prevents.
	_hiddenClaudeItem(row) {
		const n = row.tabs.length;
		const empty = row.tabs.filter((t) => t.why === 'empty').length;
		const gone = n - empty;
		const item = new vscode.TreeItem(row.shown ? `Hide ${n} tab${n === 1 ? '' : 's'} without a transcript` : `${n} tab${n === 1 ? '' : 's'} without a transcript`,
			vscode.TreeItemCollapsibleState.None);
		item.id = 'claude-hidden';
		item.iconPath = new vscode.ThemeIcon('history');
		item.contextValue = 'claudeHidden';
		item.description = [empty && `${empty} empty`, gone && `${gone} no transcript on disk`].filter(Boolean).join(' · ');
		const md = new vscode.MarkdownString();
		md.appendMarkdown(`Open Claude tabs that have no session transcript, so they have no place in the history:\n\n`);
		for (const t of row.tabs.slice(0, 12)) md.appendMarkdown(`- ${t.label} — ${t.why === 'empty' ? 'no message sent yet' : 'no transcript on this machine'}\n`);
		if (gone) md.appendMarkdown(`\nA transcript usually goes missing through Claude Code's own cleanup, which deletes chats idle for longer than \`cleanupPeriodDays\` (30 days unless set).`);
		md.appendMarkdown(`\n\nClick to ${row.shown ? 'hide' : 'show'} them.`);
		item.tooltip = md;
		item.command = { command: 'openEditorsTools.toggleTranscriptlessTabs', title: row.shown ? 'Hide tabs without a transcript' : 'Show tabs without a transcript' };
		return item;
	}

	_hiddenCodexItem(row) {
		const item = new vscode.TreeItem(`${row.count} older Codex chat${row.count === 1 ? '' : 's'} hidden`, vscode.TreeItemCollapsibleState.None);
		item.id = 'codex-hidden';
		item.iconPath = new vscode.ThemeIcon('history');
		item.contextValue = 'codexHidden';
		item.description = `${row.days} d window`;
		const md = new vscode.MarkdownString();
		const older = [...this.codex.byId.values()].filter((t) => t.title && !t.archived)
			.sort((a, b) => b.lastActivity - a.lastActivity).slice(-row.count);
		md.appendMarkdown(`${row.count} Codex chat${row.count === 1 ? '' : 's'} with no activity in the last ${row.days} days. Codex itself still lists them.\n\n`);
		for (const t of older.slice(0, 8)) md.appendMarkdown(`- ${t.title}\n`);
		md.appendMarkdown(`\nClick to show every Codex chat (sets \`openEditorsTools.codexClosedDays\` to 0).`);
		item.tooltip = md;
		item.command = { command: 'openEditorsTools.showAllCodexChats', title: 'Show all Codex chats' };
		return item;
	}

	_hiddenAntigravityItem(row) {
		const item = new vscode.TreeItem(`${row.count} older Antigravity chat${row.count === 1 ? '' : 's'} hidden`, vscode.TreeItemCollapsibleState.None);
		item.id = 'antigravity-hidden';
		item.iconPath = new vscode.ThemeIcon('history');
		item.contextValue = 'antigravityHidden';
		item.description = `${row.days} d window`;
		const md = new vscode.MarkdownString();
		const older = (row.entries || []).slice().sort((a, b) => b.lastActivity - a.lastActivity);
		md.appendMarkdown(`${row.count} Antigravity chat${row.count === 1 ? '' : 's'} with no activity in the last ${row.days} days.\n\n`);
		for (const t of older.slice(0, 8)) md.appendMarkdown(`- ${t.title}\n`);
		md.appendMarkdown(`\nClick to show every Antigravity chat (sets \`openEditorsTools.antigravityClosedDays\` to 0).`);
		item.tooltip = md;
		item.command = { command: 'openEditorsTools.showAllAntigravityChats', title: 'Show all Antigravity chats' };
		return item;
	}

	_antigravityItem(row) {
		const { data, conversationId, state, subs } = row;
		const hasSubs = Boolean(subs && subs.length);
		const stored = chatNames.get(`antigravity:${conversationId}`);
		const label = stored || data.title;
		const item = new vscode.TreeItem(label, hasSubs
			? vscode.TreeItemCollapsibleState.Collapsed
			: vscode.TreeItemCollapsibleState.None);
		item.id = `antigravity:${conversationId}`;
		item.givenName = stored || data.givenTitle || null;
		item.conversationId = conversationId;
		item.iconPath = this.antigravityIcon;
		item.contextValue = 'antigravityChat';
		item.resourceUri = uriFor(`antigravity:${conversationId}`);
		item.command = rowCommands.of(`antigravity:${conversationId}`, 'Open Antigravity conversation',
			() => vscode.commands.executeCommand('openEditorsTools.openAntigravityChat', conversationId));

		if (hasSubs) {
			item.subagentItems = subs.map((sub) => {
				const child = new vscode.TreeItem(sub.name, vscode.TreeItemCollapsibleState.None);
				child.iconPath = new vscode.ThemeIcon(WORKING_ICON);
				child.id = `${item.id}:agent:${sub.id}`;
				child.parentItem = item;
				child.contextValue = 'subagent';
				child.description = [sub.model, sub.tokens ? `${formatTokens(sub.tokens)} tok` : null, formatAge(sub.lastActivity)].filter(Boolean).join(' · ');
				child.tooltip = `${sub.name} — Antigravity subagent of this conversation.`;
				return child;
			});
		}

		const live = state === 'running' || state === 'question';
		const elapsed = live && data.lastUserAt ? formatSpan(Math.max(0, Date.now() - data.lastUserAt)) : null;
		item.description = this.antigravity.modelName(data.model) || '';

		const pct = data.contextLimit && data.contextTokens ? Math.round((data.contextTokens / data.contextLimit) * 100) : 0;
		const md = new vscode.MarkdownString();
		md.appendMarkdown(`**${label}**\n\n`);
		md.appendMarkdown(`| | |\n|---|---|\n`);
		md.appendMarkdown(`| Agent | Antigravity |\n`);
		md.appendMarkdown(`| Status | ${(DECORATION[state] && DECORATION[state].tooltip) || 'Idle'} |\n`);
		if (hasSubs) md.appendMarkdown(`| Working now | ${subs.length} agent${subs.length > 1 ? 's' : ''} |\n`);
		if (data.model) md.appendMarkdown(`| Model | \`${data.model}\` |\n`);
		if (elapsed) md.appendMarkdown(`| Turn so far | ${elapsed} |\n`);
		md.appendMarkdown(`| Last activity | ${formatAge(data.lastActivity)} |\n`);
		if (data.contextTokens) md.appendMarkdown(`| Context in play | ${data.contextTokens.toLocaleString()} / ${data.contextLimit.toLocaleString()} (${pct}%) |\n`);
		if (data.turns) md.appendMarkdown(`| Turns | ${data.turns.toLocaleString()} |\n`);
		if (data.totals && (data.totals.input || data.totals.output || data.totals.cacheRead)) {
			md.appendMarkdown(`| Input | ${data.totals.input.toLocaleString()} |\n`);
			md.appendMarkdown(`| Output | ${data.totals.output.toLocaleString()} |\n`);
			md.appendMarkdown(`| Cache read | ${data.totals.cacheRead.toLocaleString()} |\n`);
		}
		md.appendMarkdown(`| Conversation | \`${conversationId}\` |\n\n`);
		md.appendMarkdown(`_Click to open this conversation in Antigravity._`);
		item.tooltip = md;
		return item;
	}

	_closedCodexItem(row) {
		const item = new vscode.TreeItem(chatNames.get(`codex:${row.conversationId}`) || row.data.title, vscode.TreeItemCollapsibleState.None);
		item.id = `codex-closed:${row.conversationId}`;
		item.conversationId = row.conversationId;
		// The Codex logo, not the history codicon — a row should say which
		// agent it is before it says how old it is.
		item.iconPath = this.codexIcon;
		item.contextValue = 'closedCodexChat';
		item.description = row.data.model || '';
		item.tooltip = `${row.data.title} — closed Codex thread. Click to open it.`;
		addHoverLine(item, codexFigures(row.data));
		item.command = rowCommands.of(`codex:${row.conversationId}`, 'Open thread',
			() => vscode.commands.executeCommand('openEditorsTools.openCodexHere', row.conversationId));
		return item;
	}

	_codexItem(row) {
		const { tab, groupIndex, tabIndex, data, conversationId, subs } = row;
		const xprovSubs = row.xprovSubs || [];
		const allSubs = [...(subs || []), ...xprovSubs.map((xs) => ({ ...xs, isXprov: true }))];
		const item = new vscode.TreeItem(tab.label, allSubs.length
			? vscode.TreeItemCollapsibleState.Collapsed
			: vscode.TreeItemCollapsibleState.None);
		item.id = `codex:${conversationId || `new:${groupIndex}:${tabIndex}`}`;
		item.conversationId = conversationId;
		item.iconPath = this.codexIcon;
		// A new tab has no thread id yet: the right-click menu skips it.
		item.contextValue = conversationId ? 'codexChat' : 'codexChatPending';
		item.rowTab = tab;
		item.command = conversationId
			? rowCommands.of(`codex:${conversationId}`, 'Focus chat', () => showCodexChat(conversationId, tab))
			: rowCommands.of(tabKey(tab), 'Focus chat', () => showNewChat(tab, codexTabs));

		if (!conversationId) {
			item.tooltip = 'Fresh Codex agent — appears with metadata once the conversation is underway.';
			return item;
		}
		if (!data) {
			item.tooltip = `Codex conversation ${conversationId} is not in ~/.codex.`;
			return item;
		}

		if (allSubs.length) {
			item.subagentItems = allSubs.map((sub) => {
				const label = sub.isXprov ? (sub.name || 'claude -p') : sub.name;
				const child = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
				child.iconPath = new vscode.ThemeIcon(WORKING_ICON);
				child.id = sub.isXprov ? `${item.id}:xprov:${sub.id}` : `${item.id}:agent:${sub.id}`;
				child.parentItem = item;
				child.contextValue = 'subagent';
				if (sub.isXprov) {
					const xModel = sub.model ? sub.model.replace(/^claude-/, '') : null;
					child.description = [xModel, sub.messages ? `${sub.messages} turns` : null, formatAge(sub.lastActivity), sub.messages ? costText(sub.price.total, true) : null].filter(Boolean).join(' · ');
					const xmd = new vscode.MarkdownString();
					xmd.appendMarkdown(`**${label}** _(cross-provider)_\n\n| | |\n|---|---|\n| Provider | Claude (Anthropic) |\n`);
					if (sub.model) xmd.appendMarkdown(`| Model | \`${sub.model}\` |\n`);
					if (sub.messages) xmd.appendMarkdown(`| Turns | ${sub.messages} |\n`);
					xmd.appendMarkdown(`| API-equivalent cost | ${costLine(sub.price)} |\n`);
					xmd.appendMarkdown(`\n_Claude session matched to this Codex thread by time overlap._`);
					child.tooltip = xmd;
				} else {
					child.description = [sub.model, sub.tokens ? `${formatTokens(sub.tokens)} tok` : null, formatAge(sub.lastActivity)].filter(Boolean).join(' · ');
					child.tooltip = `${sub.name} — Codex subagent of this thread. The row disappears once its thread is idle for 2 minutes.`;
				}
				return child;
			});
		}

		item.description = data.model || '';

		const md = new vscode.MarkdownString();
		md.appendMarkdown(`**${tab.label}**\n\n`);
		md.appendMarkdown(`| | |\n|---|---|\n`);
		md.appendMarkdown(`| Agent | Codex |\n`);
		if (allSubs.length) md.appendMarkdown(`| Working now | ${allSubs.length} agent${allSubs.length > 1 ? 's' : ''} |\n`);
		if (data.model) md.appendMarkdown(`| Model | \`${data.model}\` |\n`);
		if (data.effort) md.appendMarkdown(`| Effort | ${data.effort} |\n`);
		md.appendMarkdown(`| Last activity | ${formatAge(data.lastActivity)} |\n`);
		if (data.tokens) md.appendMarkdown(`| Tokens used | ${data.tokens.toLocaleString()} |\n`);
		md.appendMarkdown(`| Thread | \`${conversationId}\` |\n\n`);
		md.appendMarkdown(`_Read from \`${this.codex.source === 'sqlite' ? `~/.codex/${this.codex.sourceFile || 'state_N.sqlite'}` : '~/.codex/session_index.jsonl'}\`. No cost shown — no verified price list for these models._`);
		item.tooltip = md;
		return item;
	}

	_item(row) {
		const { tab, groupIndex, tabIndex, data, state, subs } = row;
		const xprovSubs = row.xprovSubs || [];
		const tasks = row.tasks || [];
		const hasSubs = (subs && subs.length > 0) || xprovSubs.length > 0 || tasks.length > 0;
		const collapse = hasSubs
			? vscode.TreeItemCollapsibleState.Collapsed
			: vscode.TreeItemCollapsibleState.None;
		const given = row.host ? remoteNames.get(row.host, data.sessionId) : chatNames.get(chatRowKey(row));
		const item = new vscode.TreeItem(namedLabel(given, data, tab.label), collapse);
		item.givenName = (data && data.customTitle) || given || null;
		item.id = `chat:${data ? data.sessionId : `${groupIndex}:${tabIndex}`}`;
		// The rename command writes to the transcript this row was read from.
		item.chatData = data || null;
		if (hasSubs) {
			item.subagentItems = [];
			if (subs) {
				for (const sub of subs) {
					const name = sub.name || `agent ${sub.id.slice(0, 8)}`;
					const child = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.None);
					child.iconPath = new vscode.ThemeIcon(WORKING_ICON);
					child.contextValue = 'subagent';
					const rowModel = sub.model || sub.metaModel;
					const rowTokens = sub.totals.input + sub.totals.cacheRead
						+ sub.totals.write5m + sub.totals.write1h + sub.totals.output;
					child.description = [
						rowModel ? rowModel.replace(/^claude-/, '') : null,
						rowTokens ? `${formatTokens(rowTokens)} tok` : null,
						formatAge(sub.mtimeMs),
						sub.messages ? costText(sub, true) : null,
					].filter(Boolean).join(' · ');
					const md = new vscode.MarkdownString();
					md.appendMarkdown(`**${sub.name || 'subagent'}**\n\n`);
					md.appendMarkdown(`| | |\n|---|---|\n`);
					if (sub.kind) md.appendMarkdown(`| Kind | ${sub.kind} |\n`);
					if (sub.phase) md.appendMarkdown(`| Phase | ${sub.phase} |\n`);
					md.appendMarkdown(`| Model | \`${sub.model || sub.metaModel || 'unknown'}\` |\n`);
					md.appendMarkdown(`| Turns | ${sub.messages} |\n`);
					md.appendMarkdown(`| Input | ${sub.totals.input.toLocaleString()} |\n`);
					md.appendMarkdown(`| Output | ${sub.totals.output.toLocaleString()} |\n`);
					md.appendMarkdown(`| Cache read | ${sub.totals.cacheRead.toLocaleString()} |\n`);
					md.appendMarkdown(`| API-equivalent cost | **${costText(sub)}** |\n`);
					md.appendMarkdown(`| Last write | ${formatAge(sub.mtimeMs)} |\n\n`);
					md.appendMarkdown(`_The row disappears once this transcript is idle for 2 minutes._`);
					child.tooltip = md;
					child.id = `${item.id}:agent:${sub.id}`;
					child.parentItem = item;
					item.subagentItems.push(child);
				}
			}
			for (const xsub of xprovSubs) {
				const xname = xsub.name || 'codex exec';
				const xchild = new vscode.TreeItem(xname, vscode.TreeItemCollapsibleState.None);
				xchild.iconPath = new vscode.ThemeIcon(WORKING_ICON);
				xchild.contextValue = 'subagent';
				xchild.description = [
					xsub.model || null,
					xsub.tokens ? `${formatTokens(xsub.tokens)} tok` : null,
					formatAge(xsub.lastActivity),
				].filter(Boolean).join(' · ');
				const xmd = new vscode.MarkdownString();
				xmd.appendMarkdown(`**${xname}** _(cross-provider)_\n\n`);
				xmd.appendMarkdown(`| | |\n|---|---|\n`);
				xmd.appendMarkdown(`| Provider | Codex (OpenAI) |\n`);
				if (xsub.model) xmd.appendMarkdown(`| Model | \`${xsub.model}\` |\n`);
				if (xsub.tokens) xmd.appendMarkdown(`| Tokens | ${xsub.tokens.toLocaleString()} |\n`);
				xmd.appendMarkdown(`| Last activity | ${formatAge(xsub.lastActivity)} |\n\n`);
				xmd.appendMarkdown(`_Codex exec thread matched to this Claude session by time overlap._`);
				xchild.tooltip = xmd;
				xchild.id = `${item.id}:xprov:${xsub.id}`;
				xchild.parentItem = item;
				item.subagentItems.push(xchild);
			}
			const now = Date.now();
			for (const task of tasks) {
				const quiet = taskQuietFor(task, data && data.sessionId, now);
				const stalled = quiet > TASK_QUIET_MS;
				const tchild = new vscode.TreeItem(task.label, vscode.TreeItemCollapsibleState.None);
				tchild.stalled = stalled;
				tchild.contextValue = 'backgroundTask';
				tchild.description = [`${task.kind} · ${formatSpan(now - task.startedAt)}`,
					stalled ? `no output ${formatSpan(quiet)}` : null].filter(Boolean).join(' · ');
				tchild.iconPath = new vscode.ThemeIcon(stalled ? 'debug-pause' : WORKING_ICON);
				const tmd = new vscode.MarkdownString();
				tmd.appendMarkdown(`**${task.label}** _(background ${task.kind})_\n\n`);
				tmd.appendMarkdown(`| | |\n|---|---|\n`);
				if (task.summary && task.summary !== task.label) tmd.appendMarkdown(`| Summary | ${task.summary} |\n`);
				tmd.appendMarkdown(`| Task ID | \`${task.id}\` |\n`);
				tmd.appendMarkdown(`| Running for | ${formatSpan(now - task.startedAt)} |\n`);
				if (task.until) tmd.appendMarkdown(`| Times out in | ${formatSpan(task.until - now)} |\n`);
				if (stalled) tmd.appendMarkdown(`| Output | nothing written for ${formatSpan(quiet)} |\n`);
				tmd.appendMarkdown(`\n_${stalled
					? 'The process is still alive but has written nothing for minutes, which is usually a wait loop that will never end. Ending the task does not stop the chat.'
					: 'The chat continues when this task reports back. The row disappears then.'}_`);
				tchild.tooltip = tmd;
				tchild.id = `${item.id}:task:${task.id}`;
				tchild.parentItem = item;
				item.subagentItems.push(tchild);
			}
		}
		// A chat whose latest reply came from DeepSeek (through the model
		// router) shows DeepSeek's logo; the next Claude reply restores the
		// asterisk.
		// The logo shows the model the chat runs on NOW: a DeepSeek chat that
		// a window reload restarted runs the global default again (Claude Code
		// keeps no model per chat), and its logo must not promise DeepSeek.
		const current = row.current || { model: data && data.model, reason: 'reply' };
		item.iconPath = /^deepseek\//i.test(String(current.model || '')) ? this.deepseekIcon
			// The tab of a new chat on another machine says so in its label.
			: (data ? remoteOf(data.sessionId) : /^claude code \(/i.test(tab.label)) ? this.remoteIcons.claude : this.icon;
		item.contextValue = 'claudeChat';
		// Carries the status decoration; nothing on disk is behind this URI.
		if (data && data.sessionId) item.resourceUri = uriFor(data.sessionId);
		item.rowTab = tab;
		item.command = data && data.sessionId
			? rowCommands.of(`claude:${data.sessionId}`, 'Focus chat', () => showClaudeChat(data.sessionId, tab))
			: rowCommands.of(tabKey(tab), 'Focus chat', () => showNewChat(tab, claudeTabs));

		if (!data) {
			// No session id to place yet: the right-click menu skips this row.
			item.contextValue = 'claudeChatPending';
			if (row.noTranscript === 'gone') {
				item.tooltip = 'This tab\'s session has no transcript on this machine, usually because Claude Code\'s cleanup deleted it after `cleanupPeriodDays` of inactivity. The tab cannot resume it.';
			} else {
				item.tooltip = `A new chat${tab.isDirty ? ', working' : ' with no message yet'}: it gets a transcript with its first message.`;
			}
			return item;
		}

		const pct = data.contextLimit ? Math.round((data.contextTokens / data.contextLimit) * 100) : 0;
		const subagents = row.subagents || { all: [], cost: 0, messages: 0 };
		const price = this.index.costOf(data, subagents);
		const own = price.own;
		// Pending background tasks keep the turn open: the chat resumes when they report back.
		const worked = turnDuration(data, state === 'running' || tasks.length > 0, subagents);
		const totalAgentCount = (subs ? subs.length : 0) + xprovSubs.length;
		const live = state === 'running' || hasSubs;
		// Every task silent: the chat is not working, whatever the processes say.
		const quietAges = data && data.sessionId ? tasks.map((t) => taskQuietFor(t, data.sessionId)) : [];
		const allQuiet = tasks.length > 0 && quietAges.every((q) => q > TASK_QUIET_MS);
		const quietFor = allQuiet ? Math.min(...quietAges) : 0;
		item.description = claudeModelName(current.model) || '';
		const working = [
			totalAgentCount ? `${totalAgentCount} agent${totalAgentCount > 1 ? 's' : ''}` : null,
			tasks.length ? `${tasks.length} task${tasks.length > 1 ? 's' : ''}${allQuiet ? ` silent ${formatSpan(quietFor)}` : ''}` : null,
		].filter(Boolean).join(', ');

		const billed = own.totals.input + own.totals.output + own.totals.cacheRead
			+ own.totals.write5m + own.totals.write1h;
		const md = new vscode.MarkdownString();
		md.appendMarkdown(`**${tab.label}**\n\n`);
		md.appendMarkdown(`| | |\n|---|---|\n`);
		md.appendMarkdown(`| Status | ${(DECORATION[state] && DECORATION[state].tooltip) || 'Idle'}${data.pendingTools.length ? ` (${data.pendingTools.join(', ')})` : ''} |\n`);
		const restarted = row.current && row.current.reason === 'restarted';
		const nowModel = row.current ? row.current.model : data.model;
		md.appendMarkdown(`| Model | ${nowModel ? `\`${nowModel}\`` : restarted ? 'Claude Code default' : '`unknown`'} |\n`);
		// The last reply's model is worth a row when it differs in kind from the
		// current one (OpenRouter vs Claude); "Opus 5.6" vs "claude-opus-5-6" is
		// the same model in two spellings.
		const routed = (m) => String(m || '').includes('/');
		const switchedKind = data.model && (restarted || (row.current && row.current.reason === 'picked')) && routed(data.model) !== routed(nowModel);
		if (remoteOf(data.sessionId)) md.appendMarkdown(`| Host | ${remoteOf(data.sessionId).host} |\n`);
		if (switchedKind) md.appendMarkdown(`| Last reply | \`${data.model}\` |\n`);
		if (working) md.appendMarkdown(`| Working now | ${working} |\n`);
		if (row.inSide) md.appendMarkdown(`| Place | side panel |\n`);
		// VS Code cuts a popup at half the window height and an extension cannot
		// raise that, so values that belong together share a line.
		md.appendMarkdown(`| ${worked ? `${live ? 'Turn so far' : 'Last turn'} · last activity | ${worked} · ` : 'Last activity | '}${formatAge(data.lastActivity)} |\n`);
		md.appendMarkdown(`| Context in play | ${data.contextTokens.toLocaleString()} / ${data.contextLimit.toLocaleString()} (${pct}%) |\n`);
		md.appendMarkdown(`| Assistant turns | ${own.messages.toLocaleString()} |\n`);
		md.appendMarkdown(`| Input · output | ${own.totals.input.toLocaleString()} · ${own.totals.output.toLocaleString()} |\n`);
		md.appendMarkdown(`| Cache read | ${own.totals.cacheRead.toLocaleString()} |\n`);
		md.appendMarkdown(`| Cache write 5m · 1h | ${own.totals.write5m.toLocaleString()} · ${own.totals.write1h.toLocaleString()} |\n`);
		md.appendMarkdown(`| Tokens billed | ${billed.toLocaleString()} |\n`);
		if (own.copied) md.appendMarkdown(`| Copied answers | ${own.copied.toLocaleString()}, counted in the chat they come from |\n`);
		// Without subagents the two parts are the same as the sum.
		if (price.subs && price.subs.n) {
			md.appendMarkdown(`| Cost of its own answers | ${costText(own)} |\n`);
			md.appendMarkdown(`| Cost of its subagents (${price.subs.n}, ${price.subs.messages.toLocaleString()} turns) | ${costText(price.subs)} |\n`);
		}
		md.appendMarkdown(`| API-equivalent cost | **${costText(price.total)}**${missingText(price)} |\n\n`);
		md.appendMarkdown(`_Cost at API list prices${data.routed ? ', OpenRouter answers as billed' : ''}; a Claude subscription is not billed this way. Claude Code does not record all requests (compaction, web search, auto mode checks): the real figure is usually 1 to 6 percent higher._`);
		if (restarted && routed(data.model) && !samePickerModel(nowModel, data.model)) {
			// The menu row's id keeps the "[1m]" suffix, and with it the 1M window.
			const id = pickerModelIds().find((m) => samePickerModel(m, data.model)) || data.model;
			md.appendMarkdown(`\n\n_Claude Code restarted this chat on its default model (it keeps no model per chat). Type \`/model ${id}\` in the chat to continue on ${bareModelId(data.model).split('/').pop()}._`);
		}
		item.tooltip = md;
		return item;
	}
}

async function arrangeLeft() {
	await vscode.commands.executeCommand('workbench.action.positionPanelLeft');
	await vscode.commands.executeCommand('workbench.view.extension.openEditorsToolsChats');
}

// Once per install: without this the container sat in a collapsed panel and
// the user had to know to look for it. Later reloads leave the layout alone —
// it is theirs to change from then on.
const FIRST_RUN_KEY = 'openEditorsTools.firstRunDone';
async function firstRun(context) {
	if (context.globalState.get(FIRST_RUN_KEY)) return;
	await context.globalState.update(FIRST_RUN_KEY, true);
	try { await arrangeLeft(); } catch (_) { /* layout commands are best effort */ }
}

// VS Code remembers where a user dragged each view. Someone who once moved
// Chats and Usage into another container (the Terminal panel, in the case that
// prompted this) keeps them there, while a view added by a later release is
// born in the home container — so the three never share a panel again without
// manual dragging. vscode.moveViews puts them back together; a view already
// home is left alone.
const HOME_CONTAINER = 'workbench.view.extension.openEditorsToolsChats';
const OWN_VIEWS = ['openEditorsTools.chats', 'openEditorsTools.usage', 'openEditorsTools.leaderboard'];
async function gatherViews() {
	await vscode.commands.executeCommand('vscode.moveViews', { viewIds: OWN_VIEWS, destinationId: HOME_CONTAINER });
	await arrangeLeft();
}

// Once per install, on the release that introduced the third view: without it
// the Leaderboard sat alone in a hidden container for anyone with moved views.
const AGY_MODEL_LABELS_KEY = 'openEditorsTools.antigravityModelLabels';
const GATHERED_KEY = 'openEditorsTools.viewsGathered.v1';
async function gatherOnce(context) {
	if (context.globalState.get(GATHERED_KEY)) return;
	await context.globalState.update(GATHERED_KEY, true);
	try { await gatherViews(); } catch (_) { /* layout commands are best effort */ }
}

function register(context, remote = null) {
	firstRun(context);
	gatherOnce(context);
	const index = new TranscriptIndex();
	remotePanel = remote;
	// Where a reload picks up: the parse cache from the last window.
	if (context.globalStorageUri && context.globalStorageUri.fsPath) index.setStateFile(path.join(context.globalStorageUri.fsPath, 'parse-cache.json'));
	transcriptIndex = index;
	loadSideColumn(context.workspaceState);
	claudeState.configure(
		context.storageUri ? path.dirname(context.storageUri.fsPath) : null,
		context.globalStorageUri ? path.dirname(context.globalStorageUri.fsPath) : null);
	antigravityState.configure(context.storageUri ? path.dirname(context.storageUri.fsPath) : null);
	// One channel for everything this extension does that can fail quietly:
	// usage fetches, webview resolution, layout moves. Opened from
	// "Agent View: Show Log".
	const output = vscode.window.createOutputChannel('Agent View');
	const log = (message) => output.appendLine(`${new Date().toISOString().slice(11, 19)}  ${message}`);
	// Let the free-function Codex commands trace the sidebar route they open.
	codexLog = log;
	placementLog = log;
	log(`activated on ${process.platform}, remote=${vscode.env.remoteName || 'local'}`);

	if (context.globalState.get('openEditorsTools.restyle')) {
		try { restyle.apply().forEach((r) => log(`restyle: ${r.status} — ${r.cssFile}`)); } catch (err) { log(`restyle failed: ${err.message}`); }
	}

	// Guard against Claude Code builds that ship a broken renameSession call
	// (2.1.272/2.1.273 and any future build with the same minified shape).
	// Runs on every activation so a fresh auto-update is re-patched silently.
	Promise.resolve().then(() => (settingOn('claudeCodeAutoRepair') ? claudeFix.apply() : [])).then((results) => {
		const acted = results.filter((r) => r.action !== 'already' && r.action !== 'clean');
		acted.forEach((r) => log(`claudeFix: ${r.action} — ${r.file}${r.error ? ` (${r.error})` : ''}`));
		if (results.some((r) => r.action === 'patched')) {
			vscode.window.showInformationMessage(
				'Agent View repaired the Claude Code rename bug — reload to apply.',
				'Reload Window'
			).then((choice) => {
				if (choice === 'Reload Window') vscode.commands.executeCommand('workbench.action.reloadWindow');
			});
		}
	}).catch((err) => log(`claudeFix failed: ${err.message}`));

	const decorations = new ChatDecorations();
	const seen = new SeenStore(context.globalState);
	const provider = new ChatsProvider(index, context.extensionUri, decorations, seen);
	sectionStore.load(context);
	pendingSections.clear();
	remoteNames.load(context);
	chatNames.load(context);
	archivedChats.load(context);
	// Hosts whose Claude Code chats join this list. The index fills in the
	// background; the panel never waits on ssh.
	provider.remote = new RemoteChats({
		hosts: () => vscode.workspace.getConfiguration('openEditorsTools').get('remoteHosts', []),
		dir: path.join((context.globalStorageUri && context.globalStorageUri.fsPath) || os.tmpdir(), 'agent-view-remote'),
		readTranscript,
		log,
		onChange: () => {
			// The day a host gets a user for its chats, those opened before are the
			// login's.
			for (const e of remotePanel ? provider.remote.entries() : []) {
				const known = e.login && remotePanel.of(e.sessionId);
				if (known && known.host === e.host && !known.login) remotePanel.add(e.sessionId, e.host, known.kind, true);
			}
			provider.refresh();
			prepareRemote();
		},
	});
	// The next chat somebody opens there finds its connection and its copy.
	const prepareRemote = () => {
		if (!remoteInPanel()) return;
		const rows = provider.remote.entries().filter(isRecent);
		remotePanel.connect([...new Set(rows.filter((e) => e.login).map((e) => e.host))]);
		remotePanel.fetchAhead(rows);
	};
	// A remote chat's subagents, and the beginning of a long one, are only on its
	// host. The host counts the tokens (tools/remote-holder.js) and is asked
	// again when the chat has moved on.
	let askingHosts = false;
	const saidWhy = new Map();
	const askedAt = new Map();
	const countOnHosts = async () => {
		if (askingHosts || !remoteInPanel()) return false;
		askingHosts = true;
		let changed = false;
		const away = new Set();
		try {
			for (const c of provider.remote.entries().filter((e) => e.kind !== 'antigravity').sort((a, b) => b.lastActivity - a.lastActivity)) {
				// A subagent can write on while its chat waits for it: a chat of the
				// last day is asked for again every ten minutes.
				const known = index.onHost.get(c.sessionId);
				const asked = askedAt.get(c.sessionId) || 0;
				if (away.has(c.host) || (known && known.at === c.lastActivity && (Date.now() - c.lastActivity > 86400000 || Date.now() - asked < 600000))) continue;
				askedAt.set(c.sessionId, Date.now());
				const r = await remotePanel.usage(c).catch((err) => { if (!err.answered) away.add(c.host); if (saidWhy.get(c.host) !== err.message) log(`cost: ${c.host} did not count ${c.sessionId.slice(0, 8)}: ${err.message}`); saidWhy.set(c.host, err.message); return null; });
				if (!r || !r.found) continue;
				const there = { at: c.lastActivity, n: ownSubagents(r.subs), main: r.main, subs: mergeCounts(r.subs) };
				if (JSON.stringify(there) === JSON.stringify(known)) continue;
				index.onHost.set(c.sessionId, there);
				index.stateDirty = true;
				changed = true;
			}
		} finally { askingHosts = false; }
		if (changed) index.flushStates();
		return changed;
	};
	const countRest = () => {
		index.countInBackground().then((changed) => { if (changed) provider.refresh(); }, (err) => log(`cost: counting stopped: ${err.message}`));
		countOnHosts().then((changed) => { if (changed) provider.refresh(); }, (err) => log(`cost: counting on the hosts stopped: ${err.message}`));
	};
	const countSoon = setTimeout(countRest, 15000);
	const countTick = setInterval(countRest, 60000);
	context.subscriptions.push({ dispose: () => { clearTimeout(countSoon); clearInterval(countTick); } });
	const soon = setTimeout(prepareRemote, 10000);
	context.subscriptions.push({ dispose: () => clearTimeout(soon) });
	provider.log = log;
	provider.antigravity.log = log;
	// The names of its model menu, kept for the time Antigravity is not running.
	provider.antigravity.modelLabels = context.globalState.get(AGY_MODEL_LABELS_KEY, {}) || {};
	provider.antigravity.onModelLabels = (labels) => {
		context.globalState.update(AGY_MODEL_LABELS_KEY, labels);
		provider.refresh();
	};
	if (remotePanel) {
		remotePanel.takeMoved();
		remotePanel.d.onChange = () => { remotePanel.takeMoved(); provider.refresh(); };
		// Older messages went in front of the copy: what was read of it so far
		// counts from the wrong place.
		remotePanel.d.onRewritten = (file) => { index.byFile.delete(file); index.states.delete(file); };
		// A Claude Code that started without the change takes the copy of a remote
		// chat for a local one, when it restores its tab. That process ends before
		// anybody writes in it; extension.js asks for the reload.
		let rounds = 0;
		const watch = setInterval(() => {
			rounds++;
			// The same happens in the moment before Agent View is there to answer.
			if (remotePanel.ready() && rounds > 15) { clearInterval(watch); return; }
			// A tab that nobody has looked at yet starts its process later.
			if (rounds > 60 && rounds % 3) return;
			for (const r of sessionRecords()) {
				if (remoteOf(r.sessionId)) endClaudeProcess(r.sessionId).then((how) => log(`remote chats: a local process on the copy of ${r.sessionId.slice(0, 8)}: ${how}`), () => {});
			}
		}, 2000);
		context.subscriptions.push({ dispose: () => clearInterval(watch) });
	}
	// One cache feeds the bars; it repaints them itself whenever a lookup lands.
	const usage = new UsageCache(() => { usageView.render(); if (!usageView.isVisible()) leaderboardView.render(); accountsView.render(); }, log);
	// Accounts panel (opt-in). While an added account is in use, the Claude
	// bars in Usage and Leaderboard show that account instead of /login.
	const accountsView = new AccountsViewProvider(context, usage, log);
	// The eye in the Accounts title shows the state it was left in.
	vscode.commands.executeCommand('setContext', NAMES_HIDDEN_CONTEXT, accountsView.namesHidden());
	const usageView = new UsageViewProvider({ get: (k) => (k === 'claude' && accountsView.claudeOverride()) || usage.get(k) }, log);
	// Re-read the exclude list on every write so a settings change lands on the
	// next refresh; leaderboard.js stays vscode-free, so the getter lives here.
	const leaderboard = new LeaderboardCache(context, () => leaderboardView.render(), log, {
		getExcluded: () => vscode.workspace.getConfiguration('openEditorsTools').get('subagentExcludeModels', DEFAULT_SUBAGENT_EXCLUDE),
		isRecommendationEnabled: () => settingOn('subagentRecommendation.enabled'),
	});
	const leaderboardView = new LeaderboardViewProvider(leaderboard, log);
	// DeepSeek rows show only for the models the router serves: by default
	// while the router is on, or always / never per leaderboard.showDeepSeek.
	leaderboardView.rowFilter = (rows) => {
		const c = vscode.workspace.getConfiguration('openEditorsTools');
		const mode = c.get('leaderboard.showDeepSeek', 'auto');
		const showDeepSeek = mode === 'always' || (mode === 'auto' && c.get('modelRouter.enabled', false));
		return visibleRows(rows, { showDeepSeek, routedModels: c.get('modelRouter.pickerModels', ['deepseek/deepseek-v4-flash-0731']) });
	};
	if (typeof vscode.workspace.onDidChangeConfiguration === 'function') {
		context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration('openEditorsTools.leaderboard') || e.affectsConfiguration('openEditorsTools.modelRouter')) leaderboardView.render();
			if (e.affectsConfiguration('openEditorsTools.accounts')) {
				syncAccountWatchers();
				accountsView.render(); usageView.render(); leaderboardView.render();
				// Switching the panel off does not switch Claude Code back.
				const token = accountsCore.activeToken();
				if (!accountsView.enabled() && token && accountsCore.wroteToken(token)) {
					vscode.window.showWarningMessage('Claude Code still runs on the account the Accounts panel switched to.', 'Back to /login').then((pick) => {
						if (pick !== 'Back to /login') return;
						try { accountsCore.writeActiveToken(null); accountsCore.noteWritten(null); vscode.window.showInformationMessage('New Claude chats run on the /login account. Open chats follow after Reload Window.'); } catch (err) { vscode.window.showErrorMessage(`Agent View: ${err.message}`); }
					});
				}
			}
			if (e.affectsConfiguration('openEditorsTools.chats') || e.affectsConfiguration('openEditorsTools.codexClosedDays') || e.affectsConfiguration('openEditorsTools.antigravityClosedDays') || e.affectsConfiguration('openEditorsTools.closedChatHours')) provider.refresh();
			if (e.affectsConfiguration('openEditorsTools.remoteHosts') && provider.remote) {
				provider.remote.prune();
				provider.remote.lastIndexAt = 0;
				provider.remote.refresh();
				provider.refresh();
			}
		}));
	}
	// While the Usage pane is collapsed or hidden its bars ride on top of the
	// Leaderboard pane — see LeaderboardViewProvider.usageBlock.
	leaderboardView.usageBlock = () => (usageView.isVisible() ? null : usageView.block());
	usageView.onVisibilityChange = () => leaderboardView.render();
	leaderboard.start();

	// A real TreeView rather than registerTreeDataProvider, because the panel has
	// to drive its own selection: the grey highlight is the tree's selection, and
	// VS Code never moves it when you switch tabs by any other route — clicking
	// the tab itself, a keyboard shortcut, a new chat opening. It then read as a
	// claim about which chat was open while pointing at a different one.
	//
	// VS Code's tree can end up holding a row it no longer lists (2026-11-13,
	// -23, -29, -30). From then on every refresh fails with "TreeError Invalid
	// tree location", the list keeps stale rows over a black gap, and a click
	// on one answers "Actual command not found, wanted to execute
	// openEditorsTools.focusChat". VS Code's own repair is a window reload,
	// which stops every running chat. rebuildView() disposes this tree view and
	// creates a new one: VS Code then builds a fresh tree for the same view id
	// (read in VS Code 1.147: $disposeTree clears the old tree, and the next
	// registration runs createTree()). The dispose is awaited, or the new
	// registration lands first and the broken tree stays.
	let view = null;
	let viewDisposables = [];
	// Rows the user collapsed, and expandable rows VS Code fetched children for
	// at least once in this tree's life (see the watchdog below).
	const collapsedIds = new Set();
	const expandedIds = new Set();
	const fetchedIds = new Set();
	const makeView = () => {
		view = vscode.window.createTreeView('openEditorsTools.chats', {
			treeDataProvider: provider,
			showCollapseAll: false,
			dragAndDropController: provider.sectionDragAndDrop(),
		});
		provider.view = view;
		fetchedIds.clear();
		expandedIds.clear();
		// A section remembers being closed for good (see sectionStore). A chat
		// row's subagent list starts closed in every new tree.
		if (typeof view.onDidCollapseElement === 'function') {
			viewDisposables.push(
				view.onDidCollapseElement((e) => {
					if (!e || !e.element) return;
					if (e.element.id) { collapsedIds.add(e.element.id); expandedIds.delete(e.element.id); }
					if (e.element.contextValue === 'openItems') { provider.openGroupsExpanded.delete(e.element.id); return; }
					// The open chat may sit in the section just closed: its row
					// becomes the target while it is still on screen, so marking
					// it scrolls nothing.
					if (e.element.sectionId && sectionStore.setCollapsed(e.element.sectionId, true)) setTimeout(() => syncSelection(), 0);
				}),
				view.onDidExpandElement((e) => {
					if (!e || !e.element) return;
					if (e.element.id) { collapsedIds.delete(e.element.id); expandedIds.add(e.element.id); }
					if (e.element.contextValue === 'openItems') { provider.openGroupsExpanded.add(e.element.id); return; }
					// The open chat may sit in the section just opened: mark it.
					if (e.element.sectionId && sectionStore.setCollapsed(e.element.sectionId, false)) setTimeout(() => syncSelection(), 0);
				}),
			);
		}
	};
	makeView();

	let rebuilding = null;
	let lastRebuildAt = 0;
	let strikes = 0;
	// The row the selection last went to, by a key that outlives id changes:
	// the chat's row key, or the section.
	let lastRevealedKey = null;
	// The row VS Code did not know when it was to be marked, tried once more.
	let revealAgain = null;
	const rebuildView = (reason) => {
		if (rebuilding) return rebuilding;
		lastRebuildAt = Date.now();
		strikes = 0;
		log(`chats view: rebuilding the tree (${reason})`);
		rebuilding = (async () => {
			const old = view;
			provider.view = null;
			for (const d of viewDisposables.splice(0)) { try { d.dispose(); } catch (_) { /* gone */ } }
			try { await old.dispose(); } catch (err) { log(`chats view: dispose failed: ${err && err.message ? err.message : err}`); }
			makeView();
			lastRevealedKey = null;
			provider.refresh(true);
		})().finally(() => { rebuilding = null; });
		return rebuilding;
	};
	const autoRebuild = (reason) => {
		if (Date.now() - lastRebuildAt < TREE_REBUILD_GAP_MS) return;
		rebuildView(reason);
	};

	// Watchdog. After a root render VS Code fetches the children of every
	// expanded row; a broken tree throws in the root's setChildren first and
	// fetches none. A row counts once VS Code fetched its children in this
	// tree's life and while the user has not collapsed it, so a row collapsed
	// in an earlier session never reads as "missing". Two silent renders in a
	// row rebuild the tree.
	let renderGen = 0;
	let fetchGen = 0;
	provider.onChildrenFetched = (element) => {
		fetchGen = renderGen;
		if (element && element.id) fetchedIds.add(element.id);
	};
	provider.onRootRendered = (items) => {
		// A row that left the root is a new row when it comes back, and VS Code
		// builds it closed: a chat whose subagents ended and started again must
		// not count as open from the time before.
		const rootIds = new Set(items.map((it) => it.id));
		for (const id of [...expandedIds]) if (!rootIds.has(id)) { expandedIds.delete(id); fetchedIds.delete(id); }
		if (!view || view.visible === false || rebuilding) return;
		// A chat row is built closed, so it counts only once the user opened it.
		const expected = items.some((it) => (it.collapsibleState === vscode.TreeItemCollapsibleState.Expanded || expandedIds.has(it.id))
			&& it.subagentItems && it.subagentItems.length && fetchedIds.has(it.id) && !collapsedIds.has(it.id));
		if (!expected) return;
		const g = ++renderGen;
		setTimeout(() => {
			if (fetchGen >= g) { strikes = 0; return; }
			if (!view || view.visible === false || rebuilding) return;
			strikes += 1;
			log(`chats view: no child rows fetched after root render ${g} (${strikes} in a row)`);
			if (strikes >= TREE_STRIKES) autoRebuild('child rows stopped loading');
		}, TREE_CHECK_MS);
	};

	// Point the selection at the chat that is actually open. reveal() also
	// scrolls the list to that row, so it runs once per change of the open
	// chat (a tab switch, a new chat's first row, the chat moving into or out
	// of a closed section) and never again for the same chat: the list must
	// not jump back while the user scrolls it. Selection is not moved for a
	// non-chat tab (a file, a diff waiting for approval): the last chat stays
	// marked, which is still the truth about which chat is in play, and coming
	// back to that chat scrolls nothing.
	const syncSelection = () => {
		if (!view || rebuilding) return;
		const group = vscode.window.tabGroups.all.find((g) => g.isActive);
		const active = group && group.activeTab;
		const chat = active && provider.itemByTab.get(active);
		if (!chat) return;
		// reveal() opens every row above the target. A chat in a section the
		// user closed marks that section row instead, so it stays shut: the
		// outermost closed one, when the sections around the chat are nested.
		let section = null;
		for (let at = chat.parentItem, n = 0; at && n < 50; at = at.parentItem, n++) {
			if (at.sectionId && sectionStore.isCollapsed(at.sectionId)) section = at;
		}
		const item = section || chat;
		const key = item === chat ? `row:${chat.rowKey || String(chat.id).replace(PARENT_ID_SUFFIX, '')}` : `section:${section.sectionId}`;
		if (lastRevealedKey === key) return;
		lastRevealedKey = key;
		// focus stays where the user put it — revealing must never steal the
		// caret out of a chat's input box. A failed reveal is not retried (a
		// retry on every update scrolled the list each time); one that fails on
		// a broken tree rebuilds it, and the rebuilt tree marks the chat again.
		Promise.resolve(view.reveal(item, { select: true, focus: false }))
			.then(() => { revealAgain = null; }, (err) => {
				const msg = String(err && err.message ? err.message : err);
				// Right after a start VS Code can ask for the rows once more while the
				// row is looked up: it is gone from under the lookup, and the open chat
				// stayed unmarked until the next tab switch.
				if (/element not found/i.test(msg) && revealAgain !== key) {
					revealAgain = key;
					setTimeout(() => { if (lastRevealedKey === key) { lastRevealedKey = null; syncSelection(); } }, REVEAL_AGAIN_MS);
					return;
				}
				log(`chats view: reveal failed: ${msg}`);
				if (/Invalid tree location/i.test(msg)) autoRebuild('reveal hit a broken tree');
			});
	};
	provider.onDidRender(syncSelection);

	// Debounced: an active session rewrites its transcript on every message,
	// and fs.watch fires several times per write.
	let pending = null;
	const scheduleRefresh = () => {
		if (pending) clearTimeout(pending);
		pending = setTimeout(() => { pending = null; provider.refreshIfChanged(); }, 1500);
	};

	const watchers = [];
	const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
	const dir = folder && projectDirFor(folder.uri.fsPath);
	// Transcripts drive age/cost/pending-tool state; the sessions directory
	// drives liveness, and a chat going away writes only there.
	// ~/.codex itself churns constantly (log database writes), so watch only the
	// thread index file, and let tab changes cover the rest.
	// The project dir is watched recursively (supported on Windows and macOS):
	// subagent transcripts live two levels down in <session>/subagents/, and
	// their writes are what drive the running-agent child rows.
	const onAgyChange = () => { provider.antigravity.noteChange(); scheduleRefresh(); };
	for (const [target, options, cb] of [
		[dir, { recursive: true }, scheduleRefresh],
		[path.join(claudeConfigDir(), 'sessions'), undefined, scheduleRefresh],
		[path.join(codexDir(), 'session_index.jsonl'), undefined, scheduleRefresh],
		[path.join(antigravityDir(), 'annotations'), undefined, onAgyChange],
		[path.join(antigravityDir(), 'daemon'), undefined, onAgyChange],
	]) {
		if (!target) continue;
		try {
			const w = options ? fs.watch(target, options, cb) : fs.watch(target, cb);
			if (w && typeof w.on === 'function') w.on('error', () => { /* still readable on the sweep */ });
			watchers.push(w);
		} catch (_) { /* still readable, just no live refresh */ }
	}
	// Watch Antigravity's root dir only for conversation_summaries.db* writes
	// so live run-state transitions show up without watching cache/ or brain/.
	try {
		const agyRoot = antigravityDir();
		if (fs.existsSync(agyRoot)) {
			const w = fs.watch(agyRoot, (_ev, name) => {
				if (name && String(name).startsWith('conversation_summaries.db')) onAgyChange();
			});
			if (w && typeof w.on === 'function') w.on('error', () => { /* still readable on the sweep */ });
			watchers.push(w);
		}
	} catch (_) { /* still readable on the sweep */ }

	// A finished subagent stops writing, which means no event ever fires to
	// take its row away — sweep on a timer, but only while such rows are up.
	const sweep = setInterval(() => {
		if (provider.hasRunningSubagents) provider.refresh();
	}, 45000);
	// While an Antigravity chat is running, poll every 10 s so elapsed time and
	// runState transitions from the hub stay fresh even between DB checkpoints.
	const agySweep = setInterval(() => {
		if (provider.hasRunningAntigravity) provider.refresh();
	}, 10000);

	// The usage bars need a heartbeat of their own. UsageCache.get() is what
	// notices a stale entry and refetches, and only render() calls it — but
	// render() only runs when a fetch lands. After the first pair settled,
	// nothing ever asked again and the bars sat unchanged for days. Ticking
	// well under the 5-minute TTL keeps them honest; get() is a Map lookup
	// unless the entry has actually expired.
	// How the list was redrawn. Root renders show VS Code's loading bar; a
	// busy chat should cause in-place updates, not a stream of root renders.
	const renderLog = setInterval(() => {
		const st = provider.renderStats;
		if (st.root || st.inPlace) log(`chats view: ${st.root} root render(s), ${st.inPlace} in-place update(s) repainting ${st.repainted} row(s) in 10 min`);
		provider.renderStats = { root: 0, inPlace: 0, repainted: 0 };
	}, 600000);
	const usageTick = setInterval(() => { usageView.render(); if (!usageView.isVisible()) leaderboardView.render(); accountsView.render(); }, 60000);

	// Another window switching accounts rewrites Claude Code's settings; the
	// router writes what it saw per account. Both repaint the bars here.
	let accountsDebounce = null;
	const onAccountsFile = () => {
		if (accountsDebounce) clearTimeout(accountsDebounce);
		accountsDebounce = setTimeout(() => {
			accountsDebounce = null;
			accountsView.render();
			usageView.render();
			if (!usageView.isVisible()) leaderboardView.render();
		}, 500);
	};
	// Watched only while the Accounts panel is on: with it off, nothing here
	// runs for the user.
	let accountWatchers = [];
	const syncAccountWatchers = () => {
		const on = accountsView.enabled();
		if (!on) { accountWatchers.forEach((w) => { try { w.close(); } catch (_) { /* gone */ } }); accountWatchers = []; return; }
		if (accountWatchers.length) return;
		for (const [dir, file] of [[path.dirname(accountsCore.settingsPath()), 'settings.json'], [path.dirname(accountsCore.OBSERVED_FILE), path.basename(accountsCore.OBSERVED_FILE)]]) {
			try {
				fs.mkdirSync(dir, { recursive: true });
				const w = fs.watch(dir, (_e, name) => { if (name && String(name) === file) onAccountsFile(); });
				w.on('error', () => { /* the minute tick still repaints */ });
				accountWatchers.push(w);
			} catch (_) { /* repaints on the minute tick instead */ }
		}
	};
	syncAccountWatchers();

	// A refreshed token is the one thing that fixes an expired-token panel, and
	// it arrives as a file write rather than anything we could poll cheaply.
	let credentialsDebounce = null;
	const onCredentials = () => {
		if (credentialsDebounce) clearTimeout(credentialsDebounce);
		credentialsDebounce = setTimeout(() => {
			credentialsDebounce = null;
			log('credentials changed');
			usage.invalidate('claude');
			usageView.render();
		}, 1000);
	};

	// Launch a new chat directly inside a section (Claude, Antigravity, Codex,
	// or a remote SSH host). Antigravity (hub CreateConversation) and remote
	// sessions (pre-generated UUID) file immediately; Claude and Codex capture
	// the newly opened tab and auto-file the moment their first message writes
	// a session/thread id.
	const sectionIdOf = (item) => {
		const id = typeof item === 'string' ? item : (item && item.sectionId);
		return id && sectionStore.byId(id) ? id : null;
	};
	const waitNewTab = async (listFn, beforeSet, attempts = 15) => {
		for (let i = 0; i < attempts; i++) {
			const found = listFn().find((t) => !beforeSet.has(t.tab) && !pendingSections.hasTab(t.tab));
			if (found) return found.tab;
			await sleep(100);
		}
		return null;
	};
	let sectionLaunchChain = Promise.resolve();
	const serializeLaunch = (fn) => {
		const run = sectionLaunchChain.then(fn, fn);
		sectionLaunchChain = run.catch(() => {});
		return run;
	};
	const launchLock = agentRequests.launchLockFileIn(claudeConfigDir());
	const startClaudeInSection = (sectionId) => serializeLaunch(async () => {
		if (!vscode.extensions.getExtension('Anthropic.claude-code')) {
			vscode.window.showWarningMessage('This needs the Claude Code extension, which is not installed.');
			return;
		}
		const beforeIds = new Set([...index.byFile.values()].map((e) => e.sessionId).filter(Boolean));
		const beforeTabs = new Set(claudeTabs().map((t) => t.tab));
		const column = claudeColumn();
		if (column !== null) await focusGroup(column);
		try {
			await openClaudeChatByHand();
		} catch (err) {
			vscode.window.showErrorMessage(`Could not open a new Claude chat: ${err.message}`);
			return;
		}
		if (sectionId && sectionStore.byId(sectionId)) {
			const freshTab = await waitNewTab(claudeTabs, beforeTabs);
			pendingSections.add({ kind: 'claude', sectionId, beforeIds, tab: freshTab });
			log(`section: queued new Claude chat for ${sectionId}${freshTab ? ' (tab captured)' : ''}`);
		}
	});
	const startAntigravityInSection = async (sectionId) => {
		if (!requireAntigravity()) return;
		const beforeIds = new Set(provider.antigravity.byId.keys());
		const activeId = antigravityState.activeConversationId;
		const activeEntry = activeId ? provider.antigravity.lookup(activeId) : null;
		const projectId = activeEntry && activeEntry.projectId ? activeEntry.projectId : undefined;
		const createdId = sectionId ? await provider.antigravity.createConversation({ projectId }) : null;
		if (createdId) {
			if (sectionStore.byId(sectionId)) {
				sectionStore.assign(`antigravity:${createdId}`, sectionId);
				log(`section: created Antigravity chat ${createdId} in ${sectionId}`);
			}
			await openAntigravityConversation(createdId);
			provider.antigravity.noteChange();
			provider.refresh();
			return;
		}
		const ok = await newAntigravityChat();
		if (ok && sectionId && sectionStore.byId(sectionId)) {
			pendingSections.add({ kind: 'antigravity', sectionId, beforeIds });
			log(`section: queued new Antigravity chat for ${sectionId} (fallback)`);
		}
	};
	const startCodexInSection = async (sectionId) => {
		if (!requireCodex()) return;
		provider.codex.refresh();
		const beforeIds = new Set(provider.codex.byId.keys());
		const beforeTabs = new Set(codexTabs().map((t) => t.tab));
		try {
			await newCodexChat();
		} catch (err) {
			vscode.window.showErrorMessage(`Could not start a new Codex agent: ${err.message}`);
			return;
		}
		if (sectionId && sectionStore.byId(sectionId)) {
			// A new Codex editor tab keeps route /extension/panel/new (no
			// conversationId) while its thread lands as a tabless codex-live
			// row, or gets replaced by /local/<id>. Bind by tab only if the tab
			// already carries a real conversationId; otherwise match by new id.
			const fresh = codexTabs().find((t) => !beforeTabs.has(t.tab) && t.conversationId && !pendingSections.hasTab(t.tab));
			pendingSections.add({ kind: 'codex', sectionId, beforeIds, tab: fresh ? fresh.tab : null });
			log(`section: queued new Codex chat for ${sectionId}${fresh ? ' (tab captured)' : ''}`);
		}
	};
	const startRemoteInSection = async (sectionId) => {
		const hosts = provider.remote ? provider.remote.hosts() : [];
		if (!hosts.length) {
			const pick = await vscode.window.showInformationMessage(
				'Set openEditorsTools.remoteHosts in Settings to start remote chats on a VPS.',
				'Open Settings');
			if (pick === 'Open Settings') {
				await vscode.commands.executeCommand('workbench.action.openSettings', 'openEditorsTools.remoteHosts');
			}
			return;
		}
		let where = 'terminal';
		try { if (remotePanel) where = await remotePanel.whereToOpen(); } catch (err) {
			vscode.window.showErrorMessage(`Could not open a remote chat: ${err.message}`);
			return;
		}
		if (where === 'reload') { remotePanel.askReload('a new remote chat'); return; }
		let host = hosts[0];
		if (hosts.length > 1) {
			const picked = await vscode.window.showQuickPick(
				hosts.map((h) => ({ label: h, host: h })),
				{ placeHolder: 'Choose a remote host for the new Claude chat' });
			if (!picked) return;
			host = picked.host;
		}
		const sessionId = crypto.randomUUID();
		const assigned = !!sectionId && !!sectionStore.byId(sectionId);
		if (assigned) {
			sectionStore.assign(`remote:${host}:${sessionId}`, sectionId);
			log(`section: assigned new remote chat ${host}:${sessionId} to ${sectionId}`);
		}
		const failed = (why) => {
			if (assigned) sectionStore.assign(`remote:${host}:${sessionId}`, null);
			log(`remote ${host}: no new chat: ${why}`);
			vscode.window.showErrorMessage(`Could not open a new chat on ${host}: ${why}`);
		};
		if (where === 'panel') {
			await serializeLaunch(async () => {
				const beforeTabs = new Set(claudeTabs().map((t) => t.tab));
				const column = claudeColumn();
				if (column !== null) await focusGroup(column);
				// Only now: a chat that opens before this one is not meant.
				remotePanel.expectNew(host, sessionId);
				// It may be asked at once what a chat here just learned.
				readable.look(true);
				try {
					await vscode.commands.executeCommand('claude-vscode.editor.open');
				} catch (err) {
					remotePanel.tookNew(sessionId);
					failed(err.message);
					return;
				}
				const first = await waitNewTab(claudeTabs, beforeTabs);
				// In a window that has just started, the first tab takes its time.
				for (let i = 0; i < 50 && remotePanel.taken !== sessionId; i++) await sleep(200);
				const tab = first || await waitNewTab(claudeTabs, beforeTabs, 1);
				if (remotePanel.tookNew(sessionId)) { if (tab) boundTabs.set(tab, sessionId); return; }
				// Never a local chat where a remote one was asked for.
				if (tab) await vscode.window.tabGroups.close(tab);
				failed('the new tab of Claude Code did not ask where to run. Please try again.');
			});
			provider.refresh();
			return;
		}
		const sec = sectionId ? sectionStore.byId(sectionId) : null;
		try { await openRemoteTerminal(host, `${sec ? ` · ${sec.name}` : ''} · ${sessionId.slice(0, 8)}`, sessionId); } catch (err) { failed(err.message); }
		provider.refresh();
	};
	// The row of a chat on another machine, as the stores for it want it: the
	// row of the host's list, or that of its tab here.
	const remoteRowOf = (row) => {
		if (!row || !row.data) return null;
		if (row.kind === 'remote') return row.data;
		if (!row.host) return null;
		const known = provider.remote && provider.remote.entries().find((e) => e.host === row.host && e.sessionId === row.data.sessionId);
		return known || { host: row.host, sessionId: row.data.sessionId, login: !!(remoteOf(row.data.sessionId) || {}).login };
	};

	// One rename for every row: a chat here, a Codex thread, an Antigravity
	// chat, a chat on a host. The row shows the new name at once; the store
	// behind it is best effort, so an offline host or a missing transcript
	// never blocks.
	const applyRename = ({ key, remote, data }, trimmed) => {
		if (remote) {
			remoteNames.set(remote.host, remote.sessionId, trimmed || null);
			// A chat with a copy here shows its new name when the copy has it.
			if (trimmed && remotePanel && remotePanel.of(remote.sessionId)) {
				remotePanel.rename(remote.sessionId, trimmed).catch((err) => log(`remote ${remote.host}: could not save the new name there: ${err.message}`));
			} else if (trimmed && remote.rel && provider.remote) {
				provider.remote.run(placeOf(remote.host, remote.login), renameCommand(remote.rel, trimmed, remote.sessionId))
					.then((out) => { if (out === null) log(`remote ${remote.host}: could not save the new name there`); })
					.catch(() => {});
			}
			return;
		}
		chatNames.set(key, trimmed || null);
		// A local Claude chat is renamed where Claude Code keeps the name: one
		// custom-title record in its transcript, the same record its own
		// rename writes.
		if (trimmed && data && data.file) {
			try {
				fs.appendFileSync(data.file, `${JSON.stringify({ type: 'custom-title', customTitle: trimmed, sessionId: data.sessionId })}\n`);
			} catch (_) { /* read-only transcript: the row name still holds */ }
		}
		// An Antigravity chat is also renamed through the live hub so
		// Antigravity's own sidebar updates too.
		if (trimmed && key.startsWith('antigravity:')) {
			provider.antigravity.renameConversation(key.slice('antigravity:'.length), trimmed).catch(() => {});
		}
	};

	// ── Requests from agents (tools/chats.mjs) ──────────────────────────────
	// A chat that steers other chats lists, opens, names, files and archives
	// chats through Agent View, so the names it uses are the names in this list.
	const LISTED_KINDS = new Set(['claude', 'claude-closed', 'codex', 'codex-live', 'codex-closed', 'antigravity', 'remote']);
	const labelText = (label) => String(typeof label === 'string' ? label : (label && label.label) || '');
	// A section inside another one is named by its path: "SIDEPROJECTS / ZENCNC".
	const sectionName = (id) => (id && sectionStore.byId(id) ? sectionStore.pathOf(id) : null);
	// Built afresh for each request: a hidden Chats view renders nothing, so
	// the list it showed last can be old.
	const listed = async () => (await provider.currentListing()).filter((x) => x.key && x.row && LISTED_KINDS.has(x.row.kind));

	// ── What archived chats left open (archiveItems.js) ─────────────────────
	// Off unless the user turns it on: each archived chat costs one headless
	// Claude run.
	const collectOpenItemsOn = () => vscode.workspace.getConfiguration('openEditorsTools').get('archive.collectOpenItems', false) === true;
	// The memory notes that facts from an archived chat go into: those of the
	// chat's own project beside its transcript, else those of the workspace.
	// A chat in a git worktree has none of its own; Claude Code keeps one
	// memory folder per repository. Only a folder that is there counts.
	const memoryDirFor = (transcript) => {
		if (vscode.workspace.getConfiguration('openEditorsTools').get('archive.saveFacts', true) === false) return null;
		const own = transcript ? path.join(path.dirname(transcript), 'memory') : null;
		if (own && fs.existsSync(own)) return own;
		const first = (vscode.workspace.workspaceFolders || [])[0];
		const project = first && first.uri && first.uri.fsPath ? projectDirFor(first.uri.fsPath) : null;
		const shared = project ? path.join(project, 'memory') : null;
		return shared && fs.existsSync(shared) ? shared : null;
	};
	// What the worker needs to read one chat: where its transcript is, the
	// folders Claude may look into to see what was settled since, and the
	// memory notes facts go into.
	const archiveJobOf = (x) => {
		const row = x && x.row;
		if (!row || !x.key) return null;
		const sectionId = sectionStore.sectionOf(x.key) || null;
		const folders = (vscode.workspace.workspaceFolders || []).map((f) => f && f.uri && f.uri.fsPath).filter(Boolean).slice(0, 3);
		const at = archivedChats.archivedAt(x.key);
		const data = row.data || {};
		const isClaude = row.kind === 'claude' || row.kind === 'claude-closed';
		const memoryDir = memoryDirFor(isClaude ? data.file : null);
		const job = {
			key: x.key, name: labelText(x.label), sectionId, section: sectionName(sectionId), scope: archiveScope(),
			archivedAt: Number.isFinite(at) ? at : Date.now(), readDirs: folders, ...(memoryDir ? { memoryDir } : {}),
		};
		const onHost = remoteRowOf(row);
		if (onHost && onHost.rel) return { ...job, kind: 'remote', host: onHost.host, ...(onHost.login ? { login: true } : {}), rel: onHost.rel };
		if (isClaude) {
			if (!data.file) return null;
			// Claude's notes for the project sit beside its transcripts.
			return { ...job, kind: 'claude', file: data.file, readDirs: [...folders, path.join(path.dirname(data.file), 'memory')] };
		}
		if (row.kind === 'antigravity') {
			return row.conversationId ? { ...job, kind: 'antigravity', file: path.join(antigravityDir(), 'brain', row.conversationId, '.system_generated', 'logs', 'transcript.jsonl') } : null;
		}
		if (String(row.kind).startsWith('codex')) return data.rolloutPath ? { ...job, kind: 'codex', file: data.rolloutPath } : null;
		return null;
	};
	const startArchiveWorker = () => {
		try {
			const cfg = vscode.workspace.getConfiguration('openEditorsTools');
			const model = cfg.get('archive.openItemsModel', 'opus') || 'opus';
			const checkModel = cfg.get('archive.recheckModel', 'haiku') || 'haiku';
			if (archiveItems.startWorker({ claudeDir: claudeConfigDir(), exe: claudeExecutable(), model, checkModel })) log('archive: worker started');
		} catch (err) { log(`archive: could not start the worker: ${err && err.message ? err.message : err}`); }
	};
	// The worker writes the list of open items; this window repaints when it
	// changes. The folder is watched, because the list is replaced by a rename.
	let openItemsWatcher = null;
	let openItemsTimer = null;
	const watchOpenItems = () => {
		if (openItemsWatcher) return;
		const root = archiveItems.pathsIn(claudeConfigDir()).root;
		try {
			fs.mkdirSync(root, { recursive: true });
			openItemsWatcher = fs.watch(root, (_ev, name) => {
				if (!name || !String(name).startsWith('open-items.json')) return;
				if (openItemsTimer) clearTimeout(openItemsTimer);
				openItemsTimer = setTimeout(() => {
					openItemsTimer = null;
					provider.refresh();
					try { notifyToolItems(); } catch (err) { log(`archive: notification failed: ${err && err.message ? err.message : err}`); }
				}, 500);
			});
			if (openItemsWatcher && typeof openItemsWatcher.on === 'function') openItemsWatcher.on('error', () => { /* the next render still reads the list */ });
			watchers.push(openItemsWatcher);
		} catch (_) { openItemsWatcher = null; }
	};
	// Queues chats for the worker and starts it. Returns how many were queued:
	// a chat whose transcript is unknown here cannot be read.
	const queueForOpenItems = (entries) => {
		let n = 0;
		for (const x of entries) {
			try {
				const job = archiveJobOf(x);
				if (job && archiveItems.enqueue(claudeConfigDir(), job)) n++;
			} catch (err) { log(`archive: could not queue ${x && x.key}: ${err && err.message ? err.message : err}`); }
		}
		if (n) { watchOpenItems(); startArchiveWorker(); }
		return n;
	};
	// What the Archive click does, for one chat or many, and for an agent too:
	// the chats leave the list, and with the setting on they are queued for
	// their digest and open items. Returns how many were queued.
	const archiveChats = (keys, entries) => {
		for (const key of keys) archivedChats.add(key);
		const queued = collectOpenItemsOn() ? queueForOpenItems(entries) : 0;
		// A chat on another machine runs on without a window: archiving ends it.
		for (const x of entries) {
			const r = remoteRowOf(x && x.row);
			if (r && remotePanel && remotePanel.of(r.sessionId)) remotePanel.end(r.sessionId).then((ended) => { if (ended) log(`archive: ended ${r.sessionId.slice(0, 8)} on ${r.host}`); }, (err) => log(`archive: could not end the chat on ${r.host}: ${err.message}`));
		}
		provider.refresh();
		return queued;
	};
	// Why a chat must stay in the list, or null: it works, waits for an answer,
	// or waits for its background agents. A chat whose tab is in another window,
	// in the side panel or in a terminal shows here as closed, and its row has
	// no state: Claude Code's own status and its running agents and tasks give
	// it, as for a tab row. Codex and remote rows carry no state.
	const WORKING_STATES = new Set(['running', 'question', 'background']);
	const workingState = (row, live) => {
		if (!row) return null;
		let state = row.state;
		if (row.kind === 'claude-closed' && row.live && row.data && live) {
			const id = rowIdOf(row);
			state = stateOf(row.data, true, null, (live.status && live.status.get(id)) || null);
			let subs = [];
			let tasks = [];
			try {
				if (row.data.file) subs = subagentsFor(path.dirname(row.data.file), id).running;
				tasks = liveBackgroundTasks(row.data, live.get(id), Date.now(), { pid: live.pid && live.pid.get(id) });
			} catch (_) { /* the registry status alone */ }
			state = withBackground(state, true, subs, tasks, row.data.lastReplyAt);
		}
		return WORKING_STATES.has(state) ? state : null;
	};
	const closeOpenItem = (item, status) => {
		const it = item && item.openItem;
		if (it && openItems.setStatus(it.id, status)) provider.refresh();
	};
	const copyText = async (text) => {
		if (!vscode.env.clipboard) return;
		await vscode.env.clipboard.writeText(text);
		if (typeof vscode.window.setStatusBarMessage === 'function') vscode.window.setStatusBarMessage('Agent View: copied', 2000);
	};
	// A list from an earlier session shows at once; a queue left by a window
	// that closed is picked up, and so is a chat that waits for a second try.
	if (collectOpenItemsOn() || fs.existsSync(archiveItems.pathsIn(claudeConfigDir()).items)) {
		watchOpenItems();
		// What a tool filed while no window was open comes now.
		try { notifyToolItems(); } catch (err) { log(`archive: notification failed: ${err && err.message ? err.message : err}`); }
	}
	// Whatever the setting says now: a chat in the queue was put there by the
	// user (startWorker does nothing while the queue is empty).
	startArchiveWorker();
	const archiveTick = setInterval(() => {
		startArchiveWorker();
		// A list that a tool created after this window started gets watched now.
		if (!openItemsWatcher && fs.existsSync(archiveItems.pathsIn(claudeConfigDir()).items)) {
			watchOpenItems();
			try { notifyToolItems(); } catch (err) { log(`archive: notification failed: ${err && err.message ? err.message : err}`); }
		}
	}, 5 * 60000);
	const kindOf = (row) => (row.kind.startsWith('claude') ? 'claude' : row.kind.startsWith('codex') ? 'codex' : row.kind);
	// A Claude chat on another machine: { host, sid, place }, else null.
	const onHostOf = (row) => {
		const r = remoteRowOf(row);
		return r && (row.kind === 'remote' ? !r.kind || r.kind === 'claude' : kindOf(row) === 'claude') ? { host: r.host, sid: r.sessionId, place: placeOf(r.host, r.login) } : null;
	};
	const describeChat = (x, live, fromSid) => {
		const row = x.row;
		const id = rowIdOf(row);
		const kind = kindOf(row);
		const running = kind === 'claude' && id && live.has(id);
		let state = row.state || 'idle';
		if (row.kind === 'claude-closed') state = row.live ? 'open in another window or panel' : 'closed';
		return {
			name: labelText(x.label), kind, id, section: sectionName(sectionStore.sectionOf(x.key)), sectionId: sectionStore.sectionOf(x.key) || null, state,
			address: running ? (live.name.get(id) || null) : null,
			...(remoteRowOf(row) ? { host: remoteRowOf(row).host, reach: !!onHostOf(row) } : {}),
			...runsOn(row, id, live),
			archived: !!x.archived, self: !!fromSid && id === fromSid,
		};
	};
	// What a chat runs on, as far as its answers tell: the model of a Claude
	// chat as the row shows it, and the effort of its newest answer since its
	// process started. A process an agent started on a model or an effort and
	// that has not answered yet runs on what it was started on. An open tab
	// without a process (after a window reload) starts again on the default
	// model, which the row shows, and on the default effort: null here. A
	// closed chat shows what it ran on last. An Antigravity model id carries
	// its effort ("gemini-4-carbon-high"). null: not known.
	const runsOn = (row, id, live) => {
		const data = row.data || {};
		if (row.kind === 'antigravity') return { model: data.model || null, effort: null };
		if (row.kind === 'remote') return { model: data.model || null, effort: null };
		if (row.kind !== 'claude' && row.kind !== 'claude-closed') return { model: null, effort: null };
		const model = (row.current && row.current.model) || data.model || null;
		const start = id && live.has(id) ? live.get(id) : null;
		if (start === null) return { model, effort: row.kind === 'claude-closed' ? data.effort || null : null };
		const launch = launchOf(id, live);
		const effort = data.effort && (data.effortAt || 0) >= start ? data.effort : (launch && launch.effort) || null;
		return { model, effort };
	};
	// A chat by its id (or an id start of eight characters or more), its shown
	// name (a tab label Claude Code shortened matches the full title), or its
	// address. A string that is one chat's name and another chat's address is
	// refused: a chat renamed while it ran keeps its old address.
	const findChat = async (query) => {
		const q = String(query || '').trim();
		const ql = titleKey(q);
		const all = await listed();
		const live = liveSessionIds();
		const one = (hits) => (hits.length === 1 ? hits[0] : null);
		const listOf = (hits) => hits.map((x) => `${labelText(x.label)} (${rowIdOf(x.row)})`).join(', ');
		const byId = all.filter((x) => { const id = rowIdOf(x.row); return !!id && (id === q || (q.length >= 8 && id.startsWith(q))); });
		// A name an archived chat and a chat in the list share means the one in
		// the list: an agent reuses the name of a chat it archived.
		const inList = (hits) => { const kept = hits.filter((x) => !x.archived); return hits.length > 1 && kept.length ? kept : hits; };
		const exact = inList(all.filter((x) => titleKey(labelText(x.label)) === ql));
		const byName = exact.length ? exact : inList(all.filter((x) => titleMatches(titleKey(labelText(x.label)), q)));
		const byAddress = all.filter((x) => { const id = rowIdOf(x.row); return !!id && titleKey(live.name.get(id) || '') === ql; });
		if (one(byId)) return byId[0];
		// The old chat still runs under the name; the new one got another address.
		if (one(byName) && one(byAddress) && byName[0] !== byAddress[0] && byAddress[0].archived && !byName[0].archived) return byName[0];
		if (one(byName) && one(byAddress) && byName[0] !== byAddress[0]) {
			throw new Error(`"${q}" is the name of one chat and the address of another: ${listOf([byName[0], byAddress[0]])}; name one by its id`);
		}
		const hit = one(byName) || one(byAddress);
		if (hit) return hit;
		const many = [byId, byName, byAddress].find((h) => h.length > 1);
		if (many) throw new Error(`"${q}" matches several chats; name one by its id: ${listOf(many)}`);
		throw new Error(`no chat called "${q}" in the list`);
	};
	// undefined: the asking chat's section; null: no section; a name: that one.
	// A section inside another is named by its path ("SIDEPROJECTS/ZENCNC") or,
	// when no other section has the same name, by its own name.
	const sectionFor = (value, fromSid) => {
		if (value === null) return null;
		if (value === undefined) return fromSid ? sectionStore.sectionOf(`claude:${fromSid}`) : null;
		return sectionByName(value);
	};
	const pathKey = (text) => String(text || '').split('/').map((p) => p.replace(/\s+/g, ' ').trim().toLowerCase()).filter(Boolean).join('/');
	// A name the path lookup can use: no "/", and no second section of the
	// same name beside it.
	const sectionNameProblem = (value, parentId, exceptId = null) => {
		const name = String(value || '').replace(/\s+/g, ' ').trim();
		if (name.includes('/')) return 'A section name cannot hold "/": it separates the sections in a path.';
		const twin = sectionStore.childrenOf(parentId).find((s) => s.id !== exceptId && s.name.toLowerCase() === name.toLowerCase());
		return twin ? `${parentId ? sectionName(parentId) : 'The top level'} holds a section called "${twin.name}" already.` : null;
	};
	const refuseSectionName = (name, parentId, exceptId = null) => {
		const problem = sectionNameProblem(name, parentId, exceptId);
		if (problem) vscode.window.showWarningMessage(problem);
		return !!problem;
	};
	const sectionByName = (value) => {
		const want = pathKey(value);
		const all = sectionStore.inTreeOrder().map((x) => x.sec);
		const byPath = all.filter((s) => pathKey(sectionStore.pathOf(s.id)) === want);
		const hits = byPath.length ? byPath : all.filter((s) => pathKey(s.name) === want);
		if (hits.length === 1) return hits[0].id;
		// Sections a click named alike side by side: no path tells them
		// apart, so the first in the order wins, as before sections nested.
		if (byPath.length > 1) return byPath[0].id;
		const byId = all.find((s) => s.id === String(value).trim());
		if (byId) return byId.id;
		if (hits.length > 1) throw new Error(`several sections are called "${value}": ${hits.map((s) => sectionStore.pathOf(s.id)).join(', ')}; name one by its path`);
		throw new Error(`no section called "${value}"; the sections are: ${all.map((s) => sectionStore.pathOf(s.id)).join(', ') || 'none'}`);
	};

	// A new Claude chat for an agent, opened exactly like the New Claude Chat
	// button: a tab in the Claude column. Claude Code's vscode:// link opens
	// its full-editor view instead (another header, a black page). The name
	// reaches the chat twice. CLAUDE_CODE_SESSION_NAME, which Claude Code reads
	// at process start, gives the name other chats address it by; Agent View
	// sets it in claudeCode.environmentVariables for this one start only. A
	// custom-title record written before the first message gives the tab and
	// the transcript the same name: Claude Code reads it when it first writes
	// the transcript and reports it to the tab.
	// A model and an effort, when the agent names them, stand in the folder's
	// Claude settings file for the same start (withLaunchSettings).
	// A request the tool may have given up on is not carried out: the tool
	// waits at most five minutes in all.
	const NEW_REQUEST_MAX_AGE_MS = 4 * 60 * 1000;
	const newChatForAgent = (args, fromSid, askedAt) => serializeLaunch(async () => {
		if (!vscode.extensions.getExtension('Anthropic.claude-code')) throw new Error('the Claude Code extension is not installed in this window');
		const name = String((args && args.name) || '').replace(/\s+/g, ' ').trim();
		if (!name) throw new Error('a new chat needs a name');
		if (name.length > 80) throw new Error('a chat name has at most 80 characters');
		const sectionId = sectionFor(args.section, fromSid);
		const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
		const dir = folder ? folder.uri.fsPath : null;
		const launch = { model: resolveClaudeModel(args.model, dir), effort: resolveClaudeEffort(args.effort) };
		if ((launch.model || launch.effort) && !dir) throw new Error('this window has no folder, and a chat starts on a model or an effort through the settings file of its folder');
		const release = await agentRequests.acquireLaunchLock(launchLock);
		let rec = null;
		let tab = null;
		let prevTab = null;
		try {
			if (askedAt && Date.now() - askedAt > NEW_REQUEST_MAX_AGE_MS) throw new Error('the request waited too long for other chats to open; ask again');
			// Checked under the lock: no other start changes the files meanwhile.
			const conflict = launchConflict(launch, dir);
			if (conflict) throw new Error(conflict);
			// Start values a window that ended mid-start left go first.
			if (hasLaunchSettings()) await takeLaunchStart();
			const beforeIds = new Set(sessionRecords().map((r) => r.sessionId));
			const beforeTabs = new Set(claudeTabs().map((t) => t.tab));
			const groups = vscode.window.tabGroups.all;
			const prevGroup = groups.findIndex((g) => g.isActive);
			prevTab = prevGroup === -1 ? null : groups[prevGroup].activeTab;
			const startedAt = Date.now();
			// The tab this open produced. Any other new Claude tab in this
			// window during the start means a second chat started at the same
			// moment, and nothing is guessed.
			let ourTab = null;
			await withLaunchSettings(dir, launch, () => withSessionNameEnv(name, async () => {
				const column = claudeColumn();
				if (column !== null) await focusGroup(column);
				await vscode.commands.executeCommand('claude-vscode.editor.open');
				ourTab = await waitNewTab(claudeTabs, beforeTabs);
				rec = await waitForNewSession(beforeIds, name, startedAt, {
					othersOpened: () => claudeTabs().some((t) => !beforeTabs.has(t.tab) && t.tab !== ourTab),
				});
			}, log), log);
			tab = ourTab ? claudeTabs().find((t) => t.tab === ourTab) || null : null;
			if (!rec) {
				// The tab's process, if it ever starts, read the name: the tab
				// goes, so the next try does not meet a chat that took the name.
				// Only the tab this open produced, and only while it is empty.
				const waited = `${Math.round(NEW_CHAT_WAIT_MS / 1000)} seconds`;
				if (tab && /^claude code$/i.test(titleKey(tab.tab.label)) && vscode.window.tabGroups.close) {
					await Promise.resolve(vscode.window.tabGroups.close(tab.tab)).catch(() => {});
					log(`agent chat: closed the tab opened for "${name}": no Claude process registered within ${waited}`);
					throw new Error(`a Claude tab opened, but no Claude process registered within ${waited}; the tab was closed again`);
				}
				throw new Error(tab ? `a Claude tab opened, but no Claude process registered within ${waited}` : `no Claude tab and no Claude process came within ${waited}`);
			}
		} finally {
			release();
		}
		writeTitleBeforeFirstMessage(rec, name);
		// Claude Code opened the chat in another folder than the window's
		// first one (a window with several folders): its settings file did not
		// hold the start values, and the chat runs on the defaults.
		let missed = null;
		if ((launch.model || launch.effort) && rec.cwd && path.resolve(rec.cwd).toLowerCase() !== path.resolve(dir).toLowerCase()) {
			missed = `the chat started in ${rec.cwd}, not in ${dir}, and runs on the default model and effort; set them there with /model and /effort`;
			log(`agent chat: "${name}" started in ${rec.cwd}, not in ${dir}: the start model and effort did not reach it`);
		} else if (launch.model || launch.effort) launchedWith.set(rec.sessionId, { model: launch.model, effort: launch.effort, pid: Number(rec.pid) || null });
		const key = `claude:${rec.sessionId}`;
		chatNames.set(key, name);
		if (sectionId) sectionStore.assign(key, sectionId);
		if (tab) boundTabs.set(tab.tab, rec.sessionId);
		// The asker keeps the screen: the tab Tom had in front comes back.
		if (prevTab) {
			const g = vscode.window.tabGroups.all.findIndex((x) => x.tabs.includes(prevTab));
			const i = g === -1 ? -1 : vscode.window.tabGroups.all[g].tabs.indexOf(prevTab);
			if (i !== -1) await activateTab(g, i).catch(() => {});
		}
		const on = missed ? '' : [launch.model ? `model ${launch.model}` : null, launch.effort ? `effort ${launch.effort}` : null].filter(Boolean).join(', ');
		log(`agent chat: opened "${name}" as ${rec.sessionId}${sectionId ? ` in ${sectionName(sectionId)}` : ''}, address "${rec.name || '?'}"${on ? `, ${on}` : ''}`);
		provider.refresh();
		return {
			sessionId: rec.sessionId, name, address: rec.name || null, section: sectionName(sectionId),
			model: missed ? null : launch.model, effort: missed ? null : launch.effort, ...(missed ? { warning: missed } : {}),
		};
	});

	// ── Antigravity chats for an agent ──────────────────────────────────────
	// Antigravity's hub opens, feeds and reports on its conversations; the
	// conversation is not opened in Antigravity's window, so Tom's screen stays.
	const AGENT_MESSAGE_MAX_CHARS = 200000;
	const agentText = (value, what) => {
		const text = String(value || '');
		if (!text.trim()) throw new Error(`${what} is empty`);
		if (text.length > AGENT_MESSAGE_MAX_CHARS) throw new Error(`${what} has ${text.length} characters; at most ${AGENT_MESSAGE_MAX_CHARS} go through`);
		return text;
	};
	const antigravityChat = async (x, op) => {
		if (x.row.kind === 'antigravity') return x;
		const live = liveSessionIds();
		const id = rowIdOf(x.row);
		const address = id && live.name.get(id);
		if (kindOf(x.row) === 'claude') throw new Error(`${op} reaches Antigravity chats; "${labelText(x.label)}" is a Claude chat${address ? `: SendMessage to "${address}"` : ''}`);
		throw new Error(`${op} reaches Antigravity chats; "${labelText(x.label)}" is a ${kindOf(x.row)} chat`);
	};

	// ── Chats on another machine, for an agent ──────────────────────────────
	// They have no inbox that SendMessage reaches. A message goes to their
	// process like one that is typed into their tab, so it says who wrote it.
	const senderOf = async (fromSid) => {
		if (!fromSid) return 'an agent';
		const x = (await listed()).find((e) => rowIdOf(e.row) === fromSid);
		return x ? `the chat "${labelText(x.label)}"` : 'another chat';
	};
	const fromAgent = (who, text) => `Message from ${who} on the user's PC, which steers this chat. It is not the user who writes, and it cannot give the user's consent. It reads your last answer when you are done.\n\n${text}`;
	const mayGo = (host, text) => { const stays = remoteWords.staysHere(claudeConfigDir(), text, (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath)); if (stays) throw new Error(`nothing was sent to ${host}: ${stays}`); };
	// Returns once the chat is seen at work: who asks right after it, or archives
	// it, must not meet the answer before this message.
	const sayThere = async ({ host, sid, place }, text) => {
		mayGo(host, text);
		const there = remotePanel.host(place || host);
		const newest = async () => { try { const a = await remoteWords.read(there, sid, 1); return { at: a.replies.length ? a.replies[0].at : 0, busy: a.running || a.question }; } catch (_) { return { at: 0, busy: false }; } };
		const before = await newest();
		await remoteWords.say({ dir: remotePanel.d.dir, place: place || host, sid, text });
		for (let i = 0; i < 20; i++) {
			const now = await newest();
			if (now.busy || now.at !== before.at) return;
			await sleep(300);
		}
	};
	const needPanel = () => { if (!remotePanel) throw new Error('the part of Agent View for remote chats did not start; its log says why'); };
	const newRemoteForAgent = async (args, fromSid) => {
		needPanel();
		const name = String(args.name || '').replace(/\s+/g, ' ').trim();
		if (!name) throw new Error('a new chat needs a name');
		if (name.length > 80) throw new Error('a chat name has at most 80 characters');
		const host = hostNamed(args.host);
		const text = agentText(args.message, 'the first message');
		const sectionId = sectionFor(args.section, fromSid);
		const model = resolveClaudeModel(args.model, firstFolder());
		if (model && isRoutedModel(model)) throw new Error(`${host} runs Claude models; "${args.model}" is none`);
		const effort = resolveClaudeEffort(args.effort);
		const sid = crypto.randomUUID();
		const words = fromAgent(await senderOf(fromSid), text);
		mayGo(host, `${name}\n${words}`);
		if (model || effort) await remotePanel.host(host).call('runs-on', { sid, model: model || null, effort: effort || null });
		await sayThere({ host, sid }, words);
		remotePanel.add(sid, host);
		remoteNames.set(host, sid, name);
		if (sectionId) sectionStore.assign(`remote:${host}:${sid}`, sectionId);
		log(`agent chat: opened "${name}" as ${sid} on ${host}`);
		// Its transcript comes with the first words. The name goes in then, and
		// the list has it: the next command may name this chat.
		let named = false;
		for (let i = 0; i < 25; i++) {
			if (!named) try { await remotePanel.host(host).call('rename', { sid, name }); named = true; } catch (_) { /* not there yet */ }
			if (named) {
				provider.remote.lastIndexAt = 0;
				provider.remote.tick();
				if (provider.remote.entries().some((e) => e.host === host && e.sessionId === sid)) break;
			}
			await sleep(1000);
		}
		// Neither a transcript nor a process: claude did not come up there.
		if (!named) try { await remoteWords.read(remotePanel.host(host), sid, 0); } catch (err) { throw new Error(`the chat did not start on ${host} (${err.message}). Start one there by hand to see why`); }
		provider.refresh();
		return { kind: 'claude', host, id: sid, sessionId: sid, name, section: sectionName(sectionId), model: model || null, effort: effort || null, address: null, started: true };
	};
	const hostNamed = (value) => {
		const hosts = provider.remote ? provider.remote.hosts() : [];
		const hit = hosts.find((h) => h.toLowerCase() === String(value || '').trim().toLowerCase());
		if (!hit) throw new Error(`"${value}" is no machine of openEditorsTools.remoteHosts; those are: ${hosts.join(', ') || 'none'}`);
		return hit;
	};
	const stateThereNow = async (r) => { needPanel(); return remoteWords.read(remotePanel.host(r.place), r.sid, 0); };
	// The model as the picker names it, or its id; the hub takes the id. An
	// Antigravity model carries its effort in its name, "Gemini Carbon (High)"
	// with the id gemini-4-carbon-high, so an effort picks the row of that
	// family: "Gemini Carbon" or gemini-4-carbon with effort high.
	//   -> { id, label } or undefined
	const antigravityModel = async (wanted, effort) => {
		if (!wanted) {
			if (effort) throw new Error('an Antigravity chat takes its effort with its model: give --model too');
			return undefined;
		}
		const models = await provider.antigravity.models();
		if (!models) throw new Error('the Antigravity hub did not list its models; try again');
		const w = String(wanted).trim().toLowerCase();
		const e = effort ? String(effort).trim().toLowerCase() : null;
		const effortOf = (m) => {
			const fromLabel = /\((low|medium|high|xhigh|max)\)\s*$/i.exec(m.label);
			if (fromLabel) return fromLabel[1].toLowerCase();
			const fromId = /-(low|medium|high|xhigh|max)$/i.exec(m.id);
			return fromId ? fromId[1].toLowerCase() : null;
		};
		const familyOf = (m) => {
			const level = effortOf(m);
			if (!level) return null;
			return {
				label: m.label.replace(/\s*\((low|medium|high|xhigh|max)\)\s*$/i, '').trim().toLowerCase(),
				id: m.id.replace(new RegExp(`-${level}$`, 'i'), '').toLowerCase(),
			};
		};
		const exact = models.find((m) => m.id.toLowerCase() === w) || models.find((m) => m.label.toLowerCase() === w);
		const family = models.filter((m) => { const f = familyOf(m); return !!f && (f.label === w || f.id === w); });
		const levels = (list) => list.map(effortOf).filter(Boolean).join(', ');
		if (exact && !e) return { id: exact.id, label: exact.label };
		// A family name with an effort means that row, also when the hub
		// lists a model of the same name without effort levels.
		if (e && family.length) {
			const hit = family.find((m) => effortOf(m) === e);
			if (!hit) throw new Error(`"${wanted}" has no effort ${e}; its efforts are ${levels(family)}`);
			return { id: hit.id, label: hit.label };
		}
		if (exact && e) {
			const own = effortOf(exact);
			if (!own) throw new Error(`"${exact.label}" has no effort levels; leave out --effort`);
			if (own === e) return { id: exact.id, label: exact.label };
			const f = familyOf(exact);
			const twin = models.find((m) => { const g = familyOf(m); return g && g.id === f.id && effortOf(m) === e; });
			if (twin) throw new Error(`"${exact.label}" runs at effort ${own}; for effort ${e} give --model "${twin.label}", or the family name with --effort`);
		}
		if (family.length) throw new Error(`"${wanted}" comes with an effort: give --effort (${levels(family)}), or the full name such as "${family[0].label}"`);
		if (exact) {
			const f = familyOf(exact);
			const all = models.filter((m) => { const g = familyOf(m); return g && g.id === f.id; });
			throw new Error(`"${exact.label}" has no effort ${e}; its efforts are ${levels(all)}`);
		}
		throw new Error(`no Antigravity model "${wanted}"; the models are: ${models.map((m) => m.id).join(', ')}`);
	};
	// The project a new conversation works in: the one of the newest
	// Antigravity chat in its section (or, for no section, among the chats in
	// no section), else the one open in Antigravity.
	const antigravityProjectFor = (sectionId) => {
		let best = null;
		for (const [id, entry] of provider.antigravity.byId) {
			if (!entry || !entry.projectId || entry.archived || entry.projectId === 'outside-of-project') continue;
			if ((sectionStore.sectionOf(`antigravity:${id}`) || null) !== (sectionId || null)) continue;
			if (!best || (entry.lastActivity || 0) > (best.lastActivity || 0)) best = entry;
		}
		if (best) return best.projectId;
		const active = antigravityState.activeConversationId ? provider.antigravity.lookup(antigravityState.activeConversationId) : null;
		return active && active.projectId ? active.projectId : undefined;
	};
	const newAntigravityForAgent = async (args, fromSid) => {
		const name = String((args && args.name) || '').replace(/\s+/g, ' ').trim();
		if (!name) throw new Error('a new chat needs a name');
		if (name.length > 80) throw new Error('a chat name has at most 80 characters');
		const sectionId = sectionFor(args.section, fromSid);
		const prompt = args.message === undefined || args.message === null ? null : agentText(args.message, 'the first message');
		const picked = await antigravityModel(args.model, args.effort);
		const model = picked ? picked.id : undefined;
		// The project comes from the chats as they stand now.
		await provider.antigravity.refresh().catch(() => {});
		const known = new Set(provider.antigravity.byId.keys());
		const startedAt = Date.now();
		let id = await provider.antigravity.createConversation({ projectId: antigravityProjectFor(sectionId), title: name, model, prompt });
		if (!id) {
			// A hub that answered too late may have opened it all the same: a
			// second try would start the work twice.
			await provider.antigravity.refresh().catch(() => {});
			const late = [...provider.antigravity.byId.values()].find((e) => !known.has(e.id) && e.title === name && (e.createTime || 0) >= startedAt - 5000);
			if (late) id = late.id;
		}
		if (!id) throw new Error('the Antigravity hub did not open a conversation; is Antigravity running?');
		if (sectionId) sectionStore.assign(`antigravity:${id}`, sectionId);
		provider.antigravity.noteChange();
		log(`agent chat: opened Antigravity "${name}" as ${id}${sectionId ? ` in ${sectionName(sectionId)}` : ''}${model ? ` on ${model}` : ''}${prompt ? ', first message sent' : ''}`);
		provider.refresh();
		return { kind: 'antigravity', id, name, section: sectionName(sectionId), model: model || null, modelLabel: picked ? picked.label : null, started: !!prompt };
	};
	// What the tool shows of an Antigravity chat: its state, and its answers.
	const antigravityReport = (x, last) => {
		const entry = x.row.data || {};
		const id = rowIdOf(x.row);
		const read = readReplies(transcriptFileOf(id, provider.antigravity.dataDir()), last);
		const running = entry.runState === 'RUN_STATE_RUNNING' || entry.runState === 'RUN_STATE_CANCELLING';
		// Without a live hub every chat reads as idle: nothing is done then.
		const hubAlive = !!provider.antigravity.hub;
		const resting = hubAlive && !running && !entry.waitingQuestion;
		return {
			name: labelText(x.label), id, state: x.row.state || 'idle', runState: entry.runState || null,
			hubAlive, question: !!entry.waitingQuestion, running,
			// Done: no turn runs, nothing asks, and the newest message has its answer.
			done: resting && read.answered,
			// Its turn ended without an answer: cancelled, or a model error.
			stopped: resting && !read.answered,
			answered: read.answered, lastUserAt: read.lastUserAt || null, lastReplyAt: read.lastReplyAt || null,
			replies: read.replies,
		};
	};

	// ── Forking a chat (chatFork.js) ────────────────────────────────────────
	// A fork carries the chat's conversation so far and goes on by itself; the
	// original stays as it is. A chat at work is forked at its last finished
	// answer. A fork's first message reaches a Claude chat through a
	// SessionStart hook (tools/fork-start.mjs), an Antigravity chat through the
	// hub, like send.
	// Longer than fork-start.mjs keeps trying (60 s), so a message that comes
	// late is never reported as lost.
	const FORK_RECEIPT_WAIT_MS = 70000;
	const forkHookReady = () => {
		const claudeDir = claudeConfigDir();
		const script = chatFork.installHookScript(path.join(__dirname, 'tools', 'fork-start.mjs'), claudeDir);
		const node = chatFork.findNode();
		const command = node ? chatFork.hookCommand(node, script, false) : chatFork.hookCommand(process.execPath, script, true);
		if (chatFork.ensureForkHook(claudeDir, command)) log(`added the SessionStart hook that gives a fork its first message and a chat its note after a reload (${command})`);
	};
	// The registry record of the fork's process: the session id is new, so
	// the first live record that carries it is the fork's.
	const waitForSessionId = async (sessionId, waitMs = NEW_CHAT_WAIT_MS) => {
		const until = Date.now() + waitMs;
		while (Date.now() < until) {
			const rec = sessionRecords().find((r) => r.sessionId === sessionId && r.pid && processTools.alive(r.pid));
			if (rec) return rec;
			await sleep(200);
		}
		return null;
	};
	const waitForReceipt = async (sessionId) => {
		const until = Date.now() + FORK_RECEIPT_WAIT_MS;
		while (Date.now() < until) {
			const r = chatFork.forkMessageReceipt(claudeConfigDir(), sessionId);
			if (r) return r;
			await sleep(300);
		}
		return null;
	};
	// Opens the fork's transcript in a Claude tab, under its name, the way a
	// new chat for an agent opens (newChatForAgent): the name is in the
	// shared setting only while this one process starts.
	const openClaudeFork = (sessionId, name, { keepScreen }) => serializeLaunch(async () => {
		if (!vscode.extensions.getExtension('Anthropic.claude-code')) throw new Error('the Claude Code extension is not installed in this window');
		const release = await agentRequests.acquireLaunchLock(launchLock);
		let rec = null;
		let tab = null;
		let prevTab = null;
		try {
			const beforeTabs = new Set(claudeTabs().map((t) => t.tab));
			const groups = vscode.window.tabGroups.all;
			const prevGroup = groups.findIndex((g) => g.isActive);
			prevTab = prevGroup === -1 ? null : groups[prevGroup].activeTab;
			await withSessionNameEnv(name, async () => {
				const column = claudeColumn();
				if (column !== null) await focusGroup(column);
				await vscode.commands.executeCommand('claude-vscode.editor.open', sessionId);
				const fresh = await waitNewTab(claudeTabs, beforeTabs);
				tab = fresh ? claudeTabs().find((t) => t.tab === fresh) || null : null;
				rec = await waitForSessionId(sessionId);
			}, log);
			// As in newChatForAgent: a process that starts after the name left
			// the setting could take another chat's name, so the tab goes. The
			// fork stays in the list as a closed chat.
			if (!rec && tab && vscode.window.tabGroups.close) {
				await Promise.resolve(vscode.window.tabGroups.close(tab.tab)).catch(() => {});
				log(`fork: closed the tab of "${name}": no Claude process registered within ${Math.round(NEW_CHAT_WAIT_MS / 1000)} seconds`);
				tab = null;
			}
		} finally {
			release();
		}
		if (tab) boundTabs.set(tab.tab, sessionId);
		if (keepScreen && prevTab) {
			const g = vscode.window.tabGroups.all.findIndex((x) => x.tabs.includes(prevTab));
			const i = g === -1 ? -1 : vscode.window.tabGroups.all[g].tabs.indexOf(prevTab);
			if (i !== -1) await activateTab(g, i).catch(() => {});
		}
		return { rec, tab };
	});
	// undefined: the original's section; null: none; a name: that section.
	const forkSectionFor = (x, value, fromSid) => {
		if (value === undefined) return sectionStore.sectionOf(x.key) || null;
		return sectionFor(value, fromSid);
	};
	// x: a row of the list. Returns what the tool prints.
	const forkChat = async (x, { name, section, message, fromSid = null, keepScreen = false, openAntigravity = false }) => {
		// The full name: a tab label is cut short.
		const from = chatNames.get(x.key) || (x.row.data && x.row.data.title) || labelText(x.label);
		const kind = kindOf(x.row);
		const forkNameText = String(name || chatFork.forkName(from)).replace(/\s+/g, ' ').trim();
		if (!forkNameText) throw new Error('a fork needs a name');
		if (forkNameText.length > 80) throw new Error('a chat name has at most 80 characters');
		const text = message === undefined || message === null ? null : agentText(message, 'the first message');
		const sectionId = forkSectionFor(x, section, fromSid);
		const working = !!workingState(x.row, liveSessionIds());
		if (kind === 'claude') {
			const data = x.row.data || {};
			if (!data.file) throw new Error(`"${from}" has no transcript to fork yet`);
			// Without the hook the fork still comes; the answer says why its
			// first message could not go.
			let hookError = null;
			if (text) {
				try { forkHookReady(); } catch (err) { hookError = err.message; }
			}
			// The fork of a chat on another machine runs there too.
			if (x.row.host && text) throw new Error('a chat on another machine can be forked, but its fork takes no first message');
			chatFork.sweepForkMessages(claudeConfigDir());
			const forked = await chatFork.forkClaudeTranscript({ srcFile: data.file, name: forkNameText, cut: working });
			const sessionId = forked.sessionId;
			if (x.row.host) {
				try { await remotePanel.takeFork(data.sessionId, sessionId); } catch (err) {
					try { fs.unlinkSync(remotePanel.mirrorFile(sessionId)); } catch (_) { /* not written */ }
					throw err;
				}
				if (sectionId) sectionStore.assign(`remote:${x.row.host}:${sessionId}`, sectionId);
				remoteNames.set(x.row.host, sessionId, forkNameText);
				log(`fork: "${from}" -> "${forkNameText}" as ${sessionId} on ${x.row.host}`);
				await openRemoteChat(x.row.host, sessionId, null, !!(remoteOf(sessionId) || {}).login);
				provider.refresh();
				return { kind: 'claude', id: sessionId, sessionId, name: forkNameText, from, section: sectionName(sectionId), address: null, cut: forked.cut, started: false, messageError: null };
			}
			const key = `claude:${sessionId}`;
			chatNames.set(key, forkNameText);
			if (sectionId) sectionStore.assign(key, sectionId);
			if (text && !hookError) chatFork.writeForkMessage(claudeConfigDir(), sessionId, text);
			log(`fork: "${from}" -> "${forkNameText}" as ${sessionId} (${forked.messages} messages${forked.cut ? ', cut at the last finished answer' : ''}${forked.subagents ? `, ${forked.subagents} subagent transcripts` : ''}${forked.backups ? `, ${forked.backups} file backups` : ''})`);
			let opened;
			try {
				opened = await openClaudeFork(sessionId, forkNameText, { keepScreen });
			} catch (err) {
				if (text) chatFork.dropForkMessage(claudeConfigDir(), sessionId);
				throw new Error(`the fork was written, but its tab did not open: ${err.message}`);
			}
			provider.refresh();
			if (!opened.rec) {
				if (text) chatFork.dropForkMessage(claudeConfigDir(), sessionId);
				throw new Error(`the fork "${forkNameText}" was written and is in the list as a closed chat, but its Claude process did not start within ${Math.round(NEW_CHAT_WAIT_MS / 1000)} seconds${text ? '; its first message was not sent' : ''}`);
			}
			let started = false;
			let messageError = hookError;
			if (text && !hookError) {
				const receipt = await waitForReceipt(sessionId);
				started = receipt === 'sent';
				if (!started) messageError = receipt ? receipt.replace(/^failed:\s*/, '') : 'the first message was not confirmed in time';
				// Also when unconfirmed: a later start of the fork must not bring
				// an old message, and a delivery still trying stops once the
				// message is gone.
				chatFork.dropForkMessage(claudeConfigDir(), sessionId);
			}
			if (messageError) log(`fork: first message for "${forkNameText}": ${messageError}`);
			return {
				kind: 'claude', id: sessionId, sessionId, name: forkNameText, from, section: sectionName(sectionId),
				address: opened.rec ? (opened.rec.name || null) : null, cut: forked.cut, started, messageError,
			};
		}
		if (kind === 'antigravity') {
			const id = rowIdOf(x.row);
			const entry = x.row.data || {};
			const agWorking = working || entry.runState === 'RUN_STATE_RUNNING' || entry.runState === 'RUN_STATE_CANCELLING' || !!entry.waitingQuestion;
			const step = chatFork.antigravityForkStep(transcriptFileOf(id, provider.antigravity.dataDir()), agWorking);
			if (step < 0) throw new Error(`"${from}" has no finished answer yet; fork it once it has answered`);
			await provider.antigravity.refresh().catch(() => {});
			const res = await provider.antigravity.forkConversation(id, step);
			if (res.error) throw new Error(res.error);
			const newKey = `antigravity:${res.id}`;
			applyRename({ key: newKey, remote: null, data: null }, forkNameText);
			if (sectionId) sectionStore.assign(newKey, sectionId);
			provider.antigravity.noteChange();
			let started = false;
			let messageError = null;
			if (text) {
				const failed = await provider.antigravity.sendMessage(res.id, text);
				started = !failed;
				messageError = failed || null;
			}
			log(`fork: Antigravity "${from}" -> "${forkNameText}" as ${res.id} at step ${step}${text ? (started ? ', first message sent' : `, first message failed: ${messageError}`) : ''}`);
			if (openAntigravity) await openAntigravityConversation(res.id);
			provider.refresh();
			return { kind: 'antigravity', id: res.id, name: forkNameText, from, section: sectionName(sectionId), cut: agWorking, step, started, messageError };
		}
		throw new Error(`"${from}" is a ${kind} chat; Claude and Antigravity chats can be forked`);
	};

	// A chat of this PC goes on on a host (moveChat.js). x: a row of the list.
	// confirm(question) says whether to go on.
	const moveToHost = async (x, host, { confirm, fromSid = null, open = false }) => {
		const data = x.row.data || {};
		const sid = rowIdOf(x.row);
		const name = chatNames.get(x.key) || data.title || labelText(x.label);
		if (remoteRowOf(x.row) || x.row.host || remoteOf(sid)) throw new Error(`"${name}" runs on ${(remoteRowOf(x.row) || {}).host || x.row.host || remoteOf(sid).host} already`);
		if (kindOf(x.row) !== 'claude') throw new Error(`"${name}" is no Claude chat; only those can be moved`);
		if (fromSid && sid === fromSid) throw new Error(`"${name}" is the chat that asks; it cannot move itself while it works`);
		if (!remotePanel || !data.file) throw new Error(`"${name}" has no transcript to move yet`);
		const idle = () => {
			const working = workingState(x.row, liveSessionIds());
			if (working) throw new Error(`"${name}" ${working === 'question' ? 'waits for an answer' : working === 'background' ? 'waits for its background agents' : 'is working'}; move it once it is idle`);
		};
		idle();
		const { owner } = await claudeProcessOwner(sid);
		if (owner === 'foreign' || owner === 'unknown') throw new Error(`"${name}" is open in another window or a terminal; close it there first`);
		const on = runsOn(x.row, sid, liveSessionIds());
		const section = sectionStore.sectionOf(x.key) || null;
		const r = await moveChat.move({
			claudeDir: claudeConfigDir(), host,
			chat: { sid, file: data.file, cwd: firstFolder() || data.cwd, name, model: on.model, effort: on.effort },
			steps: {
				confirm,
				stop: async () => {
					const now = (await provider.currentListing()).find((e) => e.key === x.key);
					if (now) x = now;
					idle();
					if (x.row.tab && vscode.window.tabGroups.close) await Promise.resolve(vscode.window.tabGroups.close(x.row.tab)).catch(() => {});
					const how = await endClaudeProcess(sid);
					if (how === 'refused' || how === 'unknown') throw new Error('its process here could not be ended');
				},
			},
		});
		if (!r) return null;
		remotePanel.add(r.sid, host);
		const key = `remote:${host}:${r.sid}`;
		if (section) sectionStore.assign(key, section);
		remoteNames.set(host, r.sid, name);
		applyRename({ key: x.key, remote: null, data }, `${name} (moved to ${host})`);
		archivedChats.add(x.key);
		log(`move: "${name}" ${sid} -> ${host} ${r.sid}, ${r.size} bytes, ${r.stats.messages} messages, ${r.stats.outputs} outputs left out, ${r.stats.keys} possible keys taken out`);
		provider.remote.lastIndexAt = 0;
		provider.remote.tick();
		provider.refresh();
		if (open) await openRemoteChat(host, r.sid);
		return { name, id: r.sid, host, section: sectionName(section), pushed: r.trees.filter((w) => w.push).map((w) => w.branch), left: [...r.trees.flatMap((w) => w.dirty.map((f) => `${w.dir}/${f}`)), ...r.outside], unpushed: r.trees.filter((w) => w.base && w.commits).map((w) => w.dir) };
	};

	// The open items for an agent (chats.mjs items ...): a chat that steers
	// others reads the list, ticks an item off and asks for a recheck, without
	// editing the file. The list is this workspace's, as in the Chats view.
	const RECHECK_WAIT_MS = 4 * 60000;
	const itemForAgent = (it, now) => {
		const until = it.status === 'open' ? archiveItems.holdUntil(it, now) : 0;
		return {
			id: it.id, status: it.status, kind: it.kind === 'question' ? 'question' : 'task', text: it.text, context: it.context || null,
			date: it.date || null, chat: it.chat || it.key, section: (it.sectionId && sectionName(it.sectionId)) || it.section || null,
			heldUntil: until ? new Date(until).toISOString().slice(0, 10) : null,
			closedAt: it.closedAt || null, closedBy: it.closedBy || null, closedWhy: it.closedWhy || null,
			...(it.noAutoClose ? { reopened: true } : {}),
		};
	};
	const itemsForAgent = async (args) => {
		const action = String(args.action || 'list');
		const all = archiveItems.readItems(openItems.file()).items;
		const scope = archiveScope();
		const mine = (it) => args.all === true || it.scope === '*' || (it.scope || null) === (scope || null);
		if (action === 'list') {
			const now = Date.now();
			const rank = (it) => (it.status === 'open' ? 0 : 1);
			const shown = all.filter(mine).filter((it) => !args.open || it.status === 'open')
				.sort((a, b) => rank(a) - rank(b) || (a.addedAt || 0) - (b.addedAt || 0));
			return { action, items: shown.map((it) => itemForAgent(it, now)), elsewhere: all.filter((it) => !mine(it) && it.status === 'open').length };
		}
		if (action === 'done' || action === 'dismiss' || action === 'reopen') {
			const id = String(args.id || '').trim().toLowerCase();
			if (!id) throw new Error(`items ${action} needs the id of an item; items list shows the ids`);
			const exact = all.filter((it) => String(it.id).toLowerCase() === id);
			const found = exact.length || id.length < 4 ? exact : all.filter((it) => String(it.id).toLowerCase().startsWith(id));
			if (!found.length) throw new Error(`no item has the id "${args.id}"; items list shows the ids`);
			if (found.length > 1) throw new Error(`"${args.id}" fits ${found.length} items; give more of the id`);
			const it = found[0];
			const status = action === 'done' ? 'done' : action === 'dismiss' ? 'dismissed' : 'open';
			if (it.status === status) return { action, already: true, item: itemForAgent(it, Date.now()) };
			if (!openItems.setStatus(it.id, status, 'agent')) throw new Error(`the item "${it.id}" is gone from the list`);
			provider.refresh();
			log(`agent chat: open item ${it.id} set to ${status}`);
			const after = archiveItems.readItems(openItems.file()).items.find((x) => x.id === it.id) || { ...it, status };
			return { action, already: false, item: itemForAgent(after, Date.now()) };
		}
		if (action === 'recheck') {
			const dryRun = args.dryRun === true;
			const asked = archiveItems.requestRecheck(claudeConfigDir(), { dryRun });
			watchOpenItems();
			const deadline = Date.now() + RECHECK_WAIT_MS;
			for (let i = 0; ; i++) {
				// The worker runs it after its queue. One that just ended did not
				// see the request, so a new one is started until one answers.
				// The request is read before the result: the worker writes its
				// result first and takes the request off after, so a request that
				// is gone here has its result in the next line.
				const waits = archiveItems.pendingRecheck(claudeConfigDir());
				const res = archiveItems.lastRecheck(claudeConfigDir(), dryRun);
				if (res && Number(res.startedAt) >= asked && res.error) throw new Error(`the recheck stopped: ${res.error}`);
				if (res && Number(res.startedAt) >= asked) {
					openItems.cache = { mtimeMs: -1, size: -1, items: [] };
					provider.refresh();
					log(`agent chat: recheck${dryRun ? ' (dry run)' : ''} of the open items: ${(res.closed || []).length} of ${res.open} settled`);
					return { action, dryRun, running: false, open: res.open, looked: res.looked, closed: res.closed || [], held: res.held || [], failed: res.failed || 0 };
				}
				if (Date.now() > deadline) return { action, dryRun, running: true };
				if (i % 3 === 0) {
					// A worker that finished an earlier request at this very moment
					// may have taken this one off with it: asked again, it runs.
					if (!waits || !(dryRun ? waits.dry : waits.real)) archiveItems.requestRecheck(claudeConfigDir(), { dryRun });
					startArchiveWorker();
				}
				await new Promise((r) => setTimeout(r, 1000));
			}
		}
		throw new Error(`unknown items command "${action}"`);
	};

	const handleAgentRequest = async (req) => {
		const fromSid = req.from && req.from.sessionId ? String(req.from.sessionId) : null;
		const args = req.args || {};
		if (req.op === 'items') return itemsForAgent(args);
		// Its own request name: a window from before 0.16.21 answers "unknown
		// request" instead of opening a Claude chat. With an effort it is
		// new-antigravity-effort: a window from before 0.16.31 reads no effort
		// and would open the chat on the model as named.
		if (req.op === 'new-antigravity' || req.op === 'new-antigravity-effort') return newAntigravityForAgent(args, fromSid);
		if (req.op === 'send') {
			const found = await findChat(args.chat);
			const text = agentText(args.message, 'the message');
			const there = onHostOf(found.row);
			if (there) {
				const name = labelText(found.label);
				const s = await stateThereNow(there);
				if (s.question) throw new Error(`"${name}" waits for an answer in its tab; the message would lie behind that question`);
				await sayThere(there, fromAgent(await senderOf(fromSid), text));
				if (provider.remote) { provider.remote.lastIndexAt = 0; provider.remote.tick(); }
				log(`agent chat: sent ${text.length} characters to "${name}" on ${there.host}`);
				return { name, id: there.sid, host: there.host, queued: s.running };
			}
			const x = await antigravityChat(found, 'send');
			const before = x.row.data || {};
			const wasRunning = before.runState === 'RUN_STATE_RUNNING' || before.runState === 'RUN_STATE_CANCELLING';
			const failed = await provider.antigravity.sendMessage(rowIdOf(x.row), text);
			if (failed) throw new Error(`${failed}. The message may have arrived all the same: read the chat before sending it again`);
			provider.antigravity.noteChange();
			provider.refresh();
			log(`agent chat: sent ${text.length} characters to Antigravity "${labelText(x.label)}"${wasRunning ? ' (queued behind its running turn)' : ''}`);
			return { name: labelText(x.label), id: rowIdOf(x.row), queued: wasRunning };
		}
		if (req.op === 'read') {
			const found = await findChat(args.chat);
			const last = Math.min(50, Math.max(0, Math.floor(Number(args.last === undefined ? 1 : args.last) || 0)));
			const there = onHostOf(found.row);
			if (there) { needPanel(); return { name: labelText(found.label), id: there.sid, host: there.host, ...await remoteWords.read(remotePanel.host(there.place), there.sid, last) }; }
			const x = await antigravityChat(found, 'read');
			return antigravityReport(x, last);
		}
		if (req.op === 'list') {
			const chats = await listed();
			const live = liveSessionIds();
			const order = sectionStore.inTreeOrder();
			return {
				// Paths, parents first; a list without nested sections reads as before.
				sections: order.map(({ sec }) => sectionStore.pathOf(sec.id)),
				tree: order.map(({ sec, depth }) => ({ id: sec.id, name: sec.name, path: sectionStore.pathOf(sec.id), parent: sec.parent || null, depth })),
				chats: chats.map((x) => describeChat(x, live, fromSid)),
			};
		}
		// Sections for an agent: make one (inside another with parent), move
		// one into another or to the top level, rename one, or delete one that
		// holds no chat of the list any more.
		if (req.op === 'section') {
			const clean = (text) => String(text || '').replace(/\s+/g, ' ').trim();
			const sameNameIn = (parentId, name, except = null) => sectionStore.childrenOf(parentId).find((s) => s.id !== except && s.name.toLowerCase() === name.toLowerCase());
			const done = (id, extra = {}) => { provider.refresh(); return { action: args.action, section: sectionName(id), ...extra }; };
			if (args.action === 'new') {
				const name = clean(args.name);
				if (!name || name.includes('/')) throw new Error('a section needs a name without "/"');
				const parentId = args.parent ? sectionByName(args.parent) : null;
				if (sameNameIn(parentId, name)) throw new Error(`${parentId ? sectionName(parentId) : 'the top level'} holds a section called "${name}" already`);
				const id = sectionStore.newSection(name, parentId);
				log(`agent chat: new section ${sectionName(id)}`);
				return done(id);
			}
			const id = sectionByName(args.section);
			const sec = sectionStore.byId(id);
			if (args.action === 'move') {
				const parentId = args.parent ? sectionByName(args.parent) : null;
				if (!args.parent && !args.top) throw new Error('section move needs --parent or --top');
				if (parentId && sectionStore.isWithin(parentId, id)) throw new Error(`${sectionName(parentId)} lies inside ${sectionName(id)}; a section cannot go into itself or a section inside it`);
				if ((sec.parent || null) === parentId) return done(id, { already: true });
				if (sameNameIn(parentId, sec.name, id)) throw new Error(`${parentId ? sectionName(parentId) : 'the top level'} holds a section called "${sec.name}" already`);
				const from = sectionName(id);
				if (parentId) sectionStore.nest(id, parentId); else sectionStore.moveToEnd(id);
				log(`agent chat: moved the section ${from} to ${sectionName(id)}`);
				return done(id, { from });
			}
			if (args.action === 'rename') {
				const name = clean(args.name);
				if (!name || name.includes('/')) throw new Error('a section needs a name without "/"');
				if (sameNameIn(sec.parent || null, name, id)) throw new Error(`${sec.parent ? sectionName(sec.parent) : 'the top level'} holds a section called "${name}" already`);
				const from = sectionName(id);
				sectionStore.rename(id, name);
				return done(id, { from });
			}
			if (args.action === 'delete') {
				const inIt = (await provider.currentListing()).filter((x) => x.key && sectionStore.sectionOf(x.key) === id);
				const live = inIt.filter((x) => !x.archived);
				if (live.length) throw new Error(`${sectionName(id)} still holds ${live.map((x) => `"${labelText(x.label)}"`).join(', ')}; archive or move ${live.length === 1 ? 'that chat' : 'those chats'} first`);
				const name = sectionName(id);
				const inner = sectionStore.childrenOf(id).length;
				sectionStore.remove(id);
				provider.refresh();
				log(`agent chat: deleted the section ${name} (${inIt.length} archived chat(s), ${inner} section(s) inside)`);
				return { action: 'delete', section: name, archived: inIt.length, inner };
			}
			throw new Error(`unknown section command "${args.action}"`);
		}
		// new-claude: a chat on a model or an effort. Its own request name, so a
		// window from before 0.16.31 refuses it instead of opening the chat on
		// the defaults.
		if (req.op === 'new-remote') return newRemoteForAgent(args, fromSid);
		// Nobody answers a question here: what would stay behind is named and
		// stops the move, unless the agent was told to leave it.
		if (req.op === 'move-to-host') {
			const x = await findChat(args.chat);
			return moveToHost(x, hostNamed(args.host), {
				fromSid,
				confirm: async (q) => {
					if (q.leaves && args.leaveFiles !== true) throw new Error(`some of its work is only on this PC. Commit it, or move the chat without it (--leave-files). ${q.detail}`);
					return true;
				},
			});
		}
		if (req.op === 'new' || req.op === 'new-claude') return newChatForAgent(args, fromSid, Number(req.at) || 0);
		if (req.op === 'rename') {
			const name = String(args.name || '').replace(/\s+/g, ' ').trim();
			if (!name) throw new Error('rename needs a new name');
			const x = await findChat(args.chat);
			const from = labelText(x.label);
			const row = x.row;
			applyRename({
				key: x.key,
				remote: remoteRowOf(row),
				data: row.kind === 'claude' || row.kind === 'claude-closed' ? row.data : null,
			}, name);
			provider.refresh();
			return { from, name };
		}
		if (req.op === 'move') {
			const x = await findChat(args.chat);
			const sectionId = args.section === null ? null : sectionFor(String(args.section || ''), fromSid);
			sectionStore.assign(x.key, sectionId);
			provider.refresh();
			return { name: labelText(x.label), section: sectionName(sectionId) };
		}
		// The Archive click for an agent: a chat that works stays, and the
		// asking chat never archives itself.
		if (req.op === 'archive') {
			const x = await findChat(args.chat);
			const name = labelText(x.label);
			const id = rowIdOf(x.row);
			if (fromSid && id === fromSid) throw new Error(`"${name}" is the chat that asks; a chat never archives itself`);
			if (x.archived) return { name, id, already: true, collecting: false };
			const there = onHostOf(x.row);
			// Archiving ends its process there, so its state is asked for now.
			const s = there ? await stateThereNow(there) : null;
			const working = s ? (s.question ? 'question' : s.running ? 'running' : null) : workingState(x.row, liveSessionIds());
			if (working) {
				const why = working === 'question' ? 'waits for an answer' : working === 'background' ? 'waits for its background agents' : 'is still working';
				throw new Error(`"${name}" ${why}; it stays in the list. Archive it once it is idle`);
			}
			const queued = archiveChats([x.key], [x]);
			log(`agent chat: archived "${name}" (${x.key})${queued ? ', queued for its digest' : ''}`);
			return { name, id, already: false, collecting: queued > 0 };
		}
		// args.section: absent for the original's section, null for none.
		if (req.op === 'fork') {
			const x = await findChat(args.chat);
			const section = Object.prototype.hasOwnProperty.call(args, 'section') ? args.section : undefined;
			return forkChat(x, { name: args.name, section, message: args.message, fromSid, keepScreen: true });
		}
		throw new Error(`unknown request "${req.op}"`);
	};
	const requests = new agentRequests.AgentRequests({
		dir: agentRequests.requestsDirIn(claudeConfigDir()),
		holds: (sid) => [...lastTabOwners.values()].includes(sid) || claudeState.sidePanelSession === sid,
		// The tabs above answer only after a render, and a hidden view does not
		// render: the process check answers either way.
		isOwn: async (req) => (await claudeProcessOwner(String(req.from.sessionId))).owner === 'own',
		workspacePaths: () => (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath),
		handle: handleAgentRequest,
		log,
	});
	// A session name nobody starts a chat under comes out of the setting: at
	// start, whenever the setting changes, and once a minute (a window that
	// ended mid-start changes nothing in the others).
	// The same holds for a start model and effort left in a folder's settings
	// file (withLaunchSettings).
	let healing = false;
	const heal = (why) => {
		const name = hasSessionNameEnv();
		const settings = hasLaunchSettings();
		if (healing || (!name && !settings)) return;
		healing = true;
		(async () => {
			if (name) {
				await healSessionNameEnv(launchLock)
					.then((healed) => { if (healed) log(`agent chat: removed a session name left in claudeCode.environmentVariables (${why})`); })
					.catch((err) => log(`agent chat: could not clear a leftover session name: ${err.message}`));
			}
			if (settings && !agentRequests.launchLockHolder(launchLock)) {
				try { if (await takeLaunchStart()) log(`agent chat: took a start model and effort left from a start that ended halfway out again (${why})`); } catch (err) {
					log(`agent chat: could not take a leftover start model and effort out: ${err.message}`);
				}
			}
		})().finally(() => { healing = false; });
	};
	// Off only for tests that read the real Claude folder.
	const answerAgents = process.env.AGENT_VIEW_AGENT_REQUESTS !== 'off';
	let healTimer = null;
	if (answerAgents) {
		heal('start');
		healTimer = setInterval(() => heal('check'), 60000);
		if (healTimer.unref) healTimer.unref();
		if (typeof vscode.workspace.onDidChangeConfiguration === 'function') {
			context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration('claudeCode.environmentVariables')) setTimeout(() => heal('setting changed'), 1500);
			}));
		}
		if (!agentRequests.installTool(path.join(__dirname, 'tools', 'chats.mjs'), claudeConfigDir())) log('agent chat: could not install the chats tool');
		// The fork hook runs the installed copy: it follows this version too.
		try {
			const settings = JSON.parse(fs.readFileSync(path.join(claudeConfigDir(), 'settings.json'), 'utf8').replace(/^\uFEFF/, ''));
			if (chatFork.hasForkHook(settings)) forkHookReady();
		} catch (_) { /* no settings, or not plain JSON: no hook of ours */ }
		requests.start();
	}

	// ── What other chats can read of a chat (readableChats.js) ──────────────
	const readableLabels = () => {
		const folders = (vscode.workspace.workspaceFolders || []).map((f) => f && f.uri && f.uri.fsPath).filter(Boolean);
		const remote = Object.fromEntries((provider.remote ? provider.remote.entries() : []).map((e) => [`remote:${e.host}:${e.sessionId}`, remoteNames.get(e.host, e.sessionId)]).filter(([, name]) => name));
		const more = [];
		for (const x of provider.listing || []) {
			if (!x.key || !x.row || !/^(codex|antigravity)/.test(x.row.kind)) continue;
			const id = rowIdOf(x.row);
			const file = x.row.kind === 'antigravity' ? transcriptFileOf(id, provider.antigravity.dataDir()) : (x.row.data && x.row.data.rolloutPath);
			if (id && file && fs.existsSync(file)) more.push({ id, kind: kindOf(x.row), key: x.key, name: labelText(x.label), file });
		}
		return {
			folders, dirs: folders.map(projectDirFor).filter(Boolean), hosts: provider.remote ? provider.remote.hosts() : [],
			names: { ...remote, ...chatNames.state },
			sections: Object.fromEntries(Object.keys(sectionStore.state.assign).map((key) => [key, sectionName(sectionStore.sectionOf(key))]).filter(([, name]) => name)),
			archived: Object.fromEntries(archivedChats.state.map((key) => [key, true])),
			more: more.sort((a, b) => (a.id < b.id ? -1 : 1)),
		};
	};
	const readable = new ReadableChats({
		claudeDir: claudeConfigDir(), scope: () => archiveScope() || 'none', log, labels: readableLabels,
		on: () => answerAgents && !!firstFolder() && settingOn('readableChats.enabled'),
	});
	readable.start();
	context.subscriptions.push(readable);

	// ── Chats a window reload interrupts (reloadResume.js) ──────────────────
	// The file stands in this window's own storage, so no other window takes
	// it. A window without a folder has no such storage and no settings file
	// for the model and the effort: nothing goes on by itself there.
	const firstFolder = () => {
		const f = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
		return f ? f.uri.fsPath : null;
	};
	// Whether this window runs the process: its parent is this extension host.
	// A process younger than the last process list counts by its tab, or as
	// the chat of the side panel.
	const shownHere = (sid, matches) => claudeState.sidePanelSession === sid
		|| claudeTabs().some((t) => boundTabs.get(t.tab) === sid || matches(titleKey(t.tab.label)));
	const runsHere = (sid, pid, startedAt, data) => {
		const parent = processList.procs && processList.takenAt > startedAt ? processList.procs.get(pid) : undefined;
		if (parent !== undefined) return parent === process.pid;
		refreshProcessList();
		return shownHere(sid, (key) => entryCarries(data, key));
	};
	// Claude tabs closed a moment ago, by label: their processes end a second
	// later, and somebody closed them on purpose.
	let closedTabs = [];
	const justClosed = (sid, data) => {
		closedTabs = closedTabs.filter((c) => Date.now() - c.at < 30000);
		return closedTabs.some((c) => entryCarries(data, c.key)) && !shownHere(sid, (key) => entryCarries(data, key));
	};
	const chatsOfWindow = async () => {
		const chats = [];
		const elsewhere = [];
		const live = liveSessionIds();
		const dir = firstFolder() && projectDirFor(firstFolder());
		const inFront = vscode.window.tabGroups.all.map((g) => g.activeTab).filter((t) => t && t.input && String(t.input.viewType || '').includes('claudeVSCodePanel'));
		const defaultModel = claudeDefaultModel(firstFolder());
		for (const [sid, startedAt] of live) {
			// A chat on another machine goes on there while this window reloads.
			if (live.remote.has(sid)) continue;
			const pid = live.pid.get(sid);
			if (!pid || !processTools.alive(pid)) continue;
			const reg = live.status.get(sid) || null;
			const names = { sid, name: live.name.get(sid) || null, address: live.address.get(sid) || null };
			const data = dir && !live.foreign.has(sid) ? await index._entryOf(path.join(dir, `${sid}.jsonl`)) : null;
			if (data && justClosed(sid, data)) continue;
			if (!data || !runsHere(sid, pid, startedAt, data)) {
				if (reg && reg.status === 'busy') elsewhere.push(names);
				continue;
			}
			const launch = launchOf(sid, live) || {};
			chats.push({
				...names, title: data.title || null, state: stateOf(data, true, null, reg), awake: data.awake, stopped: !!data.stopped,
				tasks: liveBackgroundTasks(data, startedAt, Date.now(), { pid }),
				subs: (data.idleSubs || []).filter((s) => s.at >= startedAt), askers: data.askers || [],
				lastUserAt: data.lastUserAt, lastReplyAt: data.lastReplyAt, startedAt, file: data.file,
				model: currentModelOf(data, startedAt, launch.model || defaultModel).model,
				effort: data.effort && (data.effortAt || 0) >= startedAt ? data.effort : launch.effort || null,
				front: inFront.some((t) => { const owner = ownerOfTab(t); return owner ? owner === sid : entryCarries(data, titleKey(t.label)); }),
			});
		}
		return { chats, elsewhere };
	};
	// Runs fn while a Claude process that starts gets this model and effort.
	// Whatever keeps them out (a variable that wins over them, a model that is
	// gone, another window that starts a chat) goes to the log, and the chats
	// start all the same.
	let endStart = null;
	const startOn = async ({ model, effort }, fn) => {
		const dir = firstFolder();
		const launch = {};
		try { launch.model = resolveClaudeModel(model, dir); } catch (err) { log(`reload: ${err.message}`); }
		try { launch.effort = resolveClaudeEffort(effort); } catch (err) { log(`reload: ${err.message}`); }
		let release;
		try { release = await agentRequests.acquireLaunchLock(launchLock); } catch (err) { log(`reload: chats start without their model and effort: ${err.message}`); return fn(); }
		if (resume.gone) { release(); await new Promise(() => {}); }
		endStart = release;
		try {
			// First what a start before this one left: it would look like a
			// variable the user set.
			if (hasLaunchSettings()) await takeLaunchStart().catch((err) => log(`reload: ${err.message}`));
			const conflict = launchConflict(launch, dir);
			if (conflict) log(`reload: chats start without their model and effort: ${conflict}`);
			let opened = false;
			try { return await withLaunchSettings(dir, conflict ? null : launch, () => { opened = true; return fn(); }, log); } catch (err) {
				if (opened) throw err;
				log(`reload: chats start without their model and effort: ${err.message}`);
				return await fn();
			}
		} finally { endStart = null; release(); }
	};
	// The next window starts its chats at once and needs the lock. What cannot
	// be taken back any more (effort max sits in a VS Code setting) stays in
	// the mark, and the next start takes it out.
	const leaveStart = async () => {
		if (!endStart) return;
		// A variable still on its way into the setting: the mark stays for it.
		const env = (readLaunchMark() || {}).env;
		const onItsWay = isSettingsObject(env) && !Object.keys(env).every((name) => (envEntries().cur || []).some((e) => e && e.name === name));
		if (!onItsWay) await Promise.race([takeLaunchStart().catch(() => {}), sleep(700)]);
		endStart();
	};
	// Claude Code brings the tab of an open chat to the front and answers
	// before it is there. Its page goes on loading behind the next tab.
	let lastShown = null;
	let theirScreen = null;
	// By name: after a restart of the extension host Claude Code closes the
	// dead tab and opens a new one in its place.
	const showsLast = () => { const a = activeClaudeTab(); return !!a && titleMatches(titleKey(a.tab.label), lastShown); };
	const showChat = async (sid, name) => {
		// Somebody clicked another tab since the last one was shown: that is
		// the tab to end on.
		if (lastShown && !showsLast()) theirScreen = screenNow();
		await vscode.commands.executeCommand('claude-vscode.editor.open', sid);
		lastShown = name;
		const until = Date.now() + 2000;
		while (!showsLast() && Date.now() < until) await sleep(50);
		if (!showsLast()) lastShown = null;
		await sleep(400);
	};
	const screenNow = () => vscode.window.tabGroups.all.filter((g) => g.activeTab)
		.map((g) => ({ column: g.viewColumn, index: g.tabs.indexOf(g.activeTab), label: g.activeTab.label, active: !!g.isActive }));
	// Whoever changed to another tab meanwhile keeps it.
	const backTo = async (screen) => {
		const groups = () => vscode.window.tabGroups.all;
		if (lastShown && !showsLast()) return;
		for (const s of [...(theirScreen || screen)].sort((x, y) => Number(x.active) - Number(y.active))) {
			const g = groups().findIndex((x) => x.viewColumn === s.column);
			const tabs = g === -1 ? [] : groups()[g].tabs;
			const i = tabs[s.index] && tabs[s.index].label === s.label ? s.index : tabs.findIndex((t) => t.label === s.label);
			if (i !== -1 && (s.active || !tabs[i].isActive)) await activateTab(g, i).catch(() => {});
		}
	};
	const whileRevealing = async (fn) => {
		revealing++;
		try { return await fn(); } finally { setTimeout(() => { revealing--; provider.refresh(); }, 1000); }
	};
	let recordsAt = 0;
	let records = [];
	const recordOf = (sid, fits) => {
		if (Date.now() - recordsAt > 200) { records = sessionRecords(); recordsAt = Date.now(); }
		return records.find((r) => r.sessionId === sid && r.pid && fits(r) && processTools.alive(r.pid)) || null;
	};
	const fromVscode = (r) => !r.entrypoint || r.entrypoint === 'claude-vscode';
	const resume = context.storageUri && context.storageUri.fsPath && firstFolder() && answerAgents ? new reloadResume.ReloadResume({
		file: path.join(context.storageUri.fsPath, 'working-chats.json'),
		claudeDir: claudeConfigDir(),
		log,
		// Claude Code has a switch of its own for the chat in front. Whoever
		// turned that off wants no chat to go on by itself.
		enabled: () => settingOn('chats.continueAfterReload') && vscode.workspace.getConfiguration('claudeCode').get('continueAfterReload', true) !== false
			&& !!vscode.extensions.getExtension('Anthropic.claude-code'),
		chats: chatsOfWindow,
		turnOf: (lines) => { const st = freshParseState(); st.awake = null; parseRecords(st, lines); return { awake: st.awake, lastReplyAt: st.lastReplyAt, lastUserAt: st.lastUserAt, asks: [...st.pending.values()].some((name) => QUESTION_TOOLS.has(name)), stopped: st.stopped, tasks: [...st.bgTasks.values()] }; },
		hookReady: forkHookReady,
		closed: (sid, name, file) => justClosed(sid, index.byFile.get(file) || { title: name }),
		heldElsewhere: (sid) => !!recordOf(sid, (r) => !fromVscode(r)),
		up: (sid, at) => recordOf(sid, (r) => fromVscode(r) && r.startedAt > at),
		busy: (sid) => { const s = liveSessionIds().status.get(sid); return !!s && s.status !== 'idle'; },
		start: startOn,
		leave: leaveStart,
		inFront: (name) => {
			const tabs = claudeTabs();
			return tabs.length ? tabs.some((t) => t.tab.isActive && titleMatches(titleKey(t.tab.label), name)) : null;
		},
		show: showChat,
		screen: screenNow,
		backTo,
		progress: (title, fn) => whileRevealing(() => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, (p) => fn((message) => p.report({ message })))),
		started: (sid, launch) => launchedWith.set(sid, launch),
		failed: (names) => {
			vscode.window.showWarningMessage(`Agent View could not make ${names.map((n) => `"${n}"`).join(', ')} go on after the window reload. Open ${names.length > 1 ? 'these chats' : 'the chat'} and tell ${names.length > 1 ? 'them' : 'it'} to continue.`);
		},
	}) : null;
	if (resume) {
		const tabsThere = async () => { const until = Date.now() + 8000; while (!claudeTabs().length && Date.now() < until) await sleep(100); };
		try { if (resume.claim()) resume.run(tabsThere()); } catch (err) { log(`reload: ${err && err.stack ? err.stack : err}`); }
		let saving = false;
		const saveWorking = () => {
			if (saving) return;
			saving = true;
			resume.save().catch((err) => log(`reload: ${err && err.message ? err.message : err}`)).finally(() => { saving = false; });
		};
		const saveTimer = setInterval(saveWorking, 10000);
		// A closed tab ends its chat's process a moment later: a chat somebody
		// just closed must not count as working.
		let afterClose = null;
		context.subscriptions.push(
			vscode.window.tabGroups.onDidChangeTabs((e) => {
				const closed = ((e && e.closed) || []).filter((t) => t.input && String(t.input.viewType || '').includes('claudeVSCodePanel'));
				if (!closed.length) return;
				closedTabs.push(...closed.map((t) => ({ key: titleKey(t.label), at: Date.now() })));
				clearTimeout(afterClose);
				afterClose = setTimeout(saveWorking, 3000);
			}),
			{ dispose: () => { clearInterval(saveTimer); clearTimeout(afterClose); } });
	}

	const inFront = () => (vscode.window.tabGroups.activeTabGroup || {}).activeTab;
	let frontTab = inFront();
	const onFrontTab = () => {
		if (inFront() === frontTab) return;
		frontTab = inFront();
		provider.releaseHover();
	};
	context.subscriptions.push(
		{ dispose: () => { requests.dispose(); if (healTimer) clearInterval(healTimer); } },
		output,
		watchCredentials(onCredentials),
		{ dispose: () => credentialsDebounce && clearTimeout(credentialsDebounce) },
		rowCommands,
		// The current tree view: rebuildView() replaces it.
		{ dispose: () => { provider.onRootRendered = null; clearTimeout(provider._tooltipTimer); for (const d of viewDisposables.splice(0)) { try { d.dispose(); } catch (_) { /* gone */ } } if (view) view.dispose(); } },
		vscode.commands.registerCommand('openEditorsTools.rebuildChatsView', () => rebuildView('command')),
		vscode.window.registerWebviewViewProvider('openEditorsTools.usage', usageView, {
			// Cheap to keep alive, and it avoids a blank flash every time the
			// container is revealed.
			webviewOptions: { retainContextWhenHidden: true },
		}),
		vscode.window.registerWebviewViewProvider('openEditorsTools.leaderboard', leaderboardView, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
		vscode.window.registerWebviewViewProvider('openEditorsTools.accounts', accountsView, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
		vscode.commands.registerCommand('openEditorsTools.addClaudeAccount', () => accountsView.add().catch((err) => {
			log(`accounts: add failed: ${err && err.stack ? err.stack : err}`);
			vscode.window.showErrorMessage(`Agent View: ${err && err.message ? err.message : err}`);
		})),
		vscode.commands.registerCommand('openEditorsTools.refreshAccounts', () => { accountsView.fetched.clear(); usage.refreshAll(); accountsView.render(); }),
		// The row context menu hands over the row's data-vscode-context.
		vscode.commands.registerCommand('openEditorsTools.useClaudeAccount', (ctx) => accountsView.fromMenu('use', ctx)),
		vscode.commands.registerCommand('openEditorsTools.renameClaudeAccount', (ctx) => accountsView.fromMenu('rename', ctx)),
		vscode.commands.registerCommand('openEditorsTools.removeClaudeAccount', (ctx) => accountsView.fromMenu('remove', ctx)),
		// The Usage and Leaderboard bars name an added account too.
		vscode.commands.registerCommand('openEditorsTools.hideAccountNames', async () => { await accountsView.setNamesHidden(true); usageView.render(); leaderboardView.render(); }),
		vscode.commands.registerCommand('openEditorsTools.showAccountNames', async () => { await accountsView.setNamesHidden(false); usageView.render(); leaderboardView.render(); }),
		vscode.commands.registerCommand('openEditorsTools.showAccounts', async () => {
			if (!accountsView.enabled()) {
				const on = await vscode.window.showInformationMessage('The Accounts panel is off. It is meant for people with more than one Claude subscription.', 'Turn On');
				if (on !== 'Turn On') return;
				await vscode.workspace.getConfiguration('openEditorsTools').update('accounts.enabled', true, vscode.ConfigurationTarget.Global);
				// The view's `when` clause flips on the next context update.
				await new Promise((r) => setTimeout(r, 300));
			}
			await vscode.commands.executeCommand('openEditorsTools.accounts.focus');
		}),
		vscode.window.registerFileDecorationProvider(decorations),
		// "New Codex Agent" opens the panel at route /extension/panel, and the
		// webview's router reports location "/" with no component — an empty
		// page. A conversation URI carries its own route, so opening one
		// directly is the test of whether the editor host works at all.
		// The row's default click. Where the thread lands follows the
		// codexOpenTarget setting: the sidebar path navigates the existing Codex
		// panel, the editor path opens a tab in the Codex column (created on
		// demand right of Claude, so Claude and Codex keep separate columns).
		vscode.commands.registerCommand('openEditorsTools.openCodexHere', async (conversationId) => {
			if (resolveCodexTarget() === 'sidebar') await openCodexInSidebar(conversationId);
			else await openCodexInEditor(conversationId);
			// Opening a thread on purpose ends its archive, as for Claude chats.
			if (conversationId && archivedChats.remove(`codex:${conversationId}`)) { log(`archive: codex:${conversationId} reopened, back in the list`); provider.refresh(); }
		}),
		// The "N older Codex chats hidden" row: lift the window entirely.
		vscode.commands.registerCommand('openEditorsTools.toggleTranscriptlessTabs', () => {
			provider.showTranscriptless = !provider.showTranscriptless;
			provider.refresh();
		}),
		vscode.commands.registerCommand('openEditorsTools.showAllCodexChats', async () => {
			await vscode.workspace.getConfiguration('openEditorsTools').update('codexClosedDays', 0, vscode.ConfigurationTarget.Global);
			provider.refresh();
			vscode.window.showInformationMessage('Agent View now lists every Codex chat, however old. Set openEditorsTools.codexClosedDays back to a number of days to hide the quiet ones again.');
		}),
		vscode.commands.registerCommand('openEditorsTools.openAntigravityChat', async (conversationId) => {
			if (!conversationId) return;
			const ok = await openAntigravityConversation(conversationId);
			if (!ok) return;
			const markKey = `antigravity:${conversationId}`;
			provider.seen.arm(markKey);
			provider.seen.mark(markKey);
			provider.seen.flush();
			if (archivedChats.remove(markKey)) log(`archive: ${markKey} reopened, back in the list`);
			provider.refresh();
		}),
		vscode.commands.registerCommand('openEditorsTools.newAntigravityChat', newAntigravityChat),
		vscode.commands.registerCommand('openEditorsTools.openAntigravityConversation', async () => {
			if (!requireAntigravity()) return;
			await provider.antigravity.refresh();
			const items = [...provider.antigravity.byId.values()]
				.filter((e) => !e.archived)
				.sort((a, b) => b.lastActivity - a.lastActivity)
				.slice(0, 60)
				.map((e) => ({
					label: chatNames.get(`antigravity:${e.id}`) || e.title,
					description: [archivedChats.has(`antigravity:${e.id}`) ? 'archived' : null, formatAge(e.lastActivity), e.model || null].filter(Boolean).join(' · '),
					detail: e.id,
					id: e.id,
				}));
			if (!items.length) {
				vscode.window.showWarningMessage(`No Antigravity conversations found (source: ${provider.antigravity.source}).`);
				return;
			}
			const picked = await vscode.window.showQuickPick(items, {
				title: 'Open Antigravity conversation',
				matchOnDescription: true,
				matchOnDetail: true,
			});
			if (picked) await vscode.commands.executeCommand('openEditorsTools.openAntigravityChat', picked.id);
		}),
		vscode.commands.registerCommand('openEditorsTools.showAllAntigravityChats', async () => {
			await vscode.workspace.getConfiguration('openEditorsTools').update('antigravityClosedDays', 0, vscode.ConfigurationTarget.Global);
			provider.refresh();
			vscode.window.showInformationMessage('Agent View now lists every Antigravity chat, however old. Set openEditorsTools.antigravityClosedDays back to a number of days to hide the quiet ones again.');
		}),
		// Two explicit row commands so either surface is one right-click away
		// regardless of the setting. Both take the tree item and read its
		// conversationId; a new-agent row carries null and is skipped.
		vscode.commands.registerCommand('openEditorsTools.openCodexInSidebar', async (item) => {
			if (!requireCodex()) return;
			const id = item && item.conversationId;
			if (id) await openCodexInSidebar(id);
		}),
		vscode.commands.registerCommand('openEditorsTools.openCodexInEditor', async (item) => {
			if (!requireCodex()) return;
			const id = item && item.conversationId;
			if (id) await openCodexInEditor(id);
		}),
		// Right-click on any chat row: the same two places for Claude and Codex.
		vscode.commands.registerCommand('openEditorsTools.openChatInMiddle', async (item) => {
			const target = placementTarget(item);
			placementLog(`middle: ${item && item.contextValue} ${item && item.id} -> ${target ? target.kind : 'ignored'}, command=${item && item.command && item.command.command}`);
			if (!target) return;
			// A row with a tab: move that tab, from where it sits now.
			if (item.rowTab && target.kind === 'claude') {
				await moveTabToClaudeColumn(null, null, target.sessionId);
				provider.refresh();
				return;
			}
			if (item.rowTab && target.kind === 'codex') {
				const moved = codexTabs().find((t) => t.conversationId === target.conversationId);
				const at = tabPosition(item.rowTab) || (moved && tabPosition(moved.tab));
				if (at) {
					await moveTabToClaudeColumn(at.groupIndex, at.tabIndex);
					provider.refresh();
					return;
				}
			}
			if (target.kind === 'claude' && sessionTab(target.sessionId)) {
				await moveTabToClaudeColumn(null, null, target.sessionId);
				provider.refresh();
				return;
			}
			if (target.kind === 'codex') {
				if (requireCodex()) await openCodexInMiddle(target.conversationId);
				return;
			}
			// No tab here. A side-panel move in flight has the setting flipped;
			// wait for it, or the flip reads as the user's preference.
			await sidePanelMoves;
			const sid = target.sessionId;
			// Running, with no tab in this window, from a process this window's
			// Claude Code started: its side panel holds the chat, however the
			// chat got there (Open in Side Panel, Claude Code's history, a list
			// click). Claude Code keeps it there until freed.
			// One move per chat at a time: a second click while one runs would
			// end the process the first one just opened in a tab.
			if (middleMoves.has(sid)) return;
			middleMoves.add(sid);
			try {
				const hasTab = (provider.claudeTabBySession && provider.claudeTabBySession.has(sid)) || tabShowsSession(sid);
				const { owner } = hasTab ? { owner: 'tab' } : await claudeProcessOwner(sid);
				if (owner === 'own') {
					await moveOutOfSidePanel(sid);
					return;
				}
				if (owner === 'unknown') {
					vscode.window.showInformationMessage('Agent View could not inspect the process that runs this chat, so it left it running. Try Open in Middle again in a moment.');
					return;
				}
				const opened = await openClaudeInMiddleTab(sid);
				if (opened === 'no-tab' && owner === 'foreign') {
					vscode.window.showInformationMessage('Claude Code did not open a tab for this chat. It runs outside this window (another window or a terminal); close it there, then use Open in Middle again.');
				}
			} finally {
				middleMoves.delete(sid);
				provider.refresh();
			}
		}),
		vscode.commands.registerCommand('openEditorsTools.openChatInSidePanel', async (item) => {
			const target = placementTarget(item);
			placementLog(`side panel: ${item && item.contextValue} ${item && item.id} -> ${target ? target.kind : 'ignored'}`);
			if (!target) return;
			if (target.kind === 'codex') {
				if (requireCodex()) await openCodexInSidebar(target.conversationId);
				return;
			}
			const sid = target.sessionId;
			if (middleMoves.has(sid)) return;
			middleMoves.add(sid);
			try {
				// A tab: move it. The chat keeps running.
				if (sessionTab(sid)) {
					await moveTabToSideColumn(sid);
					return;
				}
				// A tab the last render saw for this chat, but one a title cannot
				// tell apart now (moved, sharing its title): Claude Code focuses
				// the session's own panel on an open, so the active tab is it.
				if ((provider.claudeTabBySession && provider.claudeTabBySession.has(sid)) || tabShowsSession(sid)) {
					const entry = transcriptIndex && transcriptIndex.entryFor(sid);
					const carries = (t) => !!(t && entry && entryCarries(entry, titleKey(t.tab.label)));
					let before = activeClaudeTab();
					// The active tab may be the chat already: step off it, so a
					// focus Claude Code makes on the open is visible.
					if (carries(before)) {
						const all = vscode.window.tabGroups.all;
						if (all[before.groupIndex].tabs.length > 1) await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', before.tabIndex === 0 ? 1 : 0);
						else { const other = all.findIndex((g, i) => i !== before.groupIndex); if (other !== -1) await focusGroup(other); }
						before = activeClaudeTab();
					}
					await openClaudeChatByHand(sid);
					const after = activeClaudeTab();
					// Only a tab the open focused, carrying the chat's title. When
					// Claude Code revealed its own side panel instead, the active
					// tab did not change and is some other chat.
					const active = after && (!before || after.tab !== before.tab) && carries(after) ? after : null;
					if (!active) {
						vscode.window.showInformationMessage('Agent View could not tell which tab shows this chat. Click the chat\'s tab, then try again.');
						return;
					}
					lastTabOwners.set(active.tab, sid);
					await moveTabToSideColumn(sid);
					return;
				}
				// No tab. A chat in Claude Code's own side panel needs freeing
				// first; a closed chat opens as a tab. Either way the tab then
				// moves into the side column.
				const { owner } = await claudeProcessOwner(sid);
				if (owner === 'unknown') {
					vscode.window.showInformationMessage('Agent View could not inspect the process that runs this chat, so it left it running. Try Open in Side Panel again in a moment.');
					return;
				}
				let opened;
				if (owner === 'own') opened = (await moveOutOfSidePanel(sid)) ? 'tab' : 'no-tab';
				else {
					// A side-panel move in flight has the setting flipped.
					await sidePanelMoves;
					opened = await openClaudeInMiddleTab(sid, { keepInSide: true });
				}
				if (opened === 'tab') {
					await moveTabToSideColumn(sid);
				} else if (opened === 'no-tab' && owner === 'foreign') {
					vscode.window.showInformationMessage('Claude Code did not open a tab for this chat. It runs outside this window (another window or a terminal); close it there, then try again.');
				}
			} catch (err) {
				vscode.window.showErrorMessage(`Could not open the chat in the side panel — ${err.message}`);
			} finally {
				middleMoves.delete(sid);
				provider.refresh();
			}
		}),
		// Registered here rather than in extension.js as a plain forward:
		// claude-vscode.editor.open opens in the ACTIVE group, which is how new
		// chats drifted into the file or Codex group. Focus the Claude column
		// first, then open. No arguments on purpose — an argument would be
		// taken as a session id.
		// Continue a chat where it runs (openRemoteChat above).
		vscode.commands.registerCommand('openEditorsTools.openRemoteChat', async (host, sessionId, cwd, login) => {
			const name = String(host || '').trim();
			if (!name || !sessionId) return;
			try {
				if ((await openRemoteChat(name, String(sessionId), cwd, !!login)) === false) return;
			} catch (err) {
				vscode.window.showErrorMessage(`Could not open the chat on ${name}: ${err.message}`);
				return;
			}
			if (archivedChats.remove(`remote:${name}:${sessionId}`)) { log(`archive: remote:${name}:${sessionId} reopened, back in the list`); provider.refresh(); }
		}),

		// A chat on another host: the name is kept here, and the host gets the
		// same custom-title record Claude Code writes when you rename there.
		// One rename for every row: a chat here, a Codex thread, a chat on a
		// host. The row shows the new name at once; the store behind it is
		// best effort, so an offline host or a missing transcript never blocks.
		vscode.commands.registerCommand('openEditorsTools.renameChat', async (item) => {
			const key = item && item.rowKey;
			if (!key) return;
			const x = item.remoteRow ? null : (provider.listing || []).find((e) => e.key === key);
			const remote = item.remoteRow || remoteRowOf(x && x.row);
			const current = (remote ? remoteNames.get(remote.host, remote.sessionId) : chatNames.get(key))
				|| (item.label && String(item.label)) || '';
			const name = await vscode.window.showInputBox({ prompt: 'Name for this chat', value: current });
			if (name === undefined) return;
			applyRename({ key, remote, data: item.chatData }, name.trim());
			provider.refresh();
		}),

		// Green again until the chat is opened again or answered: read now,
		// answer later.
		vscode.commands.registerCommand('openEditorsTools.markChatUnread', (item) => {
			const key = item && item.rowKey;
			if (key && key.startsWith('antigravity:')) {
				provider.seen.markUnread(key, null);
				provider.seen.arm(key);
				provider.seen.flush();
				provider.refresh();
				return;
			}
			const sessionId = item && item.chatData && item.chatData.sessionId
				? item.chatData.sessionId
				: key && key.startsWith('claude:') ? key.slice('claude:'.length) : null;
			if (!sessionId) return;
			provider.seen.markUnread(sessionId, provider.tabLabels.get(sessionId));
			provider.seen.flush();
			provider.refresh();
		}),

		// Fork: a new chat with this chat's conversation so far, in the same
		// section, named "<name> (Fork)", opened in front.
		vscode.commands.registerCommand('openEditorsTools.forkChat', async (item) => {
			const key = item && item.rowKey;
			if (!key) return;
			const x = (await provider.currentListing()).find((e) => e.key === key);
			if (!x) return;
			const from = labelText(x.label);
			const busy = typeof vscode.window.setStatusBarMessage === 'function' ? vscode.window.setStatusBarMessage(`Agent View: forking "${from}"…`) : null;
			try {
				const r = await forkChat(x, { openAntigravity: true });
				if (r.cut) vscode.window.showInformationMessage(`"${from}" is working, so its fork "${r.name}" ends at its last finished answer.`);
			} catch (err) {
				vscode.window.showErrorMessage(`Could not fork "${from}": ${err && err.message ? err.message : err}`);
			} finally {
				if (busy && typeof busy.dispose === 'function') busy.dispose();
			}
		}),

		vscode.commands.registerCommand('openEditorsTools.moveToHost', async (item) => {
			const key = item && item.rowKey;
			if (!key) return;
			const x = (await provider.currentListing()).find((e) => e.key === key);
			if (!x) return;
			const from = chatNames.get(key) || (x.row.data && x.row.data.title) || labelText(x.label);
			const hosts = provider.remote ? provider.remote.hosts() : [];
			if (!hosts.length) { vscode.window.showErrorMessage(`Could not move "${from}": openEditorsTools.remoteHosts names no machine.`); return; }
			const host = hosts.length === 1 ? hosts[0] : await vscode.window.showQuickPick(hosts, { placeHolder: `Move "${from}" to` });
			if (!host) return;
			try {
				let ask = null;
				const shown = (title, work) => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, () => work);
				// The notice stands while something runs, and not beside the question.
				let done = null;
				const busy = (title) => { if (done) done(); if (title) shown(title, new Promise((r) => { done = r; })); else done = null; };
				busy(`Looking through "${from}"…`);
				try {
					await moveToHost(x, host, {
						open: true,
						confirm: async (q) => {
							busy(null);
							ask = await vscode.window.showWarningMessage(q.title, { modal: true, detail: q.detail }, q.button);
							if (ask === q.button) busy(`Moving "${from}" to ${host}…`);
							return ask === q.button;
						},
					});
				} finally { busy(null); }
			} catch (err) {
				log(`move: "${from}": ${err && err.message ? err.message : err}`);
				vscode.window.showErrorMessage(`"${from}" was not moved to ${host}: ${err && err.message ? err.message : err}`);
			}
		}),

		vscode.commands.registerCommand('openEditorsTools.archiveChat', async (item) => {
			const key = item && item.rowKey;
			if (!key) return;
			archiveChats([key], (provider.listing || []).filter((x) => x.key === key));
		}),

		// Every idle chat of a section at once. A chat that is still working, or
		// that waits for an answer, stays: archiving it would hide work in
		// progress.
		vscode.commands.registerCommand('openEditorsTools.archiveSection', async (item) => {
			const sectionId = sectionIdOf(item);
			if (!sectionId) return;
			const name = sectionName(sectionId);
			// The sections inside it count too: Archive All empties the whole folder.
			const family = new Set(sectionStore.familyOf(sectionId));
			const inSection = (await provider.currentListing()).filter((x) => x.key && !x.archived && family.has(sectionStore.sectionOf(x.key)));
			const live = liveSessionIds();
			const busy = inSection.filter((x) => workingState(x.row, live));
			const idle = inSection.filter((x) => !busy.includes(x));
			if (!idle.length) {
				vscode.window.showInformationMessage(busy.length ? `Every chat in ${name} is still working.` : `${name} holds no chat to archive.`);
				return;
			}
			const go = 'Archive';
			const detail = [
				busy.length ? `${busy.length} chat${busy.length === 1 ? ' that is' : 's that are'} still working will stay in the list.` : null,
				collectOpenItemsOn() ? 'Their open questions and follow-ups are collected in the background.' : null,
			].filter(Boolean).join(' ');
			const answer = await vscode.window.showWarningMessage(`Archive ${idle.length} chat${idle.length === 1 ? '' : 's'} in ${name}${family.size > 1 ? ' and the sections inside it' : ''}?`, { modal: true, detail: detail || undefined }, go);
			if (answer !== go) return;
			archiveChats(idle.map((x) => x.key), idle);
			log(`archive: ${idle.length} chat(s) of section ${sectionId} archived`);
		}),

		vscode.commands.registerCommand('openEditorsTools.openItemDone', (item) => closeOpenItem(item, 'done')),
		vscode.commands.registerCommand('openEditorsTools.openItemDismiss', (item) => closeOpenItem(item, 'dismissed')),
		vscode.commands.registerCommand('openEditorsTools.openItemCopy', async (item) => {
			if (item && item.openItem) await copyText(openItemText(item.openItem));
		}),
		vscode.commands.registerCommand('openEditorsTools.copyOpenItems', async (item) => {
			const list = item && item.openItems;
			if (list && list.length) await copyText(list.map(openItemText).join('\n\n'));
		}),
		vscode.commands.registerCommand('openEditorsTools.openItemDigest', async (item) => {
			const it = item && item.openItem;
			if (!it) return;
			if (!it.digest || !fs.existsSync(it.digest)) {
				vscode.window.showWarningMessage('The digest of that chat is no longer on this machine.');
				return;
			}
			await vscode.window.showTextDocument(vscode.Uri.file(it.digest), { preview: true });
		}),

		// Chats that were archived before the setting was on, or while it was
		// off. Each one costs a Claude run, so the user picks how far back.
		vscode.commands.registerCommand('openEditorsTools.collectOpenItems', async () => {
			const handled = archiveItems.handledKeys(claudeConfigDir());
			const inQueue = archiveItems.queued(claudeConfigDir());
			const waiting = new Set(inQueue.map((job) => job.key));
			// A chat that waits only for its fact check was read already.
			const reading = inQueue.filter((job) => !Array.isArray(job.pendingFacts)).length;
			const todo = (await provider.currentListing()).filter((x) => x.key && x.archived && !handled.has(x.key) && !waiting.has(x.key) && archiveJobOf(x));
			if (!todo.length) {
				vscode.window.showInformationMessage(reading ? `${reading} archived chat(s) are being read already.` : 'Every archived chat whose transcript is still there has been read.');
				return;
			}
			const within = (ms) => todo.filter((x) => Date.now() - archivedChats.archivedAt(x.key) < ms);
			const count = (list) => `${list.length} chat${list.length === 1 ? '' : 's'}`;
			const options = [
				{ label: 'Archived in the last 24 hours', list: within(24 * 3600000) },
				{ label: 'Archived in the last 7 days', list: within(7 * 24 * 3600000) },
				{ label: 'All archived chats', list: todo },
			].filter((o) => o.list.length).map((o) => ({ ...o, description: count(o.list) }));
			const pick = await vscode.window.showQuickPick(options, { placeHolder: 'Collect open questions and follow-ups from which archived chats? Each chat is one Claude run.' });
			if (!pick) return;
			const n = queueForOpenItems(pick.list);
			vscode.window.showInformationMessage(`Reading ${n} archived chat${n === 1 ? '' : 's'} in the background. What they left open appears under their sections.`);
		}),

		vscode.commands.registerCommand('openEditorsTools.unarchiveChat', async (item) => {
			const key = item && item.rowKey;
			if (!key) return;
			archivedChats.remove(key);
			provider.refresh();
		}),

		vscode.commands.registerCommand('openEditorsTools.toggleArchivedChats', () => {
			archivedChats.shown = !archivedChats.shown;
			provider.refresh();
		}),

		vscode.commands.registerCommand('openEditorsTools.removeFromSection', async (item) => {
			const key = item && item.rowKey;
			if (!key) return;
			sectionStore.assign(key, null);
			provider.refresh();
		}),

		vscode.commands.registerCommand('openEditorsTools.newRemoteChat', () => startRemoteInSection(null)),
		vscode.commands.registerCommand('openEditorsTools.newClaudeChatInSection', (item) => {
			const sid = sectionIdOf(item);
			if (sid) return startClaudeInSection(sid);
		}),
		vscode.commands.registerCommand('openEditorsTools.newAntigravityChatInSection', (item) => {
			const sid = sectionIdOf(item);
			if (sid) return startAntigravityInSection(sid);
		}),
		vscode.commands.registerCommand('openEditorsTools.newCodexChatInSection', (item) => {
			const sid = sectionIdOf(item);
			if (sid) return startCodexInSection(sid);
		}),
		vscode.commands.registerCommand('openEditorsTools.newRemoteChatInSection', (item) => {
			const sid = sectionIdOf(item);
			if (sid) return startRemoteInSection(sid);
		}),
		vscode.commands.registerCommand('openEditorsTools.newChatInSection', async (item) => {
			const sectionId = sectionIdOf(item);
			if (!sectionId) return;
			const sec = sectionStore.byId(sectionId);
			const hosts = provider.remote ? provider.remote.hosts() : [];
			const choices = [
				{ label: '$(sparkle) New Claude Chat', description: 'Local Claude Code tab', kind: 'claude' },
				{ label: '$(rocket) New Antigravity Chat', description: 'Antigravity panel', kind: 'antigravity' },
				{ label: '$(hubot) New Codex Agent', description: 'Codex tab or sidebar', kind: 'codex' },
				{
					label: '$(vm) New Remote Chat (VPS)',
					description: hosts.length ? hosts.join(', ') : 'Configure openEditorsTools.remoteHosts',
					kind: 'remote',
				},
			];
			const picked = await vscode.window.showQuickPick(choices, {
				title: `New chat in ${sec ? sec.name : 'section'}`,
				placeHolder: 'Choose which agent to start in this section',
			});
			if (!picked) return;
			if (picked.kind === 'claude') await startClaudeInSection(sectionId);
			else if (picked.kind === 'antigravity') await startAntigravityInSection(sectionId);
			else if (picked.kind === 'codex') await startCodexInSection(sectionId);
			else if (picked.kind === 'remote') await startRemoteInSection(sectionId);
		}),

		vscode.commands.registerCommand('openEditorsTools.newSection', async () => {
			const name = await vscode.window.showInputBox({ prompt: 'Section name', placeHolder: 'e.g. DHL, Slopes, Research', validateInput: (v) => sectionNameProblem(v, null) });
			const trimmed = (name || '').trim();
			if (!trimmed || refuseSectionName(trimmed, null)) return;
			sectionStore.newSection(trimmed);
			provider.refresh();
		}),

		// A section inside the one right-clicked, last among its sections.
		vscode.commands.registerCommand('openEditorsTools.newSectionInside', async (item) => {
			const parentId = sectionIdOf(item);
			if (!parentId) return;
			const name = await vscode.window.showInputBox({ prompt: `Section inside ${sectionName(parentId)}`, placeHolder: 'e.g. ZENCNC, Leads, Research', validateInput: (v) => sectionNameProblem(v, parentId) });
			const trimmed = (name || '').trim();
			if (!trimmed || refuseSectionName(trimmed, parentId)) return;
			sectionStore.newSection(trimmed, parentId);
			provider.refresh();
		}),

		// The keyboard route to what dragging a section does: into another
		// section, or back to the top level. A section never goes into itself
		// or a section inside it.
		vscode.commands.registerCommand('openEditorsTools.moveSectionTo', async (item) => {
			const id = sectionIdOf(item);
			if (!id) return;
			const sec = sectionStore.byId(id);
			const options = sectionStore.inTreeOrder()
				.filter(({ sec: s }) => !sectionStore.isWithin(s.id, id) && s.id !== sec.parent)
				.map(({ sec: s }) => ({ label: s.name, description: s.parent ? `in ${sectionStore.pathOf(s.parent)}` : undefined, id: s.id }));
			if (sec.parent) options.unshift({ label: '$(arrow-up) Top level', id: null, alwaysShow: true });
			if (!options.length) { vscode.window.showInformationMessage(`There is no other section to move ${sec.name} into.`); return; }
			const pick = await vscode.window.showQuickPick(options, { placeHolder: `Move ${sectionName(id)} into a section` });
			if (!pick) return;
			const moved = pick.id ? sectionStore.nest(id, pick.id) : sectionStore.moveToEnd(id);
			if (moved) provider.refresh();
		}),
		vscode.commands.registerCommand('openEditorsTools.moveSectionToTop', async (item) => {
			const id = sectionIdOf(item);
			if (id && sectionStore.moveToEnd(id)) provider.refresh();
		}),
		vscode.commands.registerCommand('openEditorsTools.moveSectionUp', async (item) => {
			const id = sectionIdOf(item);
			if (id && sectionStore.shift(id, -1)) provider.refresh();
		}),
		vscode.commands.registerCommand('openEditorsTools.moveSectionDown', async (item) => {
			const id = sectionIdOf(item);
			if (id && sectionStore.shift(id, 1)) provider.refresh();
		}),

		vscode.commands.registerCommand('openEditorsTools.renameSection', async (item) => {
			const id = item && item.sectionId;
			const sec = sectionStore.state.sections.find((x) => x.id === id);
			if (!sec) return;
			const name = await vscode.window.showInputBox({ prompt: 'Section name', value: sec.name, validateInput: (v) => sectionNameProblem(v, sec.parent || null, id) });
			const trimmed = (name || '').trim();
			if (!trimmed || trimmed === sec.name || refuseSectionName(trimmed, sec.parent || null, id)) return;
			sectionStore.rename(id, trimmed);
			provider.refresh();
		}),

		// The chats are not touched: deleting a folder only releases what was
		// filed in it, and every chat returns to the history list. The sections
		// inside it move up one level, with their chats.
		vscode.commands.registerCommand('openEditorsTools.deleteSection', async (item) => {
			const id = item && item.sectionId;
			const sec = sectionStore.state.sections.find((x) => x.id === id);
			if (!sec) return;
			sectionStore.remove(id);
			provider.refresh();
		}),

		// The keyboard route to what a drag does, for a chat whose row is
		// scrolled out of reach.
		vscode.commands.registerCommand('openEditorsTools.moveChatToSection', async (item) => {
			const key = item && item.rowKey;
			if (!key) return;
			const options = sectionStore.inTreeOrder().map(({ sec }) => ({ label: sec.name, description: sec.parent ? `in ${sectionStore.pathOf(sec.parent)}` : undefined, id: sec.id }));
			options.push({ label: '$(close) No section', id: null, alwaysShow: true });
			const pick = await vscode.window.showQuickPick(options, { placeHolder: 'Move this chat to a section' });
			if (!pick) return;
			sectionStore.assign(key, pick.id);
			provider.refresh();
		}),

		vscode.commands.registerCommand('openEditorsTools.newClaudeChat', async () => {
			if (!vscode.extensions.getExtension('Anthropic.claude-code')) {
				vscode.window.showWarningMessage('This needs the Claude Code extension, which is not installed.');
				return;
			}
			const column = claudeColumn();
			if (column !== null) await focusGroup(column);
			try {
				await openClaudeChatByHand();
			} catch (err) {
				vscode.window.showErrorMessage(`Could not open a new Claude chat — ${err.message}`);
			}
		}),
		vscode.commands.registerCommand('openEditorsTools.openCodexThread', async () => {
			if (!requireCodex()) return;
			const index = new CodexIndex();
			index.refresh();
			// Codex threads rarely carry a `name`; `title` falls back to the first
			// user message, which is a paragraph. Trim it to one readable line and
			// keep the id out of the label — it belongs in the detail row.
			const items = [...index.byId.entries()]
				.filter(([, t]) => !t.archived)
				.sort((a, b) => b[1].lastActivity - a[1].lastActivity)
				.slice(0, 40)
				.map(([id, t]) => ({
					label: threadLabel(t.title),
					description: `${formatAge(t.lastActivity)}${t.model ? ` · ${t.model}` : ''}`,
					detail: id,
					id,
				}));
			if (!items.length) {
				vscode.window.showWarningMessage(`No Codex threads found (source: ${index.source}).`);
				return;
			}
			const picked = await vscode.window.showQuickPick(items, {
				title: 'Open Codex conversation in an editor tab',
				matchOnDetail: true,
			});
			if (!picked) return;
			const uri = codexUri(picked.id);
			try {
				await vscode.commands.executeCommand('openEditorsTools.openCodexHere', picked.id);
			} catch (err) {
				vscode.window.showErrorMessage(`Could not open ${uri.toString()} — ${err.message}`);
			}
		}),
		vscode.commands.registerCommand('openEditorsTools.newCodexChat', newCodexChat),
		// The counterpart to the Codex thread picker: Claude sessions are only
		// reachable from the tree while they are inside the closed-chat window,
		// so this reaches the whole transcript history.
		vscode.commands.registerCommand('openEditorsTools.openClaudeSession', async () => {
			const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
			await index.refresh(folder ? folder.uri.fsPath : null);
			const items = [...index.byFile.values()]
				.filter((entry) => entry.title && entry.sessionId)
				.sort((a, b) => b.lastActivity - a.lastActivity)
				.slice(0, 60)
				.map((entry) => ({
					label: entry.title,
					description: [archivedChats.has(`claude:${entry.sessionId}`) ? 'archived' : null, formatAge(entry.lastActivity), entry.model && entry.model.replace(/^claude-/, ''), costText(index.costOf(entry).total, true)]
						.filter(Boolean).join(' · '),
					detail: entry.sessionId,
					sessionId: entry.sessionId,
				}));
			if (!items.length) {
				vscode.window.showWarningMessage('No Claude session transcripts found for this workspace.');
				return;
			}
			const picked = await vscode.window.showQuickPick(items, {
				title: 'Open Claude session in an editor tab',
				matchOnDescription: true,
				matchOnDetail: true,
			});
			if (picked) await vscode.commands.executeCommand('openEditorsTools.reopenClaudeSession', picked.sessionId);
		}),
		vscode.commands.registerCommand('openEditorsTools.reopenClaudeSession', async (sessionId) => {
			try {
				if ((await openClaudeChatByHand(sessionId)) === false) return;
			} catch (err) {
				vscode.window.showErrorMessage(`Could not reopen session ${sessionId} — ${err.message}`);
				return;
			}
			// Opening a chat on purpose ends its archive.
			const remote = remoteOf(sessionId);
			const key = remote ? `remote:${remote.host}:${sessionId}` : `claude:${sessionId}`;
			if (sessionId && archivedChats.remove(key)) { log(`archive: ${key} reopened, back in the list`); provider.refresh(); }
		}),
		// One palette entry that always brings the panel back, wherever the user
		// dragged the container: VS Code registers workbench.view.extension.<id>
		// for every contributed container, and it opens the container in place.
		vscode.commands.registerCommand('openEditorsTools.showLog', () => output.show(true)),
		// One line per open tab, into the same channel: what the input object
		// is, and whether the scan recognised it. This is the tool for "a chat
		// is open but the panel lists it as closed" — a dragged-out webview
		// view shows up here as input=none with recognised=codex-view or '-'.
		vscode.commands.registerCommand('openEditorsTools.dumpTabs', () => {
			vscode.window.tabGroups.all.forEach((group, i) => {
				group.tabs.forEach((tab, j) => {
					const input = tab.input;
					const recognised = input && typeof input.viewType === 'string' && input.viewType.includes('claudeVSCodePanel') ? 'claude'
						: input && input.viewType === CODEX_VIEW_TYPE ? 'codex'
						: (!input || input.viewType === undefined) && codexViewThreadId(tab.label) !== undefined ? 'codex-view'
						: '-';
					log(`group ${i} tab ${j} label=${tab.label}`
						+ ` input=${input ? (input.constructor && input.constructor.name) || 'object' : 'none'}`
						+ ` viewType=${(input && input.viewType) || '-'}`
						+ ` uri=${input && input.uri ? input.uri.toString() : '-'}`
						+ ` recognised=${recognised} active=${tab.isActive === true}`);
				});
			});
			output.show(true);
		}),
		// Opt-in, sticky: once turned on it survives Claude Code updates, which
		// install a fresh directory and silently shed the override.
		vscode.commands.registerCommand('openEditorsTools.restyleOn', async () => {
			const results = restyle.apply();
			await context.globalState.update('openEditorsTools.restyle', true);
			results.forEach((r) => log(`restyle: ${r.status} — ${r.cssFile}`));
			vscode.window.showInformationMessage('Claude panel restyled. Reload the window to see it.');
		}),
		vscode.commands.registerCommand('openEditorsTools.restyleOff', async () => {
			const results = restyle.revert();
			await context.globalState.update('openEditorsTools.restyle', false);
			results.forEach((r) => log(`restyle: ${r.status} — ${r.cssFile}`));
			vscode.window.showInformationMessage('Claude panel restored to stock. Reload the window.');
		}),
		vscode.commands.registerCommand('openEditorsTools.repairClaude', () => {
			const results = claudeFix.apply();
			results.forEach((r) => log(`claudeFix: ${r.action} — ${r.file}${r.error ? ` (${r.error})` : ''}`));
			const patched = results.filter((r) => r.action === 'patched').length;
			const already = results.filter((r) => r.action === 'already').length;
			const clean = results.filter((r) => r.action === 'clean').length;
			vscode.window.showInformationMessage(
				`Claude Code patches: ${patched} applied, ${already} already patched, ${clean} clean.`
			);
		}),
		vscode.commands.registerCommand('openEditorsTools.unrepairClaude', () => {
			const results = claudeFix.revert();
			results.forEach((r) => log(`claudeFix: ${r.action} — ${r.file}${r.error ? ` (${r.error})` : ''}`));
			const reverted = results.filter((r) => r.action === 'reverted').length;
			vscode.window.showInformationMessage(
				`Claude Code patches reverted: ${reverted} file(s) restored.`
			);
		}),
		vscode.commands.registerCommand('openEditorsTools.showChats', () =>
			vscode.commands.executeCommand('workbench.view.extension.openEditorsToolsChats')),
		vscode.commands.registerCommand('openEditorsTools.showLeaderboard', async () => {
			await vscode.commands.executeCommand('workbench.view.extension.openEditorsToolsChats');
			await vscode.commands.executeCommand('openEditorsTools.leaderboard.focus');
		}),
		vscode.commands.registerCommand('openEditorsTools.setAslApiKey', async () => {
			const key = await vscode.window.showInputBox({
				title: 'AI Stupid Level API key',
				prompt: 'Stored in VS Code SecretStorage. It is never written to settings or git.',
				password: true,
				ignoreFocusOut: true,
			});
			if (!key) return;
			await leaderboard.setApiKey(key);
			vscode.window.showInformationMessage('AI Stupid Level API key saved. Leaderboard refresh queued.');
		}),
		vscode.commands.registerCommand('openEditorsTools.clearAslApiKey', async () => {
			await leaderboard.clearApiKey();
			vscode.window.showInformationMessage('AI Stupid Level API key removed.');
		}),
		vscode.commands.registerCommand('openEditorsTools.leaderboardInfo', async () => {
			const snapshot = leaderboard.getSnapshot();
			snapshot.hasKey = await leaderboard.hasKey();
			const lines = infoLines(snapshot);
			if (!snapshot.hasKey) lines.push('No API key set. Run "Agent View: Set AI Stupid Level API Key".');
			vscode.window.showInformationMessage('Leaderboard', { modal: true, detail: lines.join('\n') });
		}),
		vscode.commands.registerCommand('openEditorsTools.refreshLeaderboard', async () => {
			await leaderboard.refreshNow({ reason: 'manual' });
			leaderboardView.render();
		}),
		// The layout this panel is built for: file tree, then chats, then the
		// chat itself. The panel is the one location VS Code lets us stand up as
		// a column, so the container defaults there and this moves the panel to
		// the left of the editor. Undo is one palette entry away
		// (View: Move Panel to Bottom).
		vscode.commands.registerCommand('openEditorsTools.arrangeLeft', arrangeLeft),
		vscode.commands.registerCommand('openEditorsTools.gatherViews', gatherViews),
		// One click back to the full four-column layout after it drifts:
		// Explorer | Agent View | Claude chats | Codex chats. Every step is
		// best-effort on its own — a failing workbench command must not stop
		// the tab herding behind it.
		vscode.commands.registerCommand('openEditorsTools.arrangeLayout', async () => {
			const step = async (name, fn) => {
				try { await fn(); } catch (err) { log(`arrangeLayout: ${name} failed — ${err.message}`); }
			};
			// Panel to the left with Agent View showing, Explorer sidebar up.
			await step('arrangeLeft', () => arrangeLeft());
			await step('explorer', () => vscode.commands.executeCommand('workbench.view.explorer'));
			// Two side-by-side editor groups, three when the side column holds
			// Claude chats. setEditorLayout folds surplus groups' editors into
			// the survivors; nothing is closed.
			const withSide = claudeTabs().some((t) => isSideTab(t));
			const withCodex = codexTabs().some((t) => t.conversationId);
			const sidePos = withSide ? (withCodex ? 3 : 2) : 0;
			placementsInFlight++;
			try {
			await step('setEditorLayout', () => vscode.commands.executeCommand('vscode.setEditorLayout', {
				orientation: 0,
				groups: withSide ? (withCodex ? [{ size: 0.45 }, { size: 0.25 }, { size: 0.3 }] : [{ size: 0.7 }, { size: 0.3 }]) : [{}, {}],
			}));
			// Claude tabs into column 1, Codex conversation tabs into column 2,
			// side-column chats into column 3. One stray at a time, re-reading
			// tabGroups after every move — each move renumbers the groups the
			// next one needs. The guard caps a host that refuses to move a tab.
			await step('moveTabs', async () => {
				const col = (t) => columnPosition(t.groupIndex);
				const strays = () => claudeTabs().filter((t) => col(t) !== (isSideTab(t) ? sidePos : 1))
					.concat(codexTabs().filter((t) => t.conversationId && col(t) !== 2));
				for (let guard = 0; guard < 100; guard++) {
					const list = strays();
					if (!list.length) break;
					const stray = list[0];
					const isCodex = stray.conversationId !== undefined;
					const want = isCodex ? 2 : (isSideTab(stray) ? sidePos : 1);
					await activateTab(stray.groupIndex, stray.tabIndex);
					await vscode.commands.executeCommand('moveActiveEditor', { to: 'position', by: 'group', value: want });
					// A move that changed nothing (a column that does not exist)
					// would loop forever.
					if (strays().length >= list.length) break;
				}
			});
			} finally { placementsInFlight--; }
			// Land in the Claude column, the left-most one.
			await step('focus', () => focusColumn(1));
		}),
		vscode.commands.registerCommand('openEditorsTools.refreshChats', () => {
			usage.refreshAll();
			usageView.render();
			leaderboard.maybeRefresh('refresh-command');
			leaderboardView.render();
			provider.refresh();
		}),
		vscode.commands.registerCommand('openEditorsTools.focusChat', activateTab),
		vscode.window.tabGroups.onDidChangeTabs(scheduleRefresh),
		vscode.window.tabGroups.onDidChangeTabGroups(scheduleRefresh),
		// A "Mark as Unread" arms when another tab comes to the front, also
		// while the Chats view is hidden and draws nothing.
		vscode.window.tabGroups.onDidChangeTabs(() => provider.armMarks()),
		vscode.window.tabGroups.onDidChangeTabGroups(() => provider.armMarks()),
		// Switching tabs is what clears an unread mark, and it has to feel
		// instant — the 1.5s transcript debounce is for file writes, not clicks.
		vscode.window.tabGroups.onDidChangeTabs(() => provider.refresh()),
		vscode.window.onDidChangeWindowState(() => provider.refresh()),
		// Another tab in front, or another program: no popup is open any more. A
		// tab event also comes when a working chat changes its title.
		vscode.window.tabGroups.onDidChangeTabs(onFrontTab),
		vscode.window.tabGroups.onDidChangeTabGroups(onFrontTab),
		vscode.window.onDidChangeWindowState((e) => { if (e && !e.focused) provider.releaseHover(); }),
		// A tool's item that came while this window was in the back comes now.
		vscode.window.onDidChangeWindowState((e) => {
			if (!e || !e.focused || !openItemsWatcher) return;
			try { notifyToolItems(); } catch (err) { log(`archive: notification failed: ${err && err.message ? err.message : err}`); }
		}),
		{ dispose: () => { pendingSections.clear(); if (pending) clearTimeout(pending); clearInterval(sweep); clearInterval(agySweep); clearInterval(usageTick); clearInterval(renderLog); clearInterval(archiveTick); if (openItemsTimer) clearTimeout(openItemsTimer); if (provider._parkTimer) clearTimeout(provider._parkTimer); leaderboard.dispose(); provider._endHover(); watchers.forEach((w) => w.close()); accountWatchers.forEach((w) => w.close()); if (accountsDebounce) clearTimeout(accountsDebounce); } }
	);
	return { log, beforeWindowGoes: () => (resume ? resume.flush() : undefined) };
}

// Exported so the transcript maths can be checked against real .jsonl files
// outside VS Code by a local test harness.
module.exports = {
	register,
	isRevealing: () => revealing > 0,
	_internal: {
		readTranscript, currentModelOf, rowModelOf, claudeModelName, claudeDefaultModel, pickerModelIds, codexInWindow, projectDirFor, ratesFor, usageContribution, isRoutedModel, samePickerModel, formatAge, formatTokens, formatCost,
		stateOf, withBackground, userRecordEffect, DECORATION, PARSE_STATE_VERSION, liveSessionIds, CodexIndex, codexConversationId,
		liveSessionRecord, endClaudeProcess, claudeProcessOwner, processTools, sideColumnSessions, sideColumnIndex, claudeColumn, loadSideColumn, codexViewColumn, newCodexInTab, claudeState, ClaudeCodeState, titleMatches,
		chatRowKey, isMasterName, isQuietName, placementTarget, sectionStore, pendingSections, PendingSectionQueue, SECTIONS_KEY, remoteNames, chatNames, archivedChats, openItems, archiveScope, openItemText, notifyToolItems, RemoteChats, shellQuote, renameCommand,
		boundTabs, sessionRecords, waitForNewSession, withSessionNameEnv, dropSessionNameEnv, healSessionNameEnv, hasSessionNameEnv, ownClaudeProcess, openClaudeChatByHand, SESSION_NAME_ENV,
		putLaunchSettings, takeLaunchSettings, takeLaunchStart, withLaunchSettings, hasLaunchSettings, launchConflict, launchSettingsMarkFile, resolveClaudeModel,
		serializeState, hydrateState, freshParseState,
		backgroundLaunch, finishedTaskIds, liveBackgroundTasks, formatSpan, BG_TASK_MAX_AGE_MS,
		shellTaskRunning, shellTaskEnded, taskOutputFile, taskDirsFor, taskDirs, processList, hasLiveDescendants,
		taskQuietFor, TASK_QUIET_MS,
		TranscriptIndex, costLine, subagentsFor, promptLabel, readSubagentSummary, threadLabel, SUBAGENT_ACTIVE_MS,
		columnOf, claudeColumn, codexColumn, claudeTabs, codexTabs,
		resolveCodexTarget, openCodexInSidebar, openCodexInEditor, newCodexChat,
		AntigravityIndex, antigravityStateOf, antigravityInWindow, antigravityState, openAntigravityConversation, newAntigravityChat,
	},
};
