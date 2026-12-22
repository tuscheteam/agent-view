const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// Antigravity conversations and quota, the vscode-free half.
//
// Antigravity runs a local language server hub whose connection details sit in
// ~/.gemini/antigravity/daemon/hub_<port>.json ({ pid, httpPort, csrfToken }).
// It serves Connect HTTP+JSON on 127.0.0.1:
//   - /product.v1.ConversationService/ListConversations — the interactive
//     conversation list with live runState (RUN_STATE_RUNNING / IDLE / CANCELLING)
//   - /product.v1.ConversationService/UpdateConversation — rename a conversation
//   - /exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary —
//     Gemini weekly and 5-hour quota buckets
//   - /exa.language_server_pb.LanguageServerService/GetUserStatus — signed-in
//     email and subscription tier
//
// Alongside the hub, Antigravity writes conversation_summaries.db (SQLite,
// opened read-only), annotations/<id>.pbtxt (title and last_user_view_time for
// unread detection), and brain/<id>/.system_generated/logs/transcript.jsonl
// (model, token usage and step timestamps). When the hub is not running, the
// chat list falls back to SQLite + annotations and quota falls back to
// `agy usage --json`.

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) { /* fallback path */ }

const HUB_TIMEOUT_MS = 2500;
// Creating a conversation or sending a message is a write: a busy hub gets
// longer before the call counts as failed.
const HUB_SEND_TIMEOUT_MS = 15000;
const QUOTA_TIMEOUT_MS = 5000;
const AGY_CLI_TIMEOUT_MS = 15000;
const LABELS_EVERY_MS = 3600000;
const LABELS_RETRY_MS = 60000;
const TRANSCRIPT_MAX_BYTES = 4 * 1024 * 1024;
const UNREAD_SLACK_MS = 2000;
const SUBAGENT_ACTIVE_MS = 120000;
// A live hub that misses a reply is busy, not gone. On 2026-12-09, with one
// or two chats running, ListConversations took 0.3 to 2.5 s against
// HUB_TIMEOUT_MS. A miss used to read every chat as idle (green or white)
// until a later file write woke the list again. Now the hub's last list
// stands in for up to HUB_MISS_HOLD_MS after its last answer. Past that the
// list comes from SQLite, whose run status counts while the hub is trusted
// (refresh()): it answered within HUB_TRUST_MS or its last call timed out.
const HUB_MISS_HOLD_MS = 60000;
const HUB_TRUST_MS = 10 * 60000;
// How long a chat that waits on its own background task (not_fully_idle)
// stays blue after its last sign of life (_waitsOnTask).
const TASK_QUIET_MS = 30 * 60000;

function antigravityDir() {
	return process.env.ANTIGRAVITY_HOME || path.join(os.homedir(), '.gemini', 'antigravity');
}

function agyExecutable() {
	const fromEnv = process.env.ANTIGRAVITY_CLI_EXE;
	if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
	const binary = process.platform === 'win32' ? 'agy.exe' : 'agy';
	const local = path.join(os.homedir(), '.gemini', 'bin', binary);
	if (fs.existsSync(local)) return local;
	return null;
}

function isPidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return !!(err && err.code === 'EPERM');
	}
}

// The newest live hub JSON in <dir>/daemon/. Dead hubs leave their files behind
// after a crash or restart, so each candidate's pid is checked before trusting it.
function findLiveHub(dir = antigravityDir(), pidAlive = isPidAlive) {
	const daemonDir = path.join(dir, 'daemon');
	let files = [];
	try {
		files = fs.readdirSync(daemonDir)
			.filter((n) => /^hub_\d+\.json$/i.test(n))
			.map((n) => {
				const full = path.join(daemonDir, n);
				try { return { full, mtimeMs: fs.statSync(full).mtimeMs }; } catch (_) { return null; }
			})
			.filter(Boolean)
			.sort((a, b) => b.mtimeMs - a.mtimeMs);
	} catch (_) { /* no daemon dir yet */ }

	for (const { full, mtimeMs } of files) {
		try {
			const j = JSON.parse(fs.readFileSync(full, 'utf8'));
			const pid = Number(j.pid);
			const httpPort = Number(j.httpPort);
			const token = typeof j.csrfToken === 'string' ? j.csrfToken : '';
			if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535) continue;
			if (!token || /[\r\n]/.test(token)) continue;
			if (!pidAlive(pid)) continue;
			// startedAt: the hub writes its file when it starts.
			return { pid, httpPort, csrfToken: token, lsVersion: j.lsVersion || null, host: '127.0.0.1', file: full, startedAt: mtimeMs };
		} catch (_) { /* corrupt or mid-write */ }
	}
	return null;
}

// Parse RFC 3339 or SQLite Go-format timestamps ("2026-12-03 07:32:59.0316628+00:00")
// into epoch milliseconds, or 0 when missing/invalid.
function parseTimestamp(value) {
	if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0;
	if (!value || typeof value !== 'string') return 0;
	// Normalize space separator and clamp sub-millisecond fractional digits to 3.
	const norm = value.trim()
		.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/, '$1T$2')
		.replace(/(\.\d{3})\d+/, '$1');
	const ms = Date.parse(norm);
	return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

// Parse a reset timestamp; epoch 0 (1970-01-01T00:00:00Z) means "no active window".
function parseResetTime(value) {
	const ms = parseTimestamp(value);
	return ms > 86400000 ? ms : null;
}

const HUB_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

