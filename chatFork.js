const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

// Forking a chat: a new chat that carries the whole conversation of another
// chat so far and goes on from there on its own. The original stays as it is.
//
// Claude: Claude Code's own fork (`--resume <id> --fork-session`) writes the
// copy only together with a new message, and its VS Code panel forks only
// from its own page. Agent View writes the copy itself, in the form the CLI
// writes it (tried 2026-12-18 with 2.1.351): the conversation's messages with
// their uuids kept and the new session id in sessionId, plus the
// file-history snapshots of those messages. The new chat then opens like any
// earlier chat, by its session id. A chat that is working is forked at its
// last finished answer.
//
// A fork's first message: Claude Code hands every process it starts a socket
// and a token (CLAUDE_CODE_MESSAGING_SOCKET, CLAUDE_CODE_MESSAGING_TOKEN),
// through which a line {"type":"user", ...} after an auth line reaches the
// chat as a message of its user. Only the chat's own child processes get the
// token, so a SessionStart hook (tools/fork-start.mjs) looks for a message
// waiting under the session's id and delivers it.

// A turn that ended with an answer. tool_use and an unfinished stream (null)
// are not one.
const TURN_ENDS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);
const CHAIN_TYPES = new Set(['user', 'assistant', 'attachment', 'system', 'progress']);
// A message waiting for a fork that never started is gone after this long.
const MESSAGE_MAX_AGE_MS = 30 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The conversation as Claude Code resumes it: from the newest message of the
// main thread back to the first one, across compactions (a compact boundary
// has no parent and points back with logicalParentUuid). Oldest first.
function mainChain(objs) {
	const byUuid = new Map();
	let leaf = null;
	for (const o of objs) {
		if (!o || !o.uuid || !CHAIN_TYPES.has(o.type) || o.isSidechain) continue;
		byUuid.set(o.uuid, o);
		leaf = o;
	}
	const chain = [];
	const seen = new Set();
	for (let cur = leaf; cur && !seen.has(cur.uuid);) {
		seen.add(cur.uuid);
		chain.push(cur);
		const up = cur.parentUuid || (cur.logicalParentUuid || null);
		cur = up ? byUuid.get(up) : null;
	}
	return chain.reverse();
}

// The chain up to the newest finished answer: its last assistant line whose
// turn ended. -1 when the chat has none.
function lastAnswerIndex(chain) {
	for (let i = chain.length - 1; i >= 0; i--) {
		const o = chain[i];
		if (o.type === 'assistant' && o.message && TURN_ENDS.has(o.message.stop_reason)) return i;
	}
	return -1;
}

// The lines of a transcript one by one, without holding the file (a long
// chat's transcript runs to hundreds of MB). onLine(raw, index) returning
// false stops the read.
async function eachLine(file, onLine) {
	const stream = fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 1 << 20 });
	const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
	let i = 0;
	try {
		for await (const raw of rl) {
			if ((await onLine(raw, i++)) === false) break;
		}
	} finally {
		rl.close();
		stream.destroy();
	}
}

// What a fork carries: the conversation's lines (Claude Code rebuilds the
// thread from all of them: parallel tool calls and their results hang off
// side branches, and a compaction keeps some messages word for word), and
// the file-history records of its messages. Request logs, titles, owner and
// queue records belong to the original session.
const COPY_TYPES = new Set([...CHAIN_TYPES, 'summary']);
const HISTORY_TYPES = new Set(['file-history-snapshot', 'file-history-delta']);
const AGENT_ID_RE = /\\?"agentId\\?"\s*:\s*\\?"([A-Za-z0-9_-]+)/g;

