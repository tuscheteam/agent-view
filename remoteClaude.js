'use strict';
// Remote chats in the Claude panel: the VS Code side of remotePanel.js.
//
// extension.js calls prepare() while it loads, before anything else. VS Code
// loads Agent View with the window and Claude Code after it, so the change to
// Claude Code's extension.js is in place when that file loads. register()
// follows with activate(), which in a busy start comes seconds later. Nothing
// of this happens without a host in openEditorsTools.remoteHosts.
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const remotePanel = require('./remotePanel');
const { safeHost } = require('./remoteChats');
const { placeOf } = require('./tools/remote-ssh');

const SCHEME = 'agent-view-remote';
// VS Code unpacks an update elsewhere and moves it here whole. The second look
// is for whoever copies it file by file.
const PATCH_NEW_MS = 200;
const PATCH_AGAIN_MS = 5000;
const LOADED_CHECK_MS = 20000;
const RELOAD_TEXT = 'Reload this window once to open remote chats in the Claude panel.';

const wanted = () => {
	const cfg = vscode.workspace.getConfiguration('openEditorsTools');
	return (cfg.get('remoteHosts', []) || []).length > 0 && cfg.get('remoteChatsInPanel', true) !== false;
};

// Files of a host, for reading: agent-view-remote://<host>/<path>.
class HostFiles {
	constructor(panel) {
		this.panel = panel;
		this.changed = new vscode.EventEmitter();
		this.onDidChangeFile = this.changed.event;
		this.known = new Map();
	}
	watch() { return { dispose() {} }; }
	async stat(uri) {
		const r = await this.panel.host(uri.authority).call('find', { file: uri.path });
		if (!r.found) throw vscode.FileSystemError.FileNotFound(uri);
		return { type: r.dir ? vscode.FileType.Directory : vscode.FileType.File, ctime: 0, mtime: r.mtime, size: r.size, permissions: vscode.FilePermission.Readonly };
	}
	async readFile(uri) {
		const r = await this.panel.host(uri.authority).call('read', { path: uri.path });
		return Buffer.from(r.data, 'base64');
	}
	readDirectory() { return []; }
	writeFile() { throw vscode.FileSystemError.NoPermissions('Files of a remote host open for reading only.'); }
	createDirectory() { throw vscode.FileSystemError.NoPermissions('Files of a remote host open for reading only.'); }
	delete() { throw vscode.FileSystemError.NoPermissions('Files of a remote host open for reading only.'); }
	rename() { throw vscode.FileSystemError.NoPermissions('Files of a remote host open for reading only.'); }
}

async function openHostFile(host, file, at) {
	const uri = vscode.Uri.from({ scheme: SCHEME, authority: host, path: file });
	// Beside the chat, like Claude Code does it: never in its own column.
	const groups = vscode.window.tabGroups.all;
	const chat = groups.find((g) => g.isActive);
	const holdsChats = (g) => g.tabs.some((t) => t.input && String(t.input.viewType || '').includes('claudeVSCodePanel'));
	const other = chat && holdsChats(chat) ? groups.find((g) => g !== chat && !holdsChats(g)) : chat;
	const options = { viewColumn: other ? other.viewColumn : vscode.ViewColumn.Beside, preview: true };
	const line = at && Number(at.startLine) > 0 ? Number(at.startLine) - 1 : null;
	if (line !== null) options.selection = new vscode.Range(line, 0, Math.max(line, (Number(at.endLine) || line + 1) - 1), 0);
	await vscode.commands.executeCommand('vscode.open', uri, options);
}

// The panel looks for the transcripts of this window here.
function projectDir(projectDirFor) {
	const folder = (vscode.workspace.workspaceFolders || [])[0];
	const dir = folder ? folder.uri.fsPath : os.homedir();
	return projectDirFor(dir) || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
}

const claudeCode = () => vscode.extensions.getExtension('Anthropic.claude-code');
// What prepare() did: { panel, error, early: log lines from before the log }
let prepared = null;
let write = null;
const log = (line) => { if (write) write(line); else if (prepared) prepared.early.push(line); };
const told = new Set(); // builds that look different: said once each
const say = (results) => results.filter((r) => r.action !== 'already' && !(r.action === 'other-build' && (told.has(r.file) || !told.add(r.file)))).forEach((r) => log(`remote chats: Claude Code ${r.action} — ${r.file}${r.error ? ` (${r.error})` : ''}`));

// Changes the Claude Code of this window and answers its questions from here
// on. A file that is changed without anybody to ask would start a remote chat
// as a local one. Never throws: register() reports what went wrong.
function prepare() {
	if (prepared) return prepared;
	prepared = { panel: null, error: null, early: [] };
	try {
		const claude = claudeCode();
		if (claude) {
			const file = path.join(claude.extensionPath, 'extension.js');
			// Files of other versions can wait for register().
			if (fs.existsSync(file)) say([wanted() ? remotePanel.applyTo(file) : remotePanel.revertIn(file)]);
			log(`remote chats: Claude Code ${claude.isActive ? 'had started before this' : 'has not started yet'}, its file is ${remotePanel.isApplied(file) ? 'changed' : 'unchanged'} (${new Date().toISOString()})`);
		}
		const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
		const panel = new remotePanel.RemotePanel({
			dir: path.join(claudeDir, 'agent-view', 'remote'),
			projectDir: () => projectDir(require('./chatsView')._internal.projectDirFor),
			hosts: () => vscode.workspace.getConfiguration('openEditorsTools').get('remoteHosts', []) || [],
			log,
			openFile: openHostFile,
			warn: (text) => vscode.window.showWarningMessage(text),
		});
		panel.wanted = wanted;
		panel.install();
		prepared.panel = panel;
	} catch (err) { prepared.error = err; }
	return prepared;
}

