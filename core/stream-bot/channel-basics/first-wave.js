/*
 * Wave A: first-wave VIPs (Twitch, opt-in). The first N viewers to chat in a stream who are not already a VIP, a moderator or
 * the streamer get VIP for the stream; when the stream goes offline the ones CertiFried added are removed again. Twitch caps
 * VIP slots, so N is 1 to 10 and a refused add (no free slot) just stops there.
 *
 * Scope: channel:manage:vips (in STREAM_BOT_SCOPES since wave 2; a grant made before then needs re-approving, and the page says
 * so through grantFor). The viewers added are kept in the profile settings ('firstWaveVip.added') so a restart during the
 * stream still removes them at offline.
 *
 *   createFirstWave({ store, twitch, io, isLive, logger })   only while the channel is live → { onPublish(pid, ev) }
 * Tested in tests/wave-a-basics.test.js with fakes.
 */
export function createFirstWave({ store, twitch, io, isLive = null, logger = null }) {
    const seen = new Map();   // pid -> Set of user ids considered this stream
    const busy = new Map();   // pid -> Promise chain (one change at a time per profile)
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotFirstWave] ${msg}`, meta); } catch { /* ignore */ } };
    const serial = (pid, fn) => { const p = (busy.get(pid) || Promise.resolve()).then(fn, fn); busy.set(pid, p.catch(() => {})); return p; };

    const cache = new Map();  // pid -> { at, cfg } (chat is frequent: read the settings at most every 30 s)
    async function settings(pid, fresh = false) {
        const hit = cache.get(pid);
        if (!fresh && hit && Date.now() - hit.at < 30_000) return hit.cfg;
        const p = await store.getProfile(pid);
        const cfg = p?.settings?.firstWaveVip || null;
        cache.set(pid, { at: Date.now(), cfg });
        return cfg;
    }
    async function save(pid, cfg) { await store.setSettingsKey(pid, 'firstWaveVip', cfg); cache.set(pid, { at: Date.now(), cfg }); }

    async function onChat(pid, ev) {
        let cfg = await settings(pid);
        if (!cfg?.enabled) return null;
        if (isLive && !(await isLive(pid, String(ev.channelId)).catch(() => false))) return null;
        const roles = ev.user?.roles || [];
        if (roles.includes('broadcaster') || roles.includes('moderator') || roles.includes('vip')) return null;
        const uid = String(ev.user?.id || '');
        if (!/^\d{1,20}$/.test(uid)) return null;
        const set = seen.get(pid) || new Set();
        if (set.has(uid)) return null;
        set.add(uid); seen.set(pid, set);
        cfg = await settings(pid, true);
        if (!cfg?.enabled) return null;
        const added = Array.isArray(cfg.added) ? cfg.added : [];
        if (added.length >= (cfg.count || 3) || added.some((a) => a.id === uid)) return null;
        try { await twitch.vip(pid, uid, true); }
        catch (err) { log('info', 'first-wave VIP not added', { pid, error: String(err?.message || '').slice(0, 120) }); return { added: false, error: err?.message }; }
        added.push({ id: uid, name: String(ev.user?.name || ev.user?.login || '').slice(0, 40), at: new Date().toISOString() });
        await save(pid, { ...cfg, added });
        const ch = (await io.channelsFor(pid).catch(() => [])).find((c) => c.platform === 'twitch' && String(c.platform_user_id) === String(ev.channelId));
        const text = String(cfg.message || '').replace(/\{name\}/gi, ev.user?.name || ev.user?.login || 'someone').slice(0, 500);
        if (text) await io.sendChat({ profileId: pid, platform: 'twitch', channelId: String(ev.channelId), login: ch?.login || null, text }).catch(() => {});
        return { added: true, count: added.length };
    }

    async function onOffline(pid) {
        seen.delete(pid);
        const cfg = await settings(pid, true);
        const added = Array.isArray(cfg?.added) ? cfg.added : [];
        if (!added.length) return { removed: 0 };
        const left = [];
        for (const a of added) {
            try { await twitch.vip(pid, a.id, false); } catch (err) { if (!/not a vip|422|400/i.test(String(err?.message) + (err?.status || ''))) left.push(a); }
        }
        await save(pid, { ...cfg, added: left });
        return { removed: added.length - left.length, left: left.length };
    }

    return {
        onPublish(pid, ev) {
            if (!ev || ev.platform !== 'twitch' || ev.test) return null;
            if (ev.type === 'chat' && ev.metadata?.echo === true) return null;   // sent by CertiFried (ingest.js)
            if (ev.type === 'chat') return serial(pid, () => onChat(pid, ev));
            if (ev.type === 'stream.offline') return serial(pid, () => onOffline(pid));
            if (ev.type === 'stream.online') seen.delete(pid);
            return null;
        },
        forget(pid) { cache.delete(pid); },
        _seen: seen,
    };
}

export default { createFirstWave };
