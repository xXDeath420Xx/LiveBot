/*
 * Goal overlays that show a real number instead of counting from 0 (config.js GOAL_READS): all Twitch followers, all subs, YouTube
 * subscribers (channel-totals.js), or the streamer's own goal on Twitch (GET /goals, channel:read:goals, already granted).
 *
 *   createGoalNumbers({ service, totals, helix, now, logger })
 *     .look(profileId, { fresh })                 reads what the profile's goals show and passes it on (service.goalRead)
 *     .view(profileId, overlayId, { fresh }) → { current, target, parts: [{ name, value, at, why }] }   for the edit page; null: not such a goal
 *     .plugin   overlays/service.js use(): looks when a goal or label overlay opens or is saved and every two minutes while one is open;
 *               Twitch's own goal also moves with its goal.* events
 *
 * New followers and subs are added in between by the service (goalIncrement). A read that fails changes nothing.
 * Tested in tests/stream-bot-goal-numbers.test.js.
 */
import { GOAL_READS } from './config.js';
import { GOAL_UNIT } from '../control/events.js';
import { plainReason } from '../channel-totals.js';

const EVERY_MS = 120_000;
const FRESH_MS = 10_000;

export function createGoalNumbers({ service, totals, helix, now = () => Date.now(), logger = null }) {
    const twitch = new Map();   // profileId → { goals: [{ id, unit, title, current, target, at }] | null, at, why, askedAt }
    const looked = new Map();   // profileId → when
    const quiet = (p) => p.catch((err) => logger?.debug?.('[StreamBotGoals] could not read', { error: err?.message }));

    /** The goals running on Twitch, newest first. */
    async function twitchGoals(pid, fresh) {
        const hit = twitch.get(pid);
        if (hit && now() - hit.askedAt < (fresh ? FRESH_MS : EVERY_MS)) return hit;
        const next = { goals: hit?.goals ?? null, at: hit?.at ?? null, why: null, askedAt: now() };
        try {
            const { data } = await helix.call(pid, 'GET', '/goals', { query: (me) => ({ broadcaster_id: me.userId }), need: ['channel:read:goals'] });
            next.at = now();
            next.goals = (data?.data || []).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
                .map((g) => ({ id: String(g.id), unit: GOAL_UNIT[g.type], title: String(g.description || '').slice(0, 100), current: Number(g.current_amount) || 0, target: Number(g.target_amount) || null }));
        } catch (err) { next.why = plainReason('Twitch', err); }
        if (twitch.size > 2000) twitch.clear();
        twitch.set(pid, next);
        return next;
    }

    /** What one goal shows: { current, target, ref, parts } for service.goalRead, with parts as the page lists them; read false: nothing to go by. */
    async function read(pid, g, fresh) {
        const { totals: keys, goal: units } = GOAL_READS[g.config.metric];
        if (units) {
            const { goals, at, why } = await twitchGoals(pid, fresh);
            const goal = goals?.find((x) => units.includes(x.unit)) || null;
            return { read: !!goals, current: goal?.current ?? null, target: goal?.target ?? null, ref: goal?.id ?? null, list: [{ name: goal?.title ? `Twitch goal “${goal.title}”` : 'Goal on Twitch', value: goal?.current ?? null, at,
                why: why || (goal ? null : 'No such goal is running on Twitch now. Start one in your Twitch Creator Dashboard; it then shows up here by itself.') }] };
        }
        const all = await Promise.all(keys.map((k) => totals.get(pid, k, { fresh })));
        const linked = all.filter((p) => !p.off);
        // A platform that did not answer yet counts with its last known number, so the sum does not jump down and up.
        const parts = Object.fromEntries(linked.map((p) => [p.key, p.value ?? g.state.read?.parts?.[p.key]]).filter(([, v]) => v != null));
        const known = Object.values(parts);
        return { read: known.length > 0 || !linked.length, current: known.length ? known.reduce((a, b) => a + b, 0) : null, target: null, ref: null, parts, list: linked.length ? linked : all };
    }

    async function look(pid, { fresh = false } = {}) {
        looked.set(pid, now());
        for (const g of (await service.goalsOf(pid)).filter((x) => GOAL_READS[x.config.metric])) {
            const r = await read(pid, g, fresh);
            if (r.read) await service.goalRead(pid, g.id, r);
        }
    }

    const shows = (e) => ['goal', 'labels'].includes(e.overlay.type);
    let open = () => [];
    return {
        look,
        async view(profileId, overlayId, { fresh = false } = {}) {
            const pid = Number(profileId);
            await look(pid, { fresh });
            const g = (await service.goalsOf(pid)).find((x) => x.id === Number(overlayId));
            return g && GOAL_READS[g.config.metric] ? { current: g.current, target: g.target, parts: (await read(pid, g, false)).list } : null;
        },
        plugin: {
            bind(svc) { open = () => svc.all().filter((e) => e.clients.size && shows(e)); },
            onAttach(e) { if (shows(e)) quiet(look(e.overlay.profileId)); },
            stale(pid) { if (open().some((e) => e.overlay.profileId === pid)) looked.delete(pid); },
            tick() { for (const pid of new Set(open().map((e) => e.overlay.profileId))) if (now() - (looked.get(pid) ?? 0) >= EVERY_MS) quiet(look(pid)); },
            onEvent(pid, ev) {
                if (ev.test || !String(ev.type).startsWith('goal.') || !ev.metadata?.goalId) return undefined;
                const hit = twitch.get(pid);
                const goal = { id: ev.metadata.goalId, unit: ev.currency, title: ev.metadata.title || '', current: Number(ev.amount) || 0, target: ev.metadata.target };
                const others = (hit?.goals || []).filter((x) => x.id !== goal.id);
                const goals = ev.type === 'goal.end' ? others : others.length === hit?.goals?.length || !hit?.goals ? [goal, ...others] : hit.goals.map((x) => (x.id === goal.id ? goal : x));
                twitch.set(pid, { goals, at: now(), why: null, askedAt: hit?.askedAt ?? now() });
                return look(pid);
            },
        },
    };
}

export default { createGoalNumbers };
