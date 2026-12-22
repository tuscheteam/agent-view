'use strict';
// One ssh connection per host for everything Agent View does there. A new ssh
// connection can take three seconds and more, so one small program on this PC
// (`keep` below) holds one open for each host while a VS Code window needs it:
// the chats, the questions of the window and the files all go through it
// (Mux in remote-holder.js). It outlives a reload of the window and ends a
// minute after the last window has gone.
//
// Others reach it over a local pipe with a random name. The name and a key stand
// in a file in the user's own folder; whoever does not send the key first is
// cut off, because a named pipe on Windows can be opened by every local user.
//
// dial() is what the rest uses: it looks like an ssh child process, goes through
// the shared connection, and is an ssh of its own when that one cannot be made.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { spawn } = require('child_process');
const { Mux, LINK_READY } = require('./remote-holder');
const { writeAtomic } = require('./remote-mirror');
const { sshArgs, sshEnv, helperCommand, installCommand, whenOver, NOT_INSTALLED } = require('./remote-ssh');

const HOLDER = path.join(__dirname, 'remote-holder.js');
const NOBODY_MS = 60000;         // the program without a window
const UNUSED_MS = 10 * 60000;    // a connection no window asked to keep
const PING_MS = 20000;
const PONG_MS = 10000;
const AWAKE_PONG_MS = 3000;      // after sleep the old connection is mostly dead
const TICK_MS = 1000;
const ASLEEP_MS = 10000;         // no tick for so long: the PC was asleep
const DIAL_MS = 12000;           // then a chat takes a connection of its own

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const hash = (...files) => { const h = crypto.createHash('sha256'); for (const f of files) h.update(fs.readFileSync(f)); return h.digest('hex'); };
const helperName = () => `holder-${hash(HOLDER).slice(0, 12)}.js`;
// Two versions of Agent View in two windows each have their own.
let version = null;
const infoFile = (dir) => path.join(dir, `link-${version = version || hash(__filename, HOLDER).slice(0, 8)}.json`);

function eachLine(stream, fn) {
	let rest = '';
	const on = (d) => {
		rest += d;
		let i;
		while ((i = rest.indexOf('\n')) >= 0) { const line = rest.slice(0, i); rest = rest.slice(i + 1); fn(line); }
	};
	stream.setEncoding('utf8');
	stream.on('data', on);
}

// ── The program that keeps the connections ────────────────────────────────
// One host (or one user of it, "host#login").
class Link {
	constructor(place, { helper, helperText, log, spawnImpl = spawn }) {
		Object.assign(this, { place, helper, helperText, log, spawn: spawnImpl });
		this.mux = null;
		this.child = null;
		this.waiting = [];  // called with the mux, or with null and the reason
		this.keepers = 0;
		this.fails = 0;
		this.installs = 0;
		this.installing = false;
		this.retry = null;
		this.usedAt = Date.now();
		this.pingAt = 0;
	}

	// The mux of a connection that is up, or null and why not.
	get(fn) {
		this.usedAt = Date.now();
		if (this.mux) { fn(this.mux); return; }
		this.waiting.push(fn);
		this.connect();
	}
	_answer(mux, why) { for (const fn of this.waiting.splice(0)) fn(mux, why); }

	keep() { this.keepers++; this.connect(); }
	release() { this.keepers--; this.usedAt = Date.now(); }

