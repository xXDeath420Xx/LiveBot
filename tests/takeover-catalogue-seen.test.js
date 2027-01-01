/**
 * "What was asked for" on Replace other bots, and the plan above it, read the server's own settings before they
 * ask for anything (core/takeover-catalogue.js, core/takeover-manager.js): what is set up is said to be, what the
 * server switched off itself is said to be off, and neither is changed. The database is a table of rows here.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { CATALOGUE } from '../core/takeover-questions.js';
import { CATALOGUE_SETUP, NO_RULE_NOTE, catalogueWork, applyCatalogue } from '../core/takeover-catalogue.js';
import { setUpHere, switchedOffHere } from '../core/takeover-manager.js';
import { evaluate } from '../core/bot-retirement.js';

const real = pool.execute;
after(async () => { pool.execute = real; await pool.end().catch(() => {}); });

/** rows: table -> the rows of this server, or (sql, params) => rows. Everything that is not a SELECT is a write. */
let writes = [];
function db(rows = {}) {
    writes = [];
    pool.execute = async (sql, params = []) => {
        if (!/^\s*SELECT/i.test(sql)) { writes.push(sql); return [{ affectedRows: 1 }]; }
        const table = /FROM `?(\w+)`?/.exec(sql)?.[1];
        const found = rows[table];
        return [typeof found === 'function' ? found(sql, params) : found ?? []];
    };
}
const made = [];
const guild = {
    id: '1', name: 'Test',
    channels: { cache: new Map([['5', { name: 'hello' }], ['6', { name: 'videos' }]]), create: async (o) => { made.push(o.name); return { id: '9', name: o.name }; } },
    roles: { cache: { find: () => null }, create: async (o) => { made.push(o.name); return { id: '8', name: o.name }; } },
};
const wanted = (...keys) => ({ wanted: keys.map((key) => ({ key, name: key })) });
const byKind = (kind) => Object.entries(CATALOGUE_SETUP).filter(([, s]) => s.kind === kind).map(([k]) => k);
const config = (values) => (sql, params) => (values[params[1]] ? [{ config: JSON.stringify(values[params[1]]) }] : []);
const flags = (values) => (sql, params) => (params[1] in values ? [{ v: values[params[1]], enabled: values[params[1]] }] : []);

test('a server with nothing set up is asked for its decisions, and has every standing command', async () => {
    db();
    const work = await catalogueWork(guild, wanted(...CATALOGUE.map((c) => c.key)));
    assert.equal(work.length, 45);
    const by = Object.fromEntries(work.map((w) => [w.key, w]));
    for (const key of byKind('needs-input')) assert.deepEqual([by[key].kind, by[key].done], ['needs-input', false], key);
    for (const key of byKind('standing')) assert.deepEqual([by[key].kind, by[key].done], ['standing', true], key);
    assert.equal(work.every((w) => w.note !== NO_RULE_NOTE), true);
    assert.deepEqual(writes, []);
});

// What each decision looks like once it is made: one row of the feature's own table.
const DECIDED = {
    feat_qotd: { qotd_channels: [{ v: 1 }] },
    feat_achievements: { achievement_config: [{ v: 1 }] },
    feat_music: { music_config: [{ v: 1 }] },
    feat_vcguard: { voice_channel_guards: [{ v: 1 }] },
    feat_socialfeeds: { bluesky_feeds: [{ v: 1 }] },
    feat_twitchsched: { twitch_schedule_sync_config: [{ v: 1 }] },
    feat_gamepatch: { game_patch_watchers: [{ v: 1 }] },
    feat_announce: { scheduled_announcements: [{ v: 1 }] },
    feat_events: { event_schedule_config: [{ v: 1 }] },
    feat_confessions: { confession_config: [{ v: 1 }] },
    feat_pokemon: { pokemon_settings: [{ v: 1 }] },
    feat_bmac: { bmc_announce: [{ v: 1 }] },
    feat_fourthwall: { fourthwall_tracked_shops: [{ v: 1 }] },
    feat_grow: { guild_feature_config: config({ grow: { enabled: 1 } }) },
};

