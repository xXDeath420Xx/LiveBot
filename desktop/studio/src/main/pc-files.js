'use strict';
/*
 * Studio 0.2.31: PC voice commands, files and folders. Picks files in the PC's own folder list and moves or copies them
 * to another folder of that list, with an undo of the last move. Pure Node (fs, path); fs and the clock are injectable.
 * Every file-system call is asynchronous (fsImpl.promises): a copy of a large clip, a cross-drive move and their undo never
 * block Studio's main process (final review C2). select / move / copy / undo run one at a time (each waits for the one
 * before), so the journal always belongs to the last finished command and a select never sees a copy half-written.
 *
 * Offline folders (an unplugged drive, a NAS that is off): a command asks only the folders of the list that hold its
 * files or its destination (realpath, all at once), each given up on after rootTimeoutMs. A folder that did not answer,
 * or failed (gone), is unavailable for undo and refused for a move / copy / select into or out of it (not_found, with
 * .reason 'unavailable' when it did not answer), never treated as empty or safe.
 * Every realpath this module makes (folder checks, sources, undo targets) counts against hard caps, so Node's 4-thread
 * pool always keeps a free thread: at most MAX_INFLIGHT run at once (more wait for a slot within their time limit), and
 * a realpath still running past its limit ("hung") keeps its slot until Windows gives up. Checks of folders that have
 * not answered before, plus hung realpaths, never take more than MAX_HUNG slots, so one slot always stays for folders
 * that answered (warm() asks every listed folder once in the background, so healthy folders have answered before the
 * first command); only while MAX_INFLIGHT hang is nothing asked. A refusal caused only by these caps says "Too many
 * folders are not answering; try again shortly" (no folder is blamed). A folder check still running is
 * shared, never repeated. Once a folder has answered, the stat / readdir / open / copyFile calls that follow have no
 * time limit of their own (a folder that goes offline in that moment holds the command until Windows gives up).
 *
 * What a recogniser heard never becomes a path: `from` / `to` are folder ids from getFolders() ([{ id, name, path }]), and a
 * spoken file name only picks one of the files already listed in the source folder.
 *
 *   createPcFiles({ fsImpl = fs, now = Date.now, getFolders, logger, rootTimeoutMs = ROOT_TIMEOUT_MS })
 *                                                     fsImpl.promises is used (fs.promises by default); logger (a
 *                                                     function, or { warn }) gets local lines without paths
 *     select(target) -> Promise<[absolute path]>
 *       { kind, select: 'newest' | 'today', from? }   newest: the one file modified last; today: every file modified on
 *                                                     now()'s local day (at most MAX_FILES)
 *       { select: 'named', filename, from, kind? }    the file whose name (without extension, lower case, everything
 *                                                     not a letter or digit a space) is most like `filename`
 *                                                     (voice-match similarity >= NAME_MIN); refused as ambiguous when
 *                                                     the next one is within NAME_GAP. A kind, when given, must be
 *                                                     one of KIND_EXT's own keys (else bad_params)
 *       Only regular files directly in the source folder: no subfolders, no links/junctions, no names starting with '.',
 *       no desktop.ini / thumbs.db, no partial downloads (PARTIAL_EXT: .crdownload .part .partial .tmp .download, any
 *       case: a download still coming in is never "the newest download"), and never an empty placeholder of this
 *       module that could not be removed. Kinds: clip (video files), screenshot (images), download / file (any).
 *       select does no busy check (R18): move / copy refuse a busy file it picked.
 *       Source when none was said: clip → the folder named Videos, screenshot → Screenshots (else Pictures),
 *       download → Downloads; file (and named) need `from`.
 *     move(paths, toFolderId) -> Promise<{ moved: [{ from, to }] }>    journalled; undo() puts them back
 *     copy(paths, toFolderId) -> Promise<{ copied: [{ from, to }] }>   journalled as a copy: undo() does nothing after it
 *     warm() -> Promise<void>   checks every listed folder once in the background (never rejects); main calls it after
 *                            each refresh of the folder cache, so the first voice command finds them answered
 *     undo() -> Promise<{ undone }>   reverses the last command if it was a move: only files still at their moved-to place
 *                            (same size) go back; refused as `occupied`, with nothing moved, when an original place is
 *                            taken again. The journal is cleared after an undo; when an undo stops part-way, the journal
 *                            keeps only the files that did not go back. A refused command keeps the journal (R17).
 *
 * Safety, checked again at the time of every move or copy (nothing moves unless every file passes):
 *   - every source and the destination folder are realpath-resolved and must lie inside one of getFolders()'s folders
 *     (realpath-resolved too), so a junction, link or '..' that leads out is refused (outside)
 *   - a file modified less than BUSY_MS ago, or that cannot be opened exclusively, is refused (busy) and left untouched.
 *     On Windows the probe is a read-only open with libuv's exclusive-lock flag (UV_FS_O_EXLOCK: share mode 0), which
 *     fails (EBUSY) while any other program, such as OBS still recording, has the file open. A plain 'r+' open is NOT
 *     exclusive (libuv always shares read/write/delete) and fails on read-only files, so it is not used. Elsewhere there
 *     are no mandatory locks: the probe only opens it for reading, and the BUSY_MS rule does the work.
 *   - a name already taken in the destination gets " (2)", " (3)"...; nothing is ever overwritten. A move first claims
 *     its name with an exclusive create ('wx': an empty placeholder) and then renames onto that placeholder, so a file
 *     that appears under the same name in the meantime is never replaced (Windows' rename replaces its target). Copies
 *     use COPYFILE_EXCL.
 *   - nothing is ever deleted, except: the source of a move across drives, only after its copy's size matches; and an
 *     empty placeholder this module has just created, when the rename onto it fails. The placeholder is recognised by
 *     identity (the volume and file id recorded when it was created) and size 0, so an empty file another program put
 *     there instead is never removed; a placeholder that cannot be removed is logged locally and skipped by select.
 *   - at most MAX_FILES files per command
 *
 * Refusals are rejections (an Error with .code): busy, outside, occupied, not_found, ambiguous, too_many, bad_params;
 * failed when a cross-drive copy does not match (the original is kept, the copy stays where it was written). When a cross-drive copy
 * was verified but the source cannot be removed (in use), the error is busy with .copiedTo (the copy left in the
 * destination); that copy is journalled as a copy, so undo() leaves it alone. Windows' "access denied" (EPERM / EACCES)
 * is busy only when the source is in fact locked (the exclusive probe fails); otherwise it is failed with .reason
 * 'unwritable' (the destination folder cannot be written) or 'denied' (the file cannot be moved out of its folder).
 * An offline folder is not_found with .reason 'unavailable'.
 */
