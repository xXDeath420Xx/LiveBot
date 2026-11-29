import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanMembership, createSharedBans, FROM_LIST_REASON } from '../core/stream-bot/moderation/shared-bans.js';

/*
 * Wave B shared ban list (gap #64; core/stream-bot/moderation/shared-bans.js). Opt-in per channel; nothing is banned
 * automatically without that channel's own consent. In-memory store and a fake ban call: nobody is banned anywhere real.
 */
let clock = 1_000_000;
const now = () => clock;

function memStore() {
    const members = new Map();   // 'pid:platform' -> member
    const bans = [];
    const matches = [];
    return {
        members, bans, matches,
        member: (pid, platform, m) => members.set(`${pid}:${platform}`, { platform, channelId: `ch${pid}`, ...m }),
        addShared: async (pid, b) => { if (!bans.some((x) => x.pid === pid && x.platform === b.platform && x.userId === String(b.userId))) bans.push({ id: bans.length + 1, pid, ...b, userId: String(b.userId) }); },
        removeShared: async (pid, platform, userId) => { const i = bans.findIndex((x) => x.pid === pid && x.platform === platform && x.userId === String(userId)); if (i < 0) return 0; bans.splice(i, 1); return 1; },
        findShared: async (platform, userId, except) => bans.filter((b) => b.platform === platform && b.userId === String(userId) && b.pid !== except && members.get(`${b.pid}:${platform}`)?.share)
            .map((b) => ({ id: b.id, platform, userId: b.userId, login: b.login, reason: b.reason, source: `chan${b.pid}` })),
        decidedMatch: async (pid, banId) => matches.find((m) => m.pid === pid && m.banId === banId && m.status !== 'pending')?.status || null,
        addMatch: async (pid, b) => { if (matches.some((m) => m.pid === pid && m.banId === b.id)) return false; matches.push({ id: matches.length + 1, pid, banId: b.id, platform: b.platform, userId: b.userId, login: b.login, status: 'pending' }); return true; },
        getMatch: async (pid, id) => matches.find((m) => m.pid === pid && m.id === id) || null,
        resolveMatch: async (pid, id, status) => { matches.find((m) => m.id === id).status = status; },
    };
}
const chat = (platform, userId, roles = []) => ({ platform, type: 'chat', channelId: 'here', user: { id: userId, login: `u${userId}`, roles } });

test('membership: off by default; automatic bans need the consent tick on the save that picks them', () => {
    assert.deepEqual(cleanMembership({}).value, { share: false, apply: 'off', autoConsentAt: null });
    const no = cleanMembership({ share: true, apply: 'auto' });
    assert.equal(no.ok, false);
    assert.match(no.errors[0], /tick the box/);
    const yes = cleanMembership({ share: true, apply: 'auto', autoConsent: true }, {}, { now });
    assert.equal(yes.ok, true);
    assert.equal(yes.value.autoConsentAt, new Date(clock).toISOString());
    assert.equal(cleanMembership({ apply: 'auto' }, { apply: 'auto', autoConsentAt: 'x' }).value.autoConsentAt, 'x', 'consent kept while it stays on auto');
    assert.equal(cleanMembership({ apply: 'review' }, { apply: 'auto', autoConsentAt: 'x' }).value.autoConsentAt, null, 'leaving auto drops the consent');
});

test('sharing: a permanent ban in a sharing channel is added; an unban removes it; a list ban is never re-shared; not sharing adds nothing', async () => {
    const st = memStore();
    const sb = createSharedBans({ store: st, mod: { ban: async () => ({ ok: true }) }, now });
    const p = { id: 1 };
    assert.equal(await sb.onEvent(p, { platform: 'twitch', type: 'mod.ban', user: { id: '66', login: 'troll' }, metadata: { reason: 'hate raid' } }, { share: false, channelId: 'c1' }), null);
    assert.equal(await sb.onEvent(p, { platform: 'twitch', type: 'mod.ban', user: { id: '66', login: 'troll' }, metadata: { reason: 'hate raid' } }, { share: true, channelId: 'c1' }), 'added');
    assert.equal(st.bans[0].reason, 'hate raid');
    assert.equal(await sb.onEvent(p, { platform: 'twitch', type: 'mod.ban', user: { id: '67' }, metadata: { reason: `${FROM_LIST_REASON}: x` } }, { share: true, channelId: 'c1' }), null, 'no ban chains');
    assert.equal(await sb.onEvent(p, { platform: 'youtube', type: 'mod.ban', user: { id: '68' } }, { share: true }), null, 'Twitch and Kick only');
    assert.equal(await sb.onEvent(p, { platform: 'twitch', type: 'mod.unban', user: { id: '66' } }, { share: true, channelId: 'c1' }), 'removed');
    assert.equal(st.bans.length, 0);
});

