/*
 * Stream bot wave 3 (W3.5, W3.4, W3.8): the extra triggers and their Twitch converters. Pure.
 *
 *   EXTRA_EVENT_TYPES                   trigger catalogue entries (registered with events.js registerEventType)
 *   normaliseExtraTwitch(subType, e, specKey)  EventSub notifications the core and wave 2 converters leave → event, or null
 *   describeExtra(ev)                   feed lines for the new types
 *
 * Twitch (all EventSub, through the subscriptions already in core/twitch-eventsub-manager.js):
 *   channel.chat.notification   gift_paid_upgrade / prime_paid_upgrade (sub.upgrade), pay_it_forward (sub.pay_forward),
 *                               bits_badge_tier (bits.badge), announcement (chat.announcement), unraid (raid.cancelled)
 *   channel.raid (outgoing)     raid.sent: you raided someone (app token)
 *   channel.channel_points_automatic_reward_redemption.add (v2)  redemption.automatic: highlight a message, unlock an emote …
 *   channel.shoutout.create / .receive   shoutout.sent / shoutout.received (moderator:read:shoutouts, met by moderator:manage:shoutouts)
 *   channel.charity_campaign.start / .progress / .stop   charity.start / charity.progress / charity.stop (channel:read:charity, new)
 *   channel.shared_chat.begin / .update / .end   shared_chat.begin / .update / .end (no scope)
 *   user.whisper.message        whisper: a whisper to the streamer (user:read:whispers, new). Never stored in the event log.
 * Raised by the stream bot itself (platform 'bot', or the viewer's platform with ev.internal):
 *   webhook.in        Webhook received (dashboard/routes/stream-bot-hooks.js)
 *   chat.combo        Emote combo ended (chat-patterns.js)       chat.pyramid / chat.pyramid_broken   (chat-patterns.js)
 *   emote.added / emote.removed   7TV and BetterTTV channel emotes (emote-watch.js)
 *   bid.won, bingo.won, votekick.passed   the wave 3 chat games (games.js)
 *
 * Not built: Guest Star (EventSub is still beta and needs moderator:read:guest_star); YouTube polls and members-only mode
 * (W3.5 is EventSub and Helix only).
 * Tested in tests/stream-bot-wave3.test.js.
 */
import { makeEvent, eventUser } from '../events.js';
import crypto from 'node:crypto';

const s = (o) => Object.freeze(o);
const str = (v, n = 100) => (v == null || v === '' ? null : String(v).slice(0, n));
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const SAMPLE_USER = { id: '100000001', login: 'maplefan_88', name: 'MapleFan_88', roles: ['subscriber'] };
const OTHER_CHANNEL = { id: '100000002', login: 'bramblebyte_live', name: 'BrambleByte_Live', roles: [] };

export const AUTO_REWARDS = Object.freeze(['any', 'send_highlighted_message', 'single_message_bypass_sub_mode', 'random_sub_emote_unlock',
    'chosen_sub_emote_unlock', 'chosen_modified_sub_emote_unlock']);
const AUTO_LABEL = Object.freeze({ any: 'Any automatic reward', send_highlighted_message: 'Highlight my message', single_message_bypass_sub_mode: 'Send a message in sub-only mode',
    random_sub_emote_unlock: 'Unlock a random sub emote', chosen_sub_emote_unlock: 'Unlock a chosen sub emote', chosen_modified_sub_emote_unlock: 'Modify a single emote' });

/** The hash of a webhook key, kept in the event (never the key itself). */
export const hookId = (key) => crypto.createHash('sha256').update(String(key || '')).digest('hex').slice(0, 16);

