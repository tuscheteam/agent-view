const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

// Files that are safe and useful to hand straight to the OS default handler
// (browsers, Markdown viewers, image/video/audio players, PDF/Office/CAD apps).
// Everything else (code, scripts, config files, extensionless files) goes
// through `codeAction` so a clicked .py, .js, .bat or .ps1 is NEVER executed
// by Windows ShellExecute and .ts never opens in Windows Media Player.
const SAFE_DEFAULT_EXTS = new Set([
	// Web & documents
	'.html', '.htm', '.xhtml', '.mhtml',
	'.md', '.markdown', '.mdx',
	'.pdf', '.txt', '.log', '.rtf', '.epub',
	'.odt', '.ods', '.odp',
	'.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
	'.csv', '.tsv',
	// Images
	'.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg',
	'.bmp', '.ico', '.tif', '.tiff', '.avif', '.heic', '.heif',
	'.psd', '.ai', '.eps',
	// Video
	'.mp4', '.mov', '.webm', '.mkv', '.avi', '.wmv', '.m4v', '.flv', '.mpg', '.mpeg', '.3gp',
	// Audio
	'.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac', '.wma', '.opus',
	// CAD & 3D
	'.dwg', '.dxf', '.step', '.stp', '.iges', '.igs', '.stl', '.obj', '.3mf', '.glb', '.gltf', '.fcstd',
	// Archives
	'.zip', '.7z', '.rar', '.tar', '.gz', '.tgz',
]);

// Binary executables / installers: never execute them and never open raw
// binary bytes in a text editor — reveal them in the file manager instead.
const BINARY_EXEC_EXTS = new Set([
	'.exe', '.msi', '.msp', '.com', '.scr', '.pif', '.lnk',
	'.dll', '.sys', '.drv', '.ocx', '.cpl',
	'.app', '.dmg', '.pkg', '.deb', '.rpm', '.appimage',
	'.jar', '.war', '.vsix', '.bin', '.so', '.dylib',
]);

const DEFAULT_EXCLUDE_FILES = [
	'**/Code/User/settings.json',
	'**/Code/User/keybindings.json',
	'**/Code - Insiders/User/settings.json',
	'**/Code - Insiders/User/keybindings.json',
	'*.code-workspace',
];

// Custom editor viewTypes belonging to AI chat extensions or Agent View itself
// must never be closed, even if one ever carries a file:// URI.
const AGENT_VIEW_PREFIXES = [
	'antigravity.',
	'google.antigravity',
	'claude',
	'anthropic.',
	'codex',
	'chatgpt',
	'openai.',
	'openeditorstools',
];

const DEDUPE_MS = 600;
const BYPASS_TTL_MS = 10000;

function normalizeFsPath(fsPath, platform = process.platform) {
	if (typeof fsPath !== 'string') return '';
	if (platform === 'win32') {
		return fsPath.replace(/^([a-z]):\\/, (_, drive) => `${drive.toUpperCase()}:\\`);
	}
	return fsPath;
}

function pathKey(fsPath, platform = process.platform) {
	const normalized = normalizeFsPath(fsPath, platform);
	return (platform === 'win32' || platform === 'darwin') ? normalized.toLowerCase() : normalized;
}

function isAgentViewType(viewType) {
	if (typeof viewType !== 'string' || !viewType) return false;
	const lower = viewType.toLowerCase();
	return AGENT_VIEW_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function extractLocalFileUri(tab) {
	if (!tab || !tab.input) return null;
	const input = tab.input;
	// Diff tabs carry original + modified instead of uri — keep diffs in VS Code.
	if (input.original || input.modified) return null;

	const isText = typeof vscode.TabInputText === 'function'
		? input instanceof vscode.TabInputText
		: (!!input.uri && !input.viewType && !input.notebookType);
	const isCustom = typeof vscode.TabInputCustom === 'function'
		? input instanceof vscode.TabInputCustom
		: (!!input.uri && typeof input.viewType === 'string');

	if (!isText && !isCustom) return null;
	if (isCustom && isAgentViewType(input.viewType)) return null;

	const uri = input.uri;
	if (!uri || uri.scheme !== 'file' || !uri.fsPath) return null;
	return uri;
}

function globToRegExp(pattern, caseInsensitive) {
	let re = '^';
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		if (ch === '*') {
			if (pattern[i + 1] === '*') {
				if (pattern[i + 2] === '/') {
					re += '(?:.*/)?';
					i += 2;
				} else {
					re += '.*';
					i += 1;
				}
			} else {
				re += '[^/]*';
			}
		} else if (ch === '?') {
			re += '[^/]';
		} else if ('\\^$.|+()[]{}'.includes(ch)) {
			re += '\\' + ch;
		} else {
			re += ch;
		}
	}
	re += '$';
	return new RegExp(re, caseInsensitive ? 'i' : '');
}

