'use strict';
/*
 * PC voice commands (0.2.31): moving and copying files, with undo (src/main/pc-files.js).
 * Every test works in its own folder under one temp root made here (fs.mkdtempSync under os.tmpdir()) and removed at the
 * end; nothing else in %TEMP% and none of the PC's real folders (Videos, Downloads...) is touched. The clock is injected
 * (NOW), file ages are set with fs.utimesSync. Locks and cross-drive moves are simulated through an injected fs, whose
 * promises (the only fs calls pc-files makes: final review C2) are overridden with withP().
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPcFiles, MAX_FILES, BUSY_MS } = require('../src/main/pc-files');

// realpath: the module answers with real paths, so the expectations use the long form even if %TEMP% is a short (8.3) name
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cf-pcfiles-')));
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const NOW = new Date(2026, 11, 10, 15, 0, 0).getTime();
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/** A fresh set of folders: Videos, Clips, Pictures, Screenshots, Downloads, Docs (in the list) and outside (not in it). */
function setup() {
    const base = fs.mkdtempSync(path.join(ROOT, 't-'));
    const dirs = {};
    for (const n of ['Videos', 'Clips', 'Pictures', 'Screenshots', 'Downloads', 'Docs', 'outside']) {
        dirs[n] = path.join(base, n);
        fs.mkdirSync(dirs[n]);
    }
    const folders = ['Videos', 'Clips', 'Pictures', 'Screenshots', 'Downloads', 'Docs']
        .map((n) => ({ id: `f-${n.toLowerCase()}`, name: n, path: dirs[n] }));
    return { base, dirs, folders };
}

/** Writes a file aged `ageMs` before NOW. */
function put(file, ageMs, text = 'x') {
    fs.writeFileSync(file, text);
    const t = (NOW - ageMs) / 1000;
    fs.utimesSync(file, t, t);
    return file;
}

/** fs with some of fs.promises replaced (pc-files calls only fsImpl.promises). */
const withP = (over) => ({ ...fs, promises: { ...fs.promises, ...over } });

function make(env, extra = {}) {
    return createPcFiles({ now: () => NOW, getFolders: () => env.folders, ...extra });
}

test('constants', () => {
    assert.equal(MAX_FILES, 50);
    assert.equal(BUSY_MS, 10000);
});

test('newest clip is chosen by modified time, only video files, in the Videos folder by default', async () => {
    const env = setup();
    put(path.join(env.dirs.Videos, 'old.mp4'), 3 * HOUR);
    put(path.join(env.dirs.Videos, 'newest.mkv'), 1 * HOUR);
    put(path.join(env.dirs.Videos, 'middle.mov'), 2 * HOUR);
    put(path.join(env.dirs.Videos, 'notes.txt'), 1 * MIN); // newer, but not a clip
    put(path.join(env.dirs.Videos, '.hidden.mp4'), 1 * MIN); // hidden
    fs.mkdirSync(path.join(env.dirs.Videos, 'sub.mp4')); // a folder, never a file
    put(path.join(env.dirs.Clips, 'elsewhere.mp4'), 1 * MIN); // another folder
    const files = make(env);
    const got = await files.select({ kind: 'clip', select: 'newest', to: 'f-clips' });
    assert.deepEqual(got, [path.join(env.dirs.Videos, 'newest.mkv')]);
});

test('newest with a named source folder; nothing there → not_found', async () => {
    const env = setup();
    put(path.join(env.dirs.Clips, 'a.mp4'), 2 * HOUR);
    put(path.join(env.dirs.Clips, 'b.webm'), 1 * HOUR);
    const files = make(env);
    assert.deepEqual(await files.select({ kind: 'clip', select: 'newest', from: 'f-clips', to: 'f-videos' }), [path.join(env.dirs.Clips, 'b.webm')]);
    await assert.rejects(() => files.select({ kind: 'clip', select: 'newest', to: 'f-clips' }), { code: 'not_found' });
    await assert.rejects(() => files.select({ kind: 'clip', select: 'newest', from: 'f-nope', to: 'f-clips' }), { code: 'not_found' });
});

test("today's screenshots: only today's, only images, from Screenshots (or Pictures when there is none)", async () => {
    const env = setup();
    put(path.join(env.dirs.Screenshots, 'a.png'), 1 * HOUR);
    put(path.join(env.dirs.Screenshots, 'b.JPG'), 2 * HOUR);
    put(path.join(env.dirs.Screenshots, 'c.webp'), 26 * HOUR); // yesterday
    put(path.join(env.dirs.Screenshots, 'd.txt'), 1 * HOUR); // not an image
    put(path.join(env.dirs.Screenshots, 'desktop.ini'), 1 * HOUR);
    put(path.join(env.dirs.Pictures, 'p.png'), 1 * HOUR);
    const files = make(env);
    const got = (await files.select({ kind: 'screenshot', select: 'today', to: 'f-docs' })).sort();
    assert.deepEqual(got, [path.join(env.dirs.Screenshots, 'a.png'), path.join(env.dirs.Screenshots, 'b.JPG')].sort());

    const noShots = { folders: env.folders.filter((f) => f.name !== 'Screenshots') };
    assert.deepEqual(await make(noShots).select({ kind: 'screenshot', select: 'today', to: 'f-docs' }), [path.join(env.dirs.Pictures, 'p.png')]);
});

test('downloads default to Downloads (any file); file kind needs a source folder', async () => {
    const env = setup();
    put(path.join(env.dirs.Downloads, 'setup.zip'), 1 * HOUR);
    const files = make(env);
    assert.deepEqual(await files.select({ kind: 'download', select: 'newest', to: 'f-docs' }), [path.join(env.dirs.Downloads, 'setup.zip')]);
    await assert.rejects(() => files.select({ kind: 'file', select: 'newest', to: 'f-docs' }), { code: 'bad_params' });
    await assert.rejects(() => files.select({ kind: 'clip', select: 'sideways', to: 'f-docs' }), { code: 'bad_params' });
    await assert.rejects(() => files.select(null), { code: 'bad_params' });
});

test('named: best fuzzy match on the name without extension; ambiguous and not_found refused; from required', async () => {
    const env = setup();
    put(path.join(env.dirs.Clips, 'Boss_Fight-Final.mp4'), 1 * HOUR);
    put(path.join(env.dirs.Clips, 'intro.mp4'), 1 * HOUR);
    put(path.join(env.dirs.Clips, 'stream clip a.mp4'), 1 * HOUR);
    put(path.join(env.dirs.Clips, 'stream clip b.mp4'), 1 * HOUR);
    const files = make(env);
    assert.deepEqual(await files.select({ select: 'named', filename: 'boss fight final', from: 'f-clips', to: 'f-videos' }),
        [path.join(env.dirs.Clips, 'Boss_Fight-Final.mp4')]);
    assert.deepEqual(await files.select({ select: 'named', filename: 'boss fight finale', from: 'f-clips', app: 'a-vlc' }),
        [path.join(env.dirs.Clips, 'Boss_Fight-Final.mp4')]);
    await assert.rejects(() => files.select({ select: 'named', filename: 'stream clip', from: 'f-clips', to: 'f-videos' }), { code: 'ambiguous' });
    await assert.rejects(() => files.select({ select: 'named', filename: 'banana bread', from: 'f-clips', to: 'f-videos' }), { code: 'not_found' });
    await assert.rejects(() => files.select({ select: 'named', filename: 'intro', to: 'f-videos' }), { code: 'bad_params' });
    await assert.rejects(() => files.select({ select: 'named', filename: '', from: 'f-clips', to: 'f-videos' }), { code: 'bad_params' });
});

test('more than 50 of today → too_many', async () => {
    const env = setup();
    for (let i = 0; i < 51; i++) put(path.join(env.dirs.Screenshots, `s${i}.png`), 1 * HOUR);
    await assert.rejects(() => make(env).select({ kind: 'screenshot', select: 'today', to: 'f-docs' }), { code: 'too_many' });
});

