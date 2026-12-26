// "Move to Remote Host": a local Claude chat goes on on another machine.
//
// The work is done by tools/move-chat.cjs in a process of its own: it looks
// through the whole transcript. This part asks the user, ends the chat here and
// takes it over into the list. Nothing here changes before the copy is on the
// host, except that the chat's tab is closed: two processes must not go on
// with one chat.
const path = require('path');
const { spawn } = require('child_process');

const TOOL = path.join(__dirname, 'tools', 'move-chat.cjs');
const TOOL_MS = 20 * 60000;
const SHOWN = 15;

function runTool(what, job, { spawnImpl = spawn, ms = TOOL_MS } = {}) {
	return new Promise((resolve, reject) => {
		const child = spawnImpl(process.execPath, [TOOL, what], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
		let out = '';
		let why = '';
		const timer = setTimeout(() => { child.kill(); reject(new Error('it took too long')); }, ms);
		child.stdout.on('data', (d) => { out += d; });
		child.stderr.on('data', (d) => { why = (why + d).slice(-400); });
		child.on('error', (err) => { clearTimeout(timer); reject(err); });
		child.on('close', () => {
			clearTimeout(timer);
			let r = null;
			try { r = JSON.parse(out.trim().split('\n').pop()); } catch (_) { /* it ended early */ }
			if (!r) reject(new Error(why.trim() || 'the move ended without an answer'));
			else if (!r.ok) reject(new Error(r.error));
			else resolve(r);
		});
		child.stdin.on('error', () => {});
		child.stdin.end(JSON.stringify(job));
	});
}

const inFolder = (dir, f) => `${String(dir).replace(/[\\/]+/g, '/')}/${f}`;
const dirtyOf = (trees) => trees.flatMap((w) => w.dirty.map((f) => inFolder(w.dir, f)));
// What the question says about the work that is only on this PC.
function question(name, host, trees, outside = []) {
	const dirty = dirtyOf(trees);
	const pushed = trees.filter((w) => w.push);
	const base = trees.filter((w) => w.base && w.commits);
	const lines = [`It goes on there under the same name, in the same section and on the same model. Here it ends and is archived.`];
	if (pushed.length) lines.push(`Pushed to the repository first: ${pushed.map((w) => `${w.branch} (${w.commits} ${w.commits === 1 ? 'commit' : 'commits'})`).join(', ')}.`);
	if (base.length) lines.push(`Not pushed, because it is the main branch: ${base.map((w) => w.dir).join(', ')} has commits that only this PC has.`);
	if (dirty.length) lines.push(`These files are not committed. They stay on this PC and the chat will not have them there:\n${dirty.slice(0, SHOWN).join('\n')}${dirty.length > SHOWN ? `\nand ${dirty.length - SHOWN} more` : ''}`);
	if (outside.length) lines.push(`It wrote these files outside the repository. They stay on this PC too:\n${outside.slice(0, SHOWN).join('\n')}${outside.length > SHOWN ? `\nand ${outside.length - SHOWN} more` : ''}`);
	return { title: `Move "${name}" to ${host}?`, detail: lines.join('\n\n'), button: dirty.length || outside.length ? 'Move Without These Files' : 'Move', dirty, leaves: !!(dirty.length || outside.length || base.length) };
}

// chat: { sid, file, cwd, name, model, effort }
// steps: confirm(question) -> whether to go on; stop() ends the chat here, or
// throws; tool for tests. -> { sid, stats, trees } or null when the user said no
async function move({ claudeDir, chat, host, steps, tool = runTool }) {
	const model = /^claude-[\w.-]+(?:\[\w+\])?$/i.test(chat.model || '') ? chat.model : null;
	const job = { claudeDir, host, ...chat, model };
	const stays = (r) => { if (r.held) throw new Error(`it stays on this PC: ${r.held}`); };
	const p = await tool('plan', job);
	stays(p);
	const q = question(chat.name, host, p.trees, p.outside);
	if (!(await steps.confirm(q))) return null;
	await steps.stop();
	let r = null;
	try { r = await tool('go', { ...job, leave: q.dirty }); } catch (err) {
		// A copy may have arrived all the same. The next try asks again when the
		// host does not answer now.
		const u = await tool('undo', job).catch(() => ({}));
		if (u.used) throw new Error(`${err.message}. A copy arrived on ${host} and is in use there: go on there and archive this one`);
		throw err;
	}
	stays(r);
	if (r.dirty) throw new Error(`more files are not committed by now: ${r.dirty.slice(0, SHOWN).join(', ')}. Try again`);
	return { ...r, outside: p.outside || [] };
}

module.exports = { move, question, runTool };
