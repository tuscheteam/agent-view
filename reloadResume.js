'use strict';
// Claude chats that work while the VS Code window reloads go on afterwards.
//
// A reload ends the extension host and with it every Claude process of the
// window: running tool calls, background agents, background shells and
// monitors stop. Claude Code 2.1.354 goes on by itself only in the tab it
// shows again. VS Code brings back the tab in front of each editor group; a
// chat in any other tab has no process, and no address for messages, until
// somebody clicks that tab. A chat that waited for a background agent or a
// shell is told about the loss but starts no turn, its effort falls back to
// the default, a request to hear when another chat is idle is gone, and so is
// a message it had not read yet.
//
// So while the window runs, Agent View keeps a small file with the chats that
// work right now (save, and once more when the window goes: flush). The next
// start takes that file (claim), shows the tab of each of these chats for a
// moment, which makes Claude Code start it again (run), and leaves a note for
// the SessionStart hook tools/fork-start.mjs. The hook adds the note to the
// chat. When Claude Code goes on by itself, the note is all the chat gets;
// when it does not, the hook sends the note as a message.
//
// This file holds no vscode calls: chatsView.js hands them in.
const fs = require('fs');
const path = require('path');

// A window that comes back later than this starts nothing by itself.
const MAX_GAP_MS = 10 * 60 * 1000;
// Reloads in a row that cut off the same turn. After that the chat waits for
// its user: something in the turn may be what ends the window.
const MAX_TRIES = 5;
// A background shell counts as work while it is younger than this, or when the
// chat started it after its last input. An older one is a dev server or a
// watch that nobody waits for.
const SHELL_FRESH_MS = 60 * 60 * 1000;
// A chat that sent another chat its task this long ago still gets the report.
const ASKER_MAX_AGE_MS = 48 * 60 * 60 * 1000;
// How much of a transcript's end is read: first this, then more.
const TAIL_BYTES = [1024 * 1024, 32 * 1024 * 1024];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE_VERSION = 1;

const nameKey = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Which chats work ──────────────────────────────────────────────────────
// chats: the Claude chats whose process this window runs, each
//   { sid, name, title, address, state, awake, tasks, subs, askers,
//     lastUserAt, lastReplyAt, startedAt, model, effort, front, file }
//   state: running | question | idle   (question: it waits for its user)
//   awake: the transcript alone says a turn runs
//   stopped: its user stopped the last turn, and nothing came after that
//   tasks: background work still running [{ kind, label, startedAt, persistent }]
//   subs: chats it asked to be told about [{ to, at }]
//   askers: chats that sent it a message [{ name, from, at }]
// elsewhere: working chats of other windows, { sid, name, address }.
// prior: sid -> { tries, lastReplyAt } of the last reload.
// -> { sid: entry }, entry.why one of
//   turn        it was in the middle of a turn
//   background  its turn was over, but its background work still ran
//   waits       it asked to be told when a chat that works is idle
//   asked       it gave a working chat its task, so the report comes to it
// Background work somebody waits for.
const awaited = (tasks, lastUserAt, now) => (tasks || []).filter((t) => (t.kind !== 'shell' && !t.persistent)
	|| now - t.startedAt < SHELL_FRESH_MS || t.startedAt >= (lastUserAt || 0));
