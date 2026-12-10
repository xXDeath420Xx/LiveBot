/*
 * Migration 531 (cannabis & grow off by default, dashboard opt-in): the one-time grandfathering plan.
 * planGrandfather is pure; these tests need no database. Fixture ids and values are production's (read 2026-12-09).
 * The SQL that collects and writes is tested on the throwaway MariaDB in migration-531-smoke-grandfather-db.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// Imported inside each test: a missing module or export must fail, not pass, under --test-force-exit.
const mig = () => import('../migrations/531_smoke_opt_in_grandfather.js');

// The inputs the pinned tests do not pass themselves (spread last, so they must not repeat a key a test passes).
const EMPTY = { cannabisActive: [], scopedRows: [], customGuilds: [], holidayRows: [] };
const NONE = { growActive: [], featureRows: [], chatChannels: [], activeChatChannelIds: [] };

// Production, 2026-12-09.
const CANNABIS_14 = ['1099732505243959407', '1216126780767731722', '1342779579168981065', '1396733259357880340',
    '1404239197987930114', '1478609472732790857', '1485188364318539837', '1529358422368190585', '538201414367707137',
    '701199171927015444', '800157336458231848', '814321716872347648', '944243407075831838', '985116833193553930'];
// + Garuda Team: no activity, but /cannabis and /cheers set up in guild_command_restrictions (allowed = 1); ruling 2026-12-10.
const GARUDA = '729650115844898817';
const CANNABIS_15 = [...CANNABIS_14, GARUDA];
const GROW_ROWS = [
    { guild_id: '1403403344373874869', feature_key: 'grow', config: '{"enabled":1,"require_age_gate":0,"age_role_id":null,"allowed_channels":"[\\"1516339023373795358\\"]","journal_channel_id":"1516339023373795358","competition_channel_id":null,"reminder_dm":1,"public_journals_default":0}' },
    { guild_id: '1469931133981687873', feature_key: 'grow', config: '{"enabled":1,"allowed_channels":"[]","require_age_gate":0,"age_role_id":null}' },
    { guild_id: '1529507432605421598', feature_key: 'grow', config: '{"enabled":0,"require_age_gate":0,"age_role_id":null,"allowed_channels":"[]","journal_channel_id":null,"competition_channel_id":null,"reminder_dm":0,"public_journals_default":0}' },
];
const SCOPED_ROWS = [
    { guild_id: '1260412009644691558', enabled: 1 }, { guild_id: '1342779579168981065', enabled: 1 },
    { guild_id: '1396733259357880340', enabled: 1 }, { guild_id: '1478609472732790857', enabled: 1 },
    { guild_id: '944243407075831838', enabled: 1 },
];
// guild_bot_mapping, the servers that matter here (custom bots).
const CUSTOM = [GARUDA, '1099732505243959407', '1216126780767731722', '1404239197987930114', '1469931133981687873',
    '1485188364318539837', '1529358422368190585', '538201414367707137', '701199171927015444', '800157336458231848',
    '814321716872347648', '985116833193553930', '1218757190559596585', '1260412009644691558'];
const CHAT = [
    { id: 1, features_enabled: '{"tokes": true, "spark": true, "sessions": true, "trivia": false, "shoutout": false, "commands": true}' },
    { id: 2, features_enabled: '{"tokes": true, "spark": true, "sessions": true, "trivia": false, "shoutout": false, "emote_filter": false, "commands": true}' },
    ...[5, 6, 7, 8, 9, 10, 11, 12].map((id) => ({ id, features_enabled: null })),
];
const PROD = {
    cannabisActive: CANNABIS_15, growActive: [], featureRows: GROW_ROWS, scopedRows: SCOPED_ROWS, customGuilds: CUSTOM,
    holidayRows: [], chatChannels: CHAT, activeChatChannelIds: [1, 2],
};

const parse = (v) => (v == null ? null : typeof v === 'string' ? JSON.parse(v) : v);

/** Apply a plan to the inputs the way up() writes it, so a second plan can be made from "the written state". */
function written(input, plan) {
    const out = structuredClone(input);
    for (const [feature, ids] of [['cannabis', plan.cannabisOn], ['grow', plan.growOn]]) {
        for (const gid of ids) {
            const row = out.featureRows.find((r) => r.guild_id === gid && r.feature_key === feature);
            if (row) row.config = JSON.stringify({ ...parse(row.config), enabled: 1 });
            else out.featureRows.push({ guild_id: gid, feature_key: feature, config: '{"enabled":1}' });
        }
    }
    for (const gid of plan.scopedInserts) out.scopedRows.push({ guild_id: gid, enabled: 1 });
    for (const gid of plan.holidayInserts) out.holidayRows.push({ guild_id: gid, slug: 'fourtwenty', enabled: 1 });
    for (const s of plan.chatSwitches) {
        const ch = out.chatChannels.find((c) => c.id === s.id);
        const f = parse(ch.features_enabled) || {};
        for (const k of s.keys) f[k] = true;
        ch.features_enabled = JSON.stringify(f);
    }
    return out;
}