// Connect HTTP+JSON POST against the local Antigravity hub. Never throws or rejects.
function hubPost(hub, rpcPath, body = {}, { timeoutMs = HUB_TIMEOUT_MS } = {}) {
	if (!hub || !Number.isInteger(hub.httpPort) || hub.httpPort < 1 || hub.httpPort > 65535) {
		return Promise.resolve({ ok: false, status: 0, error: 'no hub' });
	}
	return new Promise((resolve) => {
		const payload = JSON.stringify(body || {});
		let settled = false;
		let req = null;
		const finish = (result) => {
			if (settled) return;
			settled = true;
			clearTimeout(deadline);
			resolve(result);
		};
		const deadline = setTimeout(() => {
			try { if (req) req.destroy(); } catch (_) { /* gone */ }
			finish({ ok: false, status: 0, error: 'timeout' });
		}, timeoutMs);
		try {
			req = http.request({
				hostname: hub.host || '127.0.0.1',
				port: hub.httpPort,
				path: rpcPath,
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Connect-Protocol-Version': '1',
					'x-antigravity-csrf-token': String(hub.csrfToken || ''),
					'Content-Length': Buffer.byteLength(payload),
				},
			}, (res) => {
				let raw = '';
				let bytes = 0;
				res.setEncoding('utf8');
				res.on('data', (chunk) => {
					bytes += Buffer.byteLength(chunk);
					if (bytes > HUB_MAX_RESPONSE_BYTES) {
						try { req.destroy(); } catch (_) { /* gone */ }
						finish({ ok: false, status: 0, error: 'response too large' });
						return;
					}
					raw += chunk;
				});
				res.on('error', (err) => finish({ ok: false, status: 0, error: err && err.message ? err.message : String(err) }));
				res.on('end', () => {
					if (res.statusCode !== 200) {
						// A Connect error carries its reason as {code, message}.
						let why = '';
						try { const e = JSON.parse(raw); why = e && typeof e.message === 'string' ? e.message.slice(0, 300) : ''; } catch (_) { /* no JSON body */ }
						finish({ ok: false, status: res.statusCode, error: `HTTP ${res.statusCode}${why ? `: ${why}` : ''}` });
						return;
					}
					const ct = String(res.headers['content-type'] || '').toLowerCase();
					if (ct.includes('text/html') || raw.trimStart().startsWith('<')) {
						finish({ ok: false, status: 404, error: 'HTML fallback returned' });
						return;
					}
					try {
						finish({ ok: true, status: 200, data: JSON.parse(raw || '{}') });
					} catch (err) {
						finish({ ok: false, status: 200, error: `invalid JSON: ${err.message}` });
					}
				});
			});
			req.on('error', (err) => finish({ ok: false, status: 0, error: err && err.message ? err.message : String(err) }));
			req.write(payload);
			req.end();
		} catch (err) {
			finish({ ok: false, status: 0, error: err && err.message ? err.message : String(err) });
		}
	});
}

// Parse one annotations/<id>.pbtxt file.
function parseAnnotationText(text) {
	const out = { title: '', lastUserViewAt: 0, archived: false };
	if (!text || typeof text !== 'string') return out;
	const tm = /\btitle\s*:\s*"((?:\\.|[^"\\])*)"/.exec(text);
	if (tm) {
		try { out.title = JSON.parse(`"${tm[1]}"`).trim(); } catch (_) { out.title = tm[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim(); }
	}
	const vm = /last_user_view_time\s*:\s*\{([^}]*)\}/.exec(text);
	if (vm) {
		const sm = /\bseconds\s*:\s*(\d+)/.exec(vm[1]);
		const nm = /\bnanos\s*:\s*(\d+)/.exec(vm[1]);
		if (sm) out.lastUserViewAt = Number(sm[1]) * 1000 + Math.floor((nm ? Number(nm[1]) : 0) / 1e6);
	}
	if (/\barchived\s*:\s*true\b/.test(text)) out.archived = true;
	return out;
}

function readAnnotation(file, cache) {
	let stat;
	try { stat = fs.statSync(file); } catch (_) { return null; }
	const hit = cache && cache.get(file);
	if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.value;
	try {
		const value = parseAnnotationText(fs.readFileSync(file, 'utf8'));
		if (cache) cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
		return value;
	} catch (_) {
		return hit ? hit.value : null;
	}
}

function contextLimitForModel(model) {
	const m = String(model || '').toLowerCase();
	if (!m) return 1000000;
	if (/\[1m\]/.test(m)) return 1000000;
	if (/gemini/.test(m)) return 1000000;
	if (/claude|opus|sonnet|haiku/.test(m)) return 200000;
	return 1000000;
}

// Parse brain/<id>/.system_generated/logs/transcript.jsonl.
// Returns model, context tokens, total token breakdown, turns, and timestamps.
function parseTranscriptLines(text) {
	const res = {
		model: null,
		contextTokens: 0,
		contextLimit: 1000000,
		turns: 0,
		totals: { input: 0, output: 0, cacheRead: 0 },
		lastReplyAt: 0,
		lastUserAt: 0,
		lastTypedAt: 0,
		lastStepAt: 0,
		waitingQuestion: false,
	};
	if (!text) return res;
	let lastStep = null;
	for (const raw of text.split('\n')) {
		const line = raw.trim();
		if (!line) continue;
		let o;
		try { o = JSON.parse(line); } catch (_) { continue; }
		const at = parseTimestamp(o.created_at);
		if (at > res.lastStepAt) res.lastStepAt = at;
		lastStep = o;
		if (o.type === 'USER_INPUT') {
			if (at > res.lastUserAt) res.lastUserAt = at;
			if (o.source === 'USER_EXPLICIT' && at > res.lastTypedAt) res.lastTypedAt = at;
		} else if (o.type === 'PLANNER_RESPONSE') {
			res.turns++;
			if (o.model) res.model = String(o.model);
			const inp = Number(o.input_tokens) || 0;
			const cache = Number(o.cache_read_tokens) || 0;
			const out = Number(o.output_tokens) || 0;
			res.totals.input += inp;
			res.totals.cacheRead += cache;
			res.totals.output += out;
			if (inp + cache > 0) res.contextTokens = inp + cache;
			if (at > res.lastReplyAt) res.lastReplyAt = at;
		}
	}
	if (!res.lastTypedAt) res.lastTypedAt = res.lastUserAt;
	res.contextLimit = contextLimitForModel(res.model);
	if (lastStep) {
		const st = String(lastStep.status || '').toUpperCase();
		if (st === 'WAITING' || st === 'WAITING_FOR_USER') res.waitingQuestion = true;
	}
	return res;
}

