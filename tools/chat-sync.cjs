'use strict';
// Keeps the readable versions of all chats (read-chats.cjs) current and brings
// them to the other machines.
//
// On the PC Agent View starts `node chat-sync.cjs --run <claude dir>` when a
// transcript changed. The run makes what is new readable, sends it to each
// host that wants it ("chats": true in ~/.agent-view/config.json there), takes
// away there what is gone here, and fetches the readable versions of the chats
// that ran there. It talks over the connection that the remote chats share.
//
// On the host tools/remote-holder.js calls serve(). A chat that worked in a
// private folder, or whose text holds a key, is only named there with the
// reason; the same check runs once more on the text right before it goes.
//
// A run ends itself after half an hour and the next one goes on where it
// stopped. A chat that takes too long is held and the others go on
// (read-chats.cjs). A run that gives no sign at all is ended by a thread of its
// own, and one of an older version, or a forgotten one, by the next run. What of
// this happened stands in sync.log and in notices.json, from which each window
// takes it into its log (readableChats.js).
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { VERSION, rootIn, claudeDirOf, build, lock, everyChat, textForOthers, write, readJson, sumOf, sources, drop, guardOf } = require('./read-chats.cjs');
const { privateNames, FILE } = require('./chat-private.cjs');
const check = require('./chat-check.cjs');

const BIN = ['read-chats.cjs', 'chat-text.cjs', 'chat-check.cjs', 'chat-private.cjs', 'chat-sync.cjs'];
const BATCH = 2 * 1024 * 1024;
const ID = /^[\w-]{8,80}$/;
const PC = 'pc';
const RUN_MS = 30 * 60000;
// Longer than one chat may take.
const SILENT_MS = 10 * 60000;
const ALL_MS = 90 * 60000;

// Rules can change without a new VERSION: the version of the extension counts
// too. 2 and 0.16.42 make 2.000016042.
const RANK = VERSION + (() => { try { const [a, b, c] = require('../package.json').version.split('.').map(Number); return (a * 1e6 + b * 1e3 + c) / 1e9 || 0; } catch (_) { return 0; } })();
const binText = (dir = __dirname) => BIN.map((name) => ({ name, text: fs.readFileSync(path.join(dir, name), 'utf8') }));
const binSum = (bin) => sumOf(JSON.stringify(bin));
// The program beside the chats, where an agent finds it.
// -> false when a newer one is there: a window that was not reloaded since an
// update must not put the old one back.
function install(claudeDir, bin = binText()) {
	const dir = path.join(rootIn(claudeDir), 'bin');
	if (Number(readJson(path.join(dir, 'version.json'))) > RANK) return false;
	for (const f of bin) {
		if (!BIN.includes(f.name)) throw new Error('not a part of this program');
		let have = null;
		try { have = fs.readFileSync(path.join(dir, f.name), 'utf8'); } catch (_) { /* new */ }
		if (have !== f.text) write(path.join(dir, f.name), f.text);
	}
	if (Number(readJson(path.join(dir, 'version.json'))) !== RANK) write(path.join(dir, 'version.json'), String(RANK));
	return true;
}

