/**
 * Auto-moderation for CertiFriedUtility Twitch Bot
 * Handles automated message filtering and deletion
 */

import axios from 'axios';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { parsePermit, grantPermit, hasPermit, permitReply } from './link-permits.js';
import { evaluateMessage, isExempt } from './kick-automod.js';
import { punishFor, offences as liveOffences, punishText, twitchFilterTimeout, twitchFilterDelete, mayTimeOut } from './filter-punish.js';
import { countEmotes, slugsToResolve } from './filter-addons.js';

// Cached bot token info (resolved once via token validation)
let botTokenInfo = null;

// Per-channel features cache (60s TTL) — keyed by lowercase Twitch channel_name.
// `checkAutomod` runs on every chat line, so a per-message DB hit would be wasteful.
const FEATURES_TTL_MS = 60_000;
const channelFeaturesCache = new Map();

/** The channel's features_enabled ({} when nothing was saved), or null for a channel the chat bot does not serve. */
async function getChannelFeatures(channelName) {
    const key = channelName.toLowerCase();
    const cached = channelFeaturesCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.features;
    }

    try {
        const [[row]] = await pool.execute(
            `SELECT features_enabled FROM tokes_channels
             WHERE platform = 'twitch' AND LOWER(channel_name) = ?
             LIMIT 1`,
            [key]
        );
        const raw = row?.features_enabled ?? null;
        const features = raw
            ? (typeof raw === 'string' ? JSON.parse(raw) : raw)
            : (row ? {} : null);
        channelFeaturesCache.set(key, { features, expiresAt: Date.now() + FEATURES_TTL_MS });
        return features;
    } catch (error) {
        logger.warn(`[Automod] Failed to load channel features for ${key}`, { error: error.message });
        return null;
    }
}

/**
 * Drop the cached features entry for a channel so the next message picks up
 * the fresh DB value. Called by the dashboard PATCH route after a save.
 */
export function clearChannelFeaturesCache(channelName) {
    if (!channelName) return;
    channelFeaturesCache.delete(channelName.toLowerCase());
}

/**
 * Validate the bot's OAuth token and cache the client_id + user_id.
 * Twitch's validate endpoint returns the correct client_id for any token,
 * which avoids the mismatch between TWITCH_CLIENT_ID and TWITCH_BOT_OAUTH.
 */
async function getBotTokenInfo() {
    if (botTokenInfo) return botTokenInfo;

    const token = (process.env.TWITCH_BOT_OAUTH || '').replace(/^oauth:/i, '');
    try {
        const response = await axios.get('https://id.twitch.tv/oauth2/validate', {
            headers: { 'Authorization': `OAuth ${token}` }
        });
        botTokenInfo = {
            clientId: response.data.client_id,
            userId: response.data.user_id,
            token
        };
        logger.debug(`[Automod] Bot token validated — user_id: ${botTokenInfo.userId}`);
        return botTokenInfo;
    } catch (error) {
        logger.error('[Automod] Failed to validate bot token', { error: error.response?.data || error.message });
        return null;
    }
}

/**
 * Delete a chat message with the bot's own sign-in: Twitch accepts it only where the bot is a moderator. Used when the
 * streamer's own grant cannot do it (filter-punish.js twitchFilterDelete).
 * @param {string} broadcasterId - The broadcaster's Twitch user ID
 * @param {string} messageId - The message ID to delete
 */
async function deleteMessage(broadcasterId, messageId) {
    const info = await getBotTokenInfo();
    if (!info) throw new Error('Could not validate bot token');

    await axios.delete('https://api.twitch.tv/helix/moderation/chat', {
        headers: {
            'Client-ID': info.clientId,
            'Authorization': `Bearer ${info.token}`
        },
        params: {
            broadcaster_id: broadcasterId,
            moderator_id: info.userId,
            message_id: messageId
        }
    });
}

/**
 * Check if a message contains only Twitch emotes with no other text.
 * Uses emote position data from Twitch IRC tags to determine coverage.
 * @param {string} message - The raw message text
 * @param {Object|null} emotes - Emote data from Twitch IRC tags (emoteId -> ["start-end", ...])
 * @returns {boolean} True if the message is entirely emotes and whitespace
 */