test('every decision that is already made is shown as made, and is not asked for again', async () => {
    assert.deepEqual(Object.keys(DECIDED).sort(), byKind('needs-input').sort(), 'a feature that needs a decision, without its case here');
    for (const [key, rows] of Object.entries(DECIDED)) {
        db(rows);
        const [item] = await catalogueWork(guild, wanted(key));
        assert.deepEqual([item.kind, item.done], ['needs-input', true], key);
        const [r] = await applyCatalogue(guild, wanted(key));
        assert.equal(r.outcome, 'already on', key);
        assert.deepEqual(writes, [], key);

        db();
        const [open] = await applyCatalogue(guild, wanted(key));
        assert.deepEqual([open.outcome, open.detail], ['needs you', CATALOGUE_SETUP[key].note], key);
        assert.deepEqual(writes, [], `${key}: nothing is switched on for the server`);
    }
});

test('the condition is the one the feature runs on, not that a row exists', async () => {
    const asked = [];
    db({ event_schedule_config: (sql) => { asked.push(sql); return []; }, confession_config: (sql) => { asked.push(sql); return []; },
        twitch_schedule_sync_config: (sql) => { asked.push(sql); return []; }, pokemon_settings: (sql) => { asked.push(sql); return []; } });
    await catalogueWork(guild, wanted('feat_events', 'feat_confessions', 'feat_twitchsched', 'feat_pokemon'));
    assert.match(asked[0], /is_enabled = 1 AND channel_id IS NOT NULL/);
    assert.match(asked[1], /enabled = 1 AND COALESCE\(channel_id, ''\) <> ''/);
    assert.match(asked[2], /`is_enabled` = 1/);
    assert.match(asked[3], /`spawn_enabled` = 1/);
});

test('the grow toolkit counts only when this server switched it on itself', async () => {
    for (const [saved, done] of [[null, false], [{ enabled: 0 }, false], [{ reminders: 1 }, false], [{ enabled: 1 }, true], [{ enabled: true }, true]]) {
        db({ guild_feature_config: config(saved ? { grow: saved } : {}) });
        const [item] = await catalogueWork(guild, wanted('feat_grow'));
        assert.equal(item.done, done, JSON.stringify(saved));
    }
    db({ guild_feature_config: () => { throw new Error('gone'); } });
    assert.equal((await catalogueWork(guild, wanted('feat_grow')))[0].done, false, 'unreadable is not "on"');
});

test('a standing feature that the server switched off is said to be off, and stays off', async () => {
    const off = {
        guild_feature_flags: flags({ giveaways: 0, polls: 0, rpg: 0, cah: 0, trivia: 0, soundboard: 0 }),
        economy_config: [{ v: 0 }],
        guild_feature_config: config({ fishing: { enabled: 0 }, selfcare: { enabled: 0 }, arcade: { lfg_enabled: 0 }, colorroles: { afk_enabled: 0 } }),
    };
    const switched = byKind('standing').filter((k) => CATALOGUE_SETUP[k].done);
    assert.equal(switched.length, 11);
    db(off);
    for (const item of await catalogueWork(guild, wanted(...switched))) {
        assert.deepEqual([item.kind, item.done, item.note], ['needs-input', false, CATALOGUE_SETUP[item.key].off], item.key);
        assert.match(item.note, /switched off .* of this server/, item.key);
    }
    for (const r of await applyCatalogue(guild, wanted(...switched))) assert.equal(r.outcome, 'needs you', r.key);
    assert.deepEqual(writes, []);

    // Switched on by hand, or one part of a page switched off while the asked part is on.
    db({ guild_feature_flags: flags({ giveaways: 1 }), economy_config: [{ v: 1 }], guild_feature_config: config({ arcade: { musicquiz_enabled: 0 } }) });
    for (const item of await catalogueWork(guild, wanted('feat_giveaways', 'feat_economy', 'feat_lfg'))) assert.deepEqual([item.kind, item.done], ['standing', true], item.key);
    const [r] = await applyCatalogue(guild, wanted('feat_lfg'));
    assert.deepEqual([r.outcome, r.detail], ['already available', '/arcade lfg create']);
});

test('a switch that cannot be read leaves a standing command as it starts out: available', async () => {
    pool.execute = async () => { throw new Error('no such table'); };
    for (const item of await catalogueWork(guild, wanted('feat_trivia', 'feat_economy', 'feat_fishing'))) assert.deepEqual([item.kind, item.done], ['standing', true], item.key);
    for (const item of await catalogueWork(guild, wanted('feat_qotd', 'feat_vcguard', 'feat_socialfeeds'))) assert.equal(item.done, false, item.key);
});

test('a key without a rule promises nothing', async () => {
    db();
    const [item] = await catalogueWork(guild, wanted('feat_not_made_yet'));
    assert.deepEqual([item.kind, item.done, item.note], ['needs-input', false, NO_RULE_NOTE]);
    const [r] = await applyCatalogue(guild, wanted('feat_not_made_yet'));
    assert.equal(r.outcome, 'needs you');
});

