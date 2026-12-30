/* "Rescan live" also finds members who are live and not on the server's list (core/live-members.js). */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { liveMembersNotFollowed, rescanServer, membersText } from '../core/live-members.js';

const G = '100000000000000001';
const id = (n) => String(200000000000000000n + BigInt(n));
const link = (n) => ({ discord_user_id: id(n), twitch_username: `Streamer${n}`, twitch_user_id: String(900 + n) });
const on = (viewers) => ({ title: 'Hello', game_name: 'Chess', viewer_count: viewers });
const guild = (...present) => ({ members: { fetch: async ({ user }) => new Map(user.filter((u) => present.map(id).includes(u)).map((u) => [u, { displayName: `Name ${u.slice(-1)}` }])) } });
const no = async () => false;
const find = (rows, answers, o = {}) => liveMembersNotFollowed(G, o.guild ?? guild(1, 2, 3, 4), { db: { execute: async () => [rows] }, ask: async () => new Map(Object.entries(answers)), blocked: no, userBlocked: no, ...o });

test('live members come back, most watched first; offline ones and members who left do not', async () => {
    const r = await find([link(1), link(2), link(3), link(9)], { streamer1: on(5), streamer2: null, streamer3: on(50), streamer9: on(99) });
    assert.deepEqual(r.live.map((x) => [x.login, x.name, x.viewers, x.userId]), [['streamer3', 'Name 3', 50, id(3)], ['streamer1', 'Name 1', 5, id(1)]]);
    assert.deepEqual([r.known, r.noAnswer], [3, 0]);
});

test('no answer from Twitch is said, and is not "offline"', async () => {
    const r = await find([link(1), link(2)], { streamer2: null });
    assert.deepEqual([r.known, r.noAnswer, r.live.length], [2, 1, 0]);
});

test('a blocked streamer is not offered, by account or by member', async () => {
    const answers = { streamer1: on(1), streamer2: on(2), streamer3: on(3) };
    const r = await find([link(1), link(2), link(3)], answers, { blocked: async (_g, a) => a.username === 'streamer1', userBlocked: async (_g, u) => u === id(2) });
    assert.deepEqual(r.live.map((x) => x.login), ['streamer3']);
});

test('without the member list everybody known here is asked about', async () => {
    const r = await find([link(1)], { streamer1: on(1) }, { guild: {} });
    assert.deepEqual(r.live.map((x) => [x.login, x.name]), [['streamer1', null]]);
});

test('an empty list still finds the members, and the bot is asked to look first', async () => {
    const order = [];
    const r = await rescanServer(G, {}, { lookMs: 0, look: () => order.push('look'), rescan: async () => { order.push('list'); return { scope: 0 }; }, members: async () => { order.push('members'); return { known: 1, noAnswer: 0, live: [] }; } });
    assert.deepEqual([order, r.scope, r.members.known], [['look', 'list', 'members'], 0, 1]);
});

test('when the members cannot be checked, the result of the list stays', async () => {
    const r = await rescanServer(G, {}, { lookMs: 0, look() {}, rescan: async () => ({ scope: 4, announced: 1 }), members: async () => { throw new Error('db'); } });
    assert.deepEqual(r, { scope: 4, announced: 1, members: null });
    assert.match(membersText(null), /could not be checked/);
});

test('the text for the commands is short enough for Discord', () => {
    const live = Array.from({ length: 40 }, (_, i) => ({ userId: id(i), login: 'x'.repeat(25) }));
    const text = membersText({ live });
    assert.match(text, /and 25 more$/); assert.ok(text.split('\n').length === 16);
    assert.equal(membersText({ live: [] }), '');
});

test('saving a rule looks at everybody again, whatever was seen in the half hour before', () => {
    const src = fs.readFileSync(new URL('../events/presenceUpdate.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const scan = src.slice(src.indexOf('export async function scanGuildForActiveStreamers'), src.indexOf('export async function scanForActiveStreamers'));
    assert.match(scan, /autoRegisterStreamer\(null, member\.presence, \{ asked: true \}\)/);
    assert.equal(src.match(/if \(!asked && lastCheck/g).length, 2);
});
