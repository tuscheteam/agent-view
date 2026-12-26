'use strict';
// Remote chats in the normal Claude panel.
//
// The panel starts one claude process per chat and talks to it over stdin and
// stdout. For a chat on a host in openEditorsTools.remoteHosts it starts
// tools/remote-wrapper.js instead, which passes both on through the ssh
// connection of tools/remote-link.js to tools/remote-holder.js; that one keeps the chat's claude running on the host
// whatever happens here. Two places in Claude Code's extension.js ask this
// module first (patchText below): where it answers a request of its webview,
// and where it picks the program of a chat. For a local chat both answers are
// what they were, before anything else runs.
//
// Claude Code's own setting for another program, claudeProcessWrapper, holds
// for every chat of the window and takes features away from local chats, so it
// is no way to do this.
//
// This file holds no vscode calls: chatsView.js hands them in.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Mirror, samePath, writeAtomic } = require('./tools/remote-mirror');
const { sshArgs, sshEnv, installCommand, placeOf, whenOver, NOT_INSTALLED } = require('./tools/remote-ssh');
const { dial, keepUp } = require('./tools/remote-link');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WRAPPER = path.join(__dirname, 'tools', 'remote-wrapper.js');
const HOLDER = path.join(__dirname, 'tools', 'remote-holder.js');
// How long a "the next new chat runs on this host" stays good.
const NEW_CHAT_MS = 60000;
const HOST_IDLE_MS = 10 * 60000;
const CALL_MS = 90000;
const COUNT_MS = 5 * 60000;
// The panel reads at most 4 MB of a transcript for one page of history.
const PAGE_BYTES = 6 * 1024 * 1024;
// A copy that was brought up to date this long ago is not asked for again: the
// running chat sends what came since (tools/remote-holder.js).
const FRESH_MS = 5000;
// The chats whose copy is here before anybody opens them.
const AHEAD_CHATS = 10;
const RECENT_MS = 14 * 86400000;

// ── The two places in Claude Code ─────────────────────────────────────────
// The tab of a new chat on a host, until its first message gives it a name.
const LABEL = /^Claude Code \((.+)\)$/;
const labelOf = (host) => `Claude Code (${host})`;
const TAG = '/*agent-view-remote*/';
const LOADED = '\n;globalThis.__agentViewRemoteLoaded=1;/*agent-view-remote-end*/\n';
const SITES = [
	{
		// async handleRequest(e){...let n=await this.processRequest(e,t.signal);
		find: /=await this\.processRequest\(([\w$]+),([\w$]+)\.signal\);/g,
		put: (m, e, t) => `=await${TAG}(globalThis.__agentViewRemote?.request(this,${e},()=>this.processRequest(${e},${t}.signal))??this.processRequest(${e},${t}.signal))${TAG};`,
		undo: /=await\/\*agent-view-remote\*\/\(.*?\?\?(this\.processRequest\([\w$]+,[\w$]+\.signal\))\)\/\*agent-view-remote\*\/;/g,
		back: (m, call) => `=await ${call};`,
	},
	{
		// async spawnClaude(e,t,...,f,...){...probe=f===!0||x(m?.CLAUDE_CODE_CONFIG_PROBE)
		//   ...this.restrictedBinary({resume:t,project:O}):this.getClaudeBinary(O),
		find: /(this\.restrictedBinary\(\{resume:([\w$]+),project:([\w$]+)\}\)):this\.getClaudeBinary\(\3\)/g,
		put: (m, a, resume, dir, probe) => `${a}:${TAG}(globalThis.__agentViewRemote?.binary(this,${resume},()=>this.getClaudeBinary(${dir}),${probe})??this.getClaudeBinary(${dir}))${TAG}`,
		undo: /:\/\*agent-view-remote\*\/\(.*?\?\?(this\.getClaudeBinary\([\w$]+\))\)\/\*agent-view-remote\*\//g,
		back: (m, call) => `:${call}`,
	},
];
// A shortened name can hold a $.
const PROBE = /([\w$]+)=[\w$]+===!0\|\|[\w$]+\([\w$]+\?\.CLAUDE_CODE_CONFIG_PROBE\)/;