	connect() {
		if (this.child || this.installing) return;
		clearTimeout(this.retry);
		this.retry = null;
		const child = this.spawn('ssh', sshArgs(this.place, helperCommand(this.helper, 'link')), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: sshEnv() });
		this.child = child;
		const startedAt = Date.now();
		let why = '';
		child.stdin.on('error', () => {});
		child.stdout.on('error', () => {});
		child.on('error', (e) => { why = e.message; });
		child.stderr.on('data', (d) => { why = (why + d).slice(-400); });
		// What a login shell says first is not part of it.
		let head = Buffer.alloc(0);
		const mark = Buffer.from(LINK_READY);
		const ready = (d) => {
			if (this.child !== child) return; // given up meanwhile
			head = Buffer.concat([head, d]);
			const at = head.indexOf(mark);
			if (at === -1) return;
			child.stdout.off('data', ready);
			child.stdout.pause();
			greeted();
			this.fails = 0;
			this.installs = 0;
			this.pingAt = 0;
			this.mux = new Mux(child.stdout, child.stdin);
			this.log(`${this.place}: connected in ${Date.now() - startedAt} ms`);
			const rest = head.subarray(at + mark.length);
			if (rest.length) child.stdout.unshift(rest);
			child.stdout.resume();
			this._answer(this.mux);
		};
		child.stdout.on('data', ready);
		const greeted = whenOver(child, (code) => {
			if (this.child !== child) return;
			this.child = null;
			const mux = this.mux;
			this.mux = null;
			if (mux) mux.end();
			if (code === NOT_INSTALLED && this.installs < 3) {
				this.installs++;
				this.installing = true;
				this.install().then(() => { this.installing = false; this.connect(); }, (e) => { this.installing = false; this.failed(e.message); });
				return;
			}
			this.failed(why.trim() || `ssh ended with ${code}`);
		});
	}

	failed(why) {
		this.fails++;
		this.log(`${this.place}: ${why}`);
		this._answer(null, why);
		if (this.keepers > 0 && !this.retry) this.retry = setTimeout(() => this.connect(), Math.min(60000, 500 * 2 ** Math.min(7, this.fails - 1)));
	}

	install() {
		this.log(`${this.place}: sending the helper ${this.helper}`);
		return new Promise((resolve, reject) => {
			const child = this.spawn('ssh', sshArgs(this.place, installCommand(this.helper, this.helperText.length)), { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, env: sshEnv() });
			let why = '';
			child.stdin.on('error', () => {});
			child.stderr.on('data', (d) => { why += d; });
			whenOver(child, (code) => (code ? reject(new Error(`the helper could not be sent (${why.trim()})`)) : resolve()));
			child.stdin.end(this.helperText);
		});
	}

	drop(why) {
		const c = this.child;
		if (!c) return;
		this.log(`${this.place}: ${why}`);
		// Channels end now; the ssh may take its time to notice.
		if (this.mux) { const m = this.mux; this.mux = null; m.end(); }
		this.child = null;
		try { c.kill(); } catch (_) { /* gone */ }
		if (this.keepers > 0) this.connect();
	}

	// slept: the PC was away since the last tick.
	tick(slept) {
		if (!this.mux) { if (slept && this.keepers > 0) { if (this.child) this.drop('the PC was asleep'); else this.connect(); } return; }
		const now = Date.now();
		if (this.pingAt && this.mux.heardAt < this.pingAt && now - this.pingAt > PONG_MS) { this.drop('no answer'); return; }
		if (slept) {
			const at = now;
			const { mux } = this;
			this.pingAt = now;
			mux.ping();
			setTimeout(() => { if (this.mux === mux && mux.heardAt < at) this.drop('no answer after sleep'); }, AWAKE_PONG_MS);
			return;
		}
		if (now - this.pingAt > PING_MS) { this.pingAt = now; this.mux.ping(); }
		if (this.keepers < 1 && !this.mux.channels.size && now - this.usedAt > UNUSED_MS) this.close();
		else if (this.mux.channels.size) this.usedAt = now;
	}

	close() {
		clearTimeout(this.retry);
		this.retry = null;
		const c = this.child;
		this.child = null;
		if (this.mux) this.mux.end();
		this.mux = null;
		if (c) { try { c.stdin.end(); } catch (_) { /* gone */ } setTimeout(() => { try { c.kill(); } catch (_) { /* gone */ } }, 1000).unref(); }
	}
}

