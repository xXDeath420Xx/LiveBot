/*
 * Wave E profile settings (`aiChat` in the stream bot profile's settings JSON), cleaned (pure), and the mods' on/off/pause state
 * (`aiChatState`). Edited on /studio/web/ai-chat (replies) and /studio/web/chat-guard (the guard); everything starts off.
 *
 *   reply   gap #4: a persona that answers @mentions of its name (or the bot's) and !ask on Twitch and Kick (YouTube only when the
 *           server allows it, see index.js). Rate limits per viewer, per channel and per hour; YouTube has its own stricter gap and
 *           hourly cap. Channel knowledge: stream title and category, the Twitch schedule, the commands, rules and FAQ text the
 *           streamer writes. Gemini only with "Allow Gemini" (cloud), off by default.
 *   guard   gap #22: spoilers (per game topics), backseating and harassment, handled like the chat filters (log, delete, warn,
 *           time out, or delete first and time out a repeat). Local models only.
 *
 *   aiOf(profile) → complete settings        cleanAi(input, current) → { ok, errors[], value }
 *   stateOf(profile, now) → { off, paused, until, by }
 * Tested in tests/wave-e-gate.test.js and tests/wave-e-attach.test.js.
 */

export const AI_LIMITS = Object.freeze({
    name: 25, persona: 400, rules: 1500, faq: 4000, neverSay: 100, word: 40, fallback: 150, extraNames: 5,
    userCooldownSec: [10, 3600], globalCooldownSec: [3, 600], perHour: [1, 120], maxChars: [60, 400],
    ytGapSec: [60, 3600], ytPerHour: [1, 20], pauseMin: [1, 240],
    minConfidence: [0.6, 0.99], perMinute: [5, 60], games: 30, game: 80, topics: 1500, message: 200,
    seconds: [1, 1_209_600], windowMin: [1, 1440],
});
export const WHO = Object.freeze(['everyone', 'subs', 'vips', 'mods']);
export const WHO_LABEL = Object.freeze({ everyone: 'Everyone', subs: 'Subscribers, VIPs and mods', vips: 'VIPs and mods', mods: 'Mods only' });
export const GUARD_ACTIONS = Object.freeze(['log', 'delete', 'warn', 'timeout', 'escalate']);
export const GUARD_ACTION_LABEL = Object.freeze({
    log: 'Only note it in the moderation log', delete: 'Remove the message', warn: 'Remove it and post a reminder',
    timeout: 'Remove it and time the viewer out', escalate: 'Remove it; time out a repeat',
});
export const PLATFORMS = Object.freeze(['twitch', 'kick', 'youtube']);
const COMMAND = /^[a-z0-9_]{1,20}$/;
const NAME = /^[\p{L}\p{N}_ .-]{1,25}$/u;

