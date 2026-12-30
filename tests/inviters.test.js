import './fixtures/test-log-dir.js';
/*
 * Who brings in new members and how many stay (core/inviters.js): on Server insights and in the weekly recap. No database, no Discord:
 * joins are made up, the server is a stand-in.
 */
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.NODE_ENV = 'test';
process.env.WEEKLY_RECAP_OLLAMA = ',';
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { loadInviters, invitersLine } = await import('../core/inviters.js');
const { buildRecap } = await import('../core/weekly-recap-manager.js');
const { default: botManager } = await import('../core/bot-manager.js');
const { default: insights } = await import('../dashboard/routes/features/insights.js');

const G = '100000000000000001';
const u = (n) => `2000000000000000${String(n).padStart(2, '0')}`;
const ANN = u(1), BEN = u(2), GONE = u(3), HIDDEN = u(4), LISTBOT = u(5);
const join = (who, inviter, { recent = 0, named = 1 } = {}) => ({ user_id: who, inviter_id: inviter, recent, named });
let joins, asked;
const real = { execute: pool.execute, query: pool.query }, realClient = botManager.getClientForGuild;
after(async () => { Object.assign(pool, real); botManager.getClientForGuild = realClient; await pool.end().catch(() => {}); });
beforeEach(() => {
    asked = [];
    pool.execute = async (sql, params) => {
        asked.push([sql, params]);
        if (/invite_tracker_logs/.test(sql)) return [joins];
        if (/member_join_history/.test(sql)) return [[{ cnt: 9, week_before: 0 }]];
        if (/AS active_members/.test(sql)) return [[{ messages: 70, active_members: 3 }]];
        return [/GROUP BY/.test(sql) ? [] : [{}]];
    };
    // Oldest first, as the table gives them.
    joins = [
        join(u(10), BEN), join(u(11), ANN), join(u(12), ANN, { recent: 1 }), join(u(13), ANN), join(u(14), ANN, { recent: 1 }), join(u(15), GONE), join(u(15 + 1), GONE),
        join(u(10), ANN, { recent: 1 }),          // left Ben's, came back through Ann
        join(u(17), 'unknown'), join(u(18), HIDDEN, { named: 0 }), join(u(19), LISTBOT), join(u(20), LISTBOT), join(u(21), LISTBOT), join(u(22), BEN),
    ];
});
/** A server with everybody but those who left; `inMemory` is all the bot remembers of it. */
function server({ inMemory = 99, answers = true } = {}) {
    const person = (id) => [id, { id, displayName: `name ${id.slice(-2)}`, user: { id, username: `user${id.slice(-2)}`, bot: id === LISTBOT } }];
    const all = new Map([ANN, BEN, HIDDEN, LISTBOT, u(10), u(11), u(14), u(15), u(19), u(22)].map(person));
    return { id: G, memberCount: all.size, client: { users: { cache: new Map() } },
        members: { cache: new Map([...all].slice(0, inMemory)), fetch: async () => { if (!answers) throw new Error('Discord is busy'); return all; } } };
}
const short = (r) => r.inviters.map((i) => [i.id, i.joined, i.recent, i.here]);

test('everybody counts once, for the invite they used last; most first, with how many stayed', async () => {
    const r = await loadInviters(server());
    assert.deepEqual(short(r), [[ANN, 5, 3, 3], [LISTBOT, 3, 0, 1], [GONE, 2, 0, 1], [BEN, 1, 0, 1]]);
    assert.deepEqual([r.unknown, r.hidden, r.complete], [1, 1, true]);
    assert.ok(!JSON.stringify(short(r)).includes(HIDDEN), 'who hid is counted, not named');
    assert.match(asked[0][0], /inviter_id NOT IN \(SELECT user_id FROM user_privacy_settings WHERE opt_out_message_logging = 1 OR opt_out_leaderboards = 1\)/);
    assert.deepEqual(asked[0][1], [G]);
});

test('a large server is counted with its whole member list; without the list nobody is said to have left', async () => {
    assert.deepEqual(short(await loadInviters(server({ inMemory: 2 })))[0], [ANN, 5, 3, 3]);
    const r = await loadInviters(server({ inMemory: 2, answers: false }));
    assert.equal(r.complete, false);
    assert.ok(r.inviters.every((i) => i.here === null));
    joins = [];
    const none = server({ inMemory: 2 }); none.members.fetch = () => assert.fail('nothing to look up');
    assert.deepEqual(await loadInviters(none), { inviters: [], unknown: 0, hidden: 0, complete: true });
});

test('the weekly recap names the three who invited the most, for that week, without bots', async () => {
    const from = new Date('2026-12-21T17:00:00Z'), to = new Date('2026-12-28T17:00:00Z');
    botManager.getClientForGuild = () => ({ guilds: { cache: new Map([[G, server()]]) } });
    const fields = Object.fromEntries((await buildRecap(G, from, to)).toJSON().fields.map((f) => [f.name, f.value]));
    assert.equal(fields['Who invited them'], `1. <@${ANN}> — 5 (3 still here)\n2. <@${GONE}> — 2 (1 still here)\n3. <@${BEN}> — 1`);
    assert.deepEqual(asked.find(([s]) => /invite_tracker_logs/.test(s))[1], [G, from, to]);
    joins = [join(u(17), 'unknown')];
    assert.ok(!(await buildRecap(G, from, to)).toJSON().fields.some((f) => f.name === 'Who invited them'), 'no line without a name');
    botManager.getClientForGuild = () => null;
    assert.ok(await buildRecap(G, from, to), 'the recap does not depend on it');
    assert.equal(invitersLine({ inviters: [] }), '');
});

test('the page gets names and numbers, and who left is marked', async () => {
    const app = express();
    app.use((req, res, next) => { req.user = { id: ANN }; req.guildObject = server({ inMemory: 2 }); next(); });
    app.use(insights);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    try {
        const d = await (await fetch(`http://127.0.0.1:${srv.address().port}/manage/${G}/insights/inviters`)).json();
        assert.deepEqual(d.inviters.map((i) => [i.user.displayName, i.user.inServer, i.user.left ?? false, i.bot, i.joined, i.here]), [
            ['name 01', true, false, false, 5, 3], ['name 05', true, false, true, 3, 1], [null, false, true, false, 2, 1], ['name 02', true, false, false, 1, 1]]);
        assert.deepEqual([d.unknown, d.hidden, d.complete], [1, 1, true]);
    } finally { srv.close(); }
});