const isPatched = (text) => text.includes(TAG);
function unpatchText(text) {
	if (!isPatched(text)) return text;
	let out = text;
	for (const s of SITES) out = out.replace(s.undo, s.back);
	return out.replace(LOADED, '');
}
// The changed text, or null when this build looks different: then remote
// chats keep opening in a terminal.
function patchText(text) {
	const clean = unpatchText(text);
	let out = clean;
	for (const [i, s] of SITES.entries()) {
		const hits = [...clean.matchAll(s.find)];
		if (hits.length !== 1) return null;
		const extra = [];
		if (i === 1) {
			// The flag stands in the same function, a few lines above.
			const from = clean.lastIndexOf('async spawnClaude(', hits[0].index);
			const probe = from === -1 ? null : PROBE.exec(clean.slice(from, hits[0].index));
			if (!probe) return null;
			extra.push(probe[1]);
		}
		out = out.replace(s.find, (...m) => s.put(...m.slice(0, i === 1 ? 4 : 3), ...extra));
	}
	return out + LOADED;
}
function bundles(roots) {
	const dirs = roots || ['.vscode', '.vscode-insiders', '.vscode-server'].map((d) => path.join(os.homedir(), d, 'extensions'));
	const out = [];
	for (const root of dirs) {
		let names = [];
		try { names = fs.readdirSync(root); } catch (_) { continue; }
		for (const n of names) {
			const file = path.join(root, n, 'extension.js');
			if (n.startsWith('anthropic.claude-code-') && fs.existsSync(file)) out.push(file);
		}
	}
	return out;
}
function rewrite(file, change) {
	// latin1 keeps every byte as it is.
	const text = fs.readFileSync(file, 'latin1');
	const next = change(text);
	if (next === null) return 'other-build';
	if (next === text) return 'already';
	const tmp = `${file}.${process.pid}.agent-view`;
	try {
		fs.writeFileSync(tmp, next, 'latin1');
		fs.renameSync(tmp, file);
	} catch (e) { try { fs.unlinkSync(tmp); } catch (_) { /* not written */ } throw e; }
	return 'done';
}
const change = (how) => (file) => { try { return { file, action: rewrite(file, how) }; } catch (e) { return { file, action: 'error', error: e.message }; } };
const applyTo = change(patchText);
const revertIn = change(unpatchText);
const apply = (roots) => bundles(roots).map(applyTo);
const revert = (roots) => bundles(roots).map(revertIn);

// ── One host ──────────────────────────────────────────────────────────────
// Questions to a host go over one line of the connection to it.
// mode 'bulk': for what nobody waits for. It lets everything else go first, and
// never opens a connection of its own.
class Host {
	constructor(name, { helper, log, dir, mode = 'serve' }) {
		this.name = name;
		this.helper = helper;
		this.log = log;
		this.dir = dir;
		this.mode = mode;
		this.child = null;
		this.next = 0;
		this.waiting = new Map();
		this.idle = null;
	}