test('applying: off does nothing; review queues a match once; auto bans only with consent; moderators and VIPs are never touched', async () => {
    const st = memStore();
    const banned = [];
    const logged = [];
    const sb = createSharedBans({ store: st, mod: { ban: async (pl, ch, uid, reason) => { banned.push([pl, uid, reason]); return { ok: true }; } }, log: { add: async (pid, r) => logged.push(r) }, now });
    st.member(1, 'twitch', { share: true });
    await st.addShared(1, { platform: 'twitch', userId: '66', login: 'troll', reason: 'hate raid' });
    const other = { id: 2 };
    assert.equal(await sb.onChat(other, chat('twitch', '66'), { apply: 'off' }), null);
    assert.equal(await sb.onChat(other, chat('twitch', '66'), { apply: 'review' }), 'review');
    clock += 11 * 60_000;
    assert.equal(await sb.onChat(other, chat('twitch', '66'), { apply: 'review' }), null, 'one match per entry');
    assert.equal(st.matches.length, 1);
    clock += 11 * 60_000;
    assert.equal(await sb.onChat({ id: 3 }, chat('twitch', '66'), { apply: 'auto', autoConsentAt: null }), 'review', 'auto without consent never bans: it waits for review');
    assert.equal(banned.length, 0);
    clock += 11 * 60_000;
    assert.equal(await sb.onChat({ id: 4 }, chat('twitch', '66'), { apply: 'auto', autoConsentAt: '2026-11-23T00:00:00Z' }), 'banned');
    assert.match(banned[0][2], /^CertiFried shared ban list: hate raid \(shared by chan1\)/);
    assert.equal(logged[0].kind, 'shared_ban');
    clock += 11 * 60_000;
    assert.equal(await sb.onChat({ id: 5 }, chat('twitch', '66', ['moderator']), { apply: 'auto', autoConsentAt: 'x' }), null);
    assert.equal(await sb.onChat({ id: 5 }, chat('twitch', '66', ['vip']), { apply: 'auto', autoConsentAt: 'x' }), null);
    assert.equal(await sb.onChat({ id: 1 }, chat('twitch', '66'), { apply: 'auto', autoConsentAt: 'x' }), null, 'a channel\'s own entries are not applied to itself');
    st.member(1, 'twitch', { share: false });
    clock += 11 * 60_000;
    assert.equal(await sb.onChat({ id: 6 }, chat('twitch', '66'), { apply: 'auto', autoConsentAt: 'x' }), null, 'a channel that stops sharing stops counting');
});

test('reviewing a match: Ban uses the channel\'s own sign-in; Ignore just closes it', async () => {
    const st = memStore();
    const banned = [];
    const sb = createSharedBans({ store: st, mod: { ban: async (pl, ch, uid) => { banned.push([pl, ch, uid]); return { ok: true }; } }, now });
    st.member(1, 'kick', { share: true });
    await st.addShared(1, { platform: 'kick', userId: '99', login: 'spam', reason: null });
    await sb.onChat({ id: 2 }, chat('kick', '99'), { apply: 'review' });
    const r = await sb.resolveMatch({ id: 2 }, 1, 'ban', { channelIdOf: async () => '700' });
    assert.deepEqual(r, { ok: true, status: 'banned' });
    assert.deepEqual(banned, [['kick', '700', '99']]);
    assert.equal((await sb.resolveMatch({ id: 2 }, 1, 'ban')).ok, false, 'not twice');
    assert.equal((await sb.resolveMatch({ id: 9 }, 1, 'ignore')).ok, false, 'not another channel\'s match');
});