function readBrainTranscript(file, cache) {
	let stat;
	try { stat = fs.statSync(file); } catch (_) { return null; }
	const hit = cache && cache.get(file);
	if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.value;
	let text = '';
	try {
		if (stat.size <= TRANSCRIPT_MAX_BYTES) {
			text = fs.readFileSync(file, 'utf8');
		} else {
			const fd = fs.openSync(file, 'r');
			try {
				const buf = Buffer.alloc(TRANSCRIPT_MAX_BYTES);
				fs.readSync(fd, buf, 0, TRANSCRIPT_MAX_BYTES, stat.size - TRANSCRIPT_MAX_BYTES);
				text = buf.toString('utf8');
			} finally { fs.closeSync(fd); }
			const nl = text.indexOf('\n');
			if (nl >= 0) text = text.slice(nl + 1);
		}
		const value = { ...parseTranscriptLines(text), mtimeMs: stat.mtimeMs };
		if (cache) cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
		return value;
	} catch (_) {
		return hit ? hit.value : null;
	}
}

function firstLineLabel(text) {
	if (!text) return '(untitled)';
	const flat = String(text).replace(/\s+/g, ' ').replace(/^[#>*\-\s]+/, '').trim();
	const stop = flat.search(/[.?!](\s|$)/);
	const line = stop > 20 ? flat.slice(0, stop + 1) : flat;
	return line.length > 72 ? `${line.slice(0, 71)}…` : line || '(untitled)';
}

function parseWorkspaceUris(raw) {
	if (!raw || typeof raw !== 'string') return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
	} catch (_) { return []; }
}

// Read conversation_summaries.db read-only. Returns { exists, rows } where rows
// is Map<id, row> or null on transient open/lock failure.
function readSummariesDb(dir = antigravityDir()) {
	const file = path.join(dir, 'conversation_summaries.db');
	const exists = fs.existsSync(file);
	if (!DatabaseSync || !exists) return { exists, rows: null };
	let db;
	try {
		try {
			db = new DatabaseSync(file, { readOnly: true, timeout: 150 });
		} catch (_) {
			db = new DatabaseSync(file, { readOnly: true });
		}
		const have = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map((c) => c.name));
		const wanted = ['conversation_id', 'title', 'preview', 'step_count', 'last_modified_time',
			'workspace_uris', 'status', 'project_id', 'agent_name', 'parent_conversation_id',
			'nesting_depth', 'not_fully_idle', 'killed', 'last_user_input_time', 'group_id'];
		const cols = wanted.filter((c) => have.has(c));
		if (!cols.includes('conversation_id')) return { exists, rows: null };
		const rows = db.prepare(`SELECT ${cols.join(', ')} FROM conversation_summaries`).all();
		const map = new Map();
		for (const row of rows) {
			if (!row.conversation_id) continue;
			map.set(row.conversation_id, row);
		}
		return { exists, rows: map };
	} catch (_) {
		return { exists, rows: null };
	} finally {
		if (db) { try { db.close(); } catch (_) { /* already gone */ } }
	}
}

// Antigravity's VS Code workspace state: which conversation the sidebar panel
// last showed (google.google-antigravity -> { lastConversationId }).
const ANTIGRAVITY_STATE_KEY = 'google.google-antigravity';
class AntigravityWorkspaceState {
	constructor() {
		this.workspaceFile = null;
		this.workspaceMtime = -1;
		this.activeConversationId = null;
	}

	configure(workspaceStorageDir) {
		this.workspaceFile = workspaceStorageDir ? path.join(workspaceStorageDir, 'state.vscdb') : null;
		this.workspaceMtime = -1;
	}

	refresh() {
		if (!DatabaseSync || !this.workspaceFile) return;
		const one = (f) => { try { return fs.statSync(f).mtimeMs; } catch (_) { return -1; } };
		const mtime = Math.max(one(this.workspaceFile), one(`${this.workspaceFile}-wal`));
		if (mtime === this.workspaceMtime) return;
		let db;
		try {
			db = new DatabaseSync(this.workspaceFile, { readOnly: true });
			const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(ANTIGRAVITY_STATE_KEY);
			this.workspaceMtime = mtime;
			if (row && row.value) {
				const parsed = JSON.parse(String(row.value));
				this.activeConversationId = typeof parsed.lastConversationId === 'string' && parsed.lastConversationId
					? parsed.lastConversationId : null;
			}
		} catch (_) { /* locked mid-write: keep last good read */ } finally {
			if (db) { try { db.close(); } catch (_) { /* already closed */ } }
		}
	}
}

class AntigravityIndex {
	constructor(options = {}) {
		this.dir = options.dir || null;
		this.findHub = options.findHub || ((d) => findLiveHub(d));
		this.post = options.post || hubPost;
		this.now = options.now || Date.now;
		this.log = options.log || null;
		this.byId = new Map();
		this.subagentsByParent = new Map();
		this.hub = null;
		this.source = 'none';
		// Hub list calls in a row that failed, the last one's error, and when
		// the hub last answered.
		this.hubMisses = 0;
		this.hubError = null;
		this.hubGoodAt = 0;
		this._annCache = new Map();
		this._transcriptCache = new Map();
		this._watchRev = 0;
		// Model id -> its name in Antigravity's model menu, for the rows.
		this.modelLabels = {};
		this.onModelLabels = null;
		this._labelsDueAt = 0;
	}

	// "Gemini Carbon (High)" for gemini-4-carbon-high; an id the menu does not
	// list stays an id. A conversation can record "-tiered-" in an id whose
	// menu row lacks it (gemini-4-hydrogen-tiered-high, 2026-12-22).
	modelName(id) {
		if (!id) return null;
		return this.modelLabels[id] || this.modelLabels[String(id).replace('-tiered-', '-')] || String(id);
	}