export const AI_DEFAULTS = Object.freeze({
    reply: {
        enabled: false, name: 'Helper', persona: 'Friendly and brief, with a light sense of humour. Never rude.',
        mention: true, command: 'ask', extraNames: [], who: 'everyone',
        platforms: { twitch: true, kick: true, youtube: false }, liveOnly: true,
        userCooldownSec: 60, globalCooldownSec: 10, perHour: 40, maxChars: 200,
        youtube: { gapSec: 180, perHour: 6 },
        knowledge: { stream: true, schedule: true, commands: true },
        rules: '', faq: '', neverSay: [], allowSwearing: false,
        fallback: 'I had better not answer that one.', sayFallback: true,
        cloud: false, stripNames: true, modCommand: 'ai',
    },
    guard: {
        enabled: false, platforms: { twitch: true, kick: true, youtube: false }, liveOnly: true,
        exempt: { vip: true, sub: false }, minConfidence: 0.8, perMinute: 20,
        spoilers: { on: false, anyGame: '', games: [], action: 'delete', seconds: 300, message: '@{user} no spoilers here, please.' },
        backseat: { on: false, games: [], action: 'warn', seconds: 60, message: '@{user} the streamer wants to work this one out, so no backseating please.' },
        harassment: { on: false, sexual: false, action: 'delete', seconds: 600, message: '' },
    },
});

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const bool = (v, d) => (v === undefined || v === null ? d : v === true || v === 'true' || v === 'on' || v === 1 || v === '1');
const int = (v, [lo, hi], d) => { const n = Math.round(Number(v)); return v === '' || v == null || !Number.isFinite(n) ? d : Math.min(hi, Math.max(lo, n)); };
const num = (v, [lo, hi], d) => { const n = Number(v); return v === '' || v == null || !Number.isFinite(n) ? d : Math.min(hi, Math.max(lo, n)); };
const pick = (v, list, d) => (list.includes(v) ? v : d);
const text = (v, max, d = '') => (v == null ? d : String(v).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').slice(0, max));
const line = (v, max, d = '') => text(v, max, d).replace(/\n/g, ' ').trim();
const words = (v, max, each, d = []) => {
    if (v == null) return d;
    const list = Array.isArray(v) ? v : String(v).split(/[\n,]+/);
    return [...new Set(list.map((x) => String(x).trim().toLowerCase()).filter((x) => x && x.length <= each && !/[\u0000-\u001f]/.test(x)))].slice(0, max);
};
const cmd = (v, d, label, errors) => {
    const c = String(v ?? d).trim().replace(/^!/, '').toLowerCase();
    if (!COMMAND.test(c)) { errors?.push(`${label}: the command may use 1 to 20 letters, numbers or _.`); return d; }
    return c;
};
const platforms = (v, d) => {
    const o = obj(v);
    return Object.fromEntries(PLATFORMS.map((p) => [p, bool(o[p], d[p])]));
};
const action = (v, d) => pick(v, GUARD_ACTIONS, d);

function cleanGames(v, d, errors, label) {
    if (v == null) return d;
    const list = Array.isArray(v) ? v : [];
    const out = [];
    for (const g of list.slice(0, AI_LIMITS.games)) {
        const o = obj(g);
        const game = line(o.game, AI_LIMITS.game);
        if (!game) continue;
        out.push({ game, topics: text(o.topics, AI_LIMITS.topics).trim() });
    }
    if (list.length > AI_LIMITS.games) errors?.push(`${label}: at most ${AI_LIMITS.games} games.`);
    return out;
}

function clean(input, cur, errors) {
    const r = obj(input);
    const c = obj(cur);
    const D = AI_DEFAULTS;
    const L = AI_LIMITS;
    const rp = { ...obj(c.reply), ...obj(r.reply) };
    const gd = { ...obj(c.guard), ...obj(r.guard) };
    const yt = { ...obj(obj(c.reply).youtube), ...obj(obj(r.reply).youtube) };
    const kn = { ...obj(obj(c.reply).knowledge), ...obj(obj(r.reply).knowledge) };
    const sp = { ...obj(obj(c.guard).spoilers), ...obj(obj(r.guard).spoilers) };
    const bs = { ...obj(obj(c.guard).backseat), ...obj(obj(r.guard).backseat) };
    const hs = { ...obj(obj(c.guard).harassment), ...obj(obj(r.guard).harassment) };
    const ex = { ...obj(obj(c.guard).exempt), ...obj(obj(r.guard).exempt) };

    let name = line(rp.name, L.name, D.reply.name);
    if (!NAME.test(name)) { if (rp.name != null && String(rp.name).trim()) errors?.push('Name: use letters, numbers, spaces, dots, dashes or _ (25 at most).'); name = D.reply.name; }
    const extraNames = words(rp.extraNames, L.extraNames, 25, D.reply.extraNames).map((n) => n.replace(/^@/, '')).filter((n) => /^[a-z0-9_]{2,25}$/.test(n));
    const reply = {
        enabled: bool(rp.enabled, D.reply.enabled), name, persona: line(rp.persona, L.persona, D.reply.persona) || D.reply.persona,
        mention: bool(rp.mention, D.reply.mention), command: cmd(rp.command, D.reply.command, '!ask', errors), extraNames,
        who: pick(rp.who, WHO, D.reply.who), platforms: platforms(rp.platforms, D.reply.platforms), liveOnly: bool(rp.liveOnly, D.reply.liveOnly),
        userCooldownSec: int(rp.userCooldownSec, L.userCooldownSec, D.reply.userCooldownSec), globalCooldownSec: int(rp.globalCooldownSec, L.globalCooldownSec, D.reply.globalCooldownSec),
        perHour: int(rp.perHour, L.perHour, D.reply.perHour), maxChars: int(rp.maxChars, L.maxChars, D.reply.maxChars),
        youtube: { gapSec: int(yt.gapSec, L.ytGapSec, D.reply.youtube.gapSec), perHour: int(yt.perHour, L.ytPerHour, D.reply.youtube.perHour) },
        knowledge: { stream: bool(kn.stream, D.reply.knowledge.stream), schedule: bool(kn.schedule, D.reply.knowledge.schedule), commands: bool(kn.commands, D.reply.knowledge.commands) },
        rules: text(rp.rules, L.rules).trim(), faq: text(rp.faq, L.faq).trim(),
        neverSay: words(rp.neverSay, L.neverSay, L.word, D.reply.neverSay), allowSwearing: bool(rp.allowSwearing, D.reply.allowSwearing),
        fallback: line(rp.fallback, L.fallback, D.reply.fallback), sayFallback: bool(rp.sayFallback, D.reply.sayFallback),
        cloud: bool(rp.cloud, D.reply.cloud), stripNames: bool(rp.stripNames, D.reply.stripNames),
        modCommand: cmd(rp.modCommand, D.reply.modCommand, 'Mods\' command', errors),
    };
    if (reply.enabled && !reply.mention && !reply.command) errors?.push('AI replies: turn on @mentions or keep a command.');
    if (reply.enabled && !PLATFORMS.some((p) => reply.platforms[p])) errors?.push('AI replies: tick at least one platform.');
    if (reply.command === reply.modCommand) errors?.push('The question command and the mods\' command need different names.');
    const punish = (o, d) => ({
        action: action(o.action, d.action), seconds: int(o.seconds, L.seconds, d.seconds),
        message: line(o.message, L.message, d.message),
    });
    const spoilers = { on: bool(sp.on, D.guard.spoilers.on), anyGame: text(sp.anyGame, L.topics).trim(), games: cleanGames(sp.games, D.guard.spoilers.games, errors, 'Spoilers'), ...punish(sp, D.guard.spoilers) };
    if (spoilers.on && !spoilers.anyGame && !spoilers.games.some((g) => g.topics)) errors?.push('Spoilers: list at least one spoiler topic (for one game, or for every game).');
    const backseat = { on: bool(bs.on, D.guard.backseat.on), games: cleanGames(bs.games, D.guard.backseat.games, errors, 'Backseating').map((g) => ({ game: g.game })), ...punish(bs, D.guard.backseat) };
    const harassment = { on: bool(hs.on, D.guard.harassment.on), sexual: bool(hs.sexual, D.guard.harassment.sexual), ...punish(hs, D.guard.harassment) };
    const guard = {
        enabled: bool(gd.enabled, D.guard.enabled), platforms: platforms(gd.platforms, D.guard.platforms), liveOnly: bool(gd.liveOnly, D.guard.liveOnly),
        exempt: { vip: bool(ex.vip, D.guard.exempt.vip), sub: bool(ex.sub, D.guard.exempt.sub) },
        minConfidence: Math.round(num(gd.minConfidence, L.minConfidence, D.guard.minConfidence) * 100) / 100, perMinute: int(gd.perMinute, L.perMinute, D.guard.perMinute),
        spoilers, backseat, harassment,
    };
    if (guard.enabled && !spoilers.on && !backseat.on && !harassment.on) errors?.push('Chat guard: turn on spoilers, backseating or harassment.');
    for (const [k, v] of [['spoilers', spoilers], ['backseat', backseat]]) {
        if (v.action === 'warn' && !v.message) errors?.push(`${k === 'spoilers' ? 'Spoilers' : 'Backseating'}: write the reminder line, or pick another action.`);
    }
    return { reply, guard };
}

export const aiOf = (profile) => clean({}, profile?.settings?.aiChat || {}, null);
export function cleanAi(input, current = {}) {
    const errors = [];
    const value = clean(input, current, errors);
    return { ok: !errors.length, errors: [...new Set(errors)], value };
}

/** The mods' switch and pause (profile.settings.aiChatState): { off, paused, until (ISO), by }. */
export function stateOf(profile, now = Date.now()) {
    const s = obj(profile?.settings?.aiChatState);
    const until = s.pausedUntil ? Date.parse(s.pausedUntil) : NaN;
    const paused = Number.isFinite(until) && until > now;
    return { off: s.off === true, paused, until: paused ? new Date(until).toISOString() : null, by: typeof s.by === 'string' ? s.by.slice(0, 60) : null };
}

/** May this viewer use something limited to `who`? roles from the chat event (broadcaster, moderator, vip, subscriber …). */
export function allowedFor(who, roles = []) {
    const r = new Set(Array.isArray(roles) ? roles : []);
    const mod = r.has('broadcaster') || r.has('moderator');
    if (who === 'mods') return mod;
    if (who === 'vips') return mod || r.has('vip');
    if (who === 'subs') return mod || r.has('vip') || r.has('subscriber') || r.has('member');
    return true;
}
export const isModRole = (roles = []) => (Array.isArray(roles) ? roles : []).some((r) => r === 'broadcaster' || r === 'moderator');

export default { AI_DEFAULTS, AI_LIMITS, WHO, WHO_LABEL, GUARD_ACTIONS, GUARD_ACTION_LABEL, aiOf, cleanAi, stateOf, allowedFor, isModRole };