function register(context, logLine) {
	const { panel, error, early } = prepare();
	write = logLine;
	for (const line of early.splice(0)) log(line);
	if (error) throw error;
	// Where this VS Code keeps its extensions, else the usual places.
	const claudeNow = claudeCode();
	const roots = claudeNow ? [path.dirname(claudeNow.extensionPath)] : undefined;
	const setUp = () => say(wanted() ? remotePanel.apply(roots) : remotePanel.revert(roots));
	setUp();
	// The way to each host is open before anybody clicks on a chat.
	// logins: hosts where the ssh login itself has chats, beside the user that
	// the host runs its chats as (tools/remote-ssh.js).
	let logins = [];
	const connect = (more = logins) => {
		logins = more;
		const hosts = [...new Set(panel.d.hosts().map(safeHost).filter(Boolean))];
		panel.keepConnections(wanted() ? [...hosts, ...hosts.filter((h) => logins.includes(h)).map((h) => placeOf(h, true))] : []);
	};
	connect();
	panel.connect = connect;
	context.subscriptions.push({ dispose: () => panel.uninstall() });
	if (typeof vscode.workspace.registerFileSystemProvider === 'function') {
		context.subscriptions.push(vscode.workspace.registerFileSystemProvider(SCHEME, new HostFiles(panel), { isReadonly: true, isCaseSensitive: true }));
	}
	context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
		if (e.affectsConfiguration('openEditorsTools.remoteHosts') || e.affectsConfiguration('openEditorsTools.remoteChatsInPanel')) { setUp(); connect(); askReload(); }
	}));

	// An update of Claude Code brings an unchanged extension.js. It is changed
	// as soon as it is here, so the reload that starts it needs no second one.
	const timers = [];
	const later = () => {
		timers.splice(0).forEach(clearTimeout);
		for (const ms of [PATCH_NEW_MS, PATCH_AGAIN_MS]) timers.push(setTimeout(setUp, ms));
	};
	for (const root of new Set(remotePanel.bundles(roots).map((f) => path.dirname(path.dirname(f))))) {
		try {
			const w = fs.watch(root, (_e, name) => {
				if (name && !String(name).startsWith('anthropic.claude-code-')) return;
				later();
			});
			w.on('error', () => {});
			context.subscriptions.push({ dispose: () => { timers.splice(0).forEach(clearTimeout); w.close(); } });
		} catch (_) { /* the next start of the window changes it */ }
	}

	// Where a remote chat opens now: 'panel', 'terminal' (the setting is off, or
	// the change does not fit this Claude Code), or 'reload' (it fits, but the
	// Claude Code that runs here was loaded without it).
	// click: a file that could not be written is tried again. It never leads to a
	// terminal: the change fits.
	const seen = new Map(); // extension.js -> { fits, error }
	const placeNow = (click = false) => {
		if (!wanted()) return 'terminal';
		if (panel.ready()) return 'panel';
		const claude = claudeCode();
		if (!claude) return 'terminal';
		const file = path.join(claude.extensionPath, 'extension.js');
		// An update has taken the folder of the version that runs away.
		if (!fs.existsSync(file)) return remotePanel.bundles(roots).some(remotePanel.isApplied) ? 'reload' : 'terminal';
		if (!seen.has(file) || (click && seen.get(file).error)) {
			const r = remotePanel.applyTo(file);
			say([r]);
			seen.set(file, { fits: r.action !== 'other-build', error: r.error });
		}
		const { fits, error } = seen.get(file);
		if (click && error) throw new Error(`Agent View could not change the file of Claude Code (${error})`);
		return fits ? 'reload' : 'terminal';
	};
	panel.opensIn = () => placeNow();
	// The same for a click, which can come before Claude Code has started.
	panel.whereToOpen = async () => {
		const claude = claudeCode();
		if (placeNow(true) === 'reload' && claude && !claude.isActive) {
			try { await claude.activate(); } catch (err) { log(`remote chats: Claude Code did not start: ${err.message}`); }
		}
		return placeNow(true);
	};
	panel.askReload = (why) => {
		log(`remote chats: ${why}, but Claude Code was loaded in this window before its file was changed; asked for a reload`);
		vscode.window.showInformationMessage(RELOAD_TEXT, 'Reload Window')
			.then((pick) => { if (pick) vscode.commands.executeCommand('workbench.action.reloadWindow'); });
	};
	let asked = false;
	const askReload = () => {
		const claude = claudeCode();
		if (asked || !wanted() || panel.ready() || !claude || !claude.isActive) return;
		if (placeNow() === 'terminal') {
			log('remote chats: this version of Claude Code looks different inside, so they open in a terminal');
			return;
		}
		asked = true;
		panel.askReload('they are wanted in the panel');
	};
	const check = setTimeout(askReload, LOADED_CHECK_MS);
	context.subscriptions.push({ dispose: () => clearTimeout(check) });
	return panel;
}

module.exports = { prepare, register, SCHEME, RELOAD_TEXT };
