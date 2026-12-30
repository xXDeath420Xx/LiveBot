// Permission-drift re-checks after a settings change and the banner's "Re-check now" (core/perm-drift-recheck.js,
// dashboard/routes/perm-drift-recheck.js, core/perm-drift.js checkGuild notify: false). DB-free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRechecker, createCooldown, recheckGuild, noteSettingsInteraction, DEBOUNCE_MS, MIN_GAP_MS, BUTTON_COOLDOWN_MS } from '../core/perm-drift-recheck.js';
import { createRecheckHandler, RECHECK_PATH } from '../dashboard/routes/perm-drift-recheck.js';
import { checkGuild } from '../core/perm-drift.js';
import { rpcHandlers } from '../core/bot-bridge/server.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const G = '1000000000000200280';
const quiet = { debug() {}, info() {}, warn() {} };

/** Fake clock + timers: advance(ms) fires what is due, in order. */
function fakeTime() {
    let t = 1_000_000;
    let seq = 0;
    const timers = new Map();
    return {
        now: () => t,
        setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { at: t + ms, fn }); return id; },
        clearTimer: (id) => { timers.delete(id); },
        async advance(ms) {
            const end = t + ms;
            for (;;) {
                const due = [...timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                timers.delete(due[0]); t = due[1].at; due[1].fn();
                await new Promise((r) => setImmediate(r));
            }
            t = end;
        },
        get pending() { return timers.size; },
    };
}

test('a burst of saves triggers ONE re-check, DEBOUNCE_MS after the last save', async () => {
    const clock = fakeTime();
    const runs = [];
    const r = createRechecker({ run: async (g) => { runs.push([g, clock.now()]); return { ok: true, state: { problems: [] } }; }, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: quiet });
    const start = clock.now();
    assert.equal(r.schedule(G), true);
    await clock.advance(2000);
    r.schedule(G);
    await clock.advance(2000);
    r.schedule(G);
    assert.equal(runs.length, 0, 'nothing runs while saves keep coming');
    await clock.advance(DEBOUNCE_MS - 1);
    assert.equal(runs.length, 0);
    await clock.advance(1);
    assert.deepEqual(runs, [[G, start + 4000 + DEBOUNCE_MS]]);
    assert.equal(clock.pending, 0);
});

test('re-checks of one server keep MIN_GAP_MS apart; other servers are independent; bad ids are ignored', async () => {
    const clock = fakeTime();
    const runs = [];
    const r = createRechecker({ run: async (g) => { runs.push([g, clock.now()]); return { ok: true, state: {} }; }, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: quiet });
    r.schedule(G);
    await clock.advance(DEBOUNCE_MS);
    const first = clock.now();
    r.schedule(G);
    r.schedule('900000000000000001');
    await clock.advance(MIN_GAP_MS);
    assert.deepEqual(runs.map(([g]) => g), [G, '900000000000000001', G]);
    assert.equal(runs[2][1], first + MIN_GAP_MS, 'the second check of the same server waits out the gap');
    assert.equal(r.schedule('not-a-guild'), false);
    assert.equal(r.schedule(''), false);
});

test('a failing re-check is logged, never thrown', async () => {
    const clock = fakeTime();
    const r = createRechecker({ run: async () => { throw new Error('bridge down'); }, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: quiet });
    r.schedule(G);
    await clock.advance(DEBOUNCE_MS);
    assert.equal(r.pending.size, 0);
});

test('runNow (the button) runs at once and drops a pending debounced check', async () => {
    const clock = fakeTime();
    const runs = [];
    const r = createRechecker({ run: async (g) => { runs.push(g); return { ok: true, state: {} }; }, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: quiet });
    r.schedule(G);
    await r.runNow(G);
    assert.deepEqual(runs, [G]);
    await clock.advance(MIN_GAP_MS * 2);
    assert.deepEqual(runs, [G], 'the debounced one was dropped');
});

test('dashboard saves schedule the re-check (server.js middleware), except the button route itself', () => {
    const src = read('dashboard/server.js');
    const mw = src.slice(src.indexOf("app.use(['/manage/:guildId', '/api/guilds/:guildId']"), src.indexOf("app.use('/manage/:guildId', checkAuth, checkGuildAdmin);"));
    assert.match(mw, /req\.method !== 'GET' && req\.method !== 'HEAD'/);
    assert.match(mw, /res\.statusCode >= 400\) return/);
    assert.match(mw, /scheduleRecheck\(gid/);
    assert.match(mw, /req\.path !== RECHECK_PATH/);
    assert.match(src, /registerPermDriftRoutes\(app, \{ checkAuth, checkGuildAdmin \}\)/);
    assert.equal(RECHECK_PATH, '/perm-drift/recheck');
    assert.match(read('events/interactionCreate.js'), /noteSettingsInteraction\(interaction\)/);
});

