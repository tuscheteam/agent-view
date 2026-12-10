const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Requests from agents to Agent View. A Claude chat that steers other chats
// (a master chat) runs tools/chats.mjs, which writes one JSON file per request
// into a folder every Agent View window watches. One window claims the request
// by creating <id>.claim exclusively, carries it out and writes the answer
// beside it; the tool waits for that answer. A tool that gives up creates the
// same file, so a request is carried out by one window or by none. A rename
// does not decide this on Windows: two processes that opened the file before
// either renamed it both succeed (seen 2026-12-10, tests/agentchatstest.js).
// Files, not a link: VS Code asks before it lets an outside link reach an
// extension, and it sends a link to whichever window was used last, not to
// the window that holds the asking chat.
//
// Which window claims: the one whose Claude Code runs the asking chat claims
// at once; a window open on the asking chat's folder after CLAIM_WORKSPACE_MS,
// one open on a folder above it CLAIM_LEVEL_MS later per level; any window
// after CLAIM_ANY_MS, so a request from a terminal chat still gets an answer. The window that took a request touches
// its claim file every BEAT_MS while it works, and the tool keeps waiting
// while it does.

const PROTOCOL = 1;
// The asker's own window answers through a process check, which can take a
// few seconds when PowerShell starts cold; the folder rules wait longer.
const CLAIM_WORKSPACE_MS = 5000;
const CLAIM_LEVEL_MS = 500;
const CLAIM_ANY_MS = 9000;
// A request or answer nobody collected: the tool gave up long before.
const STALE_MS = 10 * 60 * 1000;
const POLL_MS = 1000;
const BEAT_MS = 2000;
const ID_RE = /^[a-z0-9][a-z0-9-]{5,63}$/;

function requestsDirIn(claudeDir) {
	return path.join(claudeDir, 'agent-view', 'requests');
}

const normPath = (p) => path.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase();
function samePath(a, b) {
	if (!a || !b) return false;
	return normPath(a) === normPath(b);
}
// dir is root or lies below it.
function insidePath(dir, root) {
	if (!dir || !root) return false;
	const d = normPath(dir);
	const r = normPath(root);
	return d === r || d.startsWith(`${r}${path.sep}`) || d.startsWith(`${r}/`);
}

function writeTextAtomic(file, text) {
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, text);
	fs.renameSync(tmp, file);
}

class AgentRequests {
	// holds(sessionId): this window shows that chat (a quick answer from the
	// tabs). isOwn(request): a promise of whether this window's Claude Code runs
	// the asking chat (a process check, slower). workspacePaths(): the folders
	// this window has open. handle(request): the answer object, or a thrown
	// Error whose message goes back to the agent.
	constructor({ dir, holds, isOwn = null, workspacePaths, handle, log = null, now = Date.now }) {
		this.dir = dir;
		this.holds = holds;
		this.isOwn = isOwn;
		this.workspacePaths = workspacePaths;
		this.handle = handle;
		this.log = log;
		this.now = now;
		this.inFlight = new Set();
		// Request id: undefined while the process check runs, then true or false.
		this.owned = new Map();
		this.watcher = null;
		this.timer = null;
		this.scanning = false;
	}

	start() {
		try { fs.mkdirSync(this.dir, { recursive: true }); } catch (_) { return; }
		try {
			this.watcher = fs.watch(this.dir, () => { this.scan(); });
			if (this.watcher && typeof this.watcher.on === 'function') this.watcher.on('error', () => { /* the poll still runs */ });
		} catch (_) { /* the poll still runs */ }
		this.timer = setInterval(() => this.scan(), POLL_MS);
		if (this.timer.unref) this.timer.unref();
		this.scan();
	}

	dispose() {
		if (this.watcher) { try { this.watcher.close(); } catch (_) { /* gone */ } }
		if (this.timer) clearInterval(this.timer);
		this.watcher = null;
		this.timer = null;
	}

	shouldClaim(req, age, id = null) {
		const from = req.from || {};
		if (from.sessionId && this.holds(String(from.sessionId))) return true;
		if (id && this.owned.get(id) === true) return true;
		if (from.cwd) {
			// The window open on the asker's own folder first; one open on a
			// folder above it waits a little longer per level, so the closest
			// window wins.
			let best = null;
			for (const p of this.workspacePaths() || []) {
				if (!insidePath(from.cwd, p)) continue;
				const levels = path.relative(normPath(p), normPath(from.cwd)).split(/[\\/]/).filter(Boolean).length;
				if (best === null || levels < best) best = levels;
			}
			if (best !== null && age >= Math.min(CLAIM_WORKSPACE_MS + best * CLAIM_LEVEL_MS, CLAIM_ANY_MS - 500)) return true;
		}
		return age >= CLAIM_ANY_MS;
	}