test('move: the file goes to the folder; a name collision gets " (2)", " (3)"', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'clip.mp4'), 1 * HOUR, 'one');
    const b = put(path.join(env.dirs.Docs, 'clip.mp4'), 1 * HOUR, 'two');
    const c = put(path.join(env.dirs.Screenshots, 'clip.mp4'), 1 * HOUR, 'three');
    put(path.join(env.dirs.Clips, 'clip.mp4'), 1 * HOUR, 'already here');
    const files = make(env);
    const r1 = await files.move([a], 'f-clips');
    assert.deepEqual(r1, { moved: [{ from: a, to: path.join(env.dirs.Clips, 'clip (2).mp4') }] });
    assert.equal(fs.existsSync(a), false);
    assert.equal(fs.readFileSync(path.join(env.dirs.Clips, 'clip (2).mp4'), 'utf8'), 'one');
    assert.equal(fs.readFileSync(path.join(env.dirs.Clips, 'clip.mp4'), 'utf8'), 'already here');
    const r2 = await files.move([b, c], 'f-clips');
    assert.deepEqual(r2.moved.map((m) => path.basename(m.to)), ['clip (3).mp4', 'clip (4).mp4']);
});

test('copy: the original stays; collisions suffixed; undo after a copy does nothing', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'clip.mp4'), 1 * HOUR, 'one');
    put(path.join(env.dirs.Clips, 'clip.mp4'), 1 * HOUR, 'already here');
    const files = make(env);
    const r = await files.copy([a], 'f-clips');
    assert.deepEqual(r, { copied: [{ from: a, to: path.join(env.dirs.Clips, 'clip (2).mp4') }] });
    assert.equal(fs.readFileSync(a, 'utf8'), 'one');
    assert.equal(fs.readFileSync(path.join(env.dirs.Clips, 'clip (2).mp4'), 'utf8'), 'one');
    assert.deepEqual(await files.undo(), { undone: 0 });
    assert.equal(fs.existsSync(path.join(env.dirs.Clips, 'clip (2).mp4')), true);
    assert.equal(fs.existsSync(a), true);
});

test('undo moves the last move back; a second undo does nothing', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const b = put(path.join(env.dirs.Videos, 'b.mp4'), 1 * HOUR, 'B');
    const files = make(env);
    assert.deepEqual(await files.undo(), { undone: 0 }); // nothing yet
    await files.move([a, b], 'f-clips');
    assert.equal(fs.existsSync(a), false);
    assert.deepEqual(await files.undo(), { undone: 2 });
    assert.equal(fs.readFileSync(a, 'utf8'), 'A');
    assert.equal(fs.readFileSync(b, 'utf8'), 'B');
    assert.deepEqual(fs.readdirSync(env.dirs.Clips), []);
    assert.deepEqual(await files.undo(), { undone: 0 });
});

test('undo moves back only files still where they were moved to', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const b = put(path.join(env.dirs.Videos, 'b.mp4'), 1 * HOUR, 'B');
    const files = make(env);
    await files.move([a, b], 'f-clips');
    fs.renameSync(path.join(env.dirs.Clips, 'b.mp4'), path.join(env.dirs.Docs, 'b.mp4')); // the streamer moved it on
    assert.deepEqual(await files.undo(), { undone: 1 });
    assert.equal(fs.existsSync(a), true);
    assert.equal(fs.existsSync(b), false);
    assert.equal(fs.existsSync(path.join(env.dirs.Docs, 'b.mp4')), true);
});

test('undo refused (occupied) when the original place is taken again; nothing moves', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const b = put(path.join(env.dirs.Videos, 'b.mp4'), 1 * HOUR, 'B');
    const files = make(env);
    await files.move([a, b], 'f-clips');
    put(b, 1 * MIN, 'a new b');
    await assert.rejects(() => files.undo(), { code: 'occupied' });
    assert.equal(fs.existsSync(a), false);
    assert.equal(fs.readFileSync(path.join(env.dirs.Clips, 'a.mp4'), 'utf8'), 'A');
    assert.equal(fs.readFileSync(b, 'utf8'), 'a new b');
    assert.equal(fs.readFileSync(path.join(env.dirs.Clips, 'b.mp4'), 'utf8'), 'B');
});

test('a file written 2 s ago is busy: refused, untouched (OBS still writing)', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'recording.mkv'), 2000);
    const old = put(path.join(env.dirs.Videos, 'old.mkv'), 1 * HOUR);
    const files = make(env);
    await assert.rejects(() => files.move([old, a], 'f-clips'), { code: 'busy' });
    await assert.rejects(() => files.copy([a], 'f-clips'), { code: 'busy' });
    assert.equal(fs.existsSync(a), true);
    assert.equal(fs.existsSync(old), true, 'nothing moves when one file is refused');
    assert.deepEqual(fs.readdirSync(env.dirs.Clips), []);
});

test('a file another program holds open is busy (EBUSY / EPERM on the exclusive open)', async () => {
    for (const code of ['EBUSY', 'EPERM']) {
        const env = setup();
        const a = put(path.join(env.dirs.Videos, 'locked.mkv'), 1 * HOUR);
        const fsImpl = withP({ open(p, flags, ...rest) {
            if (path.resolve(p).toLowerCase() === path.resolve(a).toLowerCase()) return Promise.reject(Object.assign(new Error('locked'), { code }));
            return fs.promises.open(p, flags, ...rest);
        } });
        const files = make(env, { fsImpl });
        await assert.rejects(() => files.move([a], 'f-clips'), { code: 'busy' });
        assert.equal(fs.existsSync(a), true);
    }
});

test('a path outside the folders is refused: through ".." and through a junction', async () => {
    const env = setup();
    const outsideFile = put(path.join(env.dirs.outside, 'secret.mp4'), 1 * HOUR);
    const files = make(env);
    const dotdot = path.join(env.dirs.Videos, '..', 'outside', 'secret.mp4');
    await assert.rejects(() => files.move([dotdot], 'f-clips'), { code: 'outside' });
    await assert.rejects(() => files.copy([dotdot], 'f-clips'), { code: 'outside' });
    let linked = false;
    try {
        fs.symlinkSync(env.dirs.outside, path.join(env.dirs.Videos, 'sneaky'), 'junction');
        linked = true;
    } catch { /* this OS will not make one; the ".." case above still runs */ }
    if (linked) {
        await assert.rejects(() => files.move([path.join(env.dirs.Videos, 'sneaky', 'secret.mp4')], 'f-clips'), { code: 'outside' });
        // a junction is never selected either (only regular files directly in the folder)
        await assert.rejects(() => files.select({ select: 'named', filename: 'sneaky', from: 'f-videos', to: 'f-clips' }), { code: 'not_found' });
    }
    assert.equal(fs.existsSync(outsideFile), true);
    assert.deepEqual(fs.readdirSync(env.dirs.Clips), []);
});

test('destination: unknown folder → not_found; a folder that left the list → refused', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR);
    let list = env.folders;
    const files = createPcFiles({ now: () => NOW, getFolders: () => list });
    await assert.rejects(() => files.move([a], 'f-nope'), { code: 'not_found' });
    await assert.rejects(() => files.move([a]), { code: 'bad_params' });
    // the source folder is dropped from the list between select and move: the source is now outside every folder
    list = env.folders.filter((f) => f.name !== 'Videos');
    await assert.rejects(() => files.move([a], 'f-clips'), { code: 'outside' });
    assert.equal(fs.existsSync(a), true);
});

test('51 files → too_many; none, a missing file, a folder, a move into its own folder → refused', async () => {
    const env = setup();
    const many = [];
    for (let i = 0; i < 51; i++) many.push(put(path.join(env.dirs.Videos, `c${i}.mp4`), 1 * HOUR));
    const files = make(env);
    await assert.rejects(() => files.move(many, 'f-clips'), { code: 'too_many' });
    await assert.rejects(() => files.copy(many, 'f-clips'), { code: 'too_many' });
    assert.equal(fs.readdirSync(env.dirs.Clips).length, 0);
    await assert.rejects(() => files.move([], 'f-clips'), { code: 'bad_params' });
    await assert.rejects(() => files.move('x', 'f-clips'), { code: 'bad_params' });
    await assert.rejects(() => files.move([path.join(env.dirs.Videos, 'gone.mp4')], 'f-clips'), { code: 'not_found' });
    fs.mkdirSync(path.join(env.dirs.Videos, 'adir'));
    await assert.rejects(() => files.move([path.join(env.dirs.Videos, 'adir')], 'f-clips'), { code: 'bad_params' });
    await assert.rejects(() => files.move([many[0]], 'f-videos'), { code: 'bad_params' });
    assert.equal(fs.existsSync(many[0]), true);
});

