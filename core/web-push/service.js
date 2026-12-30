/*
 * Web Push: who gets which notification, and sending it (core/web-push/crypto.js for the encryption and VAPID).
 *
 *   createPushService({ store, keys: { publicKey, privateKey, subject }, fetchImpl, verifyGuild, guildName, ownerId, logger, now })
 *     .enabled                                     VAPID keys are set (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY in .env)
 *     .publicKey
 *     .subscribe(userId, subscription, { label, userAgent })     → { id }
 *     .unsubscribe(userId, endpoint) · .devices(userId) · .removeDevice(userId, id)
 *     .prefs(userId) → normalised settings · .savePrefs(userId, input, { manageableGuildIds, isOwner })
 *     .notifyUser(userId, category, { title, body, url, tag })   'highlights' | 'studio' | 'server_alerts' | 'test'
 *     .notifyGuild(guildId, category, { url, tag, streamer })    'mod_alerts' | 'needs_fixing' | 'go_live': people who switched it on for that
 *                                                                server, re-checked against Discord when sent (verifyGuild)
 *     .notifyOwner(category, payload)                            server alerts: BOT_OWNER_ID only
 *
 * Privacy: a payload carries a title, a short fixed sentence, a same-site link and a tag; never message content, names of
 * the people involved, or reasons. "New mod alert in <server>" is the most it says. At most 30 pushes per person per
 * hour, and the same tag within a minute is sent once. A push service answering 404 or 410 removes that device.
 * Tested in tests/web-push.test.js with a fake store and fetch.
 */
import { encryptPayload, vapidAuthorization, allowedEndpoint, deviceKind } from './crypto.js';

export const CATEGORIES = Object.freeze([
    { key: 'mod_alerts', label: 'Mod alerts', help: 'Harassment detector alerts and AI moderation cards, for servers you choose below.', perGuild: true, default: true },
    { key: 'needs_fixing', label: 'Something needs fixing', help: 'When the daily check finds that something stopped working in a server you choose below, for example because the bot lost a permission.', perGuild: true, default: true },
    { key: 'go_live', label: 'Go-live posts', help: 'When CertiFried posts a go-live in a server you choose below.', perGuild: true, default: false },
    { key: 'studio', label: 'CertiFried Studio', help: 'Studio lost its connection or closed unexpectedly.', perGuild: false, default: true },
    { key: 'highlights', label: 'Highlights ready', help: 'Your stream highlights are ranked and ready to clip.', perGuild: false, default: true },
    { key: 'server_alerts', label: 'Server alerts', help: 'Alerts from the CertiFried servers.', perGuild: false, default: true, ownerOnly: true },
]);
const KEYS = new Set(CATEGORIES.map((c) => c.key));
const PER_GUILD = CATEGORIES.filter((c) => c.perGuild).map((c) => c.key);
const HOURLY_MAX = 30;
const TAG_GAP_MS = 60_000;
const MAX_GUILDS = 100;

export function normalisePrefs(raw, { isOwner = false } = {}) {
    const p = raw && typeof raw === 'object' ? raw : {};
    const categories = {};
    for (const c of CATEGORIES) {
        if (c.ownerOnly && !isOwner) continue;
        categories[c.key] = typeof p.categories?.[c.key] === 'boolean' ? p.categories[c.key] : c.default;
    }
    const guilds = {};
    for (const [id, v] of Object.entries(p.guilds || {})) {
        if (!/^\d{15,22}$/.test(id) || !v || typeof v !== 'object') continue;
        const g = {};
        for (const k of PER_GUILD) if (v[k] === true) g[k] = true;
        if (Object.keys(g).length) guilds[id] = g;
    }
    return { categories, guilds };
}