export const EXTRA_EVENT_TYPES = [
    // ── Twitch subscriptions (E3, E4) ──
    { type: 'sub.upgrade', label: 'Gift or Prime sub turned into a paid sub', group: 'Support', platforms: ['twitch'], fields: ['user', 'tier'],
        sample: s({ user: SAMPLE_USER, metadata: { from: 'gift', tier: '1000', gifter: 'BrambleByte_Live' } }) },
    { type: 'sub.pay_forward', label: 'Gift sub paid forward', group: 'Support', platforms: ['twitch'], fields: ['user'],
        sample: s({ user: SAMPLE_USER, metadata: { gifter: 'BrambleByte_Live', recipient: 'QuietMod' } }) },
    { type: 'bits.badge', label: 'Bits badge unlocked', group: 'Support', platforms: ['twitch'], fields: ['user', 'amount'],
        sample: s({ user: SAMPLE_USER, amount: 1000, currency: 'bits', message: 'Badge time', metadata: { tier: 1000 } }) },
    // ── Twitch chat and raids (E8, E25) ──
    { type: 'chat.announcement', label: 'Announcement sent', group: 'Chat', platforms: ['twitch'], fields: ['user', 'message'],
        sample: s({ user: { ...SAMPLE_USER, roles: ['moderator'] }, message: 'Stream starts in 5', metadata: { color: 'PRIMARY' } }) },
    { type: 'raid.sent', label: 'You raided a channel', group: 'Community', platforms: ['twitch'], fields: ['user', 'viewers'],
        sample: s({ user: OTHER_CHANNEL, amount: 42, currency: 'viewers', metadata: { viewers: 42 } }) },
    { type: 'raid.cancelled', label: 'Raid cancelled', group: 'Community', platforms: ['twitch'], fields: [],
        sample: s({ metadata: {} }) },
    { type: 'shoutout.sent', label: 'Shoutout sent', group: 'Community', platforms: ['twitch'], fields: ['user', 'viewers'],
        sample: s({ user: OTHER_CHANNEL, amount: 120, currency: 'viewers', metadata: { viewers: 120, moderator: 'QuietMod' } }) },
    { type: 'shoutout.received', label: 'Shoutout received', group: 'Community', platforms: ['twitch'], fields: ['user', 'viewers'],
        sample: s({ user: OTHER_CHANNEL, amount: 300, currency: 'viewers', metadata: { viewers: 300 } }) },
    // ── Twitch channel points (E11) ──
    { type: 'redemption.automatic', label: 'Automatic reward redeemed (highlight, emote unlock …)', group: 'Community', platforms: ['twitch'], fields: ['user', 'amount', 'message'],
        config: [{ name: 'reward', kind: 'select', label: 'Which reward', options: AUTO_REWARDS, default: 'any', optionLabels: AUTO_LABEL }],
        sample: s({ user: SAMPLE_USER, amount: 150, currency: 'points', message: 'look at me', metadata: { reward: 'send_highlighted_message', rewardLabel: AUTO_LABEL.send_highlighted_message } }),
        match: (cfg, ev) => !cfg.reward || cfg.reward === 'any' || ev.metadata?.reward === cfg.reward },
    // ── Twitch charity campaigns (E15) ──
    { type: 'charity.start', label: 'Charity campaign started', group: 'Support', platforms: ['twitch'], fields: ['amount', 'currency'],
        sample: s({ amount: 0, currency: 'USD', metadata: { charity: 'Maple Hollow Food Bank', target: 1500 } }) },
    { type: 'charity.progress', label: 'Charity campaign progress', group: 'Support', platforms: ['twitch'], fields: ['amount', 'currency'],
        sample: s({ amount: 320, currency: 'USD', metadata: { charity: 'Maple Hollow Food Bank', target: 1500 } }) },
    { type: 'charity.stop', label: 'Charity campaign ended', group: 'Support', platforms: ['twitch'], fields: ['amount', 'currency'],
        sample: s({ amount: 1610, currency: 'USD', metadata: { charity: 'Maple Hollow Food Bank', target: 1500 } }) },
    // ── Twitch shared chat (E28) ──
    { type: 'shared_chat.begin', label: 'Shared chat started', group: 'Chat', platforms: ['twitch'], fields: [],
        sample: s({ message: 'BrambleByte_Live', metadata: { host: 'BrambleByte_Live', channels: ['BrambleByte_Live', 'MapleFan_88'] } }) },
    { type: 'shared_chat.update', label: 'Shared chat changed', group: 'Chat', platforms: ['twitch'], fields: [],
        sample: s({ message: 'BrambleByte_Live', metadata: { host: 'BrambleByte_Live', channels: ['BrambleByte_Live', 'MapleFan_88', 'QuietMod'] } }) },
    { type: 'shared_chat.end', label: 'Shared chat ended', group: 'Chat', platforms: ['twitch'], fields: [],
        sample: s({ metadata: {} }) },
    // ── Twitch whispers (E24) ──
    { type: 'whisper', label: 'Whisper received', group: 'Chat', platforms: ['twitch'], fields: ['user', 'message'],
        sample: s({ user: SAMPLE_USER, message: 'psst, check your DMs' }) },
    // ── raised here ──
    { type: 'webhook.in', label: 'Webhook received', group: 'Web', platforms: ['bot'], fields: ['message'],
        sample: s({ message: '{"hello":"world"}', metadata: { body: { hello: 'world' }, hook: 'test' } }),
        // Only the automation whose own address was called (trigger_config.hook.key; the event carries its hash).
        match: (cfg, ev) => !!ev.test || (!!cfg.hook?.key && hookId(cfg.hook.key) === ev.metadata?.hook) },
    { type: 'chat.combo', label: 'Emote combo ended', group: 'Chat', platforms: ['twitch', 'kick'], fields: ['amount', 'message'],
        config: [{ name: 'min', kind: 'number', label: 'At least this many in a row', min: 2, max: 100, default: 3 }],
        sample: s({ amount: 5, currency: 'messages', message: 'Kappa', metadata: { emote: 'Kappa', count: 5, people: 5 } }),
        match: (cfg, ev) => ev.test || Number(ev.amount) >= (Number(cfg.min) || 3) },
    { type: 'chat.pyramid', label: 'Emote pyramid finished', group: 'Chat', platforms: ['twitch', 'kick'], fields: ['user', 'amount', 'message'],
        sample: s({ user: SAMPLE_USER, amount: 3, currency: 'wide', message: 'PogChamp', metadata: { emote: 'PogChamp', width: 3 } }) },
    { type: 'chat.pyramid_broken', label: 'Emote pyramid broken', group: 'Chat', platforms: ['twitch', 'kick'], fields: ['user', 'amount', 'message'],
        sample: s({ user: { ...SAMPLE_USER, name: 'QuietMod', login: 'quietmod' }, amount: 3, currency: 'wide', message: 'PogChamp', metadata: { emote: 'PogChamp', width: 3, builder: 'MapleFan_88' } }) },
    { type: 'emote.added', label: '7TV or BetterTTV emote added', group: 'Chat', platforms: ['twitch'], fields: ['message'],
        sample: s({ message: 'catJAM', metadata: { emote: 'catJAM', provider: '7tv' } }) },
    { type: 'emote.removed', label: '7TV or BetterTTV emote removed', group: 'Chat', platforms: ['twitch'], fields: ['message'],
        sample: s({ message: 'catJAM', metadata: { emote: 'catJAM', provider: 'bttv' } }) },
    { type: 'bid.won', label: 'Auction won (!bid)', group: 'Viewers', platforms: ['twitch', 'kick'], fields: ['user', 'amount', 'message'],
        sample: s({ user: SAMPLE_USER, amount: 1200, currency: 'points', message: 'Pick the next game', metadata: { item: 'Pick the next game', bid: 1200 } }) },
    { type: 'bingo.won', label: 'Emote bingo won', group: 'Viewers', platforms: ['twitch', 'kick'], fields: ['user', 'amount', 'message'],
        sample: s({ user: SAMPLE_USER, amount: 250, currency: 'points', message: 'Kappa', metadata: { emote: 'Kappa', prize: 250 } }) },
    { type: 'votekick.passed', label: 'Vote kick passed', group: 'Moderation', platforms: ['twitch', 'kick'], fields: ['user', 'amount'],
        sample: s({ user: SAMPLE_USER, amount: 5, currency: 'votes', metadata: { votes: 5, seconds: 60 } }) },
];
export const EXTRA_EVENT_NAMES = Object.freeze(EXTRA_EVENT_TYPES.map((t) => t.type));
/** Raised by the stream bot on a viewer's platform (ingest.allowInternal); `store: false` ones stay out of the event log. */
export const EXTRA_INTERNAL = Object.freeze(['chat.combo', 'chat.pyramid', 'chat.pyramid_broken', 'emote.added', 'emote.removed', 'bid.won', 'bingo.won', 'votekick.passed']);
export const EXTRA_UNSTORED = Object.freeze(['whisper', 'chat.combo']);