test('never overrides an explicit choice', async () => {
    const { planGrandfather } = await mig();
    const p = planGrandfather({ growActive: ['1529507432605421598'], featureRows: [{ guild_id: '1529507432605421598', feature_key: 'grow', config: '{"enabled":0}' }], chatChannels: [{ id: 1, features_enabled: '{"commands":true,"tokes":true,"spark":true,"sessions":true,"trivia":false}' }], activeChatChannelIds: [1], ...EMPTY });
    assert.deepEqual(p.growOn, []); assert.deepEqual(p.chatSwitches, [{ id: 1, keys: ['strains'] }]);
});

test('never overrides an explicit choice: every stored shape of "off", in every category', async () => {
    const { planGrandfather } = await mig();
    const p = planGrandfather({
        ...NONE, ...EMPTY,
        cannabisActive: ['a', 'b', 'c', 'd'],
        growActive: ['a'],
        featureRows: [
            { guild_id: 'a', feature_key: 'cannabis', config: '{"enabled":0}' },
            { guild_id: 'b', feature_key: 'cannabis', config: { enabled: false } },
            { guild_id: 'c', feature_key: 'cannabis', config: '{"enabled":"0"}' },
            { guild_id: 'a', feature_key: 'grow', config: '{"enabled":"false","journal_channel_id":"9"}' },
            // no enabled key / null: no choice made, so it is switched on (other settings kept by the write)
            { guild_id: 'd', feature_key: 'cannabis', config: '{"enabled":null,"require_age_gate":1}' },
        ],
        scopedRows: [{ guild_id: 'd', enabled: 0 }],            // the bot owner turned the server's row off
        holidayRows: [{ guild_id: 'd', slug: 'fourtwenty', enabled: 0 }], // 4/20 switched off by the server
        chatChannels: [{ id: 7, features_enabled: '{"commands":true,"tokes":false,"spark":true,"strains":false}' }],
        activeChatChannelIds: [7],
    });
    assert.deepEqual(p.cannabisOn, ['d']);
    assert.deepEqual(p.growOn, []);
    assert.deepEqual(p.scopedInserts, []);
    assert.deepEqual(p.holidayInserts, []);
    assert.deepEqual(p.chatSwitches, [{ id: 7, keys: ['sessions', 'trivia'] }]);
    const kept = p.skipped.map((s) => `${s.what}:${s.id}`).sort();
    assert.deepEqual(kept, ['cannabis:a', 'cannabis:b', 'cannabis:c', 'grow:a', 'holiday:d', 'scoped:d']);
});

test('cannabis-active servers get cannabis, not grow', async () => {
    const { planGrandfather } = await mig();
    const p = planGrandfather({ ...PROD, featureRows: [] });
    assert.equal(p.cannabisOn.length, 15);
    assert.deepEqual([...p.cannabisOn].sort(), [...CANNABIS_15].sort());
    assert.deepEqual(p.growOn, []);
});

