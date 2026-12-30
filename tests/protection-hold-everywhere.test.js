import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { fakePost } from './fixtures/fake-post.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // the voices members made are stored encrypted; their module reads the key while loading

/*
 * The global pause and the allowlist (core/protection-exempt.js) hold EVERY automatic removal, also the ones that used
 * to act without asking (audit of 29 December 2026, MOD-17): the shared blacklist and lurker check, channel post rules,
 * the marketplace and picture-only channels, the rickroll filter, and the self-promotion rules.
 *
 * Each one below runs in three servers: a normal one, where it acts, one where protections are paused, and one where
 * the member is on the allowlist. In the last two nothing is removed and nobody is told off. The real gate runs
 * against a stubbed database: no query reaches MariaDB, and Discord is a set of fakes.
 */

const NORMAL = '100000000000000001';
const PAUSED = '100000000000000002';
const ALLOWED = '100000000000000003';
const RICKROLL_GUILD = '100000000000000004';   // a server that removes rickrolls
const MEMBER = '200000000000000001';
const SIGN_UP = '300000000000000001';
const ANNOUNCE = '300000000000000002';

let rickrollState = NORMAL;
const stateOf = (guildId) => (guildId === RICKROLL_GUILD ? rickrollState : guildId);

const events = [];
async function answer(q, params = []) {
    const flat = String(q).replace(/\s+/g, ' ').trim();
    const guildId = String(params?.[0] ?? '');
    if (/^SELECT kind, target_id, via_role_id FROM protection_allowlist/.test(flat)) {
        return [stateOf(guildId) === ALLOWED ? [{ kind: 'user', target_id: MEMBER, via_role_id: null }] : []];
    }
    if (/^SELECT protection_paused AS enforcement_paused/.test(flat)) {
        return [[{ enforcement_paused: stateOf(guildId) === PAUSED ? 1 : 0, paused_until: null }]];
    }
    if (/FROM channel_post_rules/.test(flat)) {
        return [[{ guild_id: guildId, channel_id: params[1], enabled: 1, require_image: 1, delete_violations: 1, notify_user: 1, min_level: 0, min_messages: 0, min_member_days: 0, cooldown_hours: 0 }]];
    }
    if (/FROM self_promo_config/.test(flat)) {
        return [[{ guild_id: guildId, enabled: 1, channel_id: SIGN_UP, keep_message: 0, delete_invalid: 1, auto_subscribe: 1, allowed_platforms: '[]', whitelisted_role_ids: null,
            announcement_channel_id: ANNOUNCE, announce_gate_enabled: 1, announce_required_role_ids: '["400000000000000001"]', announce_min_level: 0, announce_delete_unauthorized: 1 }]];
    }
    if (/FROM link_policy_config/.test(flat)) return [[{ guild_id: guildId, enabled: 0, rickroll_enabled: guildId === RICKROLL_GUILD ? 1 : 0 }]];
    if (/FROM blacklisted_users/.test(flat)) return [[{ id: 1, reason: 'reported by several servers', source: 'dm_spam', evidence_count: 4 }]];
    if (/FROM network_member_activity/.test(flat)) return [[{ user_id: MEMBER, guilds_banned_from: 0, account_created_at: new Date('2020-01-01') }]];
    if (/FROM member_join_history/.test(flat)) return [[{ user_id: MEMBER, n: 9 }]];
    if (/^INSERT INTO join_gate_events/.test(flat)) { events.push({ guildId, action: params[3] }); return [{ affectedRows: 1, insertId: 1 }]; }
    if (/^SELECT/i.test(flat)) return [[]];
    return [{ affectedRows: 1, insertId: 1 }];
}
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
pool.execute = answer;
pool.query = answer;
pool.getConnection = async () => ({ execute: answer, query: answer, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} });
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { enforceChannelPostRules } = await import('../core/channel-post-rules.js');
const { handleSelfPromoMessage, checkAnnounceChannelGate } = await import('../core/self-promo-handler.js');
const { checkNetworkOnJoin } = await import('../core/network-gate.js');
const { classifyBanSource } = await import('../core/global-ban-confidence.js');
const { invalidate } = await import('../core/protection-exempt.js');
const { default: marketplace } = await import('../events/marketplaceFilter.js');
const { default: imageOnly } = await import('../events/imageOnlyChannels.js');
const { default: rickroll } = await import('../events/rickrollFilter.js');
const { default: messageCreate } = await import('../events/messageCreate.js');

const post = (guildId, options) => fakePost(guildId, { userId: MEMBER, ...options });