	// Asks the hub for its model names once an hour, beside the render. Names
	// it no longer lists stay for the chats that ran on them.
	async refreshModelLabels() {
		if (this.now() < this._labelsDueAt) return;
		this._labelsDueAt = this.now() + LABELS_RETRY_MS;
		const configs = await this._modelConfigs();
		if (!configs) return;
		this._labelsDueAt = this.now() + LABELS_EVERY_MS;
		const next = { ...this.modelLabels };
		for (const c of configs) if (c.label) next[c.modelId] = String(c.label);
		if (JSON.stringify(next) === JSON.stringify(this.modelLabels)) return;
		this.modelLabels = next;
		if (this.onModelLabels) this.onModelLabels(next);
	}

	dataDir() {
		return this.dir || antigravityDir();
	}

	// Bumped by file watchers so in-place .pbtxt and WAL writes are never
	// dropped when the parent directory mtime stays unchanged on Windows.
	noteChange() {
		this._watchRev++;
	}

	// Fast mtime+size fingerprint so refreshIfChanged() can skip idle polls.
	stamp() {
		const dir = this.dataDir();
		const statSig = (p) => {
			try { const s = fs.statSync(p); return `${s.mtimeMs}:${s.size}`; } catch (_) { return '0:0'; }
		};
		const running = [...this.byId.values()].some((e) => e.runState === 'RUN_STATE_RUNNING' || e.runState === 'RUN_STATE_CANCELLING');
		return [
			statSig(path.join(dir, 'conversation_summaries.db')),
			statSig(path.join(dir, 'conversation_summaries.db-wal')),
			statSig(path.join(dir, 'annotations')),
			statSig(path.join(dir, 'daemon')),
			this._watchRev,
			running ? Math.floor(Date.now() / 2000) : 0,
		].join('|');
	}

	subagentsFor(conversationId, activeSince = Date.now() - SUBAGENT_ACTIVE_MS) {
		const all = this.subagentsByParent.get(conversationId) || [];
		return all.filter((sub) => sub.running || sub.lastActivity >= activeSince);
	}

	async refresh() {
		const dir = this.dataDir();
		const dbRead = readSummariesDb(dir);
		const dbRows = dbRead.rows || new Map();
		const hub = this.findHub(dir);
		this.hub = hub;
		if (hub) this.refreshModelLabels().catch(() => {});
		// Trust and the hold belong to one hub process: a restarted
		// Antigravity, or a hub file whose process id another program reused,
		// starts over.
		const hubKey = hub ? `${hub.file || ''}|${hub.pid || ''}|${hub.httpPort || ''}` : null;
		if (hubKey !== this.hubKey) {
			this.hubKey = hubKey;
			this.hubMisses = 0;
			this.hubGoodAt = 0;
			this.hubError = null;
			this._lastHubConvs = null;
		}

		let hubConvs = null;
		if (hub) {
			hubConvs = await this._listFromHub(hub);
		}
		const now = this.now();
		let replayedAt = 0;
		if (hubConvs) {
			if (this.hubMisses && this.log) this.log(`antigravity: hub answered again after ${this.hubMisses} missed list call(s)`);
			this.hubMisses = 0;
			this.hubGoodAt = now;
			this.hubError = null;
			this._lastHubConvs = hubConvs;
		} else if (hub) {
			this.hubMisses++;
			if (this.log && (this.hubMisses === 1 || this.hubMisses % 10 === 0)) this.log(`antigravity: hub list call failed (${this.hubError || 'no answer'}), ${this.hubMisses} in a row`);
			// Busy, not gone: up to HUB_MISS_HOLD_MS after its last answer, the
			// hub's last list stands in, rebuilt with fresh SQLite rows and
			// transcripts (_buildEntry prefers a SQLite row written since).
			if (this._lastHubConvs && now - this.hubGoodAt < HUB_MISS_HOLD_MS) {
				hubConvs = this._lastHubConvs;
				replayedAt = this.hubGoodAt;
			}
		}
		// SQLite's run status counts while the hub is trusted: it answered
		// within HUB_TRUST_MS, or its last call timed out (the port took the
		// connection and the hub is slow; a closed port refuses at once).
		// Without a trusted hub, a RUNNING row is left over from a run that
		// Antigravity's exit cut off.
		const hubTrusted = !!hub && (!!hubConvs || this.hubError === 'timeout' || (this.hubGoodAt > 0 && now - this.hubGoodAt < HUB_TRUST_MS));

		// If neither the hub nor SQLite could be read while conversation_summaries.db
		// exists (transient SQLITE_BUSY mid-checkpoint), keep the last good read
		// instead of dropping chats or subagents.
		if (!hubConvs && !dbRead.rows && dbRead.exists && this.byId.size) return;

		const next = new Map();
		const children = new Map();

		if (hubConvs) {
			this.source = 'hub';
			for (const c of hubConvs) {
				if (!c || !c.id) continue;
				const ann = c.annotations || {};
				if (ann.archived) continue;
				const db = dbRows.get(c.id) || null;
				const entry = this._buildEntry(dir, c.id, c, db, true, replayedAt);
				next.set(c.id, entry);
			}
		} else if (dbRead.rows && dbRead.rows.size) {
			this.source = 'sqlite';
			for (const [id, db] of dbRows) {
				if (db.parent_conversation_id) continue;
				// Headless CLI runs land under default-cli-project without a title or annotation.
				if (db.project_id === 'default-cli-project' && !db.title) continue;
				const annFile = path.join(dir, 'annotations', `${id}.pbtxt`);
				const pb = readAnnotation(annFile, this._annCache);
				if (pb && pb.archived) continue;
				if (!db.title && !pb) continue;
				const entry = this._buildEntry(dir, id, null, db, hubTrusted);
				next.set(id, entry);
			}
		} else {
			// Last resort: scan annotations/*.pbtxt when neither hub nor SQLite is readable.
			const annDir = path.join(dir, 'annotations');
			try {
				for (const name of fs.readdirSync(annDir)) {
					if (!name.endsWith('.pbtxt')) continue;
					const id = name.slice(0, -'.pbtxt'.length);
					const pb = readAnnotation(path.join(annDir, name), this._annCache);
					if (!pb || pb.archived) continue;
					next.set(id, this._buildEntry(dir, id, null, null, false));
				}
				this.source = next.size ? 'annotations' : 'none';
			} catch (_) {
				this.source = 'none';
			}
		}

		// Collect child/subagent rows from SQLite when their parent is known.
		// Only mark a subagent running while the hub is trusted (see above).
		if (dbRead.rows) {
			for (const [id, db] of dbRows) {
				const parentId = db.parent_conversation_id;
				if (!parentId || !next.has(parentId)) continue;
				const tr = readBrainTranscript(path.join(dir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), this._transcriptCache);
				const lastActivity = Math.max(parseTimestamp(db.last_modified_time), tr ? tr.lastStepAt : 0);
				const running = hubTrusted && !db.killed && (db.status === 'CASCADE_RUN_STATUS_RUNNING' || this._waitsOnTask(dir, id, db, tr));
				const sub = {
					id,
					name: db.agent_name || db.title || `agent ${id.slice(0, 8)}`,
					model: tr && tr.model ? tr.model : null,
					tokens: tr ? (tr.totals.input + tr.totals.cacheRead + tr.totals.output) : 0,
					turns: tr ? tr.turns : (Number(db.step_count) || 0),
					lastActivity,
					running,
				};
				const list = children.get(parentId) || [];
				list.push(sub);
				children.set(parentId, list);
			}
			for (const list of children.values()) list.sort((a, b) => b.lastActivity - a.lastActivity);
			this.subagentsByParent = children;
		} else if (!dbRead.exists) {
			this.subagentsByParent = children;
		}

		this.byId = next;
	}

