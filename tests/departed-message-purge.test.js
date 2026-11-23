/*
 * Departed-server message purge (2026-11-22): 7 days after the last of our bots leaves a server, its stored messages,
 * edit versions, attachment rows and cached images are deleted (core/departed-message-purge.js, the plan in
 * core/guild-presence-logic.js, run by jobs/streamer-departure-sweeper.js). DB-free: a fake pool stands in.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { departedMessagePurgePlan } from '../core/guild-presence-logic.js';
import {
    purgeDepartedGuildMessages, presenceFromBotManager, _setDbForTests, DEPARTED_PURGE_GRACE_DAYS, DEPARTED_PURGE_GRACE_MS, MAX_GUILDS_PER_RUN,
} from '../core/departed-message-purge.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 22, 12);
const MAIN = 'default';
const base = (candidates, o = {}) => ({
    candidates, presentGuildIds: new Set(), readyBotIds: new Set([MAIN]), mapping: new Map(), knownBotIds: new Set(['custom']),
    mainBotId: MAIN, now: NOW, graceMs: DEPARTED_PURGE_GRACE_MS, ...o,
});
const left = (id, daysAgo, extra = {}) => ({ guild_id: id, left_at: new Date(NOW - daysAgo * DAY), last_seen: new Date(NOW - daysAgo * DAY), last_message_at: new Date(NOW - (daysAgo + 1) * DAY), ...extra });

test('the grace period is 7 days', () => {
    assert.equal(DEPARTED_PURGE_GRACE_DAYS, 7);
    assert.equal(DEPARTED_PURGE_GRACE_MS, 7 * DAY);
});

test('plan: left 7+ days ago and no bot of ours in it -> purge; left 6 days ago -> wait (we may be re-added)', () => {
    const { eligible, held } = departedMessagePurgePlan(base([left('a', 8), left('b', 6)]));
    assert.deepEqual(eligible, ['a']);
    assert.deepEqual(held.map((h) => h.guildId), ['b']);
});

test('plan: a server any bot of ours is in is never purged, even with an old left_at', () => {
    const { eligible } = departedMessagePurgePlan(base([left('a', 30)], { presentGuildIds: new Set(['a']) }));
    assert.deepEqual(eligible, []);
});

test('plan: its custom bot is not running -> its absence is not confirmed, held', () => {
    const c = [left('a', 30)];
    assert.deepEqual(departedMessagePurgePlan(base(c, { mapping: new Map([['a', 'custom']]) })).eligible, []);
    assert.deepEqual(departedMessagePurgePlan(base(c, { mapping: new Map([['a', 'custom']]), readyBotIds: new Set([MAIN, 'custom']) })).eligible, ['a']);
    // A mapping to a bot that no longer exists falls back to the main bot.
    assert.deepEqual(departedMessagePurgePlan(base(c, { mapping: new Map([['a', 'deleted-bot']]) })).eligible, ['a']);
});

test('plan: anything stored or seen during the grace period holds it back; no left_at holds it back', () => {
    const fresh = departedMessagePurgePlan(base([left('a', 30, { last_message_at: new Date(NOW - 2 * DAY) })]));
    assert.deepEqual(fresh.eligible, []);
    assert.match(fresh.held[0].why, /stored during the grace period/);
    assert.deepEqual(departedMessagePurgePlan(base([left('a', 30, { last_seen: new Date(NOW - DAY) })])).eligible, []);
    assert.deepEqual(departedMessagePurgePlan(base([{ guild_id: 'a', left_at: null }])).eligible, []);
});

test('presence: no bot manager or no ready main bot -> no presence (nothing runs); aux bots count as present', () => {
    assert.equal(presenceFromBotManager(null), null);
    const client = (ready, ids) => ({ isReady: () => ready, guilds: { cache: new Map(ids.map((i) => [i, {}])) } });
    const bm = { defaultBotId: MAIN, clients: new Map([[MAIN, client(false, ['x'])]]), auxClients: new Map() };
    assert.equal(presenceFromBotManager(bm), null);
    bm.clients.set(MAIN, client(true, ['x']));
    bm.auxClients.set('audit', { client: client(true, ['y']) });
    const p = presenceFromBotManager(bm);
    assert.deepEqual([...p.presentGuildIds].sort(), ['x', 'y']);
});

/** guilds + message_logs + message_revisions + message_attachments in memory. */
function fakeDb({ guilds, messages, revisions = [], attachments = [] }) {
    const state = { guilds, messages: [...messages], revisions: [...revisions], attachments: [...attachments] };
    const calls = [];
    const cascade = () => {
        const ids = new Set(state.messages.map((m) => m.id));
        state.revisions = state.revisions.filter((r) => ids.has(r.message_log_id));
        state.attachments = state.attachments.filter((a) => ids.has(a.message_log_id));
    };
    const byLog = (a) => state.messages.find((m) => m.id === a.message_log_id);
    return {
        state, calls,
        async query(sql, params = []) {
            calls.push(sql);
            if (/FROM guilds WHERE left_at IS NOT NULL AND left_at < \?/.test(sql)) return [state.guilds.filter((g) => g.left_at && g.left_at < params[0])];
            if (/FROM message_logs WHERE guild_id IN \(\?\) GROUP BY guild_id/.test(sql)) {
                const out = [];
                for (const id of params[0]) {
                    const mine = state.messages.filter((m) => m.guild_id === id);
                    if (mine.length) out.push({ guild_id: id, n: mine.length, last_message_at: new Date(Math.max(...mine.map((m) => m.timestamp.getTime()))) });
                }
                return [out];
            }
            if (/FROM guild_bot_mapping/.test(sql)) return [[]];
            if (/FROM custom_bots/.test(sql)) return [[]];
            if (/SELECT COUNT\(\*\) AS n FROM message_logs WHERE guild_id = \?/.test(sql)) return [[{ n: state.messages.filter((m) => m.guild_id === params[0]).length }]];
            if (/SELECT COUNT\(\*\) AS n FROM message_revisions WHERE guild_id = \?/.test(sql)) return [[{ n: state.revisions.filter((r) => r.guild_id === params[0]).length }]];
            if (/FROM message_attachments ma JOIN message_logs ml .* cache_path IS NOT NULL/.test(sql)) return [[{ n: state.attachments.filter((a) => byLog(a)?.guild_id === params[0] && a.cache_path).length }]];
            if (/FROM message_attachments ma JOIN message_logs ml/.test(sql)) return [[{ n: state.attachments.filter((a) => byLog(a)?.guild_id === params[0]).length }]];
            if (/^DELETE FROM message_logs WHERE guild_id = \? LIMIT \?/.test(sql)) {
                const before = state.messages.length;
                let n = 0;
                state.messages = state.messages.filter((m) => !(m.guild_id === params[0] && n++ < params[1]));
                cascade();
                return [{ affectedRows: before - state.messages.length }];
            }
            if (/^DELETE FROM message_revisions WHERE guild_id = \?/.test(sql)) return [{ affectedRows: 0 }];
            throw new Error(`unexpected SQL ${sql}`);
        },
    };
}