/** Run one rule in the three servers: it removes in the normal one, and does nothing at all in the other two. */
async function removesOnlyWhenAllowedTo(run, options) {
    const normal = post(NORMAL, options);
    await run(normal);
    assert.equal(normal.deleted, true, 'removed in a normal server');
    for (const [why, guildId] of [['paused', PAUSED], ['on the allowlist', ALLOWED]]) {
        const m = post(guildId, options);
        await run(m);
        assert.equal(m.deleted, false, `${why}: the post stays`);
        assert.equal(m.author.dms.length + m.channel.sent.length, 0, `${why}: nobody is told off`);
    }
}

test('channel post rules', () => removesOnlyWhenAllowedTo((m) => enforceChannelPostRules(m), { content: 'come to my event' }));

test('marketplace account age', () => removesOnlyWhenAllowedTo((m) => marketplace.execute(m), { channelName: 'marketplace', content: 'WTS two tickets', ageDays: 1 }));

test('picture-only channels', () => removesOnlyWhenAllowedTo((m) => imageOnly.execute(m), { channelName: 'setup-showcase', content: 'nice one' }));

test('self-promotion channel: a post without a stream link', () => removesOnlyWhenAllowedTo((m) => handleSelfPromoMessage(m), { channelId: SIGN_UP, content: 'hello everyone' }));

test('self-promotion channel: somebody else\'s channel', () => removesOnlyWhenAllowedTo((m) => handleSelfPromoMessage(m), { channelId: SIGN_UP, content: 'https://www.tiktok.com/@quitedifferentname' }));

test('self-promotion channel: tidying up after a sign-up that worked is not a protection', async () => {
    for (const guildId of [NORMAL, PAUSED, ALLOWED]) {
        const m = post(guildId, { channelId: SIGN_UP, content: 'https://www.tiktok.com/@grower' });
        assert.equal(await handleSelfPromoMessage(m), true);
        assert.equal(m.deleted, true, 'the sign-up box takes the post in, as always');
    }
});

test('the announcement channel gate, for posts and for threads', async () => {
    const gate = (guildId) => checkAnnounceChannelGate(post(guildId).guild, MEMBER, ANNOUNCE);
    const normal = await gate(NORMAL);
    assert.equal(normal.allowed, false);
    assert.equal(normal.deleteUnauthorized, true);
    assert.equal((await gate(PAUSED)).allowed, true);
    assert.equal((await gate(ALLOWED)).allowed, true);
});

test('live promotion filter, in the message handler itself', () => removesOnlyWhenAllowedTo((m) => messageCreate.execute(m), { content: 'going live at 8pm est, come watch' }));

test('rickroll filter', async () => {
    const run = async (state) => {
        rickrollState = state;
        invalidate(RICKROLL_GUILD);
        const m = post(RICKROLL_GUILD, { content: 'https://youtu.be/dQw4w9WgXcQ' });
        await rickroll.execute(m);
        return m.deleted;
    };
    assert.equal(await run(NORMAL), true);
    assert.equal(await run(PAUSED), false);
    assert.equal(await run(ALLOWED), false);
});

test('shared blacklist and lurker check: nobody is removed or told they are, and the record says so', async () => {
    for (const cfg of [
        { network_intel_enabled: 1, network_blacklist_action: 'ban' },
        { network_lurker_enabled: 1, network_lurker_action: 'kick' },
    ]) {
        const action = cfg.network_intel_enabled ? ['ban', 'network_banned', 'network_logged'] : ['kick', 'network_lurker_kicked', 'network_lurker_logged'];
        const { member } = post(NORMAL);
        events.length = 0;
        assert.equal(await checkNetworkOnJoin(member, cfg), 'network_removed');
        assert.equal(member.removed, action[0]);
        assert.deepEqual(events.map(e => e.action), [action[1]]);
        for (const guildId of [PAUSED, ALLOWED]) {
            const held = post(guildId);
            events.length = 0;
            assert.equal(await checkNetworkOnJoin(held.member, cfg), null);
            assert.equal(held.member.removed, null);
            assert.equal(held.author.dms.length, 0, 'no "you were removed" to somebody who was not');
            assert.deepEqual(events.map(e => e.action), [action[2]], 'recorded as seen, not as removed');
        }
    }
});

test('a ban made because of the shared list is not a new vote for that list', () => {
    const byList = classifyBanSource({ executorId: '900000000000000002', executorBot: true, ourBot: true, reason: '[NetworkGate] network_banned: Network blacklist: reported', pendingLabel: 'Shared blacklist' });
    assert.equal(byList.source, 'protection');
    assert.equal(byList.excluded, true);
    assert.equal(classifyBanSource({ executorId: '900000000000000002', executorBot: true, ourBot: true, pendingLabel: 'Join gate: lurker check' }).context, 'join_gate');
});
