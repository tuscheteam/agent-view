#!/usr/bin/env node
// The chats of Agent View, for an agent. A Claude chat that steers other chats
// runs this to see the chat list the way Tom sees it, to open a new Claude chat
// in a section under a name, to rename or move a chat, and to archive a chat
// that finished. Antigravity chats are opened, sent messages, read and
// waited for through it too. Agent View installs this file at
// ~/.claude/agent-view/chats.mjs; run that copy, which always matches the
// Agent View that answers.
//
//   node chats.mjs list [--archived]
//   node chats.mjs new --name "review studio" [--section "CAD ENGINE" | --no-section] [--model "<model>"] [--effort <effort>]
//   node chats.mjs new --kind antigravity --name "<name>" [--section ... | --no-section] [--model "<model>" [--effort <effort>]] [--message-file <file>]
//   node chats.mjs new --host <machine> --name "<name>" --message-file <file> [--section ... | --no-section] [--model "<model>"] [--effort <effort>]
//   node chats.mjs send --chat "<name or id>" --message-file <file>
//   node chats.mjs read --chat "<name or id>" [--last N]
//   node chats.mjs wait --chat "<name or id>" [--until idle] [--timeout <minutes>]
//   node chats.mjs rename --chat "<name or session id>" --name "<new name>"
//   node chats.mjs move --chat "<name or session id>" (--section "<section>" | --no-section)
//   node chats.mjs move --chat "<name or session id>" --host <machine> [--leave-files]
//   node chats.mjs archive --chat "<name or session id>"
//   node chats.mjs fork --chat "<name or id>" [--name "<name>"] [--section "<section>" | --no-section] [--message-file <file>]
//   node chats.mjs items list [--open] [--all]
//   node chats.mjs items done <id> | dismiss <id> | reopen <id>
//   node chats.mjs items recheck [--dry-run]
//   node chats.mjs section new --name "<name>" [--parent "<section>"]
//   node chats.mjs section move --section "<section>" (--parent "<section>" | --top)
//   node chats.mjs section rename --section "<section>" --name "<new name>"
//   node chats.mjs section delete --section "<section>"
//
// items is the list of open items in the Chats view: what archived chats left
// open. list shows this workspace's items with their ids, closed ones with
// who closed them and why; --open leaves the closed ones out, --all adds
// other workspaces. done and dismiss tick an item off, as the buttons in the
// view do, and reopen brings one back (Agent View then never closes it by
// itself again). An id may be shortened to its first characters. recheck
// holds every open item against what happened since (the end of its chat,
// pull requests and releases, what other chats wrote) and closes what is
// settled; it also runs by itself after each archived chat. --dry-run only
// says what it would close. Exit 4 when the recheck still runs after 4 minutes.
//
// Sections can sit inside sections. A section inside another one is named
// by its path, "SIDEPROJECTS/ZENCNC", or by its own name when no other
// section has that name; list shows the sections inside a section indented
// below it. section new makes one (inside --parent), section move puts one
// into another (--parent) or back to the top level (--top), with its chats
// and the sections inside it. section delete removes a section that holds
// no chat of the list any more: its archived chats then belong to no
// section, and the sections inside it move up one level. Agent View 0.16.24
// or later answers these.
//
// archive does what the Archive click in the Chats view does. A chat that
// works, or that waits for an answer, stays; a chat never archives itself.
// list leaves archived chats out; --archived shows them, marked.
//
// fork opens a new chat that carries the whole conversation of a Claude or
// Antigravity chat so far and goes on by itself; the original stays as it
// is. A chat at work is forked at its last finished answer. The fork lands in
// the original's section under "<name> (Fork)" unless --section, --no-section
// or --name say otherwise. With --message-file the fork starts on that
// message at once (exit 6 when that message did not arrive). Afterwards it is
// a chat like any other: SendMessage or send reach it, archive files it away.
//
// A new chat starts on the model and effort the settings give every chat,
// unless --model and --effort say otherwise. A Claude chat takes a model of
// its model menu by id or label ("Fable 5.2"), a family name (fable, opus,
// sonnet, haiku) or a Claude model id, and an effort of low, medium, high,
// xhigh or max. The chat can still switch with /model and /effort, and its
// subagents keep the effort they are spawned with. Max is the exception:
// Claude Code allows it only for one process, so it holds for the chat's
// whole process and for every subagent it starts. A chat at work gets both
// back after a window reload. An Antigravity model carries its effort in
// its name: "Gemini Carbon (High)", or "Gemini Carbon" with --effort high.
// list shows what each chat runs on, from its newest answer. Agent View
// 0.16.31 or later answers these.
//
// A new Claude chat opens empty; give it its first message with SendMessage
// to the address the answer names. Antigravity chats take their messages
// through send (a chat at work gets it when its turn ends), read gives their
// last answers, and wait returns once the chat is done (exit 0), asks a
// question (exit 3), the time is up (exit 4) or its turn stopped without an
// answer (exit 5). Add --json for the raw answer.
//
// Chats on another machine (openEditorsTools.remoteHosts; list names it):
// SendMessage does not reach them. new --host starts one there on its first
// message, and send, read and wait work as for Antigravity chats; the chat is
// told which chat wrote. It works on when this PC is off. wait answers 3 when
// it asks something: the user answers in its tab. move --host sends a chat of
// this PC there: its branches are pushed, and it stops when files are not
// committed, unless --leave-files says that they stay here. Agent View 0.16.45
// or later answers these.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const PROTOCOL = 1;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const TIMEOUT_MS = { items: 20000, list: 20000, new: 60000, 'new-claude': 60000, 'new-antigravity': 60000, 'new-antigravity-effort': 60000, rename: 20000, move: 20000, archive: 20000, section: 20000, send: 30000, read: 20000, fork: 180000, 'new-remote': 120000, 'move-to-host': 60000 };
// wait asks for the chat's state this often, and wants the same answer
// twice: a message queued behind a turn starts a moment after that turn ends.
const WAIT_POLL_MS = 5000;
const WAIT_DEFAULT_MIN = 60;
// How long a request may wait for a window to take it; how long the tool
// waits in all while the window that took it keeps working; how fresh that
// window's sign of work must be.
const CLAIM_WAIT_MS = 20000;
const HARD_CAP_MS = 5 * 60 * 1000;
// A long transcript is looked through and sent.
const MOVE_CAP_MS = 40 * 60 * 1000;
const BEAT_FRESH_MS = 8000;