test('cross-drive move: copy, size check, then the source is removed; size mismatch keeps the source', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'big.mp4'), 1 * HOUR, '0123456789');
    const exdev = withP({ async rename() { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); } });
    const files = make(env, { fsImpl: exdev });
    const r = await files.move([a], 'f-clips');
    assert.deepEqual(r.moved, [{ from: a, to: path.join(env.dirs.Clips, 'big.mp4') }]);
    assert.equal(fs.existsSync(a), false);
    assert.equal(fs.readFileSync(path.join(env.dirs.Clips, 'big.mp4'), 'utf8'), '0123456789');
    // and back again across the drive
    assert.deepEqual(await files.undo(), { undone: 1 });
    assert.equal(fs.readFileSync(a, 'utf8'), '0123456789');
    assert.equal(fs.existsSync(path.join(env.dirs.Clips, 'big.mp4')), false);

    const short = { ...exdev, promises: { ...exdev.promises, async copyFile(src, dest, mode) { await fs.promises.copyFile(src, dest, mode); await fs.promises.truncate(dest, 3); } } };
    const bad = make(env, { fsImpl: short });
    await assert.rejects(() => bad.move([a], 'f-clips'), (e) => e.code === 'failed');
    assert.equal(fs.readFileSync(a, 'utf8'), '0123456789', 'the source stays when the copy does not match');
});

test('nothing is ever deleted except the source of a verified cross-drive move', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR);
    const b = put(path.join(env.dirs.Videos, 'b.mp4'), 1 * HOUR);
    const removed = [];
    const watch = { ...fs,
        unlinkSync(p) { removed.push(p); return fs.unlinkSync(p); },
        rmSync(p, o) { removed.push(p); return fs.rmSync(p, o); },
        rmdirSync(p, o) { removed.push(p); return fs.rmdirSync(p, o); },
        promises: { ...fs.promises,
            unlink(p) { removed.push(p); return fs.promises.unlink(p); },
            rm(p, o) { removed.push(p); return fs.promises.rm(p, o); },
            rmdir(p, o) { removed.push(p); return fs.promises.rmdir(p, o); } } };
    const files = make(env, { fsImpl: watch });
    await files.move([a], 'f-clips');
    await files.undo();
    await files.copy([b], 'f-clips');
    await files.undo();
    assert.deepEqual(removed, []);
});

// ── fix round 1: real locks, read-only files, no overwrite window, a source that cannot be removed ──

test('a file another program really holds open (a second handle) is busy for move and copy; untouched', { skip: process.platform !== 'win32' && 'Windows locks only' }, async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'recording.mkv'), 1 * HOUR, 'still recording');
    const files = make(env);
    const h = fs.openSync(a, 'r+'); // like OBS writing it: an open handle, shared the way libuv shares
    try {
        await assert.rejects(() => files.move([a], 'f-clips'), { code: 'busy' });
        await assert.rejects(() => files.copy([a], 'f-clips'), { code: 'busy' });
    } finally {
        fs.closeSync(h);
    }
    assert.equal(fs.readFileSync(a, 'utf8'), 'still recording');
    assert.deepEqual(fs.readdirSync(env.dirs.Clips), []);
    assert.deepEqual((await files.move([a], 'f-clips')).moved.length, 1, 'free again once the handle is closed');
});

test('a read-only file is not busy: it can be moved and copied', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'ro-move.mp4'), 1 * HOUR, 'A');
    const b = put(path.join(env.dirs.Videos, 'ro-copy.mp4'), 1 * HOUR, 'B');
    fs.chmodSync(a, 0o444);
    fs.chmodSync(b, 0o444);
    const files = make(env);
    const made = [];
    try {
        const m = (await files.move([a], 'f-clips')).moved[0].to;
        made.push(m);
        const c = (await files.copy([b], 'f-clips')).copied[0].to;
        made.push(c);
        assert.equal(fs.readFileSync(m, 'utf8'), 'A');
        assert.equal(fs.readFileSync(c, 'utf8'), 'B');
        assert.equal(fs.existsSync(a), false);
        assert.equal(fs.readFileSync(b, 'utf8'), 'B');
    } finally {
        for (const p of [a, b, ...made]) if (fs.existsSync(p)) fs.chmodSync(p, 0o666);
    }
});

test('a name that appears just before the move is never overwritten: the move claims the next free name', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'clip.mp4'), 1 * HOUR, 'mine');
    const intruder = path.join(env.dirs.Clips, 'clip.mp4');
    let raced = false;
    const fsImpl = withP({ open(p, flags, ...rest) {
        // another program creates clip.mp4 between the free-name look and the claim
        if (!raced && flags === 'wx' && path.resolve(p).toLowerCase() === intruder.toLowerCase()) {
            raced = true;
            fs.writeFileSync(intruder, 'intruder');
        }
        return fs.promises.open(p, flags, ...rest);
    } });
    const files = make(env, { fsImpl });
    const r = await files.move([a], 'f-clips');
    assert.equal(raced, true);
    assert.equal(r.moved[0].to, path.join(env.dirs.Clips, 'clip (2).mp4'));
    assert.equal(fs.readFileSync(intruder, 'utf8'), 'intruder');
    assert.equal(fs.readFileSync(r.moved[0].to, 'utf8'), 'mine');
});

test('the move renames onto its own empty placeholder; a failed rename removes only that placeholder', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const calls = [];
    const fsImpl = withP({ rename(src, dest) {
        calls.push({ dest, existedEmpty: fs.existsSync(dest) && fs.statSync(dest).size === 0 });
        return fs.promises.rename(src, dest);
    } });
    await make(env, { fsImpl }).move([a], 'f-clips');
    assert.deepEqual(calls, [{ dest: path.join(env.dirs.Clips, 'a.mp4'), existedEmpty: true }]);

    const b = put(path.join(env.dirs.Videos, 'b.mp4'), 1 * HOUR, 'B');
    const failing = withP({ async rename() { throw Object.assign(new Error('in use'), { code: 'EBUSY' }); } });
    await assert.rejects(() => make(env, { fsImpl: failing }).move([b], 'f-clips'), { code: 'busy' });
    assert.equal(fs.readFileSync(b, 'utf8'), 'B');
    assert.deepEqual(fs.readdirSync(env.dirs.Clips), ['a.mp4'], 'the placeholder is gone, the earlier file stays');
});

test('undo never replaces a file that appears at the original place during the undo', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    let raced = false;
    const fsImpl = withP({ open(p, flags, ...rest) {
        if (!raced && flags === 'wx' && path.resolve(p).toLowerCase() === a.toLowerCase()) {
            raced = true;
            fs.writeFileSync(a, 'new A');
        }
        return fs.promises.open(p, flags, ...rest);
    } });
    const files = make(env, { fsImpl });
    await files.move([a], 'f-clips');
    await assert.rejects(() => files.undo(), { code: 'occupied' });
    assert.equal(raced, true);
    assert.equal(fs.readFileSync(a, 'utf8'), 'new A');
    assert.equal(fs.readFileSync(path.join(env.dirs.Clips, 'a.mp4'), 'utf8'), 'A');
});

test('cross-drive move whose source cannot be removed: busy, the copy is reported (copiedTo) and undo leaves it', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'big.mp4'), 1 * HOUR, '0123456789');
    const fsImpl = withP({
        async rename() { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); },
        unlink(p) {
            if (path.resolve(p).toLowerCase() === a.toLowerCase()) return Promise.reject(Object.assign(new Error('in use'), { code: 'EBUSY' }));
            return fs.promises.unlink(p);
        } });
    const files = make(env, { fsImpl });
    const copy = path.join(env.dirs.Clips, 'big.mp4');
    await assert.rejects(() => files.move([a], 'f-clips'), (e) => e.code === 'busy' && e.copiedTo === copy && e.message.includes(copy));
    assert.equal(fs.readFileSync(a, 'utf8'), '0123456789');
    assert.equal(fs.readFileSync(copy, 'utf8'), '0123456789');
    assert.deepEqual(await files.undo(), { undone: 0 });
    assert.equal(fs.existsSync(copy), true);
    assert.equal(fs.existsSync(a), true);
});