// Writes the fork's transcript beside the original's. cut: end at the last
// finished answer (the chat is working). Returns { file, sessionId, messages,
// cut, subagents, backups } or throws with a reason a person can read.
async function forkClaudeTranscript({ srcFile, newSessionId = crypto.randomUUID(), name = null, cut = false }) {
	if (!srcFile || !fs.existsSync(srcFile)) throw new Error('the chat has no transcript to fork yet');
	const srcId = path.basename(srcFile, '.jsonl');
	// First pass: the thread's shape, to find where a cut ends.
	const shape = [];
	const lastPos = new Map();
	await eachLine(srcFile, (raw, i) => {
		if (!raw.includes('"uuid"')) return;
		let o;
		try { o = JSON.parse(raw); } catch (_) { return; }
		if (!o || !o.uuid || !CHAIN_TYPES.has(o.type) || o.isSidechain) return;
		lastPos.set(o.uuid, i);
		shape.push({
			uuid: o.uuid, type: o.type, parentUuid: o.parentUuid || null, logicalParentUuid: o.logicalParentUuid || null,
			message: { stop_reason: o.message && o.message.stop_reason },
		});
	});
	const chain = mainChain(shape);
	if (!chain.length) throw new Error('the chat has no messages to fork yet');
	let endPos = Infinity;
	let wasCut = false;
	if (cut) {
		const at = lastAnswerIndex(chain);
		if (at === -1) throw new Error('the chat has no finished answer yet; fork it once it has answered');
		wasCut = at < chain.length - 1;
		endPos = lastPos.get(chain[at].uuid);
	}
	// Second pass: every conversation line up to there, under the new id.
	const file = path.join(path.dirname(srcFile), `${newSessionId}.jsonl`);
	const fh = await fs.promises.open(file, 'wx');
	let messages = 0;
	const agentIds = new Set();
	try {
		let buf = name ? `${JSON.stringify({ type: 'custom-title', customTitle: name, sessionId: newSessionId })}\n` : '';
		await eachLine(srcFile, async (raw, i) => {
			if (i > endPos) return false;
			let o;
			try { o = JSON.parse(raw); } catch (_) { return; }
			if (!o || o.isSidechain) return;
			if (HISTORY_TYPES.has(o.type)) {
				buf += `${raw}\n`;
			} else if (COPY_TYPES.has(o.type)) {
				const copy = o.sessionId ? { ...o, sessionId: newSessionId } : o;
				if (o.requestId && !o.requestSessionId) copy.requestSessionId = srcId;
				buf += `${JSON.stringify(copy)}\n`;
				if (o.uuid) messages++;
				if (raw.includes('agentId')) for (const m of raw.matchAll(AGENT_ID_RE)) agentIds.add(m[1]);
			}
			if (buf.length > (1 << 20)) { await fh.write(buf); buf = ''; }
		});
		if (buf) await fh.write(buf);
	} finally {
		await fh.close();
	}
	const subagents = copySubagents(srcFile, newSessionId, agentIds);
	const backups = await copyFileHistory(srcFile, srcId, newSessionId);
	return { file, sessionId: newSessionId, messages, cut: wasCut, subagents, backups };
}

// The file backups behind rewind (~/.claude/file-history/<session>/), so the
// fork can rewind to a point before the fork. Backups are written once and
// never changed, so a hard link serves; a copy where links do not work.
async function copyFileHistory(srcFile, srcId, newSessionId) {
	const projects = path.dirname(path.dirname(srcFile));
	if (path.basename(projects) !== 'projects') return 0;
	const from = path.join(path.dirname(projects), 'file-history', srcId);
	let names;
	try { names = await fs.promises.readdir(from); } catch (_) { return 0; }
	const to = path.join(path.dirname(projects), 'file-history', newSessionId);
	await fs.promises.mkdir(to, { recursive: true });
	let n = 0;
	for (const f of names) {
		const a = path.join(from, f);
		const b = path.join(to, f);
		try {
			await fs.promises.link(a, b);
			n++;
		} catch (_) {
			try { await fs.promises.copyFile(a, b); n++; } catch (_) { /* a folder or gone */ }
		}
	}
	return n;
}

