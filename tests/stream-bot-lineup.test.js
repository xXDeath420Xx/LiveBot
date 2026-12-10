import test from 'node:test';
import assert from 'node:assert/strict';
import { gamesWithDefaults } from '../core/stream-bot/community/settings.js';

// Imported lazily so a missing module fails the test instead of the whole file loading silently.
const L = () => import('../core/stream-bot/community/lineup.js');

const deepFreeze = (o) => {
    if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); }
    return o;
};
const E = (platform, id, name, extra = {}) => ({ platform, id, login: name.toLowerCase(), name, note: '', sub: false, at: 'x', ...extra });
const k = (e) => e.key;

async function sixWaiting() {
    const { lineupOf } = await L();
    return deepFreeze(lineupOf({ open: true, list: [1, 2, 3, 4, 5, 6].map((n) => ({ platform: 'twitch', id: String(n), login: `u${n}`, name: `U${n}`, sub: false, at: 'x' })) }));
}
const T = (n) => `twitch:${n}`;

test('lineupOf reads the old shape as v2: keys, empty notes, an empty playing group; caps', async () => {
    const { lineupOf } = await L();
    const s = lineupOf({ open: true, list: [{ platform: 'twitch', id: '1', login: 'ann', name: 'Ann', sub: false, at: 'x' }] });
    assert.equal(s.v, 2); assert.deepEqual(s.playing, []); assert.equal(s.list[0].key, 'twitch:1'); assert.equal(s.list[0].note, '');
    assert.deepEqual(lineupOf(null), { v: 2, open: false, playing: [], list: [] });
    assert.equal(lineupOf({ list: Array.from({ length: 700 }, (_, i) => ({ platform: 'kick', id: String(i), name: 'n' })) }).list.length, 500);
});

test('lineupOf: v2 round trip, duplicates dropped, playing + list share the 500 cap, junk entries dropped', async () => {
    const { lineupOf, toStored } = await L();
    const stored = { v: 2, open: true, playing: [{ key: 'kick:1', platform: 'kick', id: '1', login: 'a', name: 'A', note: 'n', sub: true, at: 'x' }], list: [{ platform: 'kick', id: '1', name: 'dup' }, { platform: 'twitch', id: '2', name: 'B' }, { platform: 'twitch' }, 'junk', null] };
    const s = lineupOf(stored);
    assert.deepEqual(s.playing.map(k), ['kick:1']); assert.deepEqual(s.list.map(k), ['twitch:2']);
    assert.deepEqual(lineupOf(toStored(s)), s);
    const big = lineupOf({ playing: Array.from({ length: 150 }, (_, i) => ({ platform: 'kick', id: `p${i}`, name: 'p' })), list: Array.from({ length: 600 }, (_, i) => ({ platform: 'kick', id: `l${i}`, name: 'l' })) });
    assert.equal(big.playing.length, 100); assert.equal(big.list.length, 400);
});

test('cleanNote: trimmed, 80 characters, no links, no control or zero-width characters, no < >', async () => {
    const { cleanNote } = await L();
    assert.deepEqual(cleanNote('  Ann#1234   gold 3 '), { ok: true, note: 'Ann#1234 gold 3' });
    assert.equal(cleanNote('x'.repeat(200)).note.length, 80);
    for (const bad of ['see https://x.example', 'discord.gg/abc', 'www.evil.tv']) assert.equal(cleanNote(bad).ok, false, bad);
    assert.equal(cleanNote('https://x.example').error, 'Leave links out of your note.');
    assert.equal(cleanNote('<@123> hi​\u0007').note, '@123 hi');
    assert.deepEqual(cleanNote(undefined), { ok: true, note: '' });
    assert.equal(cleanNote('a\nb').note, 'a b');
});

test('cleanAddName: letters, digits, _ . - and spaces, 1-25 characters', async () => {
    const { cleanAddName } = await L();
    assert.equal(cleanAddName('  Pip Squeak '), 'Pip Squeak');
    for (const bad of ['', '   ', '<script>', 'a'.repeat(26), '@', 'a/b', 'evil.com', 'www.x.tv', 'discord.gg', '@Bob.tv']) assert.equal(cleanAddName(bad), null, bad);
    assert.equal(cleanAddName('@Pip'), 'Pip', 'a leading @ is dropped');
    assert.equal(cleanAddName('a'.repeat(25)).length, 25);
});

test('join: need a note, update the note, already in, subscribers first, full, closed', async () => {
    const { lineupOf, join } = await L();
    const s0 = deepFreeze(lineupOf({ open: true }));
    assert.equal(join(s0, E('twitch', '1', 'Ann'), { max: 50, requireNote: true }).result, 'need_note');
    const a = join(s0, { ...E('twitch', '1', 'Ann'), note: 'AnnIGN' }, { max: 50, requireNote: true });
    assert.deepEqual([a.result, a.spot, a.changed], ['joined', 1, true]);
    deepFreeze(a.state);
    const b = join(a.state, { ...E('twitch', '1', 'Ann'), note: 'NewIGN' }, { max: 50 });
    assert.deepEqual([b.result, b.state.list[0].note], ['updated', 'NewIGN']);
    assert.deepEqual([join(a.state, E('twitch', '1', 'Ann'), { max: 50 }).result, join(a.state, E('twitch', '1', 'Ann'), { max: 50 }).changed], ['already', false]);
    assert.equal(join(a.state, { ...E('kick', '9', 'Sub'), sub: true }, { max: 50, subsFirst: true }).spot, 1);
    assert.equal(join(a.state, { ...E('kick', '9', 'Sub'), sub: true }, { max: 50 }).spot, 2);
    assert.equal(join(a.state, E('kick', '9', 'Bo'), { max: 1 }).result, 'full');
    assert.equal(join(lineupOf({ open: false }), E('kick', '9', 'Bo'), { max: 50 }).result, 'closed');
});

test('join: a player already playing is told so; a note with a link is not stored; an existing viewer is not asked for a note', async () => {
    const { join, nextGroup, lineupOf } = await L();
    const six = await sixWaiting();
    const n1 = deepFreeze(nextGroup(six, 2).state);
    const j = join(n1, E('twitch', '1', 'U1'), { max: 50 });
    assert.deepEqual([j.result, j.changed, j.spot], ['playing', false, 1]);
    const bad = join(lineupOf({ open: true }), { ...E('twitch', '5', 'Eve'), note: 'http://x.example' }, { max: 50 });
    assert.equal(bad.state.list[0].note, '');
    assert.equal(join(six, E('twitch', '2', 'U2'), { max: 50, requireNote: true }).result, 'already');
});

