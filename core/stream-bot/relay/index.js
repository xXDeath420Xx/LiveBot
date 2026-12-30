/*
 * Cross-platform chat relay (Wave H, gap #25): chat lines passed between the streamer's linked Twitch, Kick and YouTube chats
 * and one Discord channel, in the directions the streamer switched on. Off by default (Studio Web, Chat relay).
 *
 *   createRelay(deps) → { onEvent(profileId, pub), onDiscord(msg), decide(settings, line), stats(profileId), forget(profileId) }
 *       deps: settingsOf(pid), channelsFor(pid), sendChat({ profileId, platform, channelId, login, text }),
 *             postDiscord({ ownerId, guildId, channelId, text }), mayReadDiscord({ ownerId, guildId, channelId }), profileOf(pid),
 *             profilesForDiscord(guildId, channelId),
 *             isEcho(ev), isOwnBot(platform, userId, line), ignoreLogins[], loadState(pid), saveState(pid, st), now, schedule(fn, ms), logger
 *   attachRelay(box) → the service (box.relay): wraps feed.publish (after Wave B moderation, so its removals are seen) and
 *       exports onDiscordMessage for the bot's messageCreate.
 *
 * Loop prevention, in order: the bot's own accounts and the streamer's own bot account are never passed on (when that account is
 * the channel's own, only the echoes of CertiFried's sends; the streamer's own lines are relayed as before); a line the bot
 * itself sent (ingest's echo guard) is not either; a line that starts with a relay tag ("[Kick] …") is never passed on again;
 * and each target remembers what the relay sent it for two minutes, so the same text coming back from that platform is
 * dropped. Discord: bot authors are ignored (the relay posts as the bot).
 * Filters: commands (prefix) skipped by default, known bots skipped, roles-only mode, the streamer's blocklist, links stripped
 * or the line skipped, a length cap. A line waits holdSeconds; a removal of that message (mod.delete) or of its author
 * (mod.ban, mod.timeout) in the meantime drops it, so lines CertiFried's or Twitch's filters remove are not passed on.
 * Rate limits per profile and target (token buckets): Twitch and Kick 20 lines in 30 s, YouTube 6 a minute plus the daily cap,
 * Discord 5 in 5 s. Over the limit the line is dropped and counted. YouTube sends are off until confirmed (settings.js).
 * A Discord message is passed on only while the streamer manages that server and could read the channel there themselves, asked live
 * (core/stream-bot/live.js mayReadDiscord): whoever left the server or lost their rights does not keep an ear in it.
 * Nothing is stored except the YouTube count for today (profile settings key `relayState`). Tested in tests/wave-h-relay.test.js.
 */
import { relayOf, targetsFor, KNOWN_BOTS, PLATFORM_NAMES } from './settings.js';
import { echoLine } from '../channel-basics/self-echo.js';

export const BUCKETS = Object.freeze({ twitch: [20, 30_000], kick: [20, 30_000], youtube: [6, 60_000], discord: [5, 5_000] });
export const MAX_OUT = Object.freeze({ twitch: 480, kick: 480, youtube: 200, discord: 1900 });
const RELAY_TAG = /^\s*\[(twitch|kick|youtube|discord)\]\s/i;
const LINK = /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]{2,}\.(?:com|net|org|tv|gg|io|ly|co|me|xyz|link|be)(?:\/\S*)?/gi;
const MEMORY_MS = 120_000;
const SOURCES = new Set(['twitch', 'kick', 'youtube']);