function matchesPattern(fsPath, pattern, platform = process.platform) {
	if (typeof pattern !== 'string' || !pattern.trim()) return false;
	const normPattern = pattern.trim().replace(/\\/g, '/');
	const caseInsensitive = platform === 'win32' || platform === 'darwin';
	const normPath = fsPath.replace(/\\/g, '/');
	const target = normPattern.includes('/') ? normPath : path.posix.basename(normPath);
	return globToRegExp(normPattern, caseInsensitive).test(target);
}

function readConfig() {
	const cfg = vscode.workspace.getConfiguration('openEditorsTools');
	return {
		enabled: Boolean(cfg.get('externalFiles.enabled', false)),
		copyPath: Boolean(cfg.get('externalFiles.copyPath', true)),
		codeAction: String(cfg.get('externalFiles.codeAction', 'editor') || 'editor'),
		codeEditor: String(cfg.get('externalFiles.codeEditor', '') || ''),
		apps: cfg.get('externalFiles.apps', {}) || {},
		excludeFiles: cfg.get('externalFiles.excludeFiles', DEFAULT_EXCLUDE_FILES) || DEFAULT_EXCLUDE_FILES,
	};
}

function lookupAppOverride(ext, apps) {
	if (!apps || typeof apps !== 'object' || !ext) return null;
	const wantWithDot = ext.toLowerCase();
	const wantWithoutDot = wantWithDot.startsWith('.') ? wantWithDot.slice(1) : wantWithDot;
	for (const [rawKey, rawVal] of Object.entries(apps)) {
		if (typeof rawVal !== 'string' || !rawVal.trim()) continue;
		const k = rawKey.trim().toLowerCase();
		if (k === wantWithDot || k === wantWithoutDot) {
			return rawVal.trim();
		}
	}
	return null;
}

function classifyFile(fsPath, config, platform = process.platform) {
	const excludes = Array.isArray(config.excludeFiles) ? config.excludeFiles : DEFAULT_EXCLUDE_FILES;
	for (const pattern of excludes) {
		if (matchesPattern(fsPath, pattern, platform)) {
			return { action: 'vscode', reason: 'excluded' };
		}
	}

	const normPath = fsPath.replace(/\\/g, '/');
	const baseName = path.posix.basename(normPath);
	const ext = path.posix.extname(baseName).toLowerCase();

	const override = lookupAppOverride(ext, config.apps);
	if (override) {
		const keyword = override.toLowerCase();
		if (keyword === 'vscode' || keyword === 'stay') return { action: 'vscode', reason: 'apps-override' };
		if (keyword === 'default') return { action: 'default', reason: 'apps-override' };
		if (keyword === 'editor') return { action: 'editor', reason: 'apps-override' };
		if (keyword === 'reveal') return { action: 'reveal', reason: 'apps-override' };
		return { action: 'custom', app: override, reason: 'apps-override' };
	}

	if (ext && BINARY_EXEC_EXTS.has(ext)) {
		return { action: 'reveal', reason: 'binary-exec' };
	}

	if (ext && SAFE_DEFAULT_EXTS.has(ext)) {
		return { action: 'default', reason: 'safe-default' };
	}

	const codeAction = (config.codeAction || 'editor').toLowerCase();
	if (codeAction === 'stay' || codeAction === 'vscode') {
		return { action: 'vscode', reason: 'code-stay' };
	}
	if (codeAction === 'reveal') {
		return { action: 'reveal', reason: 'code-reveal' };
	}
	return { action: 'editor', reason: 'code-editor' };
}

