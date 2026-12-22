// Chats that run on another machine, read through ssh.
//
// Long jobs started with `claude -p` on a server keep running when this
// machine is off, and their transcripts sit in ~/.claude/projects there. This
// module lists those transcripts, pulls the ones that changed, and parses them
// with the same reader the local chats use, so the panel shows one history
// whether a chat ran here or on a host.
//
// Everything is cached on disk: a render reads the cache and never waits on
// the network. A refresh asks each host for its index, fetches at most a few
// changed files per pass, and reports back so the panel can repaint.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { asOwner, placeOf, hostOf, sshEnv } = require('./tools/remote-ssh');

const SSH_TIMEOUT_MS = 20000;
const INDEX_EVERY_MS = 60000;
const MAX_FETCH_PER_PASS = 6;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
// How much of a bigger transcript is read: enough of its start for the title
// record, and enough of its end for the model of the last reply.
const HEAD_BYTES = 1024 * 1024;
const TAIL_BYTES = 1024 * 1024;
// A line of its own between the two ends; the reader skips what is not JSON.
const TAIL_MARK = '#tail';
// A transcript untouched for a month is history, not work in progress.
const WINDOW_DAYS = 30;

// A host is a name, not an option: anything that starts with a dash, or that
// carries a character ssh or a shell would read, is refused before it reaches
// argv. user@host and [ipv6]:port stay allowed.
function safeHost(host) {
	const text = String(host || '').trim();
	if (!text || text.startsWith('-')) return null;
	return /^[A-Za-z0-9._@%:\[\]-]+$/.test(text) ? text : null;
}

function sshArgs(place, command) {
	return [
		'-o', 'BatchMode=yes',
		'-o', 'ConnectTimeout=8',
		'-o', 'StrictHostKeyChecking=accept-new',
		'-o', 'Compression=yes',
		'--',
		hostOf(place),
		asOwner(place, command),
	];
}

function runSsh(host, command) {
	return new Promise((resolve) => {
		execFile('ssh', sshArgs(host, command), { timeout: SSH_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: sshEnv() }, (err, stdout) => {
			if (err) resolve(null);
			else resolve(String(stdout || ''));
		});
	});
}

// Says apart the list of transcripts and what the helper on the host
// (tools/remote-holder.js) notes about the chats that run there.
const RUNS_MARK = '## running';
// The list came from another user than the ssh login (~/.agent-view/user):
// the login's own chats are asked for as well.
const LOGIN_MARK = '## login too';
const TITLES_AT_ONCE = 40;
const TITLE_CHARS = 60;