// ── A folder with the chats of another machine ────────────────────────────
const fromDir = (claudeDir, machine) => {
	if (!/^[\w.@-]+$/.test(machine)) throw new Error('not the name of a machine');
	return path.join(rootIn(claudeDir), 'from', machine);
};
const indexOf = (dir) => (readJson(path.join(dir, 'index.json')) || {}).chats || [];
// What is really there, with the sum it came with.
function holds(dir) {
	const out = {};
	for (const c of indexOf(dir)) if (ID.test(c.id) && c.sum && fs.existsSync(path.join(dir, `${c.id}.md`))) out[c.id] = c.sum;
	return out;
}
function put(dir, { files = [], index = null, keep: stay = null }) {
	// What must not be here any more goes before anything new comes.
	if (stay) {
		const ids = new Set(stay);
		const list = indexOf(dir);
		clean(dir, ids);
		if (list.some((c) => c.sum && !ids.has(c.id))) write(path.join(dir, 'index.json'), JSON.stringify({ at: Date.now(), chats: list.filter((c) => !c.sum || ids.has(c.id)) }));
	}
	for (const f of files) {
		if (!ID.test(f.id)) throw new Error('not a chat id');
		write(path.join(dir, `${f.id}.md`), f.text);
		const older = path.join(dir, `${f.id}.older.md`);
		if (f.older) write(older, f.older); else try { fs.unlinkSync(older); } catch (_) { /* none */ }
	}
	if (!index) return;
	// The list names every chat: a file that is not on it goes.
	index = index.filter((c) => c && ID.test(c.id));
	clean(dir, new Set(index.filter((c) => !c.stays).map((c) => c.id)));
	write(path.join(dir, 'index.json'), JSON.stringify({ at: Date.now(), chats: index }));
}
function clean(dir, keep) {
	let names = [];
	try { names = fs.readdirSync(dir); } catch (_) { /* nothing yet */ }
	for (const n of names) {
		const m = /^([\w-]+)(?:\.older)?\.md$/.exec(n);
		if (/\.tmp$/.test(n) || (m && !keep.has(m[1]))) drop(path.join(dir, n));
	}
}
// What the others get to know about the chats of this machine.
const PUBLIC = ['id', 'kind', 'name', 'section', 'archived', 'from', 'at', 'chars', 'lines', 'sum', 'stays'];
const publicIndex = (index, known) => index.map((c) => {
	const out = Object.fromEntries(PUBLIC.map((k) => [k, c[k] === undefined ? null : c[k]]));
	// A name made of what a chat says is a part of it, and a chat that stays
	// keeps it too.
	if (c.stays && (c.made || c.auto)) out.name = `a chat without a name, ${new Date(c.from || c.at || 0).toISOString().slice(0, 10)}`;
	for (const k of ['name', 'section']) if (out[k]) out[k] = check.redact(String(out[k]), known).text;
	return out;
});
function textsFor(claudeDir, index, ids, known) {
	const files = [];
	const batch = { size: 0, rest: [] };
	const guard = guardOf(claudeDir);
	for (const id of ids) {
		const c = index.find((x) => x.id === id);
		if (!c || c.stays) continue;
		if (batch.size > BATCH) { batch.rest.push(id); continue; }
		const t = textForOthers(claudeDir, c, known, guard);
		if (t.stays) { c.stays = t.stays; c.sum = null; continue; }
		c.sum = t.sum;
		files.push({ id, text: t.text, older: t.older });
		batch.size += t.text.length + (t.older || '').length;
	}
	return { files, rest: batch.rest };
}

// ── The host's side (tools/remote-holder.js, "chats") ─────────────────────
function serve(q, claudeDir = claudeDirOf()) {
	const dir = fromDir(claudeDir, PC);
	if (q.step === 'state') return { have: holds(dir) };
	if (q.step === 'put') { put(dir, q); return {}; }
	const known = check.valuesOf(process.env);
	if (q.step === 'own') {
		const free = lock(claudeDir, 20000);
		if (!free) return { index: null };
		try { return { index: publicIndex(build(claudeDir, { known, judge: true, alive: free.alive }), known) }; } finally { free(); }
	}
	if (q.step === 'get') return textsFor(claudeDir, indexOf(rootIn(claudeDir)), (q.ids || []).filter((id) => ID.test(id)), known);
	throw new Error(`unknown step ${q.step}`);
}

// ── The PC's side ─────────────────────────────────────────────────────────
// host: has call(op, params, ms), as Host in remotePanel.js
async function syncHost(claudeDir, name, host, index, known, log, alive = () => {}) {
	const bin = binText();
	const s = await host.call('chats', { step: 'state', bin: binSum(bin) });
	if (!s.wanted) return false;
	if (s.binMissing) await host.call('chats', { step: 'bin', sum: binSum(bin), files: bin });
	const { have } = s.binMissing ? await host.call('chats', { step: 'state', bin: binSum(bin) }) : s;
	let todo = index.filter((c) => !c.stays && have[c.id] !== c.sum).map((c) => c.id);
	const send = todo.length;
	await host.call('chats', { step: 'put', keep: index.filter((c) => !c.stays).map((c) => c.id) }, 60000);
	while (todo.length) {
		alive();
		const { files, rest } = textsFor(claudeDir, index, todo, known);
		todo = rest;
		if (files.length) await host.call('chats', { step: 'put', files }, 300000);
	}
	// Last, so that a chat stands in the list once its text is there.
	await host.call('chats', { step: 'put', index: publicIndex(index, known) }, 60000);
	const { index: theirs } = await host.call('chats', { step: 'own' }, 300000);
	let got = 0;
	if (theirs) {
		const dir = fromDir(claudeDir, name.replace(/[^\w.@-]/g, '_'));
		const here = holds(dir);
		let want = theirs.filter((c) => !c.stays && here[c.id] !== c.sum).map((c) => c.id);
		while (want.length) {
			const r = await host.call('chats', { step: 'get', ids: want }, 300000);
			put(dir, r);
			got += r.files.length;
			if (r.rest.length >= want.length) break;
			want = r.rest;
		}
		put(dir, { index: theirs });
	}
	log(`${name}: ${send} sent, ${got} fetched`);
	return true;
}

