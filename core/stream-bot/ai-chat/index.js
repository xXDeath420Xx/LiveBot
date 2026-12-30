/*
 * Stream bot Wave E: AI in chat (2026-11-23, competitor-gap-analysis.md wave E, wave-e-report.md). Module map:
 *
 *   settings.js  the `aiChat` profile settings and the mods' switch (`aiChatState`)      router.js  the free model chain
 *   prompt.js    prompts, name stripping, channel facts                                 gate.js    the output gate
 *   limits.js    reply rate limits and the guard's model budget                         guard.js   spoiler / backseat checks
 *   steps.js     ai.ask, ai.pause; triggers ai.answered, ai.guard
 *
 *   attachAiChat(box, o) → service (box.ai), called once from core/stream-bot/index.js build(), after Wave D. Wraps feed.publish:
 *   for every chat line on Twitch, Kick and YouTube it runs, in this order,
 *     1. the mods' command (!ai pause [minutes] | resume | off | on | status; moderators and the broadcaster only)
 *     2. the chat guard (gap #22): harassment through core/ai-moderation.js screenChat (classify(), local models), spoilers and
 *        backseating through guard.js; acts with the Wave B moderation calls (delete, time out) and the chat filters'
 *        punishment rules (services/certifried-bot/filter-punish.js decidePunishment: never the broadcaster or a moderator)
 *     3. AI replies (gap #4): "@name question" or "!ask question"; rate limits, then the model chain, then the output gate,
 *        then chat. A line that fails the gate is never sent; the streamer's fallback line (which passes the gate) is.
 *
 * Models (router.js): the local chain of core/twitch-ai.js (DEFAULT_LOCAL_CHAIN: the owner's PC, then server2's 7B on
 * 127.0.0.1:11435), then Gemini through utils/gemini-client.js only for replies whose streamer ticked "Allow Gemini" (off by
 * default). The guard is local only. No viewer id ever reaches a model; with "Strip names" on (the default) no viewer name does.
 *
 * YouTube: Google's review of CertiFried's YouTube access rests on the privacy policy's promise that YouTube chat is not sent
 * to any AI model. So AI replies and the guard stay off on YouTube unless the server sets STREAM_BOT_YOUTUBE_AI=1 (after the
 * owner has changed that promise). When on, YouTube has its own strict limits (limits.js) and needs the quota at "normal".
 *
 * Kept: nothing new in the database. Recent replies and guard actions are in memory for the dashboard (30 each); guard actions
 * also go to the Wave B moderation log (kind ai_guard, 90 days) and the "ai.guard" event. Questions are never stored.
 */
import { aiOf, cleanAi, stateOf, allowedFor, isModRole, AI_LIMITS } from './settings.js';
import { createAiRouter, geminiReadyDefault } from './router.js';
import { tidy, checkOutput } from './gate.js';
import { stripNames, knowledgeSections, pickSections, replyPrompt } from './prompt.js';
import { createReplyLimits, createGuardBudget } from './limits.js';
import { createGuardCheck } from './guard.js';
import { aiSteps, AI_EVENT_TYPES } from './steps.js';
import { decidePunishment, createOffenceLog } from '../../../services/certifried-bot/filter-punish.js';
import { echoLine } from '../channel-basics/self-echo.js';

const current = { service: null };
const KEEP = 30;
const CHAT_PLATFORMS = ['twitch', 'kick', 'youtube'];
export const GUARD_SCOPES = Object.freeze({ delete: 'moderator:manage:chat_messages', timeout: 'moderator:manage:banned_users' });

/** YouTube chat may reach a model only when the server allows it (see the header). */
export const youtubeAiAllowed = (env = process.env) => env.STREAM_BOT_YOUTUBE_AI === '1';

/** "!ai pause 10" → { what, minutes } for the mods' command name; null for anything else. */
export function parseModCommand(text, name) {
    const m = String(text || '').trim().match(/^!([A-Za-z0-9_]{1,20})(?:\s+([A-Za-z]+))?(?:\s+(\d{1,4}))?\s*$/);
    if (!m || m[1].toLowerCase() !== name) return null;
    const what = String(m[2] || 'status').toLowerCase();
    if (!['pause', 'resume', 'off', 'on', 'status', 'stop', 'start', 'unpause'].includes(what)) return null;
    const map = { stop: 'off', start: 'on', unpause: 'resume' };
    return { what: map[what] || what, minutes: m[3] ? Number(m[3]) : null };
}