test('a source that vanishes between realpath and stat is not_found', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR);
    const fsImpl = withP({ stat(p, ...rest) {
        if (path.resolve(p).toLowerCase() === a.toLowerCase()) return Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }));
        return fs.promises.stat(p, ...rest);
    } });
    await assert.rejects(() => make(env, { fsImpl }).move([a], 'f-clips'), { code: 'not_found' });
});

// ── final review C2: nothing in pc-files blocks the main process ──

/** fs whose every *Sync function throws: pc-files may only use fs.promises. */
const noSync = () => new Proxy(fs, { get(t, k) {
    if (typeof k === 'string' && k.endsWith('Sync')) throw new Error(`pc-files called fs.${k}`);
    return t[k];
} });

test('C2: select, move, copy, undo and a cross-drive move make no synchronous fs call, and answer with promises', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const b = put(path.join(env.dirs.Videos, 'b.mp4'), 2 * HOUR, 'B');
    put(path.join(env.dirs.Clips, 'a.mp4'), 1 * HOUR, 'taken');
    const files = make(env, { fsImpl: noSync() });
    const sel = files.select({ kind: 'clip', select: 'newest' });
    assert.ok(sel instanceof Promise);
    assert.deepEqual(await sel, [a]);
    const mv = files.move([a], 'f-clips');
    assert.ok(mv instanceof Promise, 'move answers before the file has moved');
    assert.deepEqual((await mv).moved, [{ from: a, to: path.join(env.dirs.Clips, 'a (2).mp4') }]);
    assert.deepEqual(await files.undo(), { undone: 1 });
    assert.equal(fs.readFileSync(a, 'utf8'), 'A');
    assert.equal((await files.copy([b], 'f-docs')).copied.length, 1);
    await assert.rejects(() => files.move([path.join(env.dirs.outside, 'x.mp4')], 'f-clips'), { code: 'not_found' });

    // across drives: the copy, its check, the source's removal and the undo, all asynchronous
    const exdev = new Proxy(noSync(), { get(t, k) {
        if (k === 'promises') return { ...fs.promises, async rename() { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); } };
        return t[k];
    } });
    const far = make(env, { fsImpl: exdev });
    const c = put(path.join(env.dirs.Videos, 'c.mp4'), 1 * HOUR, '0123456789');
    assert.deepEqual((await far.move([c], 'f-docs')).moved, [{ from: c, to: path.join(env.dirs.Docs, 'c.mp4') }]);
    assert.equal(fs.existsSync(c), false);
    assert.deepEqual(await far.undo(), { undone: 1 });
    assert.equal(fs.readFileSync(c, 'utf8'), '0123456789');
});

test('C2: other work runs while a copy is in progress (the main thread is free)', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'big.mp4'), 1 * HOUR, 'big');
    let release;
    const gate = new Promise((r) => { release = r; });
    const slow = { ...fs, promises: { ...fs.promises, async copyFile(...args) { await gate; return fs.promises.copyFile(...args); } } };
    const files = make(env, { fsImpl: slow });
    let done = false;
    const copying = files.copy([a], 'f-clips').then((r) => { done = true; return r; });
    let ticks = 0;
    for (let i = 0; i < 5; i++) { await new Promise((r) => setImmediate(r)); ticks += 1; }
    assert.equal(done, false, 'the copy is still going');
    assert.equal(ticks, 5, 'the event loop kept turning meanwhile');
    release();
    assert.equal((await copying).copied.length, 1);
});

test('C2: move, copy and undo run one at a time: an undo said during a move undoes that move', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const files = make(env);
    const moving = files.move([a], 'f-clips');
    const undoing = files.undo();               // asked before the move has finished
    await moving;
    assert.deepEqual(await undoing, { undone: 1 });
    assert.equal(fs.readFileSync(a, 'utf8'), 'A');
    // a failed command does not stop the next one
    await assert.rejects(() => files.move([path.join(env.dirs.Videos, 'gone.mp4')], 'f-clips'), { code: 'not_found' });
    assert.equal((await files.copy([a], 'f-clips')).copied.length, 1);
});

// ── final review E3: a download still coming in is never picked ──

test('E3: partial downloads (.crdownload .part .partial .tmp .download, any case) are never selected', async () => {
    const env = setup();
    put(path.join(env.dirs.Downloads, 'setup.zip'), 2 * HOUR);
    for (const n of ['video.mp4.crdownload', 'big.iso.PART', 'x.partial', 'y.TMP', 'z.zip.download']) put(path.join(env.dirs.Downloads, n), 1 * MIN);
    const files = make(env);
    assert.deepEqual(await files.select({ kind: 'download', select: 'newest' }), [path.join(env.dirs.Downloads, 'setup.zip')]);
    assert.deepEqual(await files.select({ kind: 'download', select: 'today' }), [path.join(env.dirs.Downloads, 'setup.zip')]);
    await assert.rejects(() => files.select({ select: 'named', filename: 'video mp4', from: 'f-downloads' }), { code: 'not_found' });
});

// ── cleanup wave, batch E ──

test('E1: a named select with a prototype key as kind is refused (bad_params), never a crash', async () => {
    const env = setup();
    put(path.join(env.dirs.Clips, 'intro.mp4'), 1 * HOUR);
    const files = make(env);
    for (const kind of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
        await assert.rejects(() => files.select({ select: 'named', filename: 'intro', from: 'f-clips', kind }), { code: 'bad_params' }, kind);
        await assert.rejects(() => files.select({ select: 'newest', from: 'f-clips', kind }), { code: 'bad_params' }, kind);
    }
    await assert.rejects(() => files.select({ select: 'named', filename: 'intro', from: 'f-clips', kind: 'banana' }), { code: 'bad_params' });
    // no kind, or a real kind, still works
    assert.deepEqual(await files.select({ select: 'named', filename: 'intro', from: 'f-clips' }), [path.join(env.dirs.Clips, 'intro.mp4')]);
    assert.deepEqual(await files.select({ select: 'named', filename: 'intro', from: 'f-clips', kind: 'clip' }), [path.join(env.dirs.Clips, 'intro.mp4')]);
    await assert.rejects(() => files.select({ select: 'named', filename: 'intro', from: 'f-clips', kind: 'screenshot' }), { code: 'not_found' });
});

test("E2: a name that only starts with two dots ('..x') is inside its folder; a real '..' segment is still refused", async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, '..x.mp4'), 1 * HOUR, 'dots');
    fs.mkdirSync(path.join(env.dirs.Videos, '..sub'));
    const b = put(path.join(env.dirs.Videos, '..sub', 'b.mp4'), 1 * HOUR, 'B');
    const files = make(env);
    const r = await files.move([a, b], 'f-clips');
    assert.deepEqual(r.moved.map((m) => path.basename(m.to)), ['..x.mp4', 'b.mp4']);
    assert.equal(fs.readFileSync(path.join(env.dirs.Clips, '..x.mp4'), 'utf8'), 'dots');
    assert.deepEqual(await files.undo(), { undone: 2 });
    assert.equal(fs.readFileSync(a, 'utf8'), 'dots');
    const outsideFile = put(path.join(env.dirs.outside, 'secret.mp4'), 1 * HOUR);
    await assert.rejects(() => files.move([path.join(env.dirs.Videos, '..', 'outside', 'secret.mp4')], 'f-clips'), { code: 'outside' });
    assert.equal(fs.existsSync(outsideFile), true);
});

/** A logger that keeps what it was told. */
function keepLog() {
    const lines = [];
    const logger = { warn: (m) => lines.push(String(m)), info: (m) => lines.push(String(m)) };
    return { lines, logger };
}

