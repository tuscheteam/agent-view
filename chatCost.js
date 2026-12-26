// What the tokens of a Claude Code chat would cost at the list prices of the
// API. tools/remote-holder.js counts the tokens of a transcript (the same code
// runs on the other machines); the prices stand here.
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { UsageCount, answerOf } = require('./tools/remote-holder');
const { resolveAliasedModel } = require('./router');

// USD per million tokens, from
// platform.claude.com/docs/en/about-claude/pricing (read 2026-12-26). Cache
// reads bill at 0.1x input unless the model has its own price; cache writes at
// 1.25x for the 5-minute TTL and 2x for the 1-hour one.
const CACHE_READ = 0.1;
const CACHE_WRITE_5M = 1.25;
const CACHE_WRITE_1H = 2;
// Processing in the US only (inference_geo "us") bills everything at 1.1x.
const US_ONLY = 1.1;
// One web search, on top of its tokens.
const WEB_SEARCH = 0.01;

// cacheRead, where set, is the model's own cache-read price; others read at
// CACHE_READ x input. fast is the factor of fast mode on every price; a model
// without it has no list price in fast mode. long holds the higher prices of
// a request whose whole prompt, cache included, is over that many tokens
// (answerOf in tools/remote-holder.js knows the one limit there is).
const PRICING = {
	'claude-fable-5-2': { in: 8, out: 40, cacheRead: 0.2, fast: 2, ctx: 1000000 },
	'claude-fable-5-1': { in: 10, out: 50, cacheRead: 0.25, ctx: 1000000 },
	'claude-fable-5': { in: 10, out: 50, ctx: 1000000 },
	'claude-mythos-5-2': { in: 8, out: 40, cacheRead: 0.2, fast: 2, ctx: 1000000 },
	'claude-mythos-5-1': { in: 10, out: 50, cacheRead: 0.25, ctx: 1000000 },
	'claude-mythos-5': { in: 10, out: 50, ctx: 1000000 },
	'claude-opus-5-6': { in: 4, out: 20, cacheRead: 0.2, fast: 2, ctx: 1000000 },
	'claude-opus-5-5': { in: 4, out: 20, cacheRead: 0.2, fast: 2, ctx: 1000000 },
	'claude-opus-5': { in: 5, out: 25, fast: 2, ctx: 1000000 },
	'claude-opus-4-8': { in: 5, out: 25, ctx: 1000000 },
	'claude-opus-4-7': { in: 5, out: 25, ctx: 1000000 },
	'claude-opus-4-6': { in: 5, out: 25, ctx: 1000000 },
	'claude-opus-4-5': { in: 5, out: 25, ctx: 200000 },
	'claude-opus-4-1': { in: 15, out: 75, ctx: 200000 },
	'claude-opus-4': { in: 15, out: 75, ctx: 200000 },
	'claude-sonnet-5-6': { in: 2, out: 10, cacheRead: 0.1, ctx: 1000000 },
	'claude-sonnet-5-5': { in: 2, out: 10, cacheRead: 0.1, ctx: 1000000 },
	'claude-sonnet-5': { in: 2, out: 10, ctx: 1000000 },
	'claude-sonnet-4-6': { in: 3, out: 15, ctx: 1000000 },
	'claude-sonnet-4-5': { in: 3, out: 15, ctx: 1000000 },
	'claude-sonnet-4': { in: 3, out: 15, ctx: 200000 },
	'claude-haiku-5-5': { in: 0.1, out: 0.5, ctx: 1000000, long: { over: 100000, in: 0.5, out: 2.5 } },
	'claude-haiku-4-5': { in: 1, out: 5, ctx: 200000 },
};
const DEFAULT_CONTEXT = 1000000;

// The entry of a model, or undefined: a model that is not in the list has no
// price here. A new model must never borrow the price of an older one, so what
// follows the known name may only be a date, a version or a context mark
// ("claude-fable-5-20260609", "claude-opus-5-6[1m]", "...-20260609-v1:0").
// Another provider has the name further in ("us.anthropic.claude-opus-5-6",
// "anthropic/claude-opus-4.5").
function ratesFor(model) {
	const id = String(model || '');
	if (isRoutedModel(id)) return undefined;
	if (!rowOf.has(id)) rowOf.set(id, findRow(id));
	return rowOf.get(id);
}
const rowOf = new Map();
function findRow(id) {
	const at = id.indexOf('claude-');
	if (at < 0) return undefined;
	const name = id.slice(at).replace(/(\d)\.(\d)/g, '$1-$2').replace(/([-@]\d{8}|-latest)?(-v\d+(:\d+)?)?(\[\w+\])?$/, '');
	return Object.hasOwn(PRICING, name) ? PRICING[name] : undefined;
}
const contextLimitOf = (model) => (ratesFor(model) || { ctx: DEFAULT_CONTEXT }).ctx;