function keep(dir) {
	const file = infoFile(dir);
	const helper = helperName();
	const helperText = fs.readFileSync(HOLDER);
	const logFile = path.join(dir, 'link.log');
	try { if (fs.statSync(logFile).size > 512 * 1024) fs.unlinkSync(logFile); } catch (_) { /* none yet */ }
	const log = (s) => { try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${process.pid} ${s}\n`); } catch (_) { /* only a note */ } };
	const key = crypto.randomBytes(24).toString('hex');
	const name = `agent-view-${crypto.randomBytes(12).toString('hex')}`;
	const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`);
	const links = new Map();
	const linkTo = (place) => { if (!links.has(place)) links.set(place, new Link(place, { helper, helperText, log })); return links.get(place); };
	const clients = new Set();
	const windows = new Set(); // the VS Code that each window belongs to
	let aloneSince = Date.now();
	const leave = (why) => {
		log(`end: ${why}`);
		for (const l of links.values()) l.close();
		try { if (JSON.parse(fs.readFileSync(file, 'utf8')).pid === process.pid) fs.unlinkSync(file); } catch (_) { /* another one took over */ }
		setTimeout(() => process.exit(0), 300);
	};
	const server = net.createServer((s) => {
		let head = Buffer.alloc(0);
		s.on('error', () => {});
		const slow = setTimeout(() => s.destroy(), 5000);
		const first = (d) => {
			head = Buffer.concat([head, d]);
			const i = head.indexOf(10);
			if (i === -1) { if (head.length > 4096) s.destroy(); return; }
			s.off('data', first);
			s.pause();
			clearTimeout(slow);
			let q = null;
			try { q = JSON.parse(head.toString('utf8', 0, i)); } catch (_) { /* not one of ours */ }
			const given = Buffer.from(String(q && q.key));
			if (given.length !== key.length || !crypto.timingSafeEqual(given, Buffer.from(key))) { s.destroy(); return; }
			clients.add(s);
			const rest = head.subarray(i + 1);
			s.on('close', () => { clients.delete(s); if (!clients.size) aloneSince = Date.now(); });
			const l = linkTo(String(q.place));
			if (q.mode === 'keep') {
				l.keep();
				if (Number(q.main) > 0) windows.add(Number(q.main));
				s.on('close', () => l.release());
				s.resume();
				return;
			}
			if (rest.length) s.unshift(rest);
			l.get((mux, why) => {
				if (s.destroyed) return;
				if (!mux) { s.end(`${JSON.stringify({ down: String(why) })}\n`); return; }
				s.write('{"up":true}\n');
				const c = mux.open(q.mode);
				s.pipe(c);
				c.pipe(s);
				// Not every end reaches the other side by pipe: a connection that broke
				// has none. What it had not taken yet is dropped, or the socket would
				// wait for ever for somebody to read it.
				c.on('close', () => { s.end(); s.resume(); });
				// What it still said before it went goes out.
				s.on('close', () => { c.end(); c.resume(); });
			});
		};
		s.on('data', first);
	});
	server.on('error', (e) => leave(e.message));
	server.listen(pipe, () => {
		if (process.platform !== 'win32') fs.chmodSync(pipe, 0o600);
		writeAtomic(file, JSON.stringify({ pid: process.pid, pipe, key }), 0o600);
		try { fs.unlinkSync(`${file}.lock`); } catch (_) { /* started by hand */ }
		log(`start ${helper}`);
	});
	let tickAt = Date.now();
	setInterval(() => {
		const now = Date.now();
		const slept = now - tickAt > ASLEEP_MS;
		if (slept) log(`the PC was asleep for ${Math.round((now - tickAt) / 1000)} s`);
		tickAt = now;
		for (const l of links.values()) l.tick(slept);
		// VS Code itself has ended, not only a window that loads again: its update
		// cannot replace a program that still runs.
		const closed = windows.size > 0 && ![...windows].some(alive);
		if (!clients.size && (closed || now - aloneSince > NOBODY_MS)) leave('no window');
	}, TICK_MS);
	process.on('exit', () => { if (process.platform !== 'win32') { try { fs.unlinkSync(pipe); } catch (_) { /* gone */ } } });
}

// ── The way to it ─────────────────────────────────────────────────────────
const readInfo = (dir) => { try { const i = JSON.parse(fs.readFileSync(infoFile(dir), 'utf8')); return alive(i.pid) ? i : null; } catch (_) { return null; } };

function startKeeper(dir) {
	const lock = `${infoFile(dir)}.lock`;
	fs.mkdirSync(dir, { recursive: true });
	try { if (Date.now() - fs.statSync(lock).mtimeMs > 10000) fs.unlinkSync(lock); } catch (_) { /* none */ }
	// Several windows that start at once start one. It takes the lock away when
	// it is up.
	try { fs.closeSync(fs.openSync(lock, 'wx')); } catch (_) { return false; }
	const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
	delete env.AV_REMOTE;
	const c = spawn(process.execPath, [__filename, 'keep', dir], { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.homedir(), env });
	c.on('error', () => {});
	c.unref();
	return true;
}