test('leave and removeKey', async () => {
    const { leave, removeKey, nextGroup } = await L();
    const six = await sixWaiting();
    const l = leave(six, { platform: 'twitch', id: '3' });
    assert.equal(l.changed, true); assert.equal(l.state.list.length, 5); assert.equal(l.entry.key, T(3));
    assert.equal(leave(six, { platform: 'twitch', id: '99' }).changed, false);
    const n1 = nextGroup(six, 2).state;
    assert.deepEqual(removeKey(n1, T(1)).state.playing.map(k), [T(2)]);
    assert.equal(removeKey(six, 'nope').changed, false);
});

test('findByName: login or manual name, any case, leading @ dropped', async () => {
    const { findByName, addManual } = await L();
    const six = await sixWaiting();
    assert.equal(findByName(six, '@U3').key, T(3)); assert.equal(findByName(six, 'u3').key, T(3));
    const m = addManual(six, { name: 'Pip Squeak' }).state;
    assert.equal(findByName(m, 'pip squeak').key, 'manual:pip squeak'); assert.equal(findByName(m, 'nobody'), null);
});

test('nextGroup, rotate, moveTo, toPlaying, removeKey, addManual; expect guards a double "next"', async () => {
    const { nextGroup, rotate, moveTo, toPlaying, removeKey, addManual } = await L();
    const six = await sixWaiting();
    const n1 = nextGroup(six, 2);      assert.deepEqual(n1.playing.map(k), [T(1), T(2)]); assert.equal(n1.state.list.length, 4);
    deepFreeze(n1.state);
    const n2 = nextGroup(n1.state, 2); assert.deepEqual(n2.done.map(k), [T(1), T(2)]); assert.deepEqual(n2.playing.map(k), [T(3), T(4)]);
    assert.equal(nextGroup(n1.state, 2, { expect: '' }).stale, true);
    assert.equal(nextGroup(n1.state, 2, { expect: 'twitch:1,twitch:2' }).stale, false);
    const r = rotate(n1.state, 2);     assert.deepEqual(r.state.list.slice(-2).map(k), [T(1), T(2)]); assert.deepEqual(r.playing.map(k), [T(3), T(4)]);
    assert.equal(rotate(n1.state, 2, { expect: '' }).stale, true);
    assert.deepEqual(moveTo(six, T(6), 1).state.list.map(k)[0], T(6)); assert.equal(moveTo(six, T(6), 99).spot, 6);
    assert.equal(moveTo(n1.state, T(1), 2).state.playing.length, 1, 'moving a player puts them back in line');
    assert.equal(moveTo(six, 'nope', 1).changed, false);
    assert.equal(moveTo(six, T(1), 1).changed, false);
    const tp = toPlaying(six, T(4)); assert.deepEqual(tp.state.playing.map(k), [T(4)]); assert.equal(tp.state.list.length, 5);
    assert.equal(toPlaying(tp.state, T(4)).changed, false);
    assert.equal(removeKey(six, 'nope').changed, false);
    assert.equal(addManual(six, { name: 'Pip', note: 'gold' }).result, 'added'); assert.equal(addManual(addManual(six, { name: 'Pip' }).state, { name: 'pip' }).result, 'already');
    assert.equal(addManual(six, { name: '<script>' }).result, 'bad_name');
    const am = addManual(six, { name: 'Pip', note: 'gold' }, { now: () => 0 });
    assert.deepEqual([am.spot, am.state.list[6].note, am.state.list[6].at, am.state.list[6].platform, am.state.list[6].id], [7, 'gold', '1970-01-01T00:00:00.000Z', 'manual', null]);
});

test('size limits: playing stays under 100, list + playing under 500', async () => {
    const { lineupOf, nextGroup, toPlaying, addManual } = await L();
    const many = lineupOf({ open: true, list: Array.from({ length: 300 }, (_, i) => ({ platform: 'kick', id: String(i), name: 'n' })) });
    assert.equal(nextGroup(many, 1000).playing.length, 100);
    let s = lineupOf({ playing: Array.from({ length: 100 }, (_, i) => ({ platform: 'kick', id: `p${i}`, name: 'p' })), list: [{ platform: 'kick', id: 'x', name: 'x' }] });
    assert.equal(toPlaying(s, 'kick:x').changed, false);
    s = lineupOf({ list: Array.from({ length: 500 }, (_, i) => ({ platform: 'kick', id: String(i), name: 'n' })) });
    assert.equal(addManual(s, { name: 'Zed' }).result, 'full');
});

test('playingToken, positionOf, setOpen, clearAll', async () => {
    const { playingToken, positionOf, setOpen, clearAll, nextGroup } = await L();
    const six = await sixWaiting();
    const n1 = nextGroup(six, 2).state;
    assert.equal(playingToken(six), ''); assert.equal(playingToken(n1), 'twitch:1,twitch:2');
    assert.deepEqual(positionOf(n1, { platform: 'twitch', id: '2' }), { where: 'playing', spot: 2, total: 2 });
    assert.deepEqual(positionOf(n1, { platform: 'twitch', id: '5' }), { where: 'list', spot: 3, total: 4 });
    assert.equal(positionOf(n1, { platform: 'twitch', id: '77' }), null);
    assert.deepEqual([setOpen(six, false).state.open, setOpen(six, false).changed, setOpen(six, true).changed], [false, true, false]);
    const c = clearAll(n1); assert.deepEqual([c.changed, c.state.list.length, c.state.playing.length], [true, 0, 0]);
    assert.equal(clearAll(c.state).changed, false);
});