function usage(message) {
	if (message) process.stderr.write(`${message}\n\n`);
	process.stderr.write([
		'usage:',
		'  node chats.mjs list [--archived]',
		'  node chats.mjs new --name "<name>" [--section "<section>" | --no-section] [--model "<model>"] [--effort <effort>]',
		'      --model: a model of the model menu by id or label ("Fable 5.2"), fable, opus, sonnet, haiku, or a Claude model id',
		'      --effort: low, medium, high, xhigh or max; the chat can still switch with /model and /effort,',
		'               except at max, which also holds for every subagent of the chat',
		'  node chats.mjs new --kind antigravity --name "<name>" [--section "<section>" | --no-section] [--model "<model>" [--effort <effort>]] [--message-file <file>]',
		'      --model "Gemini Carbon (High)", or --model "Gemini Carbon" --effort high',
		'  node chats.mjs new --host <machine> --name "<name>" --message-file <file> [--section "<section>" | --no-section] [--model "<model>"] [--effort <effort>]',
		'  node chats.mjs send --chat "<name or id>" --message-file <file>      (Antigravity chats, chats on another machine)',
		'  node chats.mjs read --chat "<name or id>" [--last N]                 (the same chats)',
		'  node chats.mjs wait --chat "<name or id>" [--until idle] [--timeout <minutes>]   (the same chats)',
		'  node chats.mjs rename --chat "<name or session id>" --name "<new name>"',
		'  node chats.mjs move --chat "<name or session id>" (--section "<section>" | --no-section)',
		'  node chats.mjs move --chat "<name or session id>" --host <machine> [--leave-files]',
		'  node chats.mjs archive --chat "<name or session id>"',
		'  node chats.mjs fork --chat "<name or id>" [--name "<name>"] [--section "<section>" | --no-section] [--message-file <file>]',
		'  node chats.mjs items list [--open] [--all]                           (the open items of archived chats)',
		'  node chats.mjs items done <id> | dismiss <id> | reopen <id>',
		'  node chats.mjs items recheck [--dry-run]                             (close what got settled since)',
		'  node chats.mjs section new --name "<name>" [--parent "<section>"]',
		'  node chats.mjs section move --section "<section>" (--parent "<section>" | --top)',
		'  node chats.mjs section rename --section "<section>" --name "<new name>"',
		'  node chats.mjs section delete --section "<section>"                  (a section whose chats are all archived)',
		'  a section inside another one: "SIDEPROJECTS/ZENCNC", or its own name when no other section has it',
		'  add --json for the raw answer',
		'',
	].join('\n'));
	process.exit(2);
}

