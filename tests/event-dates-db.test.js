/*
 * Date polls and the calendar link on a real database: the statements that decide who wins when people press at once (a vote, a choice), and
 * what a poll hands over to its event. The rest is in tests/event-dates.test.js. DB test (tests/ci-db-list.txt).
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const D = await import('../core/event-date-polls.js');
const E = await import('../core/event-cards.js');
const C = await import('../core/event-calendar.js');
const { ADMIN, ANA, BEN, CH, DAY, G, HOUR, world } = await import('./fixtures/event-world.js');
const { up, down } = await import('../migrations/792_event_dates.js');
const { deleteChildrenSql } = await import('../core/child-tables.js');

const hour = Math.ceil(Date.now() / HOUR) * HOUR, FIRST = hour + 5 * DAY, SECOND = FIRST + DAY;
const at = (ms) => `<t:${ms / 1000}>`;
async function clean() {
    for (const sql of ['DELETE r FROM steam_game_night_rsvps r JOIN steam_game_nights n ON n.id = r.night_id WHERE n.guild_id = ?', 'DELETE FROM steam_game_nights WHERE guild_id = ?',
        'DELETE v FROM event_date_votes v JOIN event_date_polls p ON p.id = v.poll_id WHERE p.guild_id = ?', 'DELETE FROM event_date_polls WHERE guild_id = ?', 'DELETE FROM event_calendar_links WHERE guild_id = ?']) await pool.query(sql, [G]);
}
test.beforeEach(clean);
test.after(async () => { await clean().catch(() => {}); await pool.end().catch(() => {}); });

async function polled() {
    const { guild, posts } = world();
    const { row, error } = await D.createPoll({ guild, userId: ADMIN, input: { title: 'Raid night', dates: [at(FIRST), at(SECOND)], channel_id: CH } });
    assert.equal(error, undefined);
    return { guild, posts, id: row.id, vote: (userId, places, more = {}) => D.vote({ guild, userId, id: row.id, places, ...more }), choose: (place, more = {}) => D.choosePoll({ guild, userId: ADMIN, id: row.id, place, ...more }) };
}

test('everybody who votes at once is counted, a changed vote replaces the old one, and none gets in after the end', async () => {
    const p = await polled();
    const crowd = Array.from({ length: 40 }, (_, i) => String(320000000000000000n + BigInt(i)));
    await Promise.all(crowd.map((id, i) => p.vote(id, i % 2 ? ['0', '1'] : ['1'])));
    const twice = await Promise.all([p.vote(ANA, ['0']), p.vote(ANA, ['1'])]);
    assert.ok(twice.every((r) => r.dates?.length === 1), 'pressed twice at once: one of the two is saved, and both are told which');
    assert.deepEqual(await p.vote(ANA, []), { dates: [] });
    assert.deepEqual(await p.vote(ANA, []), { dates: [] }, 'the same once more');
    const [poll] = await D.listPolls(G);
    assert.deepEqual([poll.voters, poll.none, poll.tally.map((d) => d.who.length), poll.best], [41, [ANA], [20, 40], [1]]);
    assert.deepEqual(await p.vote(BEN, ['0'], { now: poll.closes_at.getTime() }), { error: 'Voting is closed.' });
    await pool.query('UPDATE event_date_polls SET stopped_at = NOW() WHERE id = ?', [p.id]);
    assert.deepEqual(await p.vote(BEN, ['0']), { error: 'Voting is closed.' });
    assert.deepEqual(await p.vote(ANA, ['0']), { error: 'Voting is closed.' });
    await D.dropVoter(p.guild, ANA);
    assert.equal((await D.listPolls(G))[0].voters, 40);
});

test('votes and a choice at the same moment: whoever is told "saved" is in, and nobody else', async () => {
    const p = await polled(), crowd = Array.from({ length: 30 }, (_, i) => String(330000000000000000n + BigInt(i)));
    const votes = crowd.map(async (id, i) => { await new Promise((r) => { setTimeout(r, i); }); return [id, await p.vote(id, ['1'])]; });
    await new Promise((r) => { setTimeout(r, 12); });
    const chosen = await p.choose(1);
    assert.equal(chosen.error, undefined);
    const saved = (await Promise.all(votes)).filter(([, r]) => r.dates).map(([id]) => id);
    const [rows] = await pool.query("SELECT discord_user_id AS id FROM steam_game_night_rsvps WHERE night_id = ? AND status = 'in'", [chosen.row.id]);
    assert.deepEqual(rows.map((r) => r.id).sort(), saved.sort());
    const again = await polled(); await again.vote(ANA, ['0', '1']);
    await pool.query('UPDATE event_date_polls SET choosing_at = ? WHERE id = ?', [new Date(), again.id]);
    assert.match((await again.vote(ANA, [])).error, /being chosen right now/);
});

test('one more date does not cost the place in line for another, and an event that never got through goes with its poll', async () => {
    const p = await polled();
    for (const id of [ANA, BEN]) await p.vote(id, ['1']);
    await p.vote(ANA, ['0', '1']);
    assert.deepEqual((await D.listPolls(G))[0].tally[1].who, [ANA, BEN]);
    const { row } = await p.choose(1);
    await pool.query("UPDATE steam_game_nights SET message_id = NULL, problem = 'x' WHERE id = ?", [row.id]);
    await pool.query('UPDATE event_date_polls SET closed_at = NULL WHERE id = ?', [p.id]);
    // Posted again by hand, twice within one second, and cancelled while the card is on its way
    const channel = p.guild.channels.cache.get(CH), send = channel.send, now = Date.now(); let during;
    channel.send = async (m) => { channel.send = send; during = await D.cancelPoll({ guild: p.guild, id: p.id }); throw Object.assign(new Error('no'), { code: 50013, m }); };
    const repost = () => E.repostEvent({ guild: p.guild, userId: ADMIN, id: row.id, now });
    assert.match((await repost()).error, /may not post/);
    assert.match(during.error, /its event is posted/);
    assert.equal((await repost()).error, undefined);
    await pool.query("UPDATE steam_game_nights SET message_id = NULL, problem = 'x' WHERE id = ?", [row.id]);
    assert.equal((await pool.query('SELECT chosen FROM event_date_polls WHERE id = ?', [p.id]))[0][0].chosen, 1, 'the choice stays the choice');
    assert.equal((await D.cancelPoll({ guild: p.guild, id: p.id })).error, undefined);
    const [[left]] = await pool.query('SELECT (SELECT COUNT(*) FROM steam_game_nights WHERE id = ?) + (SELECT COUNT(*) FROM steam_game_night_rsvps WHERE night_id = ?) AS n', [row.id, row.id]);
    assert.equal(Number(left.n), 0);
});

test('chosen by several at once: one event, with those who can in it in the order they said so, and the poll is over', async () => {
    const p = await polled();
    for (const id of [BEN, ANA]) await p.vote(id, ['1']);
    await p.vote(ADMIN, ['0']);
    const all = await Promise.all([1, 2, 3, 4].map(() => p.choose(1, { input: { seats: 1 } })));
    assert.equal(all.filter((r) => r.row).length, 1, JSON.stringify(all));
    const [events] = await pool.query('SELECT * FROM steam_game_nights WHERE guild_id = ?', [G]);
    assert.deepEqual([events.length, events[0].poll_id, events[0].starts_at.getTime()], [1, p.id, SECOND]);
    const [listed] = await E.listEvents(G);
    assert.deepEqual([listed.seated.map((a) => a.id), listed.waiting.map((a) => a.id)], [[BEN], [ANA]]);
    const [[poll]] = await pool.query('SELECT * FROM event_date_polls WHERE id = ?', [p.id]);
    assert.ok(poll.closed_at && poll.stopped_at && !poll.choosing_at);
    assert.match((await D.cancelPoll({ guild: p.guild, id: p.id })).error, /is over/);
    await pool.query('UPDATE event_date_polls SET closed_at = NULL WHERE id = ?', [p.id]);
    assert.match((await D.cancelPoll({ guild: p.guild, id: p.id })).error, /its event is posted/, 'not even when the poll does not know it yet');
    assert.match((await p.choose(0)).error, /chosen already/);
    const bots = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, p.guild]]) } }) };
    await D.runDatePolls({ botManager: bots });
    assert.deepEqual(await D.listPolls(G), [], 'the minute job closes it');
});

test('voting closes and an unchosen poll ends by the minute job', async () => {
    const p = await polled(), bots = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, p.guild]]) } }) };
    await D.runDatePolls({ botManager: bots, now: FIRST - HOUR });
    assert.ok((await D.listPolls(G))[0].stopped_at);
    assert.match(p.posts[1].content, /Nobody voted/);
    await D.runDatePolls({ botManager: bots, now: FIRST - HOUR });
    assert.equal(p.posts.length, 2, 'told once');
    await pool.query('UPDATE event_date_polls SET host_told_at = NULL WHERE id = ?', [p.id]);   // it had stopped before the message
    await Promise.all([1, 2].map(() => D.runDatePolls({ botManager: bots, now: FIRST - HOUR })));
    assert.equal(p.posts.length, 3);
    await D.runDatePolls({ botManager: bots, now: SECOND });
    assert.deepEqual(await D.listPolls(G), []);
});

test('the calendar: found by its secret, changed events count up, and the old address ends', async () => {
    const { guild } = world();
    const made = await E.createEvent({ guild, userId: ADMIN, input: { title: 'Raid night', start: at(FIRST), channel_id: CH } });
    await E.editEvent({ guild, userId: ADMIN, id: made.row.id, input: { title: 'Big raid', start: at(SECOND), channel_id: CH } });
    const token = async () => /(\w+)\.ics$/.exec((await C.calendarLink(G)).url)[1];
    await C.newCalendarLink(G); const old = await token();
    const text = await C.calendarFor(old, { nameOf: () => 'Test' });
    assert.match(text, /\r\nSEQUENCE:1\r\n/); assert.match(text, /\r\nSUMMARY:Big raid\r\n/);
    await C.newCalendarLink(G);
    assert.equal(await C.calendarFor(old), null);
    assert.ok(await C.calendarFor(await token()));
    await pool.query('INSERT INTO guilds (guild_id, left_at) VALUES (?, NOW()) ON DUPLICATE KEY UPDATE left_at = NOW()', [G]);
    assert.equal(await C.calendarFor(await token()), null, 'the bot has left');
    await pool.query('UPDATE guilds SET left_at = NULL WHERE guild_id = ?', [G]);
    assert.ok(await C.calendarFor(await token()));
    await pool.query('DELETE FROM guilds WHERE guild_id = ?', [G]);
    await C.dropCalendarLink(G);
    assert.equal(await C.calendarLink(G), null);
});

test('the votes go with their poll, and the migration can be run again, taken back and made once more', async () => {
    const p = await polled(); await p.vote(ANA, ['0']);
    await pool.query(deleteChildrenSql('event_date_votes', 'guild_id'), [G]);
    assert.equal((await D.listPolls(G))[0].voters, 0);
    await clean();
    await up(pool); await down(pool); await down(pool); await up(pool);
    const [columns] = await pool.query("SHOW COLUMNS FROM steam_game_nights WHERE Field IN ('poll_id', 'revision', 'changed_at')");
    assert.equal(columns.length, 3);
});
