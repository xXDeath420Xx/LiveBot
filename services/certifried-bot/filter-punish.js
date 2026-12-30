/**
 * Chat filter punishments (Studio Web gaps part 3, 2026-11-22; the StreamElements / Streamlabs "timeout" filter action).
 * Twitch (automod.js) and Kick (kick-automod.js) share every rule here.
 *
 * Settings: features_enabled.automod.punish = { <rule>: { action, seconds, windowMin } }; a rule left out only deletes.
 *   rules     words, links, caps, symbols, repeats, max_len, emotes (Twitch's emote-only filter)
 *   action    delete     remove the message (the default, as before)
 *             timeout    remove it and time the viewer out for `seconds`
 *             escalate   first offence: remove it; another offence (any filter) within `windowMin` minutes: remove and time out
 *   seconds   Twitch 1 to 1 209 600 (14 days); Kick 60 to 604 800 (Kick times out in whole minutes, 1 minute to 7 days)
 *
 *   cleanPunish(input, { platform })             → { value, errors[] }   a dashboard save
 *   usesTimeouts(punish)                         → true when any rule may time someone out
 *   mayTimeOut(roles, exempt, platform)          → false for the broadcaster, moderators and every group the filters skip
 *   decidePunishment({ rule, punish, roles, exempt, platform, priorOffences })
 *                                                → { action: 'delete'|'timeout', seconds, protected }
 *   createOffenceLog({ now })                    offences per viewer and channel, in memory (24 hours at most)
 *   punishText(p)                                "timed out for 10 minutes", for the chat line and the page
 *   filterEvent({ platform, channelId, user, rule, seconds, ok, error, offence })   the stream bot event ('mod.filter')
 *   twitchFilterTimeout(...), twitchFilterDelete(...), kickFilterTimeout(...)   carry it out; { ok, error }, never throw
 *
 * Exemptions come first: the broadcaster and moderators are never timed out, even when the filters do read moderators'
 * messages; anyone in a group the filters skip is never filtered at all. Tested in tests/studio-web-gaps-3.test.js.
 */
import { isExempt } from './kick-automod.js';

export const PUNISH_RULES = Object.freeze(['words', 'links', 'caps', 'symbols', 'repeats', 'max_len', 'emotes',
    // Wave B add-ons (filter-addons.js, kick-automod.js)
    'zalgo', 'emote_cap', 'numbers', 'me', 'fake_removal', 'stylised']);
export const PUNISH_ACTIONS = Object.freeze(['delete', 'timeout', 'escalate']);
export const PUNISH_LIMITS = Object.freeze({ twitch: Object.freeze([1, 1_209_600]), kick: Object.freeze([60, 604_800]), windowMin: Object.freeze([1, 1440]) });
export const PUNISH_DEFAULT = Object.freeze({ action: 'delete', seconds: 600, windowMin: 10 });
export const RULE_LABELS = Object.freeze({ words: 'Banned words', links: 'Links', caps: 'Capital letters', symbols: 'Symbols', repeats: 'Repeats', max_len: 'Longest message', emotes: 'Emote-only messages',
    zalgo: 'Stacked (zalgo) characters', emote_cap: 'Too many emotes', numbers: 'Number spam', me: '/me messages', fake_removal: 'Pretend moderator messages', stylised: 'Fancy lettering' });

const int = (v, [lo, hi], d) => { const n = Math.round(Number(v)); return v === '' || v == null || !Number.isFinite(n) ? d : Math.min(hi, Math.max(lo, n)); };

export function cleanPunish(input, { platform = 'twitch' } = {}) {
    const r = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const lim = PUNISH_LIMITS[platform] || PUNISH_LIMITS.twitch;
    const errors = [];
    const value = {};
    for (const rule of PUNISH_RULES) {
        const p = r[rule];
        if (!p || typeof p !== 'object') continue;
        const action = PUNISH_ACTIONS.includes(p.action) ? p.action : 'delete';
        if (action === 'delete') continue;
        const secs = Math.round(Number(p.seconds));
        if (!Number.isFinite(secs) || secs < lim[0] || secs > lim[1]) {
            errors.push(`${RULE_LABELS[rule]}: a timeout is ${platform === 'kick' ? '60 seconds to 7 days on Kick' : '1 second to 14 days'}.`);
        }
        value[rule] = { action, seconds: int(p.seconds, lim, PUNISH_DEFAULT.seconds), windowMin: int(p.windowMin, PUNISH_LIMITS.windowMin, PUNISH_DEFAULT.windowMin) };
        if (platform === 'kick') value[rule].seconds = Math.ceil(value[rule].seconds / 60) * 60;
    }
    return { value, errors };
}