const norm = (t) => String(t || '').replace(/^\s*\[[a-z]+\]\s+[^:]{1,60}:\s*/i, '').trim().toLowerCase().replace(/\s+/g, ' ');
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Should this line be passed on, and with what text? Pure. line: { platform, user: { login, name, roles }, message }. */
export function decide(settings, line, { prefix = '!', ignoreLogins = [] } = {}) {
    const s = relayOf(settings);
    let text = String(line?.message || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    const login = String(line?.user?.login || line?.user?.name || '').toLowerCase();
    const roles = Array.isArray(line?.user?.roles) ? line.user.roles : [];
    if (!text) return { ok: false, why: 'empty' };
    if (RELAY_TAG.test(text)) return { ok: false, why: 'loop' };
    if (login && ignoreLogins.map((x) => String(x).toLowerCase()).includes(login)) return { ok: false, why: 'loop' };
    if (s.skipBots && (roles.includes('bot') || KNOWN_BOTS.includes(login))) return { ok: false, why: 'bot' };
    if (s.skipCommands && (text.startsWith(prefix) || /^[!?]/.test(text))) return { ok: false, why: 'command' };
    if (s.onlyRoles.length && !roles.includes('broadcaster') && !s.onlyRoles.some((r) => roles.includes(r))) return { ok: false, why: 'role' };
    const low = text.toLowerCase();
    if (s.blocklist.some((w) => low.includes(w))) return { ok: false, why: 'blocked' };
    if (LINK.test(text)) {
        LINK.lastIndex = 0;
        if (s.links === 'skip') return { ok: false, why: 'link' };
        if (s.links === 'strip') text = text.replace(LINK, '[link]').replace(/\s+/g, ' ').trim();
    }
    LINK.lastIndex = 0;
    if (text.length > s.maxLength) text = `${text.slice(0, s.maxLength - 1)}…`;
    return { ok: true, text };
}

/** The line as the target shows it: "[Kick] name: text". */
export function formatLine(settings, source, name, text, target) {
    const s = relayOf(settings);
    const who = String(name || 'someone').replace(/[\u0000-\u001f\u007f:]/g, ' ').trim().slice(0, 40) || 'someone';
    const head = s.showPlatform ? `[${PLATFORM_NAMES[source] || source}] ${who}: ` : `${who}: `;
    const max = MAX_OUT[target] || 480;
    let out = `${head}${text}`;
    if (target === 'discord') out = out.replace(/@(everyone|here)/gi, '@​$1');
    return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

export function createRelay({
    settingsOf, channelsFor, sendChat, postDiscord, mayReadDiscord = async () => false, profileOf, profilesForDiscord = async () => [], isEcho = () => false, isOwnBot = () => false,
    ignoreLogins = [], loadState = async () => null, saveState = async () => {}, now = () => Date.now(),
    schedule = (fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h; }, logger = null,
} = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotRelay] ${msg}`, meta); } catch { /* ignore */ } };
    const buckets = new Map();   // pid:target -> { tokens, at }
    const sent = new Map();      // pid:target -> [{ t, at }]
    const pending = new Map();   // pid:platform:messageId -> { cancelled, userId }
    const counters = new Map();  // pid -> { sent, dropped: {} }

    const count = (pid, key) => {
        const c = counters.get(pid) || { sent: 0, dropped: {} };
        if (key === 'sent') c.sent++; else c.dropped[key] = (c.dropped[key] || 0) + 1;
        counters.set(pid, c);
    };
    function take(pid, target) {
        const [cap, windowMs] = BUCKETS[target] || [10, 30_000];
        const k = `${pid}:${target}`;
        const b = buckets.get(k) || { tokens: cap, at: now() };
        b.tokens = Math.min(cap, b.tokens + ((now() - b.at) / windowMs) * cap);
        b.at = now();
        if (b.tokens < 1) { buckets.set(k, b); return false; }
        b.tokens -= 1;
        buckets.set(k, b);
        return true;
    }
    function remember(pid, target, text) {
        const k = `${pid}:${target}`;
        const list = (sent.get(k) || []).filter((e) => now() - e.at < MEMORY_MS);
        list.push({ t: norm(text), at: now() });
        sent.set(k, list.slice(-100));
    }
    function cameBack(pid, platform, text) {
        const t = norm(text);
        return (sent.get(`${pid}:${platform}`) || []).some((e) => now() - e.at < MEMORY_MS && e.t === t);
    }
    async function youtubeAllowed(pid, s) {
        const st = (await loadState(pid).catch(() => null)) || {};
        const day = dayOf(now());
        const used = st.day === day ? Number(st.youtube) || 0 : 0;
        if (used >= s.youtube.dailyCap) return false;
        await saveState(pid, { day, youtube: used + 1 }).catch(() => {});
        return true;
    }

    async function deliver(pid, s, source, name, text) {
        const targets = targetsFor(s, source);
        let n = 0;
        for (const target of targets) {
            const line = formatLine(s, source, name, text, target);
            if (!take(pid, target)) { count(pid, 'rate'); continue; }
            try {
                if (target === 'discord') {
                    const p = await profileOf(pid);
                    if (!p || !s.discord.guildId || !s.discord.channelId) { count(pid, 'setup'); continue; }
                    remember(pid, target, line);
                    const r = await postDiscord({ ownerId: p.ownerDiscordId, guildId: s.discord.guildId, channelId: s.discord.channelId, text: line });
                    if (r?.ok) { count(pid, 'sent'); n++; } else count(pid, 'failed');
                    continue;
                }
                if (target === 'youtube' && !(await youtubeAllowed(pid, s))) { count(pid, 'cap'); continue; }
                for (const c of (await channelsFor(pid).catch(() => [])).filter((x) => x.platform === target)) {
                    remember(pid, target, line);
                    const r = await sendChat({ profileId: pid, platform: target, channelId: c.platform_user_id, login: c.login, text: line });
                    if (r?.ok) { count(pid, 'sent'); n++; } else count(pid, 'failed');
                }
            } catch (err) {
                count(pid, 'failed');
                log('debug', 'send failed', { target, error: err?.message });
            }
        }
        return n;
    }

    async function onChat(pid, pub) {
        const p = await profileOf(pid);
        if (!p?.enabled) return 0;
        const s = relayOf(await settingsOf(pid));
        if (!targetsFor(s, pub.platform).length) return 0;
        if (pub.metadata?.echo === true) { count(pid, 'loop'); return 0; }   // sent by CertiFried (ingest worked it out once)
        if (pub.user?.id && isOwnBot(pub.platform, String(pub.user.id), echoLine(pub))) { count(pid, 'loop'); return 0; }
        if (isEcho(pub)) { count(pid, 'loop'); return 0; }
        if (cameBack(pid, pub.platform, pub.message)) { count(pid, 'loop'); return 0; }
        const d = decide(s, pub, { ignoreLogins });
        if (!d.ok) { count(pid, d.why === 'loop' ? 'loop' : 'filtered'); return 0; }
        const name = pub.user?.name || pub.user?.login || 'someone';
        const go = () => deliver(pid, s, pub.platform, name, d.text);
        const mid = pub.metadata?.messageId;
        if (!s.holdSeconds) return go();
        const key = `${pid}:${pub.platform}:${mid || `${pub.user?.id || ''}:${now()}`}`;
        const entry = { cancelled: false, userId: pub.user?.id ? String(pub.user.id) : null, platform: pub.platform, pid };
        pending.set(key, entry);
        return new Promise((resolve) => {
            schedule(() => {
                pending.delete(key);
                if (entry.cancelled) { count(pid, 'removed'); resolve(0); return; }
                go().then(resolve, () => resolve(0));
            }, s.holdSeconds * 1000);
        });
    }

    function onRemoval(pid, pub) {
        const mid = pub.metadata?.messageId || null;
        const uid = pub.user?.id ? String(pub.user.id) : null;
        for (const [k, e] of pending) {
            if (e.pid !== pid || e.platform !== pub.platform) continue;
            if ((mid && k.endsWith(`:${mid}`)) || ((pub.type === 'mod.ban' || pub.type === 'mod.timeout') && uid && e.userId === uid) || pub.type === 'mod.clear') e.cancelled = true;
        }
    }

    return {
        decide,
        async onEvent(profileId, pub) {
            const pid = Number(profileId);
            if (!pub || pub.test) return 0;
            if (pub.type === 'mod.delete' || pub.type === 'mod.ban' || pub.type === 'mod.timeout' || pub.type === 'mod.clear') { onRemoval(pid, pub); return 0; }
            if (pub.type !== 'chat' || !SOURCES.has(pub.platform)) return 0;
            if (pub.metadata?.privacy) return 0;   // the viewer opted out of their chat being kept (core/viewer-optouts.js)
            try { return await onChat(pid, pub); } catch (err) { log('debug', 'relay failed', { error: err?.message }); return 0; }
        },
        /** A message in a Discord channel (the bot's messageCreate). Only the relay's chosen channel, never bot authors. */
        async onDiscord(msg) {
            try {
                if (!msg || msg.author?.bot || msg.webhookId) return 0;
                const guildId = String(msg.guildId || ''); const channelId = String(msg.channelId || '');
                if (!/^\d{17,20}$/.test(guildId) || !/^\d{17,20}$/.test(channelId)) return 0;
                let n = 0;
                for (const pid of await profilesForDiscord(guildId, channelId)) {
                    const s = relayOf(await settingsOf(pid));
                    if (s.discord.guildId !== guildId || s.discord.channelId !== channelId || !targetsFor(s, 'discord').length) continue;
                    const p = await profileOf(pid);
                    if (!p?.enabled || !await mayReadDiscord({ ownerId: p.ownerDiscordId, guildId, channelId })) { count(pid, 'access'); continue; }
                    if (cameBack(pid, 'discord', msg.content)) { count(pid, 'loop'); continue; }
                    const d = decide(s, { platform: 'discord', user: { login: msg.author?.username, name: msg.member?.displayName || msg.author?.globalName || msg.author?.username, roles: [] }, message: msg.content }, { ignoreLogins });
                    if (!d.ok) { count(pid, 'filtered'); continue; }
                    n += await deliver(pid, s, 'discord', msg.member?.displayName || msg.author?.globalName || msg.author?.username, d.text);
                }
                return n;
            } catch (err) { log('debug', 'discord relay failed', { error: err?.message }); return 0; }
        },
        stats(profileId) {
            const c = counters.get(Number(profileId)) || { sent: 0, dropped: {} };
            return { sent: c.sent, dropped: { ...c.dropped }, waiting: [...pending.values()].filter((e) => e.pid === Number(profileId)).length };
        },
        async youtubeToday(profileId) {
            const st = (await loadState(Number(profileId)).catch(() => null)) || {};
            return st.day === dayOf(now()) ? Number(st.youtube) || 0 : 0;
        },
        forget(profileId) { for (const k of [...buckets.keys(), ...sent.keys()]) if (k.startsWith(`${profileId}:`)) { buckets.delete(k); sent.delete(k); } },
    };
}

let current = null;
/** For the bot's messageCreate: hand a Discord message to the relay (no-op until the stream bot has attached it). */
export function onDiscordMessage(msg) { if (current) current.onDiscord(msg).catch?.(() => {}); }

/** Attach to the stream bot (core/stream-bot/index.js build(), after Wave G). */
export async function attachRelay(box) {
    const { store, feed, io, logger, pool } = box;
    const prefix = store.prefix || 'stream_bot_';
    const cache = new Map();
    const settingsOf = async (pid) => {
        const hit = cache.get(pid);
        if (hit && Date.now() - hit.at < 15_000) return hit.value;
        const value = relayOf(await store.getSettingsKey(pid, 'relay').catch(() => null));
        cache.set(pid, { at: Date.now(), value });
        return value;
    };
    let discordMap = null; let discordMapAt = 0;
    let ownBot = () => false;
    try { const m = await import('../channel-basics/bot-accounts.js'); ownBot = (p, id, line) => m.isOwnBotSync(p, id, line); } catch { /* no own bots */ }
    const relay = createRelay({
        settingsOf, channelsFor: (pid) => io.channelsFor(pid), sendChat: (m) => io.sendChat(m), postDiscord: (m) => io.postDiscord(m),
        mayReadDiscord: (m) => io.mayReadDiscord(m),
        profileOf: (pid) => store.getProfile(pid), isEcho: (ev) => !!box.ingest?.isEcho?.(ev), isOwnBot: ownBot,
        ignoreLogins: [process.env.TWITCH_BOT_USERNAME, process.env.TWITCH_USERNAME, process.env.KICK_BOT_USERNAME].filter(Boolean),
        loadState: (pid) => store.getSettingsKey(pid, 'relayState'), saveState: (pid, st) => store.setSettingsKey(pid, 'relayState', st),
        // Every Discord message in every server comes through here, so the relay's Discord channels are read once a minute into a
        // map (channel id → profiles) and a message in any other channel costs one Map lookup, no query.
        profilesForDiscord: async (guildId, channelId) => {
            if (!discordMap || Date.now() - discordMapAt > 60_000) {
                discordMapAt = Date.now();
                try {
                    const [rows] = await pool.query(`SELECT id, JSON_UNQUOTE(JSON_EXTRACT(settings, '$.relay.discord.guildId')) AS g, JSON_UNQUOTE(JSON_EXTRACT(settings, '$.relay.discord.channelId')) AS c
                        FROM \`${prefix}profiles\` WHERE enabled = 1 AND JSON_UNQUOTE(JSON_EXTRACT(settings, '$.relay.enabled')) = 'true'`);
                    const m = new Map();
                    for (const r of rows) if (r.c) m.set(`${r.g}:${r.c}`, [...(m.get(`${r.g}:${r.c}`) || []), Number(r.id)]);
                    discordMap = m;
                } catch { discordMap ||= new Map(); }
            }
            return discordMap.get(`${guildId}:${channelId}`) || [];
        },
        logger,
    });
    const publish = feed.publish.bind(feed);
    feed.publish = (profileId, ev) => {
        publish(profileId, ev);
        relay.onEvent(profileId, ev).catch(() => {});
    };
    const service = { ...relay, settingsOf, clearCache: (pid) => cache.delete(Number(pid)) };
    current = service;
    return service;
}

export default { createRelay, attachRelay, decide, formatLine, onDiscordMessage, BUCKETS };
