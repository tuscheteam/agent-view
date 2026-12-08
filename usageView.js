const vscode = require('vscode');
const crypto = require('crypto');
const { formatReset } = require('./usage');

// The usage rows as a webview rather than tree rows, because a TreeItem's
// description is plain theme-coloured text — there is no way to paint a bar in
// a product's own colour. Fills are each product's CI, taken from the logo
// files this extension already ships, so nothing new is invented:
//   Claude  #D97757  (the fill in resources/claude.svg)
//   Codex   white    (resources/codex.svg ships white; it only needs a darker
//                     value on light themes, where white would vanish)
const CLAUDE_FILL = '#D97757';
const CODEX_FILL_DARK = '#FFFFFF';
const CODEX_FILL_LIGHT = '#8E8E8E';
// Taken from resources/antigravity.svg (Google / Antigravity blue).
const ANTIGRAVITY_FILL = '#4285F4';

class UsageViewProvider {
	constructor(usage, log) {
		this.usage = usage;
		this.view = null;
		// Injected by register(). A blank panel used to be indistinguishable
		// from a panel that never got asked to draw, which is a bad place to
		// debug from — every step now says what it did.
		this.log = log || (() => {});
		// Set by register(): the Leaderboard view takes the bars over while this
		// one is not showing, so it needs to hear about every change.
		this.onVisibilityChange = null;
	}

	resolveWebviewView(webviewView) {
		this.view = webviewView;
		webviewView.webview.options = { enableScripts: true };
		this.log('usage view resolved');
		// A view can be resolved while hidden and again when shown; both paths
		// have to paint, or the panel keeps whatever emptiness it started with.
		webviewView.onDidChangeVisibility(() => {
			this.log(`usage view visibility: ${webviewView.visible}`);
			if (webviewView.visible) this.render();
			if (this.onVisibilityChange) this.onVisibilityChange();
		});
		webviewView.onDidDispose(() => {
			this.view = null;
			if (this.onVisibilityChange) this.onVisibilityChange();
		});
		this.render();
	}

	render() {
		if (!this.view) { this.log('render skipped: view not resolved yet'); return; }
		let claude = null;
		let codex = null;
		let antigravity = null;
		try {
			claude = this.usage.get('claude');
			codex = this.usage.get('codex');
			antigravity = this.usage.get('antigravity');
			this.view.webview.html = this._html(claude, codex, antigravity);
			this.log(`rendered claude=${describe(claude)} codex=${describe(codex)} antigravity=${describe(antigravity)}`);
		} catch (err) {
			// Whatever went wrong, say so in the panel. An empty webview reads
			// as "this feature is broken" and carries no way to find out why.
			this.log(`render failed: ${err && err.stack ? err.stack : err}`);
			try {
				this.view.webview.html = `<!DOCTYPE html><html><body style="font:12px var(--vscode-font-family);color:var(--vscode-errorForeground);padding:8px">`
					+ `Usage could not be drawn: ${escapeHtml(String(err && err.message ? err.message : err))}`
					+ `</body></html>`;
			} catch (_) { /* the view went away mid-render */ }
		}
	}

	// True only while the pane is expanded and on screen: a collapsed or hidden
	// view reports visible = false, and a view hidden from the context menu is
	// never resolved at all.
	isVisible() { return !!(this.view && this.view.visible); }

	// The bars as an embeddable piece — a stylesheet fragment and the markup —
	// for the Leaderboard webview, which shows them while this view is
	// collapsed or hidden. Every selector is scoped under .usage and the two
	// class names both sheets used (.row, .name) are .urow/.uname here.
	block() {
		const page = this._html(this.usage.get('claude'), this.usage.get('codex'), this.usage.get('antigravity'));
		const css = /<style[^>]*>([\s\S]*?)<\/style>/.exec(page)[1].replace(/\tbody \{[\s\S]*?\n\t\}\n/, '');
		const html = /<body>\n([\s\S]*?)\n<\/body>/.exec(page)[1];
		return { css, html };
	}