test('E3: a failed rename never removes an empty file that replaced our placeholder (identity, not size 0); logged locally', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const dest = path.join(env.dirs.Clips, 'a.mp4');
    const fsImpl = withP({ async rename() {
        // another program deletes our placeholder and makes its own empty a.mp4 in the same µs window
        await fs.promises.unlink(dest);
        await fs.promises.writeFile(dest, '');
        throw Object.assign(new Error('in use'), { code: 'EBUSY' });
    } });
    const { lines, logger } = keepLog();
    await assert.rejects(() => make(env, { fsImpl, logger }).move([a], 'f-clips'), { code: 'busy' });
    assert.equal(fs.readFileSync(a, 'utf8'), 'A');
    assert.equal(fs.existsSync(dest), true, "the other program's empty file is kept");
    assert.ok(lines.some((l) => /placeholder/i.test(l)), 'logged');
    assert.ok(lines.every((l) => !l.includes(env.base)), 'the local log line has no path');
});

test('E3: a placeholder that cannot be removed is logged (not silent) and never selected as "the newest"', async () => {
    const env = setup();
    const old = put(path.join(env.dirs.Clips, 'old.mp4'), 1 * HOUR, 'old');
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const dest = path.join(env.dirs.Clips, 'a.mp4');
    const fsImpl = withP({
        async rename() { throw Object.assign(new Error('in use'), { code: 'EBUSY' }); },
        unlink(p) {
            if (path.resolve(p).toLowerCase() === dest.toLowerCase()) return Promise.reject(Object.assign(new Error('denied'), { code: 'EPERM' }));
            return fs.promises.unlink(p);
        } });
    const { lines, logger } = keepLog();
    const files = make(env, { fsImpl, logger });
    await assert.rejects(() => files.move([a], 'f-clips'), { code: 'busy' });
    assert.equal(fs.statSync(dest).size, 0, 'the empty placeholder was left');
    assert.ok(lines.some((l) => /placeholder/i.test(l) && /EPERM/.test(l)), 'logged with its reason');
    assert.deepEqual(await files.select({ kind: 'clip', select: 'newest', from: 'f-clips' }), [old]);
    assert.deepEqual(await files.select({ kind: 'clip', select: 'today', from: 'f-clips' }), [old]);
    // once something is written into it, it is a real file again and can be picked
    put(dest, 1 * MIN, 'real content');
    assert.deepEqual(await files.select({ kind: 'clip', select: 'newest', from: 'f-clips' }), [dest]);
});

test('E4: copy into a folder that cannot be written is failed (reason unwritable), not busy; a locked source stays busy', async () => {
    for (const code of ['EPERM', 'EACCES']) {
        const env = setup();
        const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
        const fsImpl = withP({ async copyFile() { throw Object.assign(new Error('denied'), { code }); } });
        await assert.rejects(() => make(env, { fsImpl }).copy([a], 'f-clips'),
            (e) => e.code === 'failed' && e.reason === 'unwritable' && /Clips/.test(e.message), code);
        assert.equal(fs.readFileSync(a, 'utf8'), 'A');
    }
    // the same error while another program now holds the source: busy
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    let copying = false;
    const fsImpl = withP({
        async copyFile() { copying = true; throw Object.assign(new Error('denied'), { code: 'EPERM' }); },
        open(p, flags, ...rest) {
            if (copying && path.resolve(p).toLowerCase() === a.toLowerCase()) return Promise.reject(Object.assign(new Error('locked'), { code: 'EBUSY' }));
            return fs.promises.open(p, flags, ...rest);
        } });
    await assert.rejects(() => make(env, { fsImpl }).copy([a], 'f-clips'), { code: 'busy' });
});

test('E4: a move into a folder that cannot be written (the name claim is denied) is failed (unwritable), nothing moves', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const fsImpl = withP({ open(p, flags, ...rest) {
        if (flags === 'wx') return Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }));
        return fs.promises.open(p, flags, ...rest);
    } });
    await assert.rejects(() => make(env, { fsImpl }).move([a], 'f-clips'), (e) => e.code === 'failed' && e.reason === 'unwritable');
    assert.equal(fs.readFileSync(a, 'utf8'), 'A');
    assert.deepEqual(fs.readdirSync(env.dirs.Clips), []);
});

test('E4: a rename denied for an unlocked source is failed (denied); a source that is now locked is busy', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const denied = withP({ async rename() { throw Object.assign(new Error('denied'), { code: 'EPERM' }); } });
    await assert.rejects(() => make(env, { fsImpl: denied }).move([a], 'f-clips'), (e) => e.code === 'failed' && e.reason === 'denied');
    assert.equal(fs.readFileSync(a, 'utf8'), 'A');
    assert.deepEqual(fs.readdirSync(env.dirs.Clips), [], 'the placeholder is gone');
    let renaming = false;
    const locked = withP({
        async rename() { renaming = true; throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
        open(p, flags, ...rest) {
            if (renaming && path.resolve(p).toLowerCase() === a.toLowerCase()) return Promise.reject(Object.assign(new Error('locked'), { code: 'EBUSY' }));
            return fs.promises.open(p, flags, ...rest);
        } });
    await assert.rejects(() => make(env, { fsImpl: locked }).move([a], 'f-clips'), { code: 'busy' });
    assert.equal(fs.readFileSync(a, 'utf8'), 'A');
});

test('E5: select waits for a running copy: a half-written copy is never "the newest"', async () => {
    const env = setup();
    put(path.join(env.dirs.Clips, 'old.mp4'), 1 * HOUR, 'old');
    const a = put(path.join(env.dirs.Videos, 'big.mp4'), 1 * HOUR, 'the whole clip');
    let release;
    const gate = new Promise((r) => { release = r; });
    const slow = withP({ async copyFile(src, dest) {
        await fs.promises.writeFile(dest, 'the wh', { flag: 'wx' }); // the first part is on disk...
        await gate;                                                 // ...the rest is still coming
        await fs.promises.writeFile(dest, await fs.promises.readFile(src));
    } });
    const files = make(env, { fsImpl: slow });
    const copying = files.copy([a], 'f-clips');
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    let picked = null;
    const selecting = files.select({ kind: 'clip', select: 'newest', from: 'f-clips' }).then((r) => { picked = r; return r; });
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    assert.equal(picked, null, 'select waits while the copy is being written');
    release();
    const copied = (await copying).copied[0].to;
    assert.deepEqual(await selecting, [copied]);
    assert.equal(fs.readFileSync(copied, 'utf8'), 'the whole clip');
});

test('E6: a partial undo keeps only what was not undone: a second undo does the rest', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const b = put(path.join(env.dirs.Videos, 'b.mp4'), 1 * HOUR, 'B');
    let failB = true;
    const fsImpl = withP({ rename(src, dest) {
        if (failB && path.resolve(dest).toLowerCase() === b.toLowerCase()) return Promise.reject(Object.assign(new Error('in use'), { code: 'EBUSY' }));
        return fs.promises.rename(src, dest);
    } });
    const files = make(env, { fsImpl });
    await files.move([a, b], 'f-clips');
    await assert.rejects(() => files.undo(), { code: 'busy' });
    assert.equal(fs.readFileSync(a, 'utf8'), 'A', 'a went back');
    assert.equal(fs.readFileSync(path.join(env.dirs.Clips, 'b.mp4'), 'utf8'), 'B', 'b did not');
    // the streamer drops another a.mp4 (same size) into Clips: it is not part of what is left to undo
    put(path.join(env.dirs.Clips, 'a.mp4'), 1 * HOUR, 'Z');
    failB = false;
    assert.deepEqual(await files.undo(), { undone: 1 });
    assert.equal(fs.readFileSync(b, 'utf8'), 'B');
    assert.equal(fs.readFileSync(a, 'utf8'), 'A');
    assert.equal(fs.readFileSync(path.join(env.dirs.Clips, 'a.mp4'), 'utf8'), 'Z', 'the new file is left alone');
    assert.deepEqual(await files.undo(), { undone: 0 });
});