// The command line of a process, or '' when it is gone or cannot be seen.
function commandOf(pid) {
	try {
		if (process.platform === 'win32') return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { encoding: 'utf8', windowsHide: true, timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
		return execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
	} catch (_) { return ''; }
}
// Ends the run that holds the lock when it is one of an older version (its rules
// are out of date, and it may hang in what this version repaired) or one that
// goes on for longer than a run may. Only a process that is such a run for this
// folder is ended; a number can belong to another program by now.
function evict(claudeDir, log = () => {}, { now = Date.now(), rank = RANK, commandLine = commandOf } = {}) {
	const file = path.join(rootIn(claudeDir), 'lock');
	let text = '';
	try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return false; }
	const [pid, , theirs, since] = text.split(' ').map(Number);
	if (!pid || pid === process.pid) return false;
	const older = !(theirs >= rank);
	if (!older && !(since && now - since > RUN_MS + SILENT_MS)) return false;
	const cmd = commandLine(pid);
	const flat = (s) => s.replace(/[\\/]+/g, '/').toLowerCase();
	if (!/chat-sync\.cjs["']?\s+--run\s/.test(cmd) || !flat(cmd).includes(flat(claudeDir))) return false;
	try { process.kill(pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') { log(`the run ${pid} ${older ? 'of an older version' : 'goes on for too long and'} could not be ended: ${err.message}`, true); return false; } }
	for (let i = 0; i < 50; i++) {
		try { process.kill(pid, 0); } catch (err) { if (err.code === 'ESRCH') break; }
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
	}
	try { if (fs.readFileSync(file, 'utf8') === text) drop(file); } catch (_) { /* gone */ }
	log(`ended the run ${pid}${older ? ' of an older version' : ', which went on for too long'}; this one goes on in its place`, true);
	return true;
}

async function run(claudeDir, { hosts = null, log = () => {}, connect, runMs = RUN_MS, beat = () => {}, chatMs } = {}) {
	const root = rootIn(claudeDir);
	const mark = `${RANK} ${Date.now()}`;
	let free = lock(claudeDir, 0, 'lock', mark);
	if (!free && evict(claudeDir, log)) free = lock(claudeDir, 0, 'lock', mark);
	if (!free) return { busy: true };
	const until = Date.now() + runMs;
	const alive = () => {
		beat();
		free.alive();
		if (Date.now() > until) throw Object.assign(new Error(`the run ended itself after ${Math.round(runMs / 60000)} minutes; the next one goes on where it stopped`), { ended: true });
	};
	try {
		if (!install(claudeDir)) return { older: true };
		// A key of this PC counts wherever it stands: those of the environment, and
		// those that the settings of Claude Code give its chats.
		const settings = readJson(path.join(claudeDir, 'settings.json')) || {};
		const own = readJson(path.join(path.dirname(claudeDir), '.claude.json')) || {};
		const servers = [own, ...Object.values(own.projects || {})].flatMap((x) => Object.values((x && x.mcpServers) || {}));
		const known = check.valuesOf(process.env, settings.env).concat(check.valuesOfServers(servers));
		const at = Date.now();
		const index = build(claudeDir, { known, judge: true, log, alive, ...(chatMs ? { chatMs } : {}) });
		const took = Date.now() - at;
		const { labels } = sources(claudeDir);
		// Nothing leaves before a workspace has said which folders are private.
		const names = privateNames(new Set(labels.folders)) ? hosts || labels.hosts : [];
		if (!names.length && labels.hosts.length) log(`nothing sent: no ${FILE} with "privateFolders" in ${[...new Set(labels.folders)].join(', ')}`);
		const failed = [];
		for (const name of names) {
			const host = connect(name);
			try { await syncHost(claudeDir, name, host, index, known, log, alive); } catch (err) { if (err.ended) throw err; failed.push(name); log(`${name}: ${err.message}`); } finally { host.close(); }
		}
		write(path.join(root, 'last-run.json'), JSON.stringify({ at, took, all: Date.now() - at, chats: index.length, failed }));
		return { chats: index.length, failed, index };
	} finally { free(); }
}

// What a window should say in its log: the last twenty, { at, text }.
const NOTICES = 'notices.json';
function tell(root, text) {
	const file = path.join(root, NOTICES);
	const had = readJson(file);
	write(file, JSON.stringify([...(Array.isArray(had) ? had : []), { at: Date.now(), text }].slice(-20)));
}
// A thread that ends this process when it gives no sign any more: code that
// never comes back cannot end itself. It counts its own rounds, so that a PC that
// slept is no silence.
function watch(claudeDir, logFile, { silentMs = SILENT_MS, everyMs = 10000 } = {}) {
	const { Worker } = require('worker_threads');
	const shared = new Int32Array(new SharedArrayBuffer(4));
	const file = path.join(rootIn(claudeDir), NOTICES);
	const w = new Worker(`
		const { workerData: d } = require('worker_threads');
		const fs = require('fs');
		let last = -1;
		let quiet = 0;
		setInterval(() => {
			const now = Atomics.load(d.shared, 0);
			quiet = now === last ? quiet + d.everyMs : 0;
			last = now;
			if (quiet < d.silentMs) return;
			const text = 'the run ' + process.pid + ' gave no sign for ' + Math.round(d.silentMs / 60000) + ' minutes and was ended; the next one starts by itself';
			try { fs.appendFileSync(d.logFile, new Date().toISOString() + ' ' + text + '\\n'); } catch (_) { /* a line of a log */ }
			try { let had = []; try { had = JSON.parse(fs.readFileSync(d.file, 'utf8')); } catch (_) { /* none */ } fs.writeFileSync(d.file, JSON.stringify([...had, { at: Date.now(), text }].slice(-20)), { mode: 0o600 }); } catch (_) { /* the log has it */ }
			process.kill(process.pid, 'SIGKILL');
		}, d.everyMs);
	`, { eval: true, workerData: { shared, silentMs, everyMs, logFile, file } });
	w.on('error', () => { /* the next run ends one that hangs */ });
	w.unref();
	return { beat: () => { Atomics.add(shared, 0, 1); }, stop: () => { w.terminate(); } };
}

if (require.main === module && process.argv[2] === '--run') {
	const claudeDir = process.argv[3] || claudeDirOf();
	const file = path.join(rootIn(claudeDir), 'sync.log');
	const root = rootIn(claudeDir);
	const log = (s, notice = false) => {
		try {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			try { if (fs.statSync(file).size > 256 * 1024) fs.renameSync(file, `${file}.1`); } catch (_) { /* none yet */ }
			fs.appendFileSync(file, `${new Date().toISOString()} ${s}\n`);
			if (notice) tell(root, s);
		} catch (_) { /* a line of a log */ }
	};
	const { beat, stop } = watch(claudeDir, file);
	const beats = setInterval(beat, 5000);
	setTimeout(() => { log('the run went on for too long and ended itself', true); process.exit(1); }, ALL_MS).unref();
	// Whatever else runs on this PC goes first.
	try { require('os').setPriority(10); } catch (_) { /* as it is */ }
	const { Host } = require('../remotePanel.js');
	const { helperName } = require('./remote-link.js');
	const connect = (name) => new Host(name, { helper: helperName(), log, dir: path.join(claudeDir, 'agent-view', 'remote'), mode: 'bulk' });
	const { lookAtNext } = require('./chat-release.cjs');
	run(claudeDir, { connect, log, beat }).then(async (r) => {
		// Where the rules are not sure, a reader on this PC looks. What it releases
		// goes with one more run.
		const seen = r.index ? await lookAtNext(claudeDir, r.index) : null;
		if (seen) log(`reader: ${seen.id} ${seen.state}${seen.error ? ` (${seen.error})` : ''}`);
		if (seen && seen.state === 'released') await run(claudeDir, { connect, log, beat });
	}).catch((err) => log(err.ended ? err.message : err.stack, true)).finally(() => { clearInterval(beats); stop(); process.exit(0); });
}

module.exports = { evict, watch, tell, NOTICES, RANK, run, serve, syncHost, install, put, holds, publicIndex, BIN, binText, binSum, everyChat };
