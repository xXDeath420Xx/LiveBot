import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';

/*
 * The ban circuit breaker (core/message-threats.js) and its Reset button. The bot counts its bans in its own process; the dashboard
 * is another one. A reset there only reaches the bot through the database and the "drop your copy" message, and it must hold: the
 * next ban goes ahead instead of tripping the breaker again. The page counts the bans from the records.
 */
const G = '100000000000000001';
const state = { row: { guild_id: G, obf_enabled: 1, breaker_tripped_at: null }, detections: [] };
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql, p = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT \* FROM phishing_config/.test(q)) return [[{ ...state.row }], []];
    if (/^UPDATE phishing_config SET breaker_tripped_at = \?/.test(q)) { state.row.breaker_tripped_at = p[0]; return [{ affectedRows: 1 }, []]; }
    if (/^UPDATE phishing_config SET breaker_tripped_at = NULL/.test(q)) { state.row.breaker_tripped_at = null; return [{ affectedRows: 1 }, []]; }
    if (/^INSERT INTO phishing_detections/.test(q)) { state.detections.push({ source: p[5], action: p[6] }); return [{ insertId: state.detections.length }, []]; }
    if (/^SELECT COUNT\(\*\) AS n FROM phishing_detections/.test(q)) return [[{ n: state.detections.filter((d) => d.action === 'banned' && !(q.includes("'word_filter'") && d.source === 'word_filter')).length }], []];
    return [[], []];
};
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const mt = (await import('../core/message-threats.js')).default;
const { receiveForTest } = await import('../core/cache-bus.js');
const { PermissionFlagsBits, PermissionsBitField } = await import('discord.js');

const banned = [];
const guild = {
    id: G, name: 'Test', ownerId: '1', channels: { cache: new Map(), fetch: async () => null }, fetchOwner: async () => null,
    members: { me: { permissions: new PermissionsBitField([PermissionFlagsBits.BanMembers]) }, cache: new Map(), ban: async (id) => { banned.push(id); } },
};
let n = 0;
const hit = () => mt.enforce({
    guild, member: null, user: { id: String(100000000000001000n + BigInt(++n)), username: `u${n}` }, message: null, channel: null,
    source: 'obfuscated_url', action: 'ban', reasonKind: 'obfuscated_url', content: 'x', links: [], queue: false, quiet: true, evidence: {},
});

test('26 bans in ten minutes trip it; a reset on the dashboard lets the next ones go ahead', async () => {
    for (let i = 0; i < 25; i++) assert.equal((await hit()).outcome, 'banned', `ban ${i + 1}`);
    assert.equal((await hit()).outcome, 'flagged', 'the 26th is held back');
    assert.ok(state.row.breaker_tripped_at);
    assert.equal((await hit()).outcome, 'flagged');

    // Reset in another process: the row is cleared and every process is told to drop its copy of the settings.
    state.row.breaker_tripped_at = null;
    receiveForTest(JSON.stringify({ o: 'the-dashboard', n: 'core/message-threats.js#invalidate', a: [G] }));

    assert.equal((await hit()).outcome, 'banned');
    assert.equal((await hit()).outcome, 'banned');
    assert.equal(state.row.breaker_tripped_at, null, 'still reset');
    for (let i = 0; i < 23; i++) await hit();
    assert.equal((await hit()).outcome, 'flagged', 'and it trips again after 25 more');
    assert.equal(banned.length, 50);
});

test('the page shows how many automatic bans there were, not the empty list of its own process', async () => {
    state.detections = [...Array(7).fill({ source: 'qr', action: 'banned' }), { source: 'word_filter', action: 'banned' }, { source: 'qr', action: 'deleted' }];
    const s = await mt.breakerState(G, { breaker: { trippedAt: null } });
    assert.deepEqual(s, { trippedAt: null, recentBans: 7, limit: 25, windowMinutes: 10 });
});
