'use strict';
// Stands in for the claude program in a chat that runs on another machine.
// The Claude panel starts it like a local claude and talks to it over stdin
// and stdout; it passes both on to tools/remote-holder.js through the ssh
// connection that tools/remote-link.js keeps, and connects again by itself
// after a drop.
//
// AV_REMOTE holds what remotePanel.js says about the chat:
//   { host, login, sid, holder, holderFile, dir, mirror }
//   holder      the name of the helper on the host, with a hash of its text
//   holderFile  this extension's copy, sent over when the host has none
//   dir         where this PC keeps the state of remote chats
//   mirror      where the panel looks for the transcript
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { spawn } = require('child_process');
const { Mirror, writeAtomic } = require('./remote-mirror');
const { sshArgs, sshEnv, installCommand, placeOf, whenOver, NOT_INSTALLED } = require('./remote-ssh');
const { dial } = require('./remote-link');

// Files and servers of this PC: the host has its own.
const DROP_WITH_VALUE = new Set(['--resume', '--session-id', '--plugin-dir', '--add-dir', '--debug-file', '--mcp-config']);
function argsForHost(raw) {
	const out = [];
	for (let i = 0; i < raw.length; i++) {
		if (DROP_WITH_VALUE.has(raw[i].split('=')[0])) {
			if (!raw[i].includes('=')) i++;
			continue;
		}
		out.push(raw[i]);
	}
	return out;
}
// How the panel wants to be talked to. No key, no address, no path.
const PASS_ENV = /^(CLAUDE_CODE_(ENTRYPOINT|EMIT_\w+|SDK_READS_\w+|HOST_(HONORS|READS|SHOWS)_\w+|ENABLE_SDK_FILE_CHECKPOINTING|ENABLE_TASKS|QUESTION_PREVIEW_FORMAT|DESKTOP_RESULT_FIRST|STARTUP_FAILURE_RESULTS)|CLAUDE_AGENT_SDK_VERSION)$/;
function envForHost(env) {
	const out = {};
	for (const k of Object.keys(env)) if (PASS_ENV.test(k)) out[k] = env[k];
	return out;
}