// The name of a chat without a title record (a `claude -p` run has none): its
// first message, as Claude Code's own list shows it.
function titleFrom(text) {
	for (const line of String(text || '').split('\n')) {
		let rec;
		try { rec = JSON.parse(line); } catch (_) { continue; }
		if (!rec || rec.type !== 'user' || rec.isMeta || rec.isSidechain || !rec.message) continue;
		const c = rec.message.content;
		const said = typeof c === 'string' ? c : (Array.isArray(c) ? c.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n') : '');
		const first = said.split('\n').map((l) => l.replace(/^[#>*\s-]+/, '').trim()).find((l) => l && !l.startsWith('<'));
		if (first) return first.length > TITLE_CHARS ? `${first.slice(0, TITLE_CHARS - 1).trimEnd()}…` : first;
	}
	return null;
}
const titlesCommand = (rels) => `cd ~/.claude/projects 2>/dev/null && for f in ${rels.map(shellQuote).join(' ')}; do printf '%s %s\\n' '##' "$f"; head -c ${HEAD_BYTES} "$f" | grep -a -m 6 '"type":"user"'; done; true`;

// `find -printf` is GNU find, which every Linux host here has. The shell is
// quoted once for the remote side, so the node side never sees its quotes.
// "list" in ~/.agent-view/config.json narrows the folders (tools/remote-holder.js).
function indexCommand() {
	return `p=$(sed -n 's/.*"list" *: *"\\([^"]*\\)".*/\\1/p' ~/.agent-view/config.json 2>/dev/null | head -1); cd ~/.claude/projects 2>/dev/null && find . -mindepth 2 -maxdepth 2 -path "./\${p:-*}/*" -name '*.jsonl' -mtime -${WINDOW_DAYS} -printf '%T@|%s|%p\\n' 2>/dev/null | sort -rn | head -80; echo '${RUNS_MARK}'; for f in ~/.agent-view/run/*.json; do [ -f "$f" ] && kill -0 $(sed -n 's/.*"pid":\\([0-9]*\\),.*/\\1/p' "$f") 2>/dev/null && cat "$f" && echo; done; [ -n "$SUDO_USER" ] && echo '${LOGIN_MARK}'; true`;
}

class RemoteChats {
	constructor({ hosts, dir, readTranscript, log, onChange, run }) {
		this.hostsFn = hosts;
		this.dir = dir;
		this.readTranscript = readTranscript;
		this.log = log || (() => {});
		this.onChange = onChange || (() => {});
		// Injectable so a test can answer without ssh.
		this.run = run || runSsh;
		this.cache = new Map();   // `${host}:${path}` -> { mtime, size, entry }
		this.pending = false;
		this.lastIndexAt = 0;
		this.failures = new Map(); // host -> consecutive failures
		this.nextTryAt = new Map();
		this.runs = new Map(); // `${host}:${chat}` -> what its helper says it does
		this.load();
	}

	hosts() {
		const list = this.hostsFn();
		if (!Array.isArray(list)) return [];
		return list.map(safeHost).filter(Boolean);
	}

	// Rows for the panel, straight from the cache.
	entries() {
		const out = [];
		for (const rec of this.cache.values()) {
			if (!rec.entry || !rec.host) continue;
			// kind: the program the chat runs in. Claude Code is the only one so far.
			out.push({ ...rec.entry, title: rec.entry.title || rec.said || null, kind: 'claude', host: rec.host, ...(rec.login ? { login: true } : {}), sessionId: rec.sessionId, rel: rec.rel, lastActivity: rec.mtime, remote: true, run: this.runs.get(`${placeOf(rec.host, rec.login)}:${rec.sessionId}`) || null });
		}
		return out;
	}

	// Hosts that left the setting take their rows with them.
	prune() {
		const live = new Set(this.hosts());
		let changed = false;
		for (const [key, rec] of [...this.cache]) {
			if (live.has(rec.host)) continue;
			this.cache.delete(key);
			changed = true;
		}
		if (changed) this.onChange();
	}

	tick() {
		const now = Date.now();
		if (this.pending) return;
		if (now - this.lastIndexAt < INDEX_EVERY_MS) return;
		if (!this.hosts().length) return;
		this.lastIndexAt = now;
		this.refresh();
	}

	async refresh() {
		if (this.pending) return;
		this.pending = true;
		let changed = false;
		try {
			for (const host of this.hosts()) {
				const until = this.nextTryAt.get(host) || 0;
				if (until > Date.now()) continue;
				changed = (await this.refreshHost(host)) || changed;
			}
		} finally {
			this.pending = false;
			if (changed) this.onChange();
		}
	}

	async refreshHost(host) {
		const listing = await this.run(host, indexCommand());
		if (listing !== null) {
			const login = placeOf(host, true);
			// The day a host gets a user for its chats, those already read here are
			// the login's.
			for (const [key, rec] of listing.includes(LOGIN_MARK) ? [...this.cache] : []) {
				if (!key.startsWith(`${host}:`) || listing.includes(rec.rel)) continue;
				this.cache.delete(key);
				this.cache.set(`${login}:${rec.rel}`, { ...rec, login: true });
			}
			let changed = await this.refreshPlace(host, listing);
			const own = listing.includes(LOGIN_MARK) ? await this.run(login, indexCommand()) : '';
			if (own !== null && (own || [...this.cache.keys()].some((k) => k.startsWith(`${login}:`)))) changed = (await this.refreshPlace(login, own)) || changed;
			this.failures.set(host, 0);
			this.nextTryAt.delete(host);
			return changed;
		} else {
			const fails = (this.failures.get(host) || 0) + 1;
			this.failures.set(host, fails);
			// A host that is off or unreachable waits, then is tried again; a
			// quiet log line is all it gets.
			this.nextTryAt.set(host, Date.now() + Math.min(600000, 60000 * 2 ** (fails - 1)));
			this.log(`remote ${host}: unreachable (${fails} in a row), next try in ${Math.min(10, 2 ** (fails - 1))} min`);
			return false;
		}
	}

	// The chats of one user on a host.
	async refreshPlace(place, listing) {
		const host = hostOf(place);
		const login = place !== host;
		const files = [];
		let changed = false;
		const [listed, running = ''] = listing.split(`${RUNS_MARK}\n`);
		const before = JSON.stringify([...this.runs]);
		for (const key of [...this.runs.keys()]) if (key.startsWith(`${place}:`)) this.runs.delete(key);
		for (const line of running.split('\n')) {
			try { const r = JSON.parse(line); this.runs.set(`${place}:${r.current || r.sid}`, { status: r.status, waitingFor: r.waitingFor || null, at: r.at }); } catch (_) { /* being written */ }
		}
		if (JSON.stringify([...this.runs]) !== before) changed = true;
		for (const line of listed.split('\n')) {
			const [mtime, size, rel] = line.trim().split('|');
			const at = Number(mtime) * 1000;
			if (!rel || !Number.isFinite(at)) continue;
			files.push({ rel, mtime: at, size: Number(size) || 0, key: `${place}:${rel}` });
		}
		// Forget chats that fell out of the window, so a stale row cannot live
		// on after its host dropped it.
		const seen = new Set(files.map((f) => f.key));
		for (const key of [...this.cache.keys()]) {
			if (!key.startsWith(`${place}:`)) continue;
			if (seen.has(key)) continue;
			this.cache.delete(key);
			changed = true;
		}
		const todo = files
			.filter((f) => {
				const rec = this.cache.get(f.key);
				// `ends`: a big file cached before both ends were read knows only
				// the model of its first reply.
				return !rec || rec.mtime !== f.mtime || rec.size !== f.size || (rec.entry && rec.entry.partial && !rec.entry.ends);
			})
			.sort((a, b) => b.mtime - a.mtime)
			.slice(0, MAX_FETCH_PER_PASS);
		for (const file of todo) {
			// A long-running chat's transcript passes any sane cap. Its tail
			// is what changed, so of a big file only the two ends are read, to
			// learn its title and model; the hover text then shows the host
			// and age without token figures it cannot know.
			const headOnly = file.size > MAX_FILE_BYTES;
			// The listing names files relative to the projects folder, so the
			// fetch goes back there first instead of assuming a home directory.
			const read = headOnly
				? `{ head -c ${HEAD_BYTES} ${shellQuote(file.rel)}; echo; echo '${TAIL_MARK}'; tail -c ${TAIL_BYTES} ${shellQuote(file.rel)}; } 2>/dev/null`
				: `cat ${shellQuote(file.rel)} 2>/dev/null`;
			const text = await this.run(place, `cd ~/.claude/projects 2>/dev/null && ${read}`);
			const entry = text ? await this.parse(host, file, text) : null;
			if (entry && headOnly) {
				entry.partial = true;
				entry.ends = true;
				// No whole reply in the end that was read: the model is not known.
				const tail = text.split(`\n${TAIL_MARK}\n`).pop();
				if (!tail.split('\n').some((line) => line.endsWith('}') && line.startsWith('{') && line.includes('"type":"assistant"') && line.includes('"model":"'))) entry.model = null;
			}
			this.cache.set(file.key, { host, login, entry, rel: file.rel, mtime: file.mtime, size: file.size, sessionId: path.basename(file.rel, '.jsonl'), said: (this.cache.get(file.key) || {}).said });
			changed = true;
		}
		const unnamed = files.map((f) => this.cache.get(f.key)).filter((r) => r && r.entry && !r.entry.title && r.said === undefined).slice(0, TITLES_AT_ONCE);
		if (unnamed.length) {
			const text = await this.run(place, titlesCommand(unnamed.map((r) => r.rel)));
			for (const part of text === null ? [] : `\n${text}`.split('\n## ').slice(1)) {
				const at = part.indexOf('\n');
				const rec = unnamed.find((r) => r.rel === part.slice(0, at === -1 ? undefined : at));
				if (rec) { rec.said = titleFrom(at === -1 ? '' : part.slice(at + 1)); changed = true; }
			}
		}
		if (changed) this.save(place);
		return changed;
	}

	// The same reader the local list uses, on a copy in the cache folder: it
	// streams a file and knows every record shape already.
	async parse(host, file, text) {
		const dir = path.join(this.dir, host);
		const target = path.join(dir, `${process.pid}-${path.basename(file.rel)}`);
		try {
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(target, text);
		} catch (_) { return null; }
		try {
			const entry = await this.readTranscript(target);
			const cwd = new RegExp(String.raw`"cwd":"((?:[^"\\]|\\.)*)"`).exec(text.slice(0, 200000));
			if (cwd) {
				try { entry.cwd = JSON.parse(`"${cwd[1]}"`); } catch (_) { /* odd encoding */ }
			}
			return entry;
		} catch (_) {
			return null; // a half-written tail on the host
		} finally {
			try { fs.unlinkSync(target); } catch (_) { /* already gone */ }
		}
	}

	// The cache survives a reload: without it the panel starts empty and
	// fills six chats a minute.
	cacheFile(place) {
		return path.join(this.dir, hostOf(place), place === hostOf(place) ? 'index.json' : 'index-login.json');
	}

	load() {
		this.loaded = this.loaded || new Set();
		for (const host of this.hosts()) {
			if (this.loaded.has(host)) continue;
			this.loaded.add(host);
			for (const login of [false, true]) {
				const place = placeOf(host, login);
				let parsed;
				try { parsed = JSON.parse(fs.readFileSync(this.cacheFile(place), 'utf8')); } catch (_) { continue; }
				for (const [rel, rec] of Object.entries(parsed || {})) {
					if (!rec || !rec.mtime) continue;
					this.cache.set(`${place}:${rel}`, { host, login, entry: rec.entry || null, rel, mtime: rec.mtime, size: rec.size || 0, sessionId: rec.sessionId || path.basename(rel, '.jsonl'), said: rec.said });
				}
			}
		}
	}

	save(place) {
		const out = {};
		const prefix = `${place}:`;
		for (const [key, rec] of this.cache) {
			if (key.slice(0, prefix.length) !== prefix) continue;
			out[key.slice(prefix.length)] = { entry: rec.entry, mtime: rec.mtime, size: rec.size, sessionId: rec.sessionId, said: rec.said };
		}
		try {
			fs.mkdirSync(path.dirname(this.cacheFile(place)), { recursive: true });
			const tmp = `${this.cacheFile(place)}.${process.pid}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify(out));
			fs.renameSync(tmp, this.cacheFile(place));
		} catch (_) { /* the memory cache still serves this window */ }
	}
}

// One argument, quoted for the remote shell.
function shellQuote(text) {
	return `'${String(text).replace(/'/g, `'\\''`)}'`;
}

// Appending a custom-title record is how Claude Code renames a chat: its own
// resume picker reads the last one. One short line appended to the end of the
// transcript, so the host's list and this one agree.
function renameCommand(rel, name, sessionId) {
	const line = JSON.stringify({ type: 'custom-title', customTitle: String(name), sessionId: String(sessionId) });
	return `cd ~/.claude/projects 2>/dev/null && printf '%s\\n' ${shellQuote(line)} >> ${shellQuote(rel)}`;
}

module.exports = { RemoteChats, safeHost, indexCommand, shellQuote, renameCommand, titleFrom };
