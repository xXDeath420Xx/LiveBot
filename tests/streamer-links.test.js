/*
 * Which member a streamer is (core/streamer-links.js, migration 630): what somebody claims or what staff type counts in that server and
 * gives the live role there; only the person's own sign-in counts everywhere; roles from Twitch never rest on less than a sign-in or
 * staff's word. The real check, against made-up servers (tests/fixtures/live-posts.js).
 */
import { world, stream, G1, G2, C1, C2, C3, LIVE, ALICE, BOB, MALLORY } from './fixtures/live-posts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const links = await import('../core/streamer-links.js');
const { signUpStream } = await import('../core/stream-signup.js');
const { markDeparted, markReturned } = await import('../core/streamer-departure.js');
const { roleChange, syncGuild } = await import('../jobs/twitch-role-sync-scheduler.js');

const LIVE2 = '100000000000000023';
const alice = { platformUserId: '501', canonicalUsername: 'alice', profileImageUrl: null };
const servers = [{ id: G1, channels: [C1, C2], roles: [LIVE], members: [ALICE, BOB, MALLORY] }, { id: G2, channels: [C3], roles: [LIVE2], members: [ALICE, MALLORY] }];
const followed = (o = {}, o2 = {}) => [
    { subscription_id: 1, guild_id: G1, streamer_id: 1, announcement_channel_id: C1, live_role_id: LIVE, ...o },
    { subscription_id: 2, guild_id: G2, streamer_id: 1, announcement_channel_id: C3, live_role_id: LIVE2, ...o2 }];
const nobody = [{ streamer_id: 1, platform: 'twitch', platform_user_id: '501', username: 'alice' }];
const goLive = async (w) => { w.live.set('alice', stream()); await w.cycle(); return w.did('role+').map(([, who, role]) => [who, role]); };

test('a sign-up in one server makes the member that streamer there and nowhere else', async () => {
    const w = await world({ guilds: servers, streamers: nobody, subscriptions: [followed()[1]] });
    const r = await signUpStream({ guildId: G1, userId: MALLORY, platform: 'twitch', identity: alice, channelId: C1 });
    assert.deepEqual(r, { ok: true, added: true });
    w.t.subscriptions.find((s) => s.guild_id === G1).live_role_id = LIVE;
    assert.deepEqual(await links.serverLink(G1, 1), { userId: MALLORY, source: 'own' });
    assert.deepEqual(await links.serverLink(G2, 1), { userId: null, source: null });
    assert.deepEqual(await goLive(w), [[MALLORY, LIVE]], 'the live role in the first server only');
    assert.equal(w.t.streamers[0].discord_user_id, null, 'nothing is written for all servers');
    // leaving the first server says nothing about the second
    await markDeparted(G2, MALLORY);
    assert.equal(w.t.subscriptions.find((s) => s.guild_id === G2).paused, 0);
    assert.deepEqual(w.unknownSql, []);
});

test('a sign-up never replaces a link, and leaves what staff set up alone', async () => {
    const w = await world({ guilds: servers, streamers: nobody, subscriptions: followed({ linked_user_id: ALICE, link_source: 'staff', announcement_channel_id: C2, paused: 1 }) });
    const refused = await signUpStream({ guildId: G1, userId: MALLORY, platform: 'twitch', identity: alice, channelId: C1 });
    assert.equal(refused.ok, false);
    assert.match(refused.text, /already linked to another member/);
    assert.equal((await signUpStream({ guildId: G1, userId: ALICE, platform: 'twitch', identity: alice, channelId: C1 })).added, false);
    const sub = w.t.subscriptions[0];
    assert.deepEqual([sub.linked_user_id, sub.announcement_channel_id, sub.paused], [ALICE, C2, 1], 'same person, channel and pause');

    // one the sign-up follows itself is switched on again; one that staff removed is not
    Object.assign(sub, { announcement_channel_id: C1, paused: 1 });
    await signUpStream({ guildId: G1, userId: ALICE, platform: 'twitch', identity: alice, channelId: C1 });
    assert.equal(sub.paused, 0);
    Object.assign(sub, { paused: 1, departed_at: new Date(), departed_reason: 'manual' });
    assert.match((await signUpStream({ guildId: G1, userId: ALICE, platform: 'twitch', identity: alice, channelId: C1 })).text, /was taken off the list here\. Ask a moderator/);
    assert.equal(sub.paused, 1);
});

test('saying that a followed stream is yours gives the live role, but your leaving does not end it for the server', async () => {
    const w = await world({ guilds: servers, streamers: nobody, subscriptions: followed() });
    await signUpStream({ guildId: G1, userId: MALLORY, platform: 'twitch', identity: alice, channelId: C1 });
    assert.equal(w.t.subscriptions[0].link_source, 'claim');
    assert.equal(await markDeparted(G1, MALLORY), 0);
    assert.equal(w.t.subscriptions[0].paused, 0);
    // a link staff made does pause it, and coming back undoes that
    Object.assign(w.t.subscriptions[0], { linked_user_id: ALICE, link_source: 'staff' });
    assert.equal(await markDeparted(G1, ALICE), 1);
    assert.equal(await markReturned(G1, ALICE), 1);
});

