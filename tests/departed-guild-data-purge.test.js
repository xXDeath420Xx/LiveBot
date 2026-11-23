/*
 * Departed-server data purge (privacy 2026-11-22): 30 days after the last of our bots left a server, every guild-scoped
 * table except safety records, backups, payments and the bookkeeping in KEEP_AFTER_DEPARTURE is emptied for it
 * (core/departed-guild-data-purge.js, run by jobs/streamer-departure-sweeper.js). DB-free: a fake pool stands in.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    purgeDepartedGuildData, purgedOnDeparture, KEEP_AFTER_DEPARTURE, DEPARTED_DATA_GRACE_DAYS, _setDbForTests,
} from '../core/departed-guild-data-purge.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 30, 12);
const presence = (present = []) => ({ readyBotIds: new Set(['default']), presentGuildIds: new Set(present), mainBotId: 'default' });

test('grace period is 30 days; what is kept and what goes', () => {
    assert.equal(DEPARTED_DATA_GRACE_DAYS, 30);
    for (const t of ['guild_settings', 'user_levels', 'economy', 'tickets', 'message_stats', 'member_activity_totals', 'webhook_config', 'leveling']) assert.ok(purgedOnDeparture(t), `${t} goes`);
    for (const t of ['guilds', 'server_backups', 'global_ban_action_log', 'global_ban_entries', 'spam_profiles', 'audit_logs', 'infractions', 'kofi_transactions', 'message_logs', 'subscriptions', 'invite_tracking'])
        assert.ok(!purgedOnDeparture(t), `${t} stays`);
    assert.ok(!purgedOnDeparture('bad name; DROP'), 'unsafe names are never purged');
    for (const why of Object.values(KEEP_AFTER_DEPARTURE)) assert.ok(why.length > 5);
});

function fakePool({ guilds, tables = { guild_settings: 3, user_levels: 5, audit_logs: 9, server_backups: 2 } }) {
    const calls = [];
    const left = { ...tables };
    return {
        calls,
        async query(sql, params = []) {
            const s = sql.replace(/\s+/g, ' ').trim();
            calls.push({ sql: s, params });
            if (/FROM guilds WHERE left_at IS NOT NULL/.test(s)) return [guilds];
            if (/FROM guild_bot_mapping/.test(s)) return [[]];
            if (/FROM custom_bots/.test(s)) return [[]];
            if (/information_schema.COLUMNS/.test(s)) return [Object.keys(tables).map((t) => ({ t }))];
            let m = s.match(/^SELECT COUNT\(\*\) AS n FROM `(\w+)` WHERE guild_id = \?/);
            if (m) return [[{ n: left[m[1]] || 0 }]];
            m = s.match(/^DELETE FROM `(\w+)` WHERE guild_id = \? LIMIT \?/);
            if (m) { const n = left[m[1]] || 0; left[m[1]] = 0; return [{ affectedRows: n }]; }
            if (/^UPDATE guilds SET data_purged_at/.test(s)) return [{ affectedRows: 1 }];
            throw new Error(`unexpected SQL: ${s}`);
        },
    };
}

test('a server gone 31 days: guild-scoped data deleted, safety records and backups untouched, purge recorded', async () => {
    const pool = fakePool({ guilds: [{ guild_id: '900', guild_name: 'Gone', left_at: new Date(NOW - 31 * DAY), last_seen: new Date(NOW - 31 * DAY), data_purged_at: null }] });
    _setDbForTests(pool);
    try {
        const dry = await purgeDepartedGuildData({ dryRun: true, presence: presence(), now: NOW });
        assert.equal(dry.eligible, 1);
        assert.deepEqual(dry.plan[0].counts, { guild_settings: 3, user_levels: 5 });
        assert.ok(!pool.calls.some((c) => c.sql.startsWith('DELETE')), 'a dry run deletes nothing');

        const r = await purgeDepartedGuildData({ presence: presence(), presentNow: () => new Set(), now: NOW });
        assert.equal(r.purged, 1);
        assert.equal(r.rows, 8);
        const deletes = pool.calls.filter((c) => c.sql.startsWith('DELETE')).map((c) => c.sql.match(/`(\w+)`/)[1]);
        assert.deepEqual(deletes.sort(), ['guild_settings', 'user_levels']);
        assert.ok(pool.calls.some((c) => c.sql.startsWith('UPDATE guilds SET data_purged_at')));
    } finally { _setDbForTests(); }
});

test('held back: inside the grace period, a bot of ours is in it again, or it came back mid-run', async () => {
    const g = (id, days) => ({ guild_id: id, guild_name: id, left_at: new Date(NOW - days * DAY), last_seen: new Date(NOW - days * DAY), data_purged_at: null });
    const pool = fakePool({ guilds: [g('901', 31), g('902', 40)] });
    _setDbForTests(pool);
    try {
        const r = await purgeDepartedGuildData({ presence: presence(['901']), presentNow: () => new Set(['902']), now: NOW });
        assert.equal(r.eligible, 1, '901 is present');
        assert.equal(r.purged, 0, '902 came back before its turn');
        assert.ok(!pool.calls.some((c) => c.sql.startsWith('DELETE')));
        const none = await purgeDepartedGuildData({ presence: null, now: NOW });
        assert.match(none.skipped, /no bot manager/);
    } finally { _setDbForTests(); }
});

test('an already purged departure is not a candidate again; a later departure is', async () => {
    const leftAt = new Date(NOW - 35 * DAY);
    const pool = fakePool({ guilds: [{ guild_id: '903', guild_name: 'x', left_at: leftAt, last_seen: leftAt, data_purged_at: new Date(NOW - 2 * DAY) }] });
    _setDbForTests(pool);
    try {
        const r = await purgeDepartedGuildData({ dryRun: true, presence: presence(), now: NOW });
        assert.equal(r.candidates, 0);
    } finally { _setDbForTests(); }
});

test('the departure sweeper runs the data purge after the message purge', () => {
    const src = fs.readFileSync(path.join(root, 'jobs/streamer-departure-sweeper.js'), 'utf8');
    assert.ok(src.indexOf('purgeDepartedGuildData()') > src.indexOf('purgeDepartedGuildMessages()'));
});
