import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { makeTables, makeProfile } from './fixtures/stream-bot-tables.js';

/*
 * A viewer's own line-up places in /privacy and /privacy/viewer (core/stream-bot/community/lineup-privacy.js, wired in
 * core/stream-bot/privacy.js), on throwaway tables: exported across profiles, deleted through the line-up's own row
 * lock, nobody else's place touched, the panel hook called once per changed profile. Also: the nightly YouTube clean-up
 * (sweepOldYoutube, 30 days), and a streamer's /privacy delete taking the line-up panel's Discord message down before the
 * profile (and with it the panel row) goes.
 */
let T, store, A, B, C;
let panelTable = null;
const DAY = 86_400_000;
const AT = new Date(Date.now() - 3_600_000).toISOString(); // an hour ago: well inside YouTube's 30 days, whenever this runs
const E = (platform, id, extra = {}) => ({ key: `${platform}:${id}`, platform, id: String(id), login: `u${id}`, name: `U${id}`, note: `note ${id}`, sub: false, at: AT, ...extra });

test.before(async () => {
    T = await makeTables(pool, 'q');
    store = T.store;
    A = await makeProfile(store, 'lp-owner-a');
    B = await store.ensureProfile('lp-owner-b', 'Bramble Byte');
    C = await store.ensureProfile('lp-owner-c', 'Nobody Here');
    await store.setSettingsKey(A.id, 'viewerQueue', { v: 2, open: true, playing: [E('twitch', 555001), E('kick', 7)], list: [E('twitch', 123), E('youtube', 'UCabc_def')] });
    await store.setSettingsKey(B.id, 'viewerQueue', { v: 2, open: true, playing: [], list: [E('kick', 7), E('twitch', 555001, { note: 'second' }), E('twitch', 5550019)] });
    await store.setSettingsKey(C.id, 'viewerQueue', { v: 2, open: true, playing: [], list: [E('twitch', 999)] });
});
test.after(async () => {
    if (panelTable) await pool.query(`DROP TABLE IF EXISTS \`${panelTable}\``);
    await T.drop(); await pool.end().catch(() => {});
});

const priv = async (extra = {}) => {
    const { createStreamBotPrivacy } = await import('../core/stream-bot/privacy.js');
    return createStreamBotPrivacy({ store, db: pool, rowLimit: 1000, ...extra });
};

test('export: the viewer sees their places in every profile, with the note and join time, and nobody else\'s', async () => {
    const p = await priv();
    const out = await p.exportForAccounts([{ platform: 'twitch', id: '555001' }]);
    const t = out.tables[`${T.prefix}lineup_places_about_you`];
    assert.equal(t.total, 2);
    const byStreamer = Object.fromEntries(t.rows.map((r) => [r.streamer, r]));
    assert.equal(byStreamer[A.displayName || 'Streamer ' + A.id]?.status, 'playing now');
    assert.equal(byStreamer['Bramble Byte'].status, 'waiting');
    assert.equal(byStreamer['Bramble Byte'].spot, 2);
    assert.equal(byStreamer['Bramble Byte'].note, 'second');
    assert.equal(byStreamer['Bramble Byte'].joined_at, AT);
    assert.ok(!JSON.stringify(out).includes('Nobody Here'));
    assert.ok(!JSON.stringify(t.rows).includes('5550019'), 'an id that only contains theirs is not theirs');
});

test('delete: only their entries go, others keep their order, the hook fires once per changed profile', async () => {
    const changed = [];
    const p = await priv({ onLineupChange: (pid) => changed.push(pid) });
    const out = await p.deleteForAccounts([{ platform: 'twitch', id: '555001' }, { platform: 'kick', id: '7' }]);
    assert.equal(out.deleted[`${T.prefix}lineup_places`], 4);
    const a = await store.getSettingsKey(A.id, 'viewerQueue');
    assert.deepEqual(a.playing, []);
    assert.deepEqual(a.list.map((e) => e.key), ['twitch:123', 'youtube:UCabc_def']);
    const b = await store.getSettingsKey(B.id, 'viewerQueue');
    assert.deepEqual(b.list.map((e) => e.key), ['twitch:5550019']);
    assert.equal(b.open, true);
    assert.deepEqual((await store.getSettingsKey(C.id, 'viewerQueue')).list.map((e) => e.key), ['twitch:999']);
    assert.deepEqual(changed.sort(), [A.id, B.id].sort());
    const again = await p.deleteForAccounts([{ platform: 'twitch', id: '555001' }]);
    assert.deepEqual(again.deleted, {});
    assert.equal(changed.length, 2, 'nothing left, no more panel refreshes');
});

test('delete: goes through the row lock, so a concurrent join is not lost', async () => {
    const p = await priv();
    await store.setSettingsKey(C.id, 'viewerQueue', { v: 2, open: true, playing: [], list: [E('youtube', 'UCzzz')] });
    const joins = Array.from({ length: 10 }, (_, i) => store.updateSettingsKey(C.id, 'viewerQueue', (cur) => ({ value: { ...cur, list: [...cur.list, E('twitch', 800 + i)] }, result: null })));
    const del = p.deleteForAccounts([{ platform: 'youtube', id: 'UCzzz' }]);
    await Promise.all([...joins, del]);
    const keys = (await store.getSettingsKey(C.id, 'viewerQueue')).list.map((e) => e.key);
    assert.equal(keys.length, 10);
    assert.ok(!keys.includes('youtube:UCzzz'));
});