test('settings: liveSize 1-100 (default 4), requireNote off by default', async () => {
    assert.deepEqual(gamesWithDefaults(null).lineup, { max: 50, subsFirst: false, liveSize: 4, requireNote: false });
    assert.equal(gamesWithDefaults({ lineup: { liveSize: 500 } }).lineup.liveSize, 100);
    assert.equal(gamesWithDefaults({ lineup: { liveSize: 0 } }).lineup.liveSize, 1);
    assert.equal(gamesWithDefaults({ lineup: { requireNote: 'on' } }).lineup.requireNote, true);
    const { LIMITS } = await import('../core/stream-bot/community/settings.js');
    assert.deepEqual([LIMITS.liveSize, LIMITS.lineupNote], [[1, 100], 80]);
});

test("join: a YouTube viewer never gets subscriber priority, even with sub:true", async () => {
    const { lineupOf, join } = await L();
    const a = join(lineupOf({ open: true }), E("twitch", "1", "Ann"), { max: 50 });
    const y = join(a.state, { ...E("youtube", "y1", "Yo"), sub: true }, { max: 50, subsFirst: true });
    assert.deepEqual([y.spot, y.state.list[1].sub], [2, false]);
    assert.equal(lineupOf({ list: [{ platform: "youtube", id: "z", name: "Z", sub: true }] }).list[0].sub, false);
    assert.doesNotThrow(() => join(a.state, undefined, { max: 50 }));
});

// ── games.js: the chat commands and the line-up API, one change at a time per profile ──

const G = () => import('../core/stream-bot/community/games.js');
const tick = () => new Promise(setImmediate);
const clone = (v) => (v === null || v === undefined ? null : JSON.parse(JSON.stringify(v)));
/**
 * An in-memory settings store whose reads and writes each wait a turn, so lost updates show. `atomic` adds an
 * updateSettingsKey that is NOT locked (read, wait, write): only games.js's own per-profile chain keeps it right.
 */
function fakeStore({ atomic = false } = {}) {
    const data = new Map();
    const s = {
        failSets: 0,
        gone: new Set(),   // profile ids whose row is "deleted" (updateSettingsKey reports found: false)
        async getSettingsKey(pid, key) { await tick(); return clone(data.get(`${pid}:${key}`)); },
        async setSettingsKey(pid, key, value) {
            await tick();
            if (s.failSets > 0) { s.failSets--; throw new Error('db down'); }
            if (value === null || value === undefined) data.delete(`${pid}:${key}`); else data.set(`${pid}:${key}`, clone(value));
        },
        peek: (key, pid = 1) => clone(data.get(`${pid}:${key}`)),
    };
    if (atomic) {
        s.updateSettingsKey = async (pid, key, fn, { withRow = false } = {}) => {
            const found = !s.gone.has(pid);
            const cur = found ? clone(data.get(`${pid}:${key}`)) : null;
            await tick();
            const out = fn(cur);
            await tick();
            const written = !!(found && out && out.value !== undefined);
            if (written) { if (out.value === null) data.delete(`${pid}:${key}`); else data.set(`${pid}:${key}`, clone(out.value)); }
            return withRow ? { result: out?.result, found, written } : out?.result;
        };
    }
    return s;
}
const u = (i, roles = []) => ({ id: `u${i}`, login: `user${i}`, name: `User${i}`, roles });
const chatOn = (platform, user, message = '') => ({ platform, type: 'chat', channelId: 'c1', user, message, metadata: {} });
const chat = (user, message = '') => chatOn('twitch', user, message);
const modU = { id: 'm1', login: 'mod_moss', name: 'Mod_Moss', roles: ['moderator'] };
/** A clock that moves 3 s on each read: chat next/rotate typed back to back are then far enough apart to both count. */
const modPace = () => { let t = Date.now(); return () => (t += 3001); };
const runner = (g, P) => (who, msg, cmd, platform = 'twitch') => g.run(P, cmd, { ev: chatOn(platform, who, msg), input: msg.split(/\s+/).slice(1).join(' ') });

test('games: GAME_KEYS has the new line-up commands, in order', async () => {
    const { GAME_KEYS, GAME_COMMANDS } = await G();
    assert.deepEqual(GAME_KEYS, ['slots', 'duel', 'accept', 'decline', 'heist', 'join', 'leave', 'lineup', 'pos', 'rotate', 'move', 'add', 'ticket', 'raffle']);
    const label = (k) => GAME_COMMANDS.find((c) => c.key === k).label;
    assert.equal(label('pos'), 'Your spot in the line-up (!pos)');
    assert.equal(label('rotate'), 'Moderators: send the playing group to the back (!rotate)');
    assert.equal(label('move'), 'Moderators: move someone in the line-up (!move @name 3)');
    assert.equal(label('add'), 'Moderators: add someone by name (!add name note)');
});

for (const atomic of [false, true]) {
    test(`games: 25 !join at once all land; reads and no-ops do not fire onLineupChange (${atomic ? 'updateSettingsKey' : 'get + set'} store)`, async () => {
        const { createGames } = await G();
        const store = fakeStore({ atomic }), changes = [];
        const g = createGames({ store, viewersRef: { current: null }, timers: false, onLineupChange: (p) => changes.push(p) });
        await g.lineup.setOpen({ id: 1 }, true);
        await Promise.all(Array.from({ length: 25 }, (_, i) => g.run({ id: 1 }, 'join', { ev: chat(u(i)), input: `IGN${i}` })));
        const q = store.peek('viewerQueue');
        assert.equal(q.list.length, 25); assert.equal(new Set(q.list.map((e) => e.key)).size, 25); assert.equal(q.list[3].note, 'IGN3');
        assert.equal(changes.length, 26); assert.deepEqual([...new Set(changes)], [1]);
        await g.run({ id: 1 }, 'lineup', { ev: chat(u(0)), input: '' }); await g.run({ id: 1 }, 'join', { ev: chat(u(0)), input: '' });
        await g.run({ id: 1 }, 'pos', { ev: chat(u(0)), input: '' }); await g.lineup.state(1); await g.lineup.setOpen({ id: 1 }, true);
        assert.equal(changes.length, 26);
        // a join racing a "next" and a dashboard remove: nothing is lost
        await Promise.all([
            g.run({ id: 1 }, 'join', { ev: chat(u(30)), input: '' }),
            g.run({ id: 1 }, 'lineup', { ev: chat(modU), input: 'next 3' }),
            g.lineup.apply({ id: 1 }, { action: 'remove', key: 'twitch:u10' }),
            g.run({ id: 1 }, 'join', { ev: chat(u(31)), input: '' }),
        ]);
        const after = store.peek('viewerQueue');
        assert.deepEqual(after.playing.map((e) => e.key), ['twitch:u0', 'twitch:u1', 'twitch:u2']);
        assert.equal(after.list.length, 25 - 3 - 1 + 2);
        assert.ok(after.list.some((e) => e.key === 'twitch:u30') && after.list.some((e) => e.key === 'twitch:u31'));
        assert.ok(!after.list.some((e) => e.key === 'twitch:u10'));
        assert.equal(changes.length, 30);
        assert.equal(g._state.chains.size, 0, 'the per-profile chain is dropped when idle');
        g.close();
    });
}