const taskNames = (tasks) => tasks.map((t) => ({ kind: t.kind, label: String(t.label || '').slice(0, 120) }));
function pickWorking(chats, { now = Date.now(), elsewhere = [], prior = new Map() } = {}) {
	const out = {};
	const background = (c) => awaited(c.tasks, c.lastUserAt, now);
	const add = (c, why, waitsFor = []) => {
		const was = prior.get(c.sid);
		out[c.sid] = {
			why, name: c.title || c.name || c.sid.slice(0, 8), model: c.model || null, effort: c.effort || null, front: !!c.front,
			startedAt: c.startedAt || 0, lastReplyAt: c.lastReplyAt || 0, file: c.file || null, at: now,
			tries: was && was.lastReplyAt === (c.lastReplyAt || 0) ? was.tries || 0 : 0,
			tasks: taskNames(background(c)), waitsFor,
		};
	};
	for (const c of chats) {
		if (c.state === 'running') add(c, 'turn');
		else if (c.state === 'idle' && !c.stopped && background(c).length) add(c, 'background');
	}
	const named = (c, what) => {
		const k = nameKey(what);
		return !!k && (k === nameKey(c.name) || k === nameKey(c.title) || k === nameKey(c.sid) || (!!c.address && k === nameKey(c.address)));
	};
	const working = [...chats.filter((c) => out[c.sid]), ...elsewhere];
	for (const c of chats) {
		const waitsFor = [];
		for (const s of c.subs || []) {
			const target = working.find((w) => w.sid !== c.sid && named(w, s.to));
			const label = target && (target.name || target.title || target.sid);
			if (label && !waitsFor.includes(label)) waitsFor.push(label);
		}
		if (!waitsFor.length) continue;
		if (out[c.sid]) out[c.sid].waitsFor = waitsFor;
		else if (c.state === 'idle' && !c.stopped) add(c, 'waits', waitsFor);
	}
	const askers = chats.filter((c) => out[c.sid] && out[c.sid].why !== 'waits')
		.flatMap((c) => (c.askers || []).filter((a) => now - (a.at || 0) < ASKER_MAX_AGE_MS));
	for (const c of chats) {
		if (!out[c.sid] && askers.some((a) => named(c, a.name) || named(c, a.from))) add(c, 'asked');
	}
	return out;
}

// ── The end of a transcript ───────────────────────────────────────────────
// The complete lines at the end of a transcript, oldest first. One record can
// be longer than the piece read first, so a second try reads more. Null when
// the file cannot be read.
function tailLines(file) {
	for (const bytes of TAIL_BYTES) {
		try {
			const fd = fs.openSync(file, 'r');
			try {
				const { size } = fs.fstatSync(fd);
				const n = Math.min(size, bytes);
				const buf = Buffer.alloc(n);
				fs.readSync(fd, buf, 0, n, size - n);
				const lines = buf.toString('utf8').split('\n');
				if (n < size) lines.shift();
				const full = lines.filter((l) => l.trim());
				if (n === size || full.some((l) => l.includes('"type":"assistant"') || l.includes('"type":"user"'))) return full;
			} finally { fs.closeSync(fd); }
		} catch (_) { return null; }
	}
	return [];
}