const presence = (present = []) => ({ readyBotIds: new Set([MAIN]), presentGuildIds: new Set(present), mainBotId: MAIN });

test('purge: deletes only the departed server, with its versions, attachment rows and cached files; logs counts, no backup', async () => {
    const db = fakeDb({
        guilds: [{ guild_id: 'gone', guild_name: 'Gone', left_at: new Date(NOW - 10 * DAY), last_seen: new Date(NOW - 10 * DAY) },
                 { guild_id: 'recent', guild_name: 'Recent', left_at: new Date(NOW - 2 * DAY), last_seen: new Date(NOW - 2 * DAY) }],
        messages: [
            { id: 1, guild_id: 'gone', timestamp: new Date(NOW - 20 * DAY) }, { id: 2, guild_id: 'gone', timestamp: new Date(NOW - 11 * DAY) },
            { id: 3, guild_id: 'recent', timestamp: new Date(NOW - 3 * DAY) }, { id: 4, guild_id: 'here', timestamp: new Date(NOW) },
        ],
        revisions: [{ message_log_id: 1, guild_id: 'gone' }, { message_log_id: 1, guild_id: 'gone' }, { message_log_id: 4, guild_id: 'here' }],
        attachments: [{ message_log_id: 2, cache_path: 'gone/2.png' }, { message_log_id: 4, cache_path: 'here/4.png' }],
    });
    _setDbForTests(db);
    const cacheCleared = [];
    try {
        const dry = await purgeDepartedGuildMessages({ dryRun: true, presence: presence(['here']), now: NOW });
        assert.equal(dry.eligible, 1);
        assert.deepEqual(dry.plan.map((r) => [r.guildId, r.messages, r.revisions, r.attachments, r.cachedFiles]), [['gone', 2, 2, 1, 1]]);
        assert.equal(db.state.messages.length, 4, 'a dry run deletes nothing');

        const stats = await purgeDepartedGuildMessages({ presence: presence(['here']), presentNow: () => new Set(['here']), now: NOW,
            purgeCache: async (id) => { cacheCleared.push(id); return 1; } });
        assert.equal(stats.purged, 1);
        assert.deepEqual([stats.messages, stats.revisions, stats.attachments, stats.cachedFiles], [2, 2, 1, 1]);
        assert.deepEqual(cacheCleared, ['gone']);
        assert.deepEqual(db.state.messages.map((m) => m.guild_id).sort(), ['here', 'recent']);
        assert.deepEqual(db.state.revisions.map((r) => r.guild_id), ['here']);
        assert.deepEqual(db.state.attachments.map((a) => a.message_log_id), [4]);
        assert.ok(!db.calls.some((s) => /INSERT|mysqldump|backup/i.test(s)), 'nothing is copied anywhere');
    } finally { _setDbForTests(); }
});

