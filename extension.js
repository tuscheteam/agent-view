const vscode = require('vscode');
// Before everything else, and not in activate(): VS Code calls that seconds
// later in a busy start, and Claude Code has read its own file by then.
const remoteClaude = require('./remoteClaude');
remoteClaude.prepare();
const chatsView = require('./chatsView');
const modelRouter = require('./modelRouter');
const claudePatch = require('./claudePatch');
const externalFiles = require('./externalFiles');

// Buttons live in the OPEN EDITORS pane header (MenuId.ViewTitle, scoped by the
// `view` context key each ViewPane sets to its own id). The per-row right-click
// menu is MenuId.OpenEditorsContext, which VS Code does not expose to
// extensions — so every action here targets the ACTIVE editor. Click a row
// first, then the button.
//
// The pin/unpin pair is two commands rather than one toggle because VS Code
// ships no toggle command; the buttons swap via the built-in
// `activeEditorIsPinned` context key in package.json.
async function forwardCommand(id) {
	try {
		await vscode.commands.executeCommand(id);
	} catch (err) {
		vscode.window.showErrorMessage(`Could not run ${id} — ${err.message}`);
	}
}

function activate(context) {
	const forward = (id) => () => forwardCommand(id);

	// The log opens with the chats panel; what comes before goes into it then.
	const early = [];
	let log = (line) => { early.push(line); console.log(`[agent-view] ${line}`); };
	const logLine = (line) => log(line);

	// What prepare() above could not do without the context.
	let remotePanel = null;
	try { remotePanel = remoteClaude.register(context, logLine); } catch (err) { console.error('[agent-view] remote chats stay in the terminal', err); }

	context.subscriptions.push(
		// openEditorsTools.newClaudeChat and .newCodexChat are registered in
		// chatsView.js — both must place the new tab in its agent's column,
		// which needs the column helpers there. A bare forward opened the chat
		// in whatever group happened to be active.
		// Called without arguments on purpose: the built-ins resolve the active
		// editor themselves, and forwarding the view's menu args misresolves them.
		vscode.commands.registerCommand('openEditorsTools.pin', forward('workbench.action.pinEditor')),
		vscode.commands.registerCommand('openEditorsTools.unpin', forward('workbench.action.unpinEditor'))
	);

	// Optional redirect of local file tabs to external OS apps (opt-in).
	// Registered before bumpActiveEditorToTop so tabs we are closing right away
	// are never reordered first.
	let externalFilesHandle = null;
	try { externalFilesHandle = externalFiles.register(context, logLine); } catch (err) {
		console.error('[agent-view] externalFiles failed to start', err);
	}

	// Most-recently-used ordering. VS Code has none: explorer.openEditors.sortOrder
	// only offers editorOrder / alphabetical / fullPath, and unpinning changes
	// nothing here — pinned editors are merely forced to the front of the group.
	// So we do it by hand, sliding whatever you just activated to the top.
	let moving = false;
	const bumpActiveEditorToTop = async () => {
		if (moving || chatsView.isRevealing()) return;
		if (!vscode.workspace.getConfiguration('openEditorsTools').get('recentFirst')) return;

		const group = vscode.window.tabGroups.activeTabGroup;
		const tab = group && group.activeTab;
		// Pinned tabs keep their own hand-sorted block at the top — leave them be.
		if (!tab || tab.isPinned) return;
		if (externalFilesHandle && externalFilesHandle.isClosing(tab)) return;

		const index = group.tabs.indexOf(tab);
		if (index <= 0) return;

		moving = true;
		try {
			// Overshooting is safe: the move clamps at the pinned block's boundary,
			// so an unpinned tab lands directly below the last pinned one.
			await vscode.commands.executeCommand('moveActiveEditor', { to: 'left', by: 'tab', value: index });
		} catch (err) {
			// Bad argument shape would fire on every single tab switch. Disarm.
			await vscode.workspace.getConfiguration('openEditorsTools')
				.update('recentFirst', false, vscode.ConfigurationTarget.Global);
			vscode.window.showErrorMessage(`Open Editors Tools: recent-first ordering failed (${err.message}). Setting turned off.`);
		} finally {
			moving = false;
		}
	};

	context.subscriptions.push(
		vscode.window.tabGroups.onDidChangeTabs(bumpActiveEditorToTop),
		vscode.window.tabGroups.onDidChangeTabGroups(bumpActiveEditorToTop)
	);

	// The CHATS tree — per-chat last activity, context size and API-equivalent
	// cost, read out of Claude Code's own session transcripts.
	try {
		({ log, beforeWindowGoes } = chatsView.register(context, remotePanel));
		early.splice(0).forEach((line) => log(line));
	} catch (err) {
		// Not rethrown: a failed activation gets no deactivate(), and the
		// router below needs its shutdown to remove the environment entry.
		console.error('[agent-view] chats panel failed to start', err);
		vscode.window.showErrorMessage(`Agent View: the chats panel failed to start (${err && err.message ? err.message : err}).`);
	}

	// Opt-in router that lets a Claude Code chat switch to OpenRouter models.
	// It registers even when the panel failed, because its startup pass is
	// what removes an environment entry a crashed window left behind.
	routerHandle = modelRouter.register(context, log, context.extension && context.extension.packageJSON
		? context.extension.packageJSON.version : '0');

	// Re-offers the "deepseek" subagent patch after a Claude Code update.
	try { claudePatch.register(context, log); } catch (err) { console.error('[agent-view] claude patch check failed to start', err); }
}

let routerHandle = null;
let beforeWindowGoes = null;

// The chats that work right now are noted for the next start of the window,
// and the router's ANTHROPIC_BASE_URL entry must not outlive this one.
async function deactivate() {
	const noted = beforeWindowGoes ? Promise.resolve().then(beforeWindowGoes).catch((err) => console.error('[agent-view] could not note the working chats', err)) : null;
	await Promise.all([noted, routerHandle ? routerHandle.shutdown() : null]);
}

module.exports = { activate, deactivate };