export const usesTimeouts = (punish) => !!punish && typeof punish === 'object' && Object.values(punish).some((p) => p && (p.action === 'timeout' || p.action === 'escalate'));

/** roles: { broadcaster, mod, vip, sub }. Never the broadcaster or a moderator, and never a group the filters skip. */
export function mayTimeOut(roles = {}, exempt = null, platform = 'twitch') {
    if (roles.broadcaster || roles.mod) return false;
    return !isExempt(roles, exempt, platform);
}

/** What to do with one caught message. priorOffences: this viewer's earlier offences in this channel within the rule's window. */
export function decidePunishment({ rule, punish = null, roles = {}, exempt = null, platform = 'twitch', priorOffences = 0 } = {}) {
    const p = punish && typeof punish === 'object' ? punish[rule] : null;
    const action = p && PUNISH_ACTIONS.includes(p.action) ? p.action : 'delete';
    const seconds = p?.seconds || PUNISH_DEFAULT.seconds;
    const wants = action === 'timeout' || (action === 'escalate' && Number(priorOffences) > 0);
    if (!wants) return { action: 'delete', seconds: null, protected: false };
    if (!mayTimeOut(roles, exempt, platform)) return { action: 'delete', seconds: null, protected: true };
    return { action: 'timeout', seconds, protected: false };
}
export const windowMsFor = (rule, punish) => (Number(punish?.[rule]?.windowMin) || PUNISH_DEFAULT.windowMin) * 60_000;

/**
 * One caught message, start to end (both chat bots call this): count the viewer's earlier offences in the rule's window,
 * record this one, and decide. settings: features_enabled.automod. Returns decidePunishment's answer plus `offence` (1 = first).
 */
export function punishFor({ rule, settings = {}, roles = {}, platform = 'twitch', channel, user, offenceLog }) {
    const k = offenceLog.key(platform, channel, user);
    const prior = offenceLog.count(k, windowMsFor(rule, settings?.punish));
    offenceLog.record(k);
    return { ...decidePunishment({ rule, punish: settings?.punish, roles, exempt: settings?.exempt, platform, priorOffences: prior }), offence: prior + 1 };
}

const DAY_MS = 86_400_000;
export function createOffenceLog({ now = () => Date.now(), max = 20_000 } = {}) {
    const seen = new Map();   // 'platform:channel:user' -> [timestamps]
    const key = (platform, channel, user) => `${platform}:${String(channel)}:${String(user || '').toLowerCase()}`;
    return {
        key,
        /** Offences recorded in the last `ms` milliseconds. */
        count(k, ms) { const t = now(); return (seen.get(k) || []).filter((x) => t - x < ms).length; },
        record(k) {
            const t = now();
            const list = (seen.get(k) || []).filter((x) => t - x < DAY_MS);
            list.push(t);
            seen.delete(k);
            seen.set(k, list.slice(-50));
            while (seen.size > max) seen.delete(seen.keys().next().value);
        },
        size: () => seen.size,
    };
}
export const offences = createOffenceLog();

export function punishText(p) {
    if (!p || p.action !== 'timeout' || !p.seconds) return '';
    const s = Number(p.seconds);
    const unit = s % 86_400 === 0 ? [s / 86_400, 'day'] : s % 3600 === 0 ? [s / 3600, 'hour'] : s % 60 === 0 ? [s / 60, 'minute'] : [s, 'second'];
    return `timed out for ${unit[0]} ${unit[1]}${unit[0] === 1 ? '' : 's'}`;
}

/** The stream bot event a filter timeout writes to the event log (core/stream-bot/control 'mod.filter'). */
export function filterEvent({ platform, channelId, user, rule, seconds, ok, error = null, offence = 1 }) {
    return {
        platform, type: 'mod.filter', channelId: channelId == null ? null : String(channelId), internal: true,
        user: user ? { id: user.id == null ? null : String(user.id).slice(0, 64), login: user.login ? String(user.login).toLowerCase().slice(0, 60) : null, name: String(user.name || user.login || '').slice(0, 60) || null, roles: [] } : null,
        amount: seconds ?? null, currency: seconds ? 'seconds' : null, message: RULE_LABELS[rule] || rule,
        metadata: { rule, action: 'timeout', seconds: seconds ?? null, ok: !!ok, error: error ? String(error).slice(0, 200) : null, offence },
        raw: null, occurredAt: new Date(), dedupeKey: null,
    };
}

export const DELETE_SCOPE = 'moderator:manage:chat_messages';
const defaultGetSb = async () => (await import('../../core/stream-bot/index.js')).getStreamBot();
const reasonFor = (rule) => `CertiFried chat filter: ${RULE_LABELS[rule] || rule}`;

