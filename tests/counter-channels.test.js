import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { world, G, ROOM, ANA, TICKER } from './fixtures/log-world.js';
import pool from '../utils/db.js';
import configCache from '../utils/configCache.js';
import { _reset } from '../utils/audit-log-correlator.js';
import { onlyCounterChanged } from '../core/counter-channels.js';
import { logChannelUpdate } from '../core/log-manager.js';
import { main, isCounterRow, MIN_RENAMES } from '../scripts/clean-counter-logs.mjs';

/*
 * 83 of every 100 channel changes in the Action log were counter channels: a bot that renames a channel every few minutes
 * to show the time or the number of members. They are left out unless a server asks for them. What a person renames is
 * always logged, and so is anything else a bot changes.
 */

test('a counter: only numbers, times and on/off signs differ', () => {
    for (const [a, b] of [
        ['Time UTC: 5:36pm', 'Time UTC: 5:46pm'], ['Time UTC: 9:56am', 'Time UTC: 10:06am'], ['Time UTC: 11:56am', 'Time UTC: 12:06pm'],
        ['Members: 999', 'Members: 1,000'], ['Members: 1.2k', 'Members: 980'], ['All Members: 67', 'All Members: 68'], ['Total Followers: 2.28K', 'Total Followers: 2.29K'],
        ['🟢12⛔2🌙4', '🟢13⛔2🌙4'], ['🟢 Game server', '🔴 Game server'], ['🔓 Lobby', '🔒 Lobby'], ['BTC 📈 64,000', 'BTC 📉 63,900'],
        ['📅 Tuesday, Jun 30th', '📅 Wednesday, Jul 1st'], ['🕐 | 9:30am', '🕑 | 10:35am'], ['members-1204', 'members-1205'], ['Online: 1️⃣2️⃣', 'Online: 9️⃣'], ['Change: +5', 'Change: -3'],
        ['room 1', 'room 2'],
    ]) assert.ok(onlyCounterChanged(a, b), `${a} > ${b}`);
});

test('no counter: words, letters, decoration, fonts and capitals', () => {
    for (const [a, b] of [
        ['general', 'chat'], ['Lounge', '💬 Lounge'], ['Members: 5', 'People: 5'], ['Movie night 5pm', 'Game night 5pm'], ['log-channels', '𝗹𝗼𝗴-𝗰𝗵𝗮𝗻𝗻𝗲𝗹𝘀'],
        ['Division 1', 'division 1'], ['𝟒𝟐𝟎 lounge', '420 lounge'], ['(open) Office', '(busy) Office'], ['Sunday school', 'Summer school'], ['room', 'room 2'],
        ['Members: 5', 'Members: 5'], ['', 'Members: 5'], [null, 'x'],
    ]) assert.ok(!onlyCounterChanged(a, b), `${a} > ${b}`);
});

async function rename(from, to, by, { config = {}, extra = {} } = {}) {
    _reset();
    configCache.invalidateGuild?.(G);
    configCache.invalidate('logging_ignores', G);
    const w = world({ config });
    if (by) w.entry({ action_type: 11, target_id: ROOM, user_id: by, changes: [{ key: 'name', old_value: from, new_value: to }] });
    await logChannelUpdate(w.channel(ROOM, from), w.channel(ROOM, to, extra));
    return { cards: w.said.length, rows: w.rows.length };
}

test('a bot that turns a counter leaves neither a card nor a row', async () => {
    assert.deepEqual(await rename('Members: 47', 'Members: 48', TICKER), { cards: 0, rows: 0 });
});

test('the same rename by a person is logged, and so is every other rename by a bot', async () => {
    assert.deepEqual(await rename('room 1', 'room 2', ANA), { cards: 1, rows: 1 });
    assert.deepEqual(await rename('Members: 47', 'Now live', TICKER), { cards: 1, rows: 1 });
    assert.deepEqual(await rename('Members: 47', 'Members: 48', TICKER, { extra: { topic: 'New topic' } }), { cards: 1, rows: 1 }, 'another change with it');
});

