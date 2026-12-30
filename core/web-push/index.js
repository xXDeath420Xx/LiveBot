/*
 * Web Push for the installable dashboard app (2026-11-21). Module map:
 *
 *   crypto.js   RFC 8291 encryption, RFC 8292 VAPID, endpoint allow-list (no dependency)
 *   store.js    push_subscriptions, push_preferences (migration 485)
 *   service.js  categories, settings, sending, rate limits
 *
 *   getPush()                       the process-wide service (keys from VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT)
 *   pushModAlert(guildId)           a harassment-detector alert or an AI moderation card was posted in that server
 *   pushGoLive(guildId, streamer)   CertiFried posted a go-live there
 *   pushNeedsFixing(guildId)        the daily check found something that stopped working there (core/perm-drift.js)
 *   phoneOffer(userId, page)        what the dashboard may offer this person to get on their phone on that page, or null
 *   pushStudioLost(ownerDiscordId, { live })   the streamer's CertiFried Studio dropped its connection
 *   watchServerAlerts(client)       a webhook message in #server-alerts → a push to the owner only
 * The hooks are fire-and-forget: they never throw and never wait for a push service.
 */
import { createPushStore } from './store.js';
import { createPushService } from './service.js';
import { privateValue } from '../private-values.js';

let instance = null;

function botGuild(guildId) {
    try { return globalThis.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId) || null; } catch { return null; }
}

/** Is this person still allowed to get this server's category? Mod alerts: Manage Server or a bot-manager role (the
 * dashboard's own rule, core/protection-exempt.js liveConfigAccess) or Moderate Members. What needs fixing is for those who
 * can open the dashboard. Go-live: still a member. */
export async function verifyGuildAccess(guildId, userId, category) {
    const guild = botGuild(guildId);
    if (!guild) return false;
    const member = await guild.members.fetch(String(userId)).catch(() => null);
    if (!member) return false;
    if (category === 'go_live') return true;
    try {
        if (member.permissions?.has?.('ManageGuild') || member.permissions?.has?.('Administrator')) return true;
        if (category !== 'needs_fixing' && member.permissions?.has?.('ModerateMembers')) return true;
        const { liveConfigAccess } = await import('../protection-exempt.js');
        return !!(await liveConfigAccess(guild, String(userId)))?.ok;
    } catch { return false; }
}

export function getPush() {
    if (instance) return instance;
    const build = async () => {
        const [{ default: pool }, { default: encryption }, { default: logger }] = await Promise.all([
            import('../../utils/db.js'), import('../../utils/encryption.js'), import('../../utils/logger.js'),
        ]);
        return createPushService({
            store: createPushStore({ db: pool, encryption }),
            keys: { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY, subject: process.env.VAPID_SUBJECT || 'https://certifriedmultitool.com' },
            verifyGuild: verifyGuildAccess,
            guildName: (id) => botGuild(id)?.name || null,
            logger,
        });
    };
    // A thin proxy so callers can use getPush().x() before the lazy imports finish.
    const ready = build();
    const call = (name) => async (...args) => (await ready)[name](...args);
    instance = {
        ready,
        get enabled() { return !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY); },
        get publicKey() { return process.env.VAPID_PUBLIC_KEY || null; },
        subscribe: call('subscribe'), unsubscribe: call('unsubscribe'), devices: call('devices'), removeDevice: call('removeDevice'),
        prefs: call('prefs'), savePrefs: call('savePrefs'), notifyUser: call('notifyUser'), notifyGuild: call('notifyGuild'), notifyOwner: call('notifyOwner'),
        async available() { try { return await (await import('../../utils/db.js')).default.query('SELECT 1 FROM push_subscriptions LIMIT 0').then(() => true); } catch { return false; } },
    };
    return instance;
}

const quiet = (p) => { Promise.resolve(p).catch(() => {}); };

export function pushModAlert(guildId) {
    if (!guildId) return;
    quiet(getPush().notifyGuild(String(guildId), 'mod_alerts', { url: `/manage/${guildId}`, tag: `mod-${guildId}` }));
}
export function pushGoLive(guildId, streamer = null) {
    if (!guildId) return;
    quiet(getPush().notifyGuild(String(guildId), 'go_live', { url: `/manage/${guildId}`, tag: `live-${guildId}-${String(streamer || '').toLowerCase().slice(0, 20)}`, streamer }));
}
export function pushNeedsFixing(guildId, push = getPush()) {
    if (!guildId) return;
    quiet(push.notifyGuild(String(guildId), 'needs_fixing', { url: `/manage/${guildId}`, tag: `fix-${guildId}` }));
}

/** Dashboard page -> what of it can reach a phone. The pages show one line about it, never a window that asks. */
const ON_PHONE = Object.freeze({
    overview: 'when something here needs fixing', 'message-threats': 'new mod alerts', 'ai-moderation': 'new mod alerts', streamers: 'go-live posts',
});
/** Null where there is nothing to offer: another page, notifications not set up on this site, or a person who has them already. */
export async function phoneOffer(userId, page, push = getPush()) {
    const what = Object.hasOwn(ON_PHONE, String(page)) ? ON_PHONE[page] : null;
    try { return what && userId && push.enabled && !(await push.devices(String(userId))).length ? what : null; } catch { return null; }
}
/** Wave B: a moderator pinged the streamer (!ping or the Studio Web button). Never shown on stream. */
export function pushModPing(ownerDiscordId, { from = 'A moderator', text = '' } = {}) {
    if (!ownerDiscordId) return;
    quiet(getPush().notifyUser(String(ownerDiscordId), 'studio', {
        title: `${String(from).slice(0, 40)} needs you`, body: String(text || 'A moderator pinged you').slice(0, 200), url: '/studio/web/moderation', tag: 'mod-ping',
    }));
}
export function pushStudioLost(ownerDiscordId, { live = false } = {}) {
    if (!ownerDiscordId) return;
    quiet(getPush().notifyUser(String(ownerDiscordId), 'studio', {
        title: 'CertiFried Studio', body: live ? 'Studio lost its connection while you were live' : 'Studio lost its connection', url: '/stream/bot/devices', tag: 'studio-lost',
    }));
}

/** #server-alerts gets the server alerts through a webhook (server-guard and Alertmanager); each one also pings the
 * owner's devices with a fixed sentence. Content is never copied into the push. */
export function watchServerAlerts(client, channelId = process.env.SERVER_ALERTS_CHANNEL_ID || privateValue('serverAlertsChannel')) {
    if (!client?.on || !channelId) return;
    client.on('messageCreate', (m) => {
        try {
            if (m.channelId !== channelId || !m.webhookId) return;
            quiet(getPush().notifyOwner('server_alerts', { title: 'Server alert', body: 'New alert in #server-alerts', url: '/super-admin', tag: `srv-${m.id}`, urgency: 'high' }));
        } catch { /* never break message handling */ }
    });
}

export default { getPush, pushModAlert, pushGoLive, pushNeedsFixing, pushStudioLost, watchServerAlerts, verifyGuildAccess, phoneOffer };