// The panel names an open file of the host the Windows way (\tmp\note.txt).
const OPEN_FILE = /(<ide_(?:opened_file|selection)>The user (?:opened the file|selected the lines \d+ to \d+ from) )(\\\\(?!\\)(?:(?! in the IDE|:\\n)[^"])*)/g;
const pathsForHost = (line) => (line.includes('<ide_') ? line.replace(OPEN_FILE, (_, before, file) => before + file.replace(/\\\\/g, '/')) : line);

// Claude Code can ask the program around it for a login token. The panel would
// answer with the one of this PC; a host has its own login.
function secretAsk(line) {
	if (!line.includes('"control_request"')) return null;
	let m = null;
	try { m = JSON.parse(line); } catch (_) { return null; }
	const what = m.type === 'control_request' && m.request && String(m.request.subtype);
	return what && /token|auth|secret|sign_in|credential/.test(what) ? m.request_id : null;
}

const LAST_MESSAGE_MS = 10 * 60000;
// How long the start of a chat waits for the window to read its history.
const READING_MS = 60000;

const cutOff = (sid, host) => ({
	type: 'result', subtype: 'error_during_execution', is_error: true, duration_ms: 0, duration_api_ms: 0, num_turns: 0, stop_reason: null,
	session_id: sid, uuid: randomUUID(), total_cost_usd: 0, usage: {}, modelUsage: {}, permission_denials: [],
	errors: [`This turn was cut off, because the chat's process on ${host} ended.`],
});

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

function run(chat) {
	const place = placeOf(chat.host, chat.login);
	const panel = randomUUID(); // the host counts the lines of each window apart
	const live = path.join(chat.dir, 'live', `${process.pid}.json`);
	const logFile = path.join(chat.dir, `${chat.sid}.log`);
	const startedAt = Date.now();
	let sid = chat.sid;
	let closed = false; // the tab is gone
	try { if (fs.statSync(logFile).size > 512 * 1024) fs.unlinkSync(logFile); } catch (_) { /* none yet */ }
	const log = (s) => { try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${process.pid} ${s}\n`); } catch (_) { /* the chat goes on */ } };
	// The same facts Claude Code keeps for a local chat in ~/.claude/sessions.
	let state = { status: 'idle', waitingFor: null, at: 0 };
	const noteLive = () => {
		if (closed) return;
		try {
			fs.mkdirSync(path.dirname(live), { recursive: true });
			fs.writeFileSync(live, JSON.stringify({ pid: process.pid, sessionId: sid, host: chat.host, ...(chat.login ? { login: true } : {}), kind: 'claude', startedAt, status: state.status, waitingFor: state.waitingFor, statusUpdatedAt: state.at || startedAt }));
		} catch (_) { /* the row shows the chat as idle */ }
	};
	const leave = (code) => { try { fs.unlinkSync(live); } catch (_) { /* gone */ } process.exit(code); };

	const args = argsForHost(process.argv.slice(2));
	const env = envForHost(process.env);
	log(`start ${chat.host} ${args.join(' ').slice(0, 400)}`);
	noteLive();

	let ssh = null;
	let up = false;       // this connection takes the lines of the panel
	let answered = false; // claude has said its first word
	let held = [];        // pieces of the transcript that wait for the panel to have read
	let met = false;      // it has greeted this panel at least once
	let ended = false;
	let hostRun = null;   // which process of the chat has greeted it
	let last = 0;         // number of the last line the panel got
	let sent = 0;         // number of the last line the panel wrote
	let unread = [];      // what the host has not confirmed
	let firstLine = null; // the panel's first request, which starts a claude
	let tries = 0;
	let installed = 0;
	let retry = null;
	const owed = () => unread.some(([, t]) => t.startsWith('{"type":"user"'));

	const connect = () => {
		retry = null;
		const child = dial({ dir: chat.dir, place, mode: 'attach', helper: chat.holder, log });
		ssh = child;
		up = false;
		held = [];
		let why = '';
		const m = new Mirror(chat.dir, sid).meta();
		child.stdin.write(`${JSON.stringify({ sid, panel, args, env, last, upto: m ? m.to : null })}\n`);
		// Nothing of this panel is over there yet, so its lines need not wait for
		// the greeting. The host counts them: one that comes again is dropped.
		if (!met) takeLines(child, () => unread);
		eachLine(child.stdout, (line) => {
			// Late words of a connection that was given up; the new one repeats them.
			if (ssh !== child) return undefined;
			const i = line.indexOf('\t');
			const n = Number(line.slice(0, i));
			line = line.slice(i + 1);
			if (n === 0) { greeted(); return control(JSON.parse(line), child); }
			last = n;
			if (line.startsWith('{"__stderr"')) { process.stderr.write(`${JSON.parse(line).__stderr}\n`); return undefined; }
			if (line.startsWith('{"__exit"')) {
				ended = true;
				const code = JSON.parse(line).__exit;
				log(`claude ended ${code}`);
				process.stdout.write('', () => leave(code));
				return undefined;
			}
			const secret = secretAsk(line);
			if (secret) {
				log('a request for a login token was refused');
				send(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: secret, error: 'This chat uses the login of its own machine.' } }));
				return undefined;
			}
			// A process number of the host means another program here.
			if (line.includes('"pid":') && line.includes('"control_response"')) {
				try {
					const r = JSON.parse(line);
					if (r.response && r.response.response && r.response.response.pid) { r.response.response.pid = process.pid; line = JSON.stringify(r); }
				} catch (_) { /* passed on as it is */ }
			}
			if (!answered && line.includes('"control_response"')) { answered = true; log('answered'); }
			process.stdout.write(`${line}\n`);
			return undefined;
		});
		child.stderr.on('data', (d) => { why = (why + String(d)).slice(-600); });
		const greeted = whenOver(child, (code) => {
			up = false;
			if (ssh === child) ssh = null; // nothing more goes into this one
			if (ended) return undefined;
			log(`connection ended ${code} ${why.trim()}`);
			// The host has no helper of this version yet.
			if (code === NOT_INSTALLED && installed < 3) { installed++; return install(); }
			tries++;
			// A chat that never came up says so; one that ran keeps trying, for as
			// long as its tab is open.
			if (!met && tries >= 4 && !closed) {
				process.stderr.write(`${chat.host} does not answer: ${why.trim() || `ssh ended with ${code}`}\n`);
				return leave(1);
			}
			retry = setTimeout(connect, Math.min(15000, 500 * tries));
			return undefined;
		});
	};
	// What the panel knows is what it reads from the copy right now: the host
	// hears how far that goes before the first line.
	const takeLines = (child, open) => {
		const until = Date.now() + READING_MS;
		const go = () => {
			if (ssh !== child || ended) return;
			const copy = new Mirror(chat.dir, sid);
			if (copy.isReading() && Date.now() < until) { setTimeout(go, 20); return; }
			const m = copy.meta();
			if (m) child.stdin.write(`0\t${JSON.stringify({ __upto: m.to })}\n`);
			up = true;
			for (const [c, t] of open()) child.stdin.write(`${c}\t${t}\n`);
			for (const t of held.splice(0)) keepCopy(t, child);
		};
		go();
	};
	const keepCopy = (t, child) => {
		try {
			const m = new Mirror(chat.dir, t.sid);
			if (!m.meta() && t.from === 0) m.begin(path.join(path.dirname(chat.mirror), `${t.sid}.jsonl`), { start: 0, to: t.to, data: t.data });
			else if (!m.append(t) && m.meta()) child.stdin.write(`0\t${JSON.stringify({ __from: { sid: t.sid, to: m.meta().to } })}\n`);
		} catch (e) { log(`copy of the transcript: ${e.message}`); }
	};
	const install = () => {
		log(`sending the helper to ${chat.host}`);
		const child = spawn('ssh', sshArgs(place, installCommand(chat.holder, fs.statSync(chat.holderFile).size)), { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, env: sshEnv() });
		let why = '';
		child.stdin.on('error', () => {});
		child.stderr.on('data', (d) => { why += d; });
		child.on('error', (e) => { why = e.message; });
		whenOver(child, (code) => {
			if (code) log(`could not send the helper: ${why.trim()}`);
			connect();
		});
		child.stdin.end(fs.readFileSync(chat.holderFile));
	};
	const control = (o, child) => {
		if (o.__refused) {
			ended = true;
			log(`refused: ${o.__refused}`);
			process.stderr.write(`${o.__refused}\n`);
			setTimeout(leave, 200, 1);
		} else if (o.__hello) {
			log(`connected ${JSON.stringify(o.__hello)}`);
			// The chat was ended over there meanwhile (a PC that slept for hours, a
			// host that started again): a new claude took it up and gets the
			// panel's first request again. A turn that was cut off is over.
			const other = hostRun && o.__hello.run !== hostRun;
			if (other && state.status === 'busy') process.stdout.write(`${JSON.stringify(cutOff(sid, chat.host))}\n`);
			if (other || !hostRun) last = o.__hello.seq;
			hostRun = o.__hello.run;
			const early = !met;
			met = true;
			tries = 0;
			if (early) return undefined;
			takeLines(child, () => {
				const open = unread.filter(([c]) => c > o.__hello.got);
				if (!o.__hello.got && firstLine && (!open.length || open[0][1] !== firstLine)) open.unshift([(open.length ? open[0][0] : sent + 1) - 0.5, firstLine]);
				return open;
			});
		} else if (o.__taken) {
			// Another window has the chat now. The next message in this one starts
			// a new process, which takes it back.
			log('another window opened the chat');
			handOver();
			ended = true;
			process.stderr.write('This chat went on in another window.\n');
			setTimeout(leave, 200, 0);
		} else if (o.__got) {
			unread = unread.filter(([c]) => c > o.__got);
		} else if (o.__state) {
			state = o.__state;
			noteLive();
		} else if (o.__transcript) {
			if (up) keepCopy(o.__transcript, child); else held.push(o.__transcript);
		} else if (o.__session) {
			sid = o.__session.to;
			// remotePanel.js takes the new id over from here.
			try { fs.writeFileSync(path.join(chat.dir, `${sid}.moved`), JSON.stringify({ host: chat.host, login: !!chat.login, from: o.__session.from })); } catch (_) { /* the row stays local */ }
			noteLive();
		}
		return undefined;
	};

	const send = (line) => {
		sent++;
		firstLine = firstLine || line;
		unread.push([sent, line]);
		if (up) ssh.stdin.write(`${sent}\t${line}\n`);
	};
	// A message that is not over there yet still goes, when the connection comes
	// up. Claude Code ends this program some seconds after its tab, so another
	// one takes the message.
	const handOver = () => {
		if (!owed()) return;
		log('a message still has to go');
		const file = path.join(chat.dir, `${sid}.${panel}.owed`);
		try {
			writeAtomic(file, JSON.stringify({ ...chat, sid, panel, args, env, firstLine, lines: unread }));
			spawn(process.execPath, [__filename, 'deliver'], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, AV_OWED: file } }).unref();
		} catch (e) { log(`could not keep it: ${e.message}`); }
	};
	eachLine(process.stdin, (line) => send(pathsForHost(line)));
	// The tab closed or the window went: the chat goes on over there.
	process.stdin.on('end', () => {
		log('the panel closed');
		closed = true;
		try { fs.unlinkSync(live); } catch (_) { /* gone */ }
		if (!ended) handOver();
		ended = true;
		if (retry) clearTimeout(retry);
		if (ssh) ssh.stdin.end();
		setTimeout(leave, 300, 0);
	});
	process.stdout.on('error', () => leave(0));
	connect();
}

// Brings what a closed tab still owed to its chat, for ten minutes at most.
function deliver(file) {
	const o = JSON.parse(fs.readFileSync(file, 'utf8'));
	const goal = o.lines[o.lines.length - 1][0];
	const log = (s) => { try { fs.appendFileSync(path.join(o.dir, `${o.sid}.log`), `${new Date().toISOString()} ${process.pid} ${s}\n`); } catch (_) { /* only a note */ } };
	const leave = (s) => { log(s); try { fs.unlinkSync(file); } catch (_) { /* gone */ } process.exit(0); };
	setTimeout(leave, LAST_MESSAGE_MS, 'the message could not be sent: the host did not answer');
	let tries = 0;
	const connect = () => {
		const m = new Mirror(o.dir, o.sid).meta();
		const child = dial({ dir: o.dir, place: placeOf(o.host, o.login), mode: 'attach', helper: o.holder, log });
		child.stderr.resume();
		const greeted = whenOver(child, () => { tries++; setTimeout(connect, Math.min(15000, 1000 * tries)); });
		child.stdin.write(`${JSON.stringify({ sid: o.sid, panel: o.panel, courier: true, args: o.args, env: o.env, upto: m ? m.to : null })}\n`);
		eachLine(child.stdout, (line) => {
			greeted();
			let c = null;
			try { c = JSON.parse(line.slice(line.indexOf('\t') + 1)); } catch (_) { return; }
			if (c.__refused) leave(`the message was refused: ${c.__refused}`);
			if (c.__got >= goal) leave('the message is over there');
			if (!c.__hello) return;
			const open = o.lines.filter(([n]) => n > c.__hello.got);
			if (!open.length) leave('the message is over there');
			// A claude that has just started needs the first request before it.
			if (!c.__hello.held && open[0][1] !== o.firstLine) open.unshift([open[0][0] - 0.5, o.firstLine]);
			for (const [n, t] of open) child.stdin.write(`${n}\t${t}\n`);
		});
	};
	connect();
}

if (require.main === module) {
	if (process.argv[2] === 'deliver') deliver(process.env.AV_OWED);
	else run(JSON.parse(process.env.AV_REMOTE));
}

module.exports = { argsForHost, envForHost, secretAsk, pathsForHost };
