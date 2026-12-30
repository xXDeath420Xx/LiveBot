/*
 * Auto-translate channels: a human message in a listed channel gets ONE reply holding a line per
 * other server language (`🇬🇧 text`), quietly (no pings). The source language is detected; messages
 * in a language the server does not use, or detected with low confidence, are left alone.
 *
 * The reply is tracked in memory (source id -> { replyId, channelId, at }) for 10 minutes so an edit
 * re-translates it and a deleted source deletes it. Everything that touches the database or the
 * network is injected; the defaults import lazily, so this module loads without MySQL.
 *
 * Every skip is silent: guild disabled, channel not listed, bot/webhook/system author, untranslatable
 * text, one-word or very short messages, another bot's prefix command, unknown language, opted-out
 * author, rate limit, nothing left to translate into, a "translation" that is the source again.
 */
import { LANGUAGE_META, lineTag, MAX_TARGETS, pickServerCandidate } from './langs.js';
import { isTranslatable, isWorthAutoTranslating, sameTextLoosely } from './text.js';
import { isAuthorOptedOut } from './author-optout.js';

const EDIT_WINDOW_MS = 10 * 60 * 1000;
const MAX_TRACKED = 5000;
const MIN_CONFIDENCE = 0.5;
/** A reply never holds more than this many translated lines, however many languages the server ticked. */
export { MAX_TARGETS };
const DISCORD_LIMIT = 2000;
const ALLOWED = { parse: [], repliedUser: false };
const WARN_EVERY_MS = 60 * 1000;
// Another bot's prefix command: `!play x`, `?help`, `$balance`, `.rank`, `;ban`, `>info`, `+1 x`, `-ping`.
const OTHER_BOT_COMMAND = /^[!?$.;>+-]\p{L}/u;

const lastWarn = new Map(); // channelId -> last "couldn't send" warning time

const tracked = new Map(); // sourceId -> { replyId, channelId, at }  (insertion ordered, oldest first)
const inflight = new Set(); // sourceIds being handled right now

export const defaultDeps = {
    now: () => Date.now(),
    async getConfig(guildId) { return (await import('./config.js')).getTranslationConfig(guildId); },
    async prefsOf(userId) { return (await import('./config.js')).getUserPrefs(userId); },
    async translate(text, opts) { return (await import('./translator.js')).translate(text, opts); },
    async detect(text) { return (await import('./translator.js')).detect(text); },
    /** Non-consuming check of the guild's background bucket, so a throttled guild never runs detect(). */
    async canTranslate(guildId) { return (await import('./translator.js')).canAllow(guildId, 'background'); },
    async isVoiceOptedOut(userId) { return (await import('../voice-transcription-manager.js')).isOptedOutStrict(userId); },
    async logWarn(msg) { (await import('../../utils/logger.js')).default.warn(msg); },
    async editReply(message, replyId, payload) { await message.channel.messages.edit(replyId, payload); },
    async deleteReply(message, entry) {
        const channel = message.channel ?? await (await import('../../utils/guild-channel.js')).fetchChannelIn(message.client, message.guildId, entry.channelId);
        await channel.messages.delete(entry.replyId);
    },
};

/** Test helpers. */
export function _resetAutoTranslate() { tracked.clear(); inflight.clear(); lastWarn.clear(); }
export function _trackedSize() { return tracked.size; }
export function _trackedEntry(sourceId) { return tracked.get(sourceId); }

/** One line per language: `🇬🇧 text`, or `Esperanto: text` for a language with no flag. */
export function formatLines(items) {
    return items.map(({ lang, text }) => `${lineTag(lang)} ${text}`).join('\n');
}

/** formatLines, but cut every translation evenly when the whole reply would pass Discord's limit. */
function buildContent(items) {
    if (formatLines(items).length <= DISCORD_LIMIT) return formatLines(items);
    const overhead = items.reduce((n, { lang }) => n + `${lineTag(lang)} `.length + 1, 0);
    const budget = Math.max(1, Math.floor((DISCORD_LIMIT - overhead) / items.length));
    return formatLines(items.map(({ lang, text }) => ({
        lang, text: text.length > budget ? `${text.slice(0, Math.max(0, budget - 1))}…` : text,
    }))).slice(0, DISCORD_LIMIT);
}

function prune(now) {
    for (const [id, e] of tracked) {
        if (now - e.at > EDIT_WINDOW_MS || tracked.size > MAX_TRACKED) tracked.delete(id);
        else break;
    }
}

function track(sourceId, entry, now) {
    tracked.delete(sourceId);
    tracked.set(sourceId, entry);
    prune(now);
}

/**
 * Works out the reply lines. Returns { lines } to translate, { drop: true } when an existing reply
 * should go away (the message no longer qualifies), or { keep: true } when nothing should change
 * (nothing to send now, or a transient failure such as a rate limit).
 */