test('E8/R17: a refused move or copy keeps the previous move\'s undo', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const busy = put(path.join(env.dirs.Videos, 'rec.mkv'), 2000, 'recording');
    const files = make(env);
    await files.move([a], 'f-clips');
    await assert.rejects(() => files.move([busy], 'f-docs'), { code: 'busy' });
    await assert.rejects(() => files.copy([busy], 'f-docs'), { code: 'busy' });
    await assert.rejects(() => files.move([path.join(env.dirs.Videos, 'gone.mp4')], 'f-docs'), { code: 'not_found' });
    assert.deepEqual(await files.undo(), { undone: 1 }, 'the last successful move is undone');
    assert.equal(fs.readFileSync(a, 'utf8'), 'A');
    assert.equal(fs.readFileSync(busy, 'utf8'), 'recording');
});

test('E8/R18: select does no busy check (it may pick a busy file); move and copy then refuse it, untouched', async () => {
    const env = setup();
    put(path.join(env.dirs.Videos, 'old.mkv'), 1 * HOUR, 'old');
    const rec = put(path.join(env.dirs.Videos, 'rec.mkv'), 2000, 'recording');
    const files = make(env);
    assert.deepEqual(await files.select({ kind: 'clip', select: 'newest' }), [rec]);
    await assert.rejects(() => files.move([rec], 'f-clips'), { code: 'busy' });
    await assert.rejects(() => files.copy([rec], 'f-clips'), { code: 'busy' });
    // a locked one too
    const env2 = setup();
    const locked = put(path.join(env2.dirs.Videos, 'locked.mkv'), 1 * HOUR, 'L');
    const fsImpl = withP({ open(p, flags, ...rest) {
        if (path.resolve(p).toLowerCase() === locked.toLowerCase()) return Promise.reject(Object.assign(new Error('locked'), { code: 'EBUSY' }));
        return fs.promises.open(p, flags, ...rest);
    } });
    const f2 = make(env2, { fsImpl });
    assert.deepEqual(await f2.select({ kind: 'clip', select: 'newest' }), [locked]);
    await assert.rejects(() => f2.move([locked], 'f-clips'), { code: 'busy' });
    assert.equal(fs.readFileSync(rec, 'utf8'), 'recording');
    assert.equal(fs.readFileSync(locked, 'utf8'), 'L');
    assert.deepEqual(fs.readdirSync(env.dirs.Clips), []);
    assert.deepEqual(fs.readdirSync(env2.dirs.Clips), []);
});

test('E8: across drives, the only removals are our own empty placeholder and the source of a verified copy', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, '0123456789');
    const b = put(path.join(env.dirs.Videos, 'b.mp4'), 1 * HOUR, 'bbbb');
    const c = put(path.join(env.dirs.Videos, 'c.mp4'), 1 * HOUR, 'cccccc');
    const removed = [];
    const watchUnlink = async (p) => {
        const st = await fs.promises.stat(p);
        removed.push({ p: path.resolve(p), size: st.size });
        return fs.promises.unlink(p);
    };
    const exdev = (extra = {}) => ({ ...fs,
        rmSync() { throw new Error('rmSync'); }, unlinkSync() { throw new Error('unlinkSync'); },
        promises: { ...fs.promises,
            async rename() { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); },
            unlink: watchUnlink,
            rm() { throw new Error('rm'); }, rmdir() { throw new Error('rmdir'); },
            ...extra } });
    const files = make(env, { fsImpl: exdev() });
    const to = path.join(env.dirs.Clips, 'a.mp4');
    await files.move([a], 'f-clips');
    assert.deepEqual(removed, [{ p: to, size: 0 }, { p: a, size: 10 }], 'the placeholder, then the verified source');
    assert.equal(fs.readFileSync(to, 'utf8'), '0123456789');
    removed.length = 0;
    await files.undo();
    assert.deepEqual(removed, [{ p: a, size: 0 }, { p: to, size: 10 }], 'undo across the drive: the same two removals');
    assert.equal(fs.readFileSync(a, 'utf8'), '0123456789');
    removed.length = 0;
    await files.copy([b], 'f-clips');
    assert.deepEqual(removed, [], 'a copy removes nothing');
    // a copy that does not match: nothing at all is removed, the original is kept
    const short = make(env, { fsImpl: exdev({ async copyFile(s, d, m) { await fs.promises.copyFile(s, d, m); await fs.promises.truncate(d, 2); } }) });
    removed.length = 0;
    await assert.rejects(() => short.move([c], 'f-docs'), { code: 'failed' });
    assert.deepEqual(removed, [{ p: path.join(env.dirs.Docs, 'c.mp4'), size: 0 }], 'only our own empty placeholder');
    assert.equal(fs.readFileSync(c, 'utf8'), 'cccccc');
});

// ── E7: an offline network folder never holds a command (or the threadpool) for long ──

/**
 * fs whose realpath never answers (until release()) for the folders in `hung` and anything below them, like an offline
 * NAS; readdir / stat / lstat / open there never answer either. Counts the realpath calls that are still waiting.
 */
function offline(hung) {
    const isHung = (p) => hung.some((h) => {
        const rel = path.relative(h.toLowerCase(), path.resolve(String(p)).toLowerCase());
        return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
    });
    const waiting = [];
    const state = { realpathCalls: 0, inFlight: 0, maxInFlight: 0, touched: [] };
    const never = (p, what) => {
        state.touched.push(`${what} ${p}`);
        return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    };
    const fsImpl = withP({
        realpath(p, ...rest) {
            if (!isHung(p)) return fs.promises.realpath(p, ...rest);
            state.realpathCalls += 1;
            state.inFlight += 1;
            state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
            return never(p, 'realpath').finally(() => { state.inFlight -= 1; });
        },
        readdir(p, ...rest) { return isHung(p) ? never(p, 'readdir') : fs.promises.readdir(p, ...rest); },
        stat(p, ...rest) { return isHung(p) ? never(p, 'stat') : fs.promises.stat(p, ...rest); },
        lstat(p, ...rest) { return isHung(p) ? never(p, 'lstat') : fs.promises.lstat(p, ...rest); },
        open(p, ...rest) { return isHung(p) ? never(p, 'open') : fs.promises.open(p, ...rest); },
    });
    const release = () => { for (const w of waiting.splice(0)) w.reject(Object.assign(new Error('offline'), { code: 'ENOENT' })); };
    return { fsImpl, state, release };
}

/** env plus three more folders in the list (NAS1..NAS3) that can be made to hang. */
function setupNas() {
    const env = setup();
    for (const n of ['NAS1', 'NAS2', 'NAS3']) {
        env.dirs[n] = path.join(env.base, n);
        fs.mkdirSync(env.dirs[n]);
        env.folders.push({ id: `f-${n.toLowerCase()}`, name: n, path: env.dirs[n] });
    }
    return env;
}

const T = 150; // the test's per-folder wait (ms)

test('E7: an offline folder that the command does not use is never asked: no wait', async () => {
    const env = setupNas();
    const nas = offline([env.dirs.NAS1, env.dirs.NAS2, env.dirs.NAS3]);
    try {
        const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
        const files = make(env, { fsImpl: nas.fsImpl, rootTimeoutMs: T });
        assert.equal((await files.move([a], 'f-clips')).moved.length, 1);
        assert.deepEqual(await files.undo(), { undone: 1 });
        assert.deepEqual(await files.select({ kind: 'clip', select: 'newest' }), [a]);
        assert.equal(nas.state.realpathCalls, 0, 'the offline folders were never asked (so nothing waited for them)');
    } finally { nas.release(); }
});

