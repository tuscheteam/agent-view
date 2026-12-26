'use strict';
// Whether a chat worked with files of a private folder: such a chat never
// leaves the machine. A workspace names them in .agent-view.json at its root:
//   { "privateFolders": ["finance"], "privateFiles": ["my-bank-notes.md"] }
//
// Rules, listings and ignore files name a private folder too, so its name alone
// counts for nothing. Two answers:
//   'worked'  a tool was pointed at it, the chat stood in it, an order to a
//             subagent sends one there, a program was written that reads it, or a
//             search printed lines of a file in it
//   'named'   the output of a tool names a file in it: the raw transcript stays,
//             the readable version may go
// Where it is not clear, the answer is 'worked'. opened() tells the clear ones
// from the rest: 'folder' when a file there was opened, 'note' for a private
// file elsewhere, null when it was only spoken of.
// aboutMoney() is the second net: it looks at what was said and not at how the
// chat came to know it.
//
// Every rule runs over whole lines of a transcript, up to 16 MB each. So none may
// look through the same characters again and again: no \s*\s*, no (a+b*)+, a
// "from here to anywhere" has a limit, and a run is entered at its start only
// (tests/readchatstest.js, "y").
const fs = require('fs');
const path = require('path');
const { between } = require('./chat-text.cjs');

const FILE = '.agent-view.json';
// -> { folders, files }, or null when no workspace says anything about it
function privateNames(roots) {
	let out = null;
	for (const root of roots) {
		let text = null;
		try { text = fs.readFileSync(path.join(root, FILE), 'utf8'); } catch (err) { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue; throw err; }
		const said = JSON.parse(text.replace(/^\uFEFF/, ''));
		if (!Array.isArray(said.privateFolders)) continue;
		// A path counts by its last part. A name that cannot be used stops
		// everything: without it the folder would count as open.
		const names = (list) => (Array.isArray(list) ? list : []).map((x) => {
			const name = String(x).trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop();
			if (!/^[\p{L}\p{N}_. -]+$/u.test(name)) throw new Error(`${path.join(root, FILE)}: "${x}" is not the name of a folder or a file`);
			return name;
		});
		out = out || { folders: [], files: [] };
		out = { folders: [...new Set([...out.folders, ...names(said.privateFolders)])], files: [...new Set([...out.files, ...names(said.privateFiles)])] };
	}
	return out;
}

