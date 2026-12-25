import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeGiveaways, cleanGiveaway, cleanGiveawayRules, ticketsFor, numberGuess, DEFAULT_RULES } from '../services/certifried-bot/giveaway.js';

/*
 * Wave G giveaway modes (gap #52) on the one giveaway engine (services/certifried-bot/giveaway.js): draw from active chatters,
 * first to guess a secret number, claim within N seconds or it is drawn again, drop entrants who stopped chatting, and extra
 * luck for VIPs and regulars. An in-memory stand-in for tokes_giveaways / tokes_giveaway_entries; nothing reaches a chat.
 */
function memPool() {
    const giveaways = []; const entries = []; let gid = 0; let eid = 0;
    const g = (id) => giveaways.find((x) => x.id === Number(id));
    return {
        giveaways, entries,
        async execute(sql, p = []) {
            const s = sql.replace(/\s+/g, ' ').trim();
            if (/^SELECT id, keyword, title, rules FROM tokes_giveaways WHERE channel_id = \? AND status = 'active'/.test(s)) return [giveaways.filter((x) => x.channel_id === p[0] && x.status === 'active').slice(-1)];
            if (/^SELECT id FROM tokes_giveaways WHERE channel_id = \? AND status = 'active'/.test(s)) return [giveaways.filter((x) => x.channel_id === p[0] && x.status === 'active')];
            if (/^INSERT INTO tokes_giveaways/.test(s)) { const id = ++gid; giveaways.push({ id, channel_id: p[0], title: p[1], keyword: p[2], rules: p[3], status: 'active', winner_username: null, created_at: new Date(), closed_at: null }); return [{ insertId: id }]; }
            if (/^SELECT id, title, keyword, status, rules, winner_username, created_at, closed_at FROM tokes_giveaways WHERE id = \? AND channel_id = \?/.test(s)) return [[g(p[0])].filter((x) => x && x.channel_id === p[1])];
            if (/^SELECT 1 AS hit FROM tokes_giveaways WHERE id = \? AND status = 'active'/.test(s)) return [[g(p[0])?.status === 'active' ? { hit: 1 } : null].filter(Boolean)];
            if (/^INSERT IGNORE INTO tokes_giveaway_entries .* SELECT id, \?, \?, \?, \? FROM tokes_giveaways/.test(s)) return add(p[4], p[0], p[1], p[2], p[3], true);
            if (/^INSERT IGNORE INTO tokes_giveaway_entries .* SELECT id, \?, \?, 1, \? FROM tokes_giveaways/.test(s)) return add(p[3], p[0], p[1], 1, p[2], true);
            if (/^INSERT IGNORE INTO tokes_giveaway_entries .* VALUES/.test(s)) return add(p[0], p[1], p[2], p[3], p[4], false);
            if (/^SELECT id, platform_user_id, username, tickets, won_at FROM tokes_giveaway_entries WHERE giveaway_id = \?$/.test(s)) return [entries.filter((e) => e.giveaway_id === Number(p[0]))];
            if (/^UPDATE tokes_giveaway_entries SET won_at = GREATEST\(NOW\(3\)/.test(s)) {
                const e = entries.find((x) => x.id === p[1] && !x.won_at);
                const last = Math.max(0, ...entries.filter((x) => x.giveaway_id === p[0] && x.won_at).map((x) => +x.won_at));
                if (e) e.won_at = new Date(Math.max(Date.now(), last ? last + 1 : 0));
                return [{ affectedRows: e ? 1 : 0 }];
            }
            if (/^UPDATE tokes_giveaway_entries SET won_at = NOW\(3\) WHERE giveaway_id = \? AND platform_user_id = \?/.test(s)) { const e = entries.find((x) => x.giveaway_id === p[0] && x.platform_user_id === p[1] && !x.won_at); if (e) e.won_at = new Date(); return [{ affectedRows: e ? 1 : 0 }]; }
            if (/^UPDATE tokes_giveaways SET status = 'drawn', winner_username = \?, closed_at = NOW\(\) WHERE id = \? AND status = 'active'/.test(s)) { const x = g(p[1]); if (x?.status !== 'active') return [{ affectedRows: 0 }]; x.status = 'drawn'; x.winner_username = p[0]; return [{ affectedRows: 1 }]; }
            if (/^UPDATE tokes_giveaways SET status = 'drawn'/.test(s)) { const x = g(p[1]); x.status = 'drawn'; x.winner_username = p[0]; return [{ affectedRows: 1 }]; }
            if (/^UPDATE tokes_giveaway_entries SET claim_status = '(\w+)' WHERE id = \?/.test(s)) { const e = entries.find((x) => x.id === p[0]); e.claim_status = s.match(/claim_status = '(\w+)'/)[1]; return [{ affectedRows: 1 }]; }
            if (/^SELECT id, platform_user_id, username, tickets FROM tokes_giveaway_entries WHERE giveaway_id = \? AND platform_user_id = \?/.test(s)) return [entries.filter((e) => e.giveaway_id === p[0] && e.platform_user_id === p[1])];
            if (/^SELECT COUNT\(\*\) AS n/.test(s)) { const l = entries.filter((e) => e.giveaway_id === p[0]); return [[{ n: l.length, t: l.reduce((a, e) => a + e.tickets, 0), s: l.reduce((a, e) => a + e.is_sub, 0) }]]; }
            if (/^SELECT \* FROM tokes_giveaway_entries WHERE giveaway_id = \? AND won_at IS NOT NULL/.test(s)) return [entries.filter((e) => e.giveaway_id === p[0] && e.won_at)];
            if (/^SELECT \* FROM tokes_giveaway_entries WHERE giveaway_id = \?/.test(s)) return [entries.filter((e) => e.giveaway_id === p[0]).reverse()];
            throw new Error(`unexpected SQL: ${s}`);
        },
    };
    function add(giveawayId, uid, name, tickets, isSub, needActive) {
        const x = g(giveawayId);
        if (!x || (needActive && x.status !== 'active')) return [{ affectedRows: 0 }];
        if (entries.some((e) => e.giveaway_id === x.id && e.platform_user_id === String(uid))) return [{ affectedRows: 0 }];
        entries.push({ id: ++eid, giveaway_id: x.id, platform_user_id: String(uid), username: name, tickets: Number(tickets), is_sub: Number(isSub), won_at: null, claim_status: null });
        return [{ affectedRows: 1 }];
    }
}
const CH = 31;

test('rules: the new modes are cleaned; old giveaways read as the keyword mode; a number guess is only digits', () => {
    assert.equal(DEFAULT_RULES.mode, 'keyword');
    const r = cleanGiveawayRules({ mode: 'number', numberMax: 1e9, claimSeconds: 5, vipLuck: 99, activeMinutes: 0 });
    assert.equal(r.numberMax, 100_000);
    assert.equal(r.claimSeconds, 15, 'at least 15 s when it is on');
    assert.equal(r.vipLuck, 10);
    assert.equal(r.activeMinutes, 1);
    assert.equal(cleanGiveawayRules({ claimSeconds: 0 }).claimSeconds, 0);
    assert.equal(cleanGiveawayRules({ mode: 'raffle' }).mode, 'keyword');
    const c = cleanGiveaway({ title: 'Prize', rules: { mode: 'chatters' } });
    assert.equal(c.ok, true);
    assert.equal(c.value.keyword, 'wgchatters', 'no keyword needed, a placeholder is stored');
    assert.equal(numberGuess(' 42 '), 42);
    assert.equal(numberGuess('42!'), null);
    assert.equal(numberGuess('I think 42'), null);
});

test('luck: the largest that applies (subscriber, VIP, regular by watch time), else one ticket', () => {
    const rules = { subLuck: 2, vipLuck: 3, regularLuck: 5, regularHours: 10 };
    assert.equal(ticketsFor(rules, {}), 1);
    assert.equal(ticketsFor(rules, { sub: true }), 2);
    assert.equal(ticketsFor(rules, { sub: true, vip: true }), 3);
    assert.equal(ticketsFor(rules, { vip: true }, { watchMinutes: 600 }), 5);
    assert.equal(ticketsFor(rules, {}, { watchMinutes: 599 }), 1);
});

test('keyword mode with regulars\' luck reads watch time from the loyalty records; VIPs get their tickets', async () => {
    const pool = memPool();
    const G = makeGiveaways({ pool, watchMinutesOf: async (ch, uid) => (uid === '2' ? 900 : 0), timers: false });
    await G.open(CH, cleanGiveaway({ title: 'Prize', keyword: 'join', rules: { vipLuck: 4, regularLuck: 6, regularHours: 10 } }).value);
    assert.equal(await G.tryEnter(CH, 'join', '1', 'ann', { vip: true }), 'entered');
    assert.equal(await G.tryEnter(CH, 'join', '2', 'bo', {}), 'entered');
    assert.equal(await G.tryEnter(CH, 'join', '3', 'cy', {}), 'entered');
    assert.deepEqual(pool.entries.map((e) => [e.username, e.tickets]), [['ann', 4], ['bo', 6], ['cy', 1]]);
});

test('chatters mode: no keyword; the draw picks from who chatted in the window (not the streamer), eligibility applies', async () => {
    let now = 1_000_000;
    const pool = memPool();
    const G = makeGiveaways({ pool, now: () => now, rand: () => 0, timers: false });
    const o = await G.open(CH, cleanGiveaway({ title: 'Key', rules: { mode: 'chatters', activeMinutes: 5, eligible: 'subscribers' } }).value);
    assert.equal(await G.tryEnter(CH, 'join', '1', 'ann', {}), null, 'the keyword does nothing in this mode');
    G.noteChat(CH, '9', 'streamer', { broadcaster: true });
    G.noteChat(CH, '1', 'old', { sub: true });
    now += 10 * 60_000;
    G.noteChat(CH, '2', 'viewer', {});
    G.noteChat(CH, '3', 'subby', { sub: true });
    const r = await G.draw(CH, o.id);
    assert.equal(r.ok, true);
    assert.equal(r.winner.name, 'subby', 'only the subscriber who chatted in the last 5 minutes');
    assert.deepEqual(pool.entries.map((e) => e.username), ['subby']);
    assert.deepEqual(G.recentChatters(CH, 5).map((c) => c.name), ['subby', 'viewer'], 'who chatted in the window, newest first (memory only)');
    const again = await G.draw(CH, o.id);
    assert.equal(again.ok, false);
    assert.equal(again.error, 'everyone_won');
});

test('keyword mode with "only viewers still chatting": entrants who went quiet are skipped at the draw', async () => {
    let now = 5_000_000;
    const pool = memPool();
    const G = makeGiveaways({ pool, now: () => now, rand: () => 0, timers: false });
    const o = await G.open(CH, cleanGiveaway({ title: 'Prize', keyword: 'join', rules: { dropInactive: true, activeMinutes: 10 } }).value);
    for (const [id, n] of [['1', 'ann'], ['2', 'bo']]) { G.noteChat(CH, id, n); await G.tryEnter(CH, 'join', id, n, {}); }
    now += 20 * 60_000;
    G.noteChat(CH, '2', 'bo');
    const r = await G.draw(CH, o.id);
    assert.equal(r.winner.name, 'bo');
    assert.equal(r.skipped, 1);
    const r2 = await G.draw(CH, o.id);
    assert.equal(r2.error, 'nobody_active');
});

test('number mode: a secret number at open; the first eligible right guess wins at once; one guess every 3 s', async () => {
    let now = 9_000_000;
    const pool = memPool();
    const G = makeGiveaways({ pool, now: () => now, rand: () => 0.41, timers: false });
    const o = await G.open(CH, cleanGiveaway({ title: 'A key', rules: { mode: 'number', numberMax: 10 } }).value);
    const secret = JSON.parse(pool.giveaways[0].rules).secret;
    assert.equal(secret, 5);
    assert.equal(await G.onMessage(CH, '1', 'ann', '4', {}), null);
    assert.equal(await G.onMessage(CH, '1', 'ann', '5', {}), null, 'too soon after the last guess');
    now += 3000;
    assert.equal(await G.onMessage(CH, '9', 'streamer', '5', { broadcaster: true }), null, 'the streamer cannot win');
    const line = await G.onMessage(CH, '2', 'bo', '5', {});
    assert.match(line, /@bo guessed it: 5! They win A key\./);
    assert.equal(pool.giveaways[0].status, 'drawn');
    assert.equal(await G.onMessage(CH, '1', 'ann', '5', {}), null, 'only the first');
    const d = await G.detail(CH, o.id);
    assert.deepEqual(d.winners.map((w) => w.name), ['bo']);
    assert.equal(d.rules.secret, 5, 'the streamer\'s own page sees the number');
});

test('claim or draw again: a winner who stays quiet forfeits, the next is drawn and told; a winner who speaks claims it', async () => {
    let now = 20_000_000;
    const pool = memPool();
    const said = [];
    const G = makeGiveaways({ pool, now: () => now, rand: () => 0, timers: false, say: async (ch, text) => { said.push([ch, text]); return { ok: true }; } });
    const o = await G.open(CH, cleanGiveaway({ title: 'Game key', keyword: 'join', rules: { claimSeconds: 30 } }).value);
    for (const [id, n] of [['1', 'ann'], ['2', 'bo'], ['3', 'cy']]) await G.tryEnter(CH, 'join', id, n, {});
    const first = await G.draw(CH, o.id);
    assert.equal(first.winner.name, 'ann');
    assert.equal(first.claimSeconds, 30);
    assert.equal(await G.onMessage(CH, '2', 'bo', 'hello', {}), null, 'someone else talking does not claim it');
    now += 31_000;
    const ex = await G.expireClaim(o.id);
    assert.equal(ex.rerolled, true);
    assert.equal(ex.winner.name, 'bo');
    assert.match(said[0][1], /@ann did not claim it in time\. New winner: @bo!/);
    const line = await G.onMessage(CH, '2', 'bo', 'me!!', {});
    assert.match(line, /@bo claimed Game key/);
    const d = await G.detail(CH, o.id);
    assert.deepEqual(d.winners.map((w) => [w.name, w.claimed]), [['bo', true]], 'the forfeit is not shown as a winner');
    assert.deepEqual(d.forfeits, ['ann']);
    assert.equal(d.claim.status, 'claimed');
    assert.equal(await G.expireClaim(o.id), null, 'nothing to expire once claimed');
});
