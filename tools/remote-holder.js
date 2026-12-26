'use strict';
// The helper on the other machine. Agent View copies this one file to
// ~/.agent-view/ on a host in openEditorsTools.remoteHosts the first time a
// chat there opens in the Claude panel. It needs node 18 or newer and no
// package, installs no service, and each part of it ends by itself.
//
//   attach       one ssh connection of one open chat (tools/remote-wrapper.js
//                is the other end). Starts the holder below when none runs. A
//                chat has one window at a time: the last one that opens it.
//   hold <sid>   owns the claude process of one chat, so the chat goes on
//                when the connection, the window or the PC is gone. Ends with
//                claude, or some minutes after the last connection.
//   serve        questions Agent View asks: a piece of a transcript, the list
//                of files, one file, the tokens a chat used, the end of a
//                chat. Ends with its ssh.
//   link         many of the two above over one ssh connection, which
//                tools/remote-link.js on the PC keeps up.
//   terminal <sid>     one chat in a terminal, for a Claude Code on the PC whose
//                panel cannot show it. Runs the command "terminal" of
//                config.json, else the next one.
//   interactive <sid>  claude itself in this terminal, with the same folder,
//                settings and login as in the panel.
//
// ~/.agent-view/config.json (optional) says how chats run on this host:
//   cwd       the folder a new chat starts in (default: the home folder)
//   claude    the program and its first arguments (default: "claude")
//   env       variables for the claude process
//   settings  Claude Code settings for these chats only, over the user's own
//   model     the model of a chat that has not answered yet
//   start     the command that starts the holder of a chat, for a host that
//             wants limits on it (systemd-run, for example): a list of words
//             with {node}, {helper} and {sid} in them. A key for the claude
//             process comes in here too, as a variable the command sets.
//   terminal  the same for a chat in a terminal; ends with it
//   idleMinutes  how long an idle chat without a window stays up (15)
//   list      the folders in ~/.claude/projects whose chats the list shows, as
//             one pattern ("-srv-work*"), for a user that also runs a service
//   chats     true: this host gets the readable versions of the chats on the PC
//             (tools/chat-sync.cjs), so that a chat here can take up what was
//             learned there
// ~/.agent-view/user (optional): one line, the Linux user these chats run as.
// The chats of the ssh login itself stay in the list and stay the login's.
//
// run/<chat>.json says what each running chat does: "status" is "idle", "busy",
// "waiting" or "shell" (idle, but a command it started still runs, so it stays
// up), "at" since when, "attached" whether a window shows it.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const zlib = require('zlib');
const { randomUUID, createHash } = require('crypto');
const { Duplex } = require('stream');
const { spawn, execFile } = require('child_process');

const DIR = __dirname;
const RUN = path.join(DIR, 'run');
const PROJECTS = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
const SESSIONS = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUFFER_LINES = 20000;
const SHIP_MS = 400;
const SHIP_BYTES = 4 * 1024 * 1024;
// More than the 4 MB the panel reads at once, so it offers to load older messages.
const TAIL_BYTES = 6 * 1024 * 1024;
// How long the start of a chat may take, with an old process of it still ending.
const START_MS = 25000;
const ENDING_MS = 15000;
const WHOLE_BYTES = 8 * 1024 * 1024;
// A chat nobody looks at that says "busy" or "waiting" for this long without
// a word is stuck: it ends too.
const STUCK_MS = 24 * 60 * 60 * 1000;

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } };
const config = () => readJson(path.join(DIR, 'config.json')) || {};
const slugOf = (dir) => String(dir).replace(/[^a-zA-Z0-9]/g, '-');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const expand = (p) => (p === '~' || String(p).startsWith('~/') ? path.join(os.homedir(), String(p).slice(1)) : String(p));

function eachLine(stream, fn) {
	let rest = '';
	stream.setEncoding('utf8');
	stream.on('data', (d) => {
		rest += d;
		let i;
		while ((i = rest.indexOf('\n')) >= 0) {
			const line = rest.slice(0, i);
			rest = rest.slice(i + 1);
			if (line.trim()) fn(line);
		}
	});
}

// ── Many lines over one connection ────────────────────────────────────────
// Both ends of a link use this. A frame is a letter, the number of its channel,
// a length and that many bytes. A channel may have only so much on the way
// until the other end has taken it, and all channels with something to say take
// turns, so the history of one chat does not hold up the answers of another.
const LINK_READY = '\nagent-view-link 1\n';
const FRAME = { open: 79, data: 68, close: 67, ack: 65, ping: 80, pong: 81 };
const PIECE = 32 * 1024;
// About a third of a second on a slow line: so long may another line wait.
const ON_THE_WAY = 256 * 1024;
const BULK_ON_THE_WAY = 128 * 1024;
const LINK_DEAD_MS = 90000;

class Channel extends Duplex {
	constructor(mux, id, mode) {
		super({ allowHalfOpen: false });
		this.mux = mux;
		this.id = id;
		this.mode = mode;
		this.left = mode === 'bulk' ? BULK_ON_THE_WAY : ON_THE_WAY;
		this.owed = 0;
		this.full = false;
		this.todo = []; // [bytes, done]
		this.on('error', () => {});
	}
	_write(chunk, _enc, done) { this._say(chunk, done); }
	_final(done) { this._say(null, done); }
	_say(bytes, done) {
		if (!this.mux.channels.has(this.id)) { done(); return; } // the other end has closed
		this.todo.push([bytes, done]);
		this.mux.pump();
	}
	_read() { this.full = false; this.took(0); }
	// The other end may send on once its bytes were taken here.
	took(n) {
		this.owed += n;
		if (this.full || this.owed < (this.mode === 'bulk' ? BULK_ON_THE_WAY : ON_THE_WAY) / 8) return;
		const b = Buffer.alloc(4);
		b.writeUInt32BE(this.owed);
		this.owed = 0;
		this.mux.frame(FRAME.ack, this.id, b);
	}
	_destroy(err, done) {
		if (this.mux.channels.delete(this.id)) this.mux.frame(FRAME.close, this.id);
		for (const [, f] of this.todo.splice(0)) f();
		done(null);
	}
}

class Mux {
	// input, output: the two directions of the connection. onOpen(channel): the
	// other end opened one.
	constructor(input, output, onOpen = () => {}) {
		this.channels = new Map();
		this.output = output;
		this.onOpen = onOpen;
		this.next = 1;
		this.turn = 0;
		this.heardAt = Date.now();
		this.over = false;
		this.blocked = false;
		let rest = Buffer.alloc(0);
		output.on('drain', () => { this.blocked = false; this.pump(); });
		input.on('data', (d) => {
			this.heardAt = Date.now();
			rest = rest.length ? Buffer.concat([rest, d]) : d;
			let at = 0;
			while (rest.length - at >= 9) {
				const size = rest.readUInt32BE(at + 5);
				if (rest.length - at - 9 < size) break;
				this._got(rest[at], rest.readUInt32BE(at + 1), rest.subarray(at + 9, at + 9 + size));
				at += 9 + size;
			}
			rest = at ? Buffer.from(rest.subarray(at)) : rest;
		});
	}
	open(mode) {
		const c = new Channel(this, this.next++, mode);
		this.channels.set(c.id, c);
		this.frame(FRAME.open, c.id, Buffer.from(mode));
		return c;
	}
	ping() { this.frame(FRAME.ping, 0); }
	frame(type, id, body = Buffer.alloc(0)) {
		if (this.over) return;
		const h = Buffer.alloc(9);
		h[0] = type;
		h.writeUInt32BE(id, 1);
		h.writeUInt32BE(body.length, 5);
		if (!this.output.write(body.length ? Buffer.concat([h, body]) : h)) this.blocked = true;
	}
	_got(type, id, body) {
		if (type === FRAME.ping) { this.frame(FRAME.pong, 0); return; }
		if (type === FRAME.open) {
			const c = new Channel(this, id, body.toString());
			this.channels.set(id, c);
			this.onOpen(c);
			return;
		}
		const c = this.channels.get(id);
		if (!c) return;
		if (type === FRAME.data) {
			const n = body.length;
			c.full = !c.push(Buffer.from(body));
			c.took(n);
		} else if (type === FRAME.ack) { c.left += body.readUInt32BE(0); this.pump(); }
		else if (type === FRAME.close) {
			this.channels.delete(id);
			for (const [, f] of c.todo.splice(0)) f();
			c.push(null);
		}
	}
	// One piece of each channel in turn; what nobody waits for goes last.
	pump() {
		while (!this.blocked && !this.over) {
			const ready = [...this.channels.values()].filter((c) => c.todo.length && (c.left > 0 || c.todo[0][0] === null));
			if (!ready.length) return;
			const now = ready.filter((c) => c.mode !== 'bulk');
			const from = now.length ? now : ready;
			const c = from.find((x) => x.id > this.turn) || from[0];
			this.turn = c.id;
			const [bytes, done] = c.todo[0];
			if (bytes === null) {
				c.todo.shift();
				this.channels.delete(c.id);
				this.frame(FRAME.close, c.id);
				done();
				c.push(null);
				continue;
			}
			const n = Math.min(bytes.length, PIECE, c.left);
			c.left -= n;
			if (n === bytes.length) c.todo.shift(); else c.todo[0][0] = bytes.subarray(n);
			this.frame(FRAME.data, c.id, bytes.subarray(0, n));
			if (n === bytes.length) done();
		}
	}
	// The connection is gone, and with it every channel.
	end() {
		if (this.over) return;
		this.over = true;
		for (const c of [...this.channels.values()]) c.destroy();
	}
}