test('E7: the folders a command uses are checked in parallel, each within the time limit; a slot stays for answered folders', async () => {
    const env = setupNas();
    const n1 = put(path.join(env.dirs.NAS1, 'n1.mp4'), 1 * HOUR, 'N1');
    const n2 = put(path.join(env.dirs.NAS2, 'n2.mp4'), 1 * HOUR, 'N2');
    const v = put(path.join(env.dirs.Videos, 'v.mp4'), 1 * HOUR, 'v');
    const nas = offline([env.dirs.NAS1, env.dirs.NAS2, env.dirs.NAS3]);
    try {
        const LONG = 1000; // one after another would take 2-3 s; at once about 1 s (generous margins for a busy machine)
        const files = make(env, { fsImpl: nas.fsImpl, rootTimeoutMs: LONG });
        assert.equal((await files.copy([v], 'f-clips')).copied.length, 1, 'Videos and Clips have answered');
        const t0 = Date.now();
        await assert.rejects(() => files.move([n1, n2], 'f-nas3'), (e) => e.reason === 'unavailable');
        const took = Date.now() - t0;
        assert.ok(took >= LONG - 100, `waited for them (${took} ms)`);
        assert.ok(took < 1.8 * LONG, `at once, not one after another (${took} ms)`);
        assert.equal(nas.state.realpathCalls, 2, 'at most two never-answered folders are asked at once; the third waited');
        assert.equal(nas.state.maxInFlight, 2);
        // three offline folders in one command do not lock out the folders that answered
        assert.equal((await files.copy([v], 'f-clips')).copied.length, 1);
    } finally { nas.release(); }
    assert.equal(fs.readFileSync(n1, 'utf8'), 'N1');
    assert.equal(fs.readFileSync(n2, 'utf8'), 'N2');
});

test('E7: an offline folder is refused (not empty, not safe): as a destination, a source, for select and for undo', async () => {
    const env = setupNas();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const n = put(path.join(env.dirs.NAS1, 'n.mp4'), 1 * HOUR, 'N');
    const nas = offline([env.dirs.NAS1]);
    try {
        const files = make(env, { fsImpl: nas.fsImpl, rootTimeoutMs: T });
        const b = put(path.join(env.dirs.Videos, 'b.mp4'), 1 * HOUR, 'B');
        const offlineErr = (e) => e.code === 'not_found' && e.reason === 'unavailable' && /NAS1/.test(e.message) && /not answering/.test(e.message);
        await assert.rejects(() => files.move([b], 'f-nas1'), offlineErr);
        await assert.rejects(() => files.copy([b], 'f-nas1'), offlineErr);
        await assert.rejects(() => files.move([n], 'f-clips'), (e) => e.code === 'not_found' && e.reason === 'unavailable');
        await assert.rejects(() => files.select({ kind: 'clip', select: 'newest', from: 'f-nas1' }), offlineErr);
        assert.ok(!nas.state.touched.some((t) => /^(readdir|open|stat|lstat) /.test(t)), `only realpath was asked: ${nas.state.touched}`);
        assert.equal(fs.readFileSync(b, 'utf8'), 'B');
        assert.deepEqual(fs.readdirSync(env.dirs.Clips), []);
    } finally { nas.release(); }
    assert.equal(fs.readFileSync(a, 'utf8'), 'A');
    assert.equal(fs.readFileSync(n, 'utf8'), 'N');
});

test('E7: undo whose files are in an offline folder is refused and keeps its journal; it works once the folder answers', async () => {
    const env = setupNas();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    let hungNow = false;
    const nas = offline([env.dirs.NAS1]);
    // one instance whose fs goes offline on demand
    const sw = { ...fs, promises: new Proxy(fs.promises, { get(t, k) { return (hungNow ? nas.fsImpl.promises : t)[k]; } }) };
    const files = make(env, { fsImpl: sw, rootTimeoutMs: T });
    try {
        await files.move([a], 'f-nas1');
        hungNow = true;
        await assert.rejects(() => files.undo(), (e) => e.code === 'not_found' && e.reason === 'unavailable');
        assert.equal(fs.existsSync(a), false, 'nothing moved');
    } finally { nas.release(); }
    hungNow = false;
    await new Promise((r) => setImmediate(r)); // the hanging check gives up (a check still hanging is not repeated)
    assert.deepEqual(await files.undo(), { undone: 1 }, 'the journal was kept');
    assert.equal(fs.readFileSync(a, 'utf8'), 'A');
});

test('E7: a folder still hanging is not asked again, and at most 2 hang at once (the threadpool stays free)', async () => {
    const env = setupNas();
    const v = put(path.join(env.dirs.Videos, 'v.mp4'), 1 * HOUR, 'v');
    const ns = ['NAS1', 'NAS2', 'NAS3'].map((n) => put(path.join(env.dirs[n], 'x.mp4'), 1 * HOUR, n));
    const nas = offline([env.dirs.NAS1, env.dirs.NAS2, env.dirs.NAS3]);
    try {
        const files = make(env, { fsImpl: nas.fsImpl, rootTimeoutMs: T });
        assert.equal((await files.copy([v], 'f-clips')).copied.length, 1, 'Videos and Clips answer');
        await assert.rejects(() => files.copy([ns[0]], 'f-clips'), (e) => e.reason === 'unavailable');
        await assert.rejects(() => files.copy([ns[1]], 'f-clips'), (e) => e.reason === 'unavailable');
        assert.equal(nas.state.realpathCalls, 2);
        // NAS1 is still hanging: refused at once, not asked again
        await assert.rejects(() => files.copy([ns[0]], 'f-clips'), (e) => e.reason === 'unavailable');
        // two folders hang already: a folder that has not answered before is not asked (it could hang a third thread)
        await assert.rejects(() => files.copy([ns[2]], 'f-clips'), (e) => e.reason === 'unavailable');
        await assert.rejects(() => files.select({ kind: 'clip', select: 'newest', from: 'f-nas3' }), (e) => e.reason === 'unavailable');
        assert.equal(nas.state.realpathCalls, 2, 'still only NAS1 and NAS2 were asked');
        assert.ok(nas.state.maxInFlight <= 2);
        // folders that answered before are still asked and work
        assert.equal((await files.copy([v], 'f-clips')).copied.length, 1);
        assert.equal(fs.readdirSync(env.dirs.Clips).length, 2);
    } finally { nas.release(); }
});

test('E7: undo still works when a folder of the list is a junction (its real path is elsewhere, like a mapped drive)', async () => {
    const env = setup();
    const target = path.join(env.base, 'real-nas');
    fs.mkdirSync(target);
    const link = path.join(env.base, 'NASJ');
    try { fs.symlinkSync(target, link, 'junction'); } catch { return; } // this OS will not make one
    env.folders.push({ id: 'f-nasj', name: 'NASJ', path: link });
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const files = make(env, { rootTimeoutMs: T });
    const r = await files.move([a], 'f-nasj');
    assert.equal(r.moved[0].to, path.join(target, 'a.mp4'));
    assert.deepEqual(await files.undo(), { undone: 1 });
    assert.equal(fs.readFileSync(a, 'utf8'), 'A');
    // and from the junction folder back out
    const b = put(path.join(target, 'b.mp4'), 1 * HOUR, 'B');
    assert.equal((await files.move([path.join(link, 'b.mp4')], 'f-clips')).moved.length, 1);
    assert.deepEqual(await files.undo(), { undone: 1 });
    assert.equal(fs.readFileSync(b, 'utf8'), 'B');
});

// ── batch E fix round 1 ──

/** fs.promises whose calls under `dir` fail at once with `code` while gone() is true (an unplugged drive). */
function unplugged(dir, gone, code = 'ENOENT') {
    const under = (p) => {
        const rel = path.relative(dir.toLowerCase(), path.resolve(String(p)).toLowerCase());
        return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
    };
    const fail = () => Promise.reject(Object.assign(new Error('gone'), { code }));
    const wrap = (name) => (p, ...rest) => (gone() && under(p) ? fail() : fs.promises[name](p, ...rest));
    return { ...fs, promises: { ...fs.promises, realpath: wrap('realpath'), lstat: wrap('lstat'), stat: wrap('stat'),
        readdir: wrap('readdir'), open: wrap('open') } };
}

test('fix 1: undo keeps its journal when a folder fails at once (an unplugged drive), and works once it is back', async () => {
    const env = setupNas();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    let gone = false;
    const files = make(env, { fsImpl: unplugged(env.dirs.NAS1, () => gone), rootTimeoutMs: T });
    await files.move([a], 'f-nas1');
    gone = true;
    await assert.rejects(() => files.undo(), (e) => e.code === 'not_found' && e.reason === 'unavailable' && /The NAS1 folder cannot be reached/.test(e.message));
    await assert.rejects(() => files.undo(), (e) => e.reason === 'unavailable', 'still refused, still kept');
    gone = false;
    assert.deepEqual(await files.undo(), { undone: 1 });
    assert.equal(fs.readFileSync(a, 'utf8'), 'A');
    assert.equal(fs.existsSync(path.join(env.dirs.NAS1, 'a.mp4')), false);
});