	// The process check runs once per request, beside the scans; a yes scans
	// again at once.
	checkOwn(id, req) {
		if (!this.isOwn || this.owned.has(id) || !(req.from && req.from.sessionId)) return;
		this.owned.set(id, undefined);
		Promise.resolve().then(() => this.isOwn(req)).then((yes) => {
			if (!this.owned.has(id)) return;
			this.owned.set(id, !!yes);
			if (yes) this.scan();
		}, () => { if (this.owned.has(id)) this.owned.set(id, false); });
	}

	// One pass over the folder. Returns the requests this window took, for
	// tests; the answers are written as each one finishes.
	scan() {
		if (this.scanning) return [];
		this.scanning = true;
		const taken = [];
		try {
			let names;
			try { names = fs.readdirSync(this.dir); } catch (_) { return taken; }
			const now = this.now();
			const waiting = new Set();
			const claims = new Set(names.filter((n) => n.endsWith('.claim')).map((n) => n.slice(0, -'.claim'.length)));
			for (const name of names) {
				const file = path.join(this.dir, name);
				if (!name.endsWith('.json') || name.endsWith('.result.json')) {
					this.sweep(file, name, now);
					continue;
				}
				const id = name.slice(0, -'.json'.length);
				// Taken by a window, or given up by the tool.
				if (this.inFlight.has(id) || claims.has(id)) continue;
				let req = null;
				if (ID_RE.test(id)) {
					try { req = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* still being written, or junk */ }
				}
				// Not a request, or one that never became readable: gone once old.
				if (!req || typeof req !== 'object') { this.sweep(file, name, now, true); continue; }
				const at = Number(req.at) || 0;
				const age = now - at;
				if (!at || age > STALE_MS) { try { fs.unlinkSync(file); } catch (_) { /* taken */ } continue; }
				waiting.add(id);
				this.checkOwn(id, req);
				if (!this.shouldClaim(req, age, id)) continue;
				const claimed = path.join(this.dir, `${id}.claim`);
				let fd;
				try { fd = fs.openSync(claimed, 'wx'); } catch (_) { continue; } // another window, or the tool, was first
				try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: now })); } catch (_) { /* the file itself is the claim */ }
				try { fs.closeSync(fd); } catch (_) { /* closed */ }
				// Gone already: another window carried it out and removed its
				// claim, or the tool gave up on it. Any other failure leaves the
				// file for run() to remove; the claim keeps other windows off it.
				let gone = false;
				try { fs.unlinkSync(file); } catch (err) { gone = err.code === 'ENOENT'; }
				if (gone) { try { fs.unlinkSync(claimed); } catch (_) { /* swept */ } continue; }
				this.inFlight.add(id);
				this.owned.delete(id);
				waiting.delete(id);
				taken.push(id);
				this.run(id, req, claimed, file);
			}
			for (const id of [...this.owned.keys()]) if (!waiting.has(id)) this.owned.delete(id);
		} finally {
			this.scanning = false;
		}
		return taken;
	}

	sweep(file, name, now, junk = false) {
		if (!junk && !/\.(result\.json|claim|tmp)$/.test(name)) return;
		try {
			if (now - fs.statSync(file).mtimeMs > STALE_MS) fs.unlinkSync(file);
		} catch (_) { /* gone already */ }
	}

	async run(id, req, claimedFile, requestFile = null) {
		let answer;
		// The tool keeps waiting while the claim file stays fresh.
		const beat = setInterval(() => {
			try { const t = new Date(); fs.utimesSync(claimedFile, t, t); } catch (_) { /* swept */ }
		}, BEAT_MS);
		try {
			if (Number(req.v) !== PROTOCOL) throw new Error(`this Agent View speaks request version ${PROTOCOL}, the tool sent ${req.v}; run the tool Agent View installed`);
			const result = await this.handle(req);
			answer = { ok: true, id, ...result };
		} catch (err) {
			answer = { ok: false, id, error: err && err.message ? err.message : String(err) };
		} finally {
			clearInterval(beat);
		}
		try { writeTextAtomic(path.join(this.dir, `${id}.result.json`), JSON.stringify(answer)); } catch (err) {
			if (this.log) this.log(`agent request ${id}: could not write the answer: ${err.message}`);
		}
		// The claim goes only with the request: a request file without its
		// claim would be carried out again. One that cannot be removed keeps
		// its claim until both are old and swept.
		let requestGone = true;
		if (requestFile) {
			try { fs.unlinkSync(requestFile); } catch (err) { requestGone = err.code === 'ENOENT'; }
		}
		if (requestGone) { try { fs.unlinkSync(claimedFile); } catch (_) { /* swept */ } }
		this.inFlight.delete(id);
		if (this.log) this.log(`agent request ${id} (${req.op}) from ${(req.from && req.from.sessionId) || 'unknown'}: ${answer.ok ? 'done' : answer.error}`);
	}
}