// The transcripts of the subagents the kept conversation started, so the
// fork's rows can open them. Their times stay, so a finished subagent does
// not read as running in the fork.
function copySubagents(srcFile, newSessionId, agentIds) {
	const srcDir = path.join(path.dirname(srcFile), path.basename(srcFile, '.jsonl'), 'subagents');
	let names;
	try { names = fs.readdirSync(srcDir); } catch (_) { return 0; }
	const dstDir = path.join(path.dirname(srcFile), newSessionId, 'subagents');
	let n = 0;
	for (const name of names) {
		const m = /^agent-(.+)\.jsonl$/.exec(name);
		if (!m || !agentIds.has(m[1])) continue;
		for (const f of [name, `agent-${m[1]}.meta.json`]) {
			const from = path.join(srcDir, f);
			try {
				const st = fs.statSync(from);
				fs.mkdirSync(dstDir, { recursive: true });
				fs.copyFileSync(from, path.join(dstDir, f));
				fs.utimesSync(path.join(dstDir, f), st.atime, st.mtime);
				if (f === name) n++;
			} catch (_) { /* no meta file */ }
		}
	}
	return n;
}

// ── The first message of a fork ────────────────────────────────────────────
function messagesDirIn(claudeDir) {
	return path.join(claudeDir, 'agent-view', 'fork-messages');
}

function writeForkMessage(claudeDir, sessionId, text) {
	if (!UUID_RE.test(sessionId)) throw new Error('not a session id');
	const dir = messagesDirIn(claudeDir);
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${sessionId}.json`);
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify({ text: String(text), at: Date.now() }));
	fs.renameSync(tmp, file);
	return file;
}

// What the hook left: 'sent', 'failed: <why>', or null while nothing came.
function forkMessageReceipt(claudeDir, sessionId) {
	try { return fs.readFileSync(path.join(messagesDirIn(claudeDir), `${sessionId}.receipt`), 'utf8').trim() || null; } catch (_) { return null; }
}

function dropForkMessage(claudeDir, sessionId) {
	for (const ext of ['.json', '.taken', '.receipt']) {
		try { fs.unlinkSync(path.join(messagesDirIn(claudeDir), `${sessionId}${ext}`)); } catch (_) { /* gone */ }
	}
}

// Old leftovers: a message whose fork never started, receipts nobody read.
function sweepForkMessages(claudeDir, now = Date.now()) {
	const dir = messagesDirIn(claudeDir);
	let names;
	try { names = fs.readdirSync(dir); } catch (_) { return; }
	for (const name of names) {
		const file = path.join(dir, name);
		try { if (now - fs.statSync(file).mtimeMs > MESSAGE_MAX_AGE_MS) fs.unlinkSync(file); } catch (_) { /* gone */ }
	}
}

// ── The SessionStart hook in ~/.claude/settings.json ──────────────────────
const HOOK_MARK = 'agent-view/fork-start.mjs';

function hookCommand(nodeExe, script, viaElectron) {
	const q = (p) => `"${String(p).replace(/\\/g, '/')}"`;
	return `${viaElectron ? 'ELECTRON_RUN_AS_NODE=1 ' : ''}${q(nodeExe)} ${q(script)}`;
}

function hasForkHook(settings) {
	const list = settings && settings.hooks && settings.hooks.SessionStart;
	return Array.isArray(list) && list.some((m) => m && Array.isArray(m.hooks) && m.hooks.some((h) => h && typeof h.command === 'string' && h.command.includes(HOOK_MARK)));
}

// Adds the hook once, or puts the current command in place of an older one
// of ours. A settings file that is not plain JSON is left alone: the answer
// says why the message could not be delivered.
function ensureForkHook(claudeDir, command) {
	// A linked settings.json stays a link: the write goes to its target.
	let file = path.join(claudeDir, 'settings.json');
	try { file = fs.realpathSync(file); } catch (_) { /* not there yet */ }
	let settings = {};
	let text = null;
	try { text = fs.readFileSync(file, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
	if (text !== null && text.trim()) {
		try { settings = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (_) {
			throw new Error(`${file} is not plain JSON, so Agent View cannot add the hook that delivers a fork's first message`);
		}
	}
	if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error(`${file} does not hold a settings object`);
	const hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
	const list = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : [];
	let found = false;
	let changed = false;
	for (const m of list) {
		if (!m || !Array.isArray(m.hooks)) continue;
		for (const h of m.hooks) {
			if (!h || typeof h.command !== 'string' || !h.command.includes(HOOK_MARK)) continue;
			found = true;
			if (h.command !== command) { h.command = command; changed = true; }
		}
	}
	if (!found) { list.push({ hooks: [{ type: 'command', command, timeout: 10 }] }); changed = true; }
	if (!changed) return false;
	settings.hooks = { ...hooks, SessionStart: list };
	const tmp = `${file}.agent-view-${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
	fs.renameSync(tmp, file);
	return true;
}

// The hook script beside chats.mjs, rewritten only when its text changed.
function installHookScript(source, claudeDir) {
	const target = path.join(claudeDir, 'agent-view', 'fork-start.mjs');
	const text = fs.readFileSync(source, 'utf8');
	try { if (fs.readFileSync(target, 'utf8') === text) return target; } catch (_) { /* not there yet */ }
	fs.mkdirSync(path.dirname(target), { recursive: true });
	const tmp = `${target}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, text);
	fs.renameSync(tmp, target);
	return target;
}