/** Write the timeout (done or not) to the stream bot's event log, on the profile the channel belongs to. Never throws. */
async function logToEventLog(sb, platform, channelId, ev) {
    try {
        const [p] = await sb.store.profilesForChannel(platform, String(channelId));
        if (p && sb.ingest?.internal) await sb.ingest.internal(p.profileId, ev);
        return !!p;
    } catch { return false; }
}

/**
 * Twitch: time a viewer out with the streamer's own Stream bot grant (the chat dock's timeout, core/stream-bot/helix.js banUser;
 * moderator:manage:banned_users). user: { id, login, name }. Returns { ok, error }; never throws.
 */
export async function twitchFilterTimeout({ broadcasterId, user, seconds, rule, offence = 1, getSb = defaultGetSb, logger = null }) {
    let ok = false;
    let error = null;
    let sb = null;
    try {
        sb = await getSb();
        const { grantFor } = await import('../../core/stream-bot/channel-grant.js');
        const g = await grantFor({ store: sb.store, broadcasterId, scope: 'moderator:manage:banned_users' });
        if (!g.ok) error = g.message;
        else {
            try { await sb.helix.banUser(g.profileId, { userId: String(user.id), seconds, reason: reasonFor(rule) }); ok = true; } catch (err) { error = err?.message || 'Twitch refused the timeout'; }
        }
    } catch (err) { error = err?.message || 'the stream bot is not ready'; }
    if (sb) await logToEventLog(sb, 'twitch', broadcasterId, filterEvent({ platform: 'twitch', channelId: broadcasterId, user, rule, seconds, ok, error, offence }));
    try { logger?.[ok ? 'info' : 'warn']?.(`[ChatFilter] Twitch timeout ${ok ? 'done' : 'failed'}`, { channel: String(broadcasterId), rule, seconds, offence, error }); } catch { /* ignore */ }
    return { ok, error };
}

/**
 * Twitch: remove one chat message with the same grant (moderator:manage:chat_messages). Without it the chat bot tries its own
 * sign-in (`asBot`), which Twitch accepts only in channels where the bot is a moderator. The error is the one the streamer can do
 * something about. Returns { ok, error }; never throws.
 */
export async function twitchFilterDelete({ broadcasterId, messageId, asBot = null, getSb = defaultGetSb }) {
    // The same Twitch call without a message id clears the whole chat.
    if (!/^[A-Za-z0-9-]{1,64}$/.test(String(messageId || ''))) return { ok: false, error: 'Twitch did not say which message it was.' };
    let error = null;
    try {
        const sb = await getSb();
        const { grantFor } = await import('../../core/stream-bot/channel-grant.js');
        const g = await grantFor({ store: sb.store, broadcasterId, scope: DELETE_SCOPE });
        if (g.ok) { await sb.helix.deleteChat(g.profileId, String(messageId)); return { ok: true, error: null }; }
        error = g.message;
    } catch (err) { error = err?.message || 'the stream bot is not ready'; }
    if (asBot) { try { await asBot(); return { ok: true, error: null }; } catch { /* the bot is no moderator there: the reason above is the one to fix */ } }
    return { ok: false, error };
}

/**
 * Kick: time a viewer out with the Kick channel bot sign-in (core/stream-bot/kick-api.js ban, scope moderation:ban; Kick counts
 * whole minutes). Returns { ok, error }; never throws.
 */
export async function kickFilterTimeout({ channelId, user, seconds, rule, offence = 1, getSb = defaultGetSb, kickApi = null, logger = null }) {
    let ok = false;
    let error = null;
    let sb = null;
    try {
        sb = await getSb().catch(() => null);
        let kick = kickApi || sb?.kick || null;
        if (!kick) kick = (await import('../../core/stream-bot/kick-api.js')).createKickApi();
        await kick.ban(String(channelId), String(user.id), { seconds });
        ok = true;
    } catch (err) { error = err?.message || 'Kick refused the timeout'; }
    if (sb) await logToEventLog(sb, 'kick', channelId, filterEvent({ platform: 'kick', channelId, user, rule, seconds, ok, error, offence }));
    try { logger?.[ok ? 'info' : 'warn']?.(`[ChatFilter] Kick timeout ${ok ? 'done' : 'failed'}`, { channel: String(channelId), rule, seconds, offence, error }); } catch { /* ignore */ }
    return { ok, error };
}

export default { PUNISH_RULES, PUNISH_ACTIONS, PUNISH_LIMITS, PUNISH_DEFAULT, RULE_LABELS, cleanPunish, usesTimeouts, mayTimeOut, decidePunishment, windowMsFor, punishFor, createOffenceLog, offences, punishText, filterEvent, twitchFilterTimeout, twitchFilterDelete, kickFilterTimeout };