test('a server that asks for counter channels gets them', async () => {
    assert.deepEqual(await rename('Members: 47', 'Members: 48', TICKER, { config: { log_counter_channels: 1 } }), { cards: 1, rows: 1 });
    assert.deepEqual(await rename('Members: 47', 'Members: 48', TICKER, { config: { log_counter_channels: 0 } }), { cards: 0, rows: 0 });
});

test('the switch on the Logging page is read and saved with the ignore lists; an older open page does not change it', async () => {
    const { default: router } = await import('../dashboard/routes/api/features/logging.js');
    const row = { ignored_channels: null, ignored_roles: null, ignore_bots: 0, log_counter_channels: 0 };
    pool.execute = async (sql, params) => {
        if (/^\s*SELECT/.test(sql)) return [[row]];
        if (/log_counter_channels = \?/.test(sql)) row.log_counter_channels = params[0];
        return [{ affectedRows: 1 }];
    };
    const before = global.botManager;
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, { id: G, channels: { cache: new Map() }, roles: { cache: new Map() } }]]) } }) };
    const app = express();
    app.use(express.json());
    app.use('/api/guilds/:guildId/logging', (req, res, next) => { req.params = { guildId: req.originalUrl.split('/')[3] }; next(); }, router);
    const server = app.listen(0, '127.0.0.1');
    try {
        await new Promise((resolve) => server.once('listening', resolve));
        const url = `http://127.0.0.1:${server.address().port}/api/guilds/${G}/logging/ignores`;
        const put = async (body) => (await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ channels: [], roles: [], ignoreBots: false, ...body }) })).json();
        assert.equal((await (await fetch(url)).json()).counterChannels, false, 'off');
        assert.equal((await put({ counterChannels: true })).counterChannels, true);
        assert.equal(row.log_counter_channels, 1);
        await put({});
        assert.equal(row.log_counter_channels, 1);
        await put({ counterChannels: false });
        assert.equal(row.log_counter_channels, 0);
    } finally {
        server.close(); server.closeAllConnections?.();
        global.botManager = before;
    }
});

test('the Logging page shows the switch and saves it', async () => {
    const { openPage } = await import('./fixtures/page-script.js');
    const url = `/api/guilds/${G}/logging/ignores`;
    const p = await openPage({
        view: 'partials/manage/logging', inline: true, only: 'cfk-lg-counters',
        locals: { guild: { id: G, name: 'Test' }, channels: [{ id: ROOM, name: 'room', type: 0 }], auditLogs: [], channelSettingsMap: new Map(), settings: { log_channel_id: ROOM, enabled_logs: '[]', log_categories: '{}', action_color_rows: {} } },
        routes: { [`GET ${url}`]: { channels: [], roles: [], ignoreBots: false, counterChannels: true }, [`PUT ${url}`]: (_url, init) => JSON.parse(init.body) },
    });
    const box = p.$('#cfk-lg-counters');
    assert.equal(box.checked, true, 'as the server chose');
    box.checked = false;
    await p.click(p.$('#lg-ign-save'));
    assert.equal(p.fetched.at(-1).body.counterChannels, false);
    assert.equal(p.text('#lg-ign-status'), 'Saved');
    assert.equal(p.text('label[for="cfk-lg-counters"]'), 'Also log counter channels');
});

// ── the script for the rows from before ───────────────────────────────────────────────