	call(op, params = {}, ms = CALL_MS) {
		return new Promise((resolve, reject) => {
			const id = ++this.next;
			const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(`${this.name} did not answer in time`)); }, ms);
			const done = (fn) => (v) => { clearTimeout(timer); this.waiting.delete(id); fn(v); this._rest(); };
			this.waiting.set(id, { line: `${JSON.stringify({ ...params, op, id })}\n`, resolve: done(resolve), reject: done(reject) });
			clearTimeout(this.idle);
			if (!this.child) this._connect(false);
			else if (this.ready) this.child.stdin.write(this.waiting.get(id).line);
		});
	}

	_rest() {
		clearTimeout(this.idle);
		if (this.waiting.size) return;
		this.idle = setTimeout(() => this.close(), HOST_IDLE_MS);
		if (this.idle.unref) this.idle.unref();
	}

	_connect(installed) {
		const child = dial({ dir: this.dir, place: this.name, mode: this.mode, helper: this.helper, only: this.mode === 'bulk', log: (s) => this.log(`remote ${this.name}: ${s}`) });
		this.child = child;
		this.ready = false;
		let rest = '';
		let why = '';
		child.stderr.on('data', (d) => { why = (why + d).slice(-400); });
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (d) => {
			rest += d;
			let i;
			while ((i = rest.indexOf('\n')) >= 0) {
				const line = rest.slice(0, i);
				rest = rest.slice(i + 1);
				let r;
				try { r = JSON.parse(line); } catch (_) { continue; }
				if (r.ready) { greeted(); this.ready = true; for (const w of this.waiting.values()) child.stdin.write(w.line); continue; }
				const w = this.waiting.get(r.id);
				if (!w) continue;
				if (r.ok) w.resolve(r); else w.reject(Object.assign(new Error(r.error), { answered: true }));
			}
		});
		const greeted = whenOver(child, (code) => {
			if (this.child !== child) return;
			this.child = null;
			this.ready = false;
			if (code === NOT_INSTALLED && !installed) {
				this._install().then(() => this._connect(true), (e) => this._fail(e.message));
				return;
			}
			this._fail(why.trim() || `ssh ended with ${code}`);
		});
	}

	_fail(why) {
		for (const w of [...this.waiting.values()]) w.reject(new Error(`${this.name}: ${why}`));
	}

	_install() {
		this.log(`remote ${this.name}: sending the helper ${this.helper}`);
		return new Promise((resolve, reject) => {
			const child = spawn('ssh', sshArgs(this.name, installCommand(this.helper, fs.statSync(HOLDER).size)), { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, env: sshEnv() });
			let why = '';
			child.stdin.on('error', () => {});
			child.stderr.on('data', (d) => { why += d; });
			whenOver(child, (code) => (code ? reject(new Error(`the helper could not be sent (${why.trim()})`)) : resolve()));
			child.stdin.end(fs.readFileSync(HOLDER));
		});
	}

	close() {
		clearTimeout(this.idle);
		const c = this.child;
		this.child = null;
		if (c) { try { c.stdin.end(); } catch (_) { /* gone */ } }
	}
}

const isRecent = (c) => c.lastActivity > Date.now() - RECENT_MS;

// Whether a program that still runs holds this lock.
function lockedBy(lock) {
	try {
		const pid = Number(fs.readFileSync(lock, 'utf8'));
		if (!pid || Date.now() - fs.statSync(lock).mtimeMs > 30 * 60000) return false;
		process.kill(pid, 0);
		return true;
	} catch (e) { return e.code === 'EPERM'; }
}

// ── The module ────────────────────────────────────────────────────────────
// deps: dir (~/.claude/agent-view/remote), projectDir() (where the panel looks
// for this window's transcripts), hosts(), log, onChange(), onRewritten(file): a copy
// changed other than at its end, openFile(host, path, at), warn(text),
// host(name) for tests
class RemotePanel {
	constructor(deps) {
		this.d = { hosts: () => [], log: () => {}, onChange: () => {}, onRewritten: () => {}, warn: () => {}, openFile: () => {}, ...deps };
		this.file = path.join(this.d.dir, 'chats.json');
		this.chats = {};
		this.mtime = -1;
		this.next = null;          // { host, sid, at }: the next new chat of this window
		this.seen = new WeakSet(); // tabs of the panel that have asked before
		this.chatOf = new WeakMap(); // tab -> its remote chat
		this.unsure = new WeakMap(); // tab -> the new chat it took and has not started
		this.adopted = new WeakSet();
		this.busy = new Map();
		this.hosts = new Map();
		this.kept = new Map();     // host -> how to let its connection go
		this.readers = new Map();  // chat -> how many of this window read its copy
		this.freshAt = new Map();  // chat -> when its copy was last up to date
		this.helper = `holder-${crypto.createHash('sha256').update(fs.readFileSync(HOLDER)).digest('hex').slice(0, 12)}.js`;
	}

