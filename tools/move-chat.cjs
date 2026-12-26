#!/usr/bin/env node
'use strict';
// Brings a Claude chat of this PC to a host, so that it goes on there.
// Agent View runs it (moveChat.js) and passes the job on standard input:
//
//   node move-chat.cjs plan   may it go, and what of its work is only here
//   node move-chat.cjs go     push its branches, make the copy, send it
//
// A transcript is not sent as it is. Tool output can hold keys, and in a chat
// that heard from a private folder it can hold what the messages do not say.
//   - a chat that stays on this PC (read-chats.cjs) is not moved at all
//   - tool output from before the newest summary is left out: claude does not
//     read it again when it resumes, and it is most of the bytes
//   - output with a key in it is left out, and every string that may be one is
//     taken out of the rest
//   - where a reader released the messages (index.json: look), only what that
//     reader saw goes along
//   - output, tool input and notices of the program that speak of private money
//     are left out in every chat
//   - pictures and thoughts are left out: nobody can check them
// The copy is checked once more as a whole before it leaves.
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { rootIn, readJson, eachLine, guardOf, sources, write, drop } = require('./read-chats.cjs');
const { privateNames, FILE } = require('./chat-private.cjs');
const { parserFor, cleanUserText } = require('./chat-text.cjs');
const { current, known: knownKeys } = require('./chat-release.cjs');
const check = require('./chat-check.cjs');

const LEFT_OUT = '[This output was left out when the chat was moved to another machine.]';
const KEY_OUT = '[This output was left out when the chat was moved: it may hold a key.]';
const INPUT_OUT = '[left out when the chat was moved]';
const NOTICE_OUT = '[A notice of the program was left out when the chat was moved.]';
const PICTURE = '[A picture was left out when the chat was moved.]';
const PIECE = 4 * 1024 * 1024;
const PUSH_MS = 5 * 60000;

// Why a chat stays, for the user.
const WHY = {
	private: 'it worked with a private folder, or heard from a chat that did',
	money: 'its messages speak of private money',
	key: 'its messages hold a key or a password',
	slow: 'it takes too long to look through; it is tried again by itself later',
};
const WENT_ON = 'the chat went on while it was looked through; try again once it is quiet';
const stampOf = (file) => { const st = fs.statSync(file); return `${st.size}/${st.mtimeMs}`; };
function held(claudeDir, id, file) {
	const { labels } = sources(claudeDir);
	const roots = [...new Set(labels.folders)];
	if (!privateNames(roots)) return { held: `no ${FILE} with "privateFolders" in ${roots.join(', ') || 'this workspace'} says which folders are private (an empty list is fine)` };
	const stamp = stampOf(file);
	const c = current(claudeDir).find((x) => x.id === id);
	if (!c) return { held: 'it has no messages yet, or readable chats are switched off (openEditorsTools.readableChats.enabled)' };
	// The verdict has to be about the file as it is, and not about what an earlier
	// run could read of it.
	const state = readJson(path.join(rootIn(claudeDir), 'work', `${id}.json`)) || {};
	if (!c.stays && (state.open || `${state.size}/${state.mtime}` !== stamp || stampOf(file) !== stamp)) throw new Error(WENT_ON);
	if (!c.stays) return { chat: c, stamp };
	const rule = (c.why || []).map((w) => w.rule).filter(Boolean)[0];
	const had = readJson(path.join(rootIn(claudeDir), 'released', `${id}.json`)) || {};
	const next = !c.look ? '' : had.refused ? ' A reader found private money in it.' : ' A reader on this PC looks at it once it was quiet for ten minutes; then try again.';
	return { held: `${WHY[c.stays] || c.stays}${rule ? ` (${rule})` : ''}.${next}` };
}