export function isEmoteOnlyMessage(message, emotes) {
    // No emotes means it can't be emote-only
    if (!emotes || Object.keys(emotes).length === 0) {
        return false;
    }

    // Empty or whitespace-only messages are not emote-only
    if (!message || message.trim().length === 0) {
        return false;
    }

    // Build a set of all character indices covered by emotes
    const emoteCoverage = new Set();
    for (const positions of Object.values(emotes)) {
        for (const range of positions) {
            const [start, end] = range.split('-').map(Number);
            for (let i = start; i <= end; i++) {
                emoteCoverage.add(i);
            }
        }
    }

    // Every character must be either part of an emote or whitespace
    for (let i = 0; i < message.length; i++) {
        if (!emoteCoverage.has(i) && message[i].trim() !== '') {
            return false;
        }
    }

    return true;
}

/**
 * Run automod checks on an incoming Twitch message.
 * Deletes messages that contain only emotes with no other text.
 * @param {Object} params
 * @param {string} params.channel - The channel name (with # prefix)
 * @param {Object} params.tags - Twitch IRC message tags
 * @param {string} params.message - The raw message text
 * @returns {boolean} True if the message was deleted, false to continue normal processing
 */
/** A Twitch chatter's roles from the IRC tags: { broadcaster, mod, vip, sub } (founders count as subscribers). */
export function twitchRoles(tags = {}) {
    const b = tags.badges || {};
    return { broadcaster: !!b.broadcaster, mod: !!(b.moderator || tags.mod), vip: !!(b.vip || tags.vip), sub: !!(b.subscriber || b.founder || tags.subscriber) };
}

/**
 * What the chat filters do with one Twitch message (pure; Studio Web chat filters, 2026-11-22). `features` is the channel's
 * features_enabled. Returns null (let it through), { action: 'permit', name } (a moderator's !permit while the link filter is
 * on), or { action: 'delete', rule, reason, warn } (warn: post "@name reason." in chat).
 *   - The rules are the Kick filters (kick-automod.js evaluateMessage) from features_enabled.automod: banned words, links,
 *     caps, symbols, repeats, length. A !permit lets that viewer's link through for 60 seconds; the other rules still apply.
 *   - Who is skipped: features_enabled.automod.exempt (isExempt); without it moderators and VIPs, as before. The broadcaster always.
 *   - Emote-only messages are removed unless features_enabled.emote_filter is false (the old default), with the same exemptions.
 */
export function twitchDecision({ message, tags = {}, features = null, channel = '', permitted = hasPermit, trustedPermit = false, clipOwners = {} } = {}) {
    const roles = twitchRoles(tags);
    const am = features?.automod && typeof features.automod === 'object' ? features.automod : null;
    const chan = String(channel || '').replace('#', '').toLowerCase();
    // Wave B: a trusted viewer the streamer allowed !permit counts as a moderator for it (core/stream-bot/moderation/chat-hooks.js).
    const permitFor = (roles.mod || roles.broadcaster || trustedPermit) ? parsePermit(message) : null;
    if (permitFor) return am?.links ? { action: 'permit', name: permitFor } : null;
    if (isExempt(roles, am?.exempt, 'twitch')) return null;
    if (am) {
        // Wave B add-ons read the live data: the emote count, a /me line, this channel (its own clips) and clip owners.
        const ctx = { emotes: countEmotes({ twitchEmotes: tags.emotes, platform: 'twitch' }), action: tags['message-type'] === 'action', channel: chan, clipOwners };
        let hit = evaluateMessage(message, am, ctx);
        if (hit?.rule === 'links' && permitted(`twitch:${chan}`, tags.username || tags['display-name'])) hit = evaluateMessage(message, { ...am, links: false }, ctx);
        if (hit) return { action: 'delete', rule: hit.rule, reason: hit.reason, warn: am.warn !== false };
    }
    if (features?.emote_filter !== false && isEmoteOnlyMessage(message, tags.emotes)) return { action: 'delete', rule: 'emotes', reason: 'emote-only messages are not allowed', warn: false };
    return null;
}

