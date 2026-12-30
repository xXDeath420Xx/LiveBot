/*
 * A member signs their own stream up: a link posted in the sign-up channel (events/streamSignupTracker.js) or the form
 * (interactions/modals/stream_signup_submit.js). The server follows the stream and notes whose it is, in this server only
 * (core/streamer-links.js).
 *
 * With "Check whose channel it is" (check_owner, migration 791) a channel is only taken at once when it is known to be the member's:
 * they signed in to that account, or it is linked to them here already. Any other waits for staff (askForSignUp in
 * core/stream-requests.js). Servers from before the check keep it off until they switch it on.
 *
 * What staff set up stays as it is: a stream the server already follows keeps its channel and its pause. Only one the sign-up itself
 * follows (it is announced in the sign-up's channel and staff did not remove it) is switched on again.
 */
import pool from '../utils/db.js';
import { upsertStreamerByIdentity } from '../utils/platforms/resolve-identity.js';
import { getStreamEndDefaults } from './stream-end-defaults.js';
import { askForSignUp } from './stream-requests.js';
import { linkInServer, serverLink, signedInAccounts } from './streamer-links.js';
import { takenOffText } from './streamer-departure.js';

const DEFAULT_LEVEL = 3;
/**
 * Where this server's sign-up announces and whether the member has the level for it, for the button and again for its form; null
 * when the server has no sign-up.
 */
export async function signUpAccess(guildId, userId, db = pool) {
    const [[config]] = await db.execute('SELECT stream_announcement_channel_id, level_gate FROM stream_signup_config WHERE guild_id = ?', [guildId]);
    if (!config) return null;
    const [[row]] = await db.execute('SELECT level FROM user_levels WHERE guild_id = ? AND user_id = ?', [guildId, userId]);
    const need = config.level_gate ?? DEFAULT_LEVEL, level = row?.level ?? 0;
    return { channelId: config.stream_announcement_channel_id, need, level, ok: level >= need };
}

/** Does this server want to know whose channel it is? Not before migration 791. */
async function checksOwner(guildId, db) {
    try {
        const [[c]] = await db.execute('SELECT check_owner FROM stream_signup_config WHERE guild_id = ?', [guildId]);
        return Number(c?.check_owner) === 1;
    } catch (err) {
        if (err?.code === 'ER_BAD_FIELD_ERROR') return false;
        throw err;
    }
}

/** What to do about a channel that is not known to be this member's: a refusal, a request to staff, or null when it is known. */
async function whoseIsIt({ guild, member, userId, platform, identity, channelId }, db) {
    const owner = (await signedInAccounts(db)).get(`${platform}:${identity.platformUserId}`)?.userId;
    if (owner === String(userId)) return null;
    if (owner) return { ok: false, text: `Somebody else has signed in to **${identity.canonicalUsername}** as their own, so it cannot be announced as yours.` };
    const [[streamer]] = await db.execute('SELECT streamer_id FROM streamers WHERE platform = ? AND platform_user_id = ?', [platform, String(identity.platformUserId)]);
    const [subs] = streamer ? await db.execute('SELECT departed_reason FROM subscriptions WHERE guild_id = ? AND streamer_id = ?', [guild.id, streamer.streamer_id]) : [[]];
    // Linked to somebody here, or taken off by staff: signUpStream says so, as without the check.
    if (subs.length && ((await serverLink(guild.id, streamer.streamer_id, db)).userId || subs.every((s) => s.departed_reason === 'manual'))) return null;
    const asked = await askForSignUp({ guild, user: member?.user || { id: String(userId) }, member, platform, identity, channelId });
    const hint = platform === 'twitch' && asked.ok ? ` Next time there is no wait if you link your Twitch account first: ${SITE}/link/twitch` : '';
    return { ...asked, text: asked.text + hint };
}
const SITE = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/$/, '');

/**
 * @param {{ guildId: string, userId: string, platform: string, identity: { platformUserId: string, canonicalUsername: string }, channelId: string, guild?: object, member?: object }} signup
 *   channelId: where the sign-up announces; guild, member: from Discord, for the request to staff
 * @returns {Promise<{ ok: boolean, added?: boolean, waiting?: boolean, text?: string }>}  added: followed from now on; waiting: staff are
 *   asked. Without `added`, text is what to tell the member.
 */
export async function signUpStream({ guildId, userId, platform, identity, channelId, guild = null, member = null }, db = pool) {
    if (guild && await checksOwner(guildId, db)) {
        const first = await whoseIsIt({ guild, member, userId, platform, identity, channelId }, db);
        if (first) return first;
    }
    const streamerId = await upsertStreamerByIdentity(db, platform, identity);
    const [subs] = await db.execute(
        'SELECT subscription_id, announcement_channel_id, departed_reason FROM subscriptions WHERE guild_id = ? AND streamer_id = ?', [guildId, streamerId]);
    if (!subs.length) {
        const streamEnd = await getStreamEndDefaults(guildId);
        await db.execute(
            'INSERT INTO subscriptions (guild_id, streamer_id, announcement_channel_id, paused, delete_on_end, edit_on_end) VALUES (?, ?, ?, 0, ?, ?)',
            [guildId, streamerId, channelId, streamEnd.delete_on_end, streamEnd.edit_on_end]);
        await linkInServer({ guildId, streamerId, userId, source: 'own' }, db);
        return { ok: true, added: true };
    }
    const link = await serverLink(guildId, streamerId, db);
    if (link.userId && link.userId !== String(userId)) {
        return { ok: false, text: `**${identity.canonicalUsername}** is already linked to another member here. If the channel is yours, ask a moderator to change it.` };
    }
    if (subs.every((s) => s.departed_reason === 'manual')) {
        return { ok: false, text: takenOffText(identity.canonicalUsername) };
    }
    for (const s of subs) {
        if (s.departed_reason === 'manual' || String(s.announcement_channel_id || '') !== String(channelId)) continue;
        await db.execute('UPDATE subscriptions SET paused = 0, departed_at = NULL, departed_reason = NULL WHERE subscription_id = ?', [s.subscription_id]);
    }
    if (!link.userId) await linkInServer({ guildId, streamerId, userId, source: 'claim' }, db);
    return { ok: true, added: false, text: `This server already follows **${identity.canonicalUsername}**, so there is nothing more to do.` };
}

export default signUpStream;