test('staff change their own server\'s link; everybody else only fills an empty one', async () => {
    const w = await world({ guilds: servers, streamers: nobody, subscriptions: followed() });
    const link = (userId, source, guildId = G1) => links.linkInServer({ guildId, streamerId: 1, userId, source });
    assert.equal((await link(MALLORY, 'name')).ok, true);
    assert.equal((await links.serverLink(G1, 1)).source, 'name');
    await link(MALLORY, 'staff');
    assert.equal((await links.serverLink(G1, 1)).source, 'staff', 'staff said yes to the guess');
    assert.deepEqual(await link(BOB, 'seen'), { ok: false, userId: MALLORY, reason: 'taken' });
    assert.equal((await link(BOB, 'staff')).ok, true);
    assert.equal((await link(null, 'staff')).ok, true);
    assert.deepEqual(await links.serverLink(G1, 1), { userId: null, source: 'none' });
    assert.equal((await link(MALLORY, 'name')).ok, false, 'the guess staff took off does not come back by itself');
    assert.equal((await link(MALLORY, 'claim')).ok, false);
    assert.equal((await link(ALICE, 'staff')).ok, true);
    assert.equal((await link(ALICE, 'name')).ok, true);
    assert.deepEqual(await links.serverLink(G1, 1), { userId: ALICE, source: 'staff' }, 'the same member again changes nothing');
    assert.equal((await link('not an id', 'staff')).userId, null);
    assert.equal((await link(null, 'claim')).ok, false);
    assert.equal(w.t.subscriptions[1].linked_user_id, null, 'the other server was never touched');
    assert.deepEqual(await links.serverLink('100000000000000009', 1), { userId: null, source: null }, 'a server that does not follow them');
});

test('the edit window says who somebody is on all of their accounts, in that server and for nobody else', async () => {
    const accounts = [...nobody, { streamer_id: 2, platform: 'kick', platform_user_id: '77', username: 'alice' }, { streamer_id: 3, platform: 'twitch', platform_user_id: '503', username: 'someone' }];
    const w = await world({ guilds: servers, streamers: accounts, subscriptions: [...followed(), ...[2, 3].map((id) => ({ subscription_id: id + 1, guild_id: G1, streamer_id: id, announcement_channel_id: C1 }))] });
    const all = () => Promise.all([[G1, 1], [G1, 2], [G1, 3], [G2, 1]].map(async ([g, id]) => (await links.serverLink(g, id)).userId));
    const save = (discordUserId, subscriptionIds = ['1', '3', '2', 'x']) => links.linkAccounts(G1, { streamerId: '1', subscriptionIds, discordUserId });
    assert.equal(await save(ALICE), 2);
    assert.deepEqual(await all(), [ALICE, ALICE, null, null], 'subscription 2 is the other server\'s');
    assert.equal(await save(ALICE), 0, 'saved again for another setting: nothing changes');
    assert.equal(await save(null), 2);
    assert.deepEqual([await all(), (await links.serverLink(G1, 2)).source], [[null, null, null, null], 'none']);
    // how a link came about stays when only something else was saved, but saving a guess is saying yes to it
    for (const [source, after] of [['old', 'old'], ['name', 'staff']]) {
        Object.assign(w.t.subscriptions[0], { linked_user_id: BOB, link_source: source });
        await save(BOB, []);
        assert.deepEqual(await links.serverLink(G1, 1), { userId: BOB, source: after });
    }
    assert.deepEqual(w.unknownSql, []);
});

test('a sign-in counts in every server, beats what was typed, and ends when it is taken back', async () => {
    const w = await world({ guilds: servers, streamers: nobody, subscriptions: followed({ linked_user_id: MALLORY, link_source: 'staff' }),
        signIns: [{ platform: 'twitch', account_id: '501', login: 'alice', user_id: ALICE }, { platform: 'kick', account_id: '777', login: 'x', user_id: BOB }] });
    assert.equal(await links.refreshSignIns(), 1);
    assert.equal(await links.refreshSignIns(), 0, 'nothing to do the second time');
    assert.deepEqual(await goLive(w), [[ALICE, LIVE], [ALICE, LIVE2]]);
    assert.deepEqual(await links.linkInServer({ guildId: G1, streamerId: 1, userId: MALLORY, source: 'staff' }), { ok: false, userId: ALICE, reason: 'signed_in' });
    assert.equal(await links.isSignedIn(1, ALICE), true);
    assert.equal(await links.isSignedIn(1, MALLORY), false);
    w.t.sign_ins.length = 0;
    await links.refreshSignIns();
    assert.deepEqual([(await links.serverLink(G1, 1)).userId, (await links.serverLink(G2, 1)).userId], [MALLORY, null], 'each server is back to its own link');
});