const textOf = (content) => (typeof content === 'string' ? content
	: Array.isArray(content) ? content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n') : '');

// Messages that stood in the chat's queue when its process ended. Claude Code
// writes each one as it comes (enqueue) and as it goes to the model (dequeue:
// the oldest; remove: the one it names), and takes none of them up again at a
// restart, so they are lost. from: when the ended process started; to: when
// the window went. Notices of finished background work are left out, and so is
// a message the conversation holds.
function lostMessages(lines, from, to) {
	let queue = [];
	const read = [];
	for (const line of lines || []) {
		if (!line.includes('"queue-operation"') && !line.includes('"type":"user"') && !line.includes('"queued_command"')) continue;
		let r;
		try { r = JSON.parse(line); } catch (_) { continue; }
		if (r.type === 'user' && r.message) read.push(textOf(r.message.content));
		else if (r.type === 'attachment' && r.attachment && r.attachment.type === 'queued_command') read.push(textOf(r.attachment.prompt));
		if (r.type !== 'queue-operation') continue;
		const at = Date.parse(r.timestamp) || 0;
		if (at < from || at > to) continue;
		if (r.operation === 'enqueue') queue.push({ text: typeof r.content === 'string' ? r.content.trim() : '', seen: read.length });
		else if (r.operation === 'dequeue') queue.shift();
		else if (r.operation === 'remove') {
			const i = queue.findIndex((q) => q.text === String(r.content || '').trim());
			queue.splice(i === -1 ? 0 : i, 1);
		} else queue = [];
	}
	return queue.filter((q) => q.text && !q.text.startsWith('<task-notification>') && !read.slice(q.seen).some((t) => t.includes(q.text)))
		.slice(0, 10).map((q) => q.text.slice(0, 20000));
}

// ── The note a chat gets ──────────────────────────────────────────────────
const KIND_WORDS = { shell: 'background shell', agent: 'background agent', workflow: 'workflow', monitor: 'monitor', task: 'background task' };
function noteText(entry, { at = Date.now(), lost = [] } = {}) {
	const d = new Date(at);
	const when = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
	const tasks = (entry.tasks || []).map((t) => `${KIND_WORDS[t.kind] || 'background task'} "${t.label}"`);
	const parts = [`Automatic note from Agent View, the VS Code extension: the VS Code window was reloaded at ${when} and this chat was started again.`];
	if (entry.why === 'waits') parts.push('Your turn was over, and no work of yours was lost.');
	else {
		parts.push(entry.why === 'background'
			? 'Your turn was over, but background work of this chat still ran, and the reload stopped it.'
			: 'The reload came in the middle of your turn. It stopped every tool call, background agent, background shell and monitor of this chat.');
		if (tasks.length) parts.push(`Stopped background work: ${tasks.join(', ')}.`);
		parts.push('Before you repeat a step, check how far it got: a command that was cut off can have done all or part of its work. A deploy, a push, a commit, an e-mail or a message must not go out twice.');
		parts.push('Start background work again only where it is still needed. If you had loaded a skill for this work, load it again first.');
	}
	parts.push('Other chats of this window have new addresses too: write to them by name (ListAgents shows the names), never to an old "uds:" address. It can take a minute until all of them are back.');
	if ((entry.waitsFor || []).length) {
		parts.push(`You had asked to be told when ${entry.waitsFor.map((n) => `"${n}"`).join(' and ')} ${entry.waitsFor.length > 1 ? 'are' : 'is'} idle. That request ended with the reload, while the work there goes on. Ask again now: SendMessage with notify_when_idle true and no message, once for each chat.`);
	}
	if (lost.length) parts.push(`Then go on where your work stopped, and with what the message${lost.length > 1 ? 's' : ''} below ask${lost.length > 1 ? '' : 's'}.`);
	else if (entry.why === 'turn') parts.push('Then do what is missing and carry your work to its end, as if the reload had not happened.');
	else if (entry.why === 'background') parts.push('Then do what is missing and carry the work to its end. If nothing is left to do, say so in one sentence.');
	else parts.push('Do nothing else, and end your turn with one sentence.');
	let text = parts.join(' ');
	if (lost.length) text += `\n\nThe reload also dropped ${lost.length > 1 ? 'messages' : 'a message'} that you have not read yet. Word for word:\n\n${lost.join('\n\n')}`;
	return text;
}

const notesDirIn = (claudeDir) => path.join(claudeDir, 'agent-view', 'reload-notes');
const NOTE_FILES = ['.json', '.taken', '.go', '.receipt'];
function writeAtomic(file, text) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, text);
	fs.renameSync(tmp, file);
}
// hold: the message waits until letGo() (the chats it names must be up first).
// until: a chat somebody opens later than that is not woken any more.
function writeNote(claudeDir, sid, { why, text, hold = false }) {
	if (!UUID_RE.test(sid)) throw new Error('not a session id');
	dropNote(claudeDir, sid);
	writeAtomic(path.join(notesDirIn(claudeDir), `${sid}.json`), JSON.stringify({ why, text, hold, at: Date.now(), until: Date.now() + MAX_GAP_MS }));
}
// Whether the chat has its note, or a start of it is about to take it.
function hasNote(claudeDir, sid) {
	return ['.json', '.taken', '.receipt'].some((ext) => fs.existsSync(path.join(notesDirIn(claudeDir), `${sid}${ext}`)));
}
function letGo(claudeDir, sid) {
	try { fs.writeFileSync(path.join(notesDirIn(claudeDir), `${sid}.go`), ''); } catch (_) { /* the hook stops waiting by itself */ }
}
// What the hook left: "continued" (Claude Code went on by itself), "sent",
// "failed: <why>", or null while nothing came.
function noteReceipt(claudeDir, sid) {
	try { return fs.readFileSync(path.join(notesDirIn(claudeDir), `${sid}.receipt`), 'utf8').trim() || null; } catch (_) { return null; }
}
function dropNote(claudeDir, sid) {
	for (const ext of NOTE_FILES) { try { fs.unlinkSync(path.join(notesDirIn(claudeDir), `${sid}${ext}`)); } catch (_) { /* not there */ } }
}
// What a window left that went in the middle of a run.
function sweepNotes(claudeDir, now = Date.now()) {
	let names = [];
	try { names = fs.readdirSync(notesDirIn(claudeDir)); } catch (_) { /* no notes yet */ }
	for (const name of names) {
		const file = path.join(notesDirIn(claudeDir), name);
		try { if (now - fs.statSync(file).mtimeMs > 60 * 60 * 1000) fs.unlinkSync(file); } catch (_) { /* gone */ }
	}
}

