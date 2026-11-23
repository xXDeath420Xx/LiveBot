/*
 * Stream bot wave 4: what the live feed tells us, kept in memory only.
 *
 *   createLiveTracker({ now?, hub? })
 *     onPublish(profileId, pub)      chat lines (who chatted, when) and OBS scene changes
 *     active(pid, minutes, platforms?) → [{ platform, channelId, user, at }]   people who chatted in the last N minutes
 *     vars                           {chat.active} {obs.scene} {obs.previous_scene} for registerTemplateVars
 *   chatConditions(tracker)          "Active chatters" (at least / at most N in the last M minutes) and
 *                                    "Message is written in" (a writing system: Latin, Cyrillic, Arabic …; StreamElements'
 *                                    language filter, done by script so it needs no language model or new dependency)
 *   scriptOf(text) → { script, share }   the writing system most of the letters are in
 *
 * At most 3000 chatters per profile and 60 minutes are kept; nothing is written to the database.
 * Tested in tests/stream-bot-wave4.test.js.
 */

export const TRACK_LIMITS = Object.freeze({ chatters: 3000, keepMs: 60 * 60_000 });
export const SCRIPTS = Object.freeze(['latin', 'cyrillic', 'greek', 'arabic', 'hebrew', 'cjk', 'hangul', 'devanagari', 'thai', 'other']);
const SCRIPT_LABEL = Object.freeze({ latin: 'Latin (English, Spanish, German …)', cyrillic: 'Cyrillic (Russian, Ukrainian …)', greek: 'Greek', arabic: 'Arabic or Persian',
    hebrew: 'Hebrew', cjk: 'Chinese or Japanese', hangul: 'Korean', devanagari: 'Hindi (Devanagari)', thai: 'Thai', other: 'Another writing system' });
const RX = {
    latin: /\p{Script=Latin}/u, cyrillic: /\p{Script=Cyrillic}/u, greek: /\p{Script=Greek}/u, arabic: /\p{Script=Arabic}/u, hebrew: /\p{Script=Hebrew}/u,
    cjk: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u, hangul: /\p{Script=Hangul}/u, devanagari: /\p{Script=Devanagari}/u, thai: /\p{Script=Thai}/u,
};
const LETTER = /\p{L}/u;

/** The writing system most letters of a message are in. Emote names count, so a line of only emotes is Latin. */
export function scriptOf(text) {
    const counts = {};
    let letters = 0;
    for (const ch of String(text || '').slice(0, 500)) {
        if (!LETTER.test(ch)) continue;
        letters++;
        let hit = 'other';
        for (const [k, rx] of Object.entries(RX)) if (rx.test(ch)) { hit = k; break; }
        counts[hit] = (counts[hit] || 0) + 1;
    }
    if (!letters) return { script: null, share: 0 };
    const [script, n] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    return { script, share: Math.round((n / letters) * 100) / 100 };
}

export function createLiveTracker({ now = () => Date.now(), hub = null } = {}) {
    const chat = new Map();      // pid -> Map('platform:id' -> { platform, channelId, user, at })
    const scenes = new Map();    // pid -> { current, previous }

    function onPublish(profileId, pub) {
        if (!pub || pub.test) return;
        const pid = Number(profileId);
        if (pub.type === 'chat' && pub.user?.id && ['twitch', 'kick', 'youtube'].includes(pub.platform)) {
            if (!chat.has(pid)) chat.set(pid, new Map());
            const m = chat.get(pid);
            const k = `${pub.platform}:${pub.user.id}`;
            m.delete(k);
            m.set(k, { platform: pub.platform, channelId: pub.channelId ?? null, user: { id: String(pub.user.id), login: pub.user.login || null, name: pub.user.name || pub.user.login || null, roles: [...(pub.user.roles || [])] }, at: now() });
            if (m.size > TRACK_LIMITS.chatters) m.delete(m.keys().next().value);
            if (chat.size > 5000) chat.delete(chat.keys().next().value);
        }
        if (pub.type === 'obs.scene_changed') {
            const scene = String(pub.metadata?.scene || '').slice(0, 200);
            const s = scenes.get(pid) || { current: null, previous: null };
            if (scene && scene !== s.current) scenes.set(pid, { previous: s.current, current: scene });
            if (scenes.size > 5000) scenes.delete(scenes.keys().next().value);
        }
    }

    function active(pid, minutes = 10, platforms = null) {
        const m = chat.get(Number(pid));
        if (!m) return [];
        const since = now() - Math.min(60, Math.max(1, Number(minutes) || 10)) * 60_000;
        const out = [];
        for (const [k, v] of m) {
            if (now() - v.at > TRACK_LIMITS.keepMs) { m.delete(k); continue; }
            if (v.at >= since && (!platforms || platforms.includes(v.platform))) out.push(v);
        }
        return out;
    }

    function currentScene(pid) {
        const conns = (hub?.connected?.(Number(pid)) || []).filter((c) => c.kind === 'studio').sort((a, b) => new Date(b.connectedAt) - new Date(a.connectedAt));
        return conns[0]?.state?.obs?.currentScene || scenes.get(Number(pid))?.current || '';
    }

    const vars = {
        names: ['chat.active', 'obs.scene', 'obs.previous_scene'],
        vars: [
            { token: '{chat.active}', description: 'How many people chatted in the last 10 minutes (Twitch, Kick and YouTube)' },
            { token: '{obs.scene}', description: 'The OBS scene on air now (from CertiFried Studio)' },
            { token: '{obs.previous_scene}', description: 'The OBS scene before the current one, such as for "go back"' },
        ],
        values({ profileId, template }) {
            const t = String(template || '');
            const out = {};
            if (/\{chat\.active\}/i.test(t)) out['chat.active'] = String(active(profileId, 10).length);
            if (/\{obs\.scene\}/i.test(t)) out['obs.scene'] = currentScene(profileId);
            if (/\{obs\.previous_scene\}/i.test(t)) out['obs.previous_scene'] = scenes.get(Number(profileId))?.previous || '';
            return out;
        },
    };

    return { onPublish, active, currentScene, vars, _chat: chat, _scenes: scenes };
}