/** clips.twitch.tv slugs → channel login (GET /helix/clips with the app token), cached an hour. Wave B own-clip allowlist. */
const clipOwnerCache = new Map();
async function resolveClipOwners(slugs) {
    const out = {};
    const need = [];
    for (const s of slugs) { const hit = clipOwnerCache.get(s); if (hit && hit.at > Date.now() - 3_600_000) { if (hit.login) out[s] = hit.login; } else need.push(s); }
    if (!need.length) return out;
    try {
        const { getAccessToken } = await import('../../utils/platforms/twitch.js');
        const token = await getAccessToken();
        const res = await axios.get('https://api.twitch.tv/helix/clips', { headers: { 'Client-ID': process.env.TWITCH_CLIENT_ID, Authorization: `Bearer ${token}` },
            params: new URLSearchParams(need.map((id) => ['id', id])), timeout: 4000 });
        for (const c of res.data?.data || []) {
            const login = String(c.broadcaster_name || '').toLowerCase();
            if (/^[a-z0-9_]{1,25}$/.test(login)) { out[c.id] = login; clipOwnerCache.set(c.id, { at: Date.now(), login }); }
        }
        for (const s of need) if (!out[s]) clipOwnerCache.set(s, { at: Date.now(), login: null });
        if (clipOwnerCache.size > 5000) clipOwnerCache.clear();
    } catch (error) {
        logger.debug(`[Automod] clip lookup failed: ${error.message}`);
    }
    return out;
}

/**
 * Wave B double purge (features_enabled.automod.double_purge): after `purge_delay` seconds a second removal for laggy chat. With
 * the streamer's grant allowing timeouts and a viewer who may be timed out, a 1-second timeout clears every line the viewer sent
 * meanwhile; otherwise the same message is deleted again. Never throws.
 */
export function scheduleSecondPurge({ am, tags, roles, deleteAgain, purge, setTimer = (fn, ms) => setTimeout(fn, ms).unref?.() }) {
    if (!am?.double_purge) return false;
    const ms = Math.max(1, Math.min(10, Number(am.purge_delay) || 2)) * 1000;
    setTimer(async () => {
        try {
            const canPurge = mayTimeOut(roles, am.exempt, 'twitch') && /^\d{1,20}$/.test(String(tags['user-id'] || ''));
            const r = canPurge ? await purge() : { ok: false };
            if (!r?.ok) await deleteAgain();
        } catch { /* best effort */ }
    }, ms);
    return true;
}

const TROUBLE_EVERY_MS = 10 * 60_000;
/**
 * A caught message nobody could remove is remembered with the channel (features_enabled.filter_trouble { at, why }), so the Chat
 * filters page can say so from any process; the next removal that works takes it away. `features` is the cached copy, changed along.
 */
async function noteRemoval(channelId, features, { ok, error }) {
    const known = features.filter_trouble;
    if (ok ? !known : known && Date.now() - Date.parse(known.at) < TROUBLE_EVERY_MS) return;
    if (ok) delete features.filter_trouble;
    else features.filter_trouble = { at: new Date().toISOString(), why: String(error || '').slice(0, 300) };
    const change = ok ? "JSON_REMOVE(features_enabled, '$.filter_trouble')" : "JSON_SET(COALESCE(features_enabled, '{}'), '$.filter_trouble', JSON_EXTRACT(?, '$'))";
    try {
        await pool.execute(`UPDATE tokes_channels SET features_enabled = ${change} WHERE platform = 'twitch' AND channel_id = ?`,
            [...(ok ? [] : [JSON.stringify(features.filter_trouble)]), String(channelId)]);
    } catch (err) { logger.debug(`[Automod] removal state not saved: ${err.message}`); }
}

