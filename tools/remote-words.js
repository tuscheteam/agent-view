'use strict';
// Talks to a chat on a host without a tab: gives it a message and reads its
// answers. For an agent on the PC that steers chats over there (chats.mjs).
const crypto = require('crypto');
const { dial, helperName } = require('./remote-link');

// How the Claude panel starts claude. A tab that opens the chat later finds it
// as it would find its own.
const ARGS = ['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--permission-prompt-tool=stdio', '--setting-sources=user,project,local',
	'--permission-mode=auto', '--allow-dangerously-skip-permissions', '--include-partial-messages', '--no-chrome', '--replay-user-messages'];
const SAY_MS = 90000;

// Resolves once the chat's process has taken the message. A chat at work gets it
// as claude hands it over, like a message typed into its tab.
function say({ dir, place, sid, text, ms = SAY_MS, dialImpl = dial }) {
	return new Promise((resolve, reject) => {
		const line = dialImpl({ dir, place, mode: 'attach', helper: helperName() });
		let over = false;
		let why = '';
		const done = (err, r) => {
			if (over) return;
			over = true;
			clearTimeout(timer);
			try { line.stdin.end(); line.kill(); } catch (_) { /* gone */ }
			if (err) reject(new Error(err)); else resolve(r);
		};
		const timer = setTimeout(() => done('the chat did not take the message in time'), ms);
		const id = crypto.randomUUID();
		const uuid = crypto.randomUUID();
		const words = [
			{ type: 'control_request', request_id: id, request: { subtype: 'initialize' } },
			{ type: 'user', session_id: '', parent_tool_use_id: null, uuid, message: { role: 'user', content: [{ type: 'text', text }] } },
		];
		line.stdin.on('error', () => { /* 'close' says why */ });
		line.stderr.on('data', (d) => { why = (why + d).slice(-300); });
		line.on('error', (e) => done(e.message));
		line.on('close', (code) => done(why.trim() || `the connection ended (${code})`));
		let rest = '';
		line.stdout.setEncoding('utf8');
		line.stdout.on('data', (d) => {
			rest += d;
			let i;
			while ((i = rest.indexOf('\n')) >= 0) {
				const s = rest.slice(rest.indexOf('\t') + 1, i);
				rest = rest.slice(i + 1);
				let o = null;
				try { o = JSON.parse(s); } catch (_) { continue; }
				if (o.__refused) done(o.__refused);
				else if (o.__hello) words.forEach((w, n) => line.stdin.write(`${n + 1}\t${JSON.stringify(w)}\n`));
				else if (o.__got >= words.length) done(null, { uuid });
				else if (o.__exit !== undefined) done(`claude ended there (${o.__exit})`);
			}
		});
		line.stdin.write(`${JSON.stringify({ sid, panel: crypto.randomUUID(), courier: true, args: ARGS, env: { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' } })}\n`);
	});
}

// host: a Host of remotePanel.js. -> what `chats.mjs read` prints
async function read(host, sid, last) {
	const a = await host.call('answers', { sid, last });
	if (!a.found) throw new Error('the chat is not on its machine any more');
	const question = a.status === 'waiting';
	// A process that just took a message says so a moment later than the transcript.
	const running = !question && !!a.status && (a.status === 'busy' || a.end === 'open');
	const resting = !question && !running;
	return { running, question, done: resting && a.end === 'done', stopped: resting && a.end !== 'done', answered: a.end === 'done', runState: a.status || 'no process', hubAlive: true, replies: a.replies };
}

// Whether a sentence names a private folder or file without saying to keep off.
function asksFor({ folders = [], files = [] }, text) {
	const names = [...folders, ...files].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
	const named = new RegExp(`(?<![\\p{L}\\p{N}_-])(?:${names})(?![\\p{L}\\p{N}_-])`, 'iu');
	const off = /(?<!\p{L})(?:never|not|no|don't|cannot|without|except|nicht|nie|niemals|kein\p{L}*|ohne|au(?:ß|ss)er)(?!\p{L})/iu;
	return !!names && text.split(/\n|(?<=[.!?;])\s+/).some((s) => named.test(s) && !off.test(s));
}

// Why a message must not leave this PC, else null. No key and nothing of a
// private folder goes to another machine, also not in the brief of an agent.
// roots: the folders of the window; those of the other windows count too.
function staysHere(claudeDir, text, roots = [], ms = 10000) {
	const { sources, inTime, isLate } = require('./read-chats.cjs');
	const { privateNames, rules } = require('./chat-private.cjs');
	const { known } = require('./chat-release.cjs');
	const { find } = require('./chat-check.cjs');
	const all = [...new Set([...roots, ...sources(claudeDir).labels.folders])];
	const names = privateNames(all);
	const keys = known(claudeDir);
	try { return inTime(ms, () => judged(text, { find, keys, names, guard: rules(names, all) })); } catch (err) {
		if (isLate(err)) return 'it takes too long to look through. Shorten it';
		throw err;
	}
}
function judged(text, { find, keys, names, guard }) {
	// Also what is only likely: writing it another way costs an agent nothing.
	const key = find(text, keys)[0];
	if (key) return `it holds what looks like a key or a password (${key.why}). Name the place where the other machine finds it, or write it another way`;
	// Judged like the brief of a subagent: "never open that folder" may go.
	const brief = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Agent', input: { prompt: text } }] } };
	if (guard.on && (guard.of(brief, undefined) || guard.aboutMoney(text) || asksFor(names, text))) return 'it speaks of a private folder or of private money, which stay on this PC';
	return null;
}

module.exports = { say, read, staysHere, ARGS };