// ── One chat start at a time, across windows ──────────────────────────────
// A new chat gets its name from claudeCode.environmentVariables, one setting
// for every VS Code window. While one window has a name in it, no other window
// may put its own there, and a chat any window starts takes that name. The
// lock is a file created exclusively; it holds the owner's pid and time, and a
// lock whose owner is gone or that is older than LAUNCH_LOCK_STALE_MS is
// broken.
const LAUNCH_LOCK_STALE_MS = 60000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function launchLockFileIn(claudeDir) {
	return path.join(claudeDir, 'agent-view', 'launch.lock');
}

function pidAlive(pid) {
	try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

function readLock(file) {
	let text;
	try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
		return err.code === 'ENOENT' ? null : { broken: true, mtime: Date.now() };
	}
	try { return JSON.parse(text); } catch (_) {
		let mtime = 0;
		try { mtime = fs.statSync(file).mtimeMs; } catch (_) { /* gone */ }
		return { broken: true, mtime };
	}
}

// The lock's holder, or null when nobody holds it (no file, a dead owner, an
// old lock). A file still being written counts as held for two seconds.
function launchLockHolder(file, now = Date.now()) {
	const lock = readLock(file);
	if (!lock) return null;
	if (lock.broken) return now - lock.mtime < 2000 ? { pid: 0, at: lock.mtime } : null;
	if (!lock.pid || !pidAlive(Number(lock.pid)) || now - (Number(lock.at) || 0) > LAUNCH_LOCK_STALE_MS) return null;
	return lock;
}

// A dead lock goes aside first, so two windows breaking it at once cannot
// remove a lock a third window has just taken: whatever went aside and is not
// the dead lock comes back.
function breakLock(file, seen) {
	const aside = `${file}.stale-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
	try { fs.renameSync(file, aside); } catch (_) { return; }
	const got = readLock(aside);
	if (got && got.token && (!seen || got.token !== seen.token)) {
		try { fs.linkSync(aside, file); } catch (_) { /* another window holds it now */ }
	}
	try { fs.unlinkSync(aside); } catch (_) { /* gone */ }
}

// Waits for the lock and returns the function that gives it back.
async function acquireLaunchLock(file, waitMs = 45000) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
	const deadline = Date.now() + waitMs;
	for (;;) {
		let fd = null;
		try { fd = fs.openSync(file, 'wx'); } catch (err) { if (err.code !== 'EEXIST') throw err; }
		if (fd !== null) {
			try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token })); } finally { fs.closeSync(fd); }
			return () => {
				const cur = readLock(file);
				if (cur && cur.token === token) { try { fs.unlinkSync(file); } catch (_) { /* gone */ } }
			};
		}
		if (!launchLockHolder(file)) { breakLock(file, readLock(file)); continue; }
		if (Date.now() > deadline) throw new Error('another VS Code window has been opening a chat for too long; try again');
		await sleep(200);
	}
}

// The tool the agents run, kept beside the request folder so it always matches
// the Agent View that answers it. Rewritten only when its text changed.
function installTool(source, claudeDir) {
	const target = path.join(claudeDir, 'agent-view', 'chats.mjs');
	let text;
	try { text = fs.readFileSync(source, 'utf8'); } catch (_) { return null; }
	try {
		if (fs.readFileSync(target, 'utf8') === text) return target;
	} catch (_) { /* not there yet */ }
	try {
		fs.mkdirSync(path.dirname(target), { recursive: true });
		writeTextAtomic(target, text);
		return target;
	} catch (_) { return null; }
}

module.exports = {
	AgentRequests, requestsDirIn, installTool, samePath, insidePath, PROTOCOL, CLAIM_WORKSPACE_MS, CLAIM_LEVEL_MS, CLAIM_ANY_MS, STALE_MS, BEAT_MS,
	launchLockFileIn, launchLockHolder, acquireLaunchLock, LAUNCH_LOCK_STALE_MS,
};