// ── The run ───────────────────────────────────────────────────────────────
// deps:
//   file        where the list of working chats stands (the window's storage)
//   claudeDir   ~/.claude
//   log(text)
//   enabled()   the setting
//   chats()     async: { chats, elsewhere } for pickWorking
//   turnOf(lines)  what the end of a transcript says: { awake, lastReplyAt,
//               lastUserAt, asks, stopped, tasks }; awake is null when it does
//               not tell, asks: a question to the user is open
//   hookReady() installs the SessionStart hook; throws when it cannot
//   closed(sid, name, file)  whether somebody just closed the chat's tab
//   heldElsewhere(sid)  whether a process outside VS Code runs the chat now
//   up(sid, at)  the record { pid, startedAt } of the chat's process, started
//               after that time, or null
//   busy(sid)   true while the chat works or waits for its user
//   start({ model, effort }, fn)  runs fn while a Claude process that starts
//               gets this model and effort
//   leave()     the window goes: takes the values of a start on its way back
//   inFront(name)  is the chat's tab the one in front of its editor group?
//               null while the window's tabs are not there yet
//   show(sid, name)  brings the chat's tab to the front
//   screen()    the tabs in front of each editor group, to bring back later
//   backTo(screen)
//   progress(title, fn)  runs fn(report) with a progress line
//   started(sid, { model, effort, pid })
//   failed(names)
class ReloadResume {
	constructor(deps) {
		this.d = deps;
		this.pending = new Map();
		this.prior = new Map();
		this.last = {};
		// The tabs that were in front before this run showed others. A reload in
		// the middle of the run hands them to the next one.
		this.screen = null;
		this.running = null;
		// The window goes. Its extension host lives on for a second or two
		// beside the one of the next window: from here on it changes nothing.
		this.gone = false;
		this.hooked = false;
		// When the window before this one went.
		this.wentAt = 0;
		this.t = { frontMs: 25000, chatMs: 15000, lateMs: 20000, confirmMs: 100000, pollMs: 250, ...(deps.times || {}) };
	}

	async _pick() {
		const { chats, elsewhere } = await this.d.chats();
		return { chats, picked: pickWorking(chats, { elsewhere, prior: this.prior }) };
	}

	// pending: chats of the last reload that are not up again yet. They stay in
	// the file, so a second reload in between does not lose them.
	_write(picked) {
		this.last = picked;
		const all = { ...Object.fromEntries(this.pending), ...picked };
		if (!Object.keys(all).length || !this.d.enabled()) {
			try { fs.unlinkSync(this.d.file); } catch (_) { /* not there */ }
			return;
		}
		try { writeAtomic(this.d.file, JSON.stringify({ v: FILE_VERSION, at: Date.now(), screen: this.screen, chats: all })); } catch (err) { this.d.log(`reload: could not write the list of working chats: ${err.message}`); }
	}

	// The hook stands before the first reload needs it: Claude Code can start
	// the chat in front before Agent View is up in the next window.
	_hook() {
		if (this.hooked) return;
		this.hooked = true;
		try { this.d.hookReady(); } catch (err) { this.d.log(`reload: the hook that gives chats their note is not there: ${err.message}`); }
	}

