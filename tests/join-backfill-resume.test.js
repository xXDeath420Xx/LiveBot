// Pending join-gate backfills (core/join-backfill-resume.js): each bot runs the rejoin-limit and alt-detection
// backfills its own servers still owe, skips servers it does not serve, and one failure does not stop the rest.
// The database and both backfills are fakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pendingBackfills, resumePendingBackfills } from '../core/join-backfill-resume.js';

const A = '200000000000000001';
const B = '200000000000000002';
const C = '200000000000000003';
const quiet = { info() {}, warn() {} };

function client(ids) {
    return { guilds: { cache: new Map(ids.map((id) => [id, { id }])) } };
}

function fakeQuery(rows) {
    const calls = [];
    const query = async (sql, params) => {
        calls.push(params[0]);
        return [rows.filter((r) => params[0].includes(r.guild_id))];
    };
    return { query, calls };
}

test('pending backfills: only the servers asked about, with which backfill each still owes', async () => {
    const { query, calls } = fakeQuery([
        { guild_id: A, rejoin: 1, alt: 0 },
        { guild_id: B, rejoin: 0, alt: 1 },
        { guild_id: C, rejoin: 1, alt: 1 },
    ]);
    const out = await pendingBackfills([A, B], { query });
    assert.deepEqual(out, [{ guildId: A, rejoin: true, alt: false }, { guildId: B, rejoin: false, alt: true }]);
    assert.deepEqual(calls, [[A, B]]);
});

test('pending backfills: a long server list is asked about in chunks of 500', async () => {
    const ids = Array.from({ length: 1201 }, (_, i) => String(300000000000000000n + BigInt(i)));
    const { query, calls } = fakeQuery([]);
    await pendingBackfills(ids, { query });
    assert.deepEqual(calls.map((c) => c.length), [500, 500, 201]);
});

test('resume: runs each pending backfill once, for this bot\'s own servers only', async () => {
    const { query } = fakeQuery([{ guild_id: A, rejoin: 1, alt: 1 }, { guild_id: B, rejoin: 1, alt: 0 }]);
    const ran = [];
    const out = await resumePendingBackfills(client([A, B]), {
        query, log: quiet,
        rejoin: async (g) => { ran.push(['rejoin', g.id]); },
        alt: async (g) => { ran.push(['alt', g.id]); },
    });
    assert.deepEqual(ran, [['rejoin', A], ['alt', A], ['rejoin', B]]);
    assert.equal(out.filter((r) => r.ok).length, 3);
});

test('resume: the default bot skips servers a custom bot serves', async () => {
    const { query, calls } = fakeQuery([{ guild_id: A, rejoin: 1, alt: 0 }, { guild_id: B, rejoin: 1, alt: 0 }]);
    const ran = [];
    await resumePendingBackfills(client([A, B]), {
        query, log: quiet, skip: async (id) => id === B,
        rejoin: async (g) => { ran.push(g.id); }, alt: async () => {},
    });
    assert.deepEqual(calls, [[A]], 'B is not even asked about');
    assert.deepEqual(ran, [A]);
});

test('resume: a failed backfill is reported and the next one still runs', async () => {
    const { query } = fakeQuery([{ guild_id: A, rejoin: 1, alt: 1 }]);
    const ran = [];
    const out = await resumePendingBackfills(client([A]), {
        query, log: quiet,
        rejoin: async () => { throw new Error('Missing Access'); },
        alt: async (g) => { ran.push(g.id); },
    });
    assert.deepEqual(ran, [A]);
    assert.deepEqual(out, [
        { guildId: A, kind: 'rejoin', ok: false, error: 'Missing Access' },
        { guildId: A, kind: 'alt', ok: true },
    ]);
});

test('resume: a bot with no servers asks the database nothing', async () => {
    const { query, calls } = fakeQuery([]);
    assert.deepEqual(await resumePendingBackfills(client([]), { query, log: quiet }), []);
    assert.equal(calls.length, 0);
});
