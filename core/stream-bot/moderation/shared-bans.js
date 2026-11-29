/*
 * The shared ban list (gap #64): streamers who opt in pool the bans of their Twitch and Kick channels, and each channel decides
 * on its own what happens when someone on the list chats there. Nothing is shared or applied by default, and nothing is ever
 * banned automatically unless that channel's streamer chose "Ban automatically" AND ticked the consent box (auto_consent_at).
 *
 *   cleanMembership(input, previous, { now })  → { ok, errors[], value: { share, apply, autoConsentAt } }
 *       apply  off     the list does nothing in this channel (default)
 *              review  a listed viewer who chats appears on the Shared ban list page with Ban / Ignore
 *              auto    a listed viewer who chats is banned at once; needs autoConsent: true on the save that picks it
 *   createSharedBans({ store, mod, log, now })
 *     .onEvent(profile, pub, member)   mod.ban (permanent) in a sharing channel → added (reason kept); mod.unban → removed.
 *                                      Bans CertiFried itself made from the list are not re-shared (no ban chains).
 *     .onChat(profile, pub, member)    a chatter on the list: review → a match waits; auto (with consent) → banned
 *     .resolveMatch(profile, id, 'ban'|'ignore', { actor })
 * The broadcaster, moderators and VIPs are never acted on. A viewer is looked up at most once per 10 minutes per channel.
 * Twitch and Kick only (YouTube bans are per broadcast and cost quota). Tested in tests/wave-b-shared-bans.test.js.
 */
export const APPLY = Object.freeze(['off', 'review', 'auto']);
export const SHARED_PLATFORMS = Object.freeze(['twitch', 'kick']);
export const FROM_LIST_REASON = 'CertiFried shared ban list';
const LOOKUP_MS = 10 * 60_000;

export function cleanMembership(input = {}, previous = {}, { now = () => Date.now() } = {}) {
    const r = input && typeof input === 'object' ? input : {};
    const p = previous && typeof previous === 'object' ? previous : {};
    const errors = [];
    const share = r.share === true;
    const apply = APPLY.includes(r.apply) ? r.apply : 'off';
    let autoConsentAt = null;
    if (apply === 'auto') {
        if (p.apply === 'auto' && p.autoConsentAt) autoConsentAt = p.autoConsentAt;
        else if (r.autoConsent === true) autoConsentAt = new Date(now()).toISOString();
        else errors.push('To ban listed viewers automatically, tick the box that says you agree to it for this channel.');
    }
    return { ok: !errors.length, errors, value: { share, apply, autoConsentAt } };
}

const has = (roles, r) => Array.isArray(roles) && roles.includes(r);

/** mod: { ban(platform, channelId, userId, reason) → { ok, error } }. */
export function createSharedBans({ store, mod, log = { add: async () => null }, now = () => Date.now() }) {
    const looked = new Map();   // 'pid:platform:userId' -> at

    async function onEvent(profile, pub, member) {
        if (!member?.share || !SHARED_PLATFORMS.includes(pub?.platform) || !pub.user?.id) return null;
        if (pub.type === 'mod.ban') {
            const reason = String(pub.metadata?.reason || pub.message || '').slice(0, 300);
            if (reason.startsWith(FROM_LIST_REASON)) return null;
            if (String(pub.user.id) === String(member.channelId)) return null;
            await store.addShared(profile.id, { platform: pub.platform, userId: pub.user.id, login: pub.user.login || pub.user.name, reason: reason || null });
            return 'added';
        }
        if (pub.type === 'mod.unban') {
            const n = await store.removeShared(profile.id, pub.platform, pub.user.id);
            return n ? 'removed' : null;
        }
        return null;
    }

    async function onChat(profile, pub, member) {
        if (!member || member.apply === 'off' || !SHARED_PLATFORMS.includes(pub?.platform) || pub.type !== 'chat') return null;
        const u = pub.user;
        if (!u?.id || has(u.roles, 'broadcaster') || has(u.roles, 'moderator') || has(u.roles, 'vip')) return null;
        const k = `${profile.id}:${pub.platform}:${u.id}`;
        const last = looked.get(k);
        if (last && now() - last < LOOKUP_MS) return null;
        if (looked.size > 100_000) looked.clear();
        looked.set(k, now());
        const entries = await store.findShared(pub.platform, u.id, profile.id);
        if (!entries.length) return null;
        const e = entries[0];
        if (member.apply === 'auto' && member.autoConsentAt) {
            const reason = `${FROM_LIST_REASON}: ${e.reason || 'banned elsewhere'} (shared by ${e.source || 'another channel'})`.slice(0, 450);
            const r = await mod.ban(pub.platform, pub.channelId, u.id, reason).catch((err) => ({ ok: false, error: err?.message }));
            await log.add(profile.id, { kind: 'shared_ban', action: r?.ok ? 'ban' : 'ban_failed', platform: pub.platform, actor: 'CertiFried (shared list, auto)',
                target: { id: u.id, login: u.login }, detail: { reason: e.reason, source: e.source, error: r?.error || null } }).catch(() => null);
            return r?.ok ? 'banned' : 'failed';
        }
        if (await store.decidedMatch(profile.id, e.id)) return null;
        const added = await store.addMatch(profile.id, e);
        return added ? 'review' : null;
    }

    async function resolveMatch(profile, id, decision, { actor = null, channelIdOf = async () => null } = {}) {
        const m = await store.getMatch(profile.id, id);
        if (!m || m.status !== 'pending') return { ok: false, error: 'That match is not waiting any more.' };
        if (decision === 'ignore') {
            await store.resolveMatch(profile.id, id, 'ignored');
            return { ok: true, status: 'ignored' };
        }
        const channelId = await channelIdOf(m.platform);
        if (!channelId) return { ok: false, error: `No ${m.platform === 'kick' ? 'Kick' : 'Twitch'} channel is linked.` };
        const r = await mod.ban(m.platform, channelId, m.userId, `${FROM_LIST_REASON} (reviewed)`).catch((err) => ({ ok: false, error: err?.message }));
        if (!r?.ok) return { ok: false, error: r?.error || 'The ban did not go through.' };
        await store.resolveMatch(profile.id, id, 'banned');
        await log.add(profile.id, { kind: 'shared_ban', action: 'ban', platform: m.platform, actor, target: { id: m.userId, login: m.login }, detail: { reviewed: true } }).catch(() => null);
        return { ok: true, status: 'banned' };
    }

    return { onEvent, onChat, resolveMatch };
}

export default { cleanMembership, createSharedBans, APPLY, SHARED_PLATFORMS, FROM_LIST_REASON };