async function plan(message, d, warn) {
    const guildId = message.guildId ?? message.guild?.id;
    const author = message.author;
    if (!guildId || !author || author.bot || message.webhookId || message.system) return { drop: true };
    const text = message.content?.trim();
    if (!text || text.startsWith('/')) return { drop: true };

    let cfg;
    try { cfg = await d.getConfig(guildId); } catch { return { keep: true }; }
    if (!cfg?.enabled) return { drop: true };
    const channelId = message.channelId ?? message.channel?.id;
    const parentId = message.channel?.parentId;
    const listed = cfg.auto_channels ?? [];
    if (!listed.includes(channelId) && !(parentId && listed.includes(parentId))) return { drop: true };
    if (OTHER_BOT_COMMAND.test(text)) return { drop: true };
    if (!isTranslatable(text) || !isWorthAutoTranslating(text)) return { drop: true };

    if (await isAuthorOptedOut(author.id, d)) return { drop: true };

    // Throttled guild: stop before detect() so it does not run on every message. Peek only; translate() takes the token.
    try { if (d.canTranslate && !(await d.canTranslate(guildId))) return { keep: true }; } catch { /* unknown: carry on */ }

    const languages = cfg.languages ?? [];
    let detected = null;
    try { detected = await d.detect(text); } catch (err) { await warn(`[Translate] auto detect failed: ${err.message}`); }
    if (!detected) return { keep: true };
    // The first candidate that is one of the server's languages and sure enough (pt counts as pb, zh as zt); short text often ranks the wrong language first.
    const spoken = pickServerCandidate(detected, languages, MIN_CONFIDENCE);
    if (!spoken) return { drop: true };
    detected = spoken;

    // The server's languages in saved order, minus the one spoken, capped so a 50-language server still gets a short reply.
    const targets = languages.filter((l) => l !== detected.lang && LANGUAGE_META[l]).slice(0, MAX_TARGETS);
    if (!targets.length) return { drop: true };

    const results = await Promise.all(targets.map(async (to) => {
        try { return await d.translate(text, { to, from: detected.lang, guildId, priority: 'background' }); }
        catch (err) { await warn(`[Translate] auto translate failed: ${err.message}`); return null; }
    }));
    const lines = [];
    let answered = 0;
    targets.forEach((lang, i) => {
        const t = results[i]?.text;
        if (!t) return;
        answered++;
        // The engine echoes text it cannot translate (names, slang, a wrong detection): not worth a reply line.
        if (!sameTextLoosely(t, text)) lines.push({ lang, text: t });
    });
    if (lines.length) return { lines };
    return answered ? { drop: true } : { keep: true };
}

function makeWarn(d) {
    return (msg) => Promise.resolve().then(() => d.logWarn?.(msg)).catch(() => {});
}

export async function handleAutoTranslate(message, deps = {}) {
    const d = { ...defaultDeps, ...deps };
    const warn = makeWarn(d);
    const id = message?.id;
    if (!id || inflight.has(id) || tracked.has(id)) return;
    inflight.add(id);
    try {
        const res = await plan(message, d, warn);
        if (!res.lines) return;
        const sent = await message.reply({ content: buildContent(res.lines), allowedMentions: ALLOWED });
        if (sent?.id) track(id, { replyId: sent.id, channelId: message.channelId ?? message.channel?.id, at: d.now(), content: message.content?.trim() }, d.now());
    } catch (err) {
        const channelId = message.channelId ?? message.channel?.id ?? 'unknown';
        const t = d.now();
        if (t - (lastWarn.get(channelId) ?? -Infinity) >= WARN_EVERY_MS) {
            lastWarn.set(channelId, t);
            if (lastWarn.size > 1000) for (const [k, v] of lastWarn) if (t - v >= WARN_EVERY_MS) lastWarn.delete(k);
            await warn(`[Translate] auto reply failed: ${err.message}`);
        }
    } finally {
        inflight.delete(id);
    }
}

export async function handleAutoTranslateEdit(oldMsg, newMsg, deps = {}) {
    const d = { ...defaultDeps, ...deps };
    const warn = makeWarn(d);
    const id = newMsg?.id ?? oldMsg?.id;
    const entry = id && tracked.get(id);
    if (!entry || inflight.has(id)) return;
    if (d.now() - entry.at > EDIT_WINDOW_MS) { tracked.delete(id); return; }
    inflight.add(id);
    try {
        // Embed resolves, pins and attachment re-signs fire messageUpdate with the same text: nothing to redo.
        if (oldMsg && !oldMsg.partial && !newMsg.partial && oldMsg.content === newMsg.content) return;
        let message = newMsg;
        if (message.partial) message = await message.fetch();
        if (message.content?.trim() === entry.content) return;
        const res = await plan(message, d, warn);
        if (res.keep) return;
        if (res.drop) {
            tracked.delete(id);
            await d.deleteReply(message, entry);
            return;
        }
        await d.editReply(message, entry.replyId, { content: buildContent(res.lines), allowedMentions: ALLOWED });
        entry.content = message.content?.trim();
    } catch (err) {
        await warn(`[Translate] auto edit failed: ${err.message}`);
    } finally {
        inflight.delete(id);
    }
}

export async function handleAutoTranslateDelete(message, deps = {}) {
    const d = { ...defaultDeps, ...deps };
    const entry = message?.id && tracked.get(message.id);
    if (!entry) return;
    tracked.delete(message.id);
    try { await d.deleteReply(message, entry); }
    catch (err) { await makeWarn(d)(`[Translate] auto delete failed: ${err.message}`); }
}
