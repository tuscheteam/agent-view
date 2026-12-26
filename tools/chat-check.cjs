'use strict';
// Finds keys and passwords in the text of a chat before it goes to another
// machine. The rules are those of memory_note_check.py in the Coding
// repository, which decides the same about memory notes, in two groups:
//   sure    a key in the form its vendor gives it, a private key, an address
//           with a password in it, a value behind "password", a value that an
//           environment variable of this PC holds under a name like API_KEY
//   likely  a string that a machine made, beside a word like "token" or alone
// No answer of this file ever holds the text it found.

const PREFIX = /\b(?:sk-(?:ant|or|proj|svcacct)-[\w-]{8,}|sk-[A-Za-z0-9]{20,}|gh[opsur]_[A-Za-z0-9]{16,}|github_pat_\w{16,}|xox[abeprs]-[\w-]{8,}|AKIA[A-Z0-9]{12,}|AIza[\w-]{20,}|hf_[A-Za-z0-9]{16,}|ph[xs]_[A-Za-z0-9]{16,}|EAA[A-Za-z0-9]{30,}|eyJ[\w-]{10,}\.[\w-]{10,}(?:\.[\w-]+)?|glpat-[\w-]{10,}|CAP-[A-Z0-9]{16,}|ATTA[a-f0-9]{30,})/g;
// With a line of the key behind it: a text can also just name the marker.
const PEM = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----(?:\\n|\s)*[A-Za-z0-9+/=]{16}[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g;
const USERINFO = /\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s/:@`<{]+:([^\s/@`<{]+)@/gi;
const PASS_WORD = '(?:pass(?:wor[dt]|wd|phrase|code)|kennwort|(?<![a-z$])pwd|(?<![a-z])pw|_PASS)';
const PIN = /(?<![\w-])pin\b(?:[^\w\n]{0,3}[:=]| is| ist| lautet)[^\w\n]{0,3}(\d{4,8})\b/gi;
const PASSWORD = new RegExp(`${PASS_WORD}\\b([^\\w\\n/(]{1,6}(?:(?:is|ist|lautet|was|war)[^\\w\\n]{1,3})?)([^\\s\`"'),;]{4,})`, 'gi');
const QUOTED = new RegExp(`${PASS_WORD}\\b[^\\n\`"]{0,30}[\`"]([^\\s\`"]{4,})[\`"]`, 'gi');
const LOGIN = /\b(?:login|zugang(?:sdaten)?|credentials?|account|user)\b[^\n]{0,30}?\s\/\s[`"]?([^\s`"),;]{6,})/gi;
// NAME_API_KEY=value, as in an .env file or the output of env.
const ASSIGNED = /\b[A-Z][A-Z0-9_]{0,120}(?:KEY|TOKEN|SECRET|PASSWORD|PASS|PWD|CREDENTIALS?)(?:_[A-Z0-9_]{1,120})?["']?\s*[=:]\s*["']?([^\s"'`,;]{8,})/g;
const BEARER = /\b(?:Bearer|Basic)\s+([A-Za-z0-9+/._=-]{16,})/g;
const KEYWORD = /(?:\b|_)(?:token|secret|api[-_ ]?key|key|login|zugang(?:sdaten)?|credentials?|pw|pass|PrivateKey|PresharedKey)\b/gi;
const NEAR = 60; // a value counts as beside a key word within this many characters of the same line
const VALUE = /(?<![\w./\\-])[\w!#$%&*+?@^~=-]{8,}(?![\w./\\(-])/g;
// A password on the line below its word.
const BELOW = new RegExp(`${PASS_WORD}[*_\`]{0,3}\\s*:[*_\`]{0,3}[ \\t]*\\n[ \\t>*-]*\`?([^\\s\`"']{6,})`, 'gi');
const IBAN = /\bIBAN\b\s*(?::\s*)?`?([A-Z]{2}\d{2}[ \dA-Z]{6,30})|\b([A-Z]{2}\d{2}(?: ?\d{4}){3,}(?: ?\d{1,4})?)/g;
const RUN =/(?<![\w-])[A-Za-z0-9_-]{20,}(?![\w-])/g;

const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?:=.*)?$/;
const FILE_NAME = /\.(?:json|md|env|txt|py|ps1|mjs|cjs|js|ts|php|csv|pdf|cmd|bat|sh|ini|conf|ya?ml|html?|local|vbs|toml|db|log)[).,:]*$|^(?:~|\.{1,2})?[/\\]|^[A-Za-z]:[/\\]|^--?[a-z]/i;
const PLACEHOLDER = /^(?:<[^>]*>?|\$\{?[A-Za-z_][\w:.]*\}?|\$\(.*|\{\{?[^}]*\}?\}?|\*+|\.\.\.|x{4,}|%\w+%)$/i;
const SIGN = /[!#$%&*+?@^]/;
const HEX = /^[0-9a-f]+$/i;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// How often the kind of character changes; a capital at the start of a word
// does not count.
function switches(text) {
	let n = 0;
	let was = '';
	for (const c of text) {
		const k = c >= '0' && c <= '9' ? 'd' : c >= 'A' && c <= 'Z' ? 'u' : c >= 'a' && c <= 'z' ? 'l' : '-';
		if (was && k !== was && k !== '-' && was !== '-' && !(was === 'u' && k === 'l')) n++;
		was = k;
	}
	return n;
}
function looksRandom(raw) {
	const v = raw.replace(/^[*_`]+/, '').replace(/(?<![*_`])[*_`]+$/, '');
	if (UUID.test(v) || ENV_NAME.test(v) || !/\d/.test(v)) return false;
	if (HEX.test(v)) return v.length >= 16;
	return v.length >= 8 && switches(v) >= 4;
}
const MAIL = /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/;
const noValue = (v) => MAIL.test(v) || ENV_NAME.test(v) || FILE_NAME.test(v) || PLACEHOLDER.test(v);
// Letters with a digit or a sign among them, and no code: `has_pw`, `a.b(`.
const mixed = (v) => v.length >= 6 && /[a-z]/i.test(v) && (/\d/.test(v) || SIGN.test(v)) && !/[()[\]\\/]/.test(v) && !/^[a-z]+[-_.][a-z0-9.]+(?:[-_][a-z0-9.]+)*$/.test(v);
const word = (v) => /^[A-Za-z][A-Za-z0-9-]{5,}$/.test(v);
function passwordValue(gap, v) {
	if (noValue(v) || HEX.test(v) || /[{}]/.test(v)) return false;
	if (/["'`]$/.test(gap)) return mixed(v);
	if (/[:=]/.test(gap) && SIGN.test(v) && /[a-z]/i.test(v)) return true;
	return /\d/.test(v) && /[a-z]/i.test(v) && !/^[a-z]+-/.test(v);
}

// The values this PC keeps under a name that says key, token or password.
const SECRET_NAME = /(?:KEY|TOKEN|SECRET|PASS(?:WORD)?|PWD|CREDENTIALS?|AUTH(?:ORIZATION)?)(?:_|$)/i;
function valuesOf(...groups) {
	const out = new Set();
	for (const env of groups) {
		for (const [name, raw] of Object.entries(env || {})) {
			const v = typeof raw === 'string' ? raw.replace(/^(?:Bearer|Basic|Token)\s+/i, '').trim() : raw;
			if (SECRET_NAME.test(name) && typeof v === 'string' && v.length >= 8 && !FILE_NAME.test(v) && !/^\d+$/.test(v)) out.add(v);
		}
	}
	return [...out];
}
// A find can begin with the sign before the value: --key=abc.
const bare = (v) => v.replace(/^[=&?*]+/, '');
// The same for the servers of an .mcp.json or .claude.json: they get keys in
// their address and their arguments too.
function valuesOfServers(servers) {
	const out = new Set();
	for (const s of servers) {
		if (!s) continue;
		for (const v of valuesOf(s.env, s.headers)) out.add(v);
		for (const text of [s.url, ...(s.args || [])]) {
			if (typeof text !== 'string') continue;
			for (const h of find(text)) if (h.to - h.from >= 8) out.add(bare(text.slice(h.from, h.to)));
			for (const v of text.split(/[\s=&?/:,]+/)) if (v.length >= 16 && looksRandom(v)) out.add(v);
		}
	}
	return [...out];
}

// Where keys and passwords stand: [{ from, to, why, sure }]. known: values
// that count wherever they stand (valuesOf).
function find(text, known = []) {
	const out = [];
	const add = (from, len, why, sure) => { if (len > 0) out.push({ from, to: from + len, why, sure }); };
	const inside = (m, v) => m.index + m[0].lastIndexOf(v);
	for (const v of known) for (let i = text.indexOf(v); i !== -1; i = text.indexOf(v, i + v.length)) add(i, v.length, 'a key that is stored on this PC', true);
	for (const m of text.matchAll(PREFIX)) add(m.index, m[0].length, 'a key in the form of its vendor', true);
	for (const m of text.matchAll(PEM)) add(m.index, m[0].length, 'a private key', true);
	for (const m of text.matchAll(USERINFO)) if (!PLACEHOLDER.test(m[1]) && !/^(?:[A-Z_]+|pass\w*|pw|pwd|secret|token|key)\W*$/i.test(m[1])) add(inside(m, m[1]), m[1].length, 'an address with a password in it', true);
	for (const m of text.matchAll(PASSWORD)) if (passwordValue(m[1], m[2])) add(inside(m, m[2]), m[2].length, 'a password', true);
	for (const m of text.matchAll(QUOTED)) if (passwordValue('`', m[1])) add(inside(m, m[1]), m[1].length, 'a password', true);
	for (const m of text.matchAll(PASSWORD)) if (/["'`]$/.test(m[1]) && word(m[2]) && !noValue(m[2])) add(inside(m, m[2]), m[2].length, 'a word behind "password"', false);
	for (const m of text.matchAll(BELOW)) if (passwordValue('`', m[1])) add(inside(m, m[1]), m[1].length, 'a password', true);
	for (const m of text.matchAll(IBAN)) add(inside(m, m[1] || m[2]), (m[1] || m[2]).length, 'the number of a bank account', false);
	for (const m of text.matchAll(PIN)) add(inside(m, m[1]), m[1].length, 'a PIN', true);
	for (const m of text.matchAll(ASSIGNED)) if (!noValue(m[1]) && !/[()]/.test(m[1]) && (/\d/.test(m[1]) || (m[1].length >= 20 && !m[1].includes('.')))) add(inside(m, m[1]), m[1].length, 'a value of a key variable', true);
	for (const m of text.matchAll(BEARER)) if (/\d/.test(m[1])) add(inside(m, m[1]), m[1].length, 'a login token', true);
	for (const m of text.matchAll(LOGIN)) if (passwordValue(' ', m[1]) || (SIGN.test(m[1]) && !PLACEHOLDER.test(m[1]))) add(inside(m, m[1]), m[1].length, 'a login with a password', false);
	for (const m of text.matchAll(KEYWORD)) {
		const from = m.index + m[0].length;
		const rest = text.slice(from, from + 400).split('\n', 1)[0];
		for (const v of rest.matchAll(VALUE)) if (v.index <= NEAR && looksRandom(v[0])) add(from + v.index, v[0].length, 'a value beside a word like key or token', false);
	}
	for (const m of text.matchAll(RUN)) if (!HEX.test(m[0]) && looksRandom(m[0]) && switches(m[0]) >= 6) add(m.index, m[0].length, 'a string that a machine made', false);
	return out;
}

const TAKEN_OUT = '[taken out: may be a key]';
// What was found, as the text that stands there: it may stand elsewhere too,
// without the word that gave it away. A plain word is not looked for again.
function valuesIn(texts, hits) {
	const out = new Set();
	texts.forEach((t, i) => { for (const h of hits[i]) { const v = bare(t.slice(h.from, h.to)); if (v.length >= 8 && !word(v) || looksRandom(v)) out.add(v); } });
	return [...out];
}
// The text with every find replaced, and every other place of `values`.
// -> { text, count }
function redact(text, known = [], hits = find(text, known), values = valuesIn([text], [hits])) {
	hits = [...hits];
	for (const v of values) for (let i = text.indexOf(v); i !== -1; i = text.indexOf(v, i + v.length)) hits.push({ from: i, to: i + v.length });
	if (!hits.length) return { text, count: 0 };
	hits.sort((a, b) => a.from - b.from || b.to - a.to);
	let out = '';
	let at = 0;
	let count = 0;
	for (const h of hits) {
		if (h.to <= at) continue;
		if (h.from >= at) { out += text.slice(at, h.from) + TAKEN_OUT; count++; }
		at = h.to;
	}
	return { text: out + text.slice(at), count };
}

module.exports = { find, redact, valuesOf, valuesOfServers, valuesIn, switches, looksRandom, TAKEN_OUT };