	async save() {
		const picked = this.d.enabled() ? (await this._pick()).picked : {};
		if (this.gone) return;
		if (Object.keys(picked).length) this._hook();
		this._write(picked);
	}

	// The window goes. Its Claude processes may be on their way out already, so
	// a chat that worked a moment ago and has no process left still counts.
	async flush() {
		this.gone = true;
		await Promise.all([this._last(), Promise.resolve().then(() => this.d.leave()).catch((err) => this.d.log(`reload: ${err.message}`))]);
	}

	async _last() {
		if (!this.d.enabled()) return;
		const before = this.last;
		const { chats, picked } = await this._pick();
		const still = new Map(chats.map((c) => [c.sid, c]));
		for (const [sid, e] of Object.entries(before)) {
			if (picked[sid]) continue;
			const c = still.get(sid);
			if (c ? e.why !== 'turn' || c.state !== 'idle' || !c.awake : this.d.closed(sid, e.name, e.file)) continue;
			// The list is a few seconds old: the turn can have ended since.
			const lines = !c && e.file ? tailLines(e.file) : null;
			if (!lines || !this._over(sid, e, this._turn(lines))) picked[sid] = e;
		}
		const at = Date.now();
		for (const [sid, e] of Object.entries(picked)) if (e.why !== 'asked' && e.tries < MAX_TRIES) this._note(sid, e, at, e.file && tailLines(e.file));
		this._write(picked);
		const list = Object.values(picked);
		this.d.log(`reload: ${list.length ? `the window goes while these chats work: ${list.map((e) => `"${e.name}" (${e.why})`).join(', ')}` : 'the window goes, no chat works'}`);
	}

	// Leaves the note of a chat. -> how many messages it had not read
	_note(sid, e, at, lines) {
		const lost = lostMessages(lines, (e.startedAt || 0) - 1000, at + 15000);
		try {
			writeNote(this.d.claudeDir, sid, { why: e.why, hold: e.why === 'waits', text: noteText(e, { at, lost }) });
			e.noted = true;
		} catch (err) { e.noted = false; this.d.log(`reload: no note for "${e.name}": ${err.message}`); }
		return lost.length;
	}

