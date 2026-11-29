/*
 * Per-viewer rules (gaps #48 and #49): the participation gate, trusted viewers and feature bans. Pure decisions plus a small
 * live helper with caches.
 *
 *   isTrusted(settings, platform, user, command?, { live })   a trusted viewer who may run `command` (or any, without one);
 *                                 liveOnly entries count only while the channel is live
 *   bannedFrom(settings, platform, user, feature)             a feature ban (settings.FEATURES keys)
 *   gateDecision({ gate, platform, user, roles, trusted, accountDays, watchMinutes })
 *                                 → { blocked, reason, need: { accountDays?, watchMinutes? } }   pure
 *   createViewerRules({ accountCreated, watchMinutesOf, now })   the live side
 *     .gate(profile, settings, { platform, channelId, user, live })   → gateDecision's answer (account age read from Twitch only;
 *                                 Kick and YouTube do not share it, so only watch time counts there)
 *     .runGate(profile, settings, automation, ev, { live })   → null (run) or a reason (skip): the stream bot's run gate
 *
 * Who the gate never stops: the broadcaster and moderators, and (by setting) subscribers, VIPs and trusted viewers. Unknown
 * data never blocks: when Twitch cannot be asked about an account's age, the age rule is skipped for that viewer, so a Twitch
 * outage cannot silence a whole chat. Tested in tests/wave-b-viewers.test.js.
 */
import { featureOfStep } from './settings.js';

const norm = (s) => String(s || '').replace(/^@/, '').trim().toLowerCase();
const same = (entry, platform, user) => entry.platform === platform
    && ((entry.id && user?.id && String(entry.id) === String(user.id)) || (entry.login && norm(user?.login || user?.name) === entry.login));

export function isTrusted(settings, platform, user, command = null, { live = true } = {}) {
    const e = (settings?.trusted || []).find((t) => same(t, platform, user));
    if (!e) return false;
    if (e.liveOnly && !live) return false;
    return command ? e.commands.includes(command) : true;
}

export function bannedFrom(settings, platform, user, feature) {
    const e = (settings?.bans || []).find((b) => same(b, platform, user));
    return !!(e && e.features.includes(feature));
}

const has = (roles, r) => Array.isArray(roles) ? roles.includes(r) : !!roles?.[r];

export function gateDecision({ gate, platform, roles = [], trusted = false, accountDays = null, watchMinutes = null }) {
    if (!gate?.on || !gate.platforms.includes(platform)) return { blocked: false };
    if (has(roles, 'broadcaster') || has(roles, 'moderator') || has(roles, 'mod')) return { blocked: false };
    if (gate.exempt.sub && (has(roles, 'subscriber') || has(roles, 'sub') || has(roles, 'member'))) return { blocked: false };
    if (gate.exempt.vip && has(roles, 'vip')) return { blocked: false };
    if (gate.exempt.trusted && trusted) return { blocked: false };
    const need = {};
    if (gate.minAccountDays > 0 && platform === 'twitch' && accountDays != null && accountDays < gate.minAccountDays) need.accountDays = gate.minAccountDays;
    if (gate.minWatchMinutes > 0 && watchMinutes != null && watchMinutes < gate.minWatchMinutes) need.watchMinutes = gate.minWatchMinutes;
    if (!Object.keys(need).length) return { blocked: false };
    const parts = [];
    if (need.accountDays) parts.push(`an account at least ${need.accountDays} day${need.accountDays === 1 ? '' : 's'} old`);
    if (need.watchMinutes) parts.push(`${need.watchMinutes} minutes of watch time here`);
    return { blocked: true, need, reason: `Commands need ${parts.join(' and ')}.` };
}

const DAY_MS = 86_400_000;

export function createViewerRules({ accountCreated = async () => null, watchMinutesOf = async () => null, now = () => Date.now() } = {}) {
    const ages = new Map();   // 'pid:userId' -> { at, created }
    async function accountDays(profile, platform, user) {
        if (platform !== 'twitch' || !/^\d{1,20}$/.test(String(user?.id || ''))) return null;
        const k = `${profile.id}:${user.id}`;
        let hit = ages.get(k);
        if (!hit || now() - hit.at > DAY_MS) {
            let created = null;
            try { created = await accountCreated(profile, user.id); } catch { created = null; }
            hit = { at: now(), created };
            if (ages.size > 50_000) ages.clear();
            ages.set(k, hit);
        }
        return hit.created ? Math.floor((now() - Date.parse(hit.created)) / DAY_MS) : null;
    }

    async function gate(profile, settings, { platform, user, roles = user?.roles || [], live = true }) {
        const g = settings?.gate;
        if (!g?.on || !user) return { blocked: false };
        const trusted = isTrusted(settings, platform, user, null, { live });
        const pre = gateDecision({ gate: g, platform, roles, trusted });   // exemptions first, without any lookup
        if (!g.platforms.includes(platform) || has(roles, 'broadcaster') || has(roles, 'moderator')) return pre;
        if ((g.exempt.sub && has(roles, 'subscriber')) || (g.exempt.vip && has(roles, 'vip')) || (g.exempt.trusted && trusted)) return { blocked: false };
        const days = g.minAccountDays > 0 ? await accountDays(profile, platform, user) : null;
        let watch = null;
        if (g.minWatchMinutes > 0 && user.id) { try { watch = await watchMinutesOf(profile, platform, user.id); } catch { watch = null; } }
        return gateDecision({ gate: g, platform, roles, trusted, accountDays: days, watchMinutes: watch });
    }

    /** The engine's run gate: a chat-started automation is skipped for a gated viewer, or for a viewer banned from its feature. */
    async function runGate(profile, settings, automation, ev, { live = true } = {}) {
        if (!ev || ev.type !== 'chat' || !ev.user) return null;
        const steps = Array.isArray(automation?.actions) ? automation.actions : [];
        const features = new Set(steps.map((s) => featureOfStep(s?.type)).filter(Boolean));
        for (const f of features) if (bannedFrom(settings, ev.platform, ev.user, f)) return `feature ban: ${f}`;
        if (settings?.gate?.on && /^[!/]/.test(String(ev.message || '').trim())) {
            const g = await gate(profile, settings, { platform: ev.platform, user: ev.user, live });
            if (g.blocked) return `participation gate: ${g.reason}`;
        }
        return null;
    }

    return { gate, runGate, accountDays };
}

export default { isTrusted, bannedFrom, gateDecision, createViewerRules };