/** Same-site paths only; anything else becomes the dashboard home. */
export function safeUrl(u) {
    const s = String(u || '/');
    return /^\/(?!\/)[A-Za-z0-9/_\-.?=&%#]*$/.test(s) && s.length <= 300 ? s : '/';
}
const short = (s, n) => String(s ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);

export function createPushService({ store, keys = {}, fetchImpl = (...a) => fetch(...a), verifyGuild = null, guildName = null, ownerId = process.env.BOT_OWNER_ID || null, logger = null, now = () => Date.now() } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[WebPush] ${msg}`, meta); } catch { /* ignore */ } };
    const enabled = !!(keys.publicKey && keys.privateKey && keys.subject);
    const sentTimes = new Map();   // userId -> [ms]
    const lastTag = new Map();     // userId|tag -> ms
    const isOwner = (userId) => !!(ownerId && String(userId) === String(ownerId));

    function allowSend(userId, tag) {
        const t = now();
        const list = (sentTimes.get(userId) || []).filter((x) => t - x < 3600_000);
        if (list.length >= HOURLY_MAX) return false;
        if (tag) {
            const k = `${userId}|${tag}`;
            if (lastTag.has(k) && t - lastTag.get(k) < TAG_GAP_MS) return false;
            lastTag.set(k, t);
            if (lastTag.size > 20_000) lastTag.clear();
        }
        list.push(t);
        sentTimes.set(userId, list);
        return true;
    }

    async function sendTo(target, payload) {
        const body = encryptPayload(JSON.stringify(payload), target);
        const headers = {
            Authorization: vapidAuthorization(target.endpoint, keys, { now: now() }),
            'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: payload.urgency || 'normal',
        };
        if (payload.g) headers.Topic = String(payload.g).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || undefined;
        if (!headers.Topic) delete headers.Topic;
        const res = await fetchImpl(target.endpoint, { method: 'POST', headers, body, redirect: 'error' });
        return res.status;
    }

    async function deliver(userId, payload) {
        if (!enabled) return { sent: 0, skipped: 'not_configured' };
        const targets = await store.targets(userId);
        let sent = 0;
        for (const t of targets) {
            if (!allowedEndpoint(t.endpoint)) { await store.removeById(t.id); continue; }
            try {
                const status = await sendTo(t, payload);
                if (status >= 200 && status < 300) { sent++; await store.markSuccess(t.id); } else if (status === 404 || status === 410) await store.removeById(t.id);
                else { await store.markFailure(t.id); log('info', 'push service refused', { status }); }
            } catch (err) { await store.markFailure(t.id).catch(() => {}); log('info', 'push failed', { error: err?.message }); }
        }
        return { sent };
    }

    function build({ title, body, url, tag, urgency }) {
        return { t: short(title || 'CertiFried', 60), b: short(body, 140), u: safeUrl(url), g: short(tag, 64) || null, ts: now(), ...(urgency === 'high' ? { urgency: 'high' } : {}) };
    }

    async function prefsFor(userId) { return normalisePrefs(await store.getPrefs(userId), { isOwner: isOwner(userId) }); }

    async function notifyUser(userId, category, payload = {}) {
        if (!enabled || !userId) return { sent: 0 };
        if (category !== 'test') {
            const c = CATEGORIES.find((x) => x.key === category);
            if (!c || c.perGuild || (c.ownerOnly && !isOwner(userId))) return { sent: 0 };
            if (!(await prefsFor(userId)).categories[category]) return { sent: 0 };
        }
        const p = build(payload);
        if (!allowSend(String(userId), p.g)) return { sent: 0, skipped: 'rate' };
        return deliver(String(userId), p);
    }

    async function notifyGuild(guildId, category, { url = '/', tag = null, streamer = null } = {}) {
        if (!enabled || !PER_GUILD.includes(category)) return { sent: 0 };
        const users = await store.guildSubscribers(guildId, category);
        if (!users.length) return { sent: 0 };
        const name = short((guildName && (await Promise.resolve(guildName(guildId)).catch(() => null))) || 'a server', 60);
        let sent = 0;
        for (const u of users) {
            if (!(await prefsFor(u)).categories[category]) continue;
            // Still a moderator or manager there (mod alerts), or still a member (go-live)? Asked of Discord at send time.
            if (verifyGuild && !(await Promise.resolve(verifyGuild(guildId, u, category)).catch(() => false))) continue;
            const p = category === 'mod_alerts'
                ? build({ title: 'Mod alert', body: `New mod alert in ${name}`, url, tag: tag || `mod-${guildId}`, urgency: 'high' })
                : category === 'needs_fixing' ? build({ title: 'Needs fixing', body: `Something stopped working in ${name}`, url, tag: tag || `fix-${guildId}` })
                : build({ title: 'Go-live', body: streamer ? `${short(streamer, 40)} is live (posted in ${name})` : `New go-live post in ${name}`, url, tag: tag || `live-${guildId}` });
            if (!allowSend(u, p.g)) continue;
            sent += (await deliver(u, p)).sent;
        }
        return { sent };
    }

    return {
        enabled, publicKey: keys.publicKey || null, categories: CATEGORIES,
        async subscribe(userId, sub, { label = null, userAgent = '' } = {}) {
            const endpoint = String(sub?.endpoint || '');
            const p256dh = String(sub?.keys?.p256dh || '');
            const auth = String(sub?.keys?.auth || '');
            if (!allowedEndpoint(endpoint)) throw Object.assign(new Error('That push service is not supported.'), { status: 400 });
            if (!/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || !/^[A-Za-z0-9_-]{20,24}$/.test(auth)) throw Object.assign(new Error('The browser sent incomplete push keys.'), { status: 400 });
            if ((await store.devices(userId)).length >= 10 && !(await store.hasEndpoint(userId, endpoint))) throw Object.assign(new Error('Ten devices is the limit. Remove one first.'), { status: 400 });
            const id = await store.upsert(userId, { endpoint, p256dh, auth, label: short(label, 60) || null, kind: deviceKind(userAgent, endpoint) });
            return { id };
        },
        async unsubscribe(userId, endpoint) { return { removed: await store.removeEndpoint(userId, String(endpoint || '')) }; },
        devices: (userId) => store.devices(userId),
        async removeDevice(userId, id) { return { removed: await store.removeDevice(userId, Number(id)) }; },
        prefs: prefsFor,
        async savePrefs(userId, input, { manageableGuildIds = [] } = {}) {
            const cur = await prefsFor(userId);
            const next = normalisePrefs({ categories: { ...cur.categories, ...(input?.categories || {}) }, guilds: input?.guilds ?? cur.guilds }, { isOwner: isOwner(userId) });
            // Servers can only be switched on where the dashboard lets this person manage the server right now.
            const allowed = new Set(manageableGuildIds.map(String));
            for (const id of Object.keys(next.guilds)) if (!allowed.has(id) && !cur.guilds[id]) delete next.guilds[id];
            if (Object.keys(next.guilds).length > MAX_GUILDS) throw Object.assign(new Error(`At most ${MAX_GUILDS} servers.`), { status: 400 });
            for (const k of Object.keys(next.categories)) if (!KEYS.has(k)) delete next.categories[k];
            await store.setPrefs(userId, next);
            return next;
        },
        notifyUser, notifyGuild,
        notifyOwner: (category, payload) => (ownerId ? notifyUser(ownerId, category, payload) : Promise.resolve({ sent: 0 })),
    };
}

export default { createPushService, CATEGORIES, normalisePrefs, safeUrl };