/** A small audit_logs: answers what the script asks of it. */
function table(rows, { wants = [] } = {}) {
    const list = rows.map((r, i) => ({
        id: i + 1, guild_id: G, event_type: 'CHANNEL_UPDATE', user_id: null, target_id: r.channel, moderator_id: r.by || null, channel_id: r.channel, action: 'Channel updated', reason: null,
        old_value: JSON.stringify({ name: r.from }), new_value: JSON.stringify({ name: r.to }), metadata: JSON.stringify({ changes: r.changes || [`**Name:** ${r.from} → ${r.to}`], ...(r.bot ? { by: { bot: true } } : {}) }),
        timestamp: '2026-12-01 10:00:00',
    }));
    return {
        list,
        async query(sql, params) {
            if (/log_counter_channels/.test(sql)) return [wants.map((guild_id) => ({ guild_id }))];
            if (/^DELETE/.test(sql)) { const gone = new Set(params[0]); const n = list.filter((r) => gone.has(r.id)).length; list.splice(0, list.length, ...list.filter((r) => !gone.has(r.id))); return [{ affectedRows: n }]; }
            if (/^INSERT IGNORE/.test(sql)) { for (const v of params[0]) list.push({ id: Number(v[0]), guild_id: v[1], target_id: v[4], old_value: v[9], new_value: v[10], metadata: v[11], timestamp: v[12] }); return [{ affectedRows: params[0].length }]; }
            if (/id IN/.test(sql)) return [list.filter((r) => params[0].includes(r.id))];
            return [list.filter((r) => r.id > params[0])];
        },
    };
}
const COUNTER = '300000000000000011', TWICE = '300000000000000012', PERSON = '300000000000000013';
const sample = () => [
    ...[1, 2, 3, 4].map((n) => ({ channel: COUNTER, from: `Members: ${n}`, to: `Members: ${n + 1}` })),
    { channel: COUNTER, from: 'Members: 5', to: 'Off duty' },
    { channel: TWICE, from: 'room 1', to: 'room 2' }, { channel: TWICE, from: 'room 2', to: 'room 3' },
    ...[1, 2, 3].map((n) => ({ channel: PERSON, from: `floor ${n}`, to: `floor ${n + 1}`, by: ANA })),
    { channel: COUNTER, from: 'Members: 5', to: 'Members: 6', by: TICKER, bot: true },
    { channel: COUNTER, from: 'Members: 6', to: 'Members: 7', changes: ['**Name:** x', '**Topic:** y'] },
];

test('the clean-up: a dry run changes nothing', async () => {
    const db = table(sample());
    const said = [];
    await main(db, [], { say: (t) => said.push(t), pauseMs: 0 });
    assert.equal(db.list.length, 12);
    assert.match(said[0], /12 channel changes in the log, 7 of them/);
    assert.match(said[1], /5 of these are in 1 counter channels of 1 servers/);
    assert.ok(said.some((t) => t.includes(COUNTER) && t.endsWith(' 5')) && !said.some((t) => t.includes(TWICE)));
});

test('the clean-up: saved first, then removed; a second run finds nothing; the file puts everything back', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'counter-'));
    try {
        const db = table(sample());
        const before = structuredClone(db.list);
        const file = path.join(dir, 'rows.ndjson.gz');
        await main(db, ['--apply', '--out', file], { say: () => {}, pauseMs: 0 });
        assert.equal(db.list.length, 7);
        assert.ok(db.list.every((r) => r.target_id !== COUNTER || /Off duty|Topic/.test(r.new_value + r.metadata)), 'other changes of the same channel stay');
        assert.equal(db.list.filter((r) => r.target_id === PERSON).length, 3, 'what a person did stays');
        await assert.rejects(main(table(sample()), ['--apply', '--out', file], { say: () => {}, pauseMs: 0 }), /EEXIST/, 'a file is never written over');
        const said = [];
        await main(db, ['--apply'], { say: (t) => said.push(t), root: dir, pauseMs: 0 });
        assert.equal(said.at(-1), 'nothing to remove');
        await main(db, ['--restore', file], { say: () => {}, pauseMs: 0 });
        const key = (r) => [Number(r.id), r.old_value, r.new_value, r.metadata, r.timestamp];
        assert.deepEqual(db.list.map(key).sort((a, b) => a[0] - b[0]), before.map(key));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the clean-up leaves the rows of a server that wants them, and removes nothing it could not save', async () => {
    const db = table(sample(), { wants: [G] });
    await main(db, ['--apply'], { say: () => {}, root: os.tmpdir(), pauseMs: 0 });
    assert.equal(db.list.length, 12);
    const lossy = table(sample());
    const real = lossy.query;
    lossy.query = async (sql, params) => { const r = await real(sql, params); return /id IN/.test(sql) && /^SELECT/.test(sql) ? [r[0].slice(1)] : r; };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'counter-'));
    try {
        await assert.rejects(main(lossy, ['--apply'], { say: () => {}, root: dir, pauseMs: 0 }), /only 4 of 5 rows .* nothing removed/);
        assert.equal(lossy.list.length, 12);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    assert.equal(MIN_RENAMES, 3);
    assert.equal(isCounterRow({ metadata: 'broken', old_value: null, new_value: null }), false);
});
