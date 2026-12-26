'use strict';
// Whether a chat worked with files of a private folder: such a chat never
// leaves the machine. A workspace names these folders in .agent-view.json at
// its root: { "privateFolders": ["finance"] }.
//
// Rules, listings and ignore files name a private folder too, so its name alone
// counts for nothing. Two answers:
//   'worked'  a tool was pointed at it, the chat stood in it, an order to a
//             subagent sends one there, or a search printed lines of a file in it
//   'named'   the output of a tool names a file in it: the raw transcript stays,
//             the readable version may go
const fs = require('fs');
const path = require('path');

const FILE = '.agent-view.json';
// -> the names, or null when no workspace says anything about it
function privateFolders(roots) {
	let out = null;
	for (const root of roots) {
		let text = null;
		try { text = fs.readFileSync(path.join(root, FILE), 'utf8'); } catch (err) { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue; throw err; }
		const list = JSON.parse(text.replace(/^\uFEFF/, '')).privateFolders;
		if (!Array.isArray(list)) continue;
		out = [...new Set([...(out || []), ...list.map((x) => String(x).trim()).filter((x) => /^[\w. -]+$/.test(x))])];
	}
	return out;
}

// "never open n26/": the word stands before the folder in the same part of the
// sentence. "n26/ is private": it stands right behind it.
const BEFORE = /\b(?:never|not|no|none|neither|except|exclud\w*|without|skip\w*|ignor\w*|leave|avoid|nie|niemals|nicht|kein\w*|ohne|au(?:ß|ss)er)\b|n't\b/i;
const BEHIND = /^[`"'\\/\s.]*(?:(?:folder|directory|ordner)\s+)?(?:\(?\s*(?:never|not|nie|nicht)\b|(?:is|are|ist|sind|holds?|contains?|which|that|enth\w*|stays?|remains?|bleib\w*|must|may|darf|soll)\b)/i;
const OUTSIDE = /\b(?:out of scope|off[- ]limits|forbidden|tabu)\b/i;
const LISTED = /(?:[\s,]+(?:(?:and|or|und|oder)\s+)?[`"']?[\w.-]+[\\/][\w.\\/-]*[`"']?)+[\s,]*(?:(?:and|or|und|oder)\s+)?[`"']?$/i;
const FILTER = /^(?:-exclude|--exclude(?:-dir|-from)?|--ignore(?:-dir)?|-notlike|-notmatch|-ne|-x)$/i;
const SEARCH = /^(?:e?grep|fgrep|zgrep|rg|ag|findstr|select-string|sls)(?:\.exe)?$/i;
const SAYS = /^(?:echo|printf|gh|write-(?:host|output))$/i;
const TELLS = /^(?:Agent|Task|SendMessage|Workflow|Skill)$/;
const PATHS = ['file_path', 'notebook_path', 'path', 'filename', 'displayPath'];
const AT = /^(?:command|cmd|commandline|absolutepath|targetfile|searchpath|searchdirectory|directorypath|file_?path|path|workdir|cwd)$/i;

