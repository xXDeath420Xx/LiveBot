import './fixtures/test-log-dir.js';
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

/*
 * "Apply to join": in a server where the bot may not read the applications, the page names the missing permission and the job asks
 * once an hour instead of every three minutes, or at once when the bot's permissions changed.
 */
const G = '100000000000000001';
const saved = {};
const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql, p = []) => {
    if (/FROM guild_bot_mapping/.test(sql)) return [[], []];
    if (/INSERT INTO guild_join_request_sync/.test(sql)) saved.last = p.length > 1 ? p[1] : null;
    return [[], []];
};
after(async () => { mock.timers.reset(); Object.assign(pool, real); delete global.botManager; await pool.end().catch(() => {}); });

const { runJoinRequestSync } = await import('../jobs/join-request-sync.js');
const { missingPermission } = await import('../core/join-request-tracker.js');

let asked = 0;
let refuse = true;
const me = { permissions: new PermissionsBitField([P.SendMessages]) };
const guild = {
    id: G, features: ['MEMBER_VERIFICATION_MANUAL_APPROVAL'], members: { me },
    client: { rest: { get: async () => { asked++; if (refuse) throw Object.assign(new Error('Missing Permissions'), { code: 50013, status: 403 }); return { guild_join_requests: [] }; } } },
};
global.botManager = { allClientEntries: () => [['bot', { guilds: { cache: new Map([[G, guild]]) } }]] };

test('the refusal names the permission, and the next question waits an hour', async () => {
    mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
    await runJoinRequestSync();
    assert.equal(asked, 1);
    assert.match(saved.last, /^The bot needs the Kick Members \("Kick, Approve, and Reject Members" in Discord\) permission to read the applications\./);
    for (let i = 0; i < 19; i++) { mock.timers.tick(3 * 60_000); await runJoinRequestSync(); }
    assert.equal(asked, 1, '57 minutes later');
    mock.timers.tick(3 * 60_000);
    await runJoinRequestSync();
    assert.equal(asked, 2, 'after an hour');
});

test('when the bot gets the permission it asks at once and goes back to every three minutes', async () => {
    me.permissions = new PermissionsBitField([P.SendMessages, P.KickMembers]);
    refuse = false;
    mock.timers.tick(3 * 60_000);
    await runJoinRequestSync();
    assert.equal(asked, 4, 'approved and rejected');
    assert.equal(saved.last, null, 'the error is gone');
    mock.timers.tick(3 * 60_000);
    await runJoinRequestSync();
    assert.equal(asked, 6);
});

test('other errors are left as they are', () => {
    assert.equal(missingPermission(guild, new Error('socket hang up')), null);
    assert.match(missingPermission(guild, { code: 50001 }), /Manage Server/, 'Kick Members is there already');
});