test('fix 1: undo skips a file as "moved on" only for ENOENT in a folder that answered; other errors keep the journal', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const moved = path.join(env.dirs.Clips, 'a.mp4');
    let denied = false;
    const fsImpl = withP({ lstat(p, ...rest) {
        if (denied && path.resolve(p).toLowerCase() === moved.toLowerCase()) return Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }));
        return fs.promises.lstat(p, ...rest);
    } });
    const files = make(env, { fsImpl });
    await files.move([a], 'f-clips');
    denied = true;
    await assert.rejects(() => files.undo(), { code: 'EACCES' });
    denied = false;
    assert.deepEqual(await files.undo(), { undone: 1 }, 'the journal was kept');
    assert.equal(fs.readFileSync(a, 'utf8'), 'A');
});

test('fix minor 1: warm() checks every listed folder in the background, so a healthy folder works on first use while three hang', async () => {
    const env = setupNas();
    const v = put(path.join(env.dirs.Videos, 'v.mp4'), 1 * HOUR, 'v');
    const nas = offline([env.dirs.NAS1, env.dirs.NAS2, env.dirs.NAS3]);
    try {
        const cold = make(env, { fsImpl: nas.fsImpl, rootTimeoutMs: T });
        await assert.rejects(() => cold.copy([put(path.join(env.dirs.NAS1, 'x.mp4'), 1 * HOUR)], 'f-clips'), (e) => e.reason === 'unavailable');
        await assert.rejects(() => cold.copy([put(path.join(env.dirs.NAS2, 'y.mp4'), 1 * HOUR)], 'f-clips'), (e) => e.reason === 'unavailable');
        // without warm(): Videos and Docs were never asked, and two checks hang → refused
        await assert.rejects(() => cold.copy([v], 'f-docs'), (e) => e.reason === 'unavailable');

        const warmFs = offline([env.dirs.NAS1, env.dirs.NAS2, env.dirs.NAS3]);
        try {
            const files = make(env, { fsImpl: warmFs.fsImpl, rootTimeoutMs: T });
            await files.warm(); // the known folders come first in the list, the owner's (here the offline ones) after
            await assert.rejects(() => files.copy([path.join(env.dirs.NAS1, 'x.mp4')], 'f-clips'), (e) => e.reason === 'unavailable');
            assert.equal((await files.copy([v], 'f-docs')).copied.length, 1, 'first use of Videos and Docs works');
            assert.equal((await files.copy([v], 'f-clips')).copied.length, 1, 'and Videos to Clips');
            assert.ok(warmFs.state.realpathCalls <= 2, `at most two offline folders asked (${warmFs.state.realpathCalls})`);
            assert.ok(warmFs.state.maxInFlight <= 2);
        } finally { warmFs.release(); }
    } finally { nas.release(); }
});

test('fix minor 2: every realpath counts against the hard cap (sources too, answered folders too): at most 3 at once', async () => {
    const env = setup();
    const stuck = [1, 2, 3].map((i) => put(path.join(env.dirs.Videos, `stuck${i}.mp4`), 1 * HOUR, 's'));
    const v = put(path.join(env.dirs.Videos, 'v.mp4'), 1 * HOUR, 'v');
    const nas = offline(stuck); // the folders answer; these three files' realpath hangs (a stuck virtual drive's file)
    try {
        const files = make(env, { fsImpl: nas.fsImpl, rootTimeoutMs: T });
        assert.equal((await files.copy([v], 'f-clips')).copied.length, 1);
        for (const s of stuck) await assert.rejects(() => files.copy([s], 'f-clips'), (e) => e.reason === 'unavailable');
        assert.equal(nas.state.realpathCalls, 3);
        // three realpaths hang: nothing more is asked, even for folders that answered before
        await assert.rejects(() => files.copy([v], 'f-clips'),
            (e) => e.reason === 'unavailable' && /Too many folders are not answering; try again shortly/.test(e.message) && !/Videos|Clips/.test(e.message),
            'a healthy folder refused only by the cap is not blamed');
        assert.equal(nas.state.maxInFlight, 3);
    } finally { nas.release(); }
    await new Promise((r) => setImmediate(r));
});

test('fix minor 3: a placeholder whose file id reads as 0 (some SMB servers) has no identity: never removed, logged', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const dest = path.join(env.dirs.Clips, 'a.mp4');
    const isDest = (p) => path.resolve(String(p)).toLowerCase() === dest.toLowerCase();
    const fsImpl = withP({
        async open(p, flags, ...rest) {
            const fh = await fs.promises.open(p, flags, ...rest);
            if (flags !== 'wx' || !isDest(p)) return fh;
            return { stat: async (o) => Object.assign(await fh.stat(o), { ino: 0n }), close: () => fh.close() };
        },
        async lstat(p, o) {
            const st = await fs.promises.lstat(p, o);
            return o && o.bigint && isDest(p) ? Object.assign(st, { ino: 0n }) : st;
        },
        async rename() { throw Object.assign(new Error('in use'), { code: 'EBUSY' }); },
    });
    const { lines, logger } = keepLog();
    await assert.rejects(() => make(env, { fsImpl, logger }).move([a], 'f-clips'), { code: 'busy' });
    assert.equal(fs.existsSync(dest), true, 'an empty file without an identity is never removed');
    assert.ok(lines.some((l) => /placeholder/.test(l) && /identity/.test(l)));
    assert.equal(fs.readFileSync(a, 'utf8'), 'A');
});

test('fix minor 4: a copy refused because the SOURCE cannot be read says so (unreadable), not that the folder cannot be written', async () => {
    const env = setup();
    const a = put(path.join(env.dirs.Videos, 'a.mp4'), 1 * HOUR, 'A');
    const fsImpl = withP({
        async copyFile() { throw Object.assign(new Error('denied'), { code: 'EPERM' }); },
        open(p, flags, ...rest) {
            if (flags === 'r' && path.resolve(p).toLowerCase() === a.toLowerCase()) return Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }));
            return fs.promises.open(p, flags, ...rest);
        } });
    await assert.rejects(() => make(env, { fsImpl }).copy([a], 'f-clips'),
        (e) => e.code === 'failed' && e.reason === 'unreadable' && /a\.mp4/.test(e.message) && !/folder/.test(e.message));
    // a readable, unlocked source: the destination is blamed, in neutral words
    const ok = withP({ async copyFile() { throw Object.assign(new Error('denied'), { code: 'EPERM' }); } });
    await assert.rejects(() => make(env, { fsImpl: ok }).copy([a], 'f-clips'),
        (e) => e.code === 'failed' && e.reason === 'unwritable' && /refused the copy into the Clips folder/.test(e.message));
});

test('fix round 2: three offline folders, warm(), then a Videos to Docs copy still works; the cap refusal blames no folder', async () => {
    const env = setupNas();
    const v = put(path.join(env.dirs.Videos, 'v.mp4'), 1 * HOUR, 'v');
    const nas = offline([env.dirs.NAS1, env.dirs.NAS2, env.dirs.NAS3]);
    try {
        const files = make(env, { fsImpl: nas.fsImpl, rootTimeoutMs: T });
        await files.warm();
        assert.equal((await files.copy([v], 'f-docs')).copied.length, 1);
        assert.equal((await files.move([v], 'f-clips')).moved.length, 1);
        assert.deepEqual(await files.undo(), { undone: 1 });
        // NAS3 was never asked (two checks hang): refused by the cap, worded so
        await assert.rejects(() => files.select({ kind: 'clip', select: 'newest', from: 'f-nas3' }),
            (e) => e.reason === 'unavailable' && /Too many folders are not answering/.test(e.message));
        assert.ok(nas.state.maxInFlight <= 2, `never-answered checks at once: ${nas.state.maxInFlight}`);
    } finally { nas.release(); }
});
