import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

/*
 * Auto-track review fixes (after 2ca4bbb), against a stubbed pool: no query reaches MariaDB, nothing reaches Discord.
 *   - Twitch auto-track on a mapping that also tracks YouTube/Kick is not blocked by the member's Kick/YouTube
 *     subscription (only Twitch or team ones count); every other mapping keeps "any subscription blocks"
 *   - a member blocked by Discord account is never Twitch auto-tracked
 *   - linked platforms synced by auto-track get the mapping's live role and stream-end setting; self-promo keeps its
 *     defaults; a blocked account is not synced
 *   - the Kick sweep: no REST fetches when the member list is fully cached, a capped sweep moves on to the next
 *     candidates, a duplicate insert does not stop the sweep, Discord-id blocks apply, a custom-bot server is
 *     skipped by the main bot
 */
const { default: pool } = await import('../utils/db.js');
const { syncLinkedPlatforms, syncSubscriptionOptions } = await import('../core/streamer-sync.js');
const { sweepLinkedKick } = await import('../core/auto-track-platforms.js');
const { twitchSkipScope, rotate } = await import('../core/auto-track-rules.js');
const presence = (await import('../events/presenceUpdate.js')).default;
const { ActivityType } = await import('discord.js');

// ── a tiny in-memory database ──
// streamers.discord_user_id here is somebody who signed in to that account (core/streamer-links.js): it counts in every server.
const db = { streamers: [], subs: [], blocklist: [], autoTrack: [], botMapping: new Set(), dupOnce: new Set(), seen: [] };
let nextId = 1000;
const flat = (q) => String(q).replace(/\s+/g, ' ').trim();
const streamer = (id) => db.streamers.find(s => s.streamer_id === id);
const subsWithStreamer = (guildId) => db.subs.filter(s => s.guild_id === guildId).map(s => ({ sub: s, st: streamer(s.streamer_id) || {} }));
// tracking_origin defaults to 'unknown' in the real table, as here.
const who = ({ sub, st }) => st.discord_user_id || sub.linked_user_id || null;
const LINK = /COALESCE\(IF\((\w+)\.discord_link_source = 'signin', \1\.discord_user_id, NULL\), \w+\.linked_user_id, IF\(\1\.discord_link_source IS NULL, NULLIF\(\1\.discord_user_id, ''\), NULL\)\)/g;
const handAdded = (sub) => (sub.tracking_origin ?? 'unknown') !== 'member' && !sub.team_subscription_id && !sub.departed_at;