test('purge: re-checks presence right before deleting (re-added meanwhile -> skipped); too many at once -> abort', async () => {
    const guilds = Array.from({ length: MAX_GUILDS_PER_RUN + 1 }, (_, i) => ({ guild_id: `g${i}`, left_at: new Date(NOW - 30 * DAY), last_seen: null }));
    const messages = guilds.map((g, i) => ({ id: i + 1, guild_id: g.guild_id, timestamp: new Date(NOW - 40 * DAY) }));
    let db = fakeDb({ guilds, messages });
    _setDbForTests(db);
    try {
        const big = await purgeDepartedGuildMessages({ presence: presence(), now: NOW, purgeCache: async () => 0 });
        assert.equal(big.aborted, true);
        assert.equal(db.state.messages.length, messages.length, 'nothing deleted when the ceiling is passed');

        db = fakeDb({ guilds: guilds.slice(0, 2), messages: messages.slice(0, 2) });
        _setDbForTests(db);
        const back = await purgeDepartedGuildMessages({ presence: presence(), presentNow: () => new Set(['g0']), now: NOW, purgeCache: async () => 0 });
        assert.equal(back.purged, 1);
        assert.deepEqual(db.state.messages.map((m) => m.guild_id), ['g0'], 'the server we were re-added to keeps its rows');
    } finally { _setDbForTests(); }
});

test('the departure sweeper runs the purge (daily and once per boot), next to the guild_left pause', () => {
    const src = fs.readFileSync(path.join(root, 'jobs/streamer-departure-sweeper.js'), 'utf8');
    assert.match(src, /import \{ purgeDepartedGuildMessages \} from '\.\.\/core\/departed-message-purge\.js'/);
    assert.equal((src.match(/purgeDepartedGuildMessages\(\)/g) || []).length, 2, 'in runDepartureSweep and the startup pass');
});

test('privacy wording says copies are removed 7 days after CertiFried leaves the server', () => {
    const privacy = fs.readFileSync(path.join(root, 'dashboard/views/privacy-tailwind.ejs'), 'utf8');
    assert.match(privacy, /removed 7 days after CertiFried leaves the server/);
    for (const f of ['dashboard/content/legal/data-inventory.js', 'dashboard/content/guides/privacy.js', 'core/feature-config-spec.js']) {
        assert.match(fs.readFileSync(path.join(root, f), 'utf8'), /7 days after CertiFried leaves/, f);
    }
});
