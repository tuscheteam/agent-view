'use strict';
// The copy of a remote chat's transcript on this PC. The Claude panel reads a
// chat from ~/.claude/projects/<folder of the window>/<chat>.jsonl; this file
// keeps such a copy for a chat on another machine and knows which part of the
// original it holds:
//   start..to   bytes of the original, in one piece at the end of the copy
//   head        bytes in front of them (the chat's name, for a long transcript)
// Two processes write it, the window (remotePanel.js) and the running chat
// (remote-wrapper.js), so every change takes a lock.
const fs = require('fs');
const path = require('path');

const LOCK_OLD_MS = 15000;
const READING_MS = 90000;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

function writeAtomic(file, data, mode = 0o666) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, data, { mode });
	for (let n = 0; ; n++) {
		try { fs.renameSync(tmp, file); return; } catch (e) {
			// Windows: another process has the file open for a moment.
			if (n >= 20) { try { fs.unlinkSync(tmp); } catch (_) { /* gone */ } throw e; }
			sleepSync(25);
		}
	}
}

class Mirror {
	constructor(dir, sid) {
		this.sid = sid;
		this.metaFile = path.join(dir, `${sid}.mirror.json`);
		this.lockFile = `${this.metaFile}.lock`;
	}

	// { file, start, head, to } or null when there is no usable copy.
	meta() {
		try {
			const m = JSON.parse(fs.readFileSync(this.metaFile, 'utf8'));
			return m && m.file && fs.existsSync(m.file) ? m : null;
		} catch (_) { return null; }
	}

	locked(fn) {
		fs.mkdirSync(path.dirname(this.lockFile), { recursive: true });
		for (let n = 0; ; n++) {
			try { fs.writeFileSync(this.lockFile, String(process.pid), { flag: 'wx' }); break; } catch (e) {
				if (e.code !== 'EEXIST' && e.code !== 'EPERM') throw e;
				try {
					const age = Date.now() - fs.statSync(this.lockFile).mtimeMs;
					// The panel ends a program with force: its lock goes at once.
					const pid = Number(fs.readFileSync(this.lockFile, 'utf8'));
					if (age > LOCK_OLD_MS || (pid && !alive(pid))) { fs.unlinkSync(this.lockFile); continue; }
				} catch (_) { /* gone */ }
				if (n > 800) throw new Error('the copy of the chat is in use');
				sleepSync(25);
			}
		}
		try { return fn(); } finally { try { fs.unlinkSync(this.lockFile); } catch (_) { /* gone */ } }
	}

	// A mark while the window reads what is new: the wrapper waits for it before
	// it tells the host what the panel knows.
	get _reading() { return `${this.metaFile}.reading`; }
	startReading() { try { fs.mkdirSync(path.dirname(this._reading), { recursive: true }); fs.writeFileSync(this._reading, String(process.pid)); } catch (_) { /* only a hint */ } }
	endReading() { try { fs.unlinkSync(this._reading); } catch (_) { /* gone */ } }
	isReading() { try { return alive(Number(fs.readFileSync(this._reading, 'utf8'))) && Date.now() - fs.statSync(this._reading).mtimeMs < READING_MS; } catch (_) { return false; } }

	// More that whoever keeps the copy wants to know about it.
	note(more) { return this.locked(() => { const m = this.meta(); if (m) this._save({ ...m, ...more }); }); }

	// The copies of this chat in the folders of all windows. Any other file with
	// its name is a local chat.
	_files(more) { const m = this.meta(); return [...new Set([...(m ? m.files || [m.file] : []), more])]; }
	wrote(file) { const m = this.meta(); return !!m && (m.files || [m.file]).some((f) => samePath(f, file)); }
	// Whether a copy may go where this file is. 0.16.35 did not note where it had
	// put its copies: what may be one of them stays under another name.
	free(file) {
		if (!fs.existsSync(file) || this.wrote(file)) return true;
		const m = this.meta();
		if (!m || m.files) return false;
		fs.renameSync(file, `${file}.${Date.now()}.old`);
		return true;
	}

	_save(m) { writeAtomic(this.metaFile, JSON.stringify(m)); }

	// A new copy, or a whole new start of one.
	begin(file, { start = 0, titles = '', to, data }) {
		return this.locked(() => {
			const files = this._files(file);
			writeAtomic(file, titles + data);
			this._save({ file, files, start, head: Buffer.byteLength(titles), to });
		});
	}

	// The copy a window of another folder has, or one that was fetched ahead of
	// the opening: the panel looks in the folder of its own window.
	takeOver(file, from = this) {
		return this.locked(() => {
			const take = () => {
				const m = from.meta();
				if (!m) return false;
				writeAtomic(file, fs.readFileSync(m.file));
				this._save({ ...m, file, files: this._files(file) });
				return true;
			};
			return from === this ? take() : from.locked(take);
		});
	}

	// New lines at the end. Two write here, so a piece can start before the end
	// of the copy: only what is new goes in. False when lines between are missing.
	append({ from, to, data }) {
		return this.locked(() => {
			const m = this.meta();
			if (!m || from > m.to) return false;
			if (to <= m.to) return true;
			fs.appendFileSync(m.file, Buffer.from(data, 'utf8').subarray(m.to - from));
			this._save({ ...m, to });
			return true;
		});
	}

	// Older lines: a long transcript comes over piece by piece.
	prepend({ start, end, data }) {
		return this.locked(() => {
			const m = this.meta();
			if (!m || m.start !== end) return false;
			const now = fs.readFileSync(m.file);
			// The original's first line is reached: the name stands in it again.
			const head = start ? now.subarray(0, m.head) : Buffer.alloc(0);
			writeAtomic(m.file, Buffer.concat([head, Buffer.from(data, 'utf8'), now.subarray(m.head)]));
			this._save({ ...m, start, head: head.length });
			return true;
		});
	}
}

module.exports = { Mirror, samePath, writeAtomic };