// A socket to the keeper that has sent its first line, or null.
async function reach(dir, first, ms) {
	const until = Date.now() + ms;
	let started = false;
	while (Date.now() < until) {
		const info = readInfo(dir);
		if (info) {
			const s = await new Promise((resolve) => {
				const x = net.connect(info.pipe);
				x.once('connect', () => resolve(x));
				x.once('error', () => resolve(null));
			});
			if (s) { s.on('error', () => {}); s.write(`${JSON.stringify({ ...first, key: info.key })}\n`); return s; }
		}
		if (!started) started = startKeeper(dir);
		await new Promise((r) => setTimeout(r, 40));
	}
	return null;
}

// Keeps the connection to a place up while this process lives. Returns a stop.
function keepUp(dir, place, log = () => {}) {
	let over = false;
	let sock = null;
	const go = async () => {
		sock = await reach(dir, { place, mode: 'keep', main: Number(process.env.VSCODE_PID) || 0 }, 15000).catch(() => null);
		if (over) { if (sock) sock.destroy(); return; }
		if (!sock) { log(`remote ${place}: no shared connection, the next try is in a minute`); again(60000); return; }
		sock.resume();
		sock.on('close', () => { sock = null; if (!over) again(1000); });
	};
	const again = (ms) => { const t = setTimeout(go, ms); if (t.unref) t.unref(); };
	go();
	return () => { over = true; if (sock) sock.destroy(); };
}

// Looks like an ssh child process running the helper in this mode ('attach', 'serve'
// or 'bulk'). only: no connection of its own when the shared one is not there.
function dial({ dir, place, mode, helper, only = false, spawnImpl = spawn, log = () => {} }) {
	const line = new EventEmitter();
	line.stdin = new PassThrough();
	line.stdout = new PassThrough();
	line.stderr = new PassThrough();
	let end = null;
	let over = false;
	let owned = false;
	line.stdin.on('error', () => {});
	const close = (code) => {
		if (over) return;
		over = true;
		// Its last words first.
		let told = false;
		const tell = () => { if (!told) { told = true; line.emit('close', code); } };
		line.stdout.once('end', tell);
		line.stdout.end();
		setTimeout(tell, 1000);
	};
	line.kill = () => { if (end) end(); else close(-1); };
	const own = (why) => {
		if (over || owned) return;
		owned = true;
		if (only) { line.stderr.write(String(why)); close(-1); return; }
		log(`a connection of its own, because the shared one is not there: ${why}`);
		const c = spawnImpl('ssh', sshArgs(place, helperCommand(helper, mode === 'bulk' ? 'serve' : mode)), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: sshEnv() });
		end = () => c.kill();
		c.stdin.on('error', () => {});
		c.on('error', (e) => line.stderr.write(e.message));
		line.stdin.pipe(c.stdin);
		c.stdout.pipe(line.stdout, { end: false });
		c.stderr.pipe(line.stderr, { end: false });
		whenOver(c, close)();
	};
	(async () => {
		const s = process.env.AGENT_VIEW_REMOTE_LINK === 'off' ? null : await reach(dir, { place, mode }, 4000).catch(() => null);
		if (over) { if (s) s.destroy(); return; }
		if (!s) { own('its program did not start'); return; }
		let head = Buffer.alloc(0);
		let up = false;
		const giveUp = setTimeout(() => { if (!up) { s.destroy(); own('it takes too long'); } }, DIAL_MS);
		end = () => { s.destroy(); if (!up) close(-1); };
		const first = (d) => {
			head = Buffer.concat([head, d]);
			const i = head.indexOf(10);
			if (i === -1) return;
			s.off('data', first);
			clearTimeout(giveUp);
			const r = JSON.parse(head.toString('utf8', 0, i));
			if (!r.up) { s.destroy(); own(r.down); return; }
			up = true;
			const rest = head.subarray(i + 1);
			if (rest.length) line.stdout.write(rest);
			s.pipe(line.stdout, { end: false });
			line.stdin.pipe(s);
		};
		s.on('data', first);
		s.on('close', () => { clearTimeout(giveUp); if (up) close(0); else if (!over && !head.includes(10)) own('it broke off'); });
	})().catch((e) => own(e.message));
	return line;
}

if (require.main === module && process.argv[2] === 'keep') {
	const dir = process.argv[3];
	const go = () => keep(dir);
	// One that was slow to start may be up by now.
	const other = readInfo(dir);
	if (!other) go();
	else net.connect(other.pipe).on('connect', () => process.exit(0)).on('error', go);
}

module.exports = { dial, keepUp, Link, helperName, HOLDER };