const fs = require('node:fs');
const path = require('node:path');
const { similarity } = require('./voice-match');

const MAX_FILES = 50;
const BUSY_MS = 10000;
const NAME_MIN = 0.8;
const NAME_GAP = 0.05;
const MAX_SUFFIX = 9999;
// libuv's UV_FS_O_EXLOCK (Windows: open with share mode 0, so it fails while anyone else has the file open). Node 22 does
// not expose it in fs.constants; the value is libuv's (include/uv/win.h).
const UV_FS_O_EXLOCK = 0x10000000;
const IN_USE = new Set(['EBUSY', 'EPERM', 'EACCES']);
const DENIED = new Set(['EPERM', 'EACCES']);
// an offline folder: each realpath is given up on after this long; at most MAX_INFLIGHT run at once (of libuv's 4
// threads), and while MAX_HUNG hang only folders that answered before are asked
const ROOT_TIMEOUT_MS = 2000;
const MAX_INFLIGHT = 3;
const MAX_HUNG = 2;

const KIND_EXT = Object.freeze({
    clip: Object.freeze(['.mp4', '.mkv', '.mov', '.flv', '.webm']),
    screenshot: Object.freeze(['.png', '.jpg', '.jpeg', '.webp']),
    download: null,
    file: null,
});
const SKIP_NAMES = new Set(['desktop.ini', 'thumbs.db']);
// a browser's (or a downloader's) file still being written
const PARTIAL_EXT = new Set(['.crdownload', '.part', '.partial', '.tmp', '.download']);

const err = (code, message) => Object.assign(new Error(message || code), { code });
const unavailable = (what, how = 'is not answering') => Object.assign(err('not_found', `${what} ${how}`), { reason: 'unavailable' });
// a folder not asked at all because of the caps: no folder is blamed
const tooMany = () => Object.assign(err('not_found', 'Too many folders are not answering; try again shortly'), { reason: 'unavailable' });
/** The refusal for a folder whose check gave { timeout } (capped: never asked). */
const downError = (name, r) => (r && r.capped ? tooMany() : unavailable(`The ${name} folder`));

/** Whether a path.relative() result climbs out ('..' as a whole segment; a name like '..x' does not). */
const climbs = (rel) => rel === '..' || rel.startsWith(`..${path.sep}`);