	async _listFromHub(hub) {
		const all = [];
		let pageToken = '';
		for (let page = 0; page < 5; page++) {
			const req = { pageSize: 100, includeArchived: false };
			if (pageToken) req.pageToken = pageToken;
			const res = await this.post(hub, '/product.v1.ConversationService/ListConversations', req, { timeoutMs: HUB_TIMEOUT_MS });
			if (!res || !res.ok || !res.data || typeof res.data !== 'object') {
				this.hubError = (res && res.error) || 'no list in the answer';
				return page === 0 ? null : all;
			}
			// Proto3 omits empty repeated fields, so {} on HTTP 200 means zero conversations.
			const list = Array.isArray(res.data.conversations) ? res.data.conversations
				: res.data.conversations === undefined ? [] : null;
			if (!list) {
				this.hubError = 'no list in the answer';
				return page === 0 ? null : all;
			}
			for (const c of list) all.push(c);
			if (!res.data.nextPageToken) break;
			pageToken = res.data.nextPageToken;
		}
		return all;
	}

	// A chat that waits on its own background task is still working. On
	// 2026-12-09 the agent started a deploy as a background task, replied
	// "Ich deploye ...", and the run went idle with not_fully_idle = 1 until
	// the task's result woke it again; every real finish that day cleared
	// not_fully_idle together with the run. The flag counts only when the
	// running hub wrote the row (after its hub file appeared) and the chat,
	// its transcript or one of its task logs moved within TASK_QUIET_MS, so a
	// row left over from a crash or a task that went quiet for good (a dev
	// server) does not keep a chat blue.
	_waitsOnTask(dir, id, db, tr) {
		if (!db || Number(db.not_fully_idle) !== 1 || Number(db.killed) === 1) return false;
		const rowAt = parseTimestamp(db.last_modified_time);
		const hubSince = this.hub && this.hub.startedAt ? this.hub.startedAt : 0;
		if (hubSince && rowAt && rowAt < hubSince) return false;
		let newest = Math.max(rowAt, tr ? tr.lastStepAt : 0);
		const tasks = path.join(dir, 'brain', id, '.system_generated', 'tasks');
		try {
			for (const name of fs.readdirSync(tasks)) {
				try { newest = Math.max(newest, fs.statSync(path.join(tasks, name)).mtimeMs); } catch (_) { /* gone meanwhile */ }
			}
		} catch (_) { /* no task logs */ }
		return this.now() - newest < TASK_QUIET_MS;
	}

