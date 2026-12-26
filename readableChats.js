// Starts the run that keeps the readable versions of all chats current
// (tools/chat-sync.cjs), and tells it what only Agent View knows: the names,
// sections and archive marks of the list, and the hosts.
//
// Every window looks twice a minute whether a transcript changed. One run at a
// time does the work for all of them, as a program of its own, so a window that
// closes right after the last message does not take it along.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { rootIn, write, readJson } = require('./tools/read-chats.cjs');

const LOOK_MS = 30000;
// So often even without a change here: chats on a host go on by themselves.
const ANYWAY_MS = 10 * 60000;
// A host that did not answer is asked again after this.
const AGAIN_MS = 2 * 60000;
// A run that goes on for longer is said once.
const LONG_MS = 15 * 60000;
const WORKER = path.join(__dirname, 'tools', 'chat-sync.cjs');

class ReadableChats {
	// deps: claudeDir, scope() a name for this workspace, on(), labels() ->
	// { dirs, hosts, names, sections, archived, more }, log, spawnImpl
	constructor(deps) {
		this.d = { on: () => true, log: () => {}, spawnImpl: spawn, ...deps };
		this.root = rootIn(deps.claudeDir);
		this.wrote = null;
		this.startedAt = 0;
		this.timer = null;
		this.told = Date.now();
		this.long = null;
	}
	start(firstMs = 20000) {
		this.first = setTimeout(() => this.look(), firstMs);
		this.timer = setInterval(() => this.look(), LOOK_MS);
		for (const t of [this.first, this.timer]) if (t.unref) t.unref();
	}
	dispose() { clearTimeout(this.first); clearInterval(this.timer); }

	_labels() {
		const labels = this.d.labels();
		const text = JSON.stringify(labels);
		const file = path.join(this.root, `labels-${crypto.createHash('sha256').update(String(this.d.scope())).digest('hex').slice(0, 12)}.json`);
		if (text === this.wrote && fs.existsSync(file)) {
			// The newest file says which hosts there are; an old one is cleared away.
			if (Date.now() - fs.statSync(file).mtimeMs > 3600000) fs.utimesSync(file, new Date(), new Date());
			return { labels, changed: false };
		}
		let have = null;
		try { have = fs.readFileSync(file, 'utf8'); } catch (_) { /* first time */ }
		if (have !== text) write(file, text); else fs.utimesSync(file, new Date(), new Date());
		this.wrote = text;
		return { labels, changed: have !== text };
	}
	// The newest change of a transcript.
	_newest(labels) {
		let at = 0;
		const files = (labels.more || []).map((m) => m.file);
		for (const dir of labels.dirs) {
			try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.jsonl')) files.push(path.join(dir, f)); } catch (_) { /* no chats there */ }
		}
		for (const f of files) { try { at = Math.max(at, fs.statSync(f).mtimeMs); } catch (_) { /* gone */ } }
		return { at, count: files.length };
	}
	// The run is a program of its own: what went wrong in it, and that it is still
	// at work after a long time, stands in the log of the window too.
	_say() {
		const list = readJson(path.join(this.root, 'notices.json'));
		for (const n of Array.isArray(list) ? list : []) if (n && n.at > this.told) { this.told = n.at; this.d.log(`readable chats: ${n.text}`); }
		let lock = '';
		try { lock = fs.readFileSync(path.join(this.root, 'lock'), 'utf8'); } catch (_) { return; }
		const [pid, , , since] = lock.split(' ').map(Number);
		if (!since || lock === this.long || Date.now() - since < LONG_MS) return;
		this.long = lock;
		this.d.log(`readable chats: the run ${pid} goes on for ${Math.round((Date.now() - since) / 60000)} minutes now; details in ${path.join(this.root, 'sync.log')}`);
	}
	// -> whether a run was started
	look(force = false) {
		try {
			if (!this.d.on()) return false;
			this._say();
			const { labels, changed } = this._labels();
			const last = readJson(path.join(this.root, 'last-run.json')) || { at: 0 };
			const now = Date.now();
			const { at, count } = this._newest(labels);
			const due = force || changed || at > last.at || count !== this.count || now - last.at > ((last.failed || []).length ? AGAIN_MS : ANYWAY_MS);
			// The run that was just started has not said so yet.
			if (!due || (!force && now - this.startedAt < LOOK_MS / 2)) return false;
			this.count = count;
			this.startedAt = now;
			const child = this.d.spawnImpl(process.execPath, [WORKER, '--run', this.d.claudeDir], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, detached: true, windowsHide: true, stdio: 'ignore' });
			if (child.on) child.on('error', (err) => this.d.log(`readable chats: ${err.message}`));
			if (child.unref) child.unref();
			return true;
		} catch (err) { this.d.log(`readable chats: ${err.message}`); return false; }
	}
}

module.exports = { ReadableChats };