test('links from before keep working where they work, and count nowhere new', async () => {
    const w = await world({ guilds: servers, streamers: [{ ...nobody[0], discord_user_id: ALICE }], subscriptions: [followed()[0]] });
    assert.equal((await links.serverLink(G1, 1)).userId, ALICE, 'also before they are copied');
    await w.sm.performCycleSetup(w.main, { isFirstPass: true });
    assert.deepEqual([w.t.subscriptions[0].linked_user_id, w.t.subscriptions[0].link_source, w.t.streamers[0].discord_link_source], [ALICE, 'old', 'old']);
    w.t.subscriptions.push({ ...w.t.subscriptions[0], ...followed()[1], linked_user_id: null, link_source: null });   // a second server follows them now
    assert.deepEqual(await goLive(w), [[ALICE, LIVE]]);
    await links.linkInServer({ guildId: G1, streamerId: 1, userId: null, source: 'staff' });
    assert.equal(await links.adoptOldLinks(), 0, 'copied once: what staff cleared stays cleared');
    assert.equal((await links.serverLink(G1, 1)).userId, null);
});

test('a database without migration 630: one link for all, never written over', async () => {
    const w = await world({ guilds: servers, streamers: nobody, subscriptions: followed(), linkColumns: false });
    assert.equal((await links.linkInServer({ guildId: G1, streamerId: 1, userId: ALICE, source: 'claim' })).ok, true);
    assert.equal((await links.linkInServer({ guildId: G2, streamerId: 1, userId: MALLORY, source: 'claim' })).ok, false);
    assert.equal(w.t.streamers[0].discord_user_id, ALICE);
    assert.deepEqual(await goLive(w), [[ALICE, LIVE], [ALICE, LIVE2]]);
});

test('a moderator or VIP role is given on a sign-in or on staff\'s word, never on a guess', () => {
    const on = (o) => roleChange({ onTwitch: true, hasRole: false, trusted: false, wasOnTwitch: false, ...o });
    assert.equal(on({ trusted: true }), 'add');
    assert.equal(on({}), null);
    assert.equal(on({ hasRole: true }), null, 'who has it on a guess keeps it');
    const off = (o) => roleChange({ onTwitch: false, hasRole: true, trusted: false, wasOnTwitch: false, ...o });
    assert.equal(off({ trusted: true }), 'remove');
    assert.equal(off({ wasOnTwitch: true }), 'remove', 'Twitch took it: so do we, as before');
    assert.equal(off({}), null, 'a guess takes no role that staff gave by hand');
});

test('the role sync over a server: only the known one gets the role', async () => {
    const MOD = '100000000000000024';
    const w = await world({ guilds: [{ id: G1, channels: [C1], roles: [MOD], members: [ALICE, BOB, MALLORY] }], streamers: nobody, subscriptions: [followed({ linked_user_id: MALLORY, link_source: 'staff' })[0]] });
    const { default: encryption } = await import('../utils/encryption.js');
    const { default: axios } = await import('axios');
    const mods = ['501', '502', '503', '504'];
    axios.get = async (url) => ({ data: { data: url.includes('moderators') ? mods.map((user_id) => ({ user_id })) : [] } });
    const link = (discord_user_id, twitch_user_id, link_source) => ({ guild_id: G1, discord_user_id, twitch_user_id, twitch_username: `t${twitch_user_id}`, link_source });
    w.t.community_twitch_links.push(link(BOB, '502', 'guess'), link(ALICE, '503', 'presence'));
    const config = { guild_id: G1, broadcaster_twitch_id: '9', broadcaster_twitch_username: 'caster', broadcaster_token: JSON.stringify(encryption.encrypt('x')), mod_role_id: MOD };
    await syncGuild(config);
    assert.deepEqual(w.calls, [], 'a guess, a status Discord showed and the streamer list are not enough');
    assert.deepEqual((await links.twitchMemberLinks(G1)).map((l) => [l.discord_user_id, l.kind, l.trusted]), [[ALICE, 'seen', false], [MALLORY, 'streamer', false], [BOB, 'guess', false]]);

    w.t.community_twitch_links[0].link_source = 'admin';                                      // staff confirm Bob
    w.t.sign_ins.push({ platform: 'twitch', account_id: '503', login: 't503', user_id: ALICE });  // Alice signs in, in whatever server
    await syncGuild(config);
    assert.deepEqual(w.calls, [['role+', BOB, MOD], ['role+', ALICE, MOD]]);
    assert.deepEqual(w.unknownSql.filter((q) => !q.startsWith('UPDATE twitch_role_sync_config')), []);
});

test('nothing writes a link for all servers any more', () => {
    const dirs = ['core', 'jobs', 'events', 'utils', 'interactions', 'commands', 'handlers', 'services', 'dashboard/routes', 'dashboard/services'];
    const files = dirs.flatMap((d) => fs.readdirSync(new URL(`../${d}`, import.meta.url), { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => `${d}/${f}`)).concat('dashboard/server.js', 'index.js');
    const bad = files.filter((f) => f !== 'core/streamer-links.js' && !f.includes('node_modules')).filter((f) => {
        const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
        return /UPDATE streamers SET[^`'"]*discord_user_id\s*=/.test(src) || /INSERT (IGNORE )?INTO streamers \([^)]*discord_user_id/.test(src);
    });
    assert.deepEqual(bad, []);
});