test('games: next group, rotate, move, add, pos from chat; moderators only; YouTube members never jump the line', async () => {
    const { createGames } = await G();
    const store = fakeStore({ atomic: true });
    const g = createGames({ store, viewersRef: { current: null }, timers: false, now: modPace() });
    const P = { id: 1 };
    const run = runner(g, P);
    await g.saveSettings(P.id, { lineup: { liveSize: 2, subsFirst: true } });
    const ign = (i) => ({ id: `g${i}`, login: `igner${i}`, name: `IGNer${i}`, roles: [] });
    const fan = u(9);
    assert.equal((await run(fan, '!join', 'join')).reply, 'The line-up is closed.');
    assert.equal((await run(fan, '!lineup open', 'lineup')).reply, null, 'only moderators open it');
    assert.equal((await run(modU, '!lineup open', 'lineup')).reply, 'The line-up is open: type !join to get in.');
    for (const [i, who] of [ign(0), ign(1), u(2), u(3), u(4)].entries()) assert.equal((await run(who, '!join', 'join')).reply, `${who.name} joined the line-up at #${i + 1}.`);
    assert.equal((await run(fan, '!lineup next', 'lineup')).reply, null, 'moderators only');
    assert.equal((await run(modU, '!lineup next', 'lineup')).reply, 'Playing now: IGNer0, IGNer1. 3 waiting in line.');
    assert.equal((await run(ign(0), '!join', 'join')).reply, 'IGNer0, you are playing now.');
    assert.equal((await run(ign(0), '!pos', 'pos')).reply, 'IGNer0, you are playing now.');
    assert.equal((await run(fan, '!rotate', 'rotate')).reply, null);
    assert.match((await run(modU, '!rotate', 'rotate')).reply, /^Back of the line: /);
    assert.equal((await run(fan, '!lineup', 'lineup')).reply, 'Playing now: User2, User3. Line-up (3): 1. User4, 2. IGNer0, 3. IGNer1.');
    assert.equal((await run(ign(1), '!lineup', 'lineup')).reply, 'Playing now: User2, User3. Line-up (3): 1. User4, 2. IGNer0, 3. IGNer1. You are #3.');
    assert.equal((await run(fan, '!move @igner1 1', 'move')).reply, null, 'moderators only');
    assert.equal((await run(modU, '!move @igner1 1', 'move')).reply, 'Moved IGNer1 to #1.');
    assert.equal((await run(modU, '!move @user4 1', 'move')).reply, 'Moved User4 to #1.');
    assert.equal((await run(modU, '!move @nobody 1', 'move')).reply, 'nobody is not in the line-up.');
    assert.equal((await run(modU, '!move @user4', 'move')).reply, 'Use it like this: !move @name 3');
    assert.equal((await run(fan, '!add Pip', 'add')).reply, null, 'moderators only');
    assert.equal((await run(modU, '!add Pip gold 3', 'add')).reply, 'Added Pip to the line-up at #4.');
    assert.equal(store.peek('viewerQueue').list[3].note, 'gold 3');
    assert.equal((await run(modU, '!add pip', 'add')).reply, 'Pip is already in the line-up.');
    assert.equal((await run(modU, '!add Bo see www.evil.tv', 'add')).reply, 'Leave links out of your note.');
    assert.equal((await run(modU, '!add', 'add')).reply, 'Use it like this: !add name note');
    assert.equal((await run(u(4), '!pos', 'pos')).reply, 'User4, you are #1 of 4.');
    assert.equal((await run(fan, '!pos', 'pos')).reply, 'User9, you are not in the line-up. Type !join to get in.');
    const yt = chatOn('youtube', { id: 'yt1', login: 'ytm', name: 'YtMember', roles: ['subscriber'] });
    assert.match((await g.run(P, 'join', { ev: yt, input: '' })).reply, /at #5\.$/, 'no member priority on YouTube (III.F.3.c)');
    assert.equal(store.peek('viewerQueue').list[4].sub, false);
    assert.equal((await run(u(8, ['subscriber']), '!join', 'join')).reply, 'User8 joined the line-up at #1.', 'a Twitch subscriber does go first');
    // the same moderator actions as !lineup words
    assert.equal((await run(modU, '!lineup remove @pip', 'lineup')).reply, 'Took Pip out of the line-up.');
    assert.equal((await run(modU, '!lineup move @ytm 1', 'lineup')).reply, 'Moved YtMember to #1.');
    assert.equal((await run(modU, '!lineup add Zed', 'lineup')).reply, 'Added Zed to the line-up at #6.');
    assert.match((await run(modU, '!lineup rotate', 'lineup')).reply, /^Back of the line: User2, User3\. Playing now: YtMember \(YouTube\), User8\.$/);
    assert.equal((await run(modU, '!lineup next 3', 'lineup')).reply, 'Playing now: User4, IGNer1, IGNer0. 3 waiting in line.', '!lineup next 3 overrides the group size once');
    // notes: a link is refused, a new note is saved, a note can be required
    assert.equal((await run(u(5), '!join see https://x.example', 'join')).reply, 'Leave links out of your note.');
    assert.ok(!store.peek('viewerQueue').list.some((e) => e.key === 'twitch:u5'));
    assert.equal((await run(modU, '!join', 'join')).reply, 'Mod_Moss joined the line-up at #4.');
    assert.equal((await run(modU, '!join MossIGN', 'join')).reply, 'Mod_Moss, your note is saved. You are #4.');
    await g.saveSettings(P.id, { lineup: { liveSize: 2, requireNote: true } });
    assert.equal((await run(u(6), '!join', 'join')).reply, 'User6, add a note to join, like this: !join YourGameName');
    assert.equal((await run(u(6), '!join Six', 'join')).reply, 'User6 joined the line-up at #5.');
    assert.equal((await run(u(6), '!leave', 'leave')).reply, 'User6 left the line-up.');
    assert.equal((await run(u(6), '!leave', 'leave')).reply, null);
    g.close();
});

test('rotate with a short line: whoever plays again is not sent to the back; the reply says what happened', async () => {
    const { createGames } = await G();
    const store = fakeStore({ atomic: true });
    const g = createGames({ store, viewersRef: { current: null }, timers: false, now: modPace() });
    const P = { id: 1 };
    const run = runner(g, P);
    await g.saveSettings(P.id, { lineup: { liveSize: 2 } });
    assert.equal((await run(modU, '!rotate', 'rotate')).reply, 'Nobody is in the line-up.');
    await g.lineup.setOpen(P, true);
    for (const i of [1, 2, 3]) await run(u(i), '!join', 'join');
    assert.equal((await run(modU, '!rotate', 'rotate')).reply, 'Playing now: User1, User2. 1 waiting in line.', 'nobody was playing: like next');
    // User1 and User2 played; only User3 waits, so one of them plays again
    assert.equal((await run(modU, '!rotate', 'rotate')).reply, 'Back of the line: User2. Playing now: User3, User1.');
    const st = await g.lineup.state(P.id);
    assert.deepEqual([st.playing.map(k), st.list.map(k)], [['twitch:u3', 'twitch:u1'], ['twitch:u2']]);
    const r = await g.lineup.apply(P, { action: 'rotate' });
    assert.deepEqual([r.status, r.note], [200, 'Back of the line: User1. Playing now: User2, User3.']);
    // nobody waiting: the same group keeps playing, nothing changes
    await g.lineup.apply(P, { action: 'remove', key: 'twitch:u1' });
    const changes = [];
    const g2 = createGames({ store, viewersRef: { current: null }, timers: false, onLineupChange: (p) => changes.push(p) });
    assert.equal((await runner(g2, P)(modU, '!rotate', 'rotate')).reply, 'Nobody else is waiting, so the same group keeps playing.');
    assert.equal(changes.length, 0);
    g.close(); g2.close();
});

test('lineup.apply: remove and move use stable keys; a stale expect gives 409; bad input gives 400', async () => {
    const { createGames } = await G();
    const store = fakeStore({ atomic: true });
    const g = createGames({ store, viewersRef: { current: null }, timers: false });
    const P = { id: 1 };
    await g.saveSettings(P.id, { lineup: { liveSize: 2 } });
    assert.deepEqual(await g.lineup.apply(P, { action: 'open' }), { status: 200, ok: true, note: 'The line-up is open: type !join to get in.' });
    for (let i = 1; i <= 6; i++) await g.run(P, 'join', { ev: chat(u(i)), input: '' });
    assert.deepEqual(await g.lineup.apply(P, { action: 'remove', key: 'twitch:404' }), { status: 400, ok: false, error: 'That person is no longer in the line-up.' });
    assert.deepEqual(await g.lineup.apply(P, { action: 'next', expect: 'stale-token' }), { status: 409, ok: false, error: 'The line-up changed. Here is the new one.' });
    assert.deepEqual(await g.lineup.apply(P, { action: 'move', key: 'twitch:u4' }), { status: 400, ok: false, error: 'Pick a spot from 1 to 6.' });
    for (const spot of [0, 7, 2.5, 'x']) assert.equal((await g.lineup.apply(P, { action: 'move', key: 'twitch:u4', spot })).status, 400, String(spot));
    assert.deepEqual(await g.lineup.apply(P, { action: 'explode' }), { status: 400, ok: false, error: 'Unknown action.' });
    assert.equal((await g.lineup.apply(P, null)).status, 400);
    const before = (await g.lineup.state(P.id)).list.map((e) => e.key);
    assert.equal((await g.lineup.apply(P, { action: 'remove', key: before[2] })).status, 200);
    assert.deepEqual((await g.lineup.state(P.id)).list.map((e) => e.key), before.filter((_, i) => i !== 2));
    // move by key, spot as typed in a form
    assert.equal((await g.lineup.apply(P, { action: 'move', key: 'twitch:u6', spot: '1' })).note, 'Moved User6 to #1.');
    // a double "next" from two open dashboards: the second one sees a stale token
    const st = await g.lineup.state(P.id);
    assert.deepEqual([st.v, st.open, st.liveSize, st.playing], [2, true, 2, []]);
    const n1 = await g.lineup.apply(P, { action: 'next', expect: '' });
    assert.deepEqual(n1, { status: 200, ok: true, note: 'Playing now: User6, User1. 3 waiting in line.' });
    assert.equal((await g.lineup.apply(P, { action: 'next', expect: '' })).status, 409);
    assert.equal((await g.lineup.apply(P, { action: 'rotate', expect: 'twitch:u6,twitch:u1' })).status, 200);
    // play: someone waiting joins the playing group; move a player back into line
    const s2 = await g.lineup.state(P.id);
    assert.equal((await g.lineup.apply(P, { action: 'play', key: s2.list[0].key })).status, 200);
    assert.equal((await g.lineup.state(P.id)).playing.length, 3);
    assert.equal((await g.lineup.apply(P, { action: 'play', key: 'twitch:404' })).status, 400);
    assert.equal((await g.lineup.apply(P, { action: 'move', key: s2.playing[0].key, spot: 1 })).status, 200);
    assert.equal((await g.lineup.state(P.id)).list[0].key, s2.playing[0].key);
    // add by name (the moderator's "add someone"): links and bad names refused
    assert.deepEqual(await g.lineup.apply(P, { action: 'add', name: 'Pip', note: 'gold' }), { status: 200, ok: true, note: 'Added Pip to the line-up at #4.' });
    assert.deepEqual(await g.lineup.apply(P, { action: 'add', name: 'Bo', note: 'discord.gg/x' }), { status: 400, ok: false, error: 'Leave links out of your note.' });
    assert.equal((await g.lineup.apply(P, { action: 'add', name: '<b>' })).status, 400);
    assert.equal((await g.lineup.apply(P, { action: 'add', name: 'pip' })).status, 400);
    assert.equal((await g.lineup.apply(P, { action: 'clear' })).status, 200);
    assert.equal((await g.lineup.apply(P, { action: 'close' })).status, 200);
    const end = await g.lineup.state(P.id);
    assert.deepEqual([end.open, end.playing.length, end.list.length], [false, 0, 0]);
    g.close();
});

test('mutate: a failed write never blocks the next change or leaks the chain; a throwing onLineupChange is only logged', async () => {
    const { createGames } = await G();
    const store = fakeStore();
    const logs = [];
    const g = createGames({ store, viewersRef: { current: null }, timers: false, logger: { warn: (m) => logs.push(m) },
        onLineupChange: () => { throw new Error('panel down'); } });
    await g.lineup.setOpen({ id: 1 }, true);
    assert.equal(logs.length, 1);
    store.failSets = 1;
    const [a, b] = await Promise.allSettled([1, 2].map((i) => g.run({ id: 1 }, 'join', { ev: chat(u(i)), input: '' })));
    assert.equal(a.status, 'rejected'); assert.equal(b.status, 'fulfilled');
    assert.deepEqual(store.peek('viewerQueue').list.map(k), ['twitch:u2']);
    assert.equal(g._state.chains.size, 0);
    const g2 = createGames({ store, viewersRef: { current: null }, timers: false, onLineupChange: async () => { throw new Error('async panel down'); } });
    assert.equal((await g2.run({ id: 1 }, 'join', { ev: chat(u(3)), input: '' })).reply, 'User3 joined the line-up at #2.');
    g.close(); g2.close();
});

/** How many people a "A, B and 3 more" list names, plus the "and N more"; also "N people" when none fit. */
const listed = (text) => {
    const m = /^(.*?)(?: and (\d+) more)?$/.exec(text);
    if (/^\d+ (people|person)$/.test(text)) return { shown: 0, more: Number(text.split(' ')[0]) };
    return { shown: m[1] ? m[1].split(', ').length : 0, more: Number(m[2] || 0) };
};
const big = (i, nameLen, noteLen = 0, platform = 'twitch') => ({ user: { id: `b${i}`, login: `b${i}`, name: `${String(i).padStart(2, '0')}${'N'.repeat(nameLen - 2)}`, roles: [] }, note: noteLen ? `${i}${'n'.repeat(noteLen - String(i).length)}` : '', platform });

test('games: chat replies fit the platform (450 characters on Twitch and Kick, 180 on YouTube), one budget per reply', async () => {
    const { createGames } = await G();
    const P = { id: 1 };
    const setup = async (people, liveSize) => {
        const store = fakeStore({ atomic: true });
        const g = createGames({ store, viewersRef: { current: null }, timers: false, now: modPace() });
        await g.saveSettings(P.id, { lineup: { liveSize, max: 100 } });
        await g.lineup.setOpen(P, true);
        for (const p of people) await g.run(P, 'join', { ev: chatOn(p.platform, p.user), input: p.note });
        return g;
    };
    // ten 25-character Twitch names fit whole: 13 + 10 × 25 + 9 × 2 + 20 characters
    let g = await setup(Array.from({ length: 10 }, (_, i) => big(i, 25)), 10);
    let r = (await g.run(P, 'lineup', { ev: chat(modU), input: 'next' })).reply;
    assert.ok(r.length <= 450, String(r.length));
    assert.match(r, /^Playing now: 00N{23}, 01N{23}, .*, 09N{23}\. 0 waiting in line\.$/);
    g.close();
    // ten 25-character names with 80-character notes: cut by characters, and the counts still add up
    g = await setup(Array.from({ length: 14 }, (_, i) => big(i, 25, 80)), 10);
    r = (await g.run(P, 'lineup', { ev: chat(modU), input: 'next' })).reply;
    assert.ok(r.length <= 450 && r.length > 300, String(r.length));
    let m = /^Playing now: (.*)\. 4 waiting in line\.$/.exec(r);
    assert.ok(m, r);
    let c = listed(m[1]);
    assert.ok(c.shown >= 1 && c.more >= 1); assert.equal(c.shown + c.more, 10);
    assert.match(r, /^Playing now: 00N{23} \(0n{79}\), /, 'a note shows as name (note)');
    // !lineup: playing + waiting share one budget; rotate: both of its lists share one budget
    r = (await g.run(P, 'lineup', { ev: chat(u(99)), input: '' })).reply;
    assert.ok(r.length <= 450, String(r.length));
    assert.match(r, /Line-up \(4\): 1\. 10N{23} \(10n{78}\), …\.$/, 'the waiting list keeps room for its first person');
    r = (await g.run(P, 'rotate', { ev: chat(modU), input: '' })).reply;
    assert.ok(r.length <= 450, String(r.length));
    m = /^Back of the line: (.*)\. Playing now: (.*)\.$/.exec(r);
    assert.ok(m, r);
    assert.equal(listed(m[1]).shown + listed(m[1]).more, 4, 'four waiting came in, so four of the ten went back; six play again');
    assert.equal(listed(m[2]).shown + listed(m[2]).more, 10);
    g.close();
    // YouTube: 60-character names, a YouTube moderator: 180 characters at most
    const ytMod = { id: 'ym', login: 'ytmod', name: 'YtMod', roles: ['moderator'] };
    g = await setup(Array.from({ length: 6 }, (_, i) => big(i, 60, 0, 'youtube')), 4);
    r = (await g.run(P, 'lineup', { ev: chatOn('youtube', ytMod), input: 'next' })).reply;
    assert.ok(r.length <= 180, String(r.length));
    m = /^Playing now: (.*)\. 2 waiting in line\.$/.exec(r);
    c = listed(m[1]);
    assert.ok(c.shown >= 1); assert.equal(c.shown + c.more, 4);
    assert.ok(m[1].includes(' (YouTube)'));
    r = (await g.run(P, 'lineup', { ev: chatOn('youtube', ytMod), input: 'rotate' })).reply;
    assert.ok(r.length <= 180, String(r.length));
    r = (await g.run(P, 'lineup', { ev: chatOn('youtube', ytMod), input: '' })).reply;
    assert.ok(r.length <= 180, String(r.length));
    // the dashboard note uses the 450 budget
    const n = await g.lineup.apply(P, { action: 'next' });
    assert.ok(n.note.length <= 450 && n.note.startsWith('Playing now: '));
    g.close();
    // a big group of short names: all named while they fit
    g = await setup(Array.from({ length: 14 }, (_, i) => ({ user: u(i), note: '', platform: 'twitch' })), 12);
    assert.equal((await g.run(P, 'lineup', { ev: chat(modU), input: 'next' })).reply, 'Playing now: User0, User1, User2, User3, User4, User5, User6, User7, User8, User9, User10, User11. 2 waiting in line.');
    g.close();
});

test('games: playing now, next, rotate and !lineup show "name (note)" when there is a note', async () => {
    const { createGames } = await G();
    const store = fakeStore({ atomic: true });
    const g = createGames({ store, viewersRef: { current: null }, timers: false, now: modPace() });
    const P = { id: 1 };
    const run = runner(g, P);
    await g.saveSettings(P.id, { lineup: { liveSize: 2 } });
    await g.lineup.setOpen(P, true);
    await run(u(1), '!join Ann#1234', 'join');
    await run(u(2), '!join', 'join');
    await g.run(P, 'join', { ev: chatOn('kick', u(3)), input: 'KickIGN' });
    assert.equal((await run(u(9), '!lineup', 'lineup')).reply, 'Line-up (3): 1. User1 (Ann#1234), 2. User2, 3. User3 (KickIGN) (Kick).');
    assert.equal((await run(modU, '!lineup next', 'lineup')).reply, 'Playing now: User1 (Ann#1234), User2. 1 waiting in line.');
    assert.equal((await run(modU, '!rotate', 'rotate')).reply, 'Back of the line: User2. Playing now: User3 (KickIGN) (Kick), User1 (Ann#1234).');
    assert.equal((await run(u(2), '!lineup', 'lineup')).reply, 'Playing now: User3 (KickIGN) (Kick), User1 (Ann#1234). Line-up (1): 1. User2. You are #1.');
    g.close();
});

test('games: moderator names that look like links are refused and never echoed', async () => {
    const { createGames } = await G();
    const store = fakeStore({ atomic: true });
    const g = createGames({ store, viewersRef: { current: null }, timers: false });
    const P = { id: 1 };
    const run = runner(g, P);
    await g.lineup.setOpen(P, true);
    assert.equal((await run(modU, '!add evil.com', 'add')).reply, 'Use it like this: !add name note');
    assert.equal((await run(modU, '!add @Pip2 gold', 'add')).reply, 'Added Pip2 to the line-up at #1.', 'a leading @ is dropped');
    assert.equal((await run(modU, '!lineup remove @evil.com', 'lineup')).reply, 'That person is not in the line-up.');
    assert.equal((await run(modU, '!move www.x.tv 1', 'move')).reply, 'That person is not in the line-up.');
    assert.equal((await run(modU, '!move @<b>hi</b> 1', 'move')).reply, 'That person is not in the line-up.');
    assert.equal((await run(modU, '!lineup remove @ghost', 'lineup')).reply, 'ghost is not in the line-up.');
    assert.deepEqual(await g.lineup.apply(P, { action: 'add', name: 'discord.gg' }), { status: 400, ok: false, error: 'Type a name of 1 to 25 letters, numbers, spaces, _ . or -.' });
    g.close();
});

test('games: a deleted profile: no change is claimed and onLineupChange is not called', async () => {
    const { createGames } = await G();
    const store = fakeStore({ atomic: true });
    const changes = [];
    const g = createGames({ store, viewersRef: { current: null }, timers: false, onLineupChange: (p) => changes.push(p) });
    store.gone.add(5);
    await assert.rejects(g.lineup.setOpen({ id: 5 }, true), (err) => err.code === 'NO_PROFILE');
    assert.deepEqual(await g.lineup.apply({ id: 5 }, { action: 'open' }), { status: 404, ok: false, error: 'This stream bot profile no longer exists.' });
    assert.deepEqual(await g.run({ id: 5 }, 'join', { ev: chat(u(1)), input: '' }), { reply: null, detail: 'this stream bot profile no longer exists' });
    assert.equal((await g.run({ id: 5 }, 'lineup', { ev: chat(modU), input: 'open' })).reply, null);
    assert.equal(changes.length, 0);
    assert.equal(store.peek('viewerQueue', 5), null);
    assert.equal(g._state.chains.size, 0);
    g.close();
});

// ── final review fixes ──
const DAY = 86_400_000;
const T0 = Date.parse('2026-12-09T12:00:00.000Z');
const ago = (days, now = T0) => new Date(now - days * DAY).toISOString();

test('YouTube places go 30 days after they joined: lineupOf leaves them out (any clock), youtubeExpired counts them', async () => {
    const { lineupOf, youtubeExpired, toStored } = await L();
    const raw = deepFreeze({ v: 2, open: true, playing: [E('youtube', 'y1', 'Old1', { at: ago(31) })],
        list: [E('youtube', 'y2', 'Old2', { at: ago(30.01) }), E('youtube', 'y3', 'New', { at: ago(29) }), E('twitch', 't1', 'Tw', { at: ago(400) }), E('kick', 'k1', 'Ki', { at: ago(90) })] });
    const s = lineupOf(raw, { now: T0 });
    assert.deepEqual(s.playing, []);
    assert.deepEqual(s.list.map(k), ['youtube:y3', 'twitch:t1', 'kick:k1'], 'only YouTube is held to 30 days');
    assert.equal(youtubeExpired(raw, { now: T0 }), 2);
    assert.equal(youtubeExpired(toStored(s), { now: T0 }), 0);
    assert.deepEqual(lineupOf(raw, { now: () => T0 }), s, 'a clock function works too');
    const earlier = lineupOf(raw, { now: T0 - 5 * DAY });
    assert.deepEqual([earlier.playing.length, earlier.list.length], [1, 4]);
    const fresh = { list: [E('youtube', 'y9', 'Now', { at: new Date().toISOString() }), E('youtube', 'y8', 'Old', { at: new Date(Date.now() - 31 * DAY).toISOString() })] };
    assert.deepEqual(lineupOf(fresh).list.map(k), ['youtube:y9'], 'without a clock: the real time');
});

test('cleanNote: invisible filler letters are stripped; a note of only fillers is empty (and does not satisfy "ask for a note")', async () => {
    const { cleanNote, lineupOf, join } = await L();
    for (const f of ['\u115F', '\u1160', '\u3164', '\uFFA0', '\u2800']) assert.deepEqual(cleanNote(`${f}${f} ${f}`), { ok: true, note: '' }, `U+${f.codePointAt(0).toString(16)}`);
    assert.equal(cleanNote('\u3164Ann\u2800 gold').note, 'Ann gold');
    const r = join(lineupOf({ open: true }), { ...E('twitch', '1', 'Ann'), note: cleanNote('\u3164\u2800').note }, { max: 50, requireNote: true });
    assert.equal(r.result, 'need_note');
});

for (const atomic of [false, true]) {
    test(`games: any change, and a no-op that finds one, stores the line-up without YouTube places past 30 days (${atomic ? 'updateSettingsKey' : 'get + set'} store)`, async () => {
        const { createGames } = await G();
        const store = fakeStore({ atomic }); const changes = [];
        let t = T0;
        const g = createGames({ store, viewersRef: { current: null }, timers: false, now: () => t, onLineupChange: (p) => changes.push(p) });
        await store.setSettingsKey(1, 'viewerQueue', { v: 2, open: true, playing: [], list: [E('youtube', 'y1', 'Yt', { at: ago(31) }), E('twitch', 't1', 'Tw', { at: ago(1) })] });
        assert.deepEqual((await g.lineup.state(1)).list.map(k), ['twitch:t1'], 'a read never shows it');
        assert.equal(store.peek('viewerQueue').list.length, 2, 'a read stores nothing');
        const tw = chatOn('twitch', { id: 't1', login: 'tw', name: 'Tw', roles: [] });
        assert.equal((await g.run({ id: 1 }, 'join', { ev: tw, input: '' })).reply, 'Tw, you are #1 in the line-up.');
        assert.deepEqual(store.peek('viewerQueue').list.map((e) => e.platform + ':' + e.id), ['twitch:t1'], 'the no-op stored the clean line-up');
        assert.deepEqual(changes, [1], 'and told the panel');
        await g.run({ id: 1 }, 'join', { ev: chatOn('youtube', { id: 'y2', login: 'y2', name: 'Y2', roles: [] }), input: '' });
        assert.equal(store.peek('viewerQueue').list.length, 2);
        t += 31 * DAY;
        await g.run({ id: 1 }, 'join', { ev: chat(u(1)), input: '' });
        assert.deepEqual(store.peek('viewerQueue').list.map((e) => e.platform + ':' + e.id), ['twitch:t1', 'twitch:u1'], 'a later change drops the YouTube place that aged out');
        await g.run({ id: 1 }, 'pos', { ev: tw, input: '' });
        assert.equal(changes.length, 3, 'reads still never tell the panel');
        g.close();
    });
}

test('games: the "full" reply names the cap that applied (the streamer\'s size, or the 500 in all)', async () => {
    const { createGames } = await G();
    const store = fakeStore({ atomic: true });
    const g = createGames({ store, viewersRef: { current: null }, timers: false });
    const P = { id: 1 };
    await g.saveSettings(P.id, { lineup: { max: 2 } });
    await g.lineup.setOpen(P, true);
    for (const i of [1, 2]) await g.run(P, 'join', { ev: chat(u(i)), input: '' });
    assert.equal((await g.run(P, 'join', { ev: chat(u(3)), input: '' })).reply, 'The line-up is full (2).');
    await g.saveSettings(P.id, { lineup: { max: 450 } });
    const many = (n, tag) => Array.from({ length: n }, (_, i) => ({ platform: 'kick', id: `${tag}${i}`, login: `${tag}${i}`, name: `${tag}${i}`, note: '', sub: false, at: new Date().toISOString() }));
    await store.setSettingsKey(P.id, 'viewerQueue', { v: 2, open: true, playing: many(100, 'p'), list: many(400, 'l') });
    assert.equal((await g.run(P, 'join', { ev: chat(u(4)), input: '' })).reply, 'The line-up is full (500).', '100 playing + 400 waiting: the 500 in all applied, not the 450 waiting the streamer allows');
    g.close();
});

test('games: two moderators typing next / rotate in chat within 3 s: the second does nothing and says nothing; the dashboard is not held back', async () => {
    const { createGames } = await G();
    const store = fakeStore({ atomic: true });
    let t = T0;
    const g = createGames({ store, viewersRef: { current: null }, timers: false, now: () => t });
    const P = { id: 1 };
    const run = runner(g, P);
    const mod2 = { id: 'm2', login: 'mod_fern', name: 'Mod_Fern', roles: ['moderator'] };
    await g.saveSettings(P.id, { lineup: { liveSize: 2 } });
    await g.lineup.setOpen(P, true);
    for (let i = 1; i <= 8; i++) await run(u(i), '!join', 'join');
    assert.equal((await run(modU, '!lineup next', 'lineup')).reply, 'Playing now: User1, User2. 6 waiting in line.');
    t += 1000;
    const second = await run(mod2, '!rotate', 'rotate');
    assert.equal(second.reply, null);
    assert.match(second.detail, /less than 3 s ago/);
    t += 500;
    assert.equal((await run(mod2, '!lineup next', 'lineup')).reply, null);
    assert.deepEqual(store.peek('viewerQueue').playing.map((e) => e.id), ['u1', 'u2'], 'one group moved on, not two or three');
    t += 3000;
    assert.equal((await run(mod2, '!lineup next', 'lineup')).reply, 'Playing now: User3, User4. 4 waiting in line.');
    t += 5000;
    const both = await Promise.all([run(modU, '!lineup next', 'lineup'), run(mod2, '!lineup next', 'lineup')]);
    assert.equal(both.filter((r) => r.reply).length, 1, 'at the same moment: one answers');
    assert.deepEqual(store.peek('viewerQueue').playing.map((e) => e.id), ['u5', 'u6']);
    const token = (await g.lineup.state(P.id)).playing.map((e) => e.key).join(',');
    assert.equal((await g.lineup.apply(P, { action: 'next', expect: token })).status, 200, 'the dashboard keeps its own expect guard');
    g.close();
});