const tu = (e, p = 'user') => eventUser(e[`${p}_id`], e[`${p}_login`], e[`${p}_name`]);
const money = (a) => {
    if (!a || typeof a !== 'object') return { value: null, currency: null };
    const v = num(a.value);
    const places = Math.max(0, Math.min(4, num(a.decimal_places ?? a.decimal_place) ?? 2));
    return { value: v == null ? null : v / 10 ** places, currency: str(a.currency, 8) };
};

export function normaliseExtraTwitch(subType, e, specKey = subType) {
    if (!e || typeof e !== 'object') return null;
    const bid = e.broadcaster_user_id ?? null;
    const base = { channelId: bid, raw: e };
    switch (subType) {
        case 'channel.chat.notification': {
            if (e.source_broadcaster_user_id && String(e.source_broadcaster_user_id) !== String(bid)) return null;
            const who = e.chatter_is_anonymous ? null : eventUser(e.chatter_user_id, e.chatter_user_login, e.chatter_user_name);
            const dk = e.message_id ? `tw:notice:${e.message_id}` : null;
            switch (e.notice_type) {
                case 'gift_paid_upgrade': case 'prime_paid_upgrade': {
                    const g = e.gift_paid_upgrade || {};
                    const pr = e.prime_paid_upgrade || {};
                    return makeEvent('twitch', 'sub.upgrade', { ...base, user: who, message: e.message?.text || null, dedupeKey: dk,
                        metadata: { from: e.notice_type === 'prime_paid_upgrade' ? 'prime' : 'gift', tier: str(pr.sub_tier, 8), gifter: g.gifter_is_anonymous ? null : str(g.gifter_user_name || g.gifter_user_login) } });
                }
                case 'pay_it_forward': {
                    const f = e.pay_it_forward || {};
                    return makeEvent('twitch', 'sub.pay_forward', { ...base, user: who, dedupeKey: dk,
                        metadata: { gifter: f.gifter_is_anonymous ? null : str(f.gifter_user_name || f.gifter_user_login) } });
                }
                case 'bits_badge_tier': {
                    const tier = num(e.bits_badge_tier?.tier);
                    return makeEvent('twitch', 'bits.badge', { ...base, user: who, amount: tier, currency: 'bits', message: e.message?.text || null, dedupeKey: dk, metadata: { tier } });
                }
                case 'announcement':
                    return makeEvent('twitch', 'chat.announcement', { ...base, user: who, message: e.message?.text || '', dedupeKey: dk, metadata: { color: str(e.announcement?.color, 20) } });
                case 'unraid':
                    return makeEvent('twitch', 'raid.cancelled', { ...base, dedupeKey: dk, metadata: {} });
                default:
                    return null;
            }
        }
        case 'channel.raid': {
            if (specKey !== 'channel.raid:out' || !e.from_broadcaster_user_id) return null;
            return makeEvent('twitch', 'raid.sent', { ...base, channelId: e.from_broadcaster_user_id, user: tu(e, 'to_broadcaster_user'),
                amount: e.viewers, currency: 'viewers', dedupeKey: `tw:raidout:${e.from_broadcaster_user_id}:${e.to_broadcaster_user_id}:${Math.floor(Date.now() / 60000)}`,
                metadata: { viewers: num(e.viewers) } });
        }
        case 'channel.channel_points_automatic_reward_redemption.add': {
            const r = e.reward || {};
            const type = str(r.type, 60);
            return makeEvent('twitch', 'redemption.automatic', { ...base, user: tu(e), amount: r.channel_points ?? r.cost, currency: 'points',
                message: e.message?.text ?? (typeof e.user_input === 'string' ? e.user_input : null), occurredAt: e.redeemed_at,
                dedupeKey: e.id ? `tw:autoredeem:${e.id}` : null,
                metadata: { reward: type, rewardLabel: AUTO_LABEL[type] || (type ? type.replace(/_/g, ' ') : null), emote: str(r.emote?.name ?? r.unlocked_emote?.name) } });
        }
        case 'channel.shoutout.create':
            return makeEvent('twitch', 'shoutout.sent', { ...base, user: tu(e, 'to_broadcaster_user'), amount: e.viewer_count, currency: 'viewers', occurredAt: e.started_at,
                metadata: { viewers: num(e.viewer_count), moderator: str(e.moderator_user_name || e.moderator_user_login) } });
        case 'channel.shoutout.receive':
            return makeEvent('twitch', 'shoutout.received', { ...base, user: tu(e, 'from_broadcaster_user'), amount: e.viewer_count, currency: 'viewers', occurredAt: e.started_at,
                metadata: { viewers: num(e.viewer_count) } });
        case 'channel.charity_campaign.start': case 'channel.charity_campaign.progress': case 'channel.charity_campaign.stop': {
            const phase = subType.split('.').pop();
            const cur = money(e.current_amount);
            const target = money(e.target_amount);
            return makeEvent('twitch', `charity.${phase}`, { ...base, amount: cur.value, currency: cur.currency, message: e.charity_name || null,
                dedupeKey: phase === 'progress' ? null : `tw:charity:${phase}:${e.id}`,
                metadata: { charity: str(e.charity_name, 200), target: target.value, campaignId: str(e.id, 64) } });
        }
        case 'channel.shared_chat.begin': case 'channel.shared_chat.update': case 'channel.shared_chat.end': {
            const phase = subType.split('.').pop();
            const host = str(e.host_broadcaster_user_name || e.host_broadcaster_user_login);
            // logins beside the names (2026-12-28): {collab.*} links a channel whose display name is not its login (another script).
            const people = (Array.isArray(e.participants) ? e.participants : []).slice(0, 20)
                .map((x) => ({ name: str(x?.broadcaster_user_name || x?.broadcaster_user_login), login: str(x?.broadcaster_user_login, 25) || '' }))
                .filter((x) => x.name);
            const channels = people.map((x) => x.name);
            const logins = people.map((x) => x.login);
            return makeEvent('twitch', `shared_chat.${phase}`, { ...base, message: host, metadata: { host, channels, logins, sessionId: str(e.session_id, 64) } });
        }
        case 'user.whisper.message':
            return makeEvent('twitch', 'whisper', { channelId: e.to_user_id ?? null, raw: null, user: tu(e, 'from_user'), message: e.whisper?.text ?? '',
                dedupeKey: e.whisper_id ? `tw:whisper:${e.whisper_id}` : null, metadata: {} });
        default:
            return null;
    }
}

