/*
 * Stream bot Wave F (gap #62): chat lines for CertiFried Studio's chat translation, which runs on the streamer's own PC with
 * their own Ollama. Studio asks every few seconds ('desktop.chat' { since }) while translation is on there.
 *
 *   createChatTap({ now, keepMs, max }) → { onPublish(profileId, ev), request(profileId, { since }) → { lines, latest } }
 *
 * Memory only, nothing written anywhere. A channel's lines are kept only while its Studio has asked in the last two minutes
 * (so nothing is collected for anyone who does not use translation), at most the last 50, and dropped when Studio stops
 * asking. Twitch and Kick chat only: YouTube chat is never handed to any AI model, a local one included (the YouTube data
 * promise on /privacy). Bot test events are skipped.
 */
const PLATFORMS = new Set(['twitch', 'kick']);

export function createChatTap({ now = () => Date.now(), keepMs = 120_000, max = 50 } = {}) {
    const asked = new Map();    // profileId -> last ask time
    const kept = new Map();     // profileId -> { seq, list }

    function sweep() {
        const t = now();
        for (const [pid, at] of asked) if (t - at > keepMs) { asked.delete(pid); kept.delete(pid); }
    }

    return {
        onPublish(profileId, ev) {
            const pid = Number(profileId);
            if (!asked.has(pid) || !ev || ev.test || ev.type !== 'chat' || !PLATFORMS.has(ev.platform)) return false;
            const text = String(ev.message ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
            if (!text) return false;
            if (now() - asked.get(pid) > keepMs) { asked.delete(pid); kept.delete(pid); return false; }
            let k = kept.get(pid);
            if (!k) { k = { seq: 0, list: [] }; kept.set(pid, k); }
            k.list.push({ id: ++k.seq, platform: ev.platform, user: String(ev.user?.name || ev.user?.login || 'someone').slice(0, 60), text: text.slice(0, 500) });
            if (k.list.length > max) k.list.splice(0, k.list.length - max);
            return true;
        },
        request(profileId, params = {}) {
            sweep();
            const pid = Number(profileId);
            if (!Number.isInteger(pid) || pid < 1) return { lines: [], latest: 0 };
            asked.set(pid, now());
            const since = Math.max(0, Math.trunc(Number(params.since) || 0));
            const k = kept.get(pid);
            if (!k) return { lines: [], latest: 0 };
            return { lines: k.list.filter((l) => l.id > since).slice(-20), latest: k.seq };
        },
        _state: { asked, kept },
    };
}

export default { createChatTap };
