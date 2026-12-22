'use strict';
// How Agent View reaches a host for its remote chats. Every command goes
// through asUser: ~/.agent-view/user on the host can name another Linux user
// (one line), and then the chats, their transcripts and the helper are that
// user's. The ssh login must be allowed to `sudo -n` to it. Chats that the
// login itself started before stay reachable: their place is "host#login".
const NOT_INSTALLED = 97;

const quote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;
function asUser(command) {
	return `u=$(cat ~/.agent-view/user 2>/dev/null); if [ -n "$u" ] && [ "$u" != "$(id -un)" ]; then cd / && exec sudo -n -u "$u" -H sh -c ${quote(command)}; fi; ${command}`;
}
const placeOf = (host, login) => (login ? `${host}#login` : host);
const hostOf = (place) => String(place).replace(/#login$/, '');
const asOwner = (place, command) => (String(place).endsWith('#login') ? command : asUser(command));
function sshArgs(place, command, { compress = true, keepAlive = true } = {}) {
	return ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new',
		...(compress ? ['-o', 'Compression=yes'] : []),
		...(keepAlive ? ['-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3'] : []),
		'--', hostOf(place), asOwner(place, command)];
}
// AGENT_VIEW_SSH_HOME: a test window with a home folder of its own still finds
// the ssh configuration of the user.
const sshEnv = () => (process.env.AGENT_VIEW_SSH_HOME ? { ...process.env, HOME: process.env.AGENT_VIEW_SSH_HOME, USERPROFILE: process.env.AGENT_VIEW_SSH_HOME } : process.env);
// A login shell finds a node that nvm or a profile puts on the PATH.
const helperCommand = (name, mode) => `f=$HOME/.agent-view/${name}; [ -f "$f" ] || exit ${NOT_INSTALLED}; command -v node >/dev/null || . ~/.profile 2>/dev/null; exec node "$f" ${mode}`;
// `size` bytes: a connection that breaks off half way must not leave half a helper.
const installCommand = (name, size) => `umask 077; f=$HOME/.agent-view/${name}; mkdir -p ~/.agent-view && cat > "$f.$$" && [ "$(wc -c < "$f.$$")" -eq ${size} ] && mv "$f.$$" "$f" || { rm -f "$f.$$"; exit 1; }`;

// Calls back once when an ssh is over. 'close' alone is not enough: it stays
// away when the start itself fails, and when another program still holds a pipe
// of an ssh that has ended.
const HELLO_MS = 45000;
function whenOver(child, fn) {
	let over = false;
	const once = (code) => {
		if (over) return;
		over = true;
		clearTimeout(child.helloTimer);
		fn(code);
	};
	child.on('close', once);
	child.on('exit', (code) => setTimeout(once, 1500, code));
	child.on('error', () => setTimeout(once, 0, -1));
	// A connection that hangs before the other end has said a word.
	child.helloTimer = setTimeout(() => { try { child.kill(); } catch (_) { /* gone */ } setTimeout(once, 1500, -1); }, HELLO_MS);
	if (child.helloTimer.unref) child.helloTimer.unref();
	return () => clearTimeout(child.helloTimer);
}

module.exports = { whenOver, NOT_INSTALLED, asUser, asOwner, placeOf, hostOf, sshArgs, sshEnv, helperCommand, installCommand };