	// What the end of a transcript says. before: only the records up to then.
	// Claude Code closes a turn it does not continue with an answer of its own,
	// "No response requested.": that turn is still unfinished.
	_turn(lines, before = Infinity) {
		return this.d.turnOf(lines.filter((l) => {
			if (l.includes('"<synthetic>"') && l.includes('No response requested.')) return false;
			if (before === Infinity) return true;
			const at = /"timestamp":"([^"]+)"/.exec(l);
			return !at || Date.parse(at[1]) < before;
		}));
	}

	// Why a chat of the list does not go on, or null. Changes e.why where the
	// transcript knows better: after a crash the list is up to ten seconds old.
	_over(sid, e, turn) {
		if (this.d.heldElsewhere(sid)) return 'runs outside VS Code now';
		if (e.why === 'asked') return null;
		// The note of the last start reached it, and this reload came before that
		// start was over: it is in the middle of that turn, or done.
		const got = e.noted ? noteReceipt(this.d.claudeDir, sid) : null;
		if (got === 'sent' || got === 'continued') {
			if (turn.awake === false) return 'had finished';
			e.why = 'turn';
		}
		if (turn.stopped) return 'was stopped';
		if (turn.awake && turn.asks) return 'waits for an answer';
		if (e.why === 'turn' && turn.awake === false) {
			const tasks = awaited((turn.tasks || []).filter((t) => t.startedAt >= (e.startedAt || 0)), turn.lastUserAt, e.at);
			if (!tasks.length) return 'had finished its turn';
			e.why = 'background';
			e.tasks = taskNames(tasks);
			return null;
		}
		if (e.why === 'background' && turn.awake === false && turn.lastReplyAt > e.at) return 'had finished';
		return null;
	}

	// At the start of the window: takes the list, keeps the chats whose work is
	// unfinished and leaves their notes. Synchronous. -> how many chats go on
	claim(now = Date.now()) {
		let snap = null;
		try { snap = JSON.parse(fs.readFileSync(this.d.file, 'utf8')); } catch (_) { /* none */ }
		try { fs.unlinkSync(this.d.file); } catch (_) { /* none */ }
		if (!snap || snap.v !== FILE_VERSION || !snap.chats || typeof snap.chats !== 'object') return 0;
		sweepNotes(this.d.claudeDir, now);
		const wentAt = Number(snap.at) || 0;
		const tooLate = now - wentAt > MAX_GAP_MS;
		if (tooLate) this.d.log('reload: the window was gone for too long, so no chat goes on by itself');
		if (tooLate || !this.d.enabled()) {
			for (const sid of Object.keys(snap.chats)) if (UUID_RE.test(sid)) dropNote(this.d.claudeDir, sid);
			return 0;
		}
		this.wentAt = wentAt;
		const tooOften = [];
		this.screen = Array.isArray(snap.screen) ? snap.screen : null;
		for (const [sid, was] of Object.entries(snap.chats)) {
			if (!UUID_RE.test(sid) || !was || typeof was !== 'object') continue;
			const e = { ...was };
			const up = this.d.up(sid, wentAt);
			const lines = e.file ? tailLines(e.file) : null;
			const over = lines ? this._over(sid, e, this._turn(lines, up ? up.startedAt : Infinity)) : 'has no readable transcript';
			if (over) { this.d.log(`reload: "${e.name}" ${over}`); dropNote(this.d.claudeDir, sid); continue; }
			// Claude Code was faster and has the chat up. Its start takes the note
			// that flush() left, or there was none to take.
			if (up) {
				this.d.log(`reload: "${e.name}" was up before Agent View`);
				this.pending.set(sid, { ...e, noted: hasNote(this.d.claudeDir, sid) });
				this.prior.set(sid, { tries: (e.tries || 0) + 1, lastReplyAt: e.lastReplyAt || 0 });
				continue;
			}
			// A chat that only gave a task gets its process back, and with it its
			// address. It has nothing to do, so it gets no note and no try counts.
			if (e.why === 'asked') { this.pending.set(sid, { ...e, lost: 0, noted: false }); continue; }
			e.tries = (e.tries || 0) + 1;
			this.prior.set(sid, { tries: e.tries, lastReplyAt: e.lastReplyAt || 0 });
			if (e.tries > MAX_TRIES) { tooOften.push(e.name); dropNote(this.d.claudeDir, sid); continue; }
			e.lost = this._note(sid, e, wentAt, lines);
			this.pending.set(sid, e);
		}
		if (this.pending.size) {
			this._write({});
			this._hook();
			this.d.log(`reload: going on: ${[...this.pending.values()].map((e) => `"${e.name}" (${e.why}${e.lost ? `, ${e.lost} unread` : ''}, ${e.model || 'default model'}, ${e.effort || 'default effort'})`).join(', ')}`);
		}
		if (tooOften.length) this.d.failed(tooOften);
		return this.pending.size;
	}

	// Stops a run whose window goes: the next window has the list and the notes.
	_here() { return this.gone ? new Promise(() => {}) : null; }

	_up(sid) { return this.d.up(sid, this.wentAt); }

	async _show(e) {
		await this._here();
		try { await this.d.show(e.sid, e.name); } catch (err) { this.d.log(`reload: the tab of "${e.name}" did not open: ${err && err.message ? err.message : err}`); }
	}

	// -> the sids that are not up after ms
	async _untilUp(sids, ms) {
		const until = Date.now() + ms;
		for (;;) {
			await this._here();
			const missing = sids.filter((sid) => !this._up(sid));
			if (!missing.length || Date.now() > until) return missing;
			await sleep(this.t.pollMs);
		}
	}

	// Starts every claimed chat again. ready: resolves when the window's tabs
	// are there.
	run(ready = Promise.resolve()) {
		if (!this.running) this.running = this._run(ready);
		return this.running;
	}

	async _run(ready) {
		if (!this.pending.size) return;
		const entries = [...this.pending].map(([sid, e]) => ({ sid, ...e }));
		const failed = (err) => this.d.log(`reload: ${err && err.stack ? err.stack : err}`);
		await this._start(entries, ready).catch(failed);
		if (this.screen) await Promise.resolve(this.d.backTo(this.screen)).catch(failed);
		this.screen = null;
		for (const e of entries) if (e.noted) letGo(this.d.claudeDir, e.sid);
		await this._confirm(entries);
	}

	async _start(entries, ready) {
		const { d, t } = this;
		const values = (e) => ({ model: e.model, effort: e.effort });
		const tellStarted = (list) => {
			for (const e of list) {
				const rec = this._up(e.sid);
				if (rec) d.started(e.sid, { ...values(e), pid: rec.pid });
			}
		};
		// VS Code shows the tab in front by itself, and Claude Code starts its
		// chat: only the start values have to stand ready. They stand once, so
		// of several editor groups the first chat's values count.
		const front = entries.filter((e) => { const f = d.inFront(e.name); return !this._up(e.sid) && (f === null ? e.front : f); });
		if (front.length) {
			await d.start(values(front[0]), () => this._untilUp(front.map((e) => e.sid), t.frontMs));
			tellStarted(front);
		}
		await ready;
		const hidden = entries.filter((e) => !this._up(e.sid));
		if (hidden.length) {
			// Chats that work first, then those that wait for them; chats with the
			// same model and effort start together.
			const groups = new Map();
			for (const e of hidden) {
				const later = e.why === 'waits' || e.why === 'asked';
				const key = JSON.stringify([later, e.model, e.effort]);
				if (!groups.has(key)) groups.set(key, { later, list: [] });
				groups.get(key).list.push(e);
			}
			const order = [...groups.values()].sort((a, b) => a.later - b.later).map((g) => g.list);
			let n = 0;
			const title = `Agent View: starting ${hidden.length === 1 ? 'a chat' : `${hidden.length} chats`} again after the reload`;
			if (!this.screen) this.screen = d.screen();
			await d.progress(title, async (report) => {
				for (const list of order) {
					await d.start(values(list[0]), async () => {
						for (const e of list) { n++; report(`${e.name} (${n} of ${hidden.length})`); await this._show(e); }
						let missing = await this._untilUp(list.map((e) => e.sid), t.chatMs);
						for (const e of list) if (missing.includes(e.sid)) await this._show(e);
						if (missing.length) missing = await this._untilUp(missing, t.lateMs);
						for (const e of list) if (missing.includes(e.sid)) d.log(`reload: "${e.name}" did not start`);
					});
					tellStarted(list);
				}
			});
		}
		await this._here();
	}

	// Every chat with a note must be at work or have its message.
	async _confirm(entries) {
		const { d, t } = this;
		const until = Date.now() + t.confirmMs;
		const how = new Map();
		const worked = new Set();
		let open = entries;
		for (;;) {
			await this._here();
			open = open.filter((e) => {
				const got = e.noted ? noteReceipt(d.claudeDir, e.sid) : this._up(e.sid) ? 'started' : null;
				if (!got) {
					if (this._up(e.sid) && d.busy(e.sid)) worked.add(e.sid);
					return true;
				}
				how.set(e.sid, got);
				this.pending.delete(e.sid);
				return false;
			});
			if (!open.length || Date.now() > until) break;
			await sleep(t.pollMs * 2);
		}
		// No word from the hook (no node, for example): a chat that was seen at
		// work since then is fine.
		for (const e of open) how.set(e.sid, worked.has(e.sid) ? 'continued' : 'did not go on');
		for (const e of entries) { this.pending.delete(e.sid); dropNote(d.claudeDir, e.sid); }
		d.log(`reload: ${entries.map((e) => `"${e.name}": ${how.get(e.sid)}`).join(', ')}`);
		const bad = entries.filter((e) => !['sent', 'continued', 'started'].includes(how.get(e.sid)));
		if (bad.length) d.failed(bad.map((e) => e.name));
	}
}

module.exports = {
	ReloadResume, pickWorking, tailLines, lostMessages, noteText, writeNote, noteReceipt, dropNote, letGo, notesDirIn,
	MAX_GAP_MS, MAX_TRIES, SHELL_FRESH_MS,
};