// ── What of its work is only on this PC ───────────────────────────────────
const git = (dir, args, ms = 60000) => new Promise((resolve) => {
	execFile('git', ['-C', dir, ...args], { timeout: ms, windowsHide: true, maxBuffer: 512 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || (err && err.message) || '') }));
});
const slashes = (p) => String(p).replace(/[\\/]+/g, '/');
const same = (p) => { const s = slashes(p).replace(/^\/([a-z])\//i, '$1:/').replace(/\/$/, ''); return process.platform === 'win32' ? s.toLowerCase() : s; };

// The files a chat and its subagents wrote, and the commands that committed or
// wrote something.
function traces(file) {
	const files = new Set();
	const asWritten = new Map();
	const commands = [];
	const look = ['"file_path"', '"notebook_path"', '"command"'].map((x) => Buffer.from(x));
	const read = (f) => {
		try {
			eachLine(f, 0, (raw) => {
				let row = null;
				try { row = JSON.parse(raw.toString('utf8')); } catch (_) { return; }
				if (!row || row.type !== 'assistant' || !row.message || !Array.isArray(row.message.content)) return;
				for (const b of row.message.content) {
					if (!b || b.type !== 'tool_use' || !b.input) continue;
					if (/^(?:Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name)) { const p = b.input.file_path || b.input.notebook_path || ''; files.add(same(p)); asWritten.set(same(p), p); }
					else if (typeof b.input.command === 'string' && /\bcommit\b|\bsed\s+-i|>\s*\S|\b(?:cp|mv|Copy-Item|Move-Item|Set-Content|Out-File)\b/.test(b.input.command.replace(/[\d&*]?>+\s*(?:\/dev\/null|\$null|nul\b|&\d)/gi, ' '))) commands.push(same(b.input.command));
				}
			}, look);
		} catch (err) { if (err.code !== 'ENOENT') throw err; }
	};
	read(file);
	const walk = (dir) => {
		let list = [];
		try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
		for (const e of list) {
			if (e.isDirectory() && e.name !== 'tool-results') walk(path.join(dir, e.name));
			else if (e.name.endsWith('.jsonl')) read(path.join(dir, e.name));
		}
	};
	walk(file.slice(0, -'.jsonl'.length));
	files.delete('');
	return { files: [...files], asWritten, commands };
}
// Files it wrote that lie in no folder of the repository and are still there.
function outside({ files, asWritten }, trees, claudeDir) {
	const not = [os.tmpdir(), claudeDir, ...trees].map(same);
	return files.filter((f) => /^(?:[a-z]:)?\//i.test(f) && !not.some((d) => f.startsWith(`${d}/`)) && !/\/(?:temp|tmp)\//.test(f) && fs.existsSync(f)).map((f) => slashes(asWritten.get(f) || f));
}
// -> [{ dir, branch, base, commits, dirty, push }], and the folders as .all
// base: the main branch, which nobody pushes from here.
async function worktrees(cwd, { files, commands }) {
	const list = await git(cwd, ['worktree', 'list', '--porcelain']);
	if (!list.ok) return Object.assign([], { all: [] });
	const all = list.out.split(/\r?\n\r?\n/).map((b) => ({ dir: (/^worktree (.+)$/m.exec(b) || [])[1], branch: (/^branch refs\/heads\/(.+)$/m.exec(b) || [])[1] || null })).filter((w) => w.dir);
	const head = await git(cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
	const main = head.ok ? head.out.trim().replace(/^origin\//, '') : null;
	const isBase = (b) => (main ? b === main : /^(?:main|master)$/.test(b));
	// A folder inside another one: the longest that fits.
	const dirs = all.map((w) => same(w.dir)).sort((a, b) => b.length - a.length);
	const homeOf = (f) => dirs.find((d) => f.startsWith(`${d}/`));
	const wrote = {};
	for (const f of files) { const d = homeOf(f); if (d) (wrote[d] = wrote[d] || new Set()).add(f.slice(d.length + 1)); }
	const out = Object.assign([], { all: all.map((w) => w.dir) });
	for (const w of all) {
		const d = same(w.dir);
		const named = commands.some((c) => { const i = c.indexOf(d); return i !== -1 && !/[\w.-]/.test(c[i + d.length] || ''); });
		if (!wrote[d] && !(named && w.branch && !isBase(w.branch))) continue;
		const st = await git(w.dir, ['status', '--porcelain', '-z', '--no-renames']);
		// A folder whose folder is gone holds nothing any more.
		if (!st.ok && !fs.existsSync(w.dir)) continue;
		if (!st.ok) throw new Error(`the state of ${w.dir} could not be read: ${st.err.trim().slice(0, 200)}`);
		let dirty = st.out.split('\0').filter(Boolean).map((l) => l.slice(3));
		// Other chats work in the main folder too: only what this one wrote.
		if (!w.branch || isBase(w.branch)) dirty = dirty.filter((f) => wrote[d] && [...wrote[d]].some((x) => x === (process.platform === 'win32' ? f.toLowerCase() : f) || (f.endsWith('/') && x.startsWith(f.toLowerCase()))));
		// What it wrote and git is told to ignore is only here too.
		const mine = [...(wrote[d] || [])].filter((f) => fs.existsSync(path.join(w.dir, f))).slice(0, 200);
		if (mine.length) { const ig = await git(w.dir, ['check-ignore', '-z', '--', ...mine]); for (const f of ig.out.split('\0')) if (f && !dirty.includes(f)) dirty.push(f); }
		const ahead = await git(w.dir, ['rev-list', '--count', 'HEAD', '--not', '--remotes']);
		const commits = Number(ahead.out.trim()) || 0;
		const base = !w.branch || isBase(w.branch);
		if (!dirty.length && !commits && base) continue;
		out.push({ dir: w.dir, branch: w.branch, base, commits, dirty, push: !base && commits > 0 });
	}
	return out;
}
async function push(trees, guard, known = []) {
	for (const w of trees.filter((x) => x.push)) {
		// This commit and no later one: what was looked at is what goes.
		const at = await git(w.dir, ['rev-parse', '--verify', 'HEAD']);
		const commit = at.out.trim();
		const names = await git(w.dir, ['log', '-z', '--cc', '--name-only', '--no-renames', '--format=', commit, '--not', '--remotes']);
		const words = await git(w.dir, ['log', '--format=%an%n%ae%n%B', commit, '--not', '--remotes']);
		const lines = await git(w.dir, ['log', '-p', '--cc', '--no-renames', '--no-ext-diff', '--no-textconv', '--text', '--format=', commit, '--not', '--remotes'], 5 * 60000);
		if (!at.ok || !names.ok || !words.ok || !lines.ok) throw new Error(`the commits of ${w.branch} could not be looked at`);
		const list = names.out.split(/[\0\n]/).map((f) => f.trim()).filter(Boolean);
		if (list.some((f) => guard.closed(f))) throw new Error(`the branch ${w.branch} has a file of a private folder in it`);
		// Whole texts: a key can stand below its word, or go over many lines.
		const texts = [['a commit message', words.out], ['a file name', list.join('\n')]];
		for (const one of lines.out.split(/^diff --/m).slice(1)) {
			const rows = one.split('\n');
			const name = (rows.find((l) => /^\+\+\+ /.test(l)) || rows[0].split(' ').pop()).replace(/^\+\+\+ (?:"?b\/)?/, '');
			// A merge has a column for each of its parents.
			const first = rows.findIndex((l) => l.startsWith('@@'));
			if (first === -1) continue;
			const wide = /^@+/.exec(rows[first])[0].length - 1;
			texts.push([name, rows.slice(first).filter((l) => l.slice(0, wide).includes('+')).map((l) => l.slice(wide)).join('\n')]);
		}
		// In a picture chance looks like a password: there only what is certain.
		const NUL = String.fromCharCode(0);
		const hits = (t) => (t.includes(NUL) ? check.find(t.split(NUL).join(''), known).filter((h) => /stored on this PC|form of its vendor|a private key/.test(h.why)) : check.find(t, known));
		for (const [where, text] of texts) if (hits(text).some((h) => h.sure)) throw new Error(`the branch ${w.branch} has what looks like a key in ${where}. Look at it, push the branch yourself, and then move the chat`);
		const r = await git(w.dir, ['push', 'origin', `${commit}:refs/heads/${w.branch}`], PUSH_MS);
		if (!r.ok) throw new Error(`the branch ${w.branch} could not be pushed: ${check.redact(r.err.trim().split('\n').slice(-4).join(' ')).text.slice(0, 400)}`);
	}
}

// ── The copy ──────────────────────────────────────────────────────────────
const KEEP = ['parentUuid', 'logicalParentUuid', 'isSidechain', 'type', 'subtype', 'content', 'level', 'compactMetadata', 'message', 'requestId', 'attachment', 'isMeta', 'isCompactSummary', 'isVisibleInTranscriptOnly', 'origin', 'uuid', 'timestamp', 'effort', 'userType', 'entrypoint', 'version'];
// What a tool was given can have any field: there no name says what is in it.
const mapStrings = (v, fn, key = '') => (typeof v === 'string' ? fn(v, key) : Array.isArray(v) ? v.map((x) => mapStrings(x, fn, key)) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, fn, key === 'input' ? 'input' : k)])) : v);
// Fields that hold no text, and that claude needs as they are.
const AS_IS = new Set(['uuid', 'parentUuid', 'logicalParentUuid', 'id', 'tool_use_id', 'requestId', 'type', 'timestamp', 'version', 'role', 'model', 'source_uuid', 'uuids', 'allUuids', 'headUuid', 'anchorUuid', 'tailUuid', 'name', 'stop_reason']);

// What a reader saw of a tool call: read-chats.cjs keeps the questions and the
// messages to other chats, and nothing of any other call.
function shown(b) {
	const i = b.input || {};
	if (b.name === 'AskUserQuestion') return new Set((Array.isArray(i.questions) ? i.questions : []).flatMap((q) => [q.question, ...(q.options || []).map((o) => o && o.label)]));
	if (b.name === 'SendMessage') return new Set([i.message]);
	return new Set();
}

// file -> the lines of the copy
//   { sid, cwd, name, note, strict, guard, known }
// strict: a reader released it, and saw only what the parser of
// chat-text.cjs yields.
function convert(file, { sid, cwd, name = null, note = null, strict = false, guard, known = [] }) {
	const rows = [];
	eachLine(file, 0, (raw) => {
		const s = raw.toString('utf8');
		if (s.startsWith('{"type":"api-request') || !s.includes('"uuid"')) return;
		let r = null;
		try { r = JSON.parse(s); } catch (_) { return; }
		if (r && r.uuid && !r.isSidechain && /^(?:user|assistant|attachment|system|progress)$/.test(r.type)) rows.push(r);
	});
	let last = -1;
	rows.forEach((r, i) => { if (r.subtype === 'compact_boundary') last = i; });
	const kept = new Set(last === -1 ? [] : (((rows[last].compactMetadata || {}).preservedMessages || {}).allUuids || []));
	const keeps = (r, i) => i > last || kept.has(r.uuid);

	const up = new Map(); // a record that is left out -> the one before it
	const out = [];
	const stats = { messages: 0, outputs: 0, keys: 0 };
	const parser = strict ? parserFor('claude') : null;
	const said = [];
	const money = (t) => guard.on && guard.aboutMoney(t);
	const heard = (t) => { const c = cleanUserText(t); return c && !money(c) ? c : NOTICE_OUT; };
	rows.forEach((r, i) => {
		const from = said.length;
		if (parser) try { parser.push(r, said); } catch (_) { /* a shape it does not know: nothing of it goes */ }
		const seen = said.slice(from).filter((p) => p.who !== 'answer').map((p) => (p.who === 'peer' ? `Another chat wrote:\n${p.text}` : p.text)).join('\n\n') || NOTICE_OUT;
		const away = () => { up.set(r.uuid, r.parentUuid || r.logicalParentUuid || null); };
		if (r.type === 'attachment' ? !(r.attachment && r.attachment.type === 'queued_command') : r.type === 'system' ? r.subtype !== 'compact_boundary' : r.type === 'progress' || !r.message) return away();
		const o = Object.fromEntries(KEEP.filter((k) => r[k] !== undefined).map((k) => [k, r[k]]));
		if (o.message) {
			let content = o.message.content;
			if (r.type === 'user' && typeof content === 'string') content = strict ? seen : heard(content);
			if (Array.isArray(content)) {
				const flagged = guard.on && !!guard.of(r, r.cwd);
				content = content.filter((b) => b && b.type !== 'thinking' && b.type !== 'redacted_thinking').map((b) => {
					if (b.type === 'image' || b.type === 'document') return { type: 'text', text: PICTURE };
					if (b.type === 'tool_result') {
						const whole = keeps(r, i) && !strict && !flagged;
						if (!whole) { stats.outputs++; return { type: b.type, tool_use_id: b.tool_use_id, ...(b.is_error ? { is_error: true } : {}), content: LEFT_OUT }; }
						const parts = typeof b.content === 'string' ? b.content : (Array.isArray(b.content) ? b.content : []).map((c) => (c && c.type === 'text' ? { type: 'text', text: String(c.text || '') } : { type: 'text', text: PICTURE }));
						const text = typeof parts === 'string' ? parts : parts.map((c) => c.text).join('\n');
						if (money(text)) { stats.outputs++; return { type: b.type, tool_use_id: b.tool_use_id, ...(b.is_error ? { is_error: true } : {}), content: LEFT_OUT }; }
						if (check.find(text, known).some((h) => h.sure)) { stats.keys++; return { type: b.type, tool_use_id: b.tool_use_id, content: KEY_OUT }; }
						return { type: b.type, tool_use_id: b.tool_use_id, ...(b.is_error ? { is_error: true } : {}), content: parts };
					}
					if (b.type === 'tool_use') { const may = strict ? shown(b) : null; return { type: b.type, id: b.id, name: b.name, input: mapStrings(b.input || {}, (v) => (flagged || (may ? !may.has(v) : money(v)) ? INPUT_OUT : v)) }; }
					if (b.type === 'text') return { type: 'text', text: r.type !== 'user' ? String(b.text || '') : strict ? NOTICE_OUT : heard(b.text) };
					return null;
				}).filter(Boolean);
				if (r.type === 'user') {
					// One text for all of it, and none beside the answer of a tool.
					const others = content.filter((b) => b.type !== 'text' || b.text === PICTURE);
					const texts = content.filter((b) => b.type === 'text' && b.text !== PICTURE && b.text !== NOTICE_OUT);
					if (strict && seen !== NOTICE_OUT) texts.splice(0, texts.length, { type: 'text', text: seen });
					content = [...others, ...texts];
					if (!content.length) content = [{ type: 'text', text: NOTICE_OUT }];
				}
				if (!content.length) return away();
			}
			const { id, type, role, model, stop_reason: stop, stop_sequence: seq, usage } = o.message;
			o.message = r.type === 'assistant' ? { id, type, role, model, content, stop_reason: stop, stop_sequence: seq, usage } : { role, content };
			if (r.type === 'assistant' || !r.isMeta) stats.messages++;
		}
		if (o.attachment) {
			const { type, prompt, commandMode, origin, timestamp, isMeta } = o.attachment;
			const text = strict ? seen : typeof prompt === 'string' ? heard(prompt) : (Array.isArray(prompt) ? prompt : []).map((b) => (b && b.type === 'text' ? { type: 'text', text: heard(b.text) } : { type: 'text', text: PICTURE }));
			o.attachment = { type, prompt: text, commandMode, origin, timestamp, isMeta };
		}
		out.push(o);
	});
	const real = (id) => { for (let n = 0; id && up.has(id) && n < 1e6; n++) id = up.get(id); return id || null; };
	const there = new Set(out.map((o) => o.uuid));
	for (const o of out) {
		for (const k of ['parentUuid', 'logicalParentUuid']) if (o[k] !== undefined) o[k] = real(o[k]);
		const m = o.compactMetadata;
		if (!m) continue;
		// What the summary kept word for word, without the records that went.
		const p = m.preservedMessages;
		const list = p ? (p.allUuids || p.uuids || []).filter((u) => there.has(u)) : [];
		const { trigger, preTokens, postTokens } = m;
		const anchor = p && real(p.anchorUuid);
		o.compactMetadata = { trigger, preTokens, postTokens, ...(list.length && anchor ? { preservedSegment: { headUuid: list[0], anchorUuid: anchor, tailUuid: list[list.length - 1] }, preservedMessages: { anchorUuid: anchor, uuids: (p.uuids || []).filter((u) => there.has(u)), allUuids: list } } : {}) };
	}

	// A key that stands beside its word in one place stands alone in another.
	const texts = [];
	const collect = (v, k) => { if (!AS_IS.has(k)) texts.push(v); return v; };
	out.forEach((o) => mapStrings(o, collect));
	const values = check.valuesIn(texts, texts.map((t) => check.find(t, known)));
	const clean = (v, k) => {
		if (AS_IS.has(k)) return v;
		// What was taken out can leave a new find where it stood.
		for (let again = 0; again < 4; again++) {
			const r = check.redact(v, known, check.find(v, known), values);
			stats.keys += r.count;
			v = r.text;
			if (!check.find(v, known).some((h) => h.sure)) return v;
		}
		return KEY_OUT;
	};
	const lines = [];
	if (name) lines.push({ type: 'custom-title', customTitle: check.redact(name, known).text, sessionId: sid });
	let end = null;
	for (const o of out) { lines.push({ ...mapStrings(o, clean), cwd, sessionId: sid }); end = o.uuid; }
	if (!end) throw new Error('the chat has no messages to move');
	if (note) lines.push({ parentUuid: end, isSidechain: false, type: 'user', message: { role: 'user', content: note }, isMeta: true, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), userType: 'external', entrypoint: 'claude-vscode', cwd, sessionId: sid });
	// Once more, on what really goes.
	for (const l of lines) {
		mapStrings(l, (v) => { if (check.find(v, known).some((h) => h.sure)) throw new Error('a key could not be taken out of the copy'); return v; });
		if (l === lines[lines.length - 1] && note) break;
		if (guard.on && l.message && guard.of({ ...l, cwd: undefined }, undefined)) throw new Error('the copy still names a file of a private folder');
	}
	return { text: lines.map((l) => `${JSON.stringify(l)}\n`).join(''), stats };
}

function noteFor(job, place, trees, guard) {
	const may = (f) => !guard.closed(f);
	const pushed = trees.filter((w) => w.branch && !w.base);
	const left = trees.filter((w) => w.dirty.length);
	return [
		`<system-reminder>\nThis chat was moved from the user's PC (${os.hostname()}) to the machine ${job.host}. It goes on here under a new id; on the PC it had the id ${job.sid} and was archived.`,
		`The working folder is ${place} now. It is a clone of the repository that lies in ${job.cwd} on the PC. Windows paths in the earlier messages mean files on the PC: they are not here. Look for the same file below ${place}.`,
		pushed.length ? `Its branches were pushed: ${pushed.map((w) => `${w.branch} (worktree ${w.dir} on the PC)`).join(', ')}. To go on with one, run "git fetch origin" and make a worktree here on that branch, the way the rules of the repository say.` : 'It had no branch of its own with unfinished work.',
		left.length ? `These files were not committed and are only on the PC: ${left.flatMap((w) => w.dirty.filter(may).slice(0, 40).map((f) => `${slashes(w.dir)}/${f}`)).join(', ')}.` : null,
		'Background commands, agents and servers that this chat started on the PC did not come along. The output of earlier tool calls is partly left out: read a file or run a command again when you need it.',
		'This note is information only. Start no work because of it: wait for the next message of the user.\n</system-reminder>',
	].filter(Boolean).join('\n\n');
}

// ── Sending it ────────────────────────────────────────────────────────────
async function send(host, sid, text) {
	const all = Buffer.from(text, 'utf8');
	const sum = crypto.createHash('sha256').update(all).digest('hex');
	const gz = zlib.gzipSync(all);
	const parts = Math.max(1, Math.ceil(gz.length / PIECE));
	let r = null;
	for (let i = 0; i < parts; i++) r = await host.call('take', { sid, part: i, parts, sum, data: gz.subarray(i * PIECE, (i + 1) * PIECE).toString('base64') }, 300000);
	if (!r || r.size !== all.length || r.sum !== sum) throw new Error('the copy did not arrive whole');
	return r;
}

async function plan(job) {
	const h = held(job.claudeDir, job.sid, job.file);
	if (h.held) return { held: h.held };
	const t = traces(job.file);
	const trees = await worktrees(job.cwd, t);
	return { trees, outside: outside(t, trees.all, job.claudeDir) };
}
// A move that is under way, so that a copy that arrived is found again when the
// answer was lost: two of one chat must not go on.
const underWay = (job) => path.join(job.claudeDir, 'agent-view', 'move', `${job.sid}.json`);
async function undo(job, connect) {
	const was = readJson(underWay(job));
	if (!was) return {};
	const host = connect(was.host);
	try {
		const r = await host.call('give-back', { sid: was.to, sum: was.sum }, 60000);
		if (r.used) return { used: was.to, host: was.host };
		drop(underWay(job));
		return { back: true };
	} finally { host.close(); }
}
async function go(job, connect) {
	const old = await undo(job, connect);
	if (old.used) throw new Error(`an earlier try arrived on ${old.host} and is in use there. Go on there and archive this one`);
	const h = held(job.claudeDir, job.sid, job.file);
	if (h.held) return { held: h.held };
	const trees = await worktrees(job.cwd, traces(job.file));
	const dirty = trees.flatMap((w) => w.dirty.map((f) => `${slashes(w.dir)}/${f}`));
	const known = new Set(job.leave || []);
	const news = dirty.filter((f) => !known.has(f));
	if (news.length) return { dirty: news, trees };
	const guard = guardOf(job.claudeDir);
	const host = connect(job.host);
	const sid = job.newSid || crypto.randomUUID();
	try {
		// The host first: nothing is pushed for a move that cannot happen.
		const { cwd } = await host.call('folder', {}, 60000);
		const known = knownKeys(job.claudeDir);
		await push(trees, guard, known);
		const { text, stats } = convert(job.file, { sid, cwd, name: job.name, note: noteFor(job, cwd, trees, guard), strict: !!h.chat.look, guard, known });
		if (stampOf(job.file) !== h.stamp) throw new Error(WENT_ON);
		write(underWay(job), JSON.stringify({ to: sid, host: job.host, sum: crypto.createHash('sha256').update(text).digest('hex') }));
		if (job.model || job.effort) await host.call('runs-on', { sid, model: job.model || null, effort: job.effort || null }, 60000);
		await send(host, sid, text);
		if (stampOf(job.file) !== h.stamp) throw new Error(WENT_ON);
		// Who opens the old one again finds out.
		try {
			let end = null;
			eachLine(job.file, 0, (raw) => { const m = /"uuid":"([0-9a-f-]{36})"/.exec(raw.toString('utf8').slice(-2000)) || /"uuid":"([0-9a-f-]{36})"/.exec(raw.toString('utf8')); if (m && /"type":"(?:user|assistant|system)"/.test(raw.toString('utf8').slice(0, 4000))) end = m[1]; });
			fs.appendFileSync(job.file, `${JSON.stringify({ parentUuid: end, isSidechain: false, type: 'user', message: { role: 'user', content: `<system-reminder>\nThis chat was moved to the machine ${job.host} and goes on there under the id ${sid}. What is said here from now on is not known there. Say so when the user writes here.\n</system-reminder>` }, isMeta: true, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), userType: 'external', entrypoint: 'claude-vscode', cwd: job.cwd, sessionId: job.sid })}\n`);
		} catch (_) { /* the name of the row says it too */ }
		drop(underWay(job));
		return { sid, stats, size: text.length, trees };
	} finally { host.close(); }
}

async function main(what) {
	const job = JSON.parse(fs.readFileSync(0, 'utf8'));
	const { Host } = require('../remotePanel.js');
	const { helperName } = require('./remote-link.js');
	const connect = (name) => new Host(name, { helper: helperName(), log: () => {}, dir: path.join(job.claudeDir, 'agent-view', 'remote'), mode: 'bulk' });
	if (what === 'plan') return plan(job);
	if (what === 'go') return go(job, connect);
	if (what === 'undo') return undo(job, connect);
	throw new Error('plan, go or undo');
}
if (require.main === module) {
	main(process.argv[2]).then((r) => ({ ok: true, ...r }), (err) => ({ ok: false, error: err.message }))
		.then((r) => process.stdout.write(`${JSON.stringify(r)}\n`, () => process.exit(0)));
}

module.exports = { convert, worktrees, traces, plan, go, undo, push, held, noteFor, LEFT_OUT, KEY_OUT };