export function describeExtra(ev) {
    const who = ev.user?.name || 'Someone';
    const m = ev.metadata || {};
    const amt = ev.amount != null ? Number(ev.amount).toLocaleString('en-US', { maximumFractionDigits: 2 }) : '';
    switch (ev.type) {
        case 'sub.upgrade': return `${who} turned their ${m.from === 'prime' ? 'Prime' : 'gift'} sub into a paid sub`;
        case 'sub.pay_forward': return `${who} paid a gift sub forward${m.gifter ? ` (from ${m.gifter})` : ''}`;
        case 'bits.badge': return `${who} unlocked the ${amt} Bits badge`;
        case 'chat.announcement': return `Announcement: ${String(ev.message || '').slice(0, 120)}`;
        case 'raid.sent': return `You raided ${who} with ${amt} viewers`;
        case 'raid.cancelled': return 'Raid cancelled';
        case 'shoutout.sent': return `Shoutout to ${who}`;
        case 'shoutout.received': return `${who} gave you a shoutout`;
        case 'redemption.automatic': return `${who} redeemed ${m.rewardLabel || 'an automatic reward'}`;
        case 'charity.start': return `Charity campaign started: ${m.charity || 'charity'}`;
        case 'charity.progress': return `Charity: ${amt} ${ev.currency || ''} of ${m.target ?? '?'}`.trim();
        case 'charity.stop': return `Charity campaign ended at ${amt} ${ev.currency || ''}`.trim();
        case 'shared_chat.begin': return `Shared chat started${m.host ? ` (host ${m.host})` : ''}`;
        case 'shared_chat.update': return `Shared chat: ${(m.channels || []).join(', ') || 'changed'}`;
        case 'shared_chat.end': return 'Shared chat ended';
        case 'whisper': return `Whisper from ${who}`;
        case 'webhook.in': return 'Webhook received';
        case 'chat.combo': return `${amt}x ${String(ev.message || '').slice(0, 40)} combo`;
        case 'chat.pyramid': return `${who} built a ${amt}-wide ${String(ev.message || '').slice(0, 40)} pyramid`;
        case 'chat.pyramid_broken': return `${who} broke ${m.builder || 'a'}${m.builder ? "'s" : ''} pyramid`;
        case 'emote.added': return `Emote added: ${ev.message} (${m.provider === 'bttv' ? 'BetterTTV' : '7TV'})`;
        case 'emote.removed': return `Emote removed: ${ev.message} (${m.provider === 'bttv' ? 'BetterTTV' : '7TV'})`;
        case 'bid.won': return `${who} won ${m.item || 'the auction'} for ${amt}`;
        case 'bingo.won': return `${who} won emote bingo with ${ev.message}`;
        case 'votekick.passed': return `Vote kick passed against ${who} (${amt} votes)`;
        default: return null;
    }
}

export default { EXTRA_EVENT_TYPES, EXTRA_EVENT_NAMES, EXTRA_INTERNAL, EXTRA_UNSTORED, AUTO_REWARDS, normaliseExtraTwitch, describeExtra, hookId };
