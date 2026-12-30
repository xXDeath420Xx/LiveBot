import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * What somebody noted about cannabis in one server was shown by name in every other one: /cannabis stats global and
 * globalcheers listed the top members of all servers, and a member's grow profile counted grows from everywhere.
 * The boards of all servers are totals now; a name only appears in the server the entry belongs to.
 */
const pool = (await import('../utils/db.js')).default;
const cannabis = (await import('../commands/community/cannabis.js')).default;
const { handleStatsPersonal } = await import('../commands/community/grow-stats-handler.js');

const HERE = '100000000000000001';
const ELSEWHERE = '100000000000000009';
const MINE = '200000000000000001';       // noted something in this server
const STRANGER = '200000000000000009';   // only in another server

// A tiny stand-in for the tables: rows with a server, a member and a count. Any question that names members and does
// not say which server gets everybody, as the database would answer it.
const ROWS = [{ guild_id: HERE, user_id: MINE, n: 3 }, { guild_id: ELSEWHERE, user_id: STRANGER, n: 900 }];
const real = pool.execute;
const asked = [];
pool.execute = async (sql, params = []) => {
    asked.push(sql.replace(/\s+/g, ' '));
    const rows = /guild_id = \?/.test(sql) ? ROWS.filter((r) => params.includes(r.guild_id)) : ROWS;
    const sum = rows.reduce((t, r) => t + r.n, 0);
    if (/SELECT user_id/.test(sql)) return [rows.map((r) => ({ user_id: r.user_id, total: r.n, total_count: r.n, total_tokes: r.n })), []];
    return [[{ total: sum, total_tokes: sum, server_tokes: sum, server_count: 2, unique_users: 2, total_journals: sum, active_grows: 0, completed_grows: 0, total_entries: 0, total_trades: 0, avg_rating: null, review_count: 0, strain_name: 'Test strain', grow_medium: 'soil' }], []];
};
test.after(() => { pool.execute = real; });

async function run(group, sub) {
    const out = [];
    const put = async (p) => { out.push(JSON.stringify({ c: p.content ?? p, e: (p.embeds || []).map((e) => e.toJSON()) })); };
    await cannabis.execute({
        options: { getSubcommandGroup: () => group, getSubcommand: () => sub, getUser: () => null, getString: () => null },
        guild: { id: HERE }, guildId: HERE, user: { id: MINE, username: 'me' }, member: { displayName: 'me' }, client: { guilds: { cache: new Map([[HERE, {}]]) } },
        deferReply: async () => {}, editReply: put, reply: put,
    });
    return out.join('\n');
}

test('/cannabis stats global shows totals of every server and nobody by name', async () => {
    const text = await run('stats', 'global');
    assert.match(text, /903/, 'the total counts every server');
    assert.doesNotMatch(text, /<@/);
    assert.match(text, /without names/);
});

test('/cannabis stats globalcheers names members of this server only', async () => {
    const text = await run('stats', 'globalcheers');
    assert.match(text, /903/);
    assert.ok(text.includes(`<@${MINE}>`));
    assert.ok(!text.includes(STRANGER));
});

test("a member's grow profile counts this server only", async () => {
    asked.length = 0;
    const out = [];
    await handleStatsPersonal({
        options: { getUser: () => ({ id: MINE, username: 'me', displayAvatarURL: () => 'https://example.com/a.png' }) },
        guild: { id: HERE }, guildId: HERE, user: { id: MINE }, deferReply: async () => {}, editReply: async (p) => { out.push(JSON.stringify(p.embeds[0].toJSON())); },
    });
    assert.ok(asked.length >= 6);
    for (const sql of asked) assert.match(sql, /guild_id = \?/, sql);
    assert.match(out[0], /"value":"3"/);
});

test('the data list and the privacy page say that cannabis use is stored, and where names appear', async () => {
    const { CATEGORIES } = await import('../dashboard/content/legal/data-inventory.js');
    const row = CATEGORIES.find((c) => c.id === 'discord-bot').rows.find((r) => /^Cannabis/.test(r.data));
    assert.ok(row);
    assert.match(row.who, /totals without names/);
    assert.equal(row.remove, '/privacy delete');
    // The page promises that /privacy delete removes all of it.
    const { DELETE_PLAN } = await import('../core/privacy-tables.js');
    const deleted = new Set(DELETE_PLAN.map((p) => `${p.table}.${p.column}`));
    for (const table of ['tokes', 'toke_user_stats', 'toke_sessions', 'toke_user_achievements', 'toke_preferences', 'daily_joints', 'joint_claims',
        'trivia_scores', 'grow_journals', 'grow_timers', 'grow_reminders', 'grow_harvest_stats']) {
        assert.ok(deleted.has(`${table}.user_id`), table);
    }
});