/** Lower case, everything that is not a letter or digit a space, spaces collapsed. */
function normName(s) {
    return String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const sameDay = (a, b) => {
    const x = new Date(a);
    const y = new Date(b);
    return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
};

function createPcFiles({ fsImpl = fs, now = () => Date.now(), getFolders, logger = null, rootTimeoutMs = ROOT_TIMEOUT_MS } = {}) {
    if (typeof getFolders !== 'function') throw new TypeError('getFolders is required');
    const fsp = fsImpl.promises || fs.promises;
    // { op: 'move' | 'copy', items: [{ from, to, size }], dirs: [the folders (as listed) the move used: undo checks them] }
    let journal = null;
    let turn = Promise.resolve(); // select / move / copy / undo, one at a time
    // our empty placeholders still on disk (a failed removal): key(path) → { dev, ino } (bigint) recorded at creation
    const placeholders = new Map();
    // folder checks still running: key(folder) → its ask(); the folders that answered their last check
    const probes = new Map();
    const answered = new Set();
    // every realpath of this module: running now, of those past their time limit, and those waiting for a slot
    let inFlight = 0;
    let hung = 0;
    let risky = 0; // running realpaths that are hung or of a folder that has not answered before (≤ MAX_HUNG start)
    const waiting = [];

    /** A local log line (no paths: only what happened and an error code). Never throws. */
    function warn(msg) {
        try { (typeof logger === 'function' ? logger : logger?.warn || logger?.log)?.call(logger, `[pc-files] ${msg}`); } catch { /* logging must not break */ }
    }

    /** Runs fn after the select / move / copy / undo before it has finished (whatever its outcome). */
    function oneAtATime(fn) {
        const run = turn.then(fn, fn);
        turn = run.then(() => {}, () => {});
        return run;
    }

    // the native realpath (uv_fs_realpath), like realpathSync.native
    const realpath = (p) => fsp.realpath(p);
    const folders = () => {
        const list = getFolders();
        return (Array.isArray(list) ? list : []).filter((f) => f && typeof f.path === 'string' && f.path);
    };
    const key = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);

    function folderById(id) {
        if (typeof id !== 'string' || !id) throw err('bad_params', 'Say which folder');
        const f = folders().find((x) => x.id === id);
        if (!f) throw err('not_found', 'That folder is not in the list');
        return f;
    }

    function folderByName(...names) {
        const list = folders();
        for (const n of names) {
            const f = list.find((x) => String(x.name ?? '').toLowerCase() === n.toLowerCase());
            if (f) return f;
        }
        throw err('not_found', `There is no ${names[0]} folder`);
    }

    /** Whether path b is a (lexical or real) path a or anything below it; both already key()ed. */
    function holds(a, b, allowSame = true) {
        const rel = path.relative(a, b);
        if (rel === '') return allowSame;
        return !climbs(rel) && !path.isAbsolute(rel);
    }

    // ── offline folders (E7) ──

    const canStart = (known) => inFlight < MAX_INFLIGHT && (known || risky < MAX_HUNG);

    /** Starts the asks waiting for a slot that may start now, in order. */
    function pump() {
        for (let i = 0; i < waiting.length;) {
            if (canStart(waiting[i].known)) waiting.splice(i, 1)[0].start(); else i += 1;
        }
    }

    /**
     * realpath(p), counted against the caps: { done, late, hung }. done → { value } | { error } | { timeout, capped } (it
     * never started); late → { timeout: true } after rootTimeoutMs ({ timeout, capped } when it never started). `known`:
     * p's folder answered before (may use the slot kept from never-answered and hung realpaths). Answer =
     * Promise.race([done, late]); a timed-out realpath keeps running (and its slot).
     */
    function ask(p, known) {
        const a = { known, started: false, hung: false };
        if (hung >= MAX_INFLIGHT || (!known && hung >= MAX_HUNG)) {
            a.done = a.late = Promise.resolve({ timeout: true, capped: true }); // not asked: it could take the last free thread
            return a;
        }
        let settle;
        a.done = new Promise((res) => { settle = res; });
        let timer = null;
        // not unref'd: it is short, and a command being awaited must get its answer
        a.late = new Promise((res) => {
            timer = setTimeout(() => {
                if (a.started) {
                    a.hung = true;
                    hung += 1;
                    if (!a.risky) { a.risky = true; risky += 1; }
                    res({ timeout: true });
                } else {
                    const i = waiting.indexOf(a);
                    if (i >= 0) waiting.splice(i, 1);
                    settle({ timeout: true, capped: true });
                    res({ timeout: true, capped: true });
                }
            }, rootTimeoutMs);
        });
        a.start = () => {
            a.started = true;
            inFlight += 1;
            a.risky = !known;
            if (a.risky) risky += 1;
            Promise.resolve().then(() => realpath(p)).then((value) => ({ value }), (error) => ({ error })).then((r) => {
                inFlight -= 1;
                if (a.hung) hung -= 1;
                if (a.risky) risky -= 1;
                clearTimeout(timer);
                settle(r);
                pump();
            });
        };
        if (canStart(known)) a.start(); else waiting.push(a);
        return a;
    }

    const answer = (a) => Promise.race([a.done, a.late]);

    /**
     * The folder's real path: { value } | { error } | { timeout: true } (not answering within rootTimeoutMs, or not asked
     * while others hang). A check still running is shared, not repeated.
     */
    function probeRoot(dir) {
        const k = key(dir);
        let a = probes.get(k);
        if (!a) {
            a = ask(dir, answered.has(k));
            if (!a.start && !a.hung) return answer(a); // not asked
            probes.set(k, a);
            a.late.then(() => { if (a.hung) answered.delete(k); });
            a.done.then((r) => {
                if (probes.get(k) === a) probes.delete(k);
                if (typeof r.value === 'string') answered.add(k); else if (r.error) answered.delete(k);
            });
        }
        return answer(a);
    }

    /** Checks every listed folder once (in the background, off any command). Never rejects. */
    async function warm() {
        try {
            const dirs = [...new Set(folders().map((f) => path.resolve(f.path)))];
            await Promise.all(dirs.map((d) => probeRoot(d)));
        } catch { /* a folder list that cannot be read: nothing to warm */ }
    }

    /**
     * Checks, all at once, the folders of the list that hold one of `paths` (or are one): { real: [real paths of those
     * that answered], down: [folders that did not answer, with .capped when not asked], failed: [folders whose check failed (gone)], of: Map(key(folder path) → its probe result), dirs: [the
     * folder paths checked] }. `paths` are compared as written (not real paths): a folder that is a junction or a mapped
     * drive is found by its own path.
     */
    async function rootsFor(paths) {
        const want = paths.map((p) => key(path.resolve(p)));
        const seen = new Map();
        for (const f of folders()) {
            const dir = path.resolve(f.path);
            if (!seen.has(key(dir)) && want.some((w) => holds(key(dir), w))) seen.set(key(dir), { f, dir });
        }
        const list = [...seen.values()];
        const res = await Promise.all(list.map((x) => probeRoot(x.dir)));
        const of = new Map(list.map((x, i) => [key(x.dir), res[i]]));
        return {
            real: res.filter((r) => typeof r.value === 'string').map((r) => r.value),
            down: list.filter((x, i) => res[i].timeout).map((x) => ({ ...x.f, capped: !!of.get(key(x.dir)).capped })),
            failed: list.filter((x, i) => res[i].error).map((x) => x.f),
            of,
            dirs: list.map((x) => x.dir),
        };
    }

    /** Throws unavailable when p lies in (or is) a folder that did not answer. */
    function refuseDown(p, down) {
        const k = key(path.resolve(p));
        const f = down.find((x) => holds(key(path.resolve(x.path)), k));
        if (f) throw downError(f.name, f);
    }

    /** Whether a real path is a folder of the list (allowRoot) or anything below one. */
    function inside(real, rootList, allowRoot) {
        const r = key(real);
        return rootList.some((root) => holds(key(root), r, allowRoot));
    }

    /** realpath(p) within rootTimeoutMs (p lies in a folder that has just answered). */
    async function realOrThrow(p, what) {
        const r = await answer(ask(p, true));
        if (r.timeout) throw r.capped ? tooMany() : unavailable(what);
        if (r.error) {
            if (r.error.code === 'ENOENT' || r.error.code === 'ENOTDIR') throw err('not_found', `${what} is not there`);
            throw r.error;
        }
        return r.value;
    }

    // ── select ──

    function sourceFolder(t) {
        if (t.from != null && t.from !== '') return folderById(t.from);
        if (t.select === 'named') throw err('bad_params', 'Say which folder the file is in');
        if (t.kind === 'clip') return folderByName('Videos');
        if (t.kind === 'screenshot') return folderByName('Screenshots', 'Pictures');
        if (t.kind === 'download') return folderByName('Downloads');
        throw err('bad_params', 'Say which folder the files are in');
    }

    /** Whether the file at full is our own empty placeholder that could not be removed. */
    async function isOurPlaceholder(full) {
        const id = placeholders.get(key(full));
        if (!id) return false;
        try {
            const st = await fsp.lstat(full, { bigint: true });
            if (st.dev === id.dev && st.ino === id.ino && st.size === 0n) return true;
        } catch { /* gone */ }
        placeholders.delete(key(full)); // removed or written to since: a real file again
        return false;
    }

    /** Regular files directly in the folder: [{ name, path, mtimeMs }]. */
    async function listFiles(folder, exts) {
        const dir = path.resolve(folder.path);
        const probe = await probeRoot(dir);
        if (probe.timeout) throw downError(folder.name, probe);
        let entries;
        try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) {
            if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) throw err('not_found', `The ${folder.name} folder is not there`);
            throw e;
        }
        const out = [];
        for (const d of entries) {
            if (!d.isFile()) continue; // folders, links and junctions are never picked
            const name = d.name;
            if (name.startsWith('.') || SKIP_NAMES.has(name.toLowerCase())) continue;
            if (PARTIAL_EXT.has(path.extname(name).toLowerCase())) continue;
            if (exts && !exts.includes(path.extname(name).toLowerCase())) continue;
            const full = path.join(dir, name);
            let st;
            try { st = await fsp.lstat(full); } catch { continue; }
            if (!st.isFile()) continue;
            if (placeholders.size && await isOurPlaceholder(full)) continue;
            out.push({ name, path: full, mtimeMs: st.mtimeMs });
        }
        return out;
    }

    const knownKind = (k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(KIND_EXT, k);

    async function select(t) {
        if (!t || typeof t !== 'object') throw err('bad_params', 'Say which files');
        const how = t.select;
        if (how !== 'newest' && how !== 'today' && how !== 'named') throw err('bad_params', 'Say newest, today\'s or a file name');
        const anyKind = how === 'named' && t.kind == null;
        if (!anyKind && !knownKind(t.kind)) throw err('bad_params', 'Say clips, screenshots, downloads or files');
        const folder = sourceFolder(t);
        const exts = anyKind ? null : KIND_EXT[t.kind];

        if (how === 'named') {
            const want = normName(t.filename);
            if (!want) throw err('bad_params', 'Say the file name');
            const scored = (await listFiles(folder, exts))
                .map((f) => ({ f, score: similarity(normName(path.parse(f.name).name), want) }))
                .sort((a, b) => b.score - a.score);
            const best = scored[0];
            if (!best || best.score < NAME_MIN) throw err('not_found', `No file like that in ${folder.name}`);
            const second = scored[1];
            if (second && best.score - second.score <= NAME_GAP + 1e-9) throw err('ambiguous', `More than one file in ${folder.name} sounds like that`);
            return [best.f.path];
        }

        const files = await listFiles(folder, exts);
        if (how === 'newest') {
            if (!files.length) throw err('not_found', `Nothing like that in ${folder.name}`);
            let best = files[0];
            for (const f of files) if (f.mtimeMs > best.mtimeMs) best = f;
            return [best.path];
        }
        const today = now();
        const picked = files.filter((f) => sameDay(f.mtimeMs, today)).sort((a, b) => a.mtimeMs - b.mtimeMs);
        if (!picked.length) throw err('not_found', `Nothing like that from today in ${folder.name}`);
        if (picked.length > MAX_FILES) throw err('too_many', `That is ${picked.length} files; at most ${MAX_FILES} at once`);
        return picked.map((f) => f.path);
    }

    // ── move / copy ──

    /** Throws busy when another program holds the file (Windows: the exclusive open fails). */
    async function checkUnlocked(real) {
        const flags = process.platform === 'win32' ? (fs.constants.O_RDONLY | UV_FS_O_EXLOCK) : fs.constants.O_RDONLY;
        let fh;
        try { fh = await fsp.open(real, flags); } catch (e) {
            if (e && IN_USE.has(e.code)) throw err('busy', `${path.basename(real)} is in use`);
            if (e && e.code === 'ENOENT') throw err('not_found', `${path.basename(real)} is not there`);
            throw e;
        }
        await fh.close();
    }

    /** Whether another program holds src right now (the exclusive probe fails as in use). */
    async function lockedNow(src) {
        try { await checkUnlocked(src); return false; } catch (e) { return !!e && e.code === 'busy'; }
    }

    /** How src opens for plain reading now: 'ok', 'busy' (another program holds it) or 'unreadable' (access denied). */
    async function readable(src) {
        let fh;
        try { fh = await fsp.open(src, 'r'); } catch (e) {
            if (e && e.code === 'EBUSY') return 'busy';
            if (e && DENIED.has(e.code)) return 'unreadable';
            return 'ok'; // gone or other: the caller's own error stands
        }
        await fh.close().catch(() => {});
        return 'ok';
    }

    /**
     * The refusal for a failed rename / copy of src: in use → busy; access denied → busy only when src is in fact locked;
     * for a copy, an unreadable src is failed with reason 'unreadable'; else failed with `reason` ('unwritable': Windows
     * refused the copy into the destination folder; 'denied': src cannot leave its folder).
     */
    async function refusal(e, src, reason, message) {
        if (e && e.code === 'EBUSY') return err('busy', `${path.basename(src)} is in use`);
        if (e && DENIED.has(e.code)) {
            if (reason === 'unwritable') {
                const how = await readable(src);
                if (how === 'busy') return err('busy', `${path.basename(src)} is in use`);
                if (how === 'unreadable') return Object.assign(err('failed', `${path.basename(src)} cannot be read`), { reason: 'unreadable', cause: e });
            }
            if (await lockedNow(src)) return err('busy', `${path.basename(src)} is in use`);
            return Object.assign(err('failed', message), { reason, cause: e });
        }
        if (e && e.code === 'ENOENT') return err('not_found', `${path.basename(src)} is not there`);
        return e;
    }

    /** Every check for one command, before anything moves: [{ real, size, destDir }]. */
    async function prepare(paths, toFolderId, op) {
        if (!Array.isArray(paths) || !paths.length) throw err('bad_params', 'Say which files');
        if (paths.length > MAX_FILES) throw err('too_many', `That is ${paths.length} files; at most ${MAX_FILES} at once`);
        const dest = folderById(toFolderId);
        for (const p of paths) if (typeof p !== 'string' || !p || !path.isAbsolute(p)) throw err('bad_params', 'Not a file path');
        const { real: rootList, down, of, dirs } = await rootsFor([dest.path, ...paths]);
        refuseDown(dest.path, down);
        const destProbe = of.get(key(path.resolve(dest.path)));
        if (destProbe?.error) {
            if (destProbe.error.code === 'ENOENT' || destProbe.error.code === 'ENOTDIR') throw err('not_found', `The ${dest.name} folder is not there`);
            throw destProbe.error;
        }
        const destDir = destProbe.value;
        if (!inside(destDir, rootList, true)) throw err('outside', `The ${dest.name} folder is outside the folder list`);
        let destSt;
        try { destSt = await fsp.stat(destDir); } catch { throw err('not_found', `The ${dest.name} folder is not there`); }
        if (!destSt.isDirectory()) throw err('not_found', `The ${dest.name} folder is not there`);

        const t = now();
        const seen = new Set();
        const out = [];
        for (const p of paths) {
            refuseDown(p, down);
            const real = await realOrThrow(path.resolve(p), path.basename(p));
            if (!inside(real, rootList, false)) throw err('outside', `${path.basename(p)} is outside the folder list`);
            let st;
            try { st = await fsp.stat(real); } catch (e) {
                if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) throw err('not_found', `${path.basename(p)} is not there`);
                throw e;
            }
            if (!st.isFile()) throw err('bad_params', `${path.basename(p)} is not a file`);
            if (seen.has(key(real))) continue;
            seen.add(key(real));
            if (op === 'move' && key(path.dirname(real)) === key(destDir)) throw err('bad_params', `${path.basename(p)} is already in ${dest.name}`);
            if (t - st.mtimeMs < BUSY_MS) throw err('busy', `${path.basename(p)} changed a moment ago; it may still be being written`);
            await checkUnlocked(real);
            out.push({ from: p, real, size: st.size });
        }
        return { items: out, destDir, destName: dest.name, dirs };
    }

    const exists = async (p) => {
        try { await fsp.lstat(p); return true; } catch (e) {
            if (e && e.code === 'ENOENT') return false;
            throw e;
        }
    };

    /** The names to try in dir: "name.ext", "name (2).ext", "name (3).ext"... */
    function* candidates(dir, base) {
        const ext = path.extname(base);
        const stem = base.slice(0, base.length - ext.length);
        for (let n = 1; n <= MAX_SUFFIX; n++) yield path.join(dir, n === 1 ? base : `${stem} (${n})${ext}`);
    }

    /**
     * Claims the name with an exclusive create (an empty placeholder): its identity { dev, ino } (null fields when it
     * cannot be read: then it is never removed), or null when the name is taken.
     */
    async function reserve(p, label) {
        let fh;
        try { fh = await fsp.open(p, 'wx'); } catch (e) {
            if (e && e.code === 'EEXIST') return null;
            if (e && DENIED.has(e.code)) throw Object.assign(err('failed', `The ${label} folder cannot be written to`), { reason: 'unwritable', cause: e });
            throw e;
        }
        let id = { dev: null, ino: null };
        try {
            const st = await fh.stat({ bigint: true });
            // some SMB servers report file id 0: no identity, so it is never removed
            if (st.ino !== 0n) id = { dev: st.dev, ino: st.ino };
        } catch { /* unknown identity: never removed */ } finally {
            await fh.close().catch(() => {});
        }
        placeholders.set(key(p), id);
        return id;
    }

    /** Removes the empty placeholder this module made at p (same file, still empty); never anything else. Logs a failure. */
    async function release(p, id) {
        let why;
        try {
            const st = await fsp.lstat(p, { bigint: true });
            const unknown = id.dev === null || id.ino === null || id.ino === 0n || st.ino === 0n;
            if (unknown || st.dev !== id.dev || st.ino !== id.ino) {
                placeholders.delete(key(p)); // not (known to be) ours: left alone, and select may pick it
                why = unknown ? 'its identity could not be read' : 'another program replaced it';
            } else if (!st.isFile() || st.size !== 0n) {
                placeholders.delete(key(p));
                why = 'something was written into it';
            } else {
                await fsp.unlink(p);
                placeholders.delete(key(p));
                return;
            }
        } catch (e) {
            if (e && e.code === 'ENOENT') { placeholders.delete(key(p)); return; }
            why = `it could not be removed: ${e?.code || 'error'}`;
        }
        warn(`an empty placeholder was left in place (${why})`);
    }

    /** Copies src to p only if nothing is there (false when the name is taken), then checks the copy's size. */
    async function copyTo(src, p, size, label) {
        try { await fsp.copyFile(src, p, fs.constants.COPYFILE_EXCL); } catch (e) {
            if (e && e.code === 'EEXIST') return false;
            throw await refusal(e, src, 'unwritable', `Windows refused the copy into the ${label} folder`);
        }
        const got = (await fsp.stat(p)).size;
        const now2 = (await fsp.stat(src)).size;
        if (got !== size || now2 !== size) throw err('failed', `The copy of ${path.basename(src)} does not match; the original is kept`);
        return true;
    }

    /**
     * Moves src to exactly p: true, or false when p is taken. Same drive: claim p, rename onto the placeholder. Across
     * drives (EXDEV): copy (exclusive), size check, then (only then) the source is removed.
     */
    async function moveTo(src, p, size, label) {
        const id = await reserve(p, label);
        if (!id) return false;
        try {
            await fsp.rename(src, p);
            placeholders.delete(key(p)); // replaced by the file itself
            return true;
        } catch (e) {
            await release(p, id);
            if (!e || e.code !== 'EXDEV') throw await refusal(e, src, 'denied', `${path.basename(src)} cannot be moved out of its folder`);
        }
        if (!(await copyTo(src, p, size, label))) return false;
        try {
            await fsp.unlink(src); // the one removal of real content: the source of a verified cross-drive move
        } catch (e) {
            const why = e && IN_USE.has(e.code) ? 'is in use' : 'could not be removed';
            throw Object.assign(err('busy', `${path.basename(src)} ${why}; a copy was left at ${p}`), { copiedTo: p, cause: e });
        }
        return true;
    }

    /** Moves into dir under the first free name. */
    async function moveInto(src, dir, size, label) {
        for (const p of candidates(dir, path.basename(src))) if (await moveTo(src, p, size, label)) return p;
        throw err('occupied', `No free name for ${path.basename(src)}`);
    }

    async function copyInto(src, dir, size, label) {
        for (const p of candidates(dir, path.basename(src))) if (await copyTo(src, p, size, label)) return p;
        throw err('occupied', `No free name for ${path.basename(src)}`);
    }

    async function move(paths, toFolderId) {
        const { items, destDir, destName, dirs } = await prepare(paths, toFolderId, 'move');
        const moved = [];
        const copiedOnly = [];
        try {
            for (const it of items) {
                try {
                    const to = await moveInto(it.real, destDir, it.size, destName);
                    moved.push({ from: it.from, to, real: it.real, size: it.size });
                } catch (e) {
                    if (e && e.copiedTo) copiedOnly.push({ from: it.real, to: e.copiedTo, size: it.size, copyOnly: true });
                    throw e;
                }
            }
        } finally {
            // whatever did move is undoable, even when a later file failed; a copy left by a failed cross-drive move is not
            if (moved.length || copiedOnly.length) {
                journal = { op: moved.length ? 'move' : 'copy', dirs,
                    items: [...moved.map((m) => ({ from: m.real, to: m.to, size: m.size })), ...copiedOnly] };
            }
        }
        return { moved: moved.map((m) => ({ from: m.from, to: m.to })) };
    }

    async function copy(paths, toFolderId) {
        const { items, destDir, destName } = await prepare(paths, toFolderId, 'copy');
        const copied = [];
        try {
            for (const it of items) copied.push({ from: it.from, to: await copyInto(it.real, destDir, it.size, destName) });
        } finally {
            if (copied.length) journal = { op: 'copy', items: copied.map((c) => ({ from: c.from, to: c.to, copyOnly: true })) };
        }
        return { copied };
    }

    // ── undo ──

    async function undo() {
        if (!journal || journal.op !== 'move') return { undone: 0 };
        const items = journal.items.filter((it) => !it.copyOnly); // copies are never undone (that would be a delete)
        // the folders the move used (the journal holds real paths, which a junction or mapped-drive folder does not hold
        // as written); one that does not answer, or is gone (an unplugged drive fails at once), refuses the whole undo and
        // the journal is kept: its files are not "moved on since"
        const { real: rootList, down, failed } = await rootsFor(journal.dirs || []);
        if (down.length) throw downError(down[0].name, down[0]);
        if (failed.length) throw unavailable(`The ${failed[0].name} folder`, 'cannot be reached');
        const back = [];
        for (const it of items) {
            // only a file whose folder has just answered can have "moved on"
            if (!inside(it.to, rootList, false)) throw err('outside', `${path.basename(it.to)} is outside the folder list`);
            let st;
            try { st = await fsp.lstat(it.to); } catch (e) {
                if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) continue; // moved on since: left alone
                throw e;
            }
            if (!st.isFile() || st.size !== it.size) continue; // something else sits there now
            const real = await realOrThrow(it.to, path.basename(it.to));
            if (!inside(real, rootList, false)) throw err('outside', `${path.basename(it.to)} is outside the folder list`);
            const dir = await realOrThrow(path.dirname(it.from), `The folder ${path.basename(it.from)} came from`);
            if (!inside(dir, rootList, true)) throw err('outside', `The folder ${path.basename(it.from)} came from is outside the folder list`);
            back.push({ item: it, from: path.join(dir, path.basename(it.from)), to: real, size: it.size });
        }
        for (const b of back) if (await exists(b.from)) throw err('occupied', `There is a new ${path.basename(b.from)} where it was`);
        for (const b of back) await checkUnlocked(b.to);
        const done = new Set();
        try {
            for (const b of back) {
                try {
                    // claimed exclusively: a file that appeared there since the check above is never replaced
                    if (!(await moveTo(b.to, b.from, b.size, path.basename(path.dirname(b.from))))) throw err('occupied', `There is a new ${path.basename(b.from)} where it was`);
                } catch (e) {
                    if (e && e.copiedTo) done.add(b.item); // its original place holds it again (a copy); the moved one stays
                    throw e;
                }
                done.add(b.item);
            }
            journal = null;
        } finally {
            // stopped part-way: the journal keeps only what did not go back
            if (journal && done.size) {
                const left = journal.items.filter((it) => !done.has(it));
                journal = left.some((it) => !it.copyOnly) ? { op: 'move', items: left, dirs: journal.dirs } : null;
            }
        }
        return { undone: done.size };
    }

    return {
        select: (t) => oneAtATime(() => select(t)),
        warm,
        move: (paths, toFolderId) => oneAtATime(() => move(paths, toFolderId)),
        copy: (paths, toFolderId) => oneAtATime(() => copy(paths, toFolderId)),
        undo: () => oneAtATime(() => undo()),
    };
}

module.exports = { createPcFiles, MAX_FILES, BUSY_MS, NAME_MIN, NAME_GAP, KIND_EXT, PARTIAL_EXT, normName, UV_FS_O_EXLOCK,
    ROOT_TIMEOUT_MS, MAX_INFLIGHT, MAX_HUNG };