export function chatConditions(tracker) {
    return [
        {
            type: 'active_chatters', label: 'Active chatters', help: 'How many different people chatted recently, on Twitch, Kick and YouTube together.',
            fields: [{ name: 'op', kind: 'select', label: 'Count is', options: ['gte', 'lte'], optionLabels: { gte: 'At least', lte: 'At most' }, default: 'gte' },
                { name: 'value', kind: 'number', label: 'People', min: 0, max: 100000, default: 5 },
                { name: 'minutes', kind: 'number', label: 'In the last (minutes)', min: 1, max: 60, default: 10 }],
            validate(c) {
                return { type: 'active_chatters', op: c.op === 'lte' ? 'lte' : 'gte', value: Math.max(0, Math.min(100000, Math.round(Number(c.value)) || 0)),
                    minutes: Math.max(1, Math.min(60, Math.round(Number(c.minutes)) || 10)) };
            },
            load: {
                key: 'activeChatters',
                fn({ profileId, conditions }) {
                    const out = {};
                    for (const c of conditions || []) if (c?.type === 'active_chatters') out[c.minutes] = tracker.active(profileId, c.minutes).length;
                    return out;
                },
            },
            check(c, ev, ctx) {
                const n = ctx?.loaded?.activeChatters?.[c.minutes];
                if (n == null) return { ok: false, detail: 'no chat count yet' };
                const ok = c.op === 'lte' ? n <= c.value : n >= c.value;
                return { ok, detail: `${n} chatted in the last ${c.minutes} min` };
            },
        },
        {
            type: 'script', label: 'Message is written in', help: 'The writing system most of the message\'s letters use. Combine with Delete the message or a timeout for a language filter.',
            fields: [{ name: 'op', kind: 'select', label: 'Is', options: ['is', 'not'], optionLabels: { is: 'Written in', not: 'Not written in' }, default: 'not' },
                { name: 'scripts', kind: 'select', label: 'Writing system', options: [...SCRIPTS], optionLabels: { ...SCRIPT_LABEL }, default: 'latin' },
                { name: 'share', kind: 'number', label: 'Of the letters, at least (%)', min: 1, max: 100, default: 50 }],
            validate(c, err) {
                const scripts = (Array.isArray(c.scripts) ? c.scripts : [c.scripts]).filter((x) => SCRIPTS.includes(x));
                if (!scripts.length) err('Message is written in: pick a writing system.');
                return { type: 'script', op: c.op === 'is' ? 'is' : 'not', scripts: scripts.length ? scripts : ['latin'], share: Math.max(1, Math.min(100, Math.round(Number(c.share)) || 50)) };
            },
            check(c, ev) {
                const r = scriptOf(ev?.message);
                if (!r.script) return { ok: false, detail: 'the message has no letters' };
                const inIt = c.scripts.includes(r.script) && r.share * 100 >= c.share;
                return { ok: c.op === 'is' ? inIt : !inIt, detail: `mostly ${r.script} (${Math.round(r.share * 100)}%)` };
            },
        },
    ];
}

export default { createLiveTracker, chatConditions, scriptOf, SCRIPTS, TRACK_LIMITS };