// A model the router serves (OpenRouter, reached through the model router):
// listed in modelRouter.pickerModels, or an older id the router maps to a
// listed one (deepseek/deepseek-v4.1-flash runs on 1214 since 2026-12-19).
// Other "vendor/model" ids (OpenRouter used directly, Bedrock ARNs) price as
// the Claude model they name (ratesFor).
function isRoutedModel(model) {
	if (!model || !model.includes('/')) return false;
	let list = ['deepseek/deepseek-v4-flash-0731'];
	try { list = vscode.workspace.getConfiguration('openEditorsTools').get('modelRouter.pickerModels', list); } catch (_) { /* tests without config */ }
	const bare = model.replace(/\[1m\]$/i, '');
	return Array.isArray(list) && (list.includes(bare) || list.includes(resolveAliasedModel(bare)));
}

// The router appends one JSON line per OpenRouter reply: { id, cost, ... }.
// Only the bytes after the last read are parsed, so a long session never
// re-reads the whole log (a chat relay and the parse run on this thread).
const ROUTER_LEDGER = path.join(os.homedir(), '.agent-view', 'router-usage.jsonl');
const routerLedger = { mtimeMs: -1, size: 0, ino: -1, costs: new Map() };
function routerCosts() {
	let stat;
	try { stat = fs.statSync(ROUTER_LEDGER); } catch (_) { routerLedger.costs.clear(); routerLedger.mtimeMs = 0; routerLedger.size = 0; routerLedger.ino = -1; return routerLedger; }
	if (stat.mtimeMs === routerLedger.mtimeMs && stat.size === routerLedger.size && (stat.ino === undefined || stat.ino === routerLedger.ino)) return routerLedger;
	// The file was replaced (rotated): its bytes have nothing to do with the
	// offsets we hold. Start over.
	if (stat.ino !== undefined && routerLedger.ino !== -1 && stat.ino !== routerLedger.ino) { routerLedger.costs.clear(); routerLedger.size = 0; }
	routerLedger.ino = stat.ino === undefined ? routerLedger.ino : stat.ino;
	let fd = null;
	const tally = (lines) => {
		for (const line of lines) {
			if (!line) continue;
			try {
				const r = JSON.parse(line);
				if (r && r.id && typeof r.cost === 'number') routerLedger.costs.set(r.id, r.cost);
			} catch (_) { /* half-written line */ }
		}
	};
	try {
		// Read from the last offset: earlier bytes are already in the map.
		fd = fs.openSync(ROUTER_LEDGER, fs.constants.O_RDONLY);
		if (routerLedger.size > stat.size) { routerLedger.costs.clear(); routerLedger.size = 0; }
		const buf = Buffer.alloc(stat.size - routerLedger.size);
		if (buf.length) {
			fs.readSync(fd, buf, 0, buf.length, routerLedger.size);
			// Only up to the last newline: a half-written tail line must stay
			// in the pending range or its cost is lost for good when the next
			// chunk arrives.
			const text = buf.toString('utf8');
			const lastLf = text.lastIndexOf('\n');
			const consumed = lastLf >= 0 ? routerLedger.size + lastLf + 1 : routerLedger.size;
			tally(text.slice(0, lastLf >= 0 ? lastLf + 1 : 0).split('\n'));
			routerLedger.size = consumed;
		}
	} catch (_) {
		try { if (fd) fs.closeSync(fd); } catch (__) { /* none */ }
		// Older Node runtimes lack openSync/readSync: fall back to a full read.
		try { routerLedger.costs.clear(); tally(fs.readFileSync(ROUTER_LEDGER, 'utf8').split('\n')); }
		catch (_) { return routerLedger; }
	}
	try { fs.closeSync(fd); } catch (_) { /* none */ }
	routerLedger.mtimeMs = stat.mtimeMs;
	routerLedger.size = stat.size;
	return routerLedger;
}
const billOf = (id) => routerCosts().costs.get(id);