function link() {
	process.stdout.on('error', () => process.exit(0));
	// Each line has a program of its own behind it: a long look for something in
	// one of them holds up no other, and none can take the others down.
	const mux = new Mux(process.stdin, process.stdout, (c) => {
		const p = spawn(process.execPath, [__filename, c.mode === 'attach' ? 'attach' : 'serve'], { stdio: ['pipe', 'pipe', 'ignore'] });
		p.on('error', () => c.destroy());
		p.stdin.on('error', () => {});
		c.pipe(p.stdin);
		p.stdout.pipe(c);
		c.on('close', () => { p.stdin.end(); setTimeout(() => p.kill(), 5000).unref(); });
	});
	const bye = () => { mux.end(); setTimeout(() => process.exit(0), 200); };
	process.stdin.on('end', bye);
	process.stdin.on('error', bye);
	// The PC sleeps or its network is gone: it says something every 20 seconds.
	setInterval(() => { if (Date.now() - mux.heardAt > LINK_DEAD_MS) bye(); }, 10000);
	// sweep() of another version leaves the file of a link that runs.
	const stillUsed = () => { try { fs.utimesSync(__filename, new Date(), new Date()); } catch (_) { /* gone */ } };
	stillUsed();
	setInterval(stillUsed, 3600000);
	process.stdout.write(LINK_READY);
}

// ── Transcripts ───────────────────────────────────────────────────────────
function transcriptOf(sid) {
	if (!UUID.test(sid)) return null;
	let best = null;
	let dirs = [];
	try { dirs = fs.readdirSync(PROJECTS()); } catch (_) { return null; }
	for (const d of dirs) {
		const file = path.join(PROJECTS(), d, `${sid}.jsonl`);
		try {
			const st = fs.statSync(file);
			if (!best || st.size > best.size) best = { file, size: st.size };
		} catch (_) { /* not in this folder */ }
	}
	return best;
}

function readBytes(file, from, to) {
	const fd = fs.openSync(file, 'r');
	try {
		const buf = Buffer.alloc(Math.max(0, to - from));
		let n = 0;
		while (n < buf.length) {
			const got = fs.readSync(fd, buf, n, buf.length - n, from + n);
			if (!got) break;
			n += got;
		}
		return buf.subarray(0, n);
	} finally { fs.closeSync(fd); }
}

