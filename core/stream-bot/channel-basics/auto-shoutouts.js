/*
 * Wave A: the auto shoutout list. Channels the streamer lists get a shoutout the first time they chat in a stream and/or when
 * they raid, once per stream each; nothing in an offline chat. On Twitch it can also send the native shoutout (POST /helix/chat/shoutouts,
 * moderator:manage:shoutouts, already granted), which Twitch allows once every 2 minutes per channel and once an hour per target:
 * the queue below keeps 2 minutes between native shoutouts and sends the chat line straight away. Kick gets the chat line.
 *
 *   createAutoShoutouts({ store, io, helix, isLive, logger, now, gapMs }) → { onPublish(pid, ev), drain(), state(pid) }
 *     isLive(pid, platform, channelId) → true, false, or null when it cannot be told: then a first chat line waits, a raid does not.
 *     onPublish takes every published event (feed.publish wrapper): chat (first line this stream), raid, stream.online / offline
 *     (a new stream starts a fresh "once per stream" list).
 *   shoutoutText(template, entry, platform)  {name} and {url} filled
 * Tested in tests/wave-a-basics.test.js with fakes.
 */
export const NATIVE_GAP_MS = 2 * 60_000 + 5_000;

export function shoutoutText(template, entry, platform) {
    const url = platform === 'kick' ? `https://kick.com/${entry.login}` : `https://twitch.tv/${entry.login}`;
    return String(entry.message || template || 'Go give {name} a follow: {url}').replace(/\{name\}/gi, entry.name || entry.login).replace(/\{url\}/gi, url).slice(0, 500);
}

export function createAutoShoutouts({ store, io, helix, isLive, logger = null, now = () => Date.now(), gapMs = NATIVE_GAP_MS, settingsTtlMs = 60_000 }) {
    const done = new Map();       // 'pid:platform:channelId' -> Set of logins already shouted out this stream
    const queue = [];             // native Twitch shoutouts waiting: { pid, login }
    const lastNative = new Map(); // pid -> ms
    const cfgCache = new Map();   // pid -> { at, cfg }
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotAutoShoutouts] ${msg}`, meta); } catch { /* ignore */ } };
    let draining = null;

    async function cfgOf(pid) {
        const hit = cfgCache.get(pid);
        if (hit && now() - hit.at < settingsTtlMs) return hit.cfg;
        const p = await store.getProfile(pid).catch(() => null);
        const cfg = p?.settings?.autoShoutouts || null;
        cfgCache.set(pid, { at: now(), cfg });
        return cfg;
    }

    async function drain() {
        if (draining) return draining;
        draining = (async () => {
            while (queue.length) {
                const job = queue[0];
                const wait = (lastNative.get(job.pid) || 0) + gapMs - now();
                if (wait > 0) { await new Promise((r) => { setTimeout(r, Math.min(wait, gapMs)); }); continue; }
                queue.shift();
                try { await helix.shoutout(job.pid, job.login); lastNative.set(job.pid, now()); }
                catch (err) { log('info', 'native shoutout not sent', { pid: job.pid, error: String(err?.message || '').slice(0, 120) }); lastNative.set(job.pid, now()); }
            }
        })().finally(() => { draining = null; });
        return draining;
    }

    async function onPublish(pid, ev) {
        if (!ev || !['twitch', 'kick'].includes(ev.platform)) return null;
        const key = `${pid}:${ev.platform}:${ev.channelId}`;
        if (ev.type === 'stream.online' || ev.type === 'stream.offline') { done.delete(key); return null; }
        if (ev.type === 'settings.changed') { cfgCache.delete(pid); return null; }
        if (ev.type !== 'chat' && ev.type !== 'raid') return null;
        if (ev.test || ev.metadata?.test) return null;
        if (ev.type === 'chat' && ev.metadata?.echo === true) return null;   // sent by CertiFried (ingest.js)
        const cfg = await cfgOf(pid);
        if (!cfg?.enabled || !Array.isArray(cfg.list) || !cfg.list.length) return null;
        if (ev.type === 'chat' && !cfg.onChat) return null;
        if (ev.type === 'raid' && !cfg.onRaid) return null;
        const login = String(ev.user?.login || '').toLowerCase();
        const entry = cfg.list.find((x) => x.login === login && (x.platform || 'twitch') === ev.platform);
        if (!entry) return null;
        if (done.get(key)?.has(login)) return null;
        const live = await isLive(pid, ev.platform, String(ev.channelId)).catch(() => null);
        if (ev.type === 'chat' ? live !== true : live === false) return null;
        const seen = done.get(key) || new Set();   // read after the wait: their next line may have been quicker
        if (seen.has(login)) return null;
        seen.add(login);
        done.set(key, seen);
        if (done.size > 5000) done.clear();
        const text = shoutoutText(cfg.message, { ...entry, name: ev.user?.name || entry.login }, ev.platform);
        const ch = (await io.channelsFor(pid).catch(() => [])).find((c) => c.platform === ev.platform && String(c.platform_user_id) === String(ev.channelId));
        const r = await io.sendChat({ profileId: pid, platform: ev.platform, channelId: String(ev.channelId), login: ch?.login || null, text }).catch((err) => ({ ok: false, error: err?.message }));
        if (ev.platform === 'twitch' && cfg.native) { queue.push({ pid, login }); drain().catch(() => {}); }
        return { sent: !!r?.ok, text, native: ev.platform === 'twitch' && !!cfg.native };
    }

    return { onPublish, drain, _queue: queue, _done: done, forget(pid) { cfgCache.delete(pid); } };
}

export default { createAutoShoutouts, shoutoutText, NATIVE_GAP_MS };