function buildSpawnSpec(fsPath, decision, config, platform = process.platform) {
	const customEditor = typeof config.codeEditor === 'string' ? config.codeEditor.trim() : '';

	if (platform === 'win32') {
		if (decision.action === 'custom') {
			return { command: decision.app, args: [fsPath], options: { detached: true, stdio: 'ignore' } };
		}
		if (decision.action === 'editor') {
			return { command: customEditor || 'notepad.exe', args: [fsPath], options: { detached: true, stdio: 'ignore' } };
		}
		if (decision.action === 'reveal') {
			// explorer.exe requires the quote AFTER /select, so standard Node
			// argv quoting breaks paths with spaces. windowsVerbatimArguments
			// passes /select,"C:\path with spaces\file" verbatim.
			return {
				command: 'explorer.exe',
				args: [`/select,"${fsPath}"`],
				options: { detached: true, stdio: 'ignore', windowsVerbatimArguments: true },
			};
		}
		// Default OS handler. explorer.exe is instant and Unicode-safe, except
		// it splits arguments on commas — fall back to PowerShell Start-Process
		// (passing the path via env so special chars are never shell-parsed).
		if (!fsPath.includes(',')) {
			return { command: 'explorer.exe', args: [fsPath], options: { detached: true, stdio: 'ignore' } };
		}
		return {
			command: 'powershell.exe',
			args: [
				'-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
				'-Command', 'Start-Process -FilePath $env:AGENT_VIEW_OPEN_TARGET',
			],
			options: {
				detached: true,
				stdio: 'ignore',
				windowsHide: true,
				env: { ...process.env, AGENT_VIEW_OPEN_TARGET: fsPath },
			},
		};
	}

	if (platform === 'darwin') {
		if (decision.action === 'custom') {
			return decision.app.includes('/')
				? { command: decision.app, args: [fsPath], options: { detached: true, stdio: 'ignore' } }
				: { command: 'open', args: ['-a', decision.app, fsPath], options: { detached: true, stdio: 'ignore' } };
		}
		if (decision.action === 'editor') {
			if (customEditor) {
				return customEditor.includes('/')
					? { command: customEditor, args: [fsPath], options: { detached: true, stdio: 'ignore' } }
					: { command: 'open', args: ['-a', customEditor, fsPath], options: { detached: true, stdio: 'ignore' } };
			}
			return { command: 'open', args: ['-e', fsPath], options: { detached: true, stdio: 'ignore' } };
		}
		if (decision.action === 'reveal') {
			return { command: 'open', args: ['-R', fsPath], options: { detached: true, stdio: 'ignore' } };
		}
		return { command: 'open', args: [fsPath], options: { detached: true, stdio: 'ignore' } };
	}

	// Linux / other POSIX
	if (decision.action === 'custom') {
		return { command: decision.app, args: [fsPath], options: { detached: true, stdio: 'ignore' } };
	}
	if (decision.action === 'editor') {
		return customEditor
			? { command: customEditor, args: [fsPath], options: { detached: true, stdio: 'ignore' } }
			: { command: 'xdg-open', args: [fsPath], options: { detached: true, stdio: 'ignore' } };
	}
	if (decision.action === 'reveal') {
		return { command: 'xdg-open', args: [path.dirname(fsPath)], options: { detached: true, stdio: 'ignore' } };
	}
	return { command: 'xdg-open', args: [fsPath], options: { detached: true, stdio: 'ignore' } };
}