export async function checkAutomod({ channel, tags, message, reply = null, timeout = twitchFilterTimeout, remove = twitchFilterDelete, offenceLog = liveOffences, trusted = null }) {
    const cleanChannel = channel.replace('#', '').toLowerCase();
    const roles = twitchRoles(tags);
    // The broadcaster is never filtered, and a viewer's line is only read against the settings when there is something to do.
    if (roles.broadcaster && !parsePermit(message)) return false;
    const features = await getChannelFeatures(cleanChannel);
    if (!features) return false;   // a channel the chat bot does not serve has no filters
    const am0 = features?.automod && typeof features.automod === 'object' ? features.automod : null;
    // Wave B: !permit from a trusted viewer (only looked up when the line is a !permit and the link filter is on).
    let trustedPermit = false;
    if (am0?.links && !roles.mod && parsePermit(message)) {
        try {
            const check = trusted || (await import('../../core/stream-bot/moderation/chat-hooks.js')).trustedFor;
            trustedPermit = await check({ platform: 'twitch', channelId: tags['room-id'], userId: tags['user-id'], login: tags.username, command: 'permit' });
        } catch { trustedPermit = false; }
    }
    const slugs = am0?.links && am0.clips_allow ? slugsToResolve(message) : [];
    const clipOwners = slugs.length ? await resolveClipOwners(slugs) : {};
    const d = twitchDecision({ message, tags, features, channel: cleanChannel, trustedPermit, clipOwners });
    if (!d) return false;
    const who = tags['display-name'] || tags.username;
    if (d.action === 'permit') {
        // !permit @name from a moderator or the broadcaster (stream bot W2.17): links allowed for 60 seconds.
        grantPermit(`twitch:${cleanChannel}`, d.name);
        if (typeof reply === 'function') { try { await reply(permitReply(d.name)); } catch { /* ignore */ } }
        return true;
    }
    // Punishment (filter-punish.js; Studio Web gaps part 3): delete, timeout, or delete first and time out a repeat. The
    // broadcaster and moderators are never timed out; the groups the filters skip never reach here.
    const am = features?.automod && typeof features.automod === 'object' ? features.automod : {};
    let p = punishFor({ rule: d.rule, settings: am, roles: twitchRoles(tags), platform: 'twitch', channel: tags['room-id'] || cleanChannel, user: tags['user-id'] || tags.username, offenceLog });
    if (p.action === 'timeout' && !(/^\d{1,20}$/.test(String(tags['user-id'] || '')) && /^\d{1,20}$/.test(String(tags['room-id'] || '')))) p = { ...p, action: 'delete', seconds: null };
    let timedOut = false;
    const removeIt = () => remove({ broadcasterId: tags['room-id'], messageId: tags.id, asBot: () => deleteMessage(tags['room-id'], tags.id) });
    const removed = await removeIt();
    if (removed.ok) logger.debug(`[Automod] Deleted a message (${d.rule}) from ${who} in ${channel}`);
    else logger.warn(`[Automod] Failed to delete a message (${d.rule}) in ${channel}`, { error: removed.error });
    // Wave B double purge: unless the viewer is being timed out anyway (a timeout already clears their lines).
    if (p.action !== 'timeout') {
        scheduleSecondPurge({ am, tags, roles,
            deleteAgain: removeIt,
            purge: () => timeout({ broadcasterId: tags['room-id'], user: { id: tags['user-id'], login: tags.username, name: who }, seconds: 1, rule: d.rule, offence: p.offence, logger }) });
    }
    if (p.action === 'timeout') {
        const r = await timeout({ broadcasterId: tags['room-id'], user: { id: tags['user-id'], login: tags.username, name: who }, seconds: p.seconds, rule: d.rule, offence: p.offence, logger });
        timedOut = !!r?.ok;
    }
    // A timeout takes the viewer's lines with it. When nothing could be removed, the viewer is not told off for a line that stands.
    const gone = removed.ok || timedOut;
    await noteRemoval(tags['room-id'], features, { ok: gone, error: removed.error });
    try {
        if (d.warn && gone && typeof reply === 'function') await reply(`@${who} ${d.reason}${timedOut ? `, ${punishText(p)}` : ''}.`);
    } catch { /* ignore */ }
    return true;
}