	_buildEntry(dir, id, hubConv, db, hubAlive, replayedAt = 0) {
		const annFile = path.join(dir, 'annotations', `${id}.pbtxt`);
		const pb = readAnnotation(annFile, this._annCache) || { title: '', lastUserViewAt: 0, archived: false };
		const trFile = path.join(dir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
		const tr = readBrainTranscript(trFile, this._transcriptCache);

		const hMeta = (hubConv && hubConv.metadata) || {};
		const hAnn = (hubConv && hubConv.annotations) || {};
		const hState = (hubConv && hubConv.state) || {};

		const summary = String(hState.summary || (db && db.preview) || '').trim();
		const title = String(hAnn.title || pb.title || (db && db.title) || '').trim() || firstLineLabel(summary);

		const createTime = parseTimestamp(hMeta.createTime);
		const hubUpdate = parseTimestamp(hState.updateTime);
		const dbUpdate = db ? parseTimestamp(db.last_modified_time) : 0;
		const trLast = tr ? tr.lastStepAt : 0;
		const lastActivity = Math.max(hubUpdate, dbUpdate, trLast, createTime);

		const dbUserAt = db ? parseTimestamp(db.last_user_input_time) : 0;
		const lastUserAt = Math.max(dbUserAt, tr ? tr.lastUserAt : 0);
		const lastTypedAt = Math.max(dbUserAt, tr ? tr.lastTypedAt : 0);
		// Prefer transcript reply timestamp so metadata edits (like renaming via
		// UpdateConversation, which bumps hub updateTime) never light up unread.
		const lastReplyAt = (tr && tr.lastReplyAt) || hubUpdate || dbUpdate;

		// A chat reads as running only while the hub is trusted (refresh()).
		// A replayed hub list (replayedAt) is as old as its answer; a SQLite
		// row written since knows better.
		const hubRun = replayedAt && dbUpdate > replayedAt ? null : hState.runState;
		const waitsOnTask = hubAlive && this._waitsOnTask(dir, id, db, tr);
		let runState = hubAlive
			? (hubRun || (db && db.status === 'CASCADE_RUN_STATUS_RUNNING' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE'))
			: 'RUN_STATE_IDLE';
		if (waitsOnTask && runState === 'RUN_STATE_IDLE') runState = 'RUN_STATE_RUNNING';
		const dbStatus = db ? String(db.status || '') : '';
		const waitingQuestion = hubAlive && (dbStatus === 'CASCADE_RUN_STATUS_WAITING_FOR_USER' || !!(tr && tr.waitingQuestion));

		return {
			id,
			title,
			// The title a person or an agent gave the chat (Antigravity's
			// annotation), never one made from its first message.
			givenTitle: String(hAnn.title || pb.title || '').trim(),
			summary,
			projectId: String(hMeta.projectId || (db && db.project_id) || ''),
			workspaceUris: parseWorkspaceUris(db && db.workspace_uris),
			createTime,
			lastActivity,
			lastReplyAt,
			lastUserAt,
			lastTypedAt,
			turnStartedAt: lastUserAt,
			lastUserViewAt: pb.lastUserViewAt || 0,
			runState,
			dbStatus,
			pinned: !!hAnn.pinned,
			archived: !!(hAnn.archived || pb.archived),
			stepCount: (db && Number(db.step_count)) || (tr ? tr.turns : 0),
			model: tr && tr.model ? tr.model : null,
			contextTokens: tr ? tr.contextTokens : 0,
			contextLimit: tr ? tr.contextLimit : 1000000,
			turns: tr ? tr.turns : 0,
			totals: tr ? tr.totals : { input: 0, output: 0, cacheRead: 0 },
			waitingQuestion,
			waitsOnTask,
		};
	}

	// A model id the hub knows (gemini-4-neon-high) and a first message start
	// the conversation at once; without a message it waits, like the + button.
	async createConversation({ projectId, title, model, prompt } = {}) {
		const hub = this.findHub(this.dataDir()) || this.hub;
		if (!hub) return null;
		const body = {};
		if (projectId && projectId !== 'outside-of-project' && projectId !== 'default-cli-project') body.projectId = projectId;
		if (title) body.title = String(title);
		if (model) body.model = String(model);
		if (prompt) body.prompt = [{ text: String(prompt) }];
		const res = await this.post(hub, '/product.v1.ConversationService/CreateConversation', body, { timeoutMs: HUB_SEND_TIMEOUT_MS });
		const conv = res && res.ok && res.data && res.data.conversation;
		if (!conv || !conv.id) return null;
		this.hub = hub;
		return String(conv.id);
	}

	// A message into a conversation, the way Antigravity's own input box
	// sends it: a conversation at work takes it when its turn ends. The hub
	// answers at once (about 20 ms on 2026-12-18), before the turn runs.
	// Returns null, or the reason it failed.
	async sendMessage(id, text) {
		if (!id || !text) return 'no conversation or no text';
		const hub = this.findHub(this.dataDir()) || this.hub;
		if (!hub) return 'Antigravity is not running';
		const res = await this.post(hub, '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage', {
			cascadeId: id,
			items: [{ text: String(text) }],
			deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE',
		}, { timeoutMs: HUB_SEND_TIMEOUT_MS });
		return res && res.ok ? null : `the Antigravity hub refused the message (${(res && res.error) || 'no answer'})`;
	}

	// A new conversation that carries the source's steps up to atStep, the
	// hub's own fork (ForkConversation, tried 2026-12-18): the fork keeps the
	// source's title and project and waits for a message. The hub refuses a
	// step that is a user message. Returns { id } or { error }.
	async forkConversation(sourceId, atStep) {
		if (!sourceId || !Number.isInteger(atStep) || atStep < 0) return { error: 'no conversation or no step to fork at' };
		const hub = this.findHub(this.dataDir()) || this.hub;
		if (!hub) return { error: 'Antigravity is not running' };
		const res = await this.post(hub, '/exa.language_server_pb.LanguageServerService/ForkConversation', {
			sourceCascadeId: String(sourceId),
			forkAtStepIndex: atStep,
		}, { timeoutMs: HUB_SEND_TIMEOUT_MS });
		const id = res && res.ok && res.data && (res.data.newCascadeId || res.data.newConversationId);
		if (!id) return { error: `the Antigravity hub did not fork the conversation (${(res && res.error) || 'no new conversation in its answer'})` };
		this.hub = hub;
		return { id: String(id) };
	}

	// The models the conversation picker offers: [{ id, label }], or null
	// when the hub does not answer.
	async models() {
		const configs = await this._modelConfigs();
		return configs && configs.filter((c) => !c.disabled).map((c) => ({ id: String(c.modelId), label: String(c.label || c.modelId) }));
	}

	async _modelConfigs() {
		const hub = this.findHub(this.dataDir()) || this.hub;
		if (!hub) return null;
		const res = await this.post(hub, '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData', {}, { timeoutMs: QUOTA_TIMEOUT_MS });
		if (!res || !res.ok) return null;
		return ((res.data && res.data.clientModelConfigs) || []).filter((c) => c && c.modelId);
	}

	async renameConversation(id, title) {
		if (!id || !title) return false;
		const hub = this.findHub(this.dataDir()) || this.hub;
		if (!hub) return false;
		const res = await this.post(hub, '/product.v1.ConversationService/UpdateConversation', {
			conversationId: id,
			annotations: { title },
		}, { timeoutMs: HUB_TIMEOUT_MS });
		return !!res.ok;
	}

	lookup(id) { return id ? this.byId.get(id) : undefined; }
}

// What an agent reads of a conversation: its last `last` answers (model steps
// with text; tool steps carry none), and whether the newest user message has
// its answer. A long transcript is read from its end only.
const REPLIES_TAIL_BYTES = 8 * 1024 * 1024;
function transcriptFileOf(id, dir = antigravityDir()) {
	return path.join(dir, 'brain', String(id), '.system_generated', 'logs', 'transcript.jsonl');
}
function readReplies(file, last = 1) {
	let text = '';
	try {
		const size = fs.statSync(file).size;
		const start = Math.max(0, size - REPLIES_TAIL_BYTES);
		const fd = fs.openSync(file, 'r');
		try {
			const buf = Buffer.alloc(size - start);
			fs.readSync(fd, buf, 0, buf.length, start);
			text = buf.toString('utf8');
		} finally { fs.closeSync(fd); }
		// A cut first line is not a step.
		if (start > 0) text = text.slice(text.indexOf('\n') + 1);
	} catch (_) {
		// No transcript yet: nothing was asked, so nothing waits for an answer.
		return { replies: [], lastUserAt: 0, lastReplyAt: 0, answered: true, found: false };
	}
	const replies = [];
	let lastUserStep = -1;
	let lastReplyStep = -1;
	let lastModelStep = -1;
	let lastUserAt = 0;
	let lastReplyAt = 0;
	let line = 0;
	for (const raw of text.split('\n')) {
		if (!raw.trim()) continue;
		let step;
		try { step = JSON.parse(raw); } catch (_) { continue; }
		line++;
		const at = parseTimestamp(step.created_at);
		if (step.source === 'MODEL') lastModelStep = line;
		if (step.type === 'USER_INPUT' && step.source === 'USER_EXPLICIT') {
			lastUserStep = line;
			lastUserAt = at || lastUserAt;
		} else if (step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE' && typeof step.content === 'string' && step.content.trim()) {
			lastReplyStep = line;
			lastReplyAt = at || lastReplyAt;
			replies.push({ at, model: step.model || null, text: step.content });
		}
	}
	const n = Math.max(0, Math.floor(Number(last) || 0));
	return {
		replies: n ? replies.slice(-n) : [],
		lastUserAt,
		lastReplyAt,
		// A turn that ended has a text answer as its last model step (40 real
		// transcripts, 2026-12-18); a progress note followed by tool steps is
		// not the answer.
		answered: lastUserStep === -1 || (lastReplyStep > lastUserStep && lastReplyStep === lastModelStep),
		found: true,
	};
}

// Badge state for an Antigravity conversation, aligned with Claude's DECORATION table:
//   question — waiting on user input (orange ?)
//   running  — agent is actively running (blue dot)
//   marked   — user clicked Mark as Unread (green dot)
//   unread   — new reply arrived after last_user_view_time (green dot)
//   idle     — resting state
function antigravityStateOf(entry, seen, isActiveInPanel = false) {
	if (!entry) return 'idle';
	if (entry.waitingQuestion) return 'question';
	if (entry.runState === 'RUN_STATE_RUNNING' || entry.runState === 'RUN_STATE_CANCELLING') return 'running';
	const markKey = `antigravity:${entry.id}`;
	const manual = seen && seen.marks && typeof seen.marks.get === 'function' ? seen.marks.get(markKey) : null;
	if (manual && !((entry.lastTypedAt || 0) > manual.at) && !((entry.lastUserViewAt || 0) > manual.at)) {
		return 'marked';
	}
	const seenAt = (seen && seen.map && typeof seen.map.get === 'function' ? seen.map.get(markKey) : 0) || 0;
	const viewedAt = Math.max(entry.lastUserViewAt || 0, seenAt);
	if (!isActiveInPanel && entry.lastReplyAt > 0 && viewedAt > 0 && entry.lastReplyAt > viewedAt + UNREAD_SLACK_MS) {
		return 'unread';
	}
	return 'idle';
}

// Format remainingFraction (0..1) into consumed percent (0..100).
// Rejects null, empty strings and booleans so missing fields never read as 100%.
function consumedPct(remainingFraction) {
	if (typeof remainingFraction === 'number') {
		if (!Number.isFinite(remainingFraction)) return null;
		return Math.max(0, Math.min(100, Math.round((1 - remainingFraction) * 100)));
	}
	if (typeof remainingFraction === 'string' && remainingFraction.trim() !== '') {
		const r = Number(remainingFraction);
		if (!Number.isFinite(r)) return null;
		return Math.max(0, Math.min(100, Math.round((1 - r) * 100)));
	}
	return null;
}

// Shape RetrieveUserQuotaSummary / `agy usage --json` groups into usage windows.
// Returns [[label, { pct, resetsAt }]] ordered ['5h', 'week'], or [].
function shapeQuotaGroups(groups, now = Date.now()) {
	if (!Array.isArray(groups) || !groups.length) return [];
	const gemini = groups.find((g) => /gemini/i.test(String(g && (g.displayName || g.name) || '')))
		|| groups.find((g) => Array.isArray(g && g.buckets) && g.buckets.some((b) => /^gemini-/i.test(String(b && (b.bucketId || b.id) || ''))));
	const buckets = (gemini && Array.isArray(gemini.buckets)) ? gemini.buckets : [];
	const windows = [];
	for (const b of buckets) {
		if (!b) continue;
		const resetRaw = b.resetTime !== undefined ? b.resetTime : b.reset_time;
		const resetsAt = parseResetTime(resetRaw);
		const rem = b.remainingFraction !== undefined ? b.remainingFraction : b.remaining_fraction;
		// Proto3 omits zero-valued floats: an exhausted bucket with an active
		// future resetTime arrives with remainingFraction omitted (0 remaining = 100% used).
		let pct = consumedPct(rem);
		if (pct === null && rem === undefined && resetsAt && resetsAt > now) pct = 100;
		if (pct === null) continue;
		const win = String(b.window || '').toLowerCase();
		const bid = String(b.bucketId || b.id || '').toLowerCase();
		const label = win === 'weekly' || bid.includes('weekly') ? 'week'
			: win === '5h' || bid.includes('5h') ? '5h'
				: win || b.displayName || b.name || 'limit';
		windows.push([label, { pct, resetsAt }]);
	}
	const order = ['5h', 'week'];
	windows.sort((a, b) => (order.indexOf(a[0]) + 1 || 99) - (order.indexOf(b[0]) + 1 || 99));
	return windows;
}

// Fallback quota read via `agy usage --json` when no live hub is reachable.
function readQuotaViaCli(exe, { timeoutMs = AGY_CLI_TIMEOUT_MS, spawnImpl } = {}) {
	return new Promise((resolve) => {
		let settled = false;
		let child = null;
		let timer = null;
		const finish = (val) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try { if (child) child.kill(); } catch (_) { /* gone */ }
			resolve(val);
		};
		try {
			child = (spawnImpl || spawn)(exe, ['usage', '--json'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
		} catch (err) {
			finish({ error: err && err.message ? err.message : String(err) });
			return;
		}
		let out = '';
		let errOut = '';
		timer = setTimeout(() => finish({ error: 'agy usage timed out' }), timeoutMs);
		child.stdout.on('data', (d) => { out += d; });
		if (child.stderr) child.stderr.on('data', (d) => { errOut += d; });
		child.on('error', (err) => finish({ error: err && err.message ? err.message : String(err) }));
		child.on('close', (code) => {
			try {
				const parsed = JSON.parse(String(out).trim());
				const groups = parsed && parsed.command && parsed.command.data && parsed.command.data.groups;
				const windows = shapeQuotaGroups(groups);
				if (!windows.length) {
					finish({ error: 'no Gemini quota buckets in agy output' });
					return;
				}
				finish({ windows });
			} catch (_) {
				finish({ error: String(errOut || out).trim().slice(0, 160) || `agy usage exited ${code}` });
			}
		});
	});
}

// Read Antigravity account info (email, plan) and Gemini quota windows.
// Returns { email, plan, windows, at } on success, { unavailable: true } when
// Antigravity is not installed/present, or { error } on transient failure.
async function readAntigravityUsage(options = {}) {
	const dir = options.dir || antigravityDir();
	const findHub = options.findHub || ((d) => findLiveHub(d));
	const post = options.post || hubPost;
	const hub = findHub(dir);

	if (hub) {
		const [quotaRes, userRes] = await Promise.all([
			post(hub, '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary', {}, { timeoutMs: QUOTA_TIMEOUT_MS }),
			post(hub, '/exa.language_server_pb.LanguageServerService/GetUserStatus', {}, { timeoutMs: QUOTA_TIMEOUT_MS }),
		]);
		const us = userRes.ok && userRes.data && userRes.data.userStatus ? userRes.data.userStatus : null;
		const email = us && typeof us.email === 'string' && us.email ? us.email : null;
		const plan = (us && us.userTier && us.userTier.name)
			|| (us && us.planStatus && us.planStatus.planInfo && us.planStatus.planInfo.planName)
			|| null;
		if (quotaRes.ok && quotaRes.data && quotaRes.data.response) {
			const windows = shapeQuotaGroups(quotaRes.data.response.groups);
			if (windows.length) return { email, plan, windows, at: Date.now() };
		}
		// Fallback to clientModelConfigs (5h quota) if RetrieveUserQuotaSummary failed.
		const configs = us && us.cascadeModelConfigData && Array.isArray(us.cascadeModelConfigData.clientModelConfigs)
			? us.cascadeModelConfigData.clientModelConfigs : [];
		const gem = configs.find((m) => m && /gemini/i.test(String(m.modelId || m.label || '')) && m.quotaInfo
			&& (Number.isFinite(m.quotaInfo.remainingFraction) || (m.quotaInfo.remainingFraction === undefined && parseResetTime(m.quotaInfo.resetTime) > Date.now())));
		if (gem) {
			const resetsAt = parseResetTime(gem.quotaInfo.resetTime);
			const pct = gem.quotaInfo.remainingFraction === undefined ? 100 : consumedPct(gem.quotaInfo.remainingFraction);
			if (pct !== null) {
				return {
					email,
					plan,
					windows: [['5h', { pct, resetsAt }]],
					at: Date.now(),
				};
			}
		}
		return { email, plan, error: quotaRes.error || 'could not read Antigravity quota' };
	}

	const exe = options.exe !== undefined ? options.exe : agyExecutable();
	if (!exe) {
		const exists = fs.existsSync(dir);
		return exists ? { error: 'Antigravity is not running' } : { unavailable: true };
	}
	const cli = await readQuotaViaCli(exe, options);
	if (cli.windows) return { email: null, plan: null, windows: cli.windows, at: Date.now() };
	return { error: cli.error || 'could not read Antigravity quota' };
}

module.exports = {
	antigravityDir,
	agyExecutable,
	isPidAlive,
	findLiveHub,
	parseTimestamp,
	parseResetTime,
	hubPost,
	parseAnnotationText,
	readAnnotation,
	contextLimitForModel,
	parseTranscriptLines,
	readBrainTranscript,
	firstLineLabel,
	readSummariesDb,
	AntigravityWorkspaceState,
	AntigravityIndex,
	transcriptFileOf,
	readReplies,
	antigravityStateOf,
	consumedPct,
	shapeQuotaGroups,
	readQuotaViaCli,
	readAntigravityUsage,
	ANTIGRAVITY_STATE_KEY,
	UNREAD_SLACK_MS,
	SUBAGENT_ACTIVE_MS,
};
