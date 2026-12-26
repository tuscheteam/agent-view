'use strict';
// What people and agents said in a transcript, without what the tools printed.
// archiveItems.js makes its digest of an archived chat with it, and
// tools/read-chats.cjs the readable version of every chat.
const fs = require('fs');
const readline = require('readline');

const cap = (text, n) => (text.length > n ? `${text.slice(0, n)} …[${text.length - n} more characters]` : text);
const oneLine = (text) => String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();

// What the harness adds to a user's message: not something the user wrote.
function cleanUserText(text) {
	let s = String(text || '');
	s = without(s, /<system-reminder>/g, /<\/system-reminder>/g);
	s = without(s, /<ide_[a-z_]{1,40}>/g, /<\/ide_[a-z_]{1,40}>/g);
	s = s.replace(/<browser_instruction>[\s\S]*?(<\/browser_instruction>|$)/g, '');
	return without(s, /<command-message>/g, /<\/command-message>/g).trim();
}
// The text without what stands from an open tag to the next close tag. A text
// with a thousand open tags and no close one is still read once.
function without(text, open, close) {
	let out = '';
	let at = 0;
	for (;;) {
		open.lastIndex = at;
		const a = open.exec(text);
		if (!a) break;
		close.lastIndex = open.lastIndex;
		if (!close.exec(text)) break;
		out += text.slice(at, a.index);
		at = close.lastIndex;
	}
	return at ? out + text.slice(at) : text;
}
// What stands between them, each time.
function between(text, open, end) {
	const out = [];
	open.lastIndex = 0;
	for (let m; (m = open.exec(text));) {
		const to = text.indexOf(end, open.lastIndex);
		if (to === -1) break;
		out.push(text.slice(open.lastIndex, to));
		open.lastIndex = to + end.length;
	}
	return out;
}

