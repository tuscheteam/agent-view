#!/usr/bin/env node
// A SessionStart hook of Agent View. It gives a forked Claude chat its first
// message, and a chat that a window reload interrupted its note about the
// reload. Agent View installs it at ~/.claude/agent-view/fork-start.mjs and
// adds it to ~/.claude/settings.json the first time one of the two is needed.
// For every other chat it reads its input and ends at once.
//
// A fork: Agent View leaves the message in ~/.claude/agent-view/fork-messages/
// <session id>.json before the fork opens. Claude Code gives this hook the
// chat's own socket and token (CLAUDE_CODE_MESSAGING_SOCKET,
// CLAUDE_CODE_MESSAGING_TOKEN); a line {"type":"user", ...} after an auth line
// on that socket reaches the chat as a message. The socket may not listen yet
// while the hook runs, so a detached copy of this script delivers it and tries
// again for a while. It writes <session id>.receipt: "sent", or
// "failed: <why>".
//
// A reload (reloadResume.js): the note stands in reload-notes/<session id>.json.
// The hook hands it to the chat as context. Claude Code may go on with the
// interrupted turn by itself. The detached copy watches for that, and sends the
// note as a message when the chat stays idle. Its receipt is "continued",
// "sent" or "failed: <why>".
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MAX_AGE_MS = 30 * 60 * 1000;
const TRY_FOR_MS = 60000;
// How long an interrupted chat may stay idle before the note goes out as a
// message: Claude Code goes on within a second or two when it does so at all.
// A chat whose turn was over never goes on by itself.
const IDLE_MS = { turn: 8000, other: 3000 };
const BUSY_MS = 1000;
const WATCH_FOR_MS = 90000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const forkDir = path.join(claudeDir, 'agent-view', 'fork-messages');
const noteDir = path.join(claudeDir, 'agent-view', 'reload-notes');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } };

// Sends text to the chat this process belongs to. -> the receipt, or null when
// Agent View took the message back.
async function send(text, taken) {
	const sock = process.env.CLAUDE_CODE_MESSAGING_SOCKET;
	const token = process.env.CLAUDE_CODE_MESSAGING_TOKEN;
	if (!sock || !token) return 'failed: Claude Code gave the chat no message socket';
	const payload = `${JSON.stringify({ type: 'auth', token })}\n${JSON.stringify({ type: 'user', message: { role: 'user', content: String(text) } })}\n`;
	const until = Date.now() + TRY_FOR_MS;
	let lastErr = 'no answer';
	for (;;) {
		// Agent View stopped waiting and took the message back: the agent that
		// asked was told it did not arrive, so it must not arrive late.
		if (!fs.existsSync(taken)) return null;
		const ok = await new Promise((resolve) => {
			const c = net.connect(sock, () => { c.end(payload, () => resolve(true)); });
			c.on('error', (err) => { lastErr = err.code || err.message; resolve(false); });
		});
		if (ok) return 'sent';
		if (Date.now() > until) return `failed: the chat's message socket did not answer (${lastErr})`;
		await sleep(500);
	}
}

function finish(dir, sid, receipt) {
	if (!receipt) return;
	if (!receipt.startsWith('failed')) { try { fs.unlinkSync(path.join(dir, `${sid}.taken`)); } catch (_) { /* gone */ } }
	try { fs.writeFileSync(path.join(dir, `${sid}.receipt`), receipt); } catch (_) { /* nobody reads it */ }
}

async function deliver(sid) {
	const taken = path.join(forkDir, `${sid}.taken`);
	const msg = readJson(taken);
	finish(forkDir, sid, msg ? await send(msg.text, taken) : 'failed: the message could not be read');
}

// Claude Code's own record of the chat's newest process, or null. Its status
// is busy, idle or waiting (the chat needs its user).
function recordOf(sid) {
	const dir = path.join(claudeDir, 'sessions');
	let names = [];
	try { names = fs.readdirSync(dir); } catch (_) { /* none */ }
	let best = null;
	for (const name of names) {
		if (!name.endsWith('.json')) continue;
		const rec = readJson(path.join(dir, name));
		if (rec && rec.sessionId === sid && (!best || (rec.startedAt || 0) > (best.startedAt || 0))) best = rec;
	}
	return best;
}

async function wake(sid) {
	const taken = path.join(noteDir, `${sid}.taken`);
	const note = readJson(taken);
	if (!note) { finish(noteDir, sid, 'failed: the note could not be read'); return; }
	const until = Date.now() + WATCH_FOR_MS;
	const need = note.why === 'turn' ? IDLE_MS.turn : IDLE_MS.other;
	let since = Date.now();
	let was = null;
	for (;;) {
		if (!fs.existsSync(taken)) return;
		const { status } = recordOf(sid) || {};
		const works = status === 'busy' || status === 'waiting';
		if (works !== was) { was = works; since = Date.now(); }
		const late = Date.now() > until;
		// An interrupted turn runs again. A chat whose turn was over works only
		// when its user wrote meanwhile; it gets the message after that.
		if (works && (late || (note.why === 'turn' && Date.now() - since >= BUSY_MS))) { finish(noteDir, sid, 'continued'); return; }
		// A chat that waits for others gets its message once they are up again.
		const held = note.hold && !fs.existsSync(path.join(noteDir, `${sid}.go`));
		if (!works && (late || (!held && Date.now() - since >= need))) break;
		await sleep(250);
	}
	finish(noteDir, sid, await send(note.text, taken));
}

// The rename takes the file for this one start: a second start of the same
// chat finds nothing. A process older than the file is one the reload is about
// to end: it leaves the note to the process that comes after it.
function take(dir, sid) {
	const file = path.join(dir, `${sid}.json`);
	try {
		if (Date.now() - fs.statSync(file).mtimeMs >= MAX_AGE_MS) return false;
		if (dir === noteDir) {
			const { at, until } = readJson(file) || {};
			const { startedAt, entrypoint } = recordOf(sid) || {};
			if ((until && Date.now() > until) || (startedAt && startedAt < at)) return false;
			// Somebody resumed the chat in a terminal: it is theirs.
			if (entrypoint && entrypoint !== 'claude-vscode') return false;
		}
		fs.renameSync(file, path.join(dir, `${sid}.taken`));
		return true;
	} catch (_) { return false; }
}

const later = (what, sid) => spawn(process.execPath, [fileURLToPath(import.meta.url), what, sid], {
	detached: true, stdio: 'ignore', windowsHide: true, env: process.env,
}).unref();

const [, , mode, modeSid] = process.argv;
if (mode === '--deliver') {
	if (UUID_RE.test(String(modeSid))) await deliver(modeSid);
} else if (mode === '--wake') {
	if (UUID_RE.test(String(modeSid))) await wake(modeSid);
} else {
	let input = '';
	process.stdin.setEncoding('utf8');
	for await (const chunk of process.stdin) input += chunk;
	let sid = null;
	try { sid = JSON.parse(input).session_id; } catch (_) { /* not a hook call */ }
	if (sid && UUID_RE.test(String(sid))) {
		if (take(forkDir, sid)) later('--deliver', sid);
		if (take(noteDir, sid)) {
			const note = readJson(path.join(noteDir, `${sid}.taken`));
			later('--wake', sid);
			if (note && note.text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: String(note.text) } }));
		}
	}
}