function register(context, log = () => {}, deps = {}) {
	const spawn = deps.spawn || childProcess.spawn;
	const statSync = deps.statSync || fs.statSync;
	const platform = deps.platform || process.platform;
	const now = deps.now || Date.now;
	const scheduleClose = deps.scheduleClose || ((fn) => setImmediate(fn));

	const closingTabs = new WeakSet();
	const recentlyLaunched = new Map();
	const bypassOnce = new Map();
	let lastRedirectedPath = null;

	const pruneMaps = (ts) => {
		for (const [k, at] of recentlyLaunched) {
			if (ts - at > DEDUPE_MS * 4) recentlyLaunched.delete(k);
		}
		for (const [k, exp] of bypassOnce) {
			if (ts > exp) bypassOnce.delete(k);
		}
	};

	const launchExternal = (fsPath, decision, config) => {
		const spec = buildSpawnSpec(fsPath, decision, config, platform);
		try {
			const child = spawn(spec.command, spec.args, spec.options);
			if (child && typeof child.on === 'function') {
				child.on('error', (err) => {
					log(`[externalFiles] spawn failed (${spec.command}): ${err && err.message ? err.message : err}`);
					if (vscode.window && typeof vscode.window.showWarningMessage === 'function') {
						vscode.window.showWarningMessage(
							`Agent View: Could not open ${path.basename(fsPath)} with ${spec.command} (${err && err.message ? err.message : err}).`
						);
					}
				});
			}
			if (child && typeof child.unref === 'function') {
				child.unref();
			}
		} catch (err) {
			log(`[externalFiles] spawn threw (${spec.command}): ${err && err.message ? err.message : err}`);
			if (vscode.window && typeof vscode.window.showWarningMessage === 'function') {
				vscode.window.showWarningMessage(
					`Agent View: Could not open ${path.basename(fsPath)} (${err && err.message ? err.message : err}).`
				);
			}
		}
	};

	const handleOpenedTab = (tab) => {
		if (!tab || tab.isPinned || tab.isDirty || closingTabs.has(tab)) return;
		const config = readConfig();
		if (!config.enabled) return;

		const uri = extractLocalFileUri(tab);
		if (!uri) return;

		const fsPath = normalizeFsPath(uri.fsPath, platform);
		const key = pathKey(fsPath, platform);
		const ts = now();
		pruneMaps(ts);

		const bypassExp = bypassOnce.get(key);
		if (bypassExp && ts <= bypassExp) {
			bypassOnce.delete(key);
			log(`[externalFiles] bypass once: ${fsPath}`);
			return;
		}

		const decision = classifyFile(fsPath, config, platform);
		if (decision.action === 'vscode') return;

		let stat;
		try {
			stat = statSync(fsPath);
		} catch {
			return;
		}
		if (!stat || typeof stat.isFile !== 'function' || !stat.isFile()) return;

		lastRedirectedPath = fsPath;
		closingTabs.add(tab);

		const lastAt = recentlyLaunched.get(key) || 0;
		if (ts - lastAt >= DEDUPE_MS) {
			recentlyLaunched.set(key, ts);
			log(`[externalFiles] ${decision.action} (${decision.reason}): ${fsPath}`);
			launchExternal(fsPath, decision, config);
			if (config.copyPath && vscode.env && vscode.env.clipboard && typeof vscode.env.clipboard.writeText === 'function') {
				Promise.resolve(vscode.env.clipboard.writeText(fsPath)).catch((err) => {
					log(`[externalFiles] clipboard write failed: ${err && err.message ? err.message : err}`);
				});
			}
		}

		// Close on the next tick so callers like Antigravity / Claude Code see
		// their showTextDocument() call succeed cleanly without an error toast.
		scheduleClose(async () => {
			try {
				if (vscode.window && vscode.window.tabGroups && typeof vscode.window.tabGroups.close === 'function') {
					await vscode.window.tabGroups.close(tab, true);
				}
			} catch (err) {
				log(`[externalFiles] tab close failed: ${err && err.message ? err.message : err}`);
			}
		});
	};

	const onTabs = vscode.window.tabGroups.onDidChangeTabs((event) => {
		if (!event || !Array.isArray(event.opened) || !event.opened.length) return;
		for (const tab of event.opened) {
			handleOpenedTab(tab);
		}
	});

	const toggleCmd = vscode.commands.registerCommand('openEditorsTools.toggleExternalFiles', async () => {
		const cfg = vscode.workspace.getConfiguration('openEditorsTools');
		const next = !cfg.get('externalFiles.enabled', false);
		await cfg.update('externalFiles.enabled', next, vscode.ConfigurationTarget.Global);
		vscode.window.showInformationMessage(
			`Agent View: Open Files Externally is now ${next ? 'ON' : 'OFF'}.`
		);
	});

	const reopenLastCmd = vscode.commands.registerCommand('openEditorsTools.openLastFileInVSCode', async () => {
		if (!lastRedirectedPath) {
			vscode.window.showInformationMessage('Agent View: No file has been redirected externally in this window yet.');
			return;
		}
		const key = pathKey(lastRedirectedPath, platform);
		bypassOnce.set(key, now() + BYPASS_TTL_MS);
		await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(lastRedirectedPath), { preview: false });
	});

	context.subscriptions.push(onTabs, toggleCmd, reopenLastCmd);

	return {
		isClosing: (tab) => Boolean(tab && closingTabs.has(tab)),
		getLastRedirectedPath: () => lastRedirectedPath,
	};
}

module.exports = {
	SAFE_DEFAULT_EXTS,
	BINARY_EXEC_EXTS,
	DEFAULT_EXCLUDE_FILES,
	normalizeFsPath,
	matchesPattern,
	extractLocalFileUri,
	classifyFile,
	buildSpawnSpec,
	register,
};