test('grow activity switches grow on where no choice is stored; only grow', async () => {
    const { planGrandfather } = await mig();
    const p = planGrandfather({ ...NONE, ...EMPTY, growActive: ['g1', 'g1'] });
    assert.deepEqual(p.growOn, ['g1']);
    assert.deepEqual(p.cannabisOn, []);
    assert.deepEqual(p.holidayInserts, [], '4/20 follows cannabis, not grow');
    assert.deepEqual(p.scopedInserts, ['g1'], 'grow on, main bot, no row: /grow needs one');
});

test('main-bot server without a row gets one; custom-bot or existing rows do not', async () => {
    const { planGrandfather } = await mig();
    const p = planGrandfather(PROD);
    // 1403403344373874869: grow already on, main bot, no row (plan Decision 3). 1469931133981687873: grow on, custom bot.
    // The 15 cannabis servers: a custom bot or a NULL row already.
    assert.deepEqual(p.scopedInserts, ['1403403344373874869']);

    const q = planGrandfather({ ...NONE, ...EMPTY, cannabisActive: ['m1', 'm2', 'm3', 'c1'],
        scopedRows: [{ guild_id: 'm2', enabled: 1 }, { guild_id: 'm3', enabled: 0 }], customGuilds: ['c1'] });
    assert.deepEqual(q.scopedInserts, ['m1']);
    assert.deepEqual(q.skipped.filter((s) => s.what === 'scoped').map((s) => s.id), ['m3']);
});

test('4/20 kept for cannabis servers only', async () => {
    const { planGrandfather } = await mig();
    const p = planGrandfather(PROD);
    assert.deepEqual([...p.holidayInserts].sort(), [...CANNABIS_15].sort());
    assert.ok(!p.holidayInserts.includes('1403403344373874869'), 'grow is not cannabis');

    const q = planGrandfather({ ...NONE, ...EMPTY,
        cannabisActive: ['k1', 'k2'],
        featureRows: [{ guild_id: 'k3', feature_key: 'cannabis', config: '{"enabled":1}' }], // already on: kept too
        holidayRows: [{ guild_id: 'k2', slug: 'fourtwenty', enabled: 1 }] });
    assert.deepEqual(q.holidayInserts, ['k1', 'k3']);
});

test('second run plans nothing', async () => {
    const { planGrandfather } = await mig();
    const inputs = [PROD, {
        ...NONE, ...EMPTY, cannabisActive: ['k1', 'k2'], growActive: ['g1'],
        featureRows: [{ guild_id: 'k2', feature_key: 'cannabis', config: '{"require_age_gate":1}' }],
        chatChannels: [{ id: 3, features_enabled: '{"commands":true}' }], activeChatChannelIds: [3],
    }];
    for (const input of inputs) {
        const first = planGrandfather(input);
        const again = planGrandfather(written(input, first));
        for (const k of ['cannabisOn', 'growOn', 'scopedInserts', 'holidayInserts', 'chatSwitches']) {
            assert.deepEqual(again[k], [], `${k} after the first run`);
        }
    }
});

test('inactive chat channels untouched', async () => {
    const { planGrandfather } = await mig();
    const p = planGrandfather({ ...NONE, ...EMPTY, chatChannels: [{ id: 5, features_enabled: null }], activeChatChannelIds: [] });
    assert.deepEqual(p.chatSwitches, []);
});

test('chat: channels whose chat commands were off never had smoke games (new Twitch rows included)', async () => {
    const { planGrandfather } = await mig();
    const p = planGrandfather({ ...NONE, ...EMPTY,
        chatChannels: [
            { id: 20, features_enabled: '{"emote_filter": false}' },          // provisioned by the stream bot
            { id: 21, features_enabled: null },
            { id: 22, features_enabled: '{"commands": false, "tokes": true}' },
            { id: 23, features_enabled: '{"commands": true}' },
        ],
        activeChatChannelIds: [20, 21, 22, 23, 99] }); // 99: logged activity, channel no longer exists
    assert.deepEqual(p.chatSwitches, [{ id: 23, keys: ['tokes', 'spark', 'sessions', 'strains', 'trivia'] }]);
});