// node on PATH, or null.
function findNode(env = process.env) {
	const names = process.platform === 'win32' ? ['node.exe'] : ['node'];
	for (const dir of String(env.PATH || env.Path || '').split(path.delimiter)) {
		if (!dir) continue;
		for (const n of names) {
			const f = path.join(dir.replace(/^"|"$/g, ''), n);
			try { if (fs.statSync(f).isFile()) return f; } catch (_) { /* not here */ }
		}
	}
	return null;
}

// ── Antigravity ───────────────────────────────────────────────────────────
// Where Antigravity's hub forks a conversation (ForkConversation takes the
// step to fork at, and refuses a step that is a user message). working: the
// chat is at work, so the fork ends at its last finished answer. Returns the
// step index, or -1 when there is none.
function antigravityForkStep(transcriptFile, working) {
	let text;
	try { text = fs.readFileSync(transcriptFile, 'utf8'); } catch (_) { return -1; }
	let lastStep = -1;
	let lastSource = null;
	let lastAnswer = -1;
	for (const raw of text.split('\n')) {
		if (!raw.trim()) continue;
		let s;
		try { s = JSON.parse(raw); } catch (_) { continue; }
		const idx = Number(s.step_index);
		if (!Number.isInteger(idx)) continue;
		if (idx >= lastStep) { lastStep = idx; lastSource = s.source || null; }
		// An answer that also calls tools is mid-turn: its calls have not run.
		const calls = Array.isArray(s.tool_calls) && s.tool_calls.length > 0;
		if (s.source === 'MODEL' && s.type === 'PLANNER_RESPONSE' && !calls && typeof s.content === 'string' && s.content.trim()) lastAnswer = Math.max(lastAnswer, idx);
	}
	if (!working && lastStep !== -1 && lastSource !== 'USER_EXPLICIT') return lastStep;
	return lastAnswer;
}

// A name with lowercase letters and not one capital ("backend search fix").
// A master chat names the chats it opens this way, and the Chats list shows
// such a chat without the colour of its status. A script without letter case
// (Thai, Chinese) never counts as lowercase.
function isQuietName(label) {
	const text = String((label && typeof label === 'object' ? label.label : label) || '');
	return /\p{Ll}/u.test(text) && !/[\p{Lu}\p{Lt}]/u.test(text);
}

// The fork of a lowercase chat keeps a lowercase name, so it stays quiet too.
function forkName(name) {
	const base = String(name || 'Chat').replace(/\s+/g, ' ').trim() || 'Chat';
	const suffix = isQuietName(base) ? ' (fork)' : ' (Fork)';
	const full = `${base}${suffix}`;
	return full.length <= 80 ? full : `${base.slice(0, 80 - suffix.length).trimEnd()}${suffix}`;
}

module.exports = {
	mainChain, lastAnswerIndex, forkClaudeTranscript, copySubagents,
	messagesDirIn, writeForkMessage, forkMessageReceipt, dropForkMessage, sweepForkMessages,
	hookCommand, hasForkHook, ensureForkHook, installHookScript, findNode, HOOK_MARK,
	antigravityForkStep, forkName, isQuietName, TURN_ENDS, UUID_RE,
};
