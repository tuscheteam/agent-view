'use strict';
// Remote chats in the Claude panel: the VS Code side of remotePanel.js.
//
// extension.js calls register() before anything else. Agent View starts with
// the window and Claude Code after it, so the change to Claude Code's
// extension.js is in place when that file loads. Nothing of this happens
// without a host in openEditorsTools.remoteHosts.
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const remotePanel = require('./remotePanel');
const { safeHost } = require('./remoteChats');
const { placeOf } = require('./tools/remote-ssh');

const SCHEME = 'agent-view-remote';
const PATCH_AGAIN_MS = 5000;
const LOADED_CHECK_MS = 20000;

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

function register(context, log) {
	const { projectDirFor } = require('./chatsView')._internal;
	const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
	const say = (results) => results.filter((r) => r.action !== 'already').forEach((r) => log(`remote chats: Claude Code ${r.action} — ${r.file}${r.error ? ` (${r.error})` : ''}`));
	// Where this VS Code keeps its extensions, else the usual places.
	const claudeNow = vscode.extensions.getExtension('Anthropic.claude-code');
	const roots = claudeNow ? [path.dirname(claudeNow.extensionPath)] : undefined;
	const setUp = () => say(wanted() ? remotePanel.apply(roots) : remotePanel.revert(roots));
	setUp();
	const panel = new remotePanel.RemotePanel({
		dir: path.join(claudeDir, 'agent-view', 'remote'),
		projectDir: () => projectDir(projectDirFor),
		hosts: () => vscode.workspace.getConfiguration('openEditorsTools').get('remoteHosts', []) || [],
		log,
		openFile: openHostFile,
		warn: (text) => vscode.window.showWarningMessage(text),
	});
	panel.install();
	panel.wanted = wanted;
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
	let timer = null;
	for (const root of new Set(remotePanel.bundles(roots).map((f) => path.dirname(path.dirname(f))))) {
		try {
			const w = fs.watch(root, (_e, name) => {
				if (name && !String(name).startsWith('anthropic.claude-code-')) return;
				clearTimeout(timer);
				timer = setTimeout(setUp, PATCH_AGAIN_MS);
			});
			w.on('error', () => {});
			context.subscriptions.push({ dispose: () => { clearTimeout(timer); w.close(); } });
		} catch (_) { /* the next start of the window changes it */ }
	}

	let asked = false;
	const askReload = () => {
		const claude = vscode.extensions.getExtension('Anthropic.claude-code');
		if (asked || !wanted() || panel.ready() || !claude || !claude.isActive) return;
		if (!remotePanel.isApplied(path.join(claude.extensionPath, 'extension.js'))) {
			log('remote chats: this version of Claude Code looks different inside, so they open in a terminal');
			return;
		}
		asked = true;
		vscode.window.showInformationMessage('Agent View can open remote chats in the Claude panel after a reload of this window.', 'Reload Window')
			.then((pick) => { if (pick) vscode.commands.executeCommand('workbench.action.reloadWindow'); });
	};
	const check = setTimeout(askReload, LOADED_CHECK_MS);
	context.subscriptions.push({ dispose: () => clearTimeout(check) });
	return panel;
}

module.exports = { register, SCHEME };