function answer(q, p = []) {
    const s = flat(q).replace(LINK, 'LINK');
    db.seen.push(s);
    // core/streamer-links.js
    if (/^SHOW COLUMNS FROM subscriptions LIKE 'linked_user_id'/.test(s)) return [[{ Field: 'linked_user_id' }]];
    if (/FROM stream_platform_accounts/.test(s)) {
        return [db.streamers.filter(r => r.discord_user_id && r.platform !== 'tiktok').map(r => ({ platform: r.platform, account_id: r.platform_user_id, login: r.username, user_id: r.discord_user_id }))];
    }
    if (/^SELECT LINK AS user_id/.test(s)) return [subsWithStreamer(p[0]).filter(({ sub }) => sub.streamer_id === p[1]).map(r => ({ user_id: who(r), source: r.st.discord_user_id ? 'signin' : r.sub.link_source }))];
    if (/^UPDATE subscriptions SET linked_user_id = \?/.test(s)) {
        for (const sub of db.subs) if (sub.guild_id === p[2] && sub.streamer_id === p[3]) Object.assign(sub, { linked_user_id: p[0], link_source: p[1] });
        return [{ affectedRows: 1 }];
    }
    if (/FROM guild_streamer_blocklist/.test(s)) return [db.blocklist];
    if (/SELECT bot_id FROM guild_bot_mapping/.test(s)) return [db.botMapping.has(p[0]) ? [{ bot_id: 'x' }] : []];
    if (/^SELECT \* FROM guild_streamer_auto_track WHERE guild_id = \?/.test(s)) return [db.autoTrack.filter(c => c.guild_id === p[0])];
    // presenceUpdate (Twitch)
    if (/^SELECT platform_user_id FROM streamers WHERE platform = \? AND LOWER\(username\) = \?/.test(s)
        || /^SELECT streamer_id FROM streamers WHERE platform = \? AND LOWER\(username\) = \?/.test(s)) {
        return [db.streamers.filter(r => r.platform === p[0] && r.username.toLowerCase() === p[1])];
    }
    if (/^INSERT INTO community_twitch_links/.test(s) || /^UPDATE streamers/.test(s)) return [{ affectedRows: 1 }];
    // utils/hand-added-subscription.js: set up by hand = not automatic ('member'), not a team's, not removed
    if (/^SELECT sub\.subscription_id FROM subscriptions sub JOIN streamers s .* LINK = \? AND sub\.tracking_origin <> 'member'/.test(s)) {
        return [subsWithStreamer(p[0]).filter((r) => who(r) === p[1] && handAdded(r.sub)).map(({ sub }) => sub)];
    }
    if (/^SELECT sub\.subscription_id FROM subscriptions sub JOIN streamers s .* LINK = \?/.test(s)) {
        const onlyTwitch = s.includes("s.platform = 'twitch' OR sub.team_subscription_id IS NOT NULL");
        return [subsWithStreamer(p[0]).filter(({ sub, st }) => who({ sub, st }) === p[1]
            && (!onlyTwitch || st.platform === 'twitch' || sub.team_subscription_id)).map(({ sub }) => sub)];
    }
    if (/^SELECT sub\.subscription_id FROM subscriptions sub JOIN streamers s .* s\.platform = 'twitch' AND LOWER\(s\.username\) = \?/.test(s)) {
        return [subsWithStreamer(p[0]).filter(({ st }) => st.platform === 'twitch' && st.username.toLowerCase() === p[1]).map(({ sub }) => sub)];
    }
    // streamer-sync / self-promo-handler
    if (/^SELECT DISTINCT s\.platform, s\.username, s\.platform_user_id FROM subscriptions sub JOIN streamers s .* LINK = \?/.test(s)) return [subsWithStreamer(p[0]).filter(r => who(r) === p[1]).map(({ st }) => st)];
    if (/^SELECT platform, username, platform_user_id FROM streamers WHERE platform_user_id IN \(\?\)/.test(s)) return [db.streamers.filter(r => p[0].includes(r.platform_user_id))];
    if (/FROM community_twitch_links/.test(s)) return [[]];
    if (/^SELECT DISTINCT st\.platform FROM subscriptions s JOIN streamers st/.test(s)) {
        return [subsWithStreamer(p[0]).filter(r => who(r) === p[1]).map(({ st }) => ({ platform: st.platform }))];
    }
    if (/^SELECT sub\.team_subscription_id FROM subscriptions/.test(s)) return [[]];
    if (/^SELECT COALESCE\(sub\.announcement_channel_id/.test(s)) {
        return [subsWithStreamer(p[0]).filter(({ st }) => st.platform === p[1] && st.platform_user_id === p[2]).map(() => ({ channel_id: 'x' }))];
    }
    if (/^SELECT streamer_id, platform_user_id FROM streamers WHERE platform = \? AND \(platform_user_id = \? OR username = \?\)/.test(s)) {
        return [db.streamers.filter(r => r.platform === p[0] && (r.platform_user_id === p[1] || r.username === p[2]))];
    }
    if (/^INSERT INTO streamers/.test(s)) {
        const id = nextId++;
        db.streamers.push({ streamer_id: id, platform: p[0], platform_user_id: p[1], username: p[2] });
        return [{ insertId: id }];
    }
    if (/^SELECT subscription_id, team_subscription_id FROM subscriptions WHERE guild_id = \? AND streamer_id = \?/.test(s)
        || /^SELECT subscription_id FROM subscriptions WHERE guild_id = \? AND streamer_id = \?/.test(s)) {
        return [db.subs.filter(r => r.guild_id === p[0] && r.streamer_id === p[1])];
    }
    if (/^INSERT INTO subscriptions \(guild_id, streamer_id, announcement_channel_id, live_role_id, delete_on_end, edit_on_end, team_subscription_id, tracking_origin\)/.test(s)) {
        db.subs.push({ subscription_id: nextId++, guild_id: p[0], streamer_id: p[1], announcement_channel_id: p[2], live_role_id: p[3], delete_on_end: p[4], edit_on_end: p[5], team_subscription_id: p[6], tracking_origin: p[7], via: 'self-promo' });
        return [{ insertId: nextId }];
    }
    if (/^INSERT INTO subscriptions \(guild_id, streamer_id, announcement_channel_id, live_role_id, delete_on_end, edit_on_end, tracking_origin\)/.test(s)) {
        if (db.dupOnce.delete(p[1])) { const e = new Error('Duplicate entry'); e.code = 'ER_DUP_ENTRY'; throw e; }
        db.subs.push({ subscription_id: nextId++, guild_id: p[0], streamer_id: p[1], announcement_channel_id: p[2], live_role_id: p[3], delete_on_end: p[4], edit_on_end: p[5], team_subscription_id: null, tracking_origin: 'member', via: 'auto-track' });
        return [{ insertId: nextId }];
    }
    // Kick sweep
    if (/^SELECT streamer_id, username, platform_user_id FROM streamers WHERE platform = 'kick' AND platform_user_id IN \(\?\)/.test(s)) return [db.streamers.filter(r => r.platform === 'kick' && p[0].includes(r.platform_user_id))];
    if (/^SELECT DISTINCT LINK AS discord_user_id FROM subscriptions sub JOIN streamers s/.test(s)) {
        const alsoHandAdded = s.includes("sub.tracking_origin <> 'member' AND sub.departed_at IS NULL");
        return [subsWithStreamer(p[0]).filter(({ sub, st }) => who({ sub, st }) && (st.platform === 'kick' || sub.team_subscription_id
            || (alsoHandAdded && (sub.tracking_origin ?? 'unknown') !== 'member' && !sub.departed_at))).map(r => ({ discord_user_id: who(r) }))];
    }
    if (/^SELECT DISTINCT streamer_id FROM subscriptions WHERE guild_id = \?/.test(s)) return [db.subs.filter(r => r.guild_id === p[0]).map(r => ({ streamer_id: r.streamer_id }))];
    if (/^SELECT platform, platform_user_id, username FROM streamers WHERE streamer_id = \?/.test(s)) return [db.streamers.filter(r => r.streamer_id === Number(p[0]))];
    return [[]];
}
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
pool.execute = async (q, p) => answer(q, p);
pool.query = async (q, p) => answer(q, p);
pool.getConnection = async () => ({ query: async (q, p) => answer(q, p), execute: async (q, p) => answer(q, p), release() {} });
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

// Guilds, members, ids. The block list is read once and cached for a minute, so it is set up front.
const G_TW = '910000000000000001', G_TW2 = '910000000000000002', G_SYNC = '910000000000000003', G_SYNC2 = '910000000000000004';
const G_KICK = '910000000000000005', G_ROT = '910000000000000006', G_CUSTOM = '910000000000000007', G_TW3 = '910000000000000008';
const U = (n) => `92000000000000${String(n).padStart(4, '0')}`;
const LIVE = '930000000000000001', CH = '940000000000000001', ROLE = '950000000000000001';
db.blocklist.push(
    { id: 1, guild_id: G_SYNC, platform: 'kick', platform_user_id: 'k-blocked', username: 'blockedkick', streamer_discord_id: null },
    { id: 2, guild_id: G_KICK, platform: 'kick', platform_user_id: null, username: 'whoever', streamer_discord_id: U(13) },
    { id: 3, guild_id: G_TW3, platform: 'twitch', platform_user_id: null, username: 'someoneelse', streamer_discord_id: U(4) },
);

function fakeMember(id, roleIds = []) {
    const roles = new Set(roleIds);
    return {
        id, user: { id, tag: `user${id}`, bot: false },
        roles: { cache: { has: (r) => roles.has(r) }, add: async (r) => { roles.add(r.id || r); } },
    };
}
function fakeGuild(id, members, { memberCount = members.length } = {}) {
    const cache = new Map(members.map(m => [m.id, m]));
    const fetched = [];
    return {
        id, memberCount, fetched,
        members: { cache, fetch: async (uid) => { fetched.push(uid); return cache.get(uid) || null; } },
        roles: { cache: new Map([['sr', { id: 'sr', name: 'Twitch Streamer', managed: false }]]) },
    };
}
const clientFor = (guilds, extra = {}) => ({ guilds: { cache: new Map(guilds.map(g => [g.id, g])) }, isDefaultBot: false, ...extra });

async function twitchGoLive(guild, member, login) {
    const client = clientFor([guild]);
    const newPresence = {
        guild, client, member, user: member.user, status: 'online',
        activities: [{ type: ActivityType.Streaming, name: 'Twitch', url: `https://www.twitch.tv/${login}` }],
    };
    await presence.execute(null, newPresence);
}
const twitchSubsOf = (guildId, userId) => subsWithStreamer(guildId).filter(({ st }) => st.platform === 'twitch' && st.discord_user_id === userId);

test('pure: skip scope and rotation', () => {
    assert.equal(twitchSkipScope({}), 'any', 'old mappings: any subscription blocks, as before');
    assert.equal(twitchSkipScope({ track_kick: 1 }), 'twitch');
    assert.equal(twitchSkipScope({ track_youtube: '1' }), 'twitch');
    assert.deepEqual(rotate([1, 2, 3, 4], 1), [2, 3, 4, 1]);
    assert.deepEqual(rotate([1, 2, 3], 5), [3, 1, 2]);
    assert.deepEqual(rotate([], 3), []);
    assert.deepEqual(syncSubscriptionOptions({}), {}, 'self-promo passes nothing: its defaults stay');
    assert.deepEqual(syncSubscriptionOptions({ liveRoleId: LIVE, deleteOnEnd: 1, editOnEnd: 0 }), { liveRoleId: LIVE, deleteOnEnd: 1, editOnEnd: 0 });
    assert.deepEqual(syncSubscriptionOptions({ liveRoleId: null, deleteOnEnd: false }), { deleteOnEnd: 0 });
});

test('Twitch: a Kick-tracking mapping is not blocked by the member\'s auto-tracked Kick', async () => {
    const m = fakeMember(U(1));
    db.autoTrack.push({ auto_id: 1, guild_id: G_TW, role_id: null, announcement_channel_id: CH, live_role_id: LIVE, delete_on_end: 1, edit_on_end: 0, min_level: 0, enabled: 1, track_kick: 1 });
    db.streamers.push({ streamer_id: 1, platform: 'twitch', platform_user_id: 't1', username: 'twone', discord_user_id: U(1) });
    db.streamers.push({ streamer_id: 2, platform: 'kick', platform_user_id: 'k1', username: 'kone', discord_user_id: U(1) });
    db.subs.push({ subscription_id: 1, guild_id: G_TW, streamer_id: 2, team_subscription_id: null, tracking_origin: 'member' });   // from the Kick sweep
    await twitchGoLive(fakeGuild(G_TW, [m]), m, 'twone');
    const tw = twitchSubsOf(G_TW, U(1));
    assert.equal(tw.length, 1, 'Twitch subscribed despite the Kick subscription');
    assert.equal(tw[0].sub.live_role_id, LIVE);
});

test('Twitch: a mapping without YouTube/Kick keeps "any subscription blocks" (other servers unchanged)', async () => {
    const m = fakeMember(U(2));
    db.autoTrack.push({ auto_id: 2, guild_id: G_TW2, role_id: null, announcement_channel_id: CH, live_role_id: null, delete_on_end: 1, edit_on_end: 0, min_level: 0, enabled: 1 });
    db.streamers.push({ streamer_id: 3, platform: 'twitch', platform_user_id: 't2', username: 'twtwo', discord_user_id: U(2) });
    db.streamers.push({ streamer_id: 4, platform: 'youtube', platform_user_id: 'UCx', username: 'UCx', discord_user_id: U(2) });
    db.subs.push({ subscription_id: 2, guild_id: G_TW2, streamer_id: 4, team_subscription_id: null });
    await twitchGoLive(fakeGuild(G_TW2, [m]), m, 'twtwo');
    assert.equal(twitchSubsOf(G_TW2, U(2)).length, 0);
});

test('Twitch: a member staff set up by hand on another platform is not announced a second time', async () => {
    // Their TikTok goes to a channel staff picked; a Kick-tracking mapping only counts Twitch for "already tracked",
    // so without the hand-added check their Twitch would land in the mapping's channel as a second announcement.
    const G_HR = '910000000000000009', PICKED = '940000000000000009';
    const m = fakeMember(U(70));
    db.autoTrack.push({ auto_id: 70, guild_id: G_HR, role_id: null, announcement_channel_id: CH, live_role_id: null, delete_on_end: 1, edit_on_end: 0, min_level: 0, enabled: 1, track_kick: 1 });
    db.streamers.push({ streamer_id: 70, platform: 'twitch', platform_user_id: 't70', username: 'tw70', discord_user_id: U(70) });
    db.streamers.push({ streamer_id: 71, platform: 'tiktok', platform_user_id: 'tt71', username: 'tt71', discord_user_id: U(70) });
    db.subs.push({ subscription_id: 70, guild_id: G_HR, streamer_id: 71, announcement_channel_id: PICKED, team_subscription_id: null, tracking_origin: 'external' });
    await twitchGoLive(fakeGuild(G_HR, [m]), m, 'tw70');
    assert.equal(twitchSubsOf(G_HR, U(70)).length, 0, 'left as staff set it up');

    // Removed by staff (departed): it announces nothing, so it does not hold auto-track back. (Another member:
    // presenceUpdate checks each member once per 30 minutes.)
    const gone = fakeMember(U(72));
    db.streamers.push({ streamer_id: 72, platform: 'twitch', platform_user_id: 't72', username: 'tw72', discord_user_id: U(72) });
    db.streamers.push({ streamer_id: 73, platform: 'tiktok', platform_user_id: 'tt73', username: 'tt73', discord_user_id: U(72) });
    db.subs.push({ subscription_id: 72, guild_id: G_HR, streamer_id: 73, announcement_channel_id: PICKED, team_subscription_id: null, tracking_origin: 'external', departed_at: '2026-12-01 00:00:00' });
    await twitchGoLive(fakeGuild(G_HR, [gone]), gone, 'tw72');
    assert.equal(twitchSubsOf(G_HR, U(72)).length, 1);
});

test('Kick sweep: a member set up by hand on any platform is skipped; one only auto-tracked still gets Kick', async () => {
    const G_HR2 = '910000000000000010';
    const cfg = { guild_id: G_HR2, role_id: null, announcement_channel_id: CH, track_kick: 1, grant_streamer_role: 0 };
    const hand = fakeMember(U(80)), auto = fakeMember(U(81));
    db.streamers.push(
        { streamer_id: 80, platform: 'twitch', platform_user_id: 't80', username: 'tw80', discord_user_id: U(80) },
        { streamer_id: 81, platform: 'kick', platform_user_id: 'k81', username: 'k81', discord_user_id: U(80) },
        { streamer_id: 82, platform: 'twitch', platform_user_id: 't82', username: 'tw82', discord_user_id: U(81) },
        { streamer_id: 83, platform: 'kick', platform_user_id: 'k83', username: 'k83', discord_user_id: U(81) },
    );
    db.subs.push(
        { subscription_id: 80, guild_id: G_HR2, streamer_id: 80, team_subscription_id: null },                            // hand-added (origin 'unknown')
        { subscription_id: 82, guild_id: G_HR2, streamer_id: 82, team_subscription_id: null, tracking_origin: 'member' },  // auto-tracked
    );
    const created = await sweepLinkedKick(clientFor([fakeGuild(G_HR2, [hand, auto])]), G_HR2, [cfg]);
    assert.equal(created, 1);
    assert.deepEqual(db.subs.filter(s => s.guild_id === G_HR2 && s.via === 'auto-track').map(s => s.streamer_id), [83]);
});

test('Twitch: a member blocked by Discord account is not auto-tracked', async () => {
    const m = fakeMember(U(4));
    db.autoTrack.push({ auto_id: 3, guild_id: G_TW3, role_id: null, announcement_channel_id: CH, live_role_id: null, min_level: 0, enabled: 1 });
    db.streamers.push({ streamer_id: 5, platform: 'twitch', platform_user_id: 't4', username: 'twfour', discord_user_id: U(4) });
    await twitchGoLive(fakeGuild(G_TW3, [m]), m, 'twfour');
    assert.equal(twitchSubsOf(G_TW3, U(4)).length, 0);
});

test('linked platforms synced by auto-track get the mapping\'s live role and stream-end setting', async () => {
    db.streamers.push({ streamer_id: 20, platform: 'twitch', platform_user_id: 't20', username: 'tw20', discord_user_id: U(20) });
    db.streamers.push({ streamer_id: 21, platform: 'kick', platform_user_id: 'k21', username: 'kick21', discord_user_id: U(20) });
    db.subs.push({ subscription_id: 20, guild_id: G_SYNC, streamer_id: 20, team_subscription_id: null });
    const added = await syncLinkedPlatforms({ id: G_SYNC }, U(20), CH, { liveRoleId: LIVE, deleteOnEnd: 0, editOnEnd: 0 });
    assert.deepEqual(added.map(a => a.platform), ['kick']);
    const kick = db.subs.find(s => s.guild_id === G_SYNC && s.streamer_id === 21);
    assert.equal(kick.live_role_id, LIVE);
    assert.equal(kick.delete_on_end, 0);
    assert.equal(kick.edit_on_end, 0);
});

test('self-promo sync keeps its defaults; a blocked account is not synced', async () => {
    db.streamers.push({ streamer_id: 30, platform: 'twitch', platform_user_id: 't30', username: 'tw30', discord_user_id: U(30) });
    db.streamers.push({ streamer_id: 31, platform: 'kick', platform_user_id: 'k31', username: 'kick31', discord_user_id: U(30) });
    db.subs.push({ subscription_id: 30, guild_id: G_SYNC2, streamer_id: 30, team_subscription_id: null });
    await syncLinkedPlatforms({ id: G_SYNC2 }, U(30), CH);
    const kick = db.subs.find(s => s.guild_id === G_SYNC2 && s.streamer_id === 31);
    assert.deepEqual([kick.live_role_id, kick.delete_on_end, kick.edit_on_end], [null, 1, 1], 'as before');

    db.streamers.push({ streamer_id: 40, platform: 'twitch', platform_user_id: 't40', username: 'tw40', discord_user_id: U(40) });
    db.streamers.push({ streamer_id: 41, platform: 'kick', platform_user_id: 'k-blocked', username: 'blockedkick', discord_user_id: U(40) });
    db.subs.push({ subscription_id: 40, guild_id: G_SYNC, streamer_id: 40, team_subscription_id: null });
    const added = await syncLinkedPlatforms({ id: G_SYNC }, U(40), CH, { liveRoleId: LIVE });
    assert.deepEqual(added, []);
    assert.ok(!db.subs.some(s => s.guild_id === G_SYNC && s.streamer_id === 41));
});

test('Kick sweep: full member cache = no REST fetches; Discord-id blocks, existing Kick and a duplicate are skipped', async () => {
    const cfg = { auto_id: 9, guild_id: G_KICK, role_id: ROLE, announcement_channel_id: CH, live_role_id: LIVE, delete_on_end: 1, edit_on_end: 0, min_level: 0, track_kick: 1, grant_streamer_role: 0 };
    const ok = fakeMember(U(10), [ROLE]), noRole = fakeMember(U(11)), hasKick = fakeMember(U(12), [ROLE]), blocked = fakeMember(U(13), [ROLE]), dup = fakeMember(U(14), [ROLE]), ok2 = fakeMember(U(15), [ROLE]);
    const guild = fakeGuild(G_KICK, [ok, noRole, hasKick, blocked, dup, ok2]);
    db.streamers.push(
        { streamer_id: 50, platform: 'kick', platform_user_id: 'k50', username: 'k50', discord_user_id: U(10) },
        { streamer_id: 51, platform: 'kick', platform_user_id: 'k51', username: 'k51', discord_user_id: U(11) },
        { streamer_id: 52, platform: 'kick', platform_user_id: 'k52', username: 'k52', discord_user_id: U(12) },
        { streamer_id: 53, platform: 'kick', platform_user_id: 'k53', username: 'k53', discord_user_id: U(13) },
        { streamer_id: 54, platform: 'kick', platform_user_id: 'k54', username: 'k54', discord_user_id: U(14) },
        { streamer_id: 55, platform: 'kick', platform_user_id: 'k55', username: 'k55', discord_user_id: U(15) },
        { streamer_id: 56, platform: 'kick', platform_user_id: 'k56', username: 'k56', discord_user_id: U(16) },   // not a member
    );
    db.subs.push({ subscription_id: 52, guild_id: G_KICK, streamer_id: 52, team_subscription_id: null });
    db.dupOnce.add(54);   // another sweep got there first
    const created = await sweepLinkedKick(clientFor([guild]), G_KICK, [cfg]);
    assert.equal(created, 2, 'ok and ok2; the duplicate did not stop the sweep');
    assert.deepEqual(guild.fetched, [], 'the whole member list is cached: nobody is fetched');
    const mine = db.subs.filter(s => s.guild_id === G_KICK && s.via === 'auto-track');
    assert.deepEqual(mine.map(s => s.streamer_id).sort(), [50, 55]);
    assert.ok(mine.every(s => s.live_role_id === LIVE));
});

test('Kick sweep: a capped sweep continues where the last one stopped', async () => {
    const cfg = { guild_id: G_ROT, role_id: null, announcement_channel_id: CH, track_kick: 1 };
    for (let i = 0; i < 150; i++) {
        db.streamers.push({ streamer_id: 2000 + i, platform: 'kick', platform_user_id: `r${i}`, username: `r${i}`, discord_user_id: U(1000 + i) });
    }
    const guild = fakeGuild(G_ROT, [], { memberCount: 5000 });   // a big server, little of it cached
    const client = clientFor([guild]);
    await sweepLinkedKick(client, G_ROT, [cfg]);
    const first = new Set(guild.fetched);
    assert.ok(first.size <= 100, `fetch budget held (${first.size})`);
    guild.fetched.length = 0;
    await sweepLinkedKick(client, G_ROT, [cfg]);
    const fresh = guild.fetched.filter(id => !first.has(id));
    assert.ok(fresh.length >= 50, `the second sweep reaches users the first could not (${fresh.length})`);
});

test('Kick sweep: the main bot leaves a custom-bot server alone', async () => {
    db.botMapping.add(G_CUSTOM);
    const m = fakeMember(U(60));
    db.streamers.push({ streamer_id: 60, platform: 'kick', platform_user_id: 'k60', username: 'k60', discord_user_id: U(60) });
    const guild = fakeGuild(G_CUSTOM, [m]);
    const before = db.seen.length;
    const created = await sweepLinkedKick(clientFor([guild], { isDefaultBot: true }), G_CUSTOM, [{ guild_id: G_CUSTOM, role_id: null, announcement_channel_id: CH, track_kick: 1 }]);
    assert.equal(created, 0);
    assert.ok(!db.seen.slice(before).some(s => /FROM stream_platform_accounts|platform = 'kick' AND/.test(s)), 'not even read');
    assert.equal(await sweepLinkedKick(clientFor([guild], { isDefaultBot: false }), G_CUSTOM, [{ guild_id: G_CUSTOM, role_id: null, announcement_channel_id: CH, track_kick: 1 }]), 1, 'the custom bot itself sweeps it');
});