// The folder a chat was started in: the one its transcript folder is named
// after. A chat that changed its folder names others too.
function cwdOf(file) {
	const want = path.basename(path.dirname(file));
	const text = readBytes(file, 0, Math.min(fs.statSync(file).size, 2 * 1024 * 1024)).toString('utf8');
	let first = null;
	for (const m of text.matchAll(/"cwd":("(?:[^"\\]|\\.)*")/g)) {
		let dir;
		try { dir = JSON.parse(m[1]); } catch (_) { continue; }
		if (slugOf(dir) === want) return dir;
		first = first || dir;
	}
	return first;
}
function lastCwd(file) {
	const size = fs.statSync(file).size;
	const text = readBytes(file, Math.max(0, size - 512 * 1024), size).toString('utf8');
	const all = [...text.matchAll(/"cwd":("(?:[^"\\]|\\.)*")/g)];
	try { return all.length ? JSON.parse(all[all.length - 1][1]) : null; } catch (_) { return null; }
}
// A key in the profile of this host would be paid by the token. These chats use
// the login of the host, or what config.json or its start command gives them.
function withoutKey(env, cfg, command) {
	if (!command && !(cfg.env || {}).ANTHROPIC_API_KEY) delete env.ANTHROPIC_API_KEY;
	return env;
}
const startFolder = (cfg) => expand(cfg.cwd || os.homedir());

// Where a complete line starts at or after this byte.
function lineStart(buf, at) {
	if (at <= 0) return 0;
	const i = buf.indexOf(10, at - 1);
	return i === -1 ? buf.length : i + 1;
}

// What a PC that knows `to` bytes of a transcript still needs. A long
// transcript goes over from its end; `before` fetches the pieces above.
function openTranscript({ sid, to }) {
	const t = transcriptOf(sid);
	if (!t) return { found: false };
	const { file, size } = t;
	const known = Number.isFinite(to) ? to : NaN;
	if (Number.isFinite(known) && known <= size && size - known <= WHOLE_BYTES) {
		const buf = readBytes(file, known, size);
		const end = buf.lastIndexOf(10) + 1;
		return { found: true, reset: false, from: known, to: known + end, data: buf.toString('utf8', 0, end) };
	}
	let start = 0;
	let titles = '';
	if (size > WHOLE_BYTES) {
		const head = readBytes(file, size - TAIL_BYTES, size);
		start = size - TAIL_BYTES + lineStart(head, 1);
		titles = titlesBefore(file, start);
	}
	const buf = readBytes(file, start, size);
	const end = buf.lastIndexOf(10) + 1;
	return { found: true, reset: true, start, titles, to: start + end, data: buf.toString('utf8', 0, end) };
}
// The chat's name stands in single records anywhere in the file: the last of
// each kind goes in front of a tail that lacks them.
function titlesBefore(file, end) {
	const out = [];
	const kinds = ['"type":"summary"', '"type":"ai-title"', '"type":"custom-title"'];
	const left = new Set(kinds);
	const step = 16 * 1024 * 1024;
	for (let to = end; to > 0 && left.size;) {
		const from = Math.max(0, to - step);
		const raw = readBytes(file, from, to);
		const cut = from ? lineStart(raw, 1) : 0;
		if (cut >= raw.length) break;
		const buf = raw.subarray(cut);
		for (const k of [...left]) {
			for (let i = buf.lastIndexOf(k); i !== -1; i = i ? buf.lastIndexOf(k, i - 1) : -1) {
				const a = buf.lastIndexOf(10, i) + 1;
				let b = buf.indexOf(10, i);
				if (b === -1) b = buf.length;
				let rec = null;
				try { rec = JSON.parse(buf.toString('utf8', a, b)); } catch (_) { /* text that quotes one */ }
				if (rec && `"type":"${rec.type}"` === k) { out.push(JSON.stringify(rec)); left.delete(k); break; }
			}
		}
		to = from + cut;
		if (from === 0) break;
	}
	return out.length ? `${out.join('\n')}\n` : '';
}
function before({ sid, end, bytes }) {
	const t = transcriptOf(sid);
	if (!t) return { found: false };
	for (let size = Number(bytes) || TAIL_BYTES; ; size *= 2) {
		const from = Math.max(0, Number(end) - size);
		const raw = readBytes(t.file, from, Number(end));
		const cut = from ? lineStart(raw, 1) : 0;
		// One line longer than all this: more, until it is whole.
		if (from && cut >= raw.length) continue;
		return { found: true, start: from + cut, data: raw.toString('utf8', cut) };
	}
}

// What a chat answered, for an agent that steers it from another machine: the
// last words of its newest turns, and whether the newest message has its answer.
function* spoken(text) {
	for (const l of text.split('\n')) {
		let r = null;
		try { r = JSON.parse(l); } catch (_) { continue; }
		if (r && !r.isSidechain && r.message && !r.isMeta && !r.isCompactSummary && (r.type === 'user' || r.type === 'assistant')) yield r;
	}
}
// end: 'open' (an answer follows), 'done', or 'stopped' (the turn ended without
// one). at: when that was written.
function answersIn(text) {
	const turns = [];
	let turn = null;
	let end = null;
	let at = null;
	for (const r of spoken(text)) {
		const c = r.message.content;
		if (r.type === 'user') {
			const own = !(Array.isArray(c) && c.some((b) => b && b.type === 'tool_result'));
			const words = (typeof c === 'string' ? c : (Array.isArray(c) ? c : []).map((b) => (b && b.type === 'text' ? b.text : '')).join('\n')).trimStart();
			// A command of Claude Code itself asks the model for nothing.
			if (own && /^(?:<local-command-caveat>|<command-name>|<bash-input>)/.test(words)) continue;
			at = Date.parse(r.timestamp) || at;
			if (own && /^\[Request interrupted by user/.test(words)) { end = 'stopped'; continue; }
			if (own && /^<(?:local-command|bash)-(?:stdout|stderr)>/.test(words)) { if (end === 'open') end = 'stopped'; continue; }
			end = 'open';
			if (own) turn = null;
			continue;
		}
		at = Date.parse(r.timestamp) || at;
		if (r.isApiErrorMessage) { end = 'stopped'; continue; }
		const said = (typeof c === 'string' ? c : (Array.isArray(c) ? c : []).filter((b) => b && b.type === 'text').map((b) => b.text).join('\n')).trim();
		// Claude's own filler after a note that asked for nothing.
		if (r.message.model === '<synthetic>' && said === 'No response requested.') { if (end === 'open') end = 'done'; continue; }
		end = r.message.stop_reason === 'tool_use' ? 'open' : 'done';
		if (!said) continue;
		if (!turn) turns.push(turn = {});
		Object.assign(turn, { text: said, at: Date.parse(r.timestamp) || null, model: r.message.model || null });
	}
	return { turns, end, at };
}
const ANSWERS_MAX = 64 * 1024 * 1024;
function answers({ sid, last = 1 }) {
	const run = holderOf(sid);
	const t = transcriptOf((run && run.sid) || sid) || transcriptOf(sid);
	if (!t && !run) return { found: false };
	const n = Math.min(50, Math.max(0, Number(last) || 0));
	let got = { turns: [], end: null, at: null };
	for (let size = 1024 * 1024; t; size *= 4) {
		const from = Math.max(0, t.size - size);
		const raw = readBytes(t.file, from, t.size);
		got = answersIn(textOf(raw.subarray(from ? lineStart(raw, 1) : 0)));
		if (!from || size >= ANSWERS_MAX || (got.end && got.turns.length >= n)) break;
	}
	// Its process rests since after the last line: that turn gets no answer.
	if (got.end === 'open' && run && (run.status === 'idle' || run.status === 'shell') && run.at > got.at) got.end = 'stopped';
	return { found: true, status: run ? run.status : null, waitingFor: run ? run.waitingFor || null : null, end: got.end, replies: n ? got.turns.slice(-n) : [] };
}

// A fork made on the PC: a new transcript beside the one it came from. A PC
// that knows only the end of a long chat leaves the `missing` bytes above it to
// this machine.
function putTranscript({ sid, from, data, missing = 0 }) {
	const src = transcriptOf(from);
	if (!UUID.test(sid) || !src) throw new Error('no such chat');
	const above = missing ? Buffer.from(readBytes(src.file, 0, Math.min(missing, src.size)).toString('latin1').split(`"sessionId":"${from}"`).join(`"sessionId":"${sid}"`), 'latin1') : Buffer.alloc(0);
	fs.writeFileSync(path.join(path.dirname(src.file), `${sid}.jsonl`), Buffer.concat([above, Buffer.from(data, 'utf8')]), { flag: 'wx', mode: 0o600 });
	return { start: above.length };
}

// A chat that moves here from a PC (tools/move-chat.cjs), in pieces, packed.
// It belongs to the folder where the chats of this host start.
function takeTranscript({ sid, part, parts, sum, data }) {
	if (!UUID.test(sid) || !Number.isInteger(part) || !(part >= 0 && part < parts)) throw new Error('not a chat');
	if (transcriptOf(sid)) throw new Error('a chat with this id is here already');
	fs.mkdirSync(RUN, { recursive: true, mode: 0o700 });
	const tmp = path.join(RUN, `${sid}.part`);
	fs.writeFileSync(tmp, Buffer.from(data, 'base64'), { flag: part ? 'a' : 'w', mode: 0o600 });
	if (part + 1 < parts) return { more: true };
	try {
		const text = zlib.gunzipSync(fs.readFileSync(tmp));
		const got = createHash('sha256').update(text).digest('hex');
		if (got !== sum) throw new Error('the chat did not arrive whole');
		const dir = path.join(PROJECTS(), slugOf(fs.realpathSync(startFolder(config()))));
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const file = path.join(dir, `${sid}.jsonl`);
		fs.writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
		fs.renameSync(`${file}.tmp`, file);
		return { size: text.length, sum: got };
	} finally { try { fs.unlinkSync(tmp); } catch (_) { /* gone */ } }
}
// The PC could not finish the move: its copy goes again, unless somebody used it.
function giveBack({ sid, sum }) {
	if (!UUID.test(sid)) throw new Error('not a chat id');
	const gone = (f) => { try { fs.unlinkSync(f); } catch (_) { /* none */ } };
	gone(path.join(RUN, `${sid}.part`));
	const t = transcriptOf(sid);
	if (t && (fs.existsSync(path.join(RUN, `${sid}.json`)) || createHash('sha256').update(fs.readFileSync(t.file)).digest('hex') !== sum)) return { used: true };
	if (t) fs.unlinkSync(t.file);
	gone(RUNS_ON(sid));
	return {};
}
// What a chat runs on when it is not what config.json gives every chat. What is
// picked in the chat later takes its place.
const RUNS_ON = (sid) => path.join(DIR, 'chats', `${sid}.json`);
function setRunsOn({ sid, model, effort }) {
	if (!UUID.test(sid)) throw new Error('not a chat id');
	if (model && !/^[\w.:/[\]-]{1,100}$/.test(model)) throw new Error('not a model');
	if (effort && !/^(?:low|medium|high|xhigh|max)$/.test(effort)) throw new Error('not an effort');
	fs.mkdirSync(path.dirname(RUNS_ON(sid)), { recursive: true, mode: 0o700 });
	fs.writeFileSync(RUNS_ON(sid), JSON.stringify({ ...(model ? { model } : {}), ...(effort ? { effort } : {}) }), { mode: 0o600 });
	return {};
}

function forgetPick(sid, m) {
	const own = readJson(RUNS_ON(sid));
	if (!own) return;
	const c = m.message.content;
	const text = typeof c === 'string' ? c : c.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');
	if (/(^|\n)\s*\/model\b/.test(text)) delete own.model;
	if (/(^|\n)\s*\/effort\b/.test(text)) delete own.effort;
	try { setRunsOn({ sid, ...own }); } catch (_) { /* stays as it was */ }
}
function keepPick(sid, q) {
	const own = readJson(RUNS_ON(sid));
	if (!own) return;
	const to = q.subtype === 'set_model' ? { model: q.model } : q.subtype === 'apply_flag_settings' && q.settings ? { model: q.settings.model, effort: q.settings.effortLevel } : {};
	for (const k of ['model', 'effort']) if (to[k] && to[k] !== 'default') own[k] = to[k];
	try { setRunsOn({ sid, ...own }); } catch (_) { /* a word this file does not know */ }
}

function rename({ sid, name }) {
	const t = transcriptOf(sid);
	if (!t) throw new Error('no such chat');
	fs.appendFileSync(t.file, `${JSON.stringify({ type: 'custom-title', customTitle: String(name), sessionId: sid })}\n`);
	return {};
}

// ── Files ─────────────────────────────────────────────────────────────────
const lists = new Map();
function filesIn(dir) {
	const known = lists.get(dir);
	if (known && Date.now() - known.at < 20000) return known.list;
	const list = new Promise((resolve) => {
		execFile('git', ['-C', dir, 'ls-files', '-co', '--exclude-standard'], { maxBuffer: 256 * 1024 * 1024 }, (err, out) => {
			if (!err) return resolve(out.split('\n').filter(Boolean));
			const found = [];
			const walk = (rel, depth) => {
				if (found.length > 20000 || depth > 8) return;
				let names = [];
				try { names = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch (_) { return; }
				for (const n of names) {
					if (n.name === 'node_modules' || n.name === '.git') continue;
					const p = rel ? `${rel}/${n.name}` : n.name;
					if (n.isDirectory()) walk(p, depth + 1); else found.push(p);
				}
			};
			walk('', 0);
			resolve(found);
		});
	});
	lists.set(dir, { at: Date.now(), list });
	return list;
}
function foldersOf(sid) {
	const t = sid && transcriptOf(sid);
	const own = t && cwdOf(t.file);
	const rec = sid && readJson(path.join(RUN, `${sid}.json`));
	const base = own || (rec && rec.cwd) || startFolder(config());
	const now = t && lastCwd(t.file);
	return now && now !== base ? [base, now] : [base];
}
const MAX_LISTED = 100;
async function listFiles({ sid, pattern }) {
	const [base] = foldersOf(sid);
	const text = String(pattern || '');
	const entry = (p, isDir) => ({ path: isDir ? `${p}/` : p, name: path.posix.basename(p), type: isDir ? 'directory' : 'file' });
	if (/^(\/|~)/.test(text)) {
		const full = expand(text);
		const dir = text.endsWith('/') || text === '~' ? full : path.dirname(full);
		const want = text.endsWith('/') || text === '~' ? '' : path.basename(full).toLowerCase();
		let names = [];
		try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return { files: [] }; }
		return { files: names.filter((n) => n.name.toLowerCase().includes(want)).slice(0, MAX_LISTED).map((n) => entry(path.join(dir, n.name), n.isDirectory())) };
	}
	const files = await filesIn(base);
	const want = text.toLowerCase().replace(/^\.\//, '').replace(/\/$/, '');
	const dirs = new Set();
	for (const f of files) for (let i = f.indexOf('/'); i !== -1; i = f.indexOf('/', i + 1)) dirs.add(f.slice(0, i));
	const rank = (p) => {
		const low = p.toLowerCase();
		const name = path.posix.basename(low);
		if (!want) return p.split('/').length;
		if (name === want) return 0;
		if (name.startsWith(want)) return 1;
		if (name.includes(want)) return 2;
		if (low.includes(want)) return 3;
		let i = 0;
		for (const c of low) if (c === want[i]) i++;
		return i === want.length ? 4 : -1;
	};
	const all = [];
	for (const [set, isDir] of [[dirs, true], [files, false]]) {
		for (const p of set) { const r = rank(p); if (r >= 0) all.push({ p, r, isDir }); }
	}
	all.sort((a, b) => a.r - b.r || a.p.length - b.p.length || (a.p < b.p ? -1 : 1));
	return { files: all.slice(0, MAX_LISTED).map((x) => entry(x.p, x.isDir)) };
}
// The file a link in a chat means: as written, from the folder of the chat or
// the folder it works in now, else the listed file that ends like it.
async function findFile({ sid, file }) {
	const raw = expand(String(file || ''));
	const bases = foldersOf(sid);
	const tries = path.isAbsolute(raw) ? [raw] : bases.map((b) => path.resolve(b, raw));
	for (const p of tries) {
		try { const st = fs.statSync(p); return { found: true, path: p, size: st.size, mtime: st.mtimeMs, dir: st.isDirectory() }; } catch (_) { /* next */ }
	}
	if (!path.isAbsolute(raw)) {
		const end = `/${raw.replace(/^\.\//, '').toLowerCase()}`;
		for (const b of bases) {
			const hit = (await filesIn(b)).find((f) => `/${f}`.toLowerCase().endsWith(end));
			if (hit) return findFile({ sid, file: path.join(b, hit) });
		}
	}
	return { found: false };
}
const MAX_FILE = 50 * 1024 * 1024;
function readFile({ path: p }) {
	const st = fs.statSync(p);
	if (st.isDirectory()) throw new Error('is a folder');
	if (st.size > MAX_FILE) throw new Error(`is larger than ${MAX_FILE / 1024 / 1024} MB`);
	return { data: fs.readFileSync(p).toString('base64'), size: st.size, mtime: st.mtimeMs };
}

// ── Who runs a chat ───────────────────────────────────────────────────────
// After /clear a chat goes on under a new id, and so do its files here. `panel`:
// a window that has not heard of the new id yet still means its own chat.
const holderOf = (sid, panel) => {
	if (!UUID.test(sid)) return null;
	const up = (r) => (r && r.pid && alive(r.pid) ? r : null);
	const own = up(readJson(path.join(RUN, `${sid}.json`)));
	if (own) return own;
	let names = [];
	try { names = fs.readdirSync(RUN); } catch (_) { return null; }
	for (const n of names) {
		const r = n.endsWith('.json') ? readJson(path.join(RUN, n)) : null;
		if (r && panel && r.panel === panel && (r.was || []).includes(sid) && up(r)) return r;
	}
	return null;
};
// A claude process on this host that has the chat open and is not ours: a
// terminal, for example. Two processes would write one transcript.
function heldElsewhere(sid) {
	const own = holderOf(sid);
	let names = [];
	try { names = fs.readdirSync(SESSIONS()); } catch (_) { return null; }
	for (const n of names) {
		if (!n.endsWith('.json')) continue;
		const r = readJson(path.join(SESSIONS(), n));
		if (r && r.sessionId === sid && r.pid && alive(r.pid) && !(own && own.claude === r.pid)) return { pid: r.pid };
	}
	return null;
}
function status() {
	const out = [];
	let names = [];
	try { names = fs.readdirSync(RUN); } catch (_) { return { chats: [] }; }
	for (const n of names) {
		if (!n.endsWith('.json')) continue;
		const r = holderOf(n.slice(0, -5));
		if (r) out.push(r);
	}
	return { chats: out };
}
function endChat({ sid }) {
	const r = holderOf(sid);
	if (!r) return { ended: false };
	return new Promise((resolve) => {
		const s = net.connect(path.join(RUN, `${r.sid}.sock`));
		s.on('error', () => resolve({ ended: false }));
		s.on('connect', () => s.write(`${JSON.stringify({ end: true })}\n`));
		s.on('close', () => resolve({ ended: true }));
	});
}

// ── What a chat used ──────────────────────────────────────────────────────
// Counting the tokens of a transcript. Agent View on the PC counts its own
// chats with the same code (chatCost.js), so both sides agree. There are no
// prices here: they stand in chatCost.js.
const COUNT_CHUNK = 16 * 1024 * 1024;
const LINE_MAX = 256 * 1024 * 1024;
const BLOB_HEAD = Buffer.from('{"type":"api-request-blob"');

// The complete lines of an open file from at.offset on, some at a time, as
// text. at.offset moves along; a line still being written waits for the next
// call. In pieces, because V8 refuses a string of more than 512 MB and
// transcripts reach 2 GB. The logged request bodies (api-request-blob) are most
// of the bytes and say nothing about the chat: they are dropped before they
// become text, also when one ends in a later piece or a later call
// (at.skipping). So is any line over LINE_MAX. Each piece yields, also an empty
// text, so a caller can rest there.
function* wholeLines(fd, at, size, bytes = COUNT_CHUNK) {
	let pos = at.offset;
	let carry = null;
	while (pos < size) {
		const buf = Buffer.allocUnsafe(Math.min(bytes, size - pos));
		const got = fs.readSync(fd, buf, 0, buf.length, pos);
		if (got <= 0) return; // shrank meanwhile: the next pass sees it
		pos += got;
		let piece = buf.subarray(0, got);
		if (at.skipping) {
			const lf = piece.indexOf(10);
			if (lf < 0) { at.offset = pos; yield ''; continue; }
			piece = piece.subarray(lf + 1);
			at.offset = pos - piece.length;
			at.skipping = false;
		}
		if (carry) piece = Buffer.concat([carry, piece]);
		const end = piece.lastIndexOf(10);
		if (end < 0) {
			if (piece.length > LINE_MAX || isBlob(piece, 0)) { at.skipping = true; carry = null; at.offset = pos; }
			else carry = piece;
			yield '';
			continue;
		}
		const tail = piece.subarray(end + 1);
		at.skipping = isBlob(tail, 0);
		at.offset = at.skipping ? pos : pos - tail.length;
		carry = tail.length && !at.skipping ? Buffer.from(tail) : null;
		yield textOf(piece, end + 1);
	}
}
const isBlob = (buf, at) => buf.length - at >= BLOB_HEAD.length && buf.compare(BLOB_HEAD, 0, BLOB_HEAD.length, at, at + BLOB_HEAD.length) === 0;
// The lines of buf up to `end`, without the logged request bodies.
function textOf(buf, end = buf.length) {
	let text = '';
	let from = 0;
	for (let at = 0; at < end;) {
		const next = buf.indexOf(10, at) + 1;
		if (isBlob(buf, at)) { text += buf.toString('utf8', from, at); from = next; }
		at = next;
	}
	return text + buf.toString('utf8', from, end);
}

// One answer: what it is billed as, and its tokens.
//   key  model, then "f" for fast mode, "u" for processing in the US only, "l"
//        for a prompt of more than 100,000 tokens (Haiku 5.5 costs more there)
//   t    [answers, input, output, cache read, cache write 5m, cache write 1h]
function answerOf(message) {
	const u = message.usage;
	const c = u.cache_creation || {};
	const write1h = c.ephemeral_1h_input_tokens || 0;
	// Older records carry only the total.
	const write5m = c.ephemeral_5m_input_tokens || Math.max(0, (u.cache_creation_input_tokens || 0) - write1h);
	const input = u.input_tokens || 0;
	const read = u.cache_read_input_tokens || 0;
	const flags = `${u.speed === 'fast' ? 'f' : ''}${/^us/i.test(u.inference_geo || '') ? 'u' : ''}${input + read + write5m + write1h > 100000 ? 'l' : ''}`;
	return { key: `${message.model || ''}|${flags}`, t: [1, input, u.output_tokens || 0, read, write5m, write1h] };
}

// Claude Code writes one answer as several records, one per content block, and
// each repeats the usage of the whole answer: a later record of the same id
// replaces the earlier one. A fork starts with a copy of the chat it came
// from; the copied answers name that chat and are counted there. Agent View copies
// the transcripts of its subagents as they are: `chat`, set for a subagent, is
// the chat whose folder the transcript lies in, and records of another chat are
// copies.
class UsageCount {
	constructor(saved) {
		const s = saved || {};
		this.sums = {};
		for (const [key, t] of Object.entries(s.sums || {})) this.sums[key] = [...t];
		this.byId = new Map((s.open || []).map(([id, key, t]) => [id, { key, t }]));
		this.last = s.last || null;
		// The first answer of a subagent of the kind "fork" is one of its chat's.
		this.first = s.first || null;
		this.fork = !!s.fork;
		this.chat = null;
		this.searches = s.searches || 0;
		this.copied = s.copied || 0;
		this.lastCopied = s.lastCopied || null;
		// Web searches that have no result yet.
		this.asked = new Set(s.asked || []);
		// What OpenRouter billed for the answers under a key with "b".
		this.billed = s.billed || 0;
	}

	// -> the answer in this record, copied or not, or null.
	add(record) {
		const message = record.message;
		if (!message) return null;
		const blocks = Array.isArray(message.content) ? message.content : [];
		if (!message.usage) {
			// A web search costs a fee on top of tokens. Its own request is not in
			// the transcript, so the answered calls are counted. A failed one is free.
			for (const b of this.asked.size ? blocks : []) {
				if (!b || b.type !== 'tool_result' || !this.asked.delete(b.tool_use_id) || b.is_error) continue;
				const n = record.toolUseResult && record.toolUseResult.searchCount;
				this.searches += Number.isFinite(n) ? n : 1;
			}
			return null;
		}
		const answer = answerOf(message);
		const id = message.id;
		const own = this.chat || record.sessionId;
		if (own && [record.sessionId, record.requestSessionId, record.forkedFrom && record.forkedFrom.sessionId].some((s) => s && s !== own)) {
			if (this.lastCopied !== id) this.copied++;
			this.lastCopied = id || 'none';
			return answer;
		}
		this.lastCopied = null;
		if (!String(message.model || '').includes('/')) for (const b of blocks) if (b && b.type === 'tool_use' && b.name === 'WebSearch') this.asked.add(b.id);
		if (!id) { this.sum(answer); return answer; }
		if (!this.first || this.first[0] === id) { this.first = [id, answer.key, answer.t]; return answer; }
		this.byId.set(id, answer);
		this.last = id;
		return answer;
	}

	// Whether a line can matter to add(), before it is parsed.
	wants(line) {
		return !line.startsWith('{"type":"api-request-blob"') && (line.includes('"usage"') || (this.asked.size > 0 && line.includes('"tool_result"')));
	}

	sum({ key, t }) { const s = this.sums[key] || (this.sums[key] = [0, 0, 0, 0, 0, 0]); t.forEach((n, i) => { s[i] += n; }); }

	// What the next pass starts from, short. bill(id) -> what OpenRouter billed
	// for an answer, undefined before the bill is there; such an answer stays
	// open. So does the newest one: more of its records may come.
	save(bill = null) {
		const all = new UsageCount({ sums: this.sums, billed: this.billed });
		const open = [];
		for (const [id, a] of this.byId) {
			const usd = bill && a.key.includes('/') ? bill(id) : null;
			if (id === this.last || usd === undefined) open.push([id, a.key, a.t]);
			else if (usd === null) all.sum(a);
			else { all.billed += usd; all.sum({ key: `${a.key}b`, t: a.t }); }
		}
		const out = { sums: all.sums, open, last: this.last, first: this.first, fork: this.fork, searches: this.searches, copied: this.copied, lastCopied: this.lastCopied, asked: [...this.asked], billed: all.billed };
		for (const k of Object.keys(out)) if (!out[k] || (Array.isArray(out[k]) && !out[k].length)) delete out[k];
		return out;
	}
}

// The transcripts of the subagents of a chat, those of its workflows included.
function subagentFiles(base) {
	const dirs = [base];
	try { for (const d of fs.readdirSync(path.join(base, 'workflows'))) dirs.push(path.join(base, 'workflows', d)); } catch (_) { /* none */ }
	return dirs.flatMap((dir) => { try { return fs.readdirSync(dir).filter((n) => /^agent-.*\.jsonl$/.test(n)).map((n) => path.join(dir, n)); } catch (_) { return []; } });
}

// The chat a subagent's transcript belongs to: the folder above "subagents".
const chatOfSubagent = (file) => { const at = file.split(path.sep).lastIndexOf('subagents'); const sid = at > 0 ? file.split(path.sep)[at - 1] : ''; return UUID.test(sid) ? sid : null; };

// The counts of a chat on this host and of its subagents. Only what was added
// since the last question is read.
const counted = new Map();
async function countFile(file, isFork) {
	const was = counted.get(file);
	const { size } = fs.statSync(file);
	const now = was && was.offset <= size ? { ...was } : { offset: 0, skipping: false, count: {} };
	if (now.offset < size) {
		const count = new UsageCount(now.count);
		count.chat = chatOfSubagent(file);
		const fd = fs.openSync(file, 'r');
		try {
			for (const text of wholeLines(fd, now, size)) {
				for (const line of text.split('\n')) {
					if (!count.wants(line)) continue;
					let record;
					try { record = JSON.parse(line); } catch (_) { continue; }
					count.add(record);
				}
				// Others ask this process too.
				await new Promise((r) => setImmediate(r));
			}
		} finally { fs.closeSync(fd); }
		now.count = count.save();
		counted.set(file, now);
	}
	return isFork ? { ...now.count, fork: true } : now.count;
}
async function usage({ sid }) {
	const t = transcriptOf(sid);
	if (!t) return { found: false };
	const main = await countFile(t.file);
	const subs = [];
	for (const file of subagentFiles(path.join(t.file.slice(0, -'.jsonl'.length), 'subagents'))) {
		const isFork = (readJson(`${file.slice(0, -'.jsonl'.length)}.meta.json`) || {}).agentType === 'fork';
		try { subs.push(await countFile(file, isFork)); } catch (_) { /* gone meanwhile */ }
	}
	return { found: true, main, subs };
}

// ── What other chats learned ──────────────────────────────────────────────
// The programs for it come from the PC and lie beside the texts, where the
// chats of this host find them (tools/chat-sync.cjs).
const CHATS_BIN = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'agent-view', 'chats', 'bin');
function chats(q) {
	if (config().chats !== true) return { wanted: false };
	const dir = CHATS_BIN();
	if (q.step === 'bin') {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		for (const f of q.files) {
			if (!/^[a-z-]+\.cjs$/.test(f.name)) throw new Error('not a program name');
			fs.writeFileSync(path.join(dir, `${f.name}.tmp`), f.text, { mode: 0o600 });
			fs.renameSync(path.join(dir, `${f.name}.tmp`), path.join(dir, f.name));
			delete require.cache[path.join(dir, f.name)];
		}
		fs.writeFileSync(path.join(dir, 'sum'), String(q.sum), { mode: 0o600 });
		return { wanted: true };
	}
	if (q.step === 'state') {
		let sum = null;
		try { sum = fs.readFileSync(path.join(dir, 'sum'), 'utf8'); } catch (_) { /* first time */ }
		if (sum !== q.bin) return { wanted: true, binMissing: true };
	}
	return { wanted: true, ...require(path.join(dir, 'chat-sync.cjs')).serve(q) };
}

// ── serve ─────────────────────────────────────────────────────────────────
function serve() {
	const ops = {
		open: (q) => { const r = openTranscript(q); return { ...r, heldElsewhere: heldElsewhere(q.sid), running: !!holderOf(q.sid) }; },
		before, put: putTranscript, answers, take: takeTranscript, 'give-back': giveBack, 'runs-on': setRunsOn, rename, files: listFiles, find: findFile, read: readFile, end: endChat, release, status, chats, usage,
		folder: () => ({ cwd: startFolder(config()), home: os.homedir() }),
	};
	process.stdout.on('error', () => process.exit(0));
	eachLine(process.stdin, (line) => {
		let q;
		try { q = JSON.parse(line); } catch (_) { return; }
		Promise.resolve().then(() => {
			if (!Object.hasOwn(ops, q.op)) throw new Error(`unknown request ${q.op}`);
			return ops[q.op](q);
		}).then((r) => ({ id: q.id, ok: true, ...r }), (e) => ({ id: q.id, ok: false, error: e.message }))
			.then((r) => process.stdout.write(`${JSON.stringify(r)}\n`));
	});
	process.stdin.on('end', () => process.exit(0));
	process.stdout.write('{"ready":true}\n');
}

// ── attach ────────────────────────────────────────────────────────────────
function attach() {
	let first = true;
	let sock = null;
	const waiting = [];
	const fail = (why) => process.stdout.write(`0\t${JSON.stringify({ __refused: why })}\n`, () => process.exit(1));
	process.stdout.on('error', () => process.exit(0));
	eachLine(process.stdin, (line) => {
		if (!first) { if (sock) sock.write(`${line}\n`); else waiting.push(line); return; }
		first = false;
		const h = JSON.parse(line);
		if (!UUID.test(h.sid)) return fail('not a chat id');
		const other = heldElsewhere(h.sid);
		const holder = holderOf(h.sid, h.panel);
		if (other && !holder) return fail(`This chat is open in a terminal on this host (process ${other.pid}). Close it there first.`);
		fs.mkdirSync(RUN, { recursive: true, mode: 0o700 });
		const key = holder ? holder.sid : h.sid;
		const sp = path.join(RUN, `${key}.sock`);
		const lock = path.join(RUN, `${key}.lock`);
		let starts = 0;
		const since = Date.now();
		// Two connections at once start one process. The lock goes when it is up.
		const mayStart = () => {
			// Coming up, or still ending. After 15 s the record is one that a crash
			// left, and its number belongs to another program.
			if (Date.now() - since < ENDING_MS && holderOf(key)) return false;
			try { if (Date.now() - fs.statSync(lock).mtimeMs > 15000) fs.unlinkSync(lock); } catch (_) { /* none */ }
			try { fs.closeSync(fs.openSync(lock, 'wx', 0o600)); return true; } catch (_) { return false; }
		};
		const go = (n) => {
			const s = net.connect(sp);
			s.on('connect', () => {
				sock = s;
				s.write(`${line}\n`);
				for (const w of waiting.splice(0)) s.write(`${w}\n`);
				s.pipe(process.stdout);
				s.on('close', () => process.exit(0));
			});
			s.on('error', () => {
				if (sock) return process.exit(1);
				if (Date.now() - since > START_MS) return fail('the helper on this host did not start');
				if (starts < 5 && mayStart()) {
					// A terminal can have taken the chat since, or its last claude is
					// just ending.
					const now = heldElsewhere(key);
					if (now) {
						try { fs.unlinkSync(lock); } catch (_) { /* gone */ }
						if (Date.now() - since > ENDING_MS) return fail(`This chat is open in a terminal on this host (process ${now.pid}). Close it there first.`);
						setTimeout(go, 200, n + 1);
						return;
					}
					starts++;
					try { fs.unlinkSync(sp); } catch (_) { /* none left */ }
					sweep();
					const log = fs.openSync(path.join(RUN, `${h.sid}.log`), 'a', 0o600);
					fs.writeFileSync(path.join(RUN, `${h.sid}.start`), line, { mode: 0o600 });
					const words = config().start || ['{node}', '{helper}', 'hold', '{sid}'];
					const [cmd, ...rest] = withWords(words, h.sid);
					const c = spawn(cmd, rest, { detached: true, stdio: ['ignore', log, log], cwd: os.homedir() });
					c.on('error', (e) => fail(`${cmd}: ${e.message}`));
					// The start command said no (the old process is just ending, for
					// example): once more in a second.
					c.on('exit', (code) => { if (code) setTimeout(() => { try { fs.unlinkSync(lock); } catch (_) { /* gone */ } }, 1000); });
					c.unref();
				}
				// Often at first: most chats are up within half a second.
				setTimeout(go, n < 50 ? 20 : 100, n + 1);
			});
		};
		go(0);
	});
	process.stdin.on('end', () => process.exit(0));
}
const withWords = (words, sid) => words.map((w) => String(w).replace(/\{(node|helper|sid)\}/g, (m, k) => ({ node: process.execPath, helper: __filename, sid })[k]));

// ── A chat in a terminal ──────────────────────────────────────────────────
// VS Code closes a terminal whose program has ended: the reason stays to read.
function ask(text) {
	process.stdout.write(`\r\n${text}\r\n`);
	return new Promise((r) => {
		process.stdin.once('end', () => process.exit(0));
		process.stdin.once('data', () => { process.stdin.pause(); r(); });
		process.stdin.resume();
	});
}
const sayAndWait = (text) => ask(`${text}\r\n\r\nPress Enter to close this terminal.`).then(() => process.exit(0));
const FAILED_MS = 20000;
// The program has the terminal; this one only waits for its end.
function inThisTerminal(cmd, args, options = {}) {
	for (const s of ['SIGINT', 'SIGQUIT']) process.on(s, () => {});
	const at = Date.now();
	const p = spawn(cmd, args, { ...options, stdio: 'inherit' });
	// An error after the start is a signal that sudo does not take from here; it
	// hears of a closed terminal by itself.
	p.on('error', (e) => { if (!p.pid) sayAndWait(`${cmd} could not start: ${e.message}`); });
	p.on('exit', (code) => {
		// From 128 on: somebody ended it, another terminal for example.
		if (code && code < 128 && Date.now() - at < FAILED_MS) sayAndWait('The chat did not start. The reason stands above.');
		else process.exit(code === null ? 1 : code);
	});
	for (const s of ['SIGTERM', 'SIGHUP']) process.on(s, () => { p.kill(s); if (s === 'SIGHUP') setTimeout(() => process.exit(1), 5000).unref(); });
}
// Ends the claude of a chat that runs in a terminal here. A connection that
// broke off can leave one behind for a long time.
async function release({ sid }) {
	const other = heldElsewhere(sid);
	if (!other) return { released: true };
	for (const [signal, ms] of [['SIGTERM', 8000], ['SIGKILL', 2000]]) {
		try { process.kill(other.pid, signal); } catch (_) { /* gone */ }
		for (const until = Date.now() + ms; alive(other.pid) && Date.now() < until;) await new Promise((r) => setTimeout(r, 100));
		if (!alive(other.pid)) return { released: true };
	}
	return { released: false };
}
function terminal(sid) {
	if (!UUID.test(sid)) throw new Error('not a chat id');
	const words = config().terminal;
	if (!words) return interactive(sid);
	const [cmd, ...rest] = withWords(words, sid);
	return inThisTerminal(cmd, rest, { cwd: os.homedir() });
}
async function interactive(sid) {
	if (!UUID.test(sid)) throw new Error('not a chat id');
	const own = holderOf(sid);
	if (own && own.status !== 'idle') return sayAndWait('This chat is working in the background on this host. Open it again when it has finished.');
	if (own) {
		await endChat({ sid: own.sid });
		for (const until = Date.now() + ENDING_MS; holderOf(sid) && Date.now() < until;) await new Promise((r) => setTimeout(r, 200));
	}
	const other = heldElsewhere(sid);
	if (other) {
		await ask(`This chat is open in another terminal on this host (process ${other.pid}).\r\n\r\nPress Enter to end it there and go on here, or close this terminal.`);
		if (!(await release({ sid })).released) return sayAndWait('It could not be ended there.');
	}
	// A window that opens the chat in this moment waits, and then finds claude.
	fs.mkdirSync(RUN, { recursive: true, mode: 0o700 });
	const lock = path.join(RUN, `${sid}.lock`);
	try {
		fs.closeSync(fs.openSync(lock, 'wx', 0o600));
		let mine = true;
		const open = () => { if (mine) { mine = false; try { fs.unlinkSync(lock); } catch (_) { /* gone */ } } };
		setTimeout(open, 10000).unref();
		process.on('exit', open);
	} catch (_) { /* a start is under way, or was cut off */ }
	const cfg = config();
	const old = transcriptOf(sid);
	const cwd = (old && cwdOf(old.file)) || startFolder(cfg);
	const env = withoutKey({ ...process.env, ...(cfg.env || {}) }, cfg, cfg.terminal);
	if (process.getuid && process.getuid() === 0) env.IS_SANDBOX = '1';
	await skipFirstRun(cwd, env);
	const runs = readJson(RUNS_ON(sid)) || {};
	const args = withSettings([], { ...(cfg.settings || {}), ...(runs.effort && runs.effort !== 'max' ? { effortLevel: runs.effort } : {}) });
	if (runs.model || (!old && cfg.model)) args.push(`--model=${runs.model || cfg.model}`);
	if (runs.effort) args.push(`--effort=${runs.effort}`);
	args.push(old ? `--resume=${sid}` : `--session-id=${sid}`);
	const [bin, ...first] = [].concat(cfg.claude || 'claude');
	return inThisTerminal(expand(bin), [...first, ...args], { cwd, env });
}
// A user that has only had chats in the panel never saw Claude Code's first
// screens (theme, login, trust in the folder), and a terminal would begin with
// them. Only what is missing is written, under the lock Claude Code takes too.
async function skipFirstRun(cwd, env = process.env) {
	const real = (p) => { try { return fs.realpathSync(p); } catch (_) { return p; } };
	const file = real(path.join(env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json'));
	cwd = real(cwd);
	const lock = `${file}.lock`;
	const missing = (c) => !c.hasCompletedOnboarding || !((c.projects || {})[cwd] || {}).hasTrustDialogAccepted;
	const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return e.code === 'ENOENT' ? {} : null; } };
	const now = read();
	if (!now || !missing(now)) return false;
	let mine = false;
	for (let i = 0; i < 50 && !mine; i++) {
		try { fs.mkdirSync(lock); mine = true; } catch (_) { await new Promise((r) => setTimeout(r, 100)); }
	}
	if (!mine) return false; // then the screens come, and nothing is lost
	try {
		const c = read();
		if (!c || !missing(c)) return false;
		c.hasCompletedOnboarding = true;
		c.projects = c.projects || {};
		c.projects[cwd] = { ...c.projects[cwd], hasTrustDialogAccepted: true };
		let mode = 0o600;
		try { mode = fs.statSync(file).mode & 0o777; } catch (_) { /* a new one */ }
		const tmp = `${file}.${process.pid}.agent-view`;
		fs.writeFileSync(tmp, JSON.stringify(c, null, 2), { mode });
		fs.renameSync(tmp, file);
		return true;
	} catch (_) { return false; } finally { try { fs.rmdirSync(lock); } catch (_) { /* gone */ } }
}

// Old copies of this file and what ended chats left.
function sweep() {
	const old = Date.now() - 7 * 24 * 3600000;
	for (const [dir, test] of [[DIR, (n) => /^holder-[0-9a-f]+\.js$/.test(n) && n !== path.basename(__filename)], [RUN, (n) => UUID.test(n.slice(0, 36)) && !holderOf(n.slice(0, 36))]]) {
		let names = [];
		try { names = fs.readdirSync(dir); } catch (_) { continue; }
		for (const n of names) {
			try { if (test(n) && fs.statSync(path.join(dir, n)).mtimeMs < old) fs.unlinkSync(path.join(dir, n)); } catch (_) { /* gone */ }
		}
	}
}

// ── hold ──────────────────────────────────────────────────────────────────
// Claude Code's settings of the panel and of config.json in one --settings.
function withSettings(args, extra) {
	const out = [];
	let own = {};
	for (let i = 0; i < args.length; i++) {
		const eq = args[i].startsWith('--settings=');
		if (!eq && args[i] !== '--settings') { out.push(args[i]); continue; }
		try { own = JSON.parse(eq ? args[i].slice('--settings='.length) : args[++i]); } catch (_) { own = {}; }
	}
	const all = { ...own, ...extra, ...(own.env || extra.env ? { env: { ...(own.env || {}), ...(extra.env || {}) } } : {}) };
	if (Object.keys(all).length) out.push(`--settings=${JSON.stringify(all)}`);
	return out;
}

// "/model x" typed into a chat also becomes the default of the user it runs
// as, and with it of every other program there. The pick holds for its chat:
// this puts back what the settings said before.
const PICKS = ['model', 'effortLevel', 'fastMode'];
const isPick = (m) => {
	const c = m.message && m.message.content;
	const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n') : '';
	return /(^|\n)\s*\/(model|effort|fast)\b/.test(text);
};
function keepSettings(file = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json')) {
	const read = () => { try { return fs.readFileSync(file, 'utf8'); } catch (_) { return null; } };
	const was = read();
	return () => {
		const now = read();
		if (now === null || now === was) return false;
		try {
			const a = was === null ? {} : JSON.parse(was);
			const b = JSON.parse(now);
			if (PICKS.every((k) => a[k] === b[k])) return false;
			for (const k of PICKS) { if (a[k] === undefined) delete b[k]; else b[k] = a[k]; }
			const flat = (x) => JSON.stringify(Object.entries(x).sort(([p], [q]) => (p < q ? -1 : 1)));
			const tmp = `${file}.${process.pid}.tmp`;
			fs.writeFileSync(tmp, was !== null && flat(a) === flat(b) ? was : `${JSON.stringify(b, null, 2)}\n`, { mode: fs.statSync(file).mode & 0o777 });
			fs.renameSync(tmp, file);
			return true;
		} catch (_) { return false; }
	};
}

// What the panel is asked: a question for the user, or something its own code
// answers at once.
const QUESTIONS = new Set(['can_use_tool', 'request_user_dialog', 'elicitation']);
const UNANSWERED_MS = 60000;

// The messages among these lines that come after the last one the text knows:
// a panel that read the copy of a transcript gets the rest once, not twice.
function notIn(known, lines, upto, later = '') {
	const ids = (text) => new Set([...text.matchAll(/"uuid":"([0-9a-f-]{36})"/g)].map((m) => m[1]));
	const [before, after] = [ids(known), ids(later)];
	const talk = [];
	for (const s of lines) {
		if (!/^\{"type":"(assistant|user)"/.test(s)) continue;
		const id = /"uuid":"([0-9a-f-]{36})"/.exec(s.slice(-600)) || /"uuid":"([0-9a-f-]{36})"/.exec(s);
		talk.push({ s, seen: !!id && before.has(id[1]), later: !!id && after.has(id[1]) });
	}
	const last = talk.map((x) => x.seen).lastIndexOf(true);
	if (last === -1 && upto) {
		const next = talk.findIndex((x) => x.later);
		return next === -1 ? [] : talk.slice(next).map((x) => x.s);
	}
	return talk.slice(last + 1).map((x) => x.s);
}

function hold(sid) {
	const h = JSON.parse(fs.readFileSync(path.join(RUN, `${sid}.start`), 'utf8'));
	fs.unlinkSync(path.join(RUN, `${sid}.start`));
	let key = sid; // the name of its files in run/
	const sp = () => path.join(RUN, `${key}.sock`);
	const recFile = () => path.join(RUN, `${key}.json`);
	const cfg = config();
	const log = (...x) => console.log(new Date().toISOString(), ...x);
	const old = transcriptOf(sid);
	if (!old && Number(h.upto) > 0) throw new Error('its transcript is no longer on this host');
	const cwd = (old && cwdOf(old.file)) || startFolder(cfg);
	const env = withoutKey({ ...process.env, ...h.env, ...(cfg.env || {}) }, cfg, cfg.start);
	// Claude Code refuses some permission modes to root without this.
	if (process.getuid && process.getuid() === 0) env.IS_SANDBOX = '1';
	const own = readJson(RUNS_ON(sid)) || {};
	const args = withSettings(h.args || [], { ...(cfg.settings || {}), ...(own.model ? { model: own.model } : {}), ...(own.effort && own.effort !== 'max' ? { effortLevel: own.effort } : {}) });
	if (own.effort) args.push(`--effort=${own.effort}`);
	const model = own.model || (old ? null : cfg.model);
	if (model && !args.some((a) => a.startsWith('--model'))) args.push(`--model=${model}`);
	args.push(old ? `--resume=${sid}` : `--session-id=${sid}`);
	const [bin, ...before1] = [].concat(cfg.claude || 'claude');
	const p = spawn(expand(bin), [...before1, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
	log('start', process.pid, 'claude', p.pid, cwd, old ? 'resume' : 'new', model || '');

	let seq = 0;
	let buf = [];
	let client = null;
	// A window numbers its own lines, so each has a count of its own. `met`: it
	// has got the answer to its first request and gets what claude says. `from`:
	// what was said before it came is not repeated to it line by line.
	const panels = new Map();
	const panelOf = (id) => { if (!panels.has(id)) panels.set(id, { got: 0, met: false, from: seq }); return panels.get(id); };
	let wrote = false;
	const RUN_ID = randomUUID();
	let initId = null;
	let initAnswer = null;
	let systemInit = null;
	let running = false;
	let current = sid;
	let shipped = 0;
	let state = { status: 'idle', waitingFor: null, at: Date.now() };
	let spokeAt = Date.now();
	let detachedAt = Date.now();
	const pending = new Map(); // request id -> { line, ask, at }
	const asks = () => [...pending.values()].some((q) => q.ask);
	let putBack = null;
	const was = [];
	let lastPanel = null;
	let talkFrom = 0; // what was said before /clear belongs to another chat
	let over = false;

	const record = () => {
		if (over) return;
		try {
			const tmp = `${recFile()}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify({ sid: key, was: was.length ? was : undefined, panel: client ? client.panel : lastPanel, pid: process.pid, claude: p.pid, cwd, kind: 'claude', attached: !!client, status: state.status, waitingFor: state.waitingFor, at: state.at }), { mode: 0o600 });
			fs.renameSync(tmp, recFile());
		} catch (_) { /* the next change writes it */ }
	};
	const tell = (o) => { if (client) client.write(`0\t${JSON.stringify(o)}\n`); };
	const out = (o) => {
		const s = typeof o === 'string' ? o : JSON.stringify(o);
		seq++;
		buf.push([seq, s]);
		if (buf.length > BUFFER_LINES) buf = shorter(buf);
		if (client && (client.state.met || s.startsWith('{"__'))) client.write(`${seq}\t${s}\n`);
	};
	// New lines of the transcript go to the copy on the PC while it is there.
	const ship = () => {
		if (!client || shipped === null) return;
		const t = transcriptOf(current);
		if (!t || t.size <= shipped) return;
		const b = readBytes(t.file, shipped, Math.min(t.size, shipped + SHIP_BYTES));
		const end = b.lastIndexOf(10) + 1;
		if (!end) return;
		tell({ __transcript: { sid: current, from: shipped, to: shipped + end, data: b.toString('utf8', 0, end) } });
		shipped += end;
	};
	// Claude Code's own word on what it does (its file in ~/.claude/sessions).
	const watchState = () => {
		const r = readJson(path.join(SESSIONS(), `${p.pid}.json`));
		const own = running ? 'busy' : 'idle';
		const now = r && r.status ? { status: r.status, waitingFor: r.waitingFor || null, at: Number(r.statusUpdatedAt) || Date.now() } : { status: own, waitingFor: null, at: state.status === own ? state.at : Date.now() };
		const waits = asks() && now.status !== 'waiting' ? { ...now, status: 'waiting', waitingFor: 'an answer' } : now;
		if (waits.status !== state.status || waits.waitingFor !== state.waitingFor) { state = waits; record(); tell({ __state: state }); }
	};
	setInterval(ship, SHIP_MS);
	setInterval(watchState, 1000);
	// No window is there to answer what its own code answers (a look at the
	// problems list, for example): the turn goes on without it.
	setInterval(() => {
		const old = Date.now() - UNANSWERED_MS;
		if (client || detachedAt > old) return;
		for (const [id, q] of pending) {
			if (q.ask || q.at > old) continue;
			pending.delete(id);
			p.stdin.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'No VS Code window is connected to this chat right now.' } })}\n`);
		}
	}, 10000);

	let ending = false;
	const end = (why) => {
		if (ending) return;
		ending = true;
		log('end:', why);
		// Whoever opens the chat now waits for a new process.
		server.close();
		p.stdin.end();
		setTimeout(() => p.kill('SIGTERM'), 5000).unref();
		setTimeout(() => p.kill('SIGKILL'), 12000).unref();
	};
	const idleMs = (Number(cfg.idleMinutes) > 0 ? Number(cfg.idleMinutes) : 15) * 60000;
	// A new chat nobody wrote in: its tab was opened and closed again.
	const EMPTY_MS = 60000;
	setInterval(() => {
		if (client || ending) return;
		const now = Date.now();
		const busy = running || state.status !== 'idle' || asks();
		const quiet = now - Math.max(detachedAt, spokeAt, busy ? 0 : state.at);
		if (quiet > (busy ? STUCK_MS : wrote && !old && !transcriptOf(current) ? Math.min(EMPTY_MS, idleMs) : idleMs)) end(busy ? 'silent for a day' : 'idle without a window');
	}, Math.min(30000, idleMs / 4));

	eachLine(p.stdout, (line) => {
		spokeAt = Date.now();
		let m = null;
		try { m = JSON.parse(line); } catch (_) { /* passed on as it is */ }
		if (m) {
			if (m.type === 'control_request') pending.set(m.request_id, { line, ask: QUESTIONS.has((m.request || {}).subtype), at: Date.now() });
			else if (m.type === 'control_cancel_request') pending.delete(m.request_id);
			else if (m.type === 'control_response' && m.response) {
				if (m.response.request_id === initId) {
					// Marks: Agent View keeps these lists and settings out of what the
					// window remembers for its local chats.
					for (const x of (m.response.response && m.response.response.models) || []) x.avRemote = true;
					initAnswer = m;
					line = JSON.stringify(m);
				} else if (m.response.response && m.response.response.applied && m.response.response.sources) {
					m.response.response.avRemote = true;
					line = JSON.stringify(m);
				}
			} else if (m.type === 'system' && m.subtype === 'init') {
				systemInit = line;
				running = true;
				// /clear goes on under a new id, in a new transcript.
				if (UUID.test(m.session_id) && m.session_id !== current) {
					was.push(current);
					current = m.session_id;
					shipped = 0;
					talkFrom = seq;
					// The old chat can open again on its own: its name here is free.
					server.close();
					try { fs.unlinkSync(recFile()); } catch (_) { /* gone */ }
					key = current;
					listen();
					tell({ __session: { from: was[was.length - 1], to: current } });
				}
			} else if (m.type === 'assistant' || m.type === 'stream_event') running = true;
			else if (m.type === 'result') {
				running = false;
				if (putBack) { putBack(); putBack = null; }
			}
		}
		out(line);
		if (m && m === initAnswer) out(askAgain());
	});
	eachLine(p.stderr, (line) => out({ __stderr: line }));
	p.stdin.on('error', () => {});
	let exited = false;
	const gone = (code) => {
		exited = true;
		log('claude ended', code);
		ship();
		out({ __exit: code });
		setTimeout(() => {
			over = true;
			for (const f of ending ? [recFile()] : [sp(), recFile()]) { try { fs.unlinkSync(f); } catch (_) { /* gone */ } }
			// What claude left running belongs to this process group.
			process.on('SIGTERM', () => process.exit(0));
			try { process.kill(-process.pid, 'SIGTERM'); } catch (_) { /* no group */ }
			setTimeout(() => process.exit(0), 300);
		}, 500);
	};
	p.on('error', (e) => { out({ __stderr: `${bin}: ${e.message}` }); gone(127); });
	p.on('exit', (code) => gone(code === null ? 1 : code));

	// The panel shows the effort of the PC it runs on until it hears that model
	// or effort changed; then it asks for the real ones.
	const askAgain = () => ({ type: 'system', subtype: 'session_metadata', metadata: { effort_level: null }, session_id: current, uuid: randomUUID() });
	// What the panel does not have yet: it read the copy of the transcript up
	// to `upto`, and this chat may have gone on since.
	const missed = (upto) => {
		const t = transcriptOf(current);
		const known = t && upto ? readBytes(t.file, Math.max(0, upto - 4 * 1024 * 1024), upto).toString('utf8') : '';
		const later = t && upto && t.size > upto ? readBytes(t.file, upto, t.size).toString('utf8') : '';
		return notIn(known, buf.filter(([q]) => q > talkFrom).map(([, line]) => line), upto, later);
	};
	const meet = (s) => {
		let first = true;
		let upto = 0;
		s.on('error', () => {});
		eachLine(s, (line) => {
			if (first) {
				first = false;
				const n = JSON.parse(line);
				if (n.end) { end('asked to'); p.once('exit', () => s.end()); return; }
				s.panel = n.panel;
				s.state = panelOf(n.panel);
				const hello = { held: !!initAnswer, seq, got: s.state.got, running, run: RUN_ID };
				// A window that closed with a message still on its way brings it.
				s.courier = !!n.courier;
				if (s.courier) { s.write(`0\t${JSON.stringify({ __hello: hello })}\n`); return; }
				// A window that was cut off while another one took the chat does not get
				// it back by itself.
				if (s.state.got && lastPanel && n.panel !== lastPanel) { s.end(`0\t${JSON.stringify({ __taken: true })}\n`); return; }
				if (client && client !== s) {
					// The last window that opens a chat has it. The other one is told,
					// or both would take it from each other for ever.
					if (client.panel !== n.panel) client.end(`0\t${JSON.stringify({ __taken: true })}\n`); else client.destroy();
				}
				client = s;
				s.since = seq;
				lastPanel = n.panel;
				upto = Number(n.upto) || 0;
				shipped = n.upto === null || n.upto === undefined ? (transcriptOf(current) || { size: 0 }).size : upto;
				log('attached', s.state.met ? `from ${n.last}` : 'new panel', running ? 'running' : 'idle');
				record();
				tell({ __hello: hello });
				// claude could not start: the reason came before this window.
				if (exited && !s.state.met) for (const [k, t] of buf) if (t.startsWith('{"__')) s.write(`${k}\t${t}\n`);
				tell({ __state: state });
				if (n.sid !== current) { shipped = 0; tell({ __session: { from: n.sid, to: current } }); }
				// The same panel after a drop gets every line it missed.
				if (s.state.met) for (const [q, t] of buf) if (q > Math.max(n.last || 0, s.state.from)) s.write(`${q}\t${t}\n`);
				return;
			}
			if (client !== s && !s.courier) return;
			const i = line.indexOf('\t');
			const c = Number(line.slice(0, i));
			line = line.slice(i + 1);
			let m = null;
			try { m = JSON.parse(line); } catch (_) { /* passed on */ }
			if (c === 0) {
				// What the panel read from its copy, and where the copy really ends.
				if (m && Number.isFinite(m.__upto)) upto = m.__upto;
				if (m && m.__from && m.__from.sid === current) shipped = m.__from.to;
				return;
			}
			if (c <= s.state.got) return;
			s.state.got = c;
			wrote = true;
			s.write(`0\t${JSON.stringify({ __got: c })}\n`);
			const q = m && m.type === 'control_request' ? m.request : null;
			const answer = (response) => out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
			if (q && q.subtype === 'initialize') {
				if (initId) {
					// A new panel on a chat that runs: its answer is the one of the
					// first start, then what it missed, whether a turn runs, and the
					// questions that still wait.
					const reply = () => {
						if (s.courier) return;
						s.state.met = true;
						// What was said so far comes with this answer, also after a drop.
						s.state.from = seq;
						const r = JSON.parse(JSON.stringify(initAnswer));
						r.response.request_id = m.request_id;
						out(r);
						const more = missed(upto);
						if (running && systemInit) out(systemInit);
						for (const t of more) out(t);
						for (const t of pending.values()) out(t.line);
						out(askAgain());
						log('panel opened again:', more.length, 'missed,', pending.size, 'waiting');
					};
					const wait = () => (initAnswer ? reply() : setTimeout(wait, 100));
					wait();
					return;
				}
				initId = m.request_id;
				s.state.met = true;
				if (!s.courier) for (const [k, t] of buf) if (k > s.since && !t.startsWith('{"__')) s.write(`${k}\t${t}\n`);
			}
			// A window that closes ends its chats; this one goes on.
			if (q && q.subtype === 'end_session') { answer({}); return; }
			// Picks in the panel hold for this chat. The settings files of this
			// host stay as they are.
			// Typed (/model, /effort): the transcript knows what was picked.
			if (m && m.type === 'user' && isPick(m)) forgetPick(sid, m);
			if (q) keepPick(sid, q);
			if (q && q.subtype === 'update_settings') { answer({}); return; }
			if (m && m.type === 'control_response' && m.response) { pending.delete(m.response.request_id); setTimeout(watchState, 50); }
			if (m && m.type === 'user') {
				running = true;
				if (isPick(m)) putBack = putBack || keepSettings();
			}
			p.stdin.write(`${line}\n`);
		});
		s.on('close', () => { if (client === s) { client = null; detachedAt = Date.now(); record(); log('detached', running ? 'running' : 'idle'); } });
	};
	let server = null;
	const listen = () => {
		server = net.createServer(meet).listen(sp(), () => {
			fs.chmodSync(sp(), 0o600);
			record();
			try { fs.unlinkSync(path.join(RUN, `${sid}.lock`)); } catch (_) { /* started by hand */ }
		});
	};
	listen();
	// The host shuts down, or somebody stops the chat there: no record stays.
	process.on('SIGTERM', () => { try { fs.unlinkSync(recFile()); } catch (_) { /* gone */ } end('stopped on the host'); });
}

// A window that is away for long misses many lines. The fragments of answers
// that are complete go first: the whole answers follow them.
function shorter(lines) {
	let at = lines.length;
	while (at > 0 && !(lines[at - 1][1].startsWith('{"type":"stream_event"') && lines[at - 1][1].includes('"message_start"'))) at--;
	const kept = lines.filter(([, s], i) => i >= at - 1 || !s.startsWith('{"type":"stream_event"'));
	return kept.length > BUFFER_LINES * 0.75 ? kept.slice(-BUFFER_LINES * 0.75) : kept;
}

if (require.main === module) {
	const [, , mode, arg] = process.argv;
	if (mode === 'attach') attach();
	else if (mode === 'hold') {
		Promise.resolve().then(() => hold(arg)).catch((e) => {
			console.error(e.stack);
			// Tells the panel why: the connection waits for this socket.
			process.on('exit', () => { try { fs.unlinkSync(path.join(RUN, `${arg}.sock`)); } catch (_) { /* none */ } });
			net.createServer((s) => { s.on('error', () => {}); s.end(`0\t${JSON.stringify({ __refused: `The chat did not start: ${e.message}` })}\n`, () => process.exit(1)); }).listen(path.join(RUN, `${arg}.sock`), () => { try { fs.unlinkSync(path.join(RUN, `${arg}.lock`)); } catch (_) { /* none */ } });
			setTimeout(() => process.exit(1), 10000);
		});
	} else if (mode === 'serve') serve();
	else if (mode === 'link') link();
	else if (mode === 'terminal' || mode === 'interactive') Promise.resolve().then(() => (mode === 'terminal' ? terminal : interactive)(arg)).catch((e) => sayAndWait(e.message));
	else { console.error('usage: attach | hold <chat> | serve | link | terminal <chat> | interactive <chat>'); process.exit(2); }
}

module.exports = { answersIn, answers, Mux, LINK_READY, withSettings, notIn, shorter, putTranscript, keepSettings, isPick, openTranscript, before, titlesBefore, lineStart, listFiles, findFile, cwdOf, wholeLines, answerOf, UsageCount, subagentFiles, chatOfSubagent, usage };