// What the answers under one key cost (answerOf), or undefined without a price.
function priceOf(key, t) {
	const [model, flags] = key.split('|');
	const [, input, output, read, write5m, write1h] = t;
	if (!(input || output || read || write5m || write1h)) return 0; // "<synthetic>": no request
	const listed = ratesFor(model);
	if (!listed || (flags.includes('f') && !listed.fast)) return undefined;
	const rates = listed.long && flags.includes('l') ? listed.long : listed;
	const readRate = typeof rates.cacheRead === 'number' ? rates.cacheRead : rates.in * CACHE_READ;
	return (input * rates.in
		+ output * rates.out
		+ read * readRate
		+ write5m * rates.in * CACHE_WRITE_5M
		+ write1h * rates.in * CACHE_WRITE_1H) / 1000000
		* (flags.includes('f') ? listed.fast : 1) * (flags.includes('u') ? US_ONLY : 1);
}

// Cost and tokens of a UsageCount. The bill of an OpenRouter answer often
// lands in the router's log after the transcript record, so it is looked up
// each time. unpriced names what has no price: model -> answers.
function resultOf(count) {
	const totals = { input: 0, output: 0, cacheRead: 0, write5m: 0, write1h: 0 };
	const unpriced = {};
	let cost = count.billed + count.searches * WEB_SEARCH;
	let messages = 0;
	let routed = false;
	const add = (key, t, id) => {
		messages += t[0];
		totals.input += t[1];
		totals.output += t[2];
		totals.cacheRead += t[3];
		totals.write5m += t[4];
		totals.write1h += t[5];
		if (key.endsWith('b')) { routed = true; return; } // in count.billed
		const slash = key.includes('/');
		const billed = slash && id ? billOf(id) : undefined;
		if (billed !== undefined || (slash && isRoutedModel(key.split('|')[0]))) routed = true;
		const usd = billed !== undefined ? billed : priceOf(key, t);
		if (usd !== undefined) cost += usd;
		else { const [model, flags] = key.split('|'); const name = `${model || 'an unnamed model'}${flags.includes('f') && ratesFor(model) ? ' in fast mode' : ''}`; unpriced[name] = (unpriced[name] || 0) + t[0]; }
	};
	for (const [key, t] of Object.entries(count.sums)) add(key, t, null);
	if (count.first && !count.fork) add(count.first[1], count.first[2], count.first[0]);
	for (const [id, a] of count.byId) add(a.key, a.t, id);
	return { totals, cost, messages, routed, unpriced, copied: count.copied, searches: count.searches };
}

// A subagent whose answers are all copies is counted in the other chat.
const isOwn = (r) => r.messages > 0 || !r.copied;

// Tokens and cost of one answer.
function usageContribution(message) {
	const { key, t } = answerOf(message);
	const count = new UsageCount({ first: [message.id, key, t] });
	const r = resultOf(count);
	return { ...r.totals, cost: r.cost, routed: r.routed, unpriced: r.unpriced };
}

// Several results as one.
function sumOf(list) {
	const out = { cost: 0, messages: 0, unpriced: {} };
	for (const r of list) {
		out.cost += r.cost || 0;
		out.messages += r.messages || 0;
		for (const [model, n] of Object.entries(r.unpriced || {})) out.unpriced[model] = (out.unpriced[model] || 0) + n;
	}
	return out;
}

// The subagents of a remote chat (UsageCount.save each) as one count, which
// nobody counts on from here, and their number.
const ownSubagents = (list) => list.filter((saved) => isOwn(resultOf(new UsageCount(saved)))).length;
function mergeCounts(list) {
	const all = new UsageCount();
	for (const c of list.map((saved) => new UsageCount(saved))) {
		for (const [key, t] of Object.entries(c.sums)) all.sum({ key, t });
		for (const a of c.byId.values()) all.sum(a);
		if (c.first && !c.fork) all.sum({ key: c.first[1], t: c.first[2] });
		all.searches += c.searches;
	}
	return all.save();
}

function formatCost(usd) {
	if (!usd) return '$0';
	return usd < 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(usd < 100 ? 2 : 0)}`;
}
// A cost in words, with what has no price. brief: for the grey text of a row.
function costText({ cost, unpriced }, brief = false) {
	const models = Object.keys(unpriced || {});
	if (!models.length) return formatCost(cost);
	if (brief) return `${cost ? `${formatCost(cost)} + ` : ''}unknown price`;
	const why = models.map((m) => (isRoutedModel(m) ? `no bill yet for ${m}` : `no price known for ${m}`)).join(', ');
	return cost ? `${formatCost(cost)} + unknown (${why})` : `unknown (${why})`;
}

module.exports = { PRICING, WEB_SEARCH, ratesFor, contextLimitOf, isRoutedModel, routerCosts, billOf, resultOf, sumOf, mergeCounts, isOwn, ownSubagents, usageContribution, formatCost, costText, UsageCount };