const HARNESS_TURN = /^(<task-notification|\[SYSTEM NOTIFICATION|<local-command|<command-name>|<bash-(input|stdout|stderr)>|Caveat: The messages below)/;

function toolHint(input) {
	if (!input || typeof input !== 'object') return oneLine(input);
	return oneLine(input.description || input.file_path || input.pattern || input.command || input.skill || input.query || input.prompt || '');
}

// A parser takes one record and pushes { who, at, text } parts. who is
// 'user' (typed by the person), 'peer' (sent by a chat that steers this one),
// 'answer' (the user's choice in a question dialog), 'agent', 'tool' or
// 'summary' (the harness's own summary of earlier turns).
function claudeParser() {
	const questions = new Set();
	const state = { cwd: null, questions };
	// A message that came while the chat was working stands in the transcript as
	// an attachment, and at times a second time as a message.
	const push = (row, parts) => {
		const late = !!(row && row.type === 'attachment');
		const a = row && row.type === 'attachment' ? row.attachment : null;
		if (a && a.type === 'queued_command' && a.commandMode === 'prompt') row = { ...row, type: 'user', isMeta: !!a.isMeta, origin: a.origin, timestamp: a.timestamp || row.timestamp, message: { content: a.prompt } };
		const from = parts.length;
		read(row, parts);
		if (!row || row.type !== 'user') return;
		for (let i = from; i < parts.length;) {
			const p = parts[i];
			const seen = (p.who === 'user' || p.who === 'peer') && parts.slice(Math.max(0, from - 40), from).some((x) => (late || x.late) && x.who === p.who && x.text === p.text && Math.abs(x.at - p.at) < 3600000);
			if (seen) parts.splice(i, 1); else { if (late) p.late = true; i++; }
		}
	};
	const read = (row, parts) => {
		if (!row || row.isSidechain) return;
		const msg = row.message;
		const at = Date.parse(row.timestamp || '') || 0;
		if (row.isMeta) {
			// A chat that another chat opened and steers gets its task as a
			// message from that chat, not from the user. It counts like a user
			// turn: without it such a chat would read as one nobody wrote in.
			// A subagent's report arrives the same way and is not one.
			const text = msg && typeof msg.content === 'string' ? msg.content : '';
			if (row.type !== 'user') return;
			const peer = /<cross-session-message\b[^>]*>([\s\S]*?)(<\/cross-session-message>|$)/.exec(text);
			if (peer) {
				if (peer[1].trim()) parts.push({ who: 'peer', at, text: peer[1].trim() });
				return;
			}
			// The task a fork gets when it starts comes without the tag
			// (2026-12-20). A subagent's report has a tag of its own.
			const origin = row.origin && typeof row.origin === 'object' ? row.origin : {};
			if (origin.kind !== 'peer' || origin.handback || /<agent-message\b/.test(text)) return;
			const body = text.replace(/^Another Claude session sent a message:\s*/, '').trim();
			if (body) parts.push({ who: 'peer', at, text: body });
			return;
		}
		if (row.cwd && !state.cwd) state.cwd = row.cwd;
		if (!msg) return;
		const blocks = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : Array.isArray(msg.content) ? msg.content : [];
		if (row.type === 'user') {
			for (const b of blocks) {
				if (!b) continue;
				if (b.type === 'tool_result' && questions.has(b.tool_use_id)) {
					const text = typeof b.content === 'string' ? b.content : (Array.isArray(b.content) ? b.content.filter((c) => c && c.type === 'text').map((c) => c.text).join('\n') : '');
					if (text.trim()) parts.push({ who: 'answer', at, text: text.trim() });
					continue;
				}
				if (b.type !== 'text' || !b.text) continue;
				const text = cleanUserText(b.text);
				if (!text || HARNESS_TURN.test(text)) continue;
				parts.push({ who: row.isCompactSummary ? 'summary' : 'user', at, text });
			}
		} else if (row.type === 'assistant') {
			// A line the harness wrote itself ("API Error: …") has no request id,
			// and a fork does not mark it as copied.
			const from = parts.length;
			for (const b of blocks) {
				if (!b) continue;
				if (b.type === 'text' && b.text && b.text.trim()) parts.push({ who: 'agent', at, text: b.text.trim() });
				else if (b.type === 'tool_use' && b.name === 'AskUserQuestion') {
					questions.add(b.id);
					const asked = ((b.input && b.input.questions) || []).map((q) => {
						const options = (q.options || []).map((o) => o && o.label).filter(Boolean).join(' | ');
						return `${q.question}${options ? ` [${options}]` : ''}`;
					}).join('\n');
					if (asked) parts.push({ who: 'agent', at, text: `Question to the user:\n${asked}`, keep: true });
				} else if (b.type === 'tool_use' && b.name === 'SendMessage' && b.input && typeof b.input.message === 'string' && b.input.message.trim()) {
					// The report to the chat that steers this one is often the
					// only place that says what was finished.
					parts.push({ who: 'agent', at, text: `Message to another chat:\n${b.input.message.trim()}`, keep: true });
				} else if (b.type === 'tool_use') {
					parts.push({ who: 'tool', at, text: `${b.name}: ${toolHint(b.input)}` });
				}
			}
			if (!row.requestId) for (let i = from; i < parts.length; i++) parts[i].synthetic = true;
		}
	};
	return { push, state };
}

function codexParser() {
	const state = { cwd: null };
	const push = (row, parts) => {
		if (!row || row.type !== 'response_item' || !row.payload) return;
		const p = row.payload;
		const at = Date.parse(row.timestamp || '') || 0;
		const textOf = (content) => (Array.isArray(content) ? content : []).map((c) => (c && typeof c.text === 'string' ? c.text : '')).filter(Boolean).join('\n').trim();
		if (p.type === 'message' && p.role === 'user') {
			const text = textOf(p.content);
			if (!state.cwd) {
				const cwd = /<cwd>([^<]+)<\/cwd>/.exec(text);
				if (cwd) state.cwd = cwd[1];
			}
			// Codex sends the project rules and the environment as user turns.
			if (!text || /^(<[a-z_]+[ >]|# AGENTS\.md instructions)/.test(text)) return;
			parts.push({ who: 'user', at, text });
		} else if (p.type === 'message' && p.role === 'assistant') {
			const text = textOf(p.content);
			if (text) parts.push({ who: 'agent', at, text });
		} else if (p.type === 'agent_message') {
			const text = textOf(p.content);
			if (text) parts.push({ who: 'tool', at, text: `agent ${oneLine(p.author)}: ${oneLine(text)}` });
		} else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
			parts.push({ who: 'tool', at, text: `${p.name}: ${oneLine(p.arguments || p.input)}` });
		}
	};
	return { push, state };
}

function antigravityParser() {
	const state = { cwd: null };
	const push = (row, parts) => {
		if (!row || !row.type) return;
		const at = Date.parse(row.created_at || '') || 0;
		const text = typeof row.content === 'string' ? row.content.trim() : '';
		if (row.type === 'USER_INPUT') {
			if (text) parts.push({ who: 'user', at, text });
		} else if (row.type === 'PLANNER_RESPONSE') {
			if (text) parts.push({ who: 'agent', at, text });
			for (const call of row.tool_calls || []) {
				if (call && call.name) parts.push({ who: 'tool', at, text: `${call.name}: ${toolHint(call.args)}` });
			}
		} else if (row.type === 'CHECKPOINT') {
			if (text) parts.push({ who: 'summary', at, text });
		}
	};
	return { push, state };
}

function parserFor(kind) {
	if (kind === 'codex') return codexParser();
	if (kind === 'antigravity') return antigravityParser();
	return claudeParser();
}

// Streamed: a transcript can be hundreds of megabytes.
async function readParts(file, kind) {
	const parser = parserFor(kind);
	const parts = [];
	const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
	for await (const line of rl) {
		if (!line) continue;
		let row;
		try { row = JSON.parse(line); } catch (_) { continue; }
		try { parser.push(row, parts); } catch (_) { /* a record shape this reader does not know */ }
	}
	// A loop: a long chat has more parts than a call takes arguments.
	let firstAt = 0;
	let lastAt = 0;
	for (const p of parts) {
		if (!p.at) continue;
		if (!firstAt || p.at < firstAt) firstAt = p.at;
		if (p.at > lastAt) lastAt = p.at;
	}
	return {
		parts,
		cwd: parser.state.cwd,
		firstAt,
		lastAt,
		userTurns: parts.filter((p) => p.who === 'user' || p.who === 'peer').length,
	};
}

const stamp = (at) => (at ? new Date(at).toISOString().slice(0, 16).replace('T', ' ') : '');
const dayOf = (at) => (at ? new Date(at).toISOString().slice(0, 10) : '');

function renderParts(parts, level) {
	const out = [];
	for (const p of parts) {
		if (p.who === 'user') out.push(`\n=== USER ${stamp(p.at)} ===\n${cap(p.text, level.user)}`);
		else if (p.who === 'peer') out.push(`\n=== ANOTHER CHAT that steers this one ${stamp(p.at)} ===\n${cap(p.text, level.user)}`);
		else if (p.who === 'answer') out.push(`\n=== USER (answer in a question dialog) ${stamp(p.at)} ===\n${cap(p.text, level.user)}`);
		else if (p.who === 'summary') out.push(`\n--- summary of earlier turns, written by the harness ${stamp(p.at)} ---\n${cap(p.text, level.user)}`);
		else if (p.who === 'agent') out.push(`--- AGENT ${stamp(p.at)} ---\n${cap(p.text, p.keep ? level.user : level.agent)}`);
		else if (p.who === 'tool' && level.tools) out.push(`  [tool ${cap(p.text, 140)}]`);
	}
	return out.join('\n');
}

module.exports = { between, cap, oneLine, cleanUserText, HARNESS_TURN, toolHint, parserFor, readParts, stamp, dayOf, renderParts };