	// ── Which chats are remote ──
	_load() {
		let at = 0;
		try { at = fs.statSync(this.file).mtimeMs; } catch (_) { /* none yet */ }
		if (at === this.mtime) return this.chats;
		this.mtime = at;
		try { this.chats = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch (_) { if (!at) this.chats = {}; }
		return this.chats;
	}
	of(sid) {
		if (!sid) return null;
		const c = this._load();
		return Object.hasOwn(c, sid) ? c[sid] : null;
	}
	is(sid) { return !!this.of(sid); }
	// login: the chat belongs to the ssh login, though this host runs its new
	// chats as another user (tools/remote-ssh.js).
	add(sid, host, kind = 'claude', login = false) {
		if (!UUID.test(sid)) throw new Error('not a chat id');
		const was = this.of(sid);
		if (was && was.host === host && was.kind === kind && !!was.login === !!login) return;
		this.mtime = -1;
		const all = { ...this._load(), [sid]: { host, kind, ...(login ? { login: true } : {}), at: Date.now() } };
		writeAtomic(this.file, JSON.stringify(all));
		this.mtime = -1;
	}
	// The program at the other end of a chat goes on under a new id after
	// /clear; the wrapper leaves a note about it.
	takeMoved() {
		let names = [];
		try { names = fs.readdirSync(this.d.dir); } catch (_) { return; }
		for (const n of names) {
			if (!n.endsWith('.moved')) continue;
			try {
				const { host, login } = JSON.parse(fs.readFileSync(path.join(this.d.dir, n), 'utf8'));
				this.add(n.slice(0, -6), host, 'claude', login);
				fs.unlinkSync(path.join(this.d.dir, n));
			} catch (_) { /* being written */ }
		}
	}
	mirrorFile(sid) { return path.join(this.d.projectDir(), `${sid}.jsonl`); }
	// Whether the copy here lacks the beginning of the chat.
	isPart(sid) { const m = this.is(sid) && new Mirror(this.d.dir, sid).meta(); return !!m && m.start > 0; }
	// The remote chats that are open in a panel on this PC, as Claude Code's own
	// records look for local ones.
	live() {
		const dir = path.join(this.d.dir, 'live');
		const out = [];
		let names = [];
		try { names = fs.readdirSync(dir); } catch (_) { return out; }
		for (const n of names) {
			if (!n.endsWith('.json')) continue;
			try {
				const r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
				let up = true;
				try { process.kill(r.pid, 0); } catch (e) { up = e.code === 'EPERM'; }
				// After /clear a chat goes on under a new id.
				if (up && r.host && !this.is(r.sessionId)) this.add(r.sessionId, r.host, r.kind, r.login);
				if (up) out.push(r); else fs.unlinkSync(path.join(dir, n));
			} catch (_) { /* being written */ }
		}
		return out;
	}

	place(sid) { const c = this.of(sid); return c && placeOf(c.host, c.login); }
	host(name) {
		if (!this.hosts.has(name)) this.hosts.set(name, this.d.host ? this.d.host(name) : new Host(name, { helper: this.helper, log: this.d.log, dir: this.d.dir }));
		return this.hosts.get(name);
	}
	// Holds a connection to these hosts open for as long as this window is there.
	keepConnections(places) {
		for (const [p, stop] of [...this.kept]) if (!places.includes(p)) { stop(); this.kept.delete(p); }
		for (const p of places) if (!this.kept.has(p)) this.kept.set(p, keepUp(this.d.dir, p, this.d.log));
	}

	// ── Claude Code asks ──
	install() { globalThis.__agentViewRemote = this; }
	uninstall() {
		if (globalThis.__agentViewRemote === this) delete globalThis.__agentViewRemote;
		for (const h of this.hosts.values()) h.close();
		if (this.bulk) for (const h of this.bulk.values()) h.close();
		this.keepConnections([]);
	}
	// Whether the Claude Code that runs in this window has the two places.
	ready() { return !!globalThis.__agentViewRemoteLoaded; }

	// The next new chat this window opens runs on the host.
	expectNew(host, sid = crypto.randomUUID()) {
		this.next = { host, sid, at: Date.now() };
		return sid;
	}
	// Whether a tab took it. Asked once the tab is there.
	tookNew(sid) {
		if (this.next && this.next.sid === sid) this.next = null;
		return this.taken === sid;
	}

	// The first word from a tab, which can be a request or the start of its
	// process: the tab that the click on "new remote chat" opened takes that
	// chat. Claude Code also starts processes that belong to no tab. A tab that
	// turns out to show a chat of its own gives it back (_leave).
	_meet(tab) {
		if (this.seen.has(tab) || !tab.panelTab) return;
		this.seen.add(tab);
		let n = this.next;
		this.next = null;
		if (n && Date.now() - n.at > NEW_CHAT_MS) n = null;
		// VS Code brings an empty tab back after a reload with its title alone.
		const title = String(tab.panelTab.title || '');
		const was = LABEL.exec(title.trim());
		if (!n && was && this.d.hosts().includes(was[1])) n = { host: was[1], sid: crypto.randomUUID() };
		if (!n) return;
		tab.panelTab.title = labelOf(n.host);
		this.add(n.sid, n.host);
		this.chatOf.set(tab, n.sid);
		this.unsure.set(tab, { ...n, title });
		this.taken = n.sid;
		this._adopt(tab);
	}

	// Whether a tab names a remote chat, also one that /clear has just begun.
	_known(tab, sid) {
		if (!this.is(sid) && this.chatOf.has(tab)) this.takeMoved();
		return this.is(sid);
	}

	// The tab shows a local chat now, or did from the start.
	_leave(tab) {
		this.seen.add(tab);
		if (!this.chatOf.has(tab)) return;
		const n = this.unsure.get(tab);
		this.unsure.delete(tab);
		this.chatOf.delete(tab);
		if (!n) return;
		if (tab.panelTab && tab.panelTab.title === labelOf(n.host)) tab.panelTab.title = n.title;
		if (this.taken !== n.sid || !n.at) return;
		this.taken = null;
		this.next = { host: n.host, sid: n.sid, at: n.at };
	}

	// tab: the object behind one tab of the panel. Undefined means: go on as
	// always. Nothing here may throw into a local chat.
	binary(tab, resume, local, probe) {
		try {
			if (probe) return undefined;
			// The side panel has no tab whose title could say where a chat runs: a
			// new one there is local.
			if (resume ? !this._known(tab, resume) : !tab.panelTab) { this._leave(tab); return undefined; }
			if (!resume) this._meet(tab);
			let sid = resume;
			if (!sid) {
				const own = this.chatOf.get(tab);
				const was = own && this.of(own);
				if (!was) return undefined;
				// A new conversation in the tab of a remote chat stays on its host.
				sid = own;
				if (new Mirror(this.d.dir, own).meta()) { sid = crypto.randomUUID(); this.add(sid, was.host, was.kind, was.login); }
			}
			const chat = this.of(sid);
			if (!chat) return undefined;
			this.chatOf.set(tab, sid);
			this.unsure.delete(tab);
			this._adopt(tab);
			const own = local();
			this.d.log(`remote ${chat.host}: chat ${sid.slice(0, 8)} opens in the panel${resume ? '' : ' (new)'}`);
			return {
				pathToClaudeCodeExecutable: process.execPath, executableArgs: [WRAPPER], viaProcessWrapper: true,
				env: {
					...own.env, ELECTRON_RUN_AS_NODE: '1',
					AV_REMOTE: JSON.stringify({ host: chat.host, login: !!chat.login, sid, holder: this.helper, holderFile: HOLDER, dir: this.d.dir, mirror: this.mirrorFile(sid) }),
				},
			};
		} catch (e) {
			this.d.log(`remote: ${e.stack}`);
			// A remote chat must never go on in a claude on this PC.
			if (this.is(resume) || this.chatOf.has(tab)) throw e;
			return undefined;
		}
	}

	request(tab, e, next) {
		try { return this._request(tab, e, next); } catch (err) {
			this.d.log(`remote: ${err.stack}`);
			return undefined;
		}
	}

	_request(tab, e, next) {
		const r = e && e.request;
		if (!r) return undefined;
		if ((r.type === 'get_session_request' && !r.before) || r.type === 'resolve_session_request') {
			if (r.sessionId && !this._known(tab, r.sessionId)) this._leave(tab);
		} else this._meet(tab);
		const own = this.chatOf.get(tab);
		if (r.type === 'get_session_request' && this.is(r.sessionId)) {
			if (!r.before) { this.chatOf.set(tab, r.sessionId); this.unsure.delete(tab); this.seen.add(tab); }
			const stop = this._reads(r.sessionId);
			const news = r.before ? this.older(r.sessionId, r.before) : this.fresh(r.sessionId);
			if (!r.before) this._showCopy(tab, e, news);
			return news
				.catch((err) => this.d.log(`remote: the history of ${r.sessionId} is as old as the copy here: ${err.message}`))
				.then(next).finally(stop);
		}
		// The panel hides chats that a program started (claude -p) and opens an
		// empty local chat in their place. On a host they are chats like others.
		if (r.type === 'resolve_session_request' && this.is(r.sessionId)) {
			Object.defineProperty(tab, 'includeProgrammaticSessions', { configurable: true, value: true });
			return next().finally(() => { delete tab.includeProgrammaticSessions; });
		}
		if (r.type === 'fork_conversation' && this.is(r.forkedFromSession)) return next().then(async (res) => { await this._forked(r.forkedFromSession, res); return res; });
		if (!own) return undefined;
		const chat = this.of(own);
		if (!chat) return undefined;
		if (r.type === 'rename_tab' && r.title === 'Claude Code') r.title = labelOf(chat.host);
		if (r.type === 'list_files_request' && !String(r.pattern || '').toLowerCase().startsWith('browser:')) {
			return this.host(this.place(own)).call('files', { sid: own, pattern: r.pattern }).then(({ files }) => ({ type: 'list_files_response', files }));
		}
		if (r.type === 'open_file' && !r.staysLocal) {
			this.openFile(own, r.filePath, r.location).catch((err) => this.d.warn(`Could not open ${r.filePath}: ${err.message}`));
			return Promise.resolve({ type: 'open_file_response' });
		}
		return undefined;
	}

	// The panel can show a history that is not the last word yet: Claude Code
	// does so with a long local chat. The copy here shows at once this way. The
	// answer to the request itself follows when the host was asked, and the
	// panel draws the chat from that one again, so nothing is lost or doubled.
	_showCopy(tab, e, news) {
		const r = e.request;
		if (!r.takesSavedSoFar || typeof tab.readSession !== 'function' || typeof tab.send !== 'function' || !this.hasCopy(r.sessionId)) return;
		let late = false;
		const over = () => { late = true; };
		news.then(over, over);
		// The copy is there, so this takes less than the way to the host and back.
		Promise.resolve().then(() => (late ? null : tab.readSession({ ...r, purpose: undefined }))).then((response) => {
			if (response && !late) tab.send({ type: 'request', channelId: '', requestId: crypto.randomUUID(), request: { type: 'session_so_far', getSessionRequestId: e.requestId, response } });
		}).catch((err) => this.d.log(`remote: the copy of ${r.sessionId} could not be shown: ${err.message}`));
	}
	// The mark that this window reads a copy, for as long as one of its readers
	// needs it (tools/remote-mirror.js).
	_reads(sid) {
		const mirror = new Mirror(this.d.dir, sid);
		this.readers.set(sid, (this.readers.get(sid) || 0) + 1);
		mirror.startReading();
		return () => {
			const n = this.readers.get(sid) - 1;
			if (n) this.readers.set(sid, n); else { this.readers.delete(sid); mirror.endReading(); }
		};
	}

	// What the host says about models and settings is right for this tab and
	// wrong for every other: Claude Code lends such facts of one tab to the next
	// one and keeps them for the next window. And a model or an effort picked in
	// this tab holds for its chat; it does not become the default of this PC.
	_adopt(tab) {
		if (this.adopted.has(tab)) return;
		this.adopted.add(tab);
		// Those of this PC would show the wrong effort until the host answers,
		// and the panel takes over the first ones it sees.
		let settings = tab.cachedClaudeSettings;
		// The tab can show a local chat later: then all of it is as it was.
		const remote = () => this.chatOf.has(tab);
		Object.defineProperty(tab, 'cachedClaudeSettings', { configurable: true, enumerable: true, get: () => (!settings || !!settings.avRemote === remote() ? settings : undefined), set: (v) => { settings = v; } });
		for (const name of ['keepStartupConfig', 'lendStartupSeed']) {
			const was = tab[name];
			if (typeof was === 'function') tab[name] = (...a) => (remote() ? undefined : was.apply(tab, a));
		}
		let verdict = tab.onCliVerdict;
		Object.defineProperty(tab, 'onCliVerdict', { configurable: true, enumerable: true, get: () => (remote() ? undefined : verdict), set: (v) => { verdict = v; } });
		const write = tab.writeUserSettingsAndPush;
		if (typeof write === 'function') tab.writeUserSettingsAndPush = (channel, values, sessionOnly, where, ...more) => (remote() ? write.call(tab, channel, values, true, undefined, ...more) : write.call(tab, channel, values, sessionOnly, where, ...more));
	}

	// ── Transcripts ──
	_once(key, fn) {
		if (!this.busy.has(key)) this.busy.set(key, fn().finally(() => this.busy.delete(key)));
		return this.busy.get(key);
	}
	// Brings the copy here up to what the host has.
	hasCopy(sid) { const m = new Mirror(this.d.dir, sid).meta(); return !!m && samePath(m.file, this.mirrorFile(sid)); }
	// The same, unless that was a moment ago (the click on the row asks before
	// the panel does).
	fresh(sid, place) {
		if (this.hasCopy(sid) && Date.now() - (this.freshAt.get(sid) || 0) < FRESH_MS) return Promise.resolve({ found: true });
		return this.sync(sid, place);
	}
	sync(sid, place = this.place(sid)) {
		return this._once(sid, async () => {
			const mirror = new Mirror(this.d.dir, sid);
			const file = this.mirrorFile(sid);
			const m = mirror.meta();
			// A chat that was copied to the host by hand has its original here.
			if (!mirror.free(file)) throw Object.assign(new Error('a local chat has the same id'), { code: 'LOCAL_CHAT' });
			const stop = this._reads(sid);
			try {
				const r = await this.host(place).call('open', { sid, to: m && samePath(m.file, file) ? m.to : null });
				if (!r.found) return r;
				if (r.reset) { mirror.begin(file, r); this.d.onRewritten(file); } else if (r.data) mirror.append(r);
				this.freshAt.set(sid, Date.now());
				this.d.onChange();
				return r;
			} finally { stop(); }
		});
	}
	// ── Copies ahead of the opening ──
	_ahead(sid) { return new Mirror(path.join(this.d.dir, 'ahead'), sid); }
	// Whether the panel can show this chat before the host has answered. Another
	// window's copy serves, and so does one that was fetched ahead.
	copyReady(sid) {
		if (this.hasCopy(sid)) return true;
		const file = this.mirrorFile(sid);
		const own = new Mirror(this.d.dir, sid);
		if (!own.free(file)) return false; // a local chat
		try { return own.meta() ? own.takeOver(file) : own.takeOver(file, this._ahead(sid)); } catch (e) { this.d.log(`remote: ${e.message}`); return false; }
	}
	// Brings the newest chats of the hosts here in the background, one after the
	// other, and later what is new in them. One window does it for all.
	// list: the rows of the hosts ({ sessionId, host, login, lastActivity })
	async fetchAhead(list) {
		if (this.fetching) return;
		this.fetching = true;
		const dir = path.join(this.d.dir, 'ahead');
		const lock = path.join(dir, 'lock');
		try {
			fs.mkdirSync(dir, { recursive: true });
			if (lockedBy(lock)) return;
			fs.writeFileSync(lock, String(process.pid));
			const count = {};
			const want = list.filter(isRecent)
				.sort((a, b) => b.lastActivity - a.lastActivity)
				.filter((c) => (count[c.host] = (count[c.host] || 0) + 1) <= AHEAD_CHATS);
			const ids = new Set(want.map((c) => c.sessionId));
			for (const n of fs.readdirSync(dir)) if (UUID.test(n.slice(0, 36)) && !ids.has(n.slice(0, 36))) { try { fs.unlinkSync(path.join(dir, n)); } catch (_) { /* in use */ } }
			for (const c of want) {
				// An opened chat has its own copy.
				if (new Mirror(this.d.dir, c.sessionId).meta()) continue;
				const copy = this._ahead(c.sessionId);
				const m = copy.meta();
				if (m && m.at === c.lastActivity) continue;
				const r = await this._bulk(placeOf(c.host, c.login)).call('open', { sid: c.sessionId, to: m ? m.to : null }).catch(() => null);
				// The connection is not there: the next round tries again.
				if (!r || !r.found) continue;
				if (r.reset) copy.begin(path.join(dir, `${c.sessionId}.jsonl`), r); else if (r.data) copy.append(r);
				copy.note({ at: c.lastActivity });
			}
		} catch (e) { this.d.log(`remote: copies ahead: ${e.message}`); } finally {
			this.fetching = false;
			try { if (Number(fs.readFileSync(lock, 'utf8')) === process.pid) fs.unlinkSync(lock); } catch (_) { /* another window's */ }
		}
	}
	// What a chat and its subagents used, counted on the host. The first count
	// of a long chat reads all of it there.
	usage(c) { return this._bulk(placeOf(c.host, c.login)).call('usage', { sid: c.sessionId }, COUNT_MS); }
	_bulk(place) {
		this.bulk = this.bulk || new Map();
		if (!this.bulk.has(place)) this.bulk.set(place, this.d.host ? this.d.host(place) : new Host(place, { helper: this.helper, log: this.d.log, dir: this.d.dir, mode: 'bulk' }));
		return this.bulk.get(place);
	}
	// The panel wants what stands above this message.
	older(sid, uuid) {
		return this._once(sid, async () => {
			const mirror = new Mirror(this.d.dir, sid);
			for (;;) {
				const m = mirror.meta();
				if (!m || !m.start) return;
				const at = fs.readFileSync(m.file).indexOf(`"uuid":"${uuid}"`);
				if (at - m.head > PAGE_BYTES) return;
				const r = await this.host(this.place(sid)).call('before', { sid, end: m.start });
				if (!r.found || r.start >= m.start || !mirror.prepend({ start: r.start, end: m.start, data: r.data })) return;
				this.d.onRewritten(m.file);
			}
		});
	}
	// "Fork from here" and "Rewind" write a new transcript on this PC. It goes
	// to the host, and the new chat runs there too.
	_forked(from, res) {
		return res && UUID.test(res.sessionId || '') ? this.takeFork(from, res.sessionId) : undefined;
	}
	async takeFork(from, sid) {
		const chat = this.of(from);
		const file = this.mirrorFile(sid);
		const data = fs.readFileSync(file, 'utf8');
		// The copy of a long chat lacks its beginning: the host puts it in front.
		const missing = (new Mirror(this.d.dir, from).meta() || {}).start || 0;
		const { start = 0 } = await this.host(this.place(from)).call('put', { sid, from, data, missing });
		new Mirror(this.d.dir, sid).begin(file, { start, to: start + Buffer.byteLength(data), data });
		this.add(sid, chat.host, chat.kind, chat.login);
	}

	async openFile(sid, file, at) {
		const { host } = this.of(sid);
		const r = await this.host(this.place(sid)).call('find', { sid, file });
		if (!r.found) { this.d.warn(`${file} is not on ${host}.`); return; }
		if (r.dir) { this.d.warn(`${r.path} is a folder on ${host}.`); return; }
		await this.d.openFile(this.place(sid), r.path, at);
	}
	// The name goes into the transcript on the host, as Claude Code writes it.
	rename(sid, name) { return this.host(this.place(sid)).call('rename', { sid, name }).then(() => this.sync(sid)); }
	// The chat's process on the host ends; its transcript stays.
	end(sid, place = this.place(sid)) {
		return place ? this.host(place).call('end', { sid }).then((r) => r.ended) : Promise.resolve(false);
	}
}

const isApplied = (file) => { try { return isPatched(fs.readFileSync(file, 'latin1')); } catch (_) { return false; } };

module.exports = { RemotePanel, Host, patchText, unpatchText, apply, applyTo, revert, revertIn, bundles, isApplied, isRecent, UUID };