test('admin interactions schedule a re-check; ordinary members do not', () => {
    const calls = [];
    const schedule = (g, o) => { calls.push([g, o.delay]); return true; };
    const perms = (manage) => ({ has: (bit) => manage && bit === 32n });
    const base = { guildId: G, isAutocomplete: () => false, isChatInputCommand: () => true, commandName: 'play', client: { commands: new Map([['play', { category: 'music' }], ['subs', { category: 'admin' }]]) } };
    assert.equal(noteSettingsInteraction({ ...base, memberPermissions: perms(false) }, schedule), false);
    assert.equal(noteSettingsInteraction({ ...base, memberPermissions: perms(true) }, schedule), true);
    assert.equal(noteSettingsInteraction({ ...base, commandName: 'subs', memberPermissions: perms(false) }, schedule), true, 'admin category opened to a role');
    assert.equal(noteSettingsInteraction({ ...base, isChatInputCommand: () => false, customId: 'stream_signup_submit', memberPermissions: perms(false) }, schedule), true, 'stream sign-up adds a subscription');
    assert.equal(noteSettingsInteraction({ ...base, guildId: null, memberPermissions: perms(true) }, schedule), false, 'DMs');
    assert.equal(noteSettingsInteraction({ ...base, isAutocomplete: () => true, memberPermissions: perms(true) }, schedule), false);
    assert.equal(calls.length, 3);
    assert.ok(calls.every(([g, d]) => g === G && d >= 5000));
});

function fakeRes() {
    return {
        statusCode: 200, headers: {}, body: null,
        status(c) { this.statusCode = c; return this; },
        set(k, v) { this.headers[k] = v; return this; },
        json(b) { this.body = b; return this; },
    };
}

test('the "Re-check now" button is limited to once per 30 s per server', async () => {
    let t = 5_000_000;
    let runs = 0;
    const state = { checkedAt: '2026-11-23T15:00:00.000Z', problems: [{ key: 'setup:x', text: 'a', fix: 'b', quiet: true }] };
    const handler = createRecheckHandler({ run: async () => { runs++; return { ok: true, state }; }, cooldown: createCooldown(BUTTON_COOLDOWN_MS, () => t), log: quiet });
    const press = async (guildId = G) => { const res = fakeRes(); await handler({ params: { guildId } }, res); return res; };

    const a = await press();
    assert.equal(a.statusCode, 200);
    assert.deepEqual(a.body, { ok: true, checkedAt: state.checkedAt, total: 1, problems: [{ key: 'setup:x', text: 'a', fix: 'b' }] });

    t += 10_000;
    const b = await press();
    assert.equal(b.statusCode, 429);
    assert.equal(b.body.retryAfter, 20);
    assert.equal(b.headers['Retry-After'], '20');
    assert.equal(runs, 1, 'a refused press runs nothing');

    const other = await press('900000000000000001');
    assert.equal(other.statusCode, 200, 'another server has its own limit');

    t += 20_000;
    assert.equal((await press()).statusCode, 200);
    assert.equal(runs, 3);
    assert.equal(BUTTON_COOLDOWN_MS, 30_000);
});

test('the button answers 503 (not a crash) when the bot cannot check, and 400 for a bad id', async () => {
    const handler = createRecheckHandler({ run: async () => ({ ok: false, error: 'no bot' }), cooldown: createCooldown(), log: quiet });
    const res = fakeRes();
    await handler({ params: { guildId: G } }, res);
    assert.equal(res.statusCode, 503);
    const thrower = createRecheckHandler({ run: async () => { throw new Error('boom'); }, cooldown: createCooldown(), log: quiet });
    const res2 = fakeRes();
    await thrower({ params: { guildId: G } }, res2);
    assert.equal(res2.statusCode, 503);
    const res3 = fakeRes();
    await handler({ params: { guildId: '../x' } }, res3);
    assert.equal(res3.statusCode, 400);
});

/** A guild the check can read: the bot is in it, one configured channel was deleted. */
function fakeGuild({ fetchOwner }) {
    const me = { permissions: { has: () => true }, roles: { highest: { position: 10, name: 'Bot' } } };
    return {
        id: G, name: "Willow's Place",
        client: { user: { id: '1409904443125665875' } },
        members: { me },
        channels: { cache: new Map() },
        roles: { cache: new Map() },
        fetchOwner,
    };
}