// "never open n26/": the word stands before the folder in the same part of the
// sentence. "n26/ is private": it stands right behind it.
const BEFORE = /\b(?:never|not|no|none|neither|except|exclud\w*|without|skip\w*|ignor\w*|leave|avoid|nie|niemals|nicht|kein\w*|ohne|au(?:ß|ss)er)\b|n't\b/i;
const BEHIND = /^[`"'\\/\s.]*(?:(?:folder|directory|ordner)\s+)?(?:\(?\s*(?:never|not|nie|nicht|stays?|remains?|bleib\w*)\b|(?:is|are|ist|sind|stays?|remains?|bleib\w*|must|may|darf|soll|holds?|contains?|which|that|enth\w*)\b(?=[^.;\n]*\b(?:never|not|no|local|stays?|private|privat\w*|nie|niemals|nicht|tabu|off)\b))/i;
const OUTSIDE = /\b(?:out of scope|off[- ]limits|forbidden|tabu)\b/i;
const LISTED = /(?:[\s,]+(?:(?:and|or|und|oder)\s+)?[`"']?[\w.-]+[\\/][\w.\\/-]*[`"']?)+[\s,]*(?:(?:and|or|und|oder)\s+)?[`"']?$/i;
const FILTER = /^(?:-exclude|--exclude(?:-dir|-from)?|--ignore(?:-dir)?|-notlike|-notmatch|-ne|-x)$/i;
const SEARCH = /^(?:e?grep|fgrep|zgrep|rg|ag|findstr|select-string|sls)(?:\.exe)?$/i;
const SAYS = /^(?:echo|printf|gh|write-(?:host|output))$/i;
const SHELL = /(?:^|[\s;&|(])(?:[^\s;&|(]*[\\/])?(?:bash|sh|zsh|cmd|powershell|pwsh|wsl|ssh|duckdb|sqlite3|eval|xargs|parallel)(?:\.exe)?(?=\s)/i;
const AGENT = /(?:^|[\s;&|(])(?:[^\s;&|(]*[\\/])?(?:claude|codex|agy|gemini)(?:\.exe|\.cmd)?(?=\s)/i;
const READER = /\b(?:open|read\w*|listdir|scandir|i?glob|walk|Path|load\w*|import\w*|cat|gc|gci|get-c\w+|copy\w*|csv\w*|stat\w*)\b/i;
const PROGRAM = /\.(?:py|js|mjs|cjs|ts|tsx|ps1|psm1|sh|bash|bat|cmd|sql|ipynb|rb|php|vbs|go|r)$/i;
// A program often has its folder from such a file.
const CONFIG = /\.(?:json|jsonc|ya?ml|toml|ini|env|cfg|conf)$/i;
const NO_CONFIG = /[\\/]\.(?:claude|codex|vscode|git|github|agents)[\\/]|\.agent-view\.json$/i;
const LEAVES_OUT = /ignore|exclud|deny|never|private|!/i;
// Tests name private folders to prove that they stay closed.
const A_TEST = /[\\/]tests?[\\/]|^tests?[\\/]|\.tests?\.\w+$/i;
// Where a command writes to.
const TARGET = /(?:>{1,2}|\btee\s+(?!\s)(?:-a\s+(?!\s))?|\b(?:Out-File|Set-Content|Add-Content|Export-Csv)\s+(?!\s)(?:-(?:LiteralPath|FilePath|Path)\s+(?!\s))?|\s(?:-o|--output|--out|-OutFile|-Destination)[= ])\s*["']?([^\s"'|;&<>()]+\.\w{1,7})(?![\w.])/gi;
const LAST_WORD = /(?:^|[;&|\n])[^\S\n]*(?:cp|copy|mv|move|Copy-Item|Move-Item|sed\s+-i)\b[^;&|\n]*?\s["']?([^\s"'|;&<>()]+\.\w{1,7})["']?\s*(?=$|[;&|\n])/gi;
// The command without the texts it holds between <<EOF and EOF; they go into out.
function withoutHere(cmd, out) {
	if (!cmd.includes('<<')) return cmd;
	const ends = new Map();
	for (const m of cmd.matchAll(/^[^\S\n]*(\w+)/gm)) { if (!ends.has(m[1])) ends.set(m[1], []); ends.get(m[1]).push([m.index, m.index + m[0].length]); }
	const open = /<<-?\s*["']?(\w+)/g;
	let kept = '';
	let at = 0;
	let eol = -1;
	for (let m; (m = open.exec(cmd));) {
		if (eol < open.lastIndex) eol = cmd.indexOf('\n', open.lastIndex);
		if (eol === -1) break;
		// The list goes forward with the text: an end that lies behind is done.
		const list = ends.get(m[1]) || [];
		while (list.length && list[0][0] <= eol + 1) list.shift();
		if (!list.length) { open.lastIndex = m.index + 2; continue; }
		const to = list[0][1];
		out.push(cmd.slice(m.index, to));
		kept += `${cmd.slice(at, m.index)} `;
		at = to;
		open.lastIndex = to;
	}
	return kept + cmd.slice(at);
}
// The same for a patch, from "Begin" to "End".
function withoutPatches(text, out) {
	let kept = '';
	let at = 0;
	for (let a; (a = text.indexOf('*** Begin Patch', at)) !== -1;) {
		const b = text.indexOf('*** End Patch', a);
		const to = b === -1 ? text.length : b + 13;
		out.push(text.slice(a, to));
		kept += `${text.slice(at, a)} `;
		at = to;
	}
	return kept + text.slice(at);
}
const TELLS = /^(?:Agent|Task|SendMessage|Workflow|Skill|TaskCreate|spawn_agent|send_input)$/i;
const WRITES = /^(?:Write|Edit|MultiEdit|NotebookEdit|AskUserQuestion|TodoWrite|ExitPlanMode|StructuredOutput|SubagentHandback)$/;
const PATHS = ['file_path', 'notebook_path', 'path', 'filename', 'displayPath'];
const AT = /(?:^|_)(?:path|file|folder|dir|directory|url|uri|cwd|root|workdir)s?$|(?:Path|File|Folder|Dir|Directory|Url|Uri|Cwd|Root)s?$/;

const AMOUNT = /(?:€|\bEUR|\beuros?)\s?-?\d[\d.,]*|(?<!\d[.,]{0,8})\d[\d.,]*\s?(?:€|EUR\b|euros?\b)/gi;
// Without a currency: two decimals behind a comma, or a sign in front.
const BARE = /(?<![\d.,:/-])-?\d{1,3}(?:\.?\d{3})*,\d{2}(?![\d,])|(?<![\w.,)\]])[-+]\d[\d,]*\.\d{1,2}(?![\d.%])/g;
const W = '(?<![\\p{L}\\p{N}_-])';
const E = '(?![\\p{L}\\p{N}_-])';
const words = (list) => new RegExp(`${W}(?:${list})${E}`, 'iu');
// The account itself, and what a private person pays for.
const ACCOUNT = 'Kontoausz(?:ug|üge)\\p{L}*|Kontost(?:and|ände)\\p{L}*|Kontoums[aä]tz\\p{L}*|Guthaben|Saldo|Verwendungszweck\\p{L}*|Lastschrift\\p{L}*|Dauerauftr\\p{L}+|Abbuchung\\p{L}*|account balance|bank (?:statement|account|transfer|balance)s?|MoneyBeam|payees?';
const LIFE = 'landlord|salary|Gehalt\\p{L}*|(?:Kalt|Warm)?miete|rent|Lebensmittel|Restaurants?|Drogerie|Supermarkt|groceries|dining|Haushaltsgeld|Taschengeld|Kindergeld|Rewe|Edeka|Aldi|Lidl|Netflix|Spotify|net worth|savings rate|Sparquote';
const BANK = words(`${ACCOUNT}|${LIFE}`);
const BANK_BARE = words(ACCOUNT);
// Words that business uses too: two different ones, or one with "you".
const FLOWS = new RegExp(`${W}(ausgegeben|Ausgaben|Einnahmen|Einkommen|Überweisung(?:en)?|überwiesen|spent|spending|income|expenses|savings|subscriptions|Abos?|Abonnements)${E}`, 'giu');
const DAY = /(?<![\d.])(?:\d{4}-\d\d-\d\d|\d{1,2}\.\d{1,2}\.(?:\d{2,4})?|(?:0?[1-9]|1[0-2])\/20\d\d)|(?<![\p{L}])(?:Jan(?:uar|uary)?|Feb(?:ruar|ruary)?|März|Mar(?:ch)?|Apr(?:il)?|Mai|May|Jun[ie]?|Jul[iy]?|Aug(?:ust)?|Sep(?:t|tember)?|O[ck]t(?:ober)?|Nov(?:ember)?|De[cz](?:ember)?)(?![\p{L}])/iu;
const IBAN = /\b([A-Z]{2}\d{2}(?: ?[A-Z\d]{4}){3,7}(?: ?[A-Z\d]{1,3})?)\b/g;
function isIban(v) {
	const s = v.replace(/ /g, '');
	if (s.length < 15 || s.length > 34) return false;
	let rest = 0;
	for (const c of s.slice(4) + s.slice(0, 4)) for (const d of String(parseInt(c, 36))) rest = (rest * 10 + Number(d)) % 97;
	return rest === 1;
}

function rules(names, roots = []) {
	const folders = (names && names.folders) || [];
	const files = (names && names.files) || [];
	if (!folders.length && !files.length) return { on: false, names: () => false, needles: [], opened: () => false, of: () => null, line: () => null, callsIn: () => [], how: () => null, inside: () => false, closed: () => false, program: () => null, programsOf: () => [], made: () => ({ programs: [], reports: [] }), amounts: () => 0, figures: () => false, strong: () => false, reason: () => null, aboutMoney: () => false };
	const safe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const any = folders.map(safe).join('|') || '(?!)';
	const these = files.map(safe).join('|') || '(?!)';
	const re = (text, flags = 'i') => new RegExp(text, flags);
	const LOOSE = re(`${any}|${these}`);
	// The folder in a pattern, a list, or before the colon of a mount.
	const WILD = re(`(?:^|[\\\\/*{,=])(?:${any})(?:[\\\\/*},]|:[\\\\/]|$)`);
	const HEADING = re(`^==>(?:[^\\n]{0,400}[\\\\/])? *(?:${any})[\\\\/][^\\n]{0,400} <==$|^(?:[^\\s:]{0,400}[\\\\/])?(?:${any})[\\\\/][^\\n:]{0,400}\\.\\w{2,5}\\r?\\n\\d+[:-]`, 'im');
	const IN = re(`(?:^|[\\\\/])(?:${any})(?:[\\\\/]|$)`);
	const NOTE = re(`(?<![\\w-])(?:${these})(?![\\w-])`);
	const NOTES = re(`(?<![\\w-])(?:${these})(?![\\w-])`, 'gi');
	const NOTE_LINE = re(`(?<![\\w-])(?:${these})(?:"[^"\\n]{0,3})?[:-]\\d+[:-]`);
	// The export of a bank with its name in front, wherever it lies.
	const DATA = re(`(?<![\\w-])(?:${any})[-_ .]?[\\w .()-]{0,300}\\.(?:csv|tsv|xlsx?|ods|pdf|ofx|qif|sta|mt940|sqlite|db|parquet)\\b`);
	const HOME = re(`projects[\\\\/]+[^\\\\/\\s"']*-(?:${any})[\\\\/]`);
	const NAMED = re(`(?<![\\w-])(${any})[\\\\/]+(\\w[^\\\\/\\n:"'\`<>|*?,;)]*)((?:[\\\\/]+[^\\\\/\\n:"'\`<>|*?,;)]+)*)(:(?:\\d+:)?)?`, 'gi');
	const CD = re(`(?:\\bcd|\\bchdir|\\b(?:Set|Push)-Location|\\bpushd|\\bgit\\s+-C)\\s+(?:[-/]\\w+\\s+)?["']?(?:[^\\s"';&|]*[\\\\/])?(?:${any})(?=[\\\\/"'\\s;&|)]|$)`);
	const CODE = re(`["'\\\\/](?:${any})["'\\\\/]`);
	// In a program: a path to the folder, and no list of rules or labels.
	const REACHES = re(`[\\w~.:}][\\\\/]+(?:${any})(?:["'\`\\\\/#:]|$)|["'\`](?:${any})[\\\\/]+[\\w*]|(?:join|Path|resolve)\\s*\\([^)\\n]{0,400}["'](?:${any})["']|/\\s*["'](?:${any})["']`);
	const SENT = re(`(?:\\b(?:folder|directory|dir|ordner|verzeichnis|in|from|under|aus|im|unter)\\s+["'\`]?(?:[^\\s"'\`]*[\\\\/])?(?:${any})(?![\\w-]))|(?<![\\w-])(?:${any})[\\\\/](?!\\w)|[\\\\/](?:${any})(?![\\w-])|(?<![\\w-])(?:${any})[- ](?:folder|directory|ordner|verzeichnis|files?|dateien|data|daten|csvs?|statements?|exports?)`, 'gi');
	const MENTION = re(`@\\[?["']?(?:[^\\s"']{0,400}[\\\\/])?(?:${any})(?![\\w-])`);
	const SELECTED = re(`<ide_selection>[^\\n]{0,1000}?[\\\\/](?:${any})[\\\\/]`);
	const PLACE = re(`^(?:file:/+)?(?:[\\w.:~$%{} ()\\\\/-]*[\\\\/])?(?:${any})(?:[\\\\/]\\S*|[\\\\/][^\\n]*\\.\\w{2,5})?$`);

	// Which rule said so last, for whoever asks later why a chat stays: a name
	// of a rule, never a piece of the text.
	let reason = null;
	// "\n26 files" in the text of a program is a line break and a number, and in a
	// path it is a folder.
	const breaks = folders.some((f) => /^[nrt]/i.test(f)) ? re(`\\\\(${folders.filter((f) => /^[nrt]/i.test(f)).map(safe).join('|')})(?=[ .):]+\\p{L})`, 'gu') : null;
	const plain = (text) => (breaks ? text.replace(breaks, (all, name, at) => {
		const front = /[^\s"'`]*$/.exec(text.slice(Math.max(0, at - 300), at))[0];
		return !front || /[\\/:$~%]|^\.{1,2}$/.test(front) ? all : `\n${name.slice(1)}`;
	}) : text);
	const hit = (rule, yes = true) => { if (yes) reason = rule; return !!yes; };

	const listings = new Map();
	// A name counts when the folder really has a file that begins so (a name may
	// go on behind a space). Where the folder is not on this machine every name
	// counts.
	const there = (cwd, folder, name) => {
		const is = name.slice(0, 400).toLowerCase().replace(/(?<![.\s])[.\s]+$/, '');
		for (const root of [...roots, cwd].filter(Boolean)) {
			const dir = path.join(root, folder);
			if (!listings.has(dir)) { let list = null; try { list = fs.readdirSync(dir).map((n) => n.toLowerCase()); } catch (_) { /* not here */ } listings.set(dir, list); }
			const list = listings.get(dir);
			// "konto.csv and add it up": the name ends somewhere in the text.
			if (list) return list.some((n) => n === is || is.startsWith(`${n} `) || is.startsWith(`${n}.`) || (n.startsWith(is) && /[ (),;]/.test(n[is.length] || '')));
		}
		return true;
	};
	const file = (text, cwd) => [...text.matchAll(NAMED)].some((m) => there(cwd, m[1], m[2]));

	function command(cmd, cwd, deep = 0) {
		if (!LOOSE.test(cmd)) return false;
		if (hit('command: goes into the folder', CD.test(cmd)) || hit('command: names a file in the folder', file(cmd, cwd)) || hit('command: names an export of the bank', DATA.test(cmd)) || hit('command: names the chats of the folder', HOME.test(cmd))) return true;
		if (NOTE.test(cmd) && !/^\s*(?:git|gh)\s/.test(cmd)) return hit('command: names a private file');
		const again = (text) => deep < 4 && text.length < cmd.length && command(text, cwd, deep + 1);
		// What runs inside the command.
		for (const m of cmd.matchAll(/[$<]\(([^()]*)\)|\(\s*((?:[a-z]+-[a-z]+|cat|gc|gci|type|ls|dir|head|tail)\b[^()]*)\)|`([^`\n]*)`/gi)) if (again(m[1] || m[2] || m[3] || '')) return true;
		const loose = [];
		const rest = withoutHere(cmd, loose)
			.replace(/"(?:\\[\s\S]|[^"\\])*"|"[^"]*"|'[^']*'/g, (m) => {
				if (!/\s/.test(m)) return m;
				const own = m.slice(1, -1);
				if (own.length < 300 && !/[\n{};=|<>]/.test(own) && IN.test(own) && /^(?:[\w.:~$%-][\w.:~$% -]*)?[\\/]|^\w+[\\/]/.test(own) && (/\.\w{2,5}$/.test(own) || !/[\\/]/.test(own.split(/[\\/](?=[^\\/]*$)/).pop()))) return m.replace(/\s/g, '_');
				loose.push(own);
				return ' "" ';
			});
		if (/\b(?:python3?|py|node|deno|bun|ruby|perl|php)\b/i.test(rest) && loose.some((t) => CODE.test(t) && READER.test(t))) return hit('command: a program in it reads the folder');
		if (SHELL.test(rest) && loose.some(again)) return true;
		if (AGENT.test(rest) && loose.some((t) => order(t, cwd))) return hit('command: an order to another agent');
		for (const one of rest.match(/(?:"[^"]*"|'[^']*'|[^;|&\n"']|["'])+/g) || []) {
			if (!LOOSE.test(one)) continue;
			const all = (one.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || []).map((w) => w.replace(/["'`]/g, '').replace(/^\d?<+/, ''));
			// The folder in a variable: what is done with it stands elsewhere.
			if (all.some((w) => { const v = /^[({]*(?:\$(?:\w+:)?)?\w+=(.+)$/.exec(w); return v && IN.test(v[1]); })) return hit('command: the folder in a variable');
			const words = all.filter((w) => w && !/^(?:sudo|\w+=.*|[({]+)$/.test(w));
			const first = (words.shift() || '').replace(/^[({]+/, '');
			if (IN.test(first) && /[\\/][^\\/]*\.\w+$/.test(first)) return hit('command: runs a program in the folder');
			// Names in a list that a loop goes through.
			if (/,/.test(first) && WILD.test(first)) return hit('command: the folder in a list');
			let prog = path.basename(first.replace(/\\/g, '/'));
			if (/^git$/i.test(prog)) { while (words[0] && words[0].startsWith('-')) if (/^(?:-C|-c)$/.test(words.shift())) words.shift(); prog = words.shift() || ''; if (prog === 'check-ignore') continue; if (/^(?:commit|check-ignore|status|add|rm|branch|log|stash|fetch|push)$/.test(prog) && !words.some((w) => /^(?:-p|-u|-v|-c|--cc|--patch|--word-diff.*)$/.test(w))) continue; }
			if (SAYS.test(prog) && !/\|\s*(?:xargs|parallel)\b/.test(cmd)) continue;
			let pattern = SEARCH.test(prog) && !words.some((w) => /^(?:-Pattern|--files|-e|--regexp|-f)$/i.test(w));
			for (let i = 0; i < words.length; i++) {
				let w = words[i];
				if (FILTER.test(w)) { i++; continue; }
				if (/^--?(?:exclude|ignore)/i.test(w) || /^(?:--glob=)?(?:!|:!|:\(exclude\))/.test(w)) continue;
				if (SEARCH.test(prog) && /^(?:-g|--i?glob)$/.test(w)) { i++; if (!/^!/.test(words[i] || '') && WILD.test(words[i] || '')) return hit('command: searches in the folder'); continue; }
				if (SEARCH.test(prog) && /^(?:-e|-Pattern|--regexp|-[ABCmtT]|--type)$/i.test(w)) { i++; continue; }
				if (/^-(?:i?path|i?name|wholename)$/.test(w) && (/^(?:-not|!)$/.test(words[i - 1] || '') || words[i + 2] === '-prune')) { i++; continue; }
				if (/^-(?:Path|LiteralPath|FilePath)$/i.test(w) && words[i + 1]) { i++; w = words[i]; } else if (/^-/.test(w)) { const v = /^-[^=]*=(.*)$/.exec(w); if (!v) continue; w = v[1]; } else if (pattern) { pattern = false; continue; }
				w = w.replace(/(?<![),])[),]+$/, '');
				if (IN.test(w) || WILD.test(w)) return hit('command: the folder is an argument');
			}
		}
		return false;
	}
	const order = (text, cwd) => file(text, cwd) || DATA.test(text) || text.split(/\n|(?<=[.!?;])\s+/).some((s) => !OUTSIDE.test(s) && [...s.matchAll(SENT)].some((m) => {
		if (s[m.index - 1] === '^') return false; // a search pattern
		// One of a list: what stands before the list counts for it too.
		const before = s.slice(Math.max(0, m.index - 1000), m.index).replace(LISTED, '');
		const part = /(?:,|\b(?:or|nor|and|oder|und))\s*[`"']?$/i.test(before) ? before : before.split(/[,;()]|\s(?:and|und|but|aber)\s/).pop();
		return !BEFORE.test(part) && !BEHIND.test(s.slice(m.index + m[0].replace(/[\\/]$/, '').length).slice(0, 1000));
	}));
	const output = (text, cwd) => {
		if (hit('output: lines of a private file', NOTE_LINE.test(text)) || hit('output: a file of the folder under its name', HEADING.test(text))) return 'worked';
		let found = null;
		for (const m of text.matchAll(NAMED)) {
			if (m[4] && (m[4].length > 1 || there(cwd, m[1], m[2]))) { hit('output: lines of a file in the folder'); return 'worked'; }
			if (there(cwd, m[1], m[2])) found = 'named';
		}
		return found;
	};
	const textsOf = (content) => (typeof content === 'string' ? [content] : (Array.isArray(content) ? content : []).map((c) => (c && c.type === 'text' ? c.text : '')).filter(Boolean));
	// Any string in a value, with the name it stands under.
	const some = (v, test, key = '', deep = 0) => {
		if (typeof v === 'string') return LOOSE.test(v) && !!test(v, key);
		if (!v || typeof v !== 'object' || deep > 8) return false;
		// A command in pieces.
		if (Array.isArray(v) && /^(?:command|cmd|argv?s?)$/i.test(key) && v.every((x) => typeof x === 'string') && test(v.map((x) => (/\s/.test(x) ? `'${x}'` : x)).join(' '), 'command')) return true;
		return Array.isArray(v) ? v.some((x) => some(x, test, key, deep + 1)) : Object.entries(v).some(([k, x]) => some(x, test, k, deep + 1));
	};
	const place = (v, key) => v.length < 500 && (DATA.test(v) || (NOTE.test(v) && !/\s/.test(v)) || (PLACE.test(v) && (AT.test(key) || /[\\/]/.test(v))));
	// The text of a program that reads the folder.
	// A piece of one may hold only the path: that is enough.
	const program = (name, text) => {
		if (typeof text !== 'string' || !LOOSE.test(text) || A_TEST.test(String(name || ''))) return null;
		if (PROGRAM.test(String(name || ''))) return REACHES.test(text) || file(text) || CD.test(text) ? String(name) : null;
		return CONFIG.test(String(name || '')) && !NO_CONFIG.test(name) && text.split('\n').some((l) => REACHES.test(l) && !LEAVES_OUT.test(l)) ? String(name) : null;
	};
	const programOf = (b) => (b && b.input && WRITES.test(b.name || '') ? program(b.input.file_path || b.input.notebook_path, [b.input.content, b.input.new_string, b.input.new_source, ...(Array.isArray(b.input.edits) ? b.input.edits.map((e) => e && e.new_string) : [])].filter(Boolean).join('\n')) : null);
	const targets = (cmd) => [TARGET, LAST_WORD].flatMap((find) => [...cmd.matchAll(find)].map((m) => m[1]));
	// A program that names a file that is really there, or the folder in this
	// workspace: who runs it has opened it.
	const here = roots.flatMap((r) => folders.map((f) => `${r}/${f}`.replace(/\\/g, '/').toLowerCase()));
	const strong = (text) => LOOSE.test(text) && (file(text) || here.some((h) => text.replace(/\\+/g, '/').toLowerCase().includes(h)));
	// The files a command or a patch puts the way to the folder into: programs
	// and their settings.
	const programsOf = (cmd) => {
		if (!LOOSE.test(cmd)) return [];
		if (/^\*\*\* (?:Add|Update) File: /m.test(cmd)) return cmd.split(/^(?=\*\*\* (?:Add|Update|Delete) File: )/m).flatMap((p) => { const m = /^\*\*\* (?:Add|Update) File: (.+)/.exec(p); return m && program(m[1].trim(), p.slice(m[0].length)) ? [m[1].trim()] : []; });
		if (!REACHES.test(cmd) && !CODE.test(cmd) && !IN.test(cmd)) return [];
		return targets(cmd).filter((t) => (PROGRAM.test(t) || CONFIG.test(t)) && !NO_CONFIG.test(t) && !A_TEST.test(t) && !IN.test(t));
	};
	// What a call left behind that others can open: programs that read the
	// folder, and reports with money in them or made by a command that read it.
	// soon: the chat opened a file there just before, so numbers are enough.
	// -> { programs, reports }
	const REPORT = /\.(?:html?|csv|tsv|jsonl?|md|txt|xlsx?|ods|pdf|png|jpe?g|svg|db|sqlite|parquet)$/i;
	const made = (b, cwd, soon = false) => {
		const out = { programs: [], reports: [] };
		if (!b || !b.input) return out;
		const p = programOf(b);
		if (p) out.programs.push(p);
		const file = b.input.file_path || b.input.notebook_path;
		if (file && WRITES.test(b.name || '')) {
			const text = [b.input.content, b.input.new_string, ...(Array.isArray(b.input.edits) ? b.input.edits.map((e) => e && e.new_string) : [])].filter((x) => typeof x === 'string').join('\n');
			if (REPORT.test(file) && !NO_CONFIG.test(`/${file}`) && text && (aboutMoney(text) || (soon && /\d[.,]\d/.test(text)))) out.reports.push(String(file));
		}
		const cmd = typeof b.input.command === 'string' ? b.input.command : typeof b.input === 'string' ? b.input : null;
		if (cmd) {
			out.programs.push(...programsOf(cmd));
			const to = targets(cmd);
			if (to.length && LOOSE.test(cmd) && command(cmd, cwd)) out.reports.push(...to.filter((t) => REPORT.test(t) && !NO_CONFIG.test(`/${t}`)));
		}
		return out;
	};
	const pointed = (v) => typeof v === 'string' && (IN.test(v) || NOTE.test(v) || HOME.test(v) || DATA.test(v));
	// What the user typed or sent along.
	const typed = (text, cwd) => {
		if (!LOOSE.test(text)) return null;
		if (hit('user: the folder with an @', MENTION.test(text)) || hit('user: selected text of the folder', SELECTED.test(text))) return 'worked';
		for (const s of between(text, /<bash-input>/g, '</bash-input>')) if (command(s, cwd)) return 'worked';
		for (const s of between(text, /<bash-std(?:out|err)>/g, '</bash-std')) if (output(s, cwd) === 'worked') return 'worked';
		return null;
	};

	function call(b, cwd) {
		if (typeof b.input.command === 'string' && programsOf(b.input.command).length) return hit('command: writes a program that reads the folder');
		if (hit(`${b.name}: a path in the folder`, PATHS.some((k) => pointed(b.input[k])))) return true;
		if (typeof b.input.glob === 'string' && !b.input.glob.startsWith('!') && pointed(b.input.glob)) return hit(`${b.name}: a pattern in the folder`);
		if (b.name === 'Glob' && pointed(b.input.pattern)) return hit('Glob: a pattern in the folder');
		if (typeof b.input.command === 'string') return command(b.input.command, cwd);
		if (WRITES.test(b.name)) return hit(`${b.name}: writes a program that reads the folder`, !!programOf(b));
		if (b.name === 'Grep') return false; // its pattern is a text
		return some(b.input, (v, k) => hit(`${b.name}: a path in the folder`, place(v, k)) || hit(`${b.name}: sends another agent into the folder`, TELLS.test(b.name) && order(v, cwd)) || hit(`${b.name}: a program that reads the folder`, /^(?:code|script|sql|query|expression|function)$/i.test(k) && CODE.test(v) && READER.test(v)));
	}
	// One record of a Claude transcript.
	function of(row, startCwd) {
		const cwd = row.cwd || startCwd;
		if (hit('the chat stood in the folder', IN.test(row.cwd || ''))) return 'worked';
		const a = row.attachment;
		if (a && typeof a === 'object') {
			if (hit(`attachment ${String(a.type || '').slice(0, 40)}: a file of the folder`, PATHS.some((k) => pointed(a[k])))) return /opened/.test(a.type || '') ? 'named' : 'worked';
			if (Array.isArray(a.memories) && a.memories.some((m) => m && PATHS.some((k) => pointed(m[k])))) { hit('attachment: a private note'); return 'worked'; }
			for (const t of textsOf(a.prompt)) if (typed(t, cwd)) return 'worked';
		}
		let found = null;
		const content = row.message ? (typeof row.message.content === 'string' ? [{ type: 'text', text: row.message.content }] : row.message.content) : [];
		for (const b of Array.isArray(content) ? content : []) {
			if (!b) continue;
			if (b.type === 'text' && row.type === 'user' && b.text && typed(b.text, cwd)) return 'worked';
			if (b.type === 'tool_use' && b.input && typeof b.input === 'object') {
				if (call(b, cwd)) return 'worked';
			} else if (b.type === 'tool_result') {
				for (const v of textsOf(b.content)) if (LOOSE.test(v)) { const r = output(v, cwd); if (r === 'worked') return r; found = r || found; }
			}
		}
		return found;
	}
	// One line of a transcript of another kind (Codex, Antigravity). A call is
	// judged like one of Claude, and all the rest like the output of a tool: the
	// rules of a project name its private folder too, and every chat there has them.
	// how(): whether that line opened a file there, as opened() says it.
	let lineHow = null;
	const CALL = /(?:_call|ToolCall|Execution|fileChange)$/;
	const CALL_KEY = /^(?:command|cmd|commandline|input|arguments|args|argv|tool_calls|code|script|patch|changes)$/i;
	const ANSWER_KEY = /^(?:output|outputs|result|results|stdout|stderr|content|response|\w*_output|aggregatedOutput)$/i;
	const TOLD_KEY = /^(?:message|prompt|task|instructions?|items?|text|description|explanation|toolsummary|toolaction)$/i;
	// What a call puts into a file, or looks for in it.
	const WRITTEN_KEY = /^(?:\w*content|replacement|target|old_string|new_string)$/i;
	const inner = (v) => {
		if (/^\s*[{["]/.test(v)) { try { return JSON.parse(v); } catch (_) { /* a text */ } }
		return v.replace(/^\s*"+/, '').replace(/(?<!")"+\s*$/, '');
	};
	// What a call puts into which file, as a Write of Claude, or null.
	const LEFT = /^(?:target|targetcontent|old_string)$/i;
	const writeOf = (o) => {
		if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
		const [, file] = Object.entries(o).find(([k, v]) => typeof v === 'string' && AT.test(k) && /\.\w{1,7}"?$/.test(v)) || [];
		if (!file) return null;
		const texts = [];
		const collect = (v, k, deep) => {
			if (typeof v === 'string') { if (WRITTEN_KEY.test(k) && !LEFT.test(k)) texts.push(String(inner(v))); else if (/^\s*[[{]/.test(v)) { const x = inner(v); if (typeof x === 'object') collect(x, k, deep + 1); } } else if (v && typeof v === 'object' && deep < 6) for (const [a, b] of Object.entries(v)) collect(b, Array.isArray(v) ? k : a, deep + 1);
		};
		collect(o, '', 0);
		return texts.length ? { name: 'Write', input: { file_path: String(inner(file)), content: texts.join('\n') } } : null;
	};
	// The calls in a record of another program, as those of Claude are written.
	function callsIn(p) {
		const out = [];
		for (const c of Array.isArray(p.tool_calls) ? p.tool_calls : []) {
			const args = c && (typeof c.args === 'string' ? inner(c.args) : c.args);
			if (!args || typeof args !== 'object') continue;
			const w = writeOf(args);
			if (w) out.push(w);
			const cmd = args.CommandLine || args.command || args.cmd;
			if (typeof cmd === 'string') out.push({ name: 'Bash', input: { command: String(inner(cmd)) } });
		}
		let input = p.input || p.arguments;
		if (typeof input === 'string') input = /^\s*\{/.test(input) ? inner(input) : { command: input };
		if (input && typeof input === 'object') {
			const w = writeOf(input);
			if (w) out.push(w);
			const cmd = input.command || input.cmd || input.CommandLine;
			if (cmd) out.push({ name: 'Bash', input: { command: Array.isArray(cmd) ? cmd.join(' ') : String(cmd) } });
		}
		return out;
	}
	function line(row, raw, cwd) {
		lineHow = null;
		if (!LOOSE.test(raw)) return null;
		const p = row && row.payload && typeof row.payload === 'object' ? row.payload : row;
		const found = (how) => { lineHow = lineHow || how; return true; };
		// Goes on until something was opened: a lesser sign may stand before it.
		let any = false;
		if (p && p.type === 'USER_INPUT') return typed(String(p.content || ''), cwd) && found('folder') ? 'worked' : null;
		const code = (x) => CODE.test(x) && READER.test(x) && hit('a call of another program: code that reads the folder');
		const asCall = (x, key) => {
			if (place(x, key)) { hit('a call of another program: a path in the folder'); return found('folder'); }
			if (WRITTEN_KEY.test(key)) return code(x) && found(null);
			if (TOLD_KEY.test(key)) return (order(x, cwd) && hit('a call of another program: sends another agent into the folder') && found(null)) || (code(x) && found(null));
			// A program it writes, and what else it does.
			if (programsOf(x).length) { hit('a call of another program: writes a program that reads the folder'); any = true; }
			// Of a patch counts the file it changes, and not the text it puts there.
			const patches = [];
			x = withoutPatches(x, patches);
			if (patches.some((t) => t.split(/\n|\\n/).some((l) => /^\*\*\* \w+ File: /.test(l) && IN.test(l.replace(/^[^:]*: /, ''))))) { hit('a call of another program: a file in the folder'); return found('folder'); }
			return (command(x, cwd) && found(listsOnly(plain(x), cwd) ? null : 'folder')) || (code(x) && found('folder'));
		};
		const walk = (v, key, call, deep, known = false) => {
			if (typeof v === 'string') {
				if (!LOOSE.test(v) || (known && WRITTEN_KEY.test(key))) return false;
				const x = inner(v);
				if (typeof x !== 'string') return walk(x, key, call, deep + 1, known);
				if (call ? asCall(x, key) : (AT.test(key) && place(x, key) && hit('a record of another program: a path in the folder') && found('folder')) || (output(x, cwd) === 'worked' && found('folder'))) any = true;
				return any && lineHow === 'folder';
			}
			if (!v || typeof v !== 'object' || deep > 12) return false;
			if (Array.isArray(v)) {
				if (call && /^(?:command|cmd|argv?s?)$/i.test(key) && v.every((x) => typeof x === 'string')) return walk(v.map((x) => (/\s/.test(x) ? `'${x}'` : x)).join(' '), 'command', true, deep + 1);
				return v.some((x) => walk(x, key, call, deep + 1, known));
			}
			// What somebody said, and the rules a chat starts with.
			if (v.type === 'message') { if (v.role === 'user' && textsOf((Array.isArray(v.content) ? v.content : []).map((c) => c && { type: 'text', text: c.text })).some((s) => typed(s, cwd))) { any = true; found('folder'); } return any && lineHow === 'folder'; }
			const calls = call || CALL.test(String(v.type || ''));
			// A text with the name of its file is judged by the rules for a Write.
			const w = calls ? writeOf(v) : null;
			if (w && programOf(w)) { hit('a call of another program: writes a program that reads the folder'); any = true; }
			return Object.entries(v).some(([k, x]) => walk(x, k, ANSWER_KEY.test(k) && !(call && /content$/i.test(k)) ? false : calls || CALL_KEY.test(k), deep + 1, known || !!w));
		};
		walk(p, '', false, 0);
		return any ? 'worked' : null;
	}
	// Bank data in what was said: a word of the bank beside an amount, a list of
	// dated amounts, or the number of an account.
	function aboutMoney(text) {
		for (const m of text.matchAll(IBAN)) if (isIban(m[1])) return hit('text: the number of an account');
		const NEAR = 150;
		for (const m of text.matchAll(BARE)) if (BANK_BARE.test(text.slice(Math.max(0, m.index - 60), m.index + m[0].length + 30))) return hit('text: a word of the account beside a number');
		const rows = text.split('\n');
		// A table that names the currency in its head only.
		for (let i = 0; i < rows.length; i++) if (/\|/.test(rows[i]) && /€|\bEUR\b/.test(rows[i]) && BANK.test(rows.slice(i, i + 40).filter((l) => l.includes('|')).join('\n')) && rows.slice(i + 1, i + 40).some((l) => /\|\s*[-+]?\d[\d.,]*\s*\|/.test(l))) return hit('text: a table of private costs');
		// A list of days with an amount each.
		let dated = 0;
		for (const l of rows) if (l.length < 400 && DAY.test(l) && (l.search(AMOUNT) !== -1 || (/[|;\t]|","/.test(l) && l.search(BARE) !== -1)) && ++dated >= 5) return hit('text: a list of days with amounts');
		// Income and spending in one breath, also without a currency.
		for (const m of text.matchAll(FLOWS)) {
			const around = text.slice(Math.max(0, m.index - 20), m.index + 200);
			if (/(?<![\w.,])\d{1,3}(?:[.,]\d{3})+(?:[.,]\d\d)?(?![\w]|[.,]\d)|(?<![\w.,])\d{4,}[.,]\d\d?(?!\d)/.test(around) && new Set([...around.matchAll(FLOWS)].map((f) => f[1].toLowerCase())).size > 1) return hit('text: income and spending beside a number');
		}
		const sums = [...text.matchAll(AMOUNT)];
		if (!sums.length) return false;
		let end = -1;
		for (const m of sums) {
			const from = Math.max(0, m.index - NEAR, end);
			end = m.index + m[0].length + NEAR;
			const around = text.slice(from, end);
			const flows = new Set([...around.matchAll(FLOWS)].map((f) => f[1].toLowerCase()));
			if (flows.size > 1 || (flows.size && /(?<!\p{L})(?:you|your|du|dein\p{L}*|ihr|euer|eure\p{L}*)(?!\p{L})|(?<!\p{L})(?:an|to|from|von)\s+\p{Lu}\p{Ll}+\s+\p{Lu}\p{Ll}+/u.test(around))) return hit('text: income or spending beside an amount');
			if (hit('text: a private cost or the bank beside an amount', BANK.test(around))) return true;
			if (hit('text: the name of the folder beside an amount', re(`(?<![\\w-])(?:${any})(?![\\w-])`).test(around))) return true;
		}
		return false;
	}
	// Whether a record shows that a file there was really opened or listed: only
	// such a chat makes those private that learned from it.
	const LISTS = /^\s*(?:if\s+)?(?:ls|dir|gci|Get-ChildItem|du|stat|test|\[|echo|Test-Path|find(?![^;|]*\s-(?:exec|ok|fprint|delete))|git\s+(?:-C\s+\S+\s+)?(?:check-ignore|ls-files|status|log\s+--oneline))(?![\w-])/i;
	const HARMLESS = /^\s*(?:xargs\s+(?:-n\s*1\s+)?basename|head|tail|wc|sort|uniq|grep|select(?:-object)?\s+-(?:first|last|skip)\s+\d+\s*$|select(?:-object)?\s+(?:-expand(?:property)?\s+)?(?:name|fullname|length|lastwritetime)\s*$|measure(?:-object)?\s*$|(?:ft|fl|format-table|format-list)\b[\s\w,-]*$|awk|cut|sed|tr|column)(?![\w-])/i;
	const SEARCHES = /^\s*(?:sudo\s+)?(?:e?grep|fgrep|rg|sls|select-string|findstr|git)(?![\w-])/i;
	// A loop that only asks whether each file is there.
	const ASKS = /\bfor\s+\w+\s+in\s[^;\n]*[;\n]\s*do\s+(?:(?:(?:if|then|else|elif)\s+)*(?:\[|test\b|echo\b|ls\s+-l?d\b|fi\b)(?:(?!\$\()[^;|<>`&\n])*[;\n]\s*)+done\b/g;
	const COUNTS = /^\s*\(\s*((?:gci|dir|ls|Get-ChildItem)\s[^()|;]*)\)\.(?:Count|Length|Name|FullName)\s*$/i;
	const listsOnly = (all, cwd) => listsAll(all.replace(COUNTS, '$1').replace(ASKS, (loop, at) => { const v = /\bfor\s+(\w+)/.exec(loop)[1]; return new RegExp(`\\$\\{?${v}\\b`).test(all.slice(at + loop.length).split(new RegExp(`\\bfor\\s+${v}\\b`))[0]) ? loop : 'echo'; }), cwd);
	const POWERSHELL = /\b(?:gci|dir|Get-ChildItem)\b/i;
	const listsAll = (cmd, cwd) => !/\$\(|`|</.test(cmd) && !/(?<!\\)\(/.test(cmd.replace(/"[^"]*"|'[^']*'/g, '')) && !/>(?!\s*(?:\/dev\/null|\$null)|&)/.test(cmd) && !/\bgit\b[^;\n]{0,2000}\s(?:-p|-u|--patch|--stat\S*|-L\S*)(?=\s|$)/.test(cmd)
		&& cmd.replace(/"[^"]*"|'[^']*'/g, (q) => q.replace(/[|;&\n{]/g, ' ')).split(/\|\||&&|[;&\n]+/).every((s) => s.split('|').slice(1).every((p) => HARMLESS.test(p) && !p.includes('{') && !LOOSE.test(p) && !(POWERSHELL.test(s) && /^\s*(?:grep|sort|cat)\b/i.test(p)))) && cmd.split(/[;&\n]+/).every((s) => !LOOSE.test(s) || LISTS.test(s) || (SEARCHES.test(s) && !command(s, cwd)));
	const opened = (row, startCwd) => {
		if (contact(row, startCwd, false)) return 'folder';
		return contact(row, startCwd, true) ? 'note' : null;
	};
	// notes: a private file elsewhere counts too.
	const contact = (row, startCwd, notes) => {
		const cwd = row.cwd || startCwd;
		if (IN.test(row.cwd || '')) return true;
		const real = (v) => typeof v === 'string' && ((notes && NOTE.test(v)) || file(v, cwd) || (DATA.test(v) && !/\n/.test(v)));
		if (row.attachment) return PATHS.some((k) => real(row.attachment[k])) || textsOf(row.attachment.prompt).some((t) => typed(t, cwd) === 'worked');
		const content = row.message ? row.message.content : null;
		if (typeof content === 'string') return row.type === 'user' && typed(content, cwd) === 'worked';
		return (Array.isArray(content) ? content : []).some((b) => {
			if (!b) return false;
			if (b.type === 'text') return row.type === 'user' && !!b.text && typed(b.text, cwd) === 'worked';
			if (b.type === 'tool_result') return textsOf(b.content).map((v) => (notes ? v : v.split('\n').filter((l) => !NOTE_LINE.test(l)).join('\n'))).some((v) => LOOSE.test(v) && output(v, cwd) === 'worked');
			if (b.type !== 'tool_use' || !b.input || b.name === 'Glob' || WRITES.test(b.name || '') || TELLS.test(b.name || '')) return false;
			if (PATHS.some((k) => typeof b.input[k] === 'string' && (IN.test(b.input[k]) || real(b.input[k])))) return true;
			if (typeof b.input.command !== 'string') return some(b.input, (v, k) => place(notes ? v : v.replace(NOTES, 'a.note'), k) || (/^(?:code|script|sql|query|expression|function)$/i.test(k) && CODE.test(v) && READER.test(v)));
			// A copy that leaves the folder out does not open it.
			const cmd = plain(b.input.command).replace(/\s\/XD(?:\s+(?!\/)[^\s;|&]+)+/gi, ' ');
			if (!command(cmd, cwd) || listsOnly(cmd, cwd)) return false;
			// Without the names of the notes, is the folder still in it?
			return notes || command(cmd.replace(NOTES, 'a.note'), cwd);
		});
	};
	// For a quick look through a file: a piece without any of these says nothing.
	const needles = [...new Set([...folders, ...files].flatMap((n) => [n, n.toLowerCase(), n.toUpperCase()]))].map((n) => Buffer.from(n));
	return { on: true, names: (s) => LOOSE.test(s), needles, opened, of, line, callsIn, how: () => lineHow, inside: (p) => IN.test(String(p)), closed: (p) => IN.test(String(p)) || NOTE.test(String(p)) || DATA.test(String(p)), reason: () => reason, program: programOf, programsOf, made, targets, strong, aboutMoney };
}

module.exports = { privateNames, rules, FILE, isIban };
