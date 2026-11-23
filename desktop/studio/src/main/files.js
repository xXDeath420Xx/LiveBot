'use strict';
/*
 * Files (Studio 0.2.15, W3.3): watch a file, follow new lines in a log, write text to a file, read a line from one. Only inside
 * folders the streamer picked in Studio (Triggers, Folders Studio may use). CertiFried sends a folder's name and a file name in
 * it, never a full path. Anything that would leave the folder (.., another drive, a link that points outside) is refused.
 *
 *   validateFolder({ name, path }, { stat }) → { ok, value: { id, name, path }, error }
 *   resolveInFolder(folders, folderName, file, { realpath }) → absolute path inside that folder   throws Error with .code
 *     not_allowed (no such folder on the list) | bad_params (an unsafe or unusable file name)
 *   matchName(pattern, rel)  '*' and '?' wildcards on the file name relative to the folder, case-insensitive
 *
 *   createFiles({ getFolders, fsImpl, now, logger, renderText })
 *     write({ folder, file, text, mode })      file.write: mode append | line (append with a new line) | overwrite
 *                                              Text files only (TEXT_EXT), up to 100 KB a write, 20 writes a second.
 *     readLine({ folder, file, line, number }) file.read_line: line first | last | random | number → { text, lines }
 *                                              Files up to 5 MB.
 *   createFileWatch({ getFolders, getWatches, onEvent, fsImpl, setTimer, clearTimer, logger })
 *     refresh()   (re)builds the watchers from getWatches(): [{ folder, file (pattern), event: 'changed' | 'line' }]
 *     close()
 *     onEvent({ type: 'file.changed', folder, file }) | ({ type: 'file.line', folder, file, line })
 *     A followed file starts at its current end, so old lines never fire; a file that shrinks starts again from the top.
 *     At most 20 lines per change and 1 MB read per change.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const NAME = /^[\w .()-]{1,60}$/;
const TEXT_EXT = new Set(['.txt', '.log', '.json', '.csv', '.md', '.xml', '.ini', '.cfg']);
const MAX_FOLDERS = 20;
const WRITE_MAX = 100 * 1024;
const READ_MAX = 5 * 1024 * 1024;
const TAIL_MAX = 1024 * 1024;
const LINES_PER_CHANGE = 20;

function fail(code, message) { const e = new Error(message); e.code = code; return e; }
const norm = (p) => path.win32.normalize(String(p)).replace(/[\\/]+$/, '');

function validateFolder(f, { stat = (p) => fs.statSync(p) } = {}) {
    const name = String(f?.name ?? '').replace(/\s+/g, ' ').trim();
    if (!NAME.test(name)) return { ok: false, error: 'Give the folder a name of 1 to 60 letters, numbers, spaces, . _ - or brackets. Automations use this name.' };
    const p = String(f?.path ?? '').trim();
    if (!path.win32.isAbsolute(p) || p.length > 400 || /^\\\\/.test(p)) return { ok: false, error: 'Pick a folder on this PC.' };
    const n = norm(p);
    if (/^[A-Za-z]:$/.test(n)) return { ok: false, error: 'Pick a folder, not a whole drive.' };
    if (/^[A-Za-z]:\\(windows|program files|program files \(x86\)|programdata)(\\|$)/i.test(n)) return { ok: false, error: 'Pick a folder of your own, not a Windows or program folder.' };
    try { if (!stat(n).isDirectory()) return { ok: false, error: 'That is not a folder.' }; } catch { return { ok: false, error: 'That folder is not there.' }; }
    return { ok: true, value: { id: /^[a-f0-9]{12}$/.test(String(f?.id || '')) ? f.id : crypto.randomBytes(6).toString('hex'), name, path: n } };
}

function folderFor(folders, folderName) {
    const want = String(folderName ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    const f = (folders || []).slice(0, MAX_FOLDERS).find((x) => String(x.name).toLowerCase() === want);
    if (!f) throw fail('not_allowed', `"${String(folderName ?? '').slice(0, 60)}" is not one of the folders Studio may use (Triggers, Folders Studio may use)`);
    return f;
}

function cleanRel(file) {
    const rel = String(file ?? '').trim().replace(/\//g, '\\');
    if (!rel || rel.length > 200) throw fail('bad_params', 'name the file, such as chat.log or logs\\today.txt');
    if (path.win32.isAbsolute(rel) || /^[\\]/.test(rel) || rel.includes(':')) throw fail('bad_params', 'use a file name inside the folder, not a full path');
    const parts = rel.split('\\');
    if (parts.some((s) => !s || s === '.' || s === '..' || /[<>"|?*\x00-\x1f]/.test(s) || /[. ]$/.test(s))) throw fail('bad_params', 'that file name is not allowed');
    return parts.join('\\');
}

function resolveInFolder(folders, folderName, file, { realpath = (p) => fs.realpathSync.native(p), exists = (p) => fs.existsSync(p) } = {}) {
    const f = folderFor(folders, folderName);
    const rel = cleanRel(file);
    const base = norm(f.path);
    const full = path.win32.join(base, rel);
    if (!full.toLowerCase().startsWith(`${base.toLowerCase()}\\`)) throw fail('bad_params', 'that file is outside the folder');
    // A junction or link inside the folder could point elsewhere: check the real location of the nearest part that exists.
    let probe = full;
    while (!exists(probe) && probe.length > base.length) probe = path.win32.dirname(probe);
    let realBase;
    let realProbe;
    try { realBase = norm(realpath(base)); realProbe = norm(realpath(probe)); } catch { throw fail('not_found', 'that folder is not there any more'); }
    if (realProbe.toLowerCase() !== realBase.toLowerCase() && !realProbe.toLowerCase().startsWith(`${realBase.toLowerCase()}\\`)) throw fail('bad_params', 'that file leads outside the folder');
    return full;
}

function matchName(pattern, rel) {
    const p = String(pattern || '').trim().replace(/\//g, '\\').toLowerCase();
    if (!p) return false;
    const re = new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^\\\\]*').replace(/\?/g, '[^\\\\]')}$`);
    return re.test(String(rel).toLowerCase());
}

function createFiles({ getFolders = () => [], fsImpl = fs, now = () => Date.now(), realpath, exists } = {}) {
    let writes = [];
    const resolve = (folder, file) => resolveInFolder(getFolders(), folder, file, { realpath: realpath || ((p) => fsImpl.realpathSync.native(p)), exists: exists || ((p) => fsImpl.existsSync(p)) });
    return {
        async write(p = {}) {
            const full = resolve(p.folder, p.file);
            if (!TEXT_EXT.has(path.win32.extname(full).toLowerCase())) throw fail('bad_params', `only text files can be written (${[...TEXT_EXT].join(' ')})`);
            const text = String(p.text ?? '');
            if (Buffer.byteLength(text) > WRITE_MAX) throw fail('bad_params', 'that text is over 100 KB');
            const mode = ['append', 'line', 'overwrite'].includes(p.mode) ? p.mode : 'line';
            const t = now();
            writes = writes.filter((x) => t - x < 1000);
            if (writes.length >= 20) throw fail('rate', 'Too many file writes in one second');
            writes.push(t);
            fsImpl.mkdirSync(path.win32.dirname(full), { recursive: true });
            if (mode === 'overwrite') {
                const tmp = `${full}.${process.pid}.tmp`;
                fsImpl.writeFileSync(tmp, text, 'utf8');
                fsImpl.renameSync(tmp, full);
            } else {
                let prefix = '';
                if (mode === 'line') {
                    try { const st = fsImpl.statSync(full); if (st.size > 0) { const fd = fsImpl.openSync(full, 'r'); const b = Buffer.alloc(1); fsImpl.readSync(fd, b, 0, 1, st.size - 1); fsImpl.closeSync(fd); if (b[0] !== 0x0a) prefix = '\r\n'; } } catch { /* new file */ }
                }
                fsImpl.appendFileSync(full, `${prefix}${text}${mode === 'line' ? '\r\n' : ''}`, 'utf8');
            }
            return { folder: String(p.folder), file: path.win32.relative(norm(folderFor(getFolders(), p.folder).path), full), bytes: Buffer.byteLength(text), mode };
        },
        async readLine(p = {}) {
            const full = resolve(p.folder, p.file);
            let st;
            try { st = fsImpl.statSync(full); } catch { throw fail('not_found', 'that file is not there'); }
            if (!st.isFile()) throw fail('bad_params', 'that is not a file');
            if (st.size > READ_MAX) throw fail('bad_params', 'that file is over 5 MB');
            const lines = fsImpl.readFileSync(full, 'utf8').replace(/^﻿/, '').split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.length);
            if (!lines.length) return { text: '', lines: 0 };
            const which = ['first', 'last', 'random', 'number'].includes(p.line) ? p.line : 'random';
            let text;
            if (which === 'first') text = lines[0];
            else if (which === 'last') text = lines[lines.length - 1];
            else if (which === 'number') {
                const n = Number(p.number);
                if (!Number.isInteger(n) || n < 1) throw fail('bad_params', 'the line number starts at 1');
                if (n > lines.length) throw fail('not_found', `that file has ${lines.length} lines`);
                text = lines[n - 1];
            } else text = lines[crypto.randomInt(lines.length)];
            return { text: text.slice(0, 4000), lines: lines.length };
        },
    };
}