function rules(folders, roots = []) {
	if (!folders || !folders.length) return { names: () => false, of: () => null, line: () => null, inside: () => false };
	const any = folders.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
	const WORD = new RegExp(`(?<![\\w-])(?:${any})(?![\\w-])`, 'i');
	const IN = new RegExp(`(?:^|[\\\\/])(?:${any})(?:[\\\\/]|$)`, 'i');
	const NAMED = new RegExp(`(?<![\\w-])(${any})[\\\\/]+(\\w[^\\\\/\\s:"'\`<>|*?,;)]*)((?:[\\\\/]+[^\\\\/\\s:"'\`<>|*?,;)]+)*)(:)?`, 'gi');
	const CD = new RegExp(`(?:\\bcd|\\b(?:Set|Push)-Location|\\bpushd|\\bgit\\s+-C)\\s+(?:-\\w+\\s+)?["']?(?:[^\\s"';&|]*[\\\\/])?(?:${any})(?=[\\\\/"'\\s;&|)]|$)`, 'i');
	const CODE = new RegExp(`["'\\\\/](?:${any})["'\\\\/]`, 'i');
	const SENT = new RegExp(`(?:\\b(?:folder|directory|dir|ordner|verzeichnis|in|from|under|aus|im|unter)\\s+["'\`]?(?:[^\\s"'\`]*[\\\\/])?(?:${any})(?![\\w-]))|(?<![\\w-])(?:${any})[\\\\/](?!\\w)`, 'gi');
	const MENTION = new RegExp(`@["']?(?:[^\\s"']*[\\\\/])?(?:${any})[\\\\/]`, 'i');
	const SELECTED = new RegExp(`<ide_selection>[^\\n]*?[\\\\/](?:${any})[\\\\/]`, 'i');

	const listings = new Map();
	// A name counts when the folder really has such a file. Where the folder is
	// not on this machine every name counts.
	const there = (cwd, folder, name) => {
		for (const root of [...roots, cwd].filter(Boolean)) {
			const dir = path.join(root, folder);
			if (!listings.has(dir)) { let names = null; try { names = new Set(fs.readdirSync(dir).map((n) => n.toLowerCase())); } catch (_) { /* not here */ } listings.set(dir, names); }
			if (listings.get(dir)) return listings.get(dir).has(name.toLowerCase().replace(/[.]+$/, ''));
		}
		return true;
	};
	const file = (text, cwd) => [...text.matchAll(NAMED)].some((m) => there(cwd, m[1], m[2]));

	function command(cmd, cwd) {
		if (!WORD.test(cmd)) return false;
		if (CD.test(cmd) || file(cmd, cwd)) return true;
		// Texts and small programs inside the command.
		const loose = [];
		const rest = cmd.replace(/<<-?\s*["']?(\w+)["']?[^\n]*\n[\s\S]*?\n\s*\1\b/g, (m) => { loose.push(m); return ' '; })
			.replace(/"[^"]*"|'[^']*'/g, (m) => { if (!/\s/.test(m)) return m; loose.push(m); return IN.test(m.slice(1, -1)) && !/[(){};=]/.test(m) && /^.[\w.:~$-]*[\\/]/.test(m) ? m.replace(/\s/g, '_') : ' "" '; });
		if (/\b(?:python3?|py|node|deno|ruby|perl|pwsh|powershell)\b/i.test(rest) && loose.some((t) => CODE.test(t) && /\b(?:open|read\w*|listdir|scandir|glob|walk|Path|load\w*|import\w*|cat|gc|Get-Content)\b/.test(t))) return true;
		for (const one of rest.match(/(?:"[^"]*"|'[^']*'|[^;|&\n"']|["'])+/g) || []) {
			if (!WORD.test(one)) continue;
			const all = (one.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || []).map((w) => w.replace(/["'`]/g, ''));
			// The folder in a variable: what is done with it stands elsewhere.
			if (all.some((w) => { const v = /^[({]*(?:\$(?:\w+:)?)?\w+=(.+)$/.exec(w); return v && IN.test(v[1]); })) return true;
			const words = all.filter((w) => w && !/^(?:sudo|\w+=.*|[({]+)$/.test(w));
			let prog = path.basename((words.shift() || '').replace(/\\/g, '/'));
			if (/^git$/i.test(prog)) { while (words[0] && words[0].startsWith('-')) words.shift(); prog = words.shift() || ''; if (/^(?:commit|check-ignore|status|add|rm|branch|log|stash|fetch|push)$/.test(prog)) continue; }
			if (SAYS.test(prog)) continue;
			let pattern = SEARCH.test(prog);
			const negated = words.some((w) => /^(?:-not|!|-prune)$/.test(w));
			for (let i = 0; i < words.length; i++) {
				let w = words[i];
				if (FILTER.test(w)) { i++; continue; }
				if (/^--?(?:exclude|ignore)/i.test(w) || /^(?:--glob=)?(?:!|:!|:\(exclude\))/.test(w)) continue;
				if (pattern && /^(?:-e|-Pattern|--regexp)$/i.test(w)) { i++; pattern = false; continue; }
				if (/^-/.test(w)) { const v = /^-[^=]*=(.*)$/.exec(w); if (!v) continue; w = v[1]; } else if (pattern) { pattern = false; continue; }
				if (negated && /^-(?:i?path|i?name|wholename)$/.test(words[i - 1] || '')) continue;
				if (IN.test(w.replace(/[),]+$/, ''))) return true;
			}
		}
		return false;
	}
	const order = (text, cwd) => file(text, cwd) || text.split(/\n|(?<=[.!?;])\s+/).some((s) => !OUTSIDE.test(s) && [...s.matchAll(SENT)].some((m) => {
		if (s[m.index - 1] === '^') return false; // a search pattern
		// One of a list: what stands before the list counts for it too.
		const before = s.slice(0, m.index).replace(LISTED, '');
		const part = /(?:,|\b(?:or|nor|and|oder|und))\s*[`"']?$/i.test(before) ? before : before.split(/[,;()]|\s(?:and|und|but|aber)\s/).pop();
		return !BEFORE.test(part) && !BEHIND.test(s.slice(m.index + m[0].length));
	}));
	const output = (text, cwd) => {
		let found = null;
		for (const m of text.matchAll(NAMED)) if (there(cwd, m[1], m[2])) { if (m[4]) return 'worked'; found = 'named'; }
		return found;
	};
	const textsOf = (content) => (typeof content === 'string' ? [content] : (Array.isArray(content) ? content : []).map((c) => (c && c.type === 'text' ? c.text : '')).filter(Boolean));

	// One record of a Claude transcript.
	function of(row, startCwd) {
		const cwd = row.cwd || startCwd;
		if (IN.test(row.cwd || '')) return 'worked';
		const a = row.attachment;
		if (a && typeof a === 'object') {
			if (PATHS.some((k) => typeof a[k] === 'string' && IN.test(a[k]))) return /opened/.test(a.type || '') ? 'named' : 'worked';
			if (typeof a.prompt === 'string' && (MENTION.test(a.prompt) || SELECTED.test(a.prompt))) return 'worked';
		}
		let found = null;
		const content = row.message ? (typeof row.message.content === 'string' ? [{ type: 'text', text: row.message.content }] : row.message.content) : [];
		for (const b of Array.isArray(content) ? content : []) {
			if (!b) continue;
			if (b.type === 'text' && row.type === 'user' && b.text && (MENTION.test(b.text) || SELECTED.test(b.text))) return 'worked';
			if (b.type === 'tool_use' && b.input) {
				if (PATHS.some((k) => typeof b.input[k] === 'string' && IN.test(b.input[k]))) return 'worked';
				for (const k of b.name === 'Glob' ? ['pattern'] : ['glob']) if (typeof b.input[k] === 'string' && !b.input[k].startsWith('!') && IN.test(b.input[k])) return 'worked';
				if (typeof b.input.command === 'string') { if (command(b.input.command, cwd)) return 'worked'; } else if (TELLS.test(b.name)) {
					for (const v of Object.values(b.input)) if (typeof v === 'string' && WORD.test(v) && order(v, cwd)) return 'worked';
				}
			} else if (b.type === 'tool_result') {
				for (const v of textsOf(b.content)) if (WORD.test(v)) { const r = output(v, cwd); if (r === 'worked') return r; found = r || found; }
			}
		}
		return found;
	}
	// One line of a transcript of another kind (Codex, Antigravity).
	function line(row, raw, cwd) {
		if (!WORD.test(raw)) return null;
		const walk = (v, key, deep) => {
			if (deep > 8 || v == null) return false;
			if (Array.isArray(v)) return AT.test(key) && v.every((x) => typeof x === 'string') ? command(v.join(' '), cwd) || v.some((x) => command(x, cwd)) : v.some((x) => walk(x, key, deep + 1));
			if (typeof v === 'object') return Object.entries(v).some(([k, x]) => walk(x, k, deep + 1));
			if (typeof v !== 'string' || !WORD.test(v)) return false;
			if (AT.test(key)) return IN.test(v) || command(v, cwd);
			if (/^\s*[{[]/.test(v)) { try { return walk(JSON.parse(v), key, deep + 1); } catch (_) { /* a text */ } }
			return /^\*\*\* (?:Add|Update|Delete) File: /m.test(v) && v.split('\n').some((l) => /^\*\*\* \w+ File: /.test(l) && IN.test(l.replace(/^[^:]*: /, '')));
		};
		if (walk(row, '', 0)) return 'worked';
		return /tool|function_call|command/i.test(raw) && file(raw.replace(/\\+/g, '/'), cwd) ? 'worked' : null;
	}
	return { names: (s) => WORD.test(s), of, line, inside: (p) => IN.test(String(p)) };
}

module.exports = { privateFolders, rules, FILE };