test('a viewer with no places: empty export and delete', async () => {
    const p = await priv();
    const out = await p.exportForAccounts([{ platform: 'twitch', id: '424242' }]);
    assert.equal(out.tables[`${T.prefix}lineup_places_about_you`], undefined);
    assert.deepEqual((await p.deleteForAccounts([{ platform: 'twitch', id: '424242' }])).deleted, {});
});

test('sweepOldYoutube: YouTube places older than 30 days go from line-ups nobody touched; the rest stay; a second run finds nothing', async () => {
    const { sweepOldYoutube } = await import('../core/stream-bot/community/lineup-privacy.js');
    const old = new Date(Date.now() - 31 * DAY).toISOString();
    const D = await store.ensureProfile('lp-owner-d', 'Old Line');
    await store.setSettingsKey(D.id, 'viewerQueue', { v: 2, open: true, playing: [E('youtube', 'UCold1', { at: old })],
        list: [E('twitch', 1, { at: old }), E('youtube', 'UCold2', { at: old }), E('youtube', 'UCnew', { at: AT }), E('kick', 2)] });
    const changed = [];
    const r = await sweepOldYoutube({ db: pool, store, onLineupChange: (pid) => changed.push(pid) });
    assert.ok(r.removed >= 2 && r.profiles >= 1, JSON.stringify(r));
    const d = await store.getSettingsKey(D.id, 'viewerQueue');
    assert.deepEqual(d.playing, []);
    assert.deepEqual(d.list.map((e) => e.key), ['twitch:1', 'youtube:UCnew', 'kick:2'], 'only YouTube entries past 30 days go; a 31-day-old Twitch entry stays');
    assert.ok(changed.includes(D.id));
    assert.deepEqual(await sweepOldYoutube({ db: pool, store }), { profiles: 0, removed: 0 });
    // A later clock: the fresh YouTube entry goes too, once its 30 days are up.
    const later = await sweepOldYoutube({ db: pool, store, now: () => Date.now() + 31 * DAY });
    assert.ok(later.removed >= 1);
    assert.ok(!(await store.getSettingsKey(D.id, 'viewerQueue')).list.some((e) => e.platform === 'youtube'));
});

test('streamer /privacy delete: the line-up panel message is deleted in Discord before the profile (and its panel row) goes', async () => {
    const m = await import('../migrations/530_stream_bot_lineup_panels.js');
    const { createPanelStore } = await import('../core/stream-bot/community/lineup-panel.js');
    panelTable = `${T.prefix}lineup_panels`;
    for (const sql of m.lineupPanelDdl(T.prefix)) await pool.query(sql);
    const owner = 'lp-owner-panel';
    const P = await store.ensureProfile(owner, 'Panel Owner');
    const panels = createPanelStore({ db: pool, prefix: T.prefix });
    await panels.upsert(P.id, { guildId: '111111111111111111', channelId: '222222222222222222', messageId: '333333333333333333', botUserId: '444444444444444444', status: 'ok' });
    const deletes = [];
    const fakeBot = {
        user: { id: '444444444444444444' },
        guilds: { cache: new Map([['111111111111111111', { id: '111111111111111111', channels: {   // looked up in its own server
            fetch: async (id) => ({
                id,
                messages: { delete: async (mid) => { deletes.push({ channelId: id, messageId: mid, profileStillThere: !!(await store.getProfile(P.id)), rowStillThere: !!(await panels.get(P.id)) }); } },
            }),
        } }]]) },
    };
    const panelClients = { byBotUserId: (id) => (id === '444444444444444444' ? fakeBot : null), forGuild: () => null };
    const p = await priv({ panelClients });
    const out = await p.deleteFor(owner);
    assert.deepEqual(deletes, [{ channelId: '222222222222222222', messageId: '333333333333333333', profileStillThere: true, rowStillThere: true }]);
    assert.equal(out.deleted[`${T.prefix}lineup_panels`], 1);
    assert.equal(await panels.get(P.id), null);
    assert.ok(!(await store.getProfile(P.id)), 'the profile is gone');

    // The bot is gone or Discord refuses: the delete still finishes (best effort), and the row still goes.
    const Q = await store.ensureProfile('lp-owner-panel2', 'Panel Owner 2');
    await panels.upsert(Q.id, { guildId: '111111111111111111', channelId: '222222222222222222', messageId: '555555555555555555', botUserId: '444444444444444444', status: 'ok' });
    const failing = { byBotUserId: () => ({ guilds: { cache: new Map([['111111111111111111', { channels: { fetch: async () => { throw Object.assign(new Error('Missing Access'), { code: 50001 }); } } }]]) } }), forGuild: () => null };
    const out2 = await (await priv({ panelClients: failing })).deleteFor('lp-owner-panel2');
    assert.equal(out2.deleted[`${T.prefix}lineup_panels`], 1);
    assert.ok(!(await store.getProfile(Q.id)));
});