function parseArgs(argv) {
	const op = argv[0];
	const opts = { json: false };
	// What follows items or section without dashes: its command and an item's id.
	const rest = [];
	for (let i = 1; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--json') opts.json = true;
		else if (a === '--no-section') opts.noSection = true;
		else if (a === '--archived') opts.archived = true;
		else if (a === '--open') opts.open = true;
		else if (a === '--all') opts.all = true;
		else if (a === '--dry-run') opts.dryRun = true;
		else if (a === '--top') opts.top = true;
		else if (a === '--leave-files') opts.leaveFiles = true;
		else if ((op === 'items' || op === 'section') && !a.startsWith('--')) rest.push(a);
		else if (['--name', '--section', '--parent', '--chat', '--kind', '--host', '--model', '--effort', '--message-file', '--last', '--until', '--timeout'].includes(a)) {
			if (i + 1 >= argv.length) usage(`${a} needs a value`);
			opts[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[++i];
		} else usage(`unknown argument ${a}`);
	}
	return { op, opts, rest };
}

function claudeDir() {
	return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ask(op, args) {
	const dir = path.join(claudeDir(), 'agent-view', 'requests');
	fs.mkdirSync(dir, { recursive: true });
	const id = `${Date.now().toString(36)}-${crypto.randomBytes(5).toString('hex')}`;
	const req = {
		v: PROTOCOL,
		id,
		op,
		args,
		at: Date.now(),
		from: {
			sessionId: process.env.CLAUDE_CODE_SESSION_ID || null,
			cwd: process.cwd(),
			pid: process.pid,
		},
	};
	const file = path.join(dir, `${id}.json`);
	const tmp = `${file}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(req));
	fs.renameSync(tmp, file);
	const answerFile = path.join(dir, `${id}.result.json`);
	const readAnswer = () => {
		let text = null;
		try { text = fs.readFileSync(answerFile, 'utf8'); } catch (_) { return null; }
		try { fs.unlinkSync(answerFile); } catch (_) { /* swept */ }
		return JSON.parse(text);
	};
	// A window claims the request by creating this file exclusively, and
	// touches it while it works. The tool creates it itself to give up, so no
	// window carries the request out afterwards.
	const claimFile = path.join(dir, `${id}.claim`);
	const lastBeat = () => { try { return fs.statSync(claimFile).mtimeMs; } catch (_) { return null; } };
	const started = Date.now();
	const soft = started + (TIMEOUT_MS[op] || 20000);
	const hard = started + (op === 'move-to-host' ? MOVE_CAP_MS : HARD_CAP_MS);
	let taken = false;
	for (;;) {
		await sleep(150);
		const answer = readAnswer();
		if (answer) return answer;
		const now = Date.now();
		if (!taken) {
			if (fs.existsSync(claimFile)) taken = true;
			else if (now >= started + CLAIM_WAIT_MS) {
				let fd = null;
				try { fd = fs.openSync(claimFile, 'wx'); } catch (_) { taken = true; continue; } // a window took it this moment
				fs.closeSync(fd);
				// The claim stays while the request file does: without it, a
				// window would still carry the request out.
				let gone = true;
				try { fs.unlinkSync(file); } catch (err) { gone = err.code === 'ENOENT'; }
				if (gone) { try { fs.unlinkSync(claimFile); } catch (_) { /* swept */ } }
				return { ok: false, error: 'no Agent View window answered. Agent View 0.16.15 or later must run in an open VS Code window (reload the window after an update).' };
			} else continue;
		}
		if (now < soft) continue;
		const beat = lastBeat();
		if (beat !== null && now - beat < BEAT_FRESH_MS && now < hard) continue;
		const last = readAnswer();
		if (last) return last;
		return { ok: false, error: beat === null ? 'Agent View took the request but did not answer in time.' : 'the Agent View window that took the request stopped answering.' };
	}
}

function pad(text, width) {
	const s = String(text);
	return s.length >= width ? `${s} ` : s + ' '.repeat(width - s.length);
}

function describe(chat) {
	const parts = [chat.state || ''];
	if (chat.host) {
		parts.push(chat.reach ? `on ${chat.host}, reached with send, read and wait` : `on ${chat.host}`);
	} else if (chat.kind === 'claude') {
		parts.push(chat.address ? `SendMessage to "${chat.address}"` : 'not running, SendMessage cannot reach it');
	} else if (chat.kind === 'antigravity') {
		parts.push('antigravity chat, reached with send, read and wait');
	} else {
		parts.push(`${chat.kind} chat, SendMessage cannot reach it`);
	}
	// What it runs on, from its newest answer (Agent View 0.16.31 or later).
	const on = [chat.model ? `model ${chat.model}` : null, chat.effort ? `effort ${chat.effort}` : null].filter(Boolean).join(', ');
	if (on) parts.push(on);
	if (chat.id) parts.push(`id ${chat.id}`);
	if (chat.archived) parts.push('archived');
	if (chat.self) parts.push('this is you');
	return parts.filter(Boolean).join(' | ');
}

function printList(answer) {
	const chats = answer.chats || [];
	const width = Math.min(48, Math.max(12, ...chats.map((c) => String(c.name).length + 2)));
	const lines = [];
	// A window from 0.16.24 on sends the sections as a tree: a section inside
	// another one is listed below it, indented, and its chats below that.
	const tree = Array.isArray(answer.tree) ? answer.tree : (answer.sections || []).map((name) => ({ id: null, name, path: name, depth: 0 }));
	for (const sec of tree) {
		const indent = '  '.repeat(sec.depth || 0);
		lines.push(`${indent}Section ${sec.name}`);
		const inSec = chats.filter((c) => (sec.id && c.sectionId !== undefined ? c.sectionId === sec.id : c.section === sec.path));
		const inner = tree.some((t) => t.parent && t.parent === sec.id);
		if (!inSec.length && !inner) lines.push(`${indent}  (empty)`);
		for (const c of inSec) lines.push(`${indent}  ${pad(c.name, width)}${describe(c)}`);
	}
	const loose = chats.filter((c) => !c.section);
	if (loose.length) {
		lines.push('No section');
		for (const c of loose) lines.push(`  ${pad(c.name, width)}${describe(c)}`);
	}
	const hidden = answer.archivedHidden || 0;
	if (hidden) lines.push(`${hidden} archived chat${hidden === 1 ? '' : 's'} left out; --archived shows them.`);
	process.stdout.write(`${lines.join('\n')}\n`);
}

const dayOf = (at) => (at ? new Date(at).toISOString().slice(0, 10) : '');
function itemLines(it) {
	const where = [it.section, it.chat].filter(Boolean).join(' | ');
	const state = it.status === 'open'
		? (it.heldUntil ? `  waits until ${it.heldUntil}` : it.reopened ? '  opened again by hand' : '')
		: `  ${it.status}${it.closedBy ? ` by ${it.closedBy}` : ''}${it.closedAt ? ` ${dayOf(it.closedAt)}` : ''}`;
	const lines = [`  ${it.id}  ${pad(it.kind, 9)}${it.date || '          '}  ${where}${state}`, `      ${it.text}`];
	if (it.status !== 'open' && it.closedWhy) lines.push(`      why: ${it.closedWhy}`);
	return lines;
}

function printItems(a) {
	const lines = [];
	const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
	if (a.action === 'list') {
		const open = (a.items || []).filter((it) => it.status === 'open');
		const closed = (a.items || []).filter((it) => it.status !== 'open');
		lines.push(`Open items: ${open.length}`);
		for (const it of open) lines.push(...itemLines(it));
		if (closed.length) {
			lines.push(`Closed: ${closed.length}`);
			for (const it of closed) lines.push(...itemLines(it));
		}
		if (a.elsewhere && !opts.all) lines.push(`${count(a.elsewhere, 'open item', 'open items')} of other workspaces left out; --all shows them.`);
	} else if (a.action === 'recheck') {
		if (a.running) {
			process.stdout.write('The recheck still runs. items list shows what it closed once it is through.\n');
			process.exit(4);
		}
		const closed = a.closed || [];
		const held = a.held || [];
		const stay = a.open - closed.length - held.length;
		lines.push(`Rechecked ${count(a.open, 'open item', 'open items')}: ${closed.length} ${a.dryRun ? 'would close' : 'closed'}, ${count(held.length, 'waits', 'wait')} for a later day, ${count(stay, 'stays', 'stay')} open.`);
		for (const it of closed) lines.push(`  ${it.id}  ${[it.section, it.chat].filter(Boolean).join(' | ')}`, `      ${it.text}`, `      why: ${it.why}`);
		if (a.failed) lines.push(`${count(a.failed, 'item', 'items')} could not be checked, because the model run failed, and stayed open.`);
		if (closed.length && !a.dryRun) lines.push('An item closed by mistake comes back with: items reopen <id>');
	} else {
		const it = a.item || {};
		const word = a.action === 'done' ? 'done' : a.action === 'dismiss' ? 'dismissed' : 'open again';
		lines.push(a.already ? `Item ${it.id} was ${a.action === 'reopen' ? 'open' : word} already.` : `Item ${it.id} is ${word}: ${it.text}`);
	}
	process.stdout.write(`${lines.join('\n')}\n`);
}

const { op, opts, rest } = parseArgs(process.argv.slice(2));
if (!op || !['list', 'new', 'send', 'read', 'wait', 'rename', 'move', 'archive', 'fork', 'items', 'section'].includes(op)) usage(op ? `unknown command ${op}` : null);

// The text of --message-file: a file, or - for standard input.
function messageFrom(file) {
	let text;
	try { text = file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(file, 'utf8'); } catch (err) {
		usage(`cannot read the message file ${file}: ${err.code || err.message}`);
	}
	if (!text.trim()) usage(`the message file ${file} is empty`);
	return text;
}
const allowed = {
	list: ['archived'], new: ['name', 'section', 'noSection', 'kind', 'model', 'effort', 'messageFile', 'host'], send: ['chat', 'messageFile'],
	read: ['chat', 'last'], wait: ['chat', 'until', 'timeout'], rename: ['chat', 'name'], move: ['chat', 'section', 'noSection', 'host', 'leaveFiles'], archive: ['chat'],
	fork: ['chat', 'name', 'section', 'noSection', 'messageFile'], items: ['open', 'all', 'dryRun'], section: ['name', 'section', 'parent', 'top'],
};
for (const key of Object.keys(opts)) {
	if (key === 'json' || allowed[op].includes(key)) continue;
	usage(`--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} does not go with ${op}`);
}

let args;
if (op === 'list') args = {};
if (op === 'new') {
	if (!opts.name || !opts.name.trim()) usage('new needs --name');
	if (opts.section && opts.noSection) usage('give --section or --no-section, not both');
	const kind = opts.kind ? opts.kind.trim().toLowerCase() : 'claude';
	if (kind !== 'claude' && kind !== 'antigravity') usage('--kind is claude or antigravity');
	if (opts.host !== undefined && !opts.host.trim()) usage('--host is empty');
	if (opts.host && kind !== 'claude') usage('--host starts Claude chats only');
	if (opts.host && !opts.messageFile) usage('a chat on another machine starts on its first message: give --message-file');
	if (kind === 'claude' && opts.messageFile && !opts.host) usage('--message-file goes with --kind antigravity; a Claude chat gets its first message by SendMessage');
	if (opts.model !== undefined && !opts.model.trim()) usage('--model is empty');
	if (opts.effort !== undefined && !EFFORTS.includes(opts.effort.trim().toLowerCase())) usage(`--effort is one of ${EFFORTS.join(', ')}`);
	if (kind === 'antigravity' && opts.effort && !opts.model) usage('an Antigravity chat takes its effort with its model: give --model too, e.g. --model "Gemini Carbon" --effort high');
	args = { name: opts.name.trim(), section: opts.noSection ? null : (opts.section ? opts.section.trim() : undefined) };
	if (opts.model) args.model = opts.model.trim();
	if (opts.effort) args.effort = opts.effort.trim().toLowerCase();
	if (opts.host) { args.host = opts.host.trim(); args.message = messageFrom(opts.messageFile); }
	if (kind === 'antigravity') {
		args.kind = 'antigravity';
		if (opts.messageFile) args.message = messageFrom(opts.messageFile);
	}
}
if (op === 'send') {
	if (!opts.chat || !opts.chat.trim() || !opts.messageFile) usage('send needs --chat and --message-file');
	args = { chat: opts.chat.trim(), message: messageFrom(opts.messageFile) };
}
let lastN = 1;
if (op === 'read') {
	if (!opts.chat || !opts.chat.trim()) usage('read needs --chat');
	if (opts.last !== undefined) {
		lastN = Number(opts.last);
		if (!Number.isInteger(lastN) || lastN < 0 || lastN > 50) usage('--last is a whole number from 0 to 50');
	}
	args = { chat: opts.chat.trim(), last: lastN };
}
let waitMs = WAIT_DEFAULT_MIN * 60000;
if (op === 'wait') {
	if (!opts.chat || !opts.chat.trim()) usage('wait needs --chat');
	if (opts.until !== undefined && opts.until.trim().toLowerCase() !== 'idle') usage('--until knows only idle');
	if (opts.timeout !== undefined) {
		const min = Number(opts.timeout);
		if (!Number.isFinite(min) || min <= 0) usage('--timeout is a number of minutes above 0');
		waitMs = min * 60000;
	}
	args = { chat: opts.chat.trim(), last: 0 };
}
if (op === 'rename') {
	if (!opts.chat || !opts.name || !opts.name.trim()) usage('rename needs --chat and --name');
	args = { chat: opts.chat.trim(), name: opts.name.trim() };
}
if (op === 'move') {
	if (!opts.chat) usage('move needs --chat');
	if (opts.host !== undefined) {
		if (!opts.host.trim()) usage('--host is empty');
		if (opts.section || opts.noSection) usage('move goes to a --host or to a --section, one at a time; the chat keeps its section');
		args = { chat: opts.chat.trim(), host: opts.host.trim(), leaveFiles: !!opts.leaveFiles };
	} else {
		if (opts.leaveFiles) usage('--leave-files goes with --host');
		if (!opts.section && !opts.noSection) usage('move needs --section, --no-section or --host');
		args = { chat: opts.chat.trim(), section: opts.noSection ? null : opts.section.trim() };
	}
}
if (op === 'archive') {
	if (!opts.chat || !opts.chat.trim()) usage('archive needs --chat');
	args = { chat: opts.chat.trim() };
}
if (op === 'fork') {
	if (!opts.chat || !opts.chat.trim()) usage('fork needs --chat');
	if (opts.section && opts.noSection) usage('give --section or --no-section, not both');
	if (opts.name !== undefined && !opts.name.trim()) usage('--name is empty');
	args = { chat: opts.chat.trim() };
	if (opts.name) args.name = opts.name.trim();
	if (opts.noSection) args.section = null;
	else if (opts.section) args.section = opts.section.trim();
	if (opts.messageFile) args.message = messageFrom(opts.messageFile);
}
if (op === 'items') {
	const action = rest[0] || 'list';
	if (!['list', 'done', 'dismiss', 'reopen', 'recheck'].includes(action)) usage(`unknown items command ${action}`);
	const takesId = action === 'done' || action === 'dismiss' || action === 'reopen';
	if (takesId && rest.length !== 2) usage(`items ${action} needs the id of one item; items list shows the ids`);
	if (!takesId && rest.length > 1) usage(`items ${action} takes no ${rest[1]}`);
	if ((opts.open || opts.all) && action !== 'list') usage('--open and --all go with items list');
	if (opts.dryRun && action !== 'recheck') usage('--dry-run goes with items recheck');
	args = { action };
	if (takesId) args.id = rest[1];
	if (opts.open) args.open = true;
	if (opts.all) args.all = true;
	if (opts.dryRun) args.dryRun = true;
}
if (op === 'section') {
	const action = rest[0];
	if (!['new', 'move', 'rename', 'delete'].includes(action) || rest.length !== 1) usage('section knows: new, move, rename, delete');
	const need = { new: ['name'], move: ['section'], rename: ['section', 'name'], delete: ['section'] }[action];
	for (const key of need) if (!opts[key] || !opts[key].trim()) usage(`section ${action} needs --${key}`);
	const fits = { new: ['name', 'parent'], move: ['section', 'parent', 'top'], rename: ['section', 'name'], delete: ['section'] }[action];
	for (const key of ['name', 'section', 'parent', 'top']) if (opts[key] !== undefined && !fits.includes(key)) usage(`--${key} does not go with section ${action}`);
	if (action === 'move' && !opts.parent === !opts.top) usage('section move needs --parent or --top, not both');
	args = { action };
	for (const key of ['name', 'section', 'parent']) if (opts[key]) args[key] = opts[key].trim();
	if (opts.top) args.top = true;
}
// wait: the chat's state again and again, through read, until it is done
// twice in a row, stopped without an answer twice in a row, asks a question,
// or the time is up. After the first answer it asks by the chat's id, so a
// second chat under the same name does not end the wait.
async function waitFor() {
	const deadline = Date.now() + waitMs;
	let before = null;
	const req = { ...args };
	for (;;) {
		const a = await ask('read', req);
		if (!a.ok) return { answer: a, code: 1 };
		if (a.id) req.chat = a.id;
		if (a.question) return { answer: { ...a, waited: 'question' }, code: 3 };
		const now = a.done ? 'done' : a.stopped ? 'stopped' : null;
		if (now === 'done' && before === 'done') return { answer: { ...a, waited: 'done' }, code: 0 };
		if (now === 'stopped' && before === 'stopped') return { answer: { ...a, waited: 'stopped' }, code: 5 };
		before = now;
		if (Date.now() + WAIT_POLL_MS > deadline) return { answer: { ...a, waited: 'timeout' }, code: 4 };
		await sleep(WAIT_POLL_MS);
	}
}

let answer;
let exitCode = 0;
if (op === 'wait') ({ answer, code: exitCode } = await waitFor());
// Their own request names, for the same reason as below.
else if ((op === 'new' || op === 'move') && args.host) {
	const name = op === 'new' ? 'new-remote' : 'move-to-host';
	answer = await ask(name, args);
	if (!answer.ok && String(answer.error).includes(`unknown request "${name}"`)) answer.error = 'the Agent View window that answered is older than 0.16.45 and knows no --host; reload that window after the update';
}
// Its own request name: a window from before 0.16.21 refuses it instead of
// opening a Claude chat. With an effort it is new-antigravity-effort: a
// window from before 0.16.31 reads no effort and would open the chat on the
// model as named.
else if (op === 'new' && args.kind === 'antigravity' && args.effort) {
	answer = await ask('new-antigravity-effort', args);
	if (!answer.ok && /unknown request "new-antigravity-effort"/.test(String(answer.error))) {
		answer.error = 'the Agent View window that answered is older than 0.16.31 and reads no --effort; reload that window after the update, or name the full model such as --model "Gemini Carbon (High)"';
	}
} else if (op === 'new' && args.kind === 'antigravity') answer = await ask('new-antigravity', args);
// The same for a Claude chat on a model or an effort: a window from before
// 0.16.31 would open it on the defaults.
else if (op === 'new' && (args.model || args.effort)) {
	answer = await ask('new-claude', args);
	if (!answer.ok && /unknown request "new-claude"/.test(String(answer.error))) {
		answer.error = 'the Agent View window that answered is older than 0.16.31 and cannot start a chat on a model or an effort; reload that window after the update, or leave out --model and --effort';
	}
} else answer = await ask(op, args);
// Archived chats stay out of the list unless asked for, as in the Chats view.
if (op === 'list' && answer.ok && !opts.archived && Array.isArray(answer.chats)) {
	const kept = answer.chats.filter((c) => !c.archived);
	answer.archivedHidden = answer.chats.length - kept.length;
	answer.chats = kept;
}
if (opts.json) {
	process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
	process.exit(!answer.ok ? 1 : (op === 'fork' && answer.messageError ? 6 : (op === 'items' && answer.running ? 4 : exitCode)));
}
if (!answer.ok) {
	process.stderr.write(`Agent View: ${answer.error}\n`);
	process.exit(1);
}
const stateLine = (a) => {
	const what = a.hubAlive === false ? 'cannot be checked: Antigravity\'s hub does not answer'
		: a.question ? 'asks a question and waits for an answer'
		: a.running ? 'is working'
		: a.done ? 'is done'
		: a.stopped ? 'stopped without an answer to its newest message (cancelled, or a model error)' : 'is idle';
	return `"${a.name}" ${what} (${a.runState || 'no run state'}).`;
};
if (op === 'list') printList(answer);
if (op === 'items') printItems(answer);
if (op === 'new' && answer.kind === 'antigravity') {
	const where = answer.section ? `in section ${answer.section}` : 'outside any section';
	process.stdout.write(`Opened the Antigravity chat "${answer.name}" ${where} (id ${answer.id}${answer.model ? `, model ${answer.model}` : ''}).\n`);
	process.stdout.write(answer.started ? 'It works on its first message; wait and read give its answer.\n' : 'It waits for its first message: use send.\n');
} else if (op === 'new' && answer.host) {
	process.stdout.write(`Started the Claude chat "${answer.name}" on ${answer.host} ${answer.section ? `in section ${answer.section}` : 'outside any section'} (id ${answer.id}${answer.model ? `, model ${answer.model}` : ''}${answer.effort ? `, effort ${answer.effort}` : ''}).\nIt works on its first message; wait and read give its answer.\n`);
} else if (op === 'new') {
	const where = answer.section ? `in section ${answer.section}` : 'outside any section';
	const on = [answer.model ? `model ${answer.model}` : null, answer.effort ? `effort ${answer.effort}` : null].filter(Boolean).map((s) => `, ${s}`).join('');
	process.stdout.write(`Opened the Claude chat "${answer.name}" ${where} (session ${answer.sessionId}${on}).\n`);
	if (answer.warning) process.stdout.write(`Note: ${answer.warning}.\n`);
	else if (answer.effort === 'max') process.stdout.write('Note: effort max holds for the whole chat and for every subagent it starts; /effort cannot change it.\n');
	process.stdout.write(answer.address
		? `It waits for its first message: SendMessage to "${answer.address}".\n`
		: 'Its process has no address yet; run list in a few seconds.\n');
}
if (op === 'send') {
	process.stdout.write(answer.queued
		? `Queued for "${answer.name}": it is working and takes the message when its turn ends.\n`
		: `Sent to "${answer.name}".\n`);
}
if (op === 'read') {
	process.stdout.write(`${stateLine(answer)}\n`);
	const replies = answer.replies || [];
	if (lastN && !replies.length) process.stdout.write('It has no answer yet.\n');
	for (const r of replies) {
		const at = r.at ? new Date(r.at).toISOString().replace('T', ' ').slice(0, 19) : 'unknown time';
		process.stdout.write(`\n--- answer of ${at} UTC${r.model ? `, ${r.model}` : ''} ---\n${r.text.replace(/\s+$/, '')}\n`);
	}
}
if (op === 'wait') {
	if (answer.waited === 'timeout') process.stdout.write(`The time is up. ${stateLine(answer)}\n`);
	else process.stdout.write(`${stateLine(answer)}${answer.waited === 'done' ? ' Read its answer with read.' : ''}\n`);
	process.exit(exitCode);
}
if (op === 'rename') process.stdout.write(`Renamed "${answer.from}" to "${answer.name}".\n`);
if (op === 'archive') {
	if (answer.already) process.stdout.write(`"${answer.name}" was archived already.\n`);
	else process.stdout.write(`Archived "${answer.name}".${answer.collecting ? ' Its digest and open items are collected in the background.' : ''}\n`);
}
if (op === 'fork') {
	const where = answer.section ? `in section ${answer.section}` : 'outside any section';
	const kindName = answer.kind === 'antigravity' ? 'Antigravity chat' : 'Claude chat';
	process.stdout.write(`Forked "${answer.from}" into the ${kindName} "${answer.name}" ${where} (id ${answer.id}).\n`);
	if (answer.cut) process.stdout.write(`"${answer.from}" was working: the fork ends at its last finished answer.\n`);
	if (answer.started) process.stdout.write('It works on its first message.\n');
	else if (answer.messageError) process.stdout.write(`Its first message did not arrive: ${answer.messageError}.\n`);
	if (answer.kind === 'antigravity') process.stdout.write('Reach it with send, read and wait.\n');
	else process.stdout.write(answer.address ? `SendMessage reaches it as "${answer.address}".\n` : 'Its process has no address yet; run list in a few seconds.\n');
	if (answer.messageError) process.exit(6);
}
if (op === 'section') {
	const a = answer;
	if (a.action === 'new') process.stdout.write(`Made the section ${a.section}.\n`);
	else if (a.action === 'move') process.stdout.write(a.already ? `${a.section} was there already.\n` : `Moved the section ${a.from} to ${a.section}.\n`);
	else if (a.action === 'rename') process.stdout.write(`Renamed the section ${a.from} to ${a.section}.\n`);
	else if (a.action === 'delete') {
		const parts = [];
		if (a.archived) parts.push(`${a.archived === 1 ? 'its archived chat belongs' : `its ${a.archived} archived chats belong`} to no section now`);
		if (a.inner) parts.push(`${a.inner === 1 ? 'the section inside it moved' : `the ${a.inner} sections inside it moved`} up one level`);
		process.stdout.write(`Deleted the section ${a.section}${parts.length ? `: ${parts.join(', and ')}` : ''}.\n`);
	}
}
if (op === 'move' && answer.host) {
	process.stdout.write(`Moved "${answer.name}" to ${answer.host} (id ${answer.id} there). Reach it with send, read and wait.\n`);
	if (answer.pushed.length) process.stdout.write(`Pushed first: ${answer.pushed.join(', ')}.\n`);
	if (answer.left.length) process.stdout.write(`Only on this PC: ${answer.left.join(', ')}.\n`);
	if (answer.unpushed.length) process.stdout.write(`Commits on the main branch that were not pushed, only on this PC: ${answer.unpushed.join(', ')}.\n`);
} else if (op === 'move') process.stdout.write(`Moved "${answer.name}" ${answer.section ? `to section ${answer.section}` : 'out of its section'}.\n`);
