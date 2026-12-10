#!/usr/bin/env node
// The chats of Agent View, for an agent. A Claude chat that steers other chats
// runs this to see the chat list the way Tom sees it, to open a new Claude chat
// in a section under a name, and to rename or move a chat. Agent View installs
// this file at ~/.claude/agent-view/chats.mjs; run that copy, which always
// matches the Agent View that answers.
//
//   node chats.mjs list
//   node chats.mjs new --name "REVIEW STUDIO" [--section "CAD ENGINE" | --no-section]
//   node chats.mjs rename --chat "<name or session id>" --name "<new name>"
//   node chats.mjs move --chat "<name or session id>" (--section "<section>" | --no-section)
//
// Add --json for the raw answer. A new chat opens empty; give it its first
// message with SendMessage to the address the answer names.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const PROTOCOL = 1;
const TIMEOUT_MS = { list: 20000, new: 60000, rename: 20000, move: 20000 };
// How long a request may wait for a window to take it; how long the tool
// waits in all while the window that took it keeps working; how fresh that
// window's sign of work must be.
const CLAIM_WAIT_MS = 20000;
const HARD_CAP_MS = 5 * 60 * 1000;
const BEAT_FRESH_MS = 8000;

function usage(message) {
	if (message) process.stderr.write(`${message}\n\n`);
	process.stderr.write([
		'usage:',
		'  node chats.mjs list',
		'  node chats.mjs new --name "<name>" [--section "<section>" | --no-section]',
		'  node chats.mjs rename --chat "<name or session id>" --name "<new name>"',
		'  node chats.mjs move --chat "<name or session id>" (--section "<section>" | --no-section)',
		'  add --json for the raw answer',
		'',
	].join('\n'));
	process.exit(2);
}

function parseArgs(argv) {
	const op = argv[0];
	const opts = { json: false };
	for (let i = 1; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--json') opts.json = true;
		else if (a === '--no-section') opts.noSection = true;
		else if (a === '--name' || a === '--section' || a === '--chat') {
			if (i + 1 >= argv.length) usage(`${a} needs a value`);
			opts[a.slice(2)] = argv[++i];
		} else usage(`unknown argument ${a}`);
	}
	return { op, opts };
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
	const hard = started + HARD_CAP_MS;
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
	if (chat.kind === 'claude') {
		parts.push(chat.address ? `SendMessage to "${chat.address}"` : 'not running, SendMessage cannot reach it');
	} else {
		parts.push(`${chat.kind} chat, SendMessage cannot reach it`);
	}
	if (chat.id) parts.push(`id ${chat.id}`);
	if (chat.self) parts.push('this is you');
	return parts.filter(Boolean).join(' | ');
}

function printList(answer) {
	const chats = answer.chats || [];
	const width = Math.min(48, Math.max(12, ...chats.map((c) => String(c.name).length + 2)));
	const sections = answer.sections || [];
	const lines = [];
	for (const sec of sections) {
		lines.push(`Section ${sec}`);
		const inSec = chats.filter((c) => c.section === sec);
		if (!inSec.length) lines.push('  (empty)');
		for (const c of inSec) lines.push(`  ${pad(c.name, width)}${describe(c)}`);
	}
	const loose = chats.filter((c) => !c.section);
	if (loose.length) {
		lines.push('No section');
		for (const c of loose) lines.push(`  ${pad(c.name, width)}${describe(c)}`);
	}
	process.stdout.write(`${lines.join('\n')}\n`);
}

const { op, opts } = parseArgs(process.argv.slice(2));
if (!op || !['list', 'new', 'rename', 'move'].includes(op)) usage(op ? `unknown command ${op}` : null);

let args;
if (op === 'list') args = {};
if (op === 'new') {
	if (!opts.name || !opts.name.trim()) usage('new needs --name');
	if (opts.section && opts.noSection) usage('give --section or --no-section, not both');
	args = { name: opts.name.trim(), section: opts.noSection ? null : (opts.section ? opts.section.trim() : undefined) };
}
if (op === 'rename') {
	if (!opts.chat || !opts.name || !opts.name.trim()) usage('rename needs --chat and --name');
	args = { chat: opts.chat.trim(), name: opts.name.trim() };
}
if (op === 'move') {
	if (!opts.chat) usage('move needs --chat');
	if (!opts.section && !opts.noSection) usage('move needs --section or --no-section');
	args = { chat: opts.chat.trim(), section: opts.noSection ? null : opts.section.trim() };
}

const answer = await ask(op, args);
if (opts.json) {
	process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
	process.exit(answer.ok ? 0 : 1);
}
if (!answer.ok) {
	process.stderr.write(`Agent View: ${answer.error}\n`);
	process.exit(1);
}
if (op === 'list') printList(answer);
if (op === 'new') {
	const where = answer.section ? `in section ${answer.section}` : 'outside any section';
	process.stdout.write(`Opened the Claude chat "${answer.name}" ${where} (session ${answer.sessionId}).\n`);
	process.stdout.write(answer.address
		? `It waits for its first message: SendMessage to "${answer.address}".\n`
		: 'Its process has no address yet; run list in a few seconds.\n');
}
if (op === 'rename') process.stdout.write(`Renamed "${answer.from}" to "${answer.name}".\n`);
if (op === 'move') process.stdout.write(`Moved "${answer.name}" ${answer.section ? `to section ${answer.section}` : 'out of its section'}.\n`);