/** The question in a chat line: "!ask …" or "@name …" (any of the names), else null. */
export function questionOf(text, { command, mention, names = [] }) {
    const s = String(text || '').trim();
    const m = s.match(/^!([A-Za-z0-9_]{1,20})(?:\s+([\s\S]*))?$/);
    if (m) return m[1].toLowerCase() === command && m[2]?.trim() ? m[2].trim() : null;
    if (!mention || !names.length) return null;
    const lower = names.map((n) => String(n).toLowerCase().replace(/^@/, '')).filter(Boolean);
    let hit = false;
    const q = s.replace(/@([\p{L}\p{N}_]{1,40})[,:]?/gu, (all, n) => { if (lower.includes(n.toLowerCase())) { hit = true; return ' '; } return all; }).replace(/\s+/g, ' ').trim();
    return hit && q.length >= 2 ? q : null;
}

const rolesOf = (user) => {
    const r = new Set(user?.roles || []);
    return { broadcaster: r.has('broadcaster'), mod: r.has('moderator'), vip: r.has('vip'), sub: r.has('subscriber') || r.has('member') };
};

/** box: the stream bot. o: { router, screen, filtersFor, schedule, commands, youtubeAllowed, geminiReady, now } for tests. */
export async function attachAiChat(box, o = {}) {
    const { store, feed, logger, pool } = box;
    const [actionsMod, eventsMod] = await Promise.all([import('../actions.js'), import('../events.js')]);
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotAI] ${msg}`, meta); } catch { /* ignore */ } };
    const now = o.now || (() => Date.now());
    const ytAllowed = o.youtubeAllowed ?? youtubeAiAllowed();
    const geminiReady = o.geminiReady || geminiReadyDefault;

    let router = o.router;
    if (!router) {
        // The same local chain as core/twitch-ai.js (the owner's PC, then server2's 7B through its tunnel); STREAM_BOT_AI_OLLAMA may override it.
        const { DEFAULT_LOCAL_CHAIN, parseOllamaEndpoints } = await import('../../twitch-ai.js');
        router = createAiRouter({ endpoints: parseOllamaEndpoints(process.env.STREAM_BOT_AI_OLLAMA || DEFAULT_LOCAL_CHAIN, 'qwen2.5:7b'), geminiReady, logger });
    }
    const screen = o.screen || (async (a) => (await import('../../ai-moderation.js')).screenChat(a));
    const limits = createReplyLimits({ now });
    const budget = createGuardBudget({ now });
    const offences = createOffenceLog({ now });

    // ── caches ──
    const profiles = new Map();
    async function profileOf(pid) {
        const hit = profiles.get(Number(pid));
        if (hit && now() - hit.at < 20_000) return hit.p;
        const p = await store.getProfile(Number(pid)).catch(() => null);
        if (profiles.size > 5000) profiles.clear();
        profiles.set(Number(pid), { at: now(), p });
        return p;
    }
    const forget = (pid) => { profiles.delete(Number(pid)); facts.delete(Number(pid)); filters.delete(Number(pid)); names.delete(Number(pid)); };
    const chansOf = async (pid) => { try { return await box.io.channelsFor(pid); } catch { return []; } };

    const filters = new Map();
    async function filtersOf(profile) {
        const hit = filters.get(profile.id);
        if (hit && now() - hit.at < 60_000) return hit.list;
        let list = [];
        if (o.filtersFor) list = await o.filtersFor(profile).catch(() => []);
        else if (pool) {
            for (const c of (await chansOf(profile.id)).filter((x) => x.platform === 'twitch' || x.platform === 'kick')) {
                try {
                    const [[row]] = await pool.execute('SELECT channel_name, features_enabled FROM tokes_channels WHERE platform = ? AND channel_id = ? LIMIT 1', [c.platform, String(c.platform_user_id)]);
                    const fe = typeof row?.features_enabled === 'string' ? JSON.parse(row.features_enabled || '{}') : (row?.features_enabled || {});
                    if (fe?.automod && typeof fe.automod === 'object') list.push({ settings: fe.automod, channel: String(row.channel_name || c.login || '').toLowerCase(), platform: c.platform });
                } catch { /* a channel without filters adds nothing */ }
            }
        }
        filters.set(profile.id, { at: now(), list });
        return list;
    }

    async function twitchSchedule(twitchId) {
        if (o.schedule) return o.schedule(twitchId);
        const { getAccessToken } = await import('../../../utils/platforms/twitch.js');
        const token = await getAccessToken();
        if (!token) return null;
        const r = await fetch(`https://api.twitch.tv/helix/schedule?broadcaster_id=${encodeURIComponent(String(twitchId))}&first=10`, { headers: { 'Client-Id': process.env.TWITCH_CLIENT_ID || '', Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
        if (r.status === 404) return [];
        if (!r.ok) return null;
        const d = (await r.json())?.data || {};
        return (d.segments || []).filter((s) => !s.canceled_until).map((s) => ({ start: s.start_time, title: String(s.title || '').slice(0, 140), category: s.category?.name || '' }));
    }
    async function commandsOf(profile) {
        if (o.commands) return o.commands(profile);
        if (!pool) return [];
        const { commandList } = await import('../channel-basics/public-page.js');
        const pp = profile.settings?.publicPage || {};
        const seen = new Map();
        for (const c of (await chansOf(profile.id)).filter((x) => x.platform === 'twitch' || x.platform === 'kick')) {
            const [[row]] = await pool.execute('SELECT id FROM tokes_channels WHERE platform = ? AND channel_id = ? LIMIT 1', [c.platform, String(c.platform_user_id)]);
            if (!row) continue;
            const list = await commandList(pool, row.id, { hidden: pp.hidden, showModOnly: false });
            if (list.on) for (const x of list.commands) if (!seen.has(x.name)) seen.set(x.name, x);
        }
        return [...seen.values()];
    }
    const facts = new Map();
    async function factsFor(profile, cfg, ev) {
        const hit = facts.get(profile.id);
        if (hit && now() - hit.at < 60_000) return hit.sections;
        const chans = await chansOf(profile.id);
        const tw = chans.find((c) => c.platform === 'twitch');
        const stream = cfg.knowledge.stream ? await box.io.streamInfo?.(profile.id, ev?.platform && ev.platform !== 'bot' ? ev : { platform: tw ? 'twitch' : (chans[0]?.platform || 'twitch') }).catch(() => null) : null;
        const schedule = cfg.knowledge.schedule && tw ? await twitchSchedule(tw.platform_user_id).catch(() => null) : null;
        let commands = cfg.knowledge.commands ? await commandsOf(profile).catch(() => []) : null;
        if (commands) commands = [{ name: cfg.command, description: `ask ${cfg.name} a question` }, ...commands.filter((c) => c.name !== cfg.command)];
        const sections = knowledgeSections({ stream, schedule, commands, rules: cfg.rules, faq: cfg.faq, now: now() });
        facts.set(profile.id, { at: now(), sections });
        if (facts.size > 5000) facts.clear();
        return sections;
    }

    const names = new Map();
    // A link, unlink or channel change here or in another process (cache bus #reload) can turn a login from a helper name into
    // the streamer's own account or back: forget the cached names then.
    try { (o.onBotAccountsReload || (await import('../channel-basics/bot-accounts.js')).onBotAccountsReload)(() => names.clear()); } catch { /* 5-minute cache */ }
    const envBots = [process.env.TWITCH_BOT_USERNAME, process.env.TWITCH_USERNAME].filter(Boolean).map((s) => String(s).toLowerCase());
    async function namesFor(profile, cfg) {
        const hit = names.get(profile.id);
        if (hit && now() - hit.at < 5 * 60_000) return hit.list;
        const own = [];
        // A separate own bot account is one of the helper's names and never a chatter; the channel's own account linked as the bot
        // (replies post as the streamer) is neither: the streamer's lines and @mentions of the streamer stay what they were.
        try { const v = await box.basics?.bots?.view?.(profile.id); for (const p of ['twitch', 'kick']) if (v?.[p]?.login && !v[p].self) own.push(String(v[p].login).toLowerCase()); } catch { /* none */ }
        const persona = String(cfg.name || '').toLowerCase();
        const list = [...new Set([persona.replace(/\s+/g, ''), persona.split(/\s+/)[0], ...cfg.extraNames, ...envBots, ...own].filter((n) => n && n.length >= 2))];
        names.set(profile.id, { at: now(), list, bots: new Set([...envBots, ...own]) });
        return list;
    }
    let ownBotCheck = o.isOwnBot || null;
    async function isBotLine(profile, pub) {
        const login = String(pub.user?.login || '').toLowerCase();
        if (envBots.includes(login)) return true;
        if ((names.get(profile.id)?.bots || new Set()).has(login)) return true;
        try {
            ownBotCheck ||= (await import('../channel-basics/bot-accounts.js')).isOwnBotSync;
            return !!ownBotCheck(pub.platform, pub.user?.id, echoLine(pub));
        } catch { return false; }
    }

    // ── memory for the dashboard ──
    const recent = new Map();     // pid -> [reply]
    const guardRecent = new Map();
    const counters = new Map();   // pid -> { day, answered, blocked, limited, noModel, guard }
    const count = (pid, k) => {
        const day = new Date(now()).toISOString().slice(0, 10);
        let c = counters.get(pid);
        if (!c || c.day !== day) { c = { day, answered: 0, blocked: 0, limited: 0, noModel: 0, guard: 0 }; counters.set(pid, c); }
        c[k]++;
    };
    const keep = (m, pid, item) => { m.set(pid, [item, ...(m.get(pid) || [])].slice(0, KEEP)); if (m.size > 5000) m.delete(m.keys().next().value); };
    const raise = (pid, ev) => { try { box.ingest.internal(pid, { channelId: null, amount: null, currency: null, ...ev, internal: true, occurredAt: new Date(now()), dedupeKey: null, raw: null }); } catch { /* best effort */ } };

    async function sendTo(profile, platform, channelId, text) {
        const chans = await chansOf(profile.id);
        const c = chans.find((x) => x.platform === platform && (channelId == null || String(x.platform_user_id) === String(channelId)))
            || (platform === 'bot' || !platform ? chans.find((x) => x.platform === 'twitch') || chans.find((x) => x.platform === 'kick') : null);
        if (!c) return { ok: false, error: 'no linked channel to answer in' };
        const r = await box.io.sendChat({ profileId: profile.id, platform: c.platform, channelId: c.platform === 'youtube' && channelId ? channelId : c.platform_user_id, login: c.login, text: String(text).slice(0, c.platform === 'youtube' ? 200 : 450) });
        return r && typeof r === 'object' ? r : { ok: r !== false };
    }
    async function liveNow(profile, ev) {
        try { const i = await box.io.streamInfo?.(profile.id, ev); return i ? !!i.live : true; } catch { return true; }
    }
    const ytQuotaOk = (pid) => { try { const q = box.youtube?.quota; return !q || (q.level() === 'normal' && q.allow?.('liveChatMessages.insert', pid)?.ok !== false); } catch { return false; } };

    // ── replies (gap #4) ──
    /**
     * @param {object} a  { platform, channelId, user, question, source: 'chat'|'step'|'test', send }
     * @returns {{ ok, text, sent, blocked, reason, why, provider, model, endpoint, tried }}
     */
    async function answer(profile, a) {
        const cfg = aiOf(profile).reply;
        const st = stateOf(profile, now());
        const source = a.source || 'chat';
        const platform = a.platform || 'bot';
        const user = a.user || null;
        const skip = (why, k = null) => { if (k) count(profile.id, k); return { ok: false, text: '', sent: false, why }; };
        if (source !== 'test') {
            if (!cfg.enabled) return skip('AI replies are off');
            if (st.off) return skip('a moderator switched the AI off');
            if (st.paused) return skip('the AI is paused');
            if (platform === 'youtube' && !ytAllowed) return skip('AI replies are not available on YouTube on this server');
            if (platform === 'youtube' && !ytQuotaOk(profile.id)) return skip('today\'s YouTube allowance is low, or your share of it is used up', 'limited');
        }
        if (source === 'chat') {
            if (!cfg.platforms[platform]) return skip(`AI replies are off for ${platform}`);
            if (!allowedFor(cfg.who, user?.roles)) return skip('this viewer may not ask');
            const mod = box.moderation;
            if (mod?.settings && user) {
                const ms = mod.settings(profile);
                try {
                    const { bannedFrom } = await import('../moderation/viewer-rules.js');
                    if (bannedFrom(ms, platform, user, 'ai')) return skip('this viewer is banned from AI replies');
                    if (ms.gate?.on && mod.rules?.gate) { const g = await mod.rules.gate(profile, ms, { platform, user, live: true }); if (g?.blocked) return skip('held back by the participation gate'); }
                } catch { /* the rules never stop a reply on their own error */ }
            }
            if (cfg.liveOnly && !(await liveNow(profile, { platform, channelId: a.channelId }))) return skip('the stream is offline');
        }
        let release = () => {};
        if (source !== 'test') {
            const rules = source === 'step' ? { ...cfg, globalCooldownSec: 0, userCooldownSec: 0 } : cfg;
            const viewer = user?.id || user?.login ? `${platform}:${user.id || user.login}` : null;
            const c = limits.check(profile.id, { platform, viewer, mod: isModRole(user?.roles), cfg: rules });
            if (!c.ok) return { ...skip(`rate limit (${c.reason})`, 'limited'), waitSec: c.waitSec };
            release = limits.take(profile.id, { platform, viewer });
        }
        try {
            const sections = await factsFor(profile, cfg, { platform, channelId: a.channelId });
            const known = [user?.name, user?.login].filter(Boolean);
            const q = String(a.question || '').slice(0, 300);
            const local = cfg.stripNames ? stripNames(q, { names: known }) : q;
            // Gemini: only the sections this question needs, and never a viewer's name or handle.
            const cloudQ = stripNames(q, { names: known });
            const p = replyPrompt({ name: cfg.name, persona: cfg.persona, question: local, sections, maxChars: cfg.maxChars });
            const cp = cfg.cloud ? replyPrompt({ name: cfg.name, persona: cfg.persona, question: cloudQ, sections: pickSections(cloudQ, sections), maxChars: cfg.maxChars }) : null;
            const r = await router.ask({ system: p.system, user: p.user, cloud: !!cfg.cloud, cloudPrompt: cp ? { system: cp.system, user: cp.user } : null,
                maxTokens: Math.ceil(cfg.maxChars / 3) + 48, temperature: 0.6, feature: 'stream_ai_reply' });
            if (!r.ok) {
                if (source !== 'test') count(profile.id, 'noModel');
                return { ok: false, text: '', sent: false, why: cfg.cloud ? 'no model answered' : 'no local model answered (Gemini is not allowed)', tried: r.tried };
            }
            const fl = await filtersOf(profile);
            const opts = { filters: fl, neverSay: cfg.neverSay, allowSwearing: cfg.allowSwearing, maxChars: cfg.maxChars };
            const g = checkOutput(tidy(r.text, { maxChars: cfg.maxChars, name: cfg.name }), opts);
            let out = g.ok ? g.text : '';
            if (!g.ok && cfg.sayFallback) {
                const fb = checkOutput(tidy(cfg.fallback, { maxChars: cfg.maxChars }), opts);
                if (fb.ok) out = fb.text;
            }
            let sent = false;
            if (out && a.send && source !== 'test') {
                const line = user?.name && platform !== 'bot' ? `@${String(user.name).slice(0, 40)} ${out}` : out;
                const s = await sendTo(profile, platform, a.channelId, line).catch((err) => ({ ok: false, error: err?.message }));
                sent = !!s.ok;
            }
            if (source !== 'test') {
                count(profile.id, g.ok ? 'answered' : 'blocked');
                keep(recent, profile.id, { at: new Date(now()).toISOString(), platform, viewer: String(user?.name || user?.login || '').slice(0, 40) || null, question: q.slice(0, 160),
                    answer: g.ok ? g.text : null, said: out || null, blocked: !g.ok, reason: g.reason, provider: r.provider, model: r.model, sent, source });
                if (g.ok) raise(profile.id, { platform: CHAT_PLATFORMS.includes(platform) ? platform : 'bot', type: 'ai.answered', channelId: a.channelId ?? null, user, message: g.text, metadata: { provider: r.provider, model: r.model } });
                if (!g.ok) log('info', 'an AI answer failed the output gate', { profileId: profile.id, rule: g.rule });
            }
            return { ok: g.ok, text: out, answer: g.text, sent, blocked: !g.ok, reason: g.reason, rule: g.rule, why: g.ok ? null : g.reason, provider: r.provider, model: r.model, endpoint: r.endpoint, tried: r.tried };
        } finally {
            release();
        }
    }

    // ── the guard (gap #22) ──
    const guardCheck = createGuardCheck({
        ask: async (p) => (await router.ask({ ...p, cloud: false, json: true, maxTokens: 80, temperature: 0, feature: 'stream_ai_guard', timeoutMs: 15_000 })).text || null,
    });
    async function judge(profile, g, { platform, channelId, user, text, game, budgeted = true }) {
        if (g.harassment.on && (platform === 'twitch' || platform === 'kick')) {
            const r = await screen({ platform, channelId: String(channelId ?? ''), userId: String(user?.id ?? user?.login ?? ''), text, mode: 'detect' }).catch(() => null);
            const cat = r?.category;
            if ((cat === 'harassment' || (cat === 'sexual' && g.harassment.sexual)) && Number(r.confidence) >= g.minConfidence) {
                return { kind: 'harassment', confidence: Number(r.confidence), reason: String(r.reason || r.label || cat).slice(0, 120), category: cat };
            }
        }
        if (g.spoilers.on || g.backseat.on) {
            const ask = guardCheck;
            if (budgeted && !budget.take(profile.id, g.perMinute)) return null;
            const v = await ask.check({ text, game, guard: g }).catch(() => null);
            if (v?.kind) return { kind: v.kind, confidence: v.confidence, reason: v.reason };
            if (v) return { kind: null, confidence: v.confidence || 0, reason: v.reason || null, asked: v.asked };
        }
        return null;
    }
    async function act(profile, g, pub, hit) {
        const p = g[hit.kind];
        const platform = pub.platform;
        const user = pub.user || {};
        const roles = rolesOf(user);
        const key = offences.key(platform, pub.channelId, user.login || user.id);
        const prior = offences.count(key, 10 * 60_000);
        offences.record(key);
        let action = p.action;
        let seconds = null;
        if (action === 'timeout' || action === 'escalate') {
            const d = decidePunishment({ rule: hit.kind, punish: { [hit.kind]: { action, seconds: p.seconds, windowMin: 10 } }, roles, exempt: { mod: true, vip: g.exempt.vip, sub: g.exempt.sub }, platform, priorOffences: prior });
            action = d.action;   // 'delete' or 'timeout'
            seconds = d.seconds;
            if (platform === 'kick' && seconds) seconds = Math.max(60, Math.ceil(seconds / 60) * 60);
            if (platform === 'youtube' && seconds) seconds = Math.min(86_400, seconds);
        }
        const mod = box.moderation?.modFor?.(profile, { protection: true });
        const line = { platform, channelId: pub.channelId, messageId: pub.metadata?.messageId || null, user, text: pub.message };
        const done = [];
        let error = null;
        if (action !== 'log' && mod) {
            if (line.messageId) {
                const r = await mod.delete(platform, pub.channelId, line.messageId, line).catch((err) => ({ ok: false, error: err?.message }));
                if (r?.ok) done.push('removed'); else error = r?.error || 'could not remove the message';
            }
            if (action === 'timeout' && seconds) {
                const r = await mod.timeout(platform, pub.channelId, user, seconds, line).catch((err) => ({ ok: false, error: err?.message }));
                if (r?.ok) done.push(`timed out ${seconds} s`); else error = r?.error || 'could not time the viewer out';
            }
            if (action === 'warn' && p.message && platform !== 'youtube') {
                const msg = p.message.replace(/\{user\}/g, String(user.name || user.login || 'there').slice(0, 40));
                const ok = checkOutput(tidy(msg.replace(/^@\S+\s*/, ''), { maxChars: 300 }), { filters: await filtersOf(profile), maxChars: 300 }).ok;
                if (ok) { const s = await sendTo(profile, platform, pub.channelId, msg).catch(() => ({ ok: false })); if (s.ok) done.push('reminded'); }
            }
        } else if (action !== 'log') error = 'moderation is not loaded';
        count(profile.id, 'guard');
        const item = { at: new Date(now()).toISOString(), platform, kind: hit.kind, action, done, error: error ? String(error).slice(0, 160) : null, confidence: Math.round(hit.confidence * 100) / 100,
            reason: hit.reason || null, viewer: String(user.name || user.login || '').slice(0, 40) || null, excerpt: String(pub.message || '').slice(0, 120) };
        keep(guardRecent, profile.id, item);
        if (box.moderation?.tablesReady && box.moderation.store?.addLog) {
            await box.moderation.store.addLog(profile.id, { kind: 'ai_guard', action: action === 'log' ? 'noted' : (done.length ? action : `${action}_failed`).slice(0, 20), platform,
                actor: 'CertiFried AI guard', target: { id: user.id, login: user.login }, detail: { kind: hit.kind, confidence: item.confidence, reason: item.reason, excerpt: item.excerpt, seconds, error: item.error } }).catch(() => null);
        }
        raise(profile.id, { platform, type: 'ai.guard', channelId: pub.channelId ?? null, user: { id: user.id ?? null, login: user.login ?? null, name: user.name ?? null, roles: [] },
            message: hit.kind, metadata: { kind: hit.kind, action, confidence: item.confidence, done } });
        return action !== 'log' && done.includes('removed');
    }
    async function guardLine(profile, g, pub) {
        if (!g.platforms[pub.platform]) return false;
        if (pub.platform === 'youtube' && !ytAllowed) return false;
        const roles = rolesOf(pub.user);
        if (roles.broadcaster || roles.mod || (roles.vip && g.exempt.vip) || (roles.sub && g.exempt.sub)) return false;
        const text = String(pub.message || '');
        if (/^\s*!/.test(text)) return false;
        if (g.liveOnly && !(await liveNow(profile, pub))) return false;
        const info = await box.io.streamInfo?.(profile.id, pub).catch(() => null);
        const hit = await judge(profile, g, { platform: pub.platform, channelId: pub.channelId, user: pub.user, text, game: info?.category || '' });
        if (!hit?.kind) return false;
        return act(profile, g, pub, hit);
    }

    // ── the mods' switch ──
    async function setState(profile, what, { minutes = null, by = 'you' } = {}) {
        const prev = profile.settings?.aiChatState || {};
        const t = now();
        let next;
        let detail;
        if (what === 'pause') {
            const m = Math.min(AI_LIMITS.pauseMin[1], Math.max(AI_LIMITS.pauseMin[0], Math.round(Number(minutes) || 15)));
            next = { ...prev, pausedUntil: new Date(t + m * 60_000).toISOString(), by: String(by).slice(0, 60), at: new Date(t).toISOString() };
            detail = `The AI is paused for ${m} minute${m === 1 ? '' : 's'}.`;
        } else if (what === 'resume') { next = { ...prev, pausedUntil: null, by: String(by).slice(0, 60), at: new Date(t).toISOString() }; detail = prev.off ? 'The pause is over, but the AI is still switched off.' : 'The AI is back.'; }
        else if (what === 'off') { next = { ...prev, off: true, pausedUntil: null, by: String(by).slice(0, 60), at: new Date(t).toISOString() }; detail = 'The AI is switched off until someone switches it on.'; }
        else if (what === 'on') { next = { ...prev, off: false, pausedUntil: null, by: String(by).slice(0, 60), at: new Date(t).toISOString() }; detail = 'The AI is switched on.'; }
        else return { ok: false, detail: 'Unknown action.' };
        await store.setSettingsKey(profile.id, 'aiChatState', next);
        profile.settings = { ...(profile.settings || {}), aiChatState: next };
        profiles.set(profile.id, { at: now(), p: profile });
        return { ok: true, detail, state: stateOf(profile, now()) };
    }
    async function modCommand(profile, s, pub, cmd) {
        if (!isModRole(pub.user?.roles)) return;
        const by = `${pub.user?.name || pub.user?.login || 'a moderator'} (chat)`;
        let text;
        if (cmd.what === 'status') {
            const st = stateOf(profile, now());
            text = st.off ? 'The AI is switched off.' : st.paused ? `The AI is paused until ${new Date(st.until).toISOString().slice(11, 16)} UTC.` : `The AI is on (replies ${s.reply.enabled ? 'on' : 'off'}, guard ${s.guard.enabled ? 'on' : 'off'}).`;
        } else text = (await setState(profile, cmd.what, { minutes: cmd.minutes, by })).detail;
        if (pub.platform !== 'youtube') await sendTo(profile, pub.platform, pub.channelId, `@${String(pub.user?.name || 'mod').slice(0, 40)} ${text}`).catch(() => null);
    }

    // ── the live feed ──
    async function onPublish(pid, pub) {
        if (!pub || pub.test || pub.type !== 'chat' || !pub.message || !CHAT_PLATFORMS.includes(pub.platform)) return;
        if (pub.metadata?.echo === true) return;   // sent by CertiFried (ingest.js)
        const profile = await profileOf(pid);
        if (!profile?.enabled) return;
        const s = aiOf(profile);
        if (!s.reply.enabled && !s.guard.enabled) return;
        const nm = await namesFor(profile, s.reply);
        if (await isBotLine(profile, pub)) return;
        const mc = parseModCommand(pub.message, s.reply.modCommand);
        if (mc) { await modCommand(profile, s, pub, mc); return; }
        const st = stateOf(profile, now());
        if (st.off || st.paused) return;
        if (s.guard.enabled && await guardLine(profile, s.guard, pub)) return;
        if (!s.reply.enabled) return;
        const q = questionOf(pub.message, { command: s.reply.command, mention: s.reply.mention, names: nm });
        if (!q) return;
        const r = await answer(profile, { platform: pub.platform, channelId: pub.channelId, user: pub.user, question: q, source: 'chat', send: true });
        if (!r.ok && r.why) log('debug', 'no AI reply', { profileId: profile.id, why: r.why });
    }
    const publish = feed.publish.bind(feed);
    feed.publish = (profileId, ev) => {
        publish(profileId, ev);
        onPublish(profileId, ev).catch((err) => log('debug', 'publish hook failed', { error: err?.message }));
    };

    // ── registration ──
    for (const def of aiSteps({ ai: () => current.service })) actionsMod.registerActionType(def);
    for (const def of AI_EVENT_TYPES) eventsMod.registerEventType(def);
    box.ingest.allowInternal?.('ai.answered', { store: false });
    box.ingest.allowInternal?.('ai.guard', { store: true });
    eventsMod.registerDescriber?.((ev) => {
        if (ev.type === 'ai.answered') return `The AI helper answered${ev.user?.name ? ` ${ev.user.name}` : ''}`;
        if (ev.type === 'ai.guard') return `AI chat guard: ${ev.message || ''}${ev.user?.name ? ` from ${ev.user.name}` : ''} (${ev.metadata?.action || 'noted'})`;
        return null;
    });

    const service = {
        router, limits, profileOf, forget,
        settings: (profile) => aiOf(profile),
        state: (profile) => stateOf(profile, now()),
        async saveSettings(profile, input) {
            const v = cleanAi(input, profile.settings?.aiChat || {});
            if (v.ok) {
                const fl = await filtersOf(profile);
                const fb = checkOutput(tidy(v.value.reply.fallback, { maxChars: v.value.reply.maxChars }), { filters: fl, neverSay: v.value.reply.neverSay, allowSwearing: v.value.reply.allowSwearing, maxChars: v.value.reply.maxChars });
                if (!fb.ok) { v.ok = false; v.errors.push(`Fallback line: ${fb.reason.replace(/^the answer/, 'it')}.`); }
            }
            if (!v.ok) return v;
            await store.setSettingsKey(profile.id, 'aiChat', v.value);
            forget(profile.id);
            return v;
        },
        setState, answer,
        /** Studio Web "Try a question": the real chain and gate; nothing is sent to chat and nothing is counted. */
        tryAnswer: (profile, question) => answer(profile, { platform: 'bot', channelId: null, user: null, question, source: 'test', send: false }),
        /** Studio Web "Try a message": what the guard would decide; nothing is removed. */
        async tryGuard(profile, { text, game = '', platform = 'twitch' }) {
            // Every check runs here, switched on or not, so a streamer can try topics before turning the guard on.
            const saved = aiOf(profile).guard;
            const g = { ...saved, spoilers: { ...saved.spoilers, on: true }, backseat: { ...saved.backseat, on: true }, harassment: { ...saved.harassment, on: true } };
            const hit = await judge(profile, g, { platform, channelId: 'test', user: { id: 'test', login: 'test' }, text: String(text || '').slice(0, 500), game, budgeted: false });
            if (!hit) return { kind: null, action: 'none', detail: 'Nothing to act on (no spoiler or backseat cue, or the checks are off).' };
            if (!hit.kind) return { kind: null, action: 'none', confidence: hit.confidence, reason: hit.reason, detail: `Below your threshold (${Math.round((hit.confidence || 0) * 100)}%).` };
            return { kind: hit.kind, action: g[hit.kind].action, confidence: hit.confidence, reason: hit.reason, detail: 'This message would be acted on.' };
        },
        recent: (pid) => recent.get(Number(pid)) || [],
        guardRecent: (pid) => guardRecent.get(Number(pid)) || [],
        counters: (pid) => counters.get(Number(pid)) || { day: new Date(now()).toISOString().slice(0, 10), answered: 0, blocked: 0, limited: 0, noModel: 0, guard: 0 },
        async status() { return { local: router.status().local, gemini: !!(await geminiReady()), youtube: ytAllowed }; },
        youtubeAllowed: ytAllowed,
        start() {},
        stop() {},
    };
    current.service = service;
    return service;
}

export default { attachAiChat, parseModCommand, questionOf, youtubeAiAllowed, GUARD_SCOPES };