test('tickets that run from a panel are not set up a second time', async () => {
    made.length = 0;
    db({ ticket_panels: [{ v: 1 }] });
    const [r] = await applyCatalogue(guild, wanted('feat_tickets'));
    assert.equal(r.outcome, 'already on');
    assert.deepEqual([made, writes], [[], []]);
    db({ starboard_config: [{ v: 1 }] });
    assert.equal((await catalogueWork(guild, wanted('feat_starboard')))[0].done, true);
});

test('the plan says "set up here already" for what the server has, by any of its ways', async () => {
    db({ welcome_settings: (sql) => (/auto_role_id/.test(sql) ? [] : [{ channel_id: '5' }]) });
    assert.equal(await setUpHere('welcome', guild), 'Set up here already, in #hello.');
    assert.equal(await setUpHere('autorole', guild), null);
    db({ autoroles_config: [{ n: 1 }] });
    assert.equal(await setUpHere('autorole', guild), 'Set up here already.');
    assert.equal(await setUpHere('welcome', guild), null);

    const asked = [];
    db({ youtube_feeds: (sql) => { asked.push(sql); return [{ channel_id: '6' }]; }, rss_feeds: [{ channel_id: '5' }, { channel_id: '6' }] });
    assert.equal(await setUpHere('social_feeds', guild), 'Set up here already, in #videos, #hello.');
    assert.match(asked[0], /SELECT `discord_channel_id` AS channel_id FROM `youtube_feeds` WHERE guild_id = \? AND 1 = 1/);

    db({ subscriptions: (sql) => { asked.push(sql); return []; } });
    assert.equal(await setUpHere('tiktok', guild), null);
    assert.match(asked.at(-1), /paused = 0 AND streamer_id IN \(SELECT streamer_id FROM streamers WHERE platform = 'tiktok'\)/);
    for (const f of ['events', 'shoutouts', 'reminders', 'soundboard', 'lastfm', 'music']) assert.equal(await setUpHere(f, guild), null, f);
});

test('a standing feature that is switched off here is not called "already deployed"', async () => {
    db();
    assert.equal(await switchedOffHere('music', guild), 'It is switched off in this server: switch it on on the Music page.', 'music is off until it is switched on');
    for (const f of ['economy', 'giveaways', 'polls', 'emoji', 'welcome']) assert.equal(await switchedOffHere(f, guild), null, f);
    db({ music_config: [{ enabled: 1 }], economy_config: [{ enabled: 0 }], guild_feature_flags: (sql) => (/'polls'/.test(sql) ? [{ enabled: 0 }] : [{ enabled: 1 }]) });
    assert.deepEqual([await switchedOffHere('music', guild), await switchedOffHere('giveaways', guild)], [null, null]);
    assert.match(await switchedOffHere('economy', guild), /on the Economy page\.$/);
    assert.match(await switchedOffHere('polls', guild), /in the Feature catalog\.$/);
    pool.execute = async () => { throw new Error('no such table'); };
    assert.equal(await switchedOffHere('music', guild), null, 'not readable: nothing is claimed either way');
});

test('the removal check does not tell anybody to set up what is set up here already', async () => {
    const ME = '200000000000000009', BOT = '200000000000000001';
    const g = (username) => ({
        id: '1', name: 'Test', channels: { cache: new Map([['5', { name: 'hello' }]]) },
        members: {
            fetch: async () => ({ user: { username, tag: `${username}#1` }, roles: { highest: { name: 'Bots' } } }),
            me: { id: ME, roles: { highest: { name: 'Us', comparePositionTo: () => 1 } }, permissions: { has: () => true } },
        },
    });
    const parity = async (rows) => {
        db({ guild_scans: [{ id: 7 }], guild_scan_bots: [{ bot_id: BOT, name: 'TTS Bot' }], guild_scan_templates: [{ n: 0 }], ...rows });
        return (await evaluate(g('TTS Bot'), BOT, 7)).gates.find((x) => x.id === 'parity');
    };
    const open = await parity({});
    assert.equal(open.pass, false);
    assert.match(open.detail, /"tts" cannot be checked automatically — set them up yourself, then confirm you have\./);
    const set = await parity({ voice_reader_config: [{ n: 1 }] });
    assert.equal(set.pass, false, 'a person still confirms it');
    assert.match(set.detail, /"tts" cannot be checked automatically — our own settings show them set up here already; look them over, then confirm you have\./);
});