function createFileWatch({ getFolders = () => [], getWatches = () => [], onEvent = () => {}, fsImpl = fs, setTimer = setTimeout, clearTimer = clearTimeout, logger = null } = {}) {
    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(`[files] ${m}`, meta); } catch { /* ignore */ } };
    let watchers = [];
    const tails = new Map();      // full path → { offset }
    const timers = new Map();

    function close() {
        for (const w of watchers) { try { w.close(); } catch { /* ignore */ } }
        watchers = [];
        for (const t of timers.values()) clearTimer(t);
        timers.clear();
    }

    function readNew(full, folder, rel) {
        let st;
        try { st = fsImpl.statSync(full); } catch { tails.delete(full); return; }
        const t = tails.get(full) || { offset: st.size };
        if (st.size < t.offset) t.offset = 0;                       // the file was cut or replaced: start again
        const len = Math.min(st.size - t.offset, TAIL_MAX);
        if (len <= 0) { tails.set(full, t); return; }
        const b = Buffer.alloc(len);
        let fd;
        try { fd = fsImpl.openSync(full, 'r'); fsImpl.readSync(fd, b, 0, len, t.offset); } catch { return; } finally { try { if (fd != null) fsImpl.closeSync(fd); } catch { /* ignore */ } }
        const text = b.toString('utf8');
        const end = text.lastIndexOf('\n');
        if (end < 0 && len < TAIL_MAX) { tails.set(full, t); return; }  // wait for the line to be finished
        const done = end < 0 ? text : text.slice(0, end + 1);
        t.offset += Buffer.byteLength(done);
        tails.set(full, t);
        const lines = done.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-LINES_PER_CHANGE);
        for (const line of lines) onEvent({ type: 'file.line', folder, file: rel, line: line.slice(0, 500) });
    }

    function refresh() {
        close();
        const watches = (getWatches() || []).slice(0, 50);
        const folders = (getFolders() || []).slice(0, MAX_FOLDERS);
        for (const f of folders) {
            const mine = watches.filter((w) => String(w.folder).toLowerCase() === String(f.name).toLowerCase());
            if (!mine.length) continue;
            const base = norm(f.path);
            // Followed files start at their current end.
            for (const w of mine.filter((x) => x.event === 'line' && !/[*?]/.test(x.file))) {
                try { const full = path.win32.join(base, cleanRel(w.file)); const st = fsImpl.statSync(full); tails.set(full, { offset: st.size }); } catch { /* not there yet: from the top once it appears */ }
            }
            let watcher;
            try {
                watcher = fsImpl.watch(base, { recursive: true, persistent: false }, (_kind, name) => {
                    if (!name) return;
                    const rel = String(name).replace(/\//g, '\\');
                    if (rel.split('\\').includes('..')) return;
                    const hits = mine.filter((w) => matchName(w.file, rel));
                    if (!hits.length) return;
                    const full = path.win32.join(base, rel);
                    const key = full.toLowerCase();
                    clearTimer(timers.get(key));
                    timers.set(key, setTimer(() => {
                        timers.delete(key);
                        if (hits.some((w) => w.event === 'line')) readNew(full, f.name, rel);
                        if (hits.some((w) => w.event !== 'line')) onEvent({ type: 'file.changed', folder: f.name, file: rel });
                    }, 250));
                });
                watcher.on?.('error', (e) => log('warn', 'a watched folder stopped', { error: e.message }));
                watchers.push(watcher);
            } catch (e) { log('warn', 'a folder could not be watched', { error: e.message }); }
        }
    }
    return { refresh, close, _tails: tails };
}

module.exports = { validateFolder, resolveInFolder, matchName, cleanRel, createFiles, createFileWatch, TEXT_EXT, MAX_FOLDERS };
