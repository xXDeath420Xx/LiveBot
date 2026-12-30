import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection, Options } from 'discord.js';
import { MEMBERS_IN_MEMORY, everyone, holdersOf } from '../core/all-members.js';
import { createSnapshot } from '../utils/backup-utils.js';
import { readGuildState } from '../core/backup-restore.js';
import { fakeGuild } from './fixtures/fake-discord-guild.js';

/*
 * COM-3: a bot keeps 200 members of a server in memory, also right after fetching all of them. Code that read
 * guild.members.cache after a fetch worked with 200 of 319 people: backups, counts, "nobody has this role".
 */

const MOD = '200000000000000001';
/** A server whose member memory drops what does not fit, like the bots' (core/bot-manager.js), and a fetch that returns everyone. */
function bigServer(size, { limit = MEMBERS_IN_MEMORY, fail = false } = {}) {
    const g = fakeGuild({ roles: [{ id: MOD, name: 'Mod', position: 5 }] });
    const mod = g.roles.cache.get(MOD);
    const cache = Options.cacheWithLimits({ GuildMemberManager: limit })({ name: 'GuildMemberManager' }, null, { name: 'GuildMemberManager' });
    const all = new Collection(Array.from({ length: size }, (_, i) => {
        const id = String(500000000000000000n + BigInt(i));
        return [id, { id, displayName: `m${i}`, nickname: null, joinedAt: null, user: { id, username: `m${i}`, bot: i % 10 === 0 },
            roles: { cache: new Collection(i % 2 ? [[MOD, mod]] : []) } }];
    }));
    g.memberCount = size;
    g.fetches = 0;
    g.members = { cache, me: g.members.me, async fetch() {
        g.fetches++;
        if (fail) throw new Error('Members did not arrive in time');
        for (const [id, m] of all) cache.set(id, m);
        return all;
    } };
    Object.assign(g, { client: { user: { id: '9' } }, iconURL: () => null, bannerURL: () => null, splashURL: () => null });
    return g;
}

test('the list a fetch returns is used, not what the memory kept of it', async () => {
    const g = bigServer(319);
    const { members, complete } = await everyone(g);
    assert.equal(g.members.cache.size, 200, 'the memory holds 200, as in the bots');
    assert.equal(members.size, 319);
    assert.equal(complete, true);
    assert.equal(holdersOf(members, MOD).length, 159);
});

test('a small server is not fetched, callers at one moment share a fetch, and a fresh list is reused when allowed', async () => {
    const small = bigServer(50);
    await small.members.fetch(); small.fetches = 0;
    assert.equal((await everyone(small)).members.size, 50);
    assert.equal(small.fetches, 0);
    const g = bigServer(319);
    await Promise.all([everyone(g), everyone(g), everyone(g)]);
    assert.equal(g.fetches, 1);
    await everyone(g, { freshMs: 60_000 });
    assert.equal(g.fetches, 1);
    await everyone(g);
    assert.equal(g.fetches, 2);
});

test('when Discord does not send the list, that is said', async () => {
    const g = bigServer(319, { fail: true });
    assert.equal((await everyone(g)).complete, false);
});

test('a backup holds every member and every holder of a role; one without the list says so', async () => {
    const snap = await createSnapshot(bigServer(319));
    assert.equal(snap.discord.members.length, 319);
    assert.equal(snap.discord.memberRoles[MOD].length, 159);
    assert.equal(snap.discord.members.filter(m => m.roles.includes(MOD)).length, 159);
    assert.equal(snap.meta.membersComplete, true);
    assert.equal((await createSnapshot(bigServer(319, { fail: true }))).meta.membersComplete, false);
});

test('a restore knows everybody who is in the server, so all of them get their roles back', async () => {
    const state = await readGuildState(bigServer(319));
    assert.equal(state.members.size, 319);
});
