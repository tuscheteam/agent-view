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
// Where it is not clear, the answer is 'worked'.
// aboutMoney() is the second net: it looks at what was said and not at how the
// chat came to know it.
const fs = require('fs');
const path = require('path');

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
const TARGET = /(?:>{1,2}|\btee\s+(?:-a\s+)?|\b(?:Out-File|Set-Content|Add-Content|Export-Csv)\s+(?:-(?:LiteralPath|FilePath|Path)\s+)?|\s(?:-o|--output|--out|-OutFile|-Destination)[= ])\s*["']?([^\s"'|;&<>()]+\.\w{1,7})(?![\w.])/gi;
const LAST_WORD = /(?:^|[;&|\n]\s*)(?:cp|copy|mv|move|Copy-Item|Move-Item|sed\s+-i)\b[^;&|\n]*?\s["']?([^\s"'|;&<>()]+\.\w{1,7})["']?\s*(?=$|[;&|\n])/gi;
const TELLS = /^(?:Agent|Task|SendMessage|Workflow|Skill|TaskCreate|spawn_agent|send_input)$/i;
const WRITES = /^(?:Write|Edit|MultiEdit|NotebookEdit|AskUserQuestion|TodoWrite|ExitPlanMode|StructuredOutput|SubagentHandback)$/;
const PATHS = ['file_path', 'notebook_path', 'path', 'filename', 'displayPath'];
const AT = /(?:^|_)(?:path|file|folder|dir|directory|url|uri|cwd|root|workdir)s?$|(?:Path|File|Folder|Dir|Directory|Url|Uri|Cwd|Root)s?$/;

const AMOUNT = /(?:€|\bEUR|\beuros?)\s?-?\d[\d.,]*|\d[\d.,]*\s?(?:€|EUR\b|euros?\b)/gi;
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
	if (!folders.length && !files.length) return { on: false, names: () => false, needles: [], opened: () => false, of: () => null, line: () => null, inside: () => false, program: () => null, programsOf: () => [], made: () => ({ programs: [], reports: [] }), amounts: () => 0, aboutMoney: () => false };
	const safe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const any = folders.map(safe).join('|') || '(?!)';
	const these = files.map(safe).join('|') || '(?!)';
	const re = (text, flags = 'i') => new RegExp(text, flags);
	const LOOSE = re(`${any}|${these}`);
	// The folder in a pattern, a list, or before the colon of a mount.
	const WILD = re(`(?:^|[\\\\/*{,=])(?:${any})(?:[\\\\/*},]|:[\\\\/]|$)`);
	const HEADING = re(`^==>(?:[^\\n]*[\\\\/])? *(?:${any})[\\\\/][^\\n]* <==$|^(?:[^\\s:]*[\\\\/])?(?:${any})[\\\\/][^\\n:]*\\.\\w{2,5}\\r?\\n\\d+[:-]`, 'im');
	const IN = re(`(?:^|[\\\\/])(?:${any})(?:[\\\\/]|$)`);
	const NOTE = re(`(?<![\\w-])(?:${these})(?![\\w-])`);
	const NOTE_LINE = re(`(?<![\\w-])(?:${these})(?:"[^"\\n]{0,3})?[:-]\\d+[:-]`);
	// The export of a bank with its name in front, wherever it lies.
	const DATA = re(`(?<![\\w-])(?:${any})[-_ .]?[\\w .()-]*\\.(?:csv|tsv|xlsx?|ods|pdf|ofx|qif|sta|mt940|sqlite|db|parquet)\\b`);
	const HOME = re(`projects[\\\\/]+[^\\\\/\\s"']*-(?:${any})[\\\\/]`);
	const NAMED = re(`(?<![\\w-])(${any})[\\\\/]+(\\w[^\\\\/\\n:"'\`<>|*?,;)]*)((?:[\\\\/]+[^\\\\/\\n:"'\`<>|*?,;)]+)*)(:(?:\\d+:)?)?`, 'gi');
	const CD = re(`(?:\\bcd|\\bchdir|\\b(?:Set|Push)-Location|\\bpushd|\\bgit\\s+-C)\\s+(?:[-/]\\w+\\s+)?["']?(?:[^\\s"';&|]*[\\\\/])?(?:${any})(?=[\\\\/"'\\s;&|)]|$)`);
	const CODE = re(`["'\\\\/](?:${any})["'\\\\/]`);
	// In a program: a path to the folder, and no list of rules or labels.
	const REACHES = re(`[\\w~.:}][\\\\/]+(?:${any})(?:["'\`\\\\/#:]|$)|["'\`](?:${any})[\\\\/]+[\\w*]|(?:join|Path|resolve)\\s*\\([^)\\n]*["'](?:${any})["']|/\\s*["'](?:${any})["']`);
	const SENT = re(`(?:\\b(?:folder|directory|dir|ordner|verzeichnis|in|from|under|aus|im|unter)\\s+["'\`]?(?:[^\\s"'\`]*[\\\\/])?(?:${any})(?![\\w-]))|(?<![\\w-])(?:${any})[\\\\/](?!\\w)|[\\\\/](?:${any})(?![\\w-])|(?<![\\w-])(?:${any})[- ](?:folder|directory|ordner|verzeichnis|files?|dateien|data|daten|csvs?|statements?|exports?)`, 'gi');
	const MENTION = re(`@\\[?["']?(?:[^\\s"']*[\\\\/])?(?:${any})(?![\\w-])`);
	const SELECTED = re(`<ide_selection>[^\\n]*?[\\\\/](?:${any})[\\\\/]`);
	const PLACE = re(`^(?:file:/+)?(?:[\\w.:~$%{} ()-]*[\\\\/]+)*(?:${any})(?:[\\\\/]\\S*|[\\\\/][^\\n]*\\.\\w{2,5})?$`);

	const listings = new Map();
	// A name counts when the folder really has a file that begins so (a name may
	// go on behind a space). Where the folder is not on this machine every name
	// counts.
	const there = (cwd, folder, name) => {
		const is = name.toLowerCase().replace(/[.\s]+$/, '');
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
		if (CD.test(cmd) || file(cmd, cwd) || DATA.test(cmd) || HOME.test(cmd)) return true;
		if (NOTE.test(cmd) && !/^\s*(?:git|gh)\s/.test(cmd)) return true;
		const again = (text) => deep < 4 && text.length < cmd.length && command(text, cwd, deep + 1);
		// What runs inside the command.
		for (const m of cmd.matchAll(/[$<]\(([^()]*)\)|\(\s*((?:[a-z]+-[a-z]+|cat|gc|gci|type|ls|dir|head|tail)\b[^()]*)\)|`([^`\n]*)`/gi)) if (again(m[1] || m[2] || m[3] || '')) return true;
		const loose = [];
		const rest = cmd.replace(/<<-?\s*["']?(\w+)["']?[^\n]*\n[\s\S]*?\n\s*\1\b/g, (m) => { loose.push(m); return ' '; })
			.replace(/"(?:\\[\s\S]|[^"\\])*"|"[^"]*"|'[^']*'/g, (m) => {
				if (!/\s/.test(m)) return m;
				const own = m.slice(1, -1);
				if (own.length < 300 && !/[\n{};=|<>]/.test(own) && IN.test(own) && /^(?:[\w.:~$%-][\w.:~$% -]*)?[\\/]|^\w+[\\/]/.test(own) && (/\.\w{2,5}$/.test(own) || !/[\\/]/.test(own.split(/[\\/](?=[^\\/]*$)/).pop()))) return m.replace(/\s/g, '_');
				loose.push(own);
				return ' "" ';
			});
		if (/\b(?:python3?|py|node|deno|bun|ruby|perl|php)\b/i.test(rest) && loose.some((t) => CODE.test(t) && READER.test(t))) return true;
		if (SHELL.test(rest) && loose.some(again)) return true;
		if (AGENT.test(rest) && loose.some((t) => order(t, cwd))) return true;
		for (const one of rest.match(/(?:"[^"]*"|'[^']*'|[^;|&\n"']|["'])+/g) || []) {
			if (!LOOSE.test(one)) continue;
			const all = (one.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || []).map((w) => w.replace(/["'`]/g, '').replace(/^\d?<+/, ''));
			// The folder in a variable: what is done with it stands elsewhere.
			if (all.some((w) => { const v = /^[({]*(?:\$(?:\w+:)?)?\w+=(.+)$/.exec(w); return v && IN.test(v[1]); })) return true;
			const words = all.filter((w) => w && !/^(?:sudo|\w+=.*|[({]+)$/.test(w));
			const first = (words.shift() || '').replace(/^[({]+/, '');
			if (IN.test(first) && /[\\/][^\\/]*\.\w+$/.test(first)) return true;
			// Names in a list that a loop goes through.
			if (/,/.test(first) && WILD.test(first)) return true;
			let prog = path.basename(first.replace(/\\/g, '/'));
			if (/^git$/i.test(prog)) { while (words[0] && words[0].startsWith('-')) words.shift(); prog = words.shift() || ''; if (/^(?:commit|check-ignore|status|add|rm|branch|log|stash|fetch|push)$/.test(prog)) continue; }
			if (SAYS.test(prog) && !/\|\s*(?:xargs|parallel)\b/.test(cmd)) continue;
			let pattern = SEARCH.test(prog) && !words.some((w) => /^(?:-Pattern|--files|-e|--regexp|-f)$/i.test(w));
			for (let i = 0; i < words.length; i++) {
				let w = words[i];
				if (FILTER.test(w)) { i++; continue; }
				if (/^--?(?:exclude|ignore)/i.test(w) || /^(?:--glob=)?(?:!|:!|:\(exclude\))/.test(w)) continue;
				if (SEARCH.test(prog) && /^(?:-g|--i?glob)$/.test(w)) { i++; if (!/^!/.test(words[i] || '') && WILD.test(words[i] || '')) return true; continue; }
				if (SEARCH.test(prog) && /^(?:-e|-Pattern|--regexp|-[ABCmtT]|--type)$/i.test(w)) { i++; continue; }
				if (/^-(?:i?path|i?name|wholename)$/.test(w) && (/^(?:-not|!)$/.test(words[i - 1] || '') || words[i + 2] === '-prune')) { i++; continue; }
				if (/^-(?:Path|LiteralPath|FilePath)$/i.test(w) && words[i + 1]) { i++; w = words[i]; } else if (/^-/.test(w)) { const v = /^-[^=]*=(.*)$/.exec(w); if (!v) continue; w = v[1]; } else if (pattern) { pattern = false; continue; }
				if (IN.test(w.replace(/[),]+$/, '')) || WILD.test(w.replace(/[),]+$/, ''))) return true;
			}
		}
		return false;
	}
	const order = (text, cwd) => file(text, cwd) || DATA.test(text) || text.split(/\n|(?<=[.!?;])\s+/).some((s) => !OUTSIDE.test(s) && [...s.matchAll(SENT)].some((m) => {
		if (s[m.index - 1] === '^') return false; // a search pattern
		// One of a list: what stands before the list counts for it too.
		const before = s.slice(0, m.index).replace(LISTED, '');
		const part = /(?:,|\b(?:or|nor|and|oder|und))\s*[`"']?$/i.test(before) ? before : before.split(/[,;()]|\s(?:and|und|but|aber)\s/).pop();
		return !BEFORE.test(part) && !BEHIND.test(s.slice(m.index + m[0].replace(/[\\/]$/, '').length));
	}));
	const output = (text, cwd) => {
		if (NOTE_LINE.test(text) || HEADING.test(text)) return 'worked';
		let found = null;
		for (const m of text.matchAll(NAMED)) {
			if (m[4] && (m[4].length > 1 || there(cwd, m[1], m[2]))) return 'worked';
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
	const amounts = (text) => (text.match(AMOUNT) || []).length + (text.match(BARE) || []).length;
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
		if (MENTION.test(text) || SELECTED.test(text)) return 'worked';
		for (const m of text.matchAll(/<bash-input>([\s\S]*?)<\/bash-input>/g)) if (command(m[1], cwd)) return 'worked';
		for (const m of text.matchAll(/<bash-std(?:out|err)>([\s\S]*?)<\/bash-std/g)) if (output(m[1], cwd) === 'worked') return 'worked';
		return null;
	};

	function call(b, cwd) {
		if (typeof b.input.command === 'string' && programsOf(b.input.command).length) return true;
		if (PATHS.some((k) => pointed(b.input[k]))) return true;
		if (typeof b.input.glob === 'string' && !b.input.glob.startsWith('!') && pointed(b.input.glob)) return true;
		if (b.name === 'Glob' && pointed(b.input.pattern)) return true;
		if (typeof b.input.command === 'string') return command(b.input.command, cwd);
		if (WRITES.test(b.name)) return !!programOf(b);
		if (b.name === 'Grep') return false; // its pattern is a text
		return some(b.input, (v, k) => place(v, k) || (TELLS.test(b.name) && order(v, cwd)) || (/^(?:code|script|sql|query|expression|function)$/i.test(k) && CODE.test(v) && READER.test(v)));
	}
	// One record of a Claude transcript.
	function of(row, startCwd) {
		const cwd = row.cwd || startCwd;
		if (IN.test(row.cwd || '')) return 'worked';
		const a = row.attachment;
		if (a && typeof a === 'object') {
			if (PATHS.some((k) => pointed(a[k]))) return /opened/.test(a.type || '') ? 'named' : 'worked';
			if (Array.isArray(a.memories) && a.memories.some((m) => m && PATHS.some((k) => pointed(m[k])))) return 'worked';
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
	// One line of a transcript of another kind (Codex, Antigravity).
	function line(row, raw, cwd) {
		if (!LOOSE.test(raw)) return null;
		const p = row && row.payload && typeof row.payload === 'object' ? row.payload : row;
		if (p && p.type === 'USER_INPUT') return typed(String(p.content || ''), cwd);
		if (programsOf(String((p && (p.input || p.arguments)) || '')).length) return 'worked';
		// What somebody said, and the rules a chat starts with.
		if (p && p.type === 'message') return textsOf((Array.isArray(p.content) ? p.content : []).map((c) => c && { type: 'text', text: c.text })).some((t) => p.role === 'user' && typed(t, cwd)) ? 'worked' : null;
		const inner = (v) => { const s = v.replace(/^\s*"+|"+\s*$/g, ''); if (/^\s*[{[]/.test(v)) { try { return [JSON.parse(v)]; } catch (_) { /* a text */ } } return [s]; };
		const test = (v, key) => inner(v).some((x) => (typeof x === 'string'
			? place(x, key) || (/^(?:output|result|stdout|content)$/i.test(key) ? output(x, cwd) === 'worked' : command(x, cwd) || (/^(?:message|prompt|task|instructions?|items?|text)$/i.test(key) ? order(x, cwd) : CODE.test(x) && READER.test(x))
				|| x.split('\n').some((l) => /^\*\*\* \w+ File: /.test(l) && IN.test(l.replace(/^[^:]*: /, ''))))
			: some(x, test, key, 1)));
		return some(row, test) ? 'worked' : null;
	}
	// Bank data in what was said: a word of the bank beside an amount, a list of
	// dated amounts, or the number of an account.
	function aboutMoney(text) {
		for (const m of text.matchAll(IBAN)) if (isIban(m[1])) return true;
		const NEAR = 150;
		for (const m of text.matchAll(BARE)) if (BANK_BARE.test(text.slice(Math.max(0, m.index - 60), m.index + m[0].length + 30))) return true;
		const rows = text.split('\n');
		// A table that names the currency in its head only.
		for (let i = 0; i < rows.length; i++) if (/\|/.test(rows[i]) && /€|\bEUR\b/.test(rows[i]) && BANK.test(rows.slice(i, i + 40).filter((l) => l.includes('|')).join('\n')) && rows.slice(i + 1, i + 40).some((l) => /\|\s*[-+]?\d[\d.,]*\s*\|/.test(l))) return true;
		// A list of days with an amount each.
		let dated = 0;
		for (const l of rows) if (l.length < 400 && DAY.test(l) && (l.search(AMOUNT) !== -1 || (/[|;\t]|","/.test(l) && l.search(BARE) !== -1)) && ++dated >= 5) return true;
		const amounts = [...text.matchAll(AMOUNT)];
		if (!amounts.length) return false;
		let end = -1;
		for (const m of amounts) {
			const from = Math.max(0, m.index - NEAR, end);
			end = m.index + m[0].length + NEAR;
			const around = text.slice(from, end);
			const flows = new Set([...around.matchAll(FLOWS)].map((f) => f[1].toLowerCase()));
			if (flows.size > 1 || (flows.size && /(?<!\p{L})(?:you|your|du|dein\p{L}*|ihr|euer|eure\p{L}*)(?!\p{L})|(?<!\p{L})(?:an|to|from|von)\s+\p{Lu}\p{Ll}+\s+\p{Lu}\p{Ll}+/u.test(around))) return true;
			if (BANK.test(around) || re(`(?<![\\w-])(?:${any})(?![\\w-])`).test(around)) return true;
		}
		return false;
	}
	// Whether a record shows that a file there was really opened or listed: only
	// such a chat makes those private that learned from it.
	const LISTS = /^\s*(?:if\s+)?(?:ls|dir|gci|Get-ChildItem|du|stat|test|\[|echo|git\s+(?:check-ignore|ls-files|status))(?![\w-])/i;
	const listsOnly = (cmd) => !/\|\s*(?:xargs|gc|cat|Get-Content|Import|%|ForEach|while)/i.test(cmd) && cmd.split(/[;&\n]+/).every((s) => !LOOSE.test(s) || LISTS.test(s));
	const opened = (row, startCwd) => {
		const cwd = row.cwd || startCwd;
		if (IN.test(row.cwd || '')) return true;
		const real = (v) => typeof v === 'string' && (NOTE.test(v) || file(v, cwd) || (DATA.test(v) && !/\n/.test(v)));
		if (row.attachment) return PATHS.some((k) => real(row.attachment[k])) || textsOf(row.attachment.prompt).some((t) => typed(t, cwd) === 'worked');
		const content = row.message ? row.message.content : null;
		if (typeof content === 'string') return row.type === 'user' && typed(content, cwd) === 'worked';
		return (Array.isArray(content) ? content : []).some((b) => {
			if (!b) return false;
			if (b.type === 'text') return row.type === 'user' && !!b.text && typed(b.text, cwd) === 'worked';
			if (b.type === 'tool_result') return textsOf(b.content).some((v) => LOOSE.test(v) && !NOTE_LINE.test(v) && output(v, cwd) === 'worked');
			if (b.type !== 'tool_use' || !b.input || WRITES.test(b.name || '') || TELLS.test(b.name || '')) return false;
			return PATHS.some((k) => typeof b.input[k] === 'string' && (IN.test(b.input[k]) || real(b.input[k]))) || (typeof b.input.command === 'string' ? command(b.input.command, cwd) && !listsOnly(b.input.command) : some(b.input, place));
		});
	};
	// For a quick look through a file: a piece without any of these says nothing.
	const needles = [...new Set([...folders, ...files].flatMap((n) => [n, n.toLowerCase(), n.toUpperCase()]))].map((n) => Buffer.from(n));
	return { on: true, names: (s) => LOOSE.test(s), needles, opened, of, line, inside: (p) => IN.test(String(p)), program: programOf, programsOf, made, amounts, aboutMoney };
}

module.exports = { privateNames, rules, FILE, isIban };