test('chat: a null game value counts as unset; odd values are left alone and reported', async () => {
    const { planGrandfather } = await mig();
    const p = planGrandfather({ ...NONE, ...EMPTY,
        chatChannels: [
            { id: 30, features_enabled: { commands: true, tokes: null, spark: 1, sessions: true, strains: true, trivia: true } },
            { id: 31, features_enabled: '[1,2]' },
        ],
        activeChatChannelIds: [30, 31] });
    assert.deepEqual(p.chatSwitches, [{ id: 30, keys: ['tokes'] }]);
    assert.deepEqual(p.skipped.filter((s) => s.what === 'chat').map((s) => s.id).sort(), [30, 31]);
});

test('production 2026-12-09: the expected plan', async () => {
    const { planGrandfather } = await mig();
    const p = planGrandfather(PROD);
    assert.deepEqual([...p.cannabisOn].sort(), [...CANNABIS_15].sort());
    assert.deepEqual(p.growOn, []);
    assert.deepEqual(p.scopedInserts, ['1403403344373874869']);
    assert.equal(p.holidayInserts.length, 15);
    assert.deepEqual(p.chatSwitches, [{ id: 1, keys: ['strains'] }, { id: 2, keys: ['strains'] }]);
    assert.deepEqual(p.skipped, [], 'nothing explicit stands in the way today (1529507432605421598 grow off has no grow activity)');
});

test('lists are hard-coded and match the brief', async () => {
    const m = await mig();
    assert.deepEqual(m.CANNABIS_ACTIVITY_TABLES, ['daily_joints', 'joint_claims', 'tokes', 'smoke_circles', 'toke_sessions', 'toke_user_stats', 'toke_user_achievements', 'fourtwenty_panels']);
    assert.deepEqual(m.GROW_ACTIVITY_TABLES, ['grow_journals', 'grow_reminders', 'grow_timers', 'grow_competitions', 'grow_harvest_stats']);
    assert.deepEqual(m.SMOKE_GAME_KEYS, ['tokes', 'spark', 'sessions', 'strains', 'trivia']);
    assert.ok(!m.CANNABIS_COMMANDS.includes('join'), "'join' is left out (!join shadowing in 1218757190559596585)");
    assert.ok(m.CANNABIS_COMMANDS.includes('puff') && m.CANNABIS_COMMANDS.includes('dailyjoint'));
    assert.equal(typeof m.down, 'function');
});

test('applyPlan writes nothing to a table that does not exist (the same check collect() makes)', async () => {
    const { applyPlan } = await mig();
    const fakeDb = (missing) => {
        const writes = [];
        return { writes, query: async (sql, params) => {
            if (/information_schema\.TABLES/.test(sql)) return [missing.includes(params[0]) ? [] : [{ 1: 1 }]];
            writes.push(sql.replace(/\s+/g, ' ').trim());
            return [{ affectedRows: 1 }];
        } };
    };
    const plan = { cannabisOn: ['k1'], growOn: ['g1'], scopedInserts: ['k1'], holidayInserts: ['k1'],
        chatSwitches: [{ id: 1, keys: ['strains'] }], skipped: [] };
    const all = ['guild_feature_config', 'guild_scoped_commands', 'holiday_countdowns', 'tokes_channels'];
    const none = fakeDb(all);
    assert.deepEqual(await applyPlan(none, plan), { cannabis: 0, grow: 0, scoped: 0, holiday: 0, chatKeys: 0 });
    assert.deepEqual(none.writes, []);
    const noHoliday = fakeDb(['holiday_countdowns', 'tokes_channels']);
    const n = await applyPlan(noHoliday, plan);
    assert.deepEqual(n, { cannabis: 1, grow: 1, scoped: 1, holiday: 0, chatKeys: 0 });
    assert.ok(!noHoliday.writes.some((w) => /holiday_countdowns\b/.test(w) || /tokes_channels/.test(w)), noHoliday.writes.join(' | '));
});