	_html(claude, codex, antigravity = null) {
		const nonce = crypto.randomBytes(16).toString('base64');
		const csp = `default-src 'none'; style-src 'nonce-${nonce}';`;

		// Bar widths ride in generated classes rather than style="width:N%",
		// because a CSP nonce covers <style> elements but NOT inline style
		// attributes — those need 'unsafe-inline'. With the attribute silently
		// dropped, every bar renders full width and reads as 100% used.
		const widths = new Set();
		const list = [
			this._row('Claude', 'claude', accountBars(claude), widths),
			this._row('Codex', 'codex', codex, widths),
		];
		if (antigravity && !antigravity.unavailable) {
			list.push(this._row('Antigravity', 'antigravity', antigravity, widths));
		}
		const rows = list.join('\n');
		const widthRules = [...widths].map((w) => `.usage .w${w} { width: ${w}%; }`).join('\n\t');

		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style nonce="${nonce}">
	/* VS Code injects padding: 0 20px on body from inside @layer vscode-default,
	   so an unlayered rule wins regardless of specificity. */
	body {
		padding: 10px 12px;
		margin: 0;
		font-family: var(--vscode-font-family);
		font-size: var(--vscode-font-size);
		color: var(--vscode-foreground);
	}
	${usageRules()}
	${widthRules}
</style>
</head>
<body>
<div class="usage">
${rows}
</div>
</body>
</html>`;
	}

	_row(name, cls, usage, widths) {
		return usageRow(name, cls, usage, widths);
	}
}

// The bar rules, scoped under .usage. The Accounts panel draws its bars with
// the same rules and markup, so both panels read alike.
function usageRules() {
	return `.usage .urow + .urow { margin-top: 10px; }
	.usage .head {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 8px;
		margin-bottom: 3px;
	}
	.usage .uname { font-weight: 600; }
	/* One line per window: which window, how full, how much, when it resets.
	   Stacked bars with a single shared caption underneath read as one number
	   and left you guessing which bar was the 5-hour one. */
	.usage .win {
		display: grid;
		grid-template-columns: 3.6em 1fr 2.6em 2.4em;
		align-items: center;
		column-gap: 6px;
		line-height: 1.7;
	}
	.usage .win .label { color: var(--vscode-descriptionForeground); }
	.usage .win .pct { text-align: right; font-variant-numeric: tabular-nums; }
	/* Secondary text differs by colour alone, at the panel's own size, as in
	   VS Code's trees: 0.9em made 11.7px out of the default 13px. */
	.usage .win .reset {
		text-align: right;
		color: var(--vscode-descriptionForeground);
	}
	.usage .sub { color: var(--vscode-descriptionForeground); }
	/* Spans, not divs, so they sit in the grid row — which means they need an
	   explicit display or they collapse to inline height. */
	.usage .track {
		display: block;
		height: 6px;
		border-radius: 3px;
		background: var(--vscode-input-background);
		overflow: hidden;
	}
	.usage .fill { display: block; height: 100%; border-radius: 3px; }
	.usage .claude .fill { background: ${CLAUDE_FILL}; }
	.usage .codex .fill { background: ${CODEX_FILL_DARK}; }
	/* White disappears on a light theme; fall back to the logo's own grey. */
	body.vscode-light .usage .codex .fill { background: ${CODEX_FILL_LIGHT}; }
	.usage .antigravity .fill { background: ${ANTIGRAVITY_FILL}; }
	.usage .muted { color: var(--vscode-descriptionForeground); }
	/* The clock right of an account name (Accounts panel): the note about its
	   figures sits in the clock's tooltip instead of a line under the bars.
	   The auto margin keeps the plan at the right edge. */
	.usage .head .info {
		flex: none;
		align-self: center;
		display: inline-flex;
		margin-right: auto;
		color: var(--vscode-descriptionForeground);
	}
	.usage .head .info svg { width: 14px; height: 14px; pointer-events: none; }`;
}

// Lucide "clock" (lucide-static 1.53.0, ISC licence).
const CLOCK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>';

// The note a row's figures carry, or null: why there is no figure, or how old
// the figure is and why it does not update.
function infoText(usage) {
	if (!usage) return null;
	if (usage.error) return failureText(usage);
	if (!usage.note) return null;
	const age = usage.stale && usage.stale.since ? ago(usage.stale.since) : null;
	return age && age !== 'just now' ? `Read ${age} ago. ${usage.note}` : usage.note;
}

function infoClock(text) {
	return `<span class="info" role="img" aria-label="${escapeHtml(text)}" title="${escapeHtml(text)}">${CLOCK_SVG}</span>`;
}

// One product's (or account's) bars. widths collects the bar widths the
// caller turns into .wN rules. opts.infoIcon (Accounts panel): the note goes
// into a clock beside the name instead of a line of its own.
function usageRow(name, cls, usage, widths, opts = {}) {
	const raw = opts.infoIcon ? infoText(usage) : null;
	// opts.maskInfo (names hidden): an address quoted in the note keeps its shape only.
	const info = raw && opts.maskInfo ? opts.maskInfo(raw) : raw;
	const clock = info ? infoClock(info) : '';
	if (!usage) return `<div class="urow ${cls}"><div class="head"><span class="uname">${name}</span><span class="muted">checking…</span></div></div>`;
	if (usage.error && opts.infoIcon) return `<div class="urow ${cls}"><div class="head"><span class="uname">${name}</span>${clock}</div></div>`;
	if (usage.error) return `<div class="urow ${cls}"><div class="head"><span class="uname">${name}</span></div><div class="sub">${escapeHtml(failureText(usage))}</div></div>`;
	if (!usage.windows.length) return `<div class="urow ${cls}"><div class="head"><span class="uname">${name}</span><span class="muted">no limits reported</span></div></div>`;

	const now = Date.now();
	const lines = usage.windows
		.map(([label, w]) => {
			// A window whose first figure is still to come (an account's Fable
			// week before its first Fable reply): the label and an empty track.
			if (w && w.pending) {
				return `<div class="win" title="${escapeHtml(label)} window · no figure yet">
	<span class="label">${escapeHtml(label)}</span>
	<span class="track"></span>
	<span class="pct"></span>
	<span class="reset"></span>
</div>`;
			}
			// Stale bars outlive their window: past its reset the window is
			// empty, not "97 % due".
			const over = !!w.resetsAt && w.resetsAt <= now;
			const pct = over ? 0 : clamp(w.pct);
			widths.add(pct);
			const reset = !over && w.resetsAt ? formatReset(w.resetsAt) : '';
			// A model's own week comes only with that model's replies, so its
			// figure can be older than the weekly bar above it.
			const seen = w.scoped && w.seenAt && now - w.seenAt > 60 * 60 * 1000 ? ` · read ${ago(w.seenAt)} ago` : '';
			// title= gives a native tooltip, which spells out what the
			// right-hand column means without spending a line on it.
			const tip = (over ? ` · reset ${ago(w.resetsAt)} ago` : `${reset ? ` · resets in ${reset}` : ''}`) + seen;
			return `<div class="win" title="${escapeHtml(label)} window · ${pct}% used${escapeHtml(tip)}">
	<span class="label">${escapeHtml(label)}</span>
	<span class="track"><span class="fill w${pct}"></span></span>
	<span class="pct">${pct}%</span>
	<span class="reset">${escapeHtml(reset)}</span>
</div>`;
		})
		.join('\n');

	// No line under the bars for a lookup that merely waited: the age and
	// the next try stay in the row tooltip, where they explain the numbers
	// without reading as a defect on a healthy panel. A caller's note (the
	// /login row while an added account runs, whose token cannot renew) gets
	// a line with the figure's age, or the clock with opts.infoIcon.
	const note = usage.note && !opts.infoIcon ? `\n<div class="sub">${escapeHtml(infoText(usage))}</div>` : '';
	return `<div class="urow ${cls}">
<div class="head"><span class="uname">${name}</span>${clock}<span class="sub" title="${escapeHtml(usage.stale ? staleText(usage.stale) : usage.plan || '')}">${escapeHtml(usage.plan || '')}</span></div>
${lines}${note}
</div>`;
}

// The Usage panel's Claude row keeps the account-wide bars; a model's own bar
// (Fable) shows in the Accounts panel only.
function accountBars(usage) {
	if (!usage || !Array.isArray(usage.windows) || !usage.windows.some(([, w]) => w && w.scoped)) return usage;
	return { ...usage, windows: usage.windows.filter(([, w]) => !(w && w.scoped)) };
}

// "as of 12m · rate-limited, next try in 6m": the bars are the last good
// answer, and the line says how old they are and when the next lookup runs.
function staleText(stale) {
	const age = stale.since ? ago(stale.since) : null;
	const why = stale.status === 429 ? 'rate-limited'
		: stale.auth && !stale.status ? 'waiting for a fresh Claude token'
			: stale.auth ? `lookup refused (${stale.status})` : 'lookup failed';
	const next = nextTry(stale.retryAt);
	return [age ? `as of ${age}` : null, next ? `${why}, ${next}` : why].filter(Boolean).join(' · ');
}
function failureText(usage) {
	const next = nextTry(usage.retryAt);
	const text = usage.status === 429 ? 'Anthropic rate-limits the usage check'
		: usage.auth && usage.status ? `Anthropic refused the usage check (${usage.status})` : usage.error;
	return next ? `${text} · ${next}` : text;
}
function nextTry(at) {
	const left = at ? formatReset(at) : null;
	if (!left) return null;
	return left === 'due' ? 'next try soon' : `next try in ${left}`;
}
function ago(ms) {
	const mins = Math.round((Date.now() - ms) / 60000);
	if (mins < 1) return 'just now';
	if (mins < 60) return `${mins}m`;
	const hours = Math.round(mins / 60);
	return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

function clamp(pct) {
	return Math.max(0, Math.min(100, Number(pct) || 0));
}

function describe(usage) {
	if (!usage) return 'pending';
	if (usage.unavailable) return 'unavailable';
	if (usage.error) return `error(${usage.error})`;
	return `${usage.windows.length} window(s)${usage.stale ? ' stale' : ''}`;
}

function escapeHtml(text) {
	return String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

module.exports = { UsageViewProvider, usageRow, usageRules, infoText, accountBars, escapeHtml, CLAUDE_FILL, ANTIGRAVITY_FILL };