function spyDeps(saved) {
    const posts = [], phones = [];
    return {
        posts, phones,
        deps: {
            collectNeeds: async () => [{ kind: 'channel', id: '1564366448447455232', feature: 'Stream announcements', perms: ['ViewChannel', 'SendMessages', 'EmbedLinks'] }],
            getDriftState: async () => ({ keys: [] }),
            saveDriftState: async (g, s) => { saved.push([g, s]); },
            getGuardSettings: async () => ({ drift_dm_owner: true }),
            logFeatureEvent: (...a) => { posts.push(a); },
            pushNeedsFixing: (id) => { phones.push(id); },
        },
    };
}

test('checkGuild with notify: false stores the state but never posts in the server or DMs the owner', async () => {
    const saved = [];
    let ownerFetches = 0;
    const dms = [];
    const guild = fakeGuild({ fetchOwner: async () => { ownerFetches++; return { send: async (m) => { dms.push(m); } }; } });
    const { deps, posts, phones } = spyDeps(saved);
    const state = await checkGuild(guild, { notify: false }, deps);
    assert.equal(state.problems.length, 1);
    assert.equal(state.problems[0].key, 'channel:1564366448447455232:missing');
    assert.equal(saved.length, 1, 'the banner state is stored');
    assert.equal(posts.length, 0, 'no server log post');
    assert.equal(phones.length, 0, 'nothing to phones');
    assert.equal(ownerFetches, 0, 'owner not even looked up');
    assert.equal(dms.length, 0, 'no DM');

    // Control: the same new problem with notify on (the daily run) does post and DM, so the spies work.
    const saved2 = [];
    const g2 = fakeGuild({ fetchOwner: async () => { ownerFetches++; return { send: async (m) => { dms.push(m); } }; } });
    const s2 = spyDeps(saved2);
    await checkGuild(g2, { notify: true }, s2.deps);
    assert.equal(s2.posts.length, 1);
    assert.deepEqual(s2.phones, [g2.id], 'and phones, for those who asked for it');
    assert.equal(dms.length, 1);
});

test('recheckGuild runs locally with notify: false where the bot lives, else over the bridge to the mapped bot', async () => {
    const seen = [];
    const guild = { id: G, members: { me: {} } };
    const localBm = { getLocalClientForGuild: () => ({ guilds: { cache: new Map([[G, guild]]) } }) };
    const r = await recheckGuild(G, { botManager: localBm, check: async (g, opts) => { seen.push(opts); return { problems: [] }; } });
    assert.equal(r.via, 'local');
    assert.deepEqual(seen, [{ notify: false }]);

    const rpcs = [];
    const remoteBm = {
        getLocalClientForGuild: () => null,
        getClientForGuild: () => ({ isRemote: true, isDefaultBot: false, botId: '1498486251576098886' }),
        remoteRpc: async (method, args, key) => { rpcs.push([method, args, key]); return { ok: true, state: { problems: [] } }; },
    };
    const r2 = await recheckGuild(G, { botManager: remoteBm });
    assert.equal(r2.via, 'bridge');
    assert.equal(r2.ok, true);
    assert.deepEqual(rpcs, [['permDrift.check', [{ guildId: G, botId: '1498486251576098886' }], '1498486251576098886']]);

    const defaultBm = { ...remoteBm, getClientForGuild: () => ({ isRemote: true, isDefaultBot: true }) };
    rpcs.length = 0;
    await recheckGuild(G, { botManager: defaultBm });
    assert.deepEqual(rpcs[0].slice(1), [[{ guildId: G, botId: null }], 'default']);

    assert.equal((await recheckGuild(G, { botManager: null })).ok, false);
    assert.equal((await recheckGuild('nope', { botManager: localBm })).ok, false);
});

test('the bridge permDrift.check RPC refuses bad ids and servers no bot in this process serves', async () => {
    const bm = { getClient: () => null, getLocalClientForGuild: () => null, getClientForGuild: () => null };
    const rpc = rpcHandlers(bm);
    assert.equal(typeof rpc['permDrift.check'], 'function');
    assert.equal((await rpc['permDrift.check']({ guildId: 'x' })).ok, false);
    assert.equal((await rpc['permDrift.check']({ guildId: G })).ok, false);
    const remoteOnly = { ...bm, getLocalClientForGuild: () => ({ isRemote: true, guilds: { cache: new Map([[G, { members: { me: {} } }]]) } }) };
    assert.equal((await rpcHandlers(remoteOnly)['permDrift.check']({ guildId: G })).ok, false, 'never through a REST-only client');
    assert.match(read('core/bot-bridge/server.js'), /checkGuild\(guild, \{ notify: false \}\)/);
});
