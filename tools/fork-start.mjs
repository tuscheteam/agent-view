#!/usr/bin/env node
// A SessionStart hook of Agent View: it gives a forked Claude chat its first
// message. Agent View installs it at ~/.claude/agent-view/fork-start.mjs and
// adds it to ~/.claude/settings.json the first time a fork is asked for with a
// first message. For every other chat it reads its input and ends at once.
//
// Agent View leaves the message in ~/.claude/agent-view/fork-messages/<session
// id>.json before the fork opens. Claude Code gives this hook the chat's own
// socket and token (CLAUDE_CODE_MESSAGING_SOCKET, CLAUDE_CODE_MESSAGING_TOKEN);
// a line {"type":"user", ...} after an auth line on that socket reaches the
// chat as a message of its user. The socket may not listen yet while the hook
// runs, so a detached copy of this script delivers it and tries again for a
// while. It writes <session id>.receipt: "sent", or "failed: <why>".
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MAX_AGE_MS = 30 * 60 * 1000;
const TRY_FOR_MS = 60000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const dir = path.join(claudeDir, 'agent-view', 'fork-messages');
const receipt = (sid, text) => { try { fs.writeFileSync(path.join(dir, `${sid}.receipt`), text); } catch (_) { /* nobody reads it */ } };

async function deliver(sid) {
	const taken = path.join(dir, `${sid}.taken`);
	let msg;
	try { msg = JSON.parse(fs.readFileSync(taken, 'utf8')); } catch (err) { receipt(sid, `failed: the message could not be read (${err.code || err.message})`); return; }
	const sock = process.env.CLAUDE_CODE_MESSAGING_SOCKET;
	const token = process.env.CLAUDE_CODE_MESSAGING_TOKEN;
	if (!sock || !token) { receipt(sid, 'failed: Claude Code gave the chat no message socket'); return; }
	const payload = `${JSON.stringify({ type: 'auth', token })}\n${JSON.stringify({ type: 'user', message: { role: 'user', content: String(msg.text) } })}\n`;
	const until = Date.now() + TRY_FOR_MS;
	let lastErr = 'no answer';
	for (;;) {
		// Agent View stopped waiting and took the message back: the agent that
		// asked was told it did not arrive, so it must not arrive late.
		if (!fs.existsSync(taken)) return;
		const ok = await new Promise((resolve) => {
			const c = net.connect(sock, () => { c.end(payload, () => resolve(true)); });
			c.on('error', (err) => { lastErr = err.code || err.message; resolve(false); });
		});
		if (ok) {
			try { fs.unlinkSync(taken); } catch (_) { /* gone */ }
			receipt(sid, 'sent');
			return;
		}
		if (Date.now() > until) { receipt(sid, `failed: the chat's message socket did not answer (${lastErr})`); return; }
		await new Promise((r) => setTimeout(r, 500));
	}
}

if (process.argv[2] === '--deliver') {
	const sid = process.argv[3];
	if (UUID_RE.test(String(sid))) await deliver(sid);
} else {
	let input = '';
	process.stdin.setEncoding('utf8');
	for await (const chunk of process.stdin) input += chunk;
	let sid = null;
	try { sid = JSON.parse(input).session_id; } catch (_) { /* not a hook call */ }
	if (sid && UUID_RE.test(String(sid))) {
		const file = path.join(dir, `${sid}.json`);
		const taken = path.join(dir, `${sid}.taken`);
		let fresh = false;
		try { fresh = Date.now() - fs.statSync(file).mtimeMs < MAX_AGE_MS; } catch (_) { /* no message for this chat */ }
		// The rename takes the message for this one start: a second start of
		// the same chat finds nothing.
		let mine = false;
		if (fresh) { try { fs.renameSync(file, taken); mine = true; } catch (_) { /* another start took it */ } }
		if (mine) {
			const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--deliver', sid], {
				detached: true, stdio: 'ignore', windowsHide: true, env: process.env,
			});
			child.unref();
		}
	}
}
