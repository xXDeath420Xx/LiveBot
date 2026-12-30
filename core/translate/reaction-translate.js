/*
 * Flag reactions: react to a message with a flag (🇬🇧 🇩🇪 🇪🇸 ...) and the bot replies with a
 * translation into that language, quietly (no pings) and self-deleting after the guild's timer.
 *
 * Silent no-ops that still return true (the flag was a translation flag for this server, so the
 * rest of the reaction event has nothing to do): bot/webhook authors, authors who opted out,
 * untranslatable text, no translation (rate limit or both engines down), a flag in the message's
 * own language, a repeat of the same flag on the same message. Everything that touches the database is injected; the defaults import
 * it at call time, so this module loads without MySQL.
 *
 * The timer lives in memory. When the bot stops in an orderly way, what is still waiting is removed right then, a little
 * early (removePendingTranslations, index.js shutdown), because the next start would not know of it. Only a crash leaves one.
 */
import { langForFlag, lineTag, matchServerLang } from './langs.js';
import { isTranslatable, sameTextLoosely } from './text.js';
import { isAuthorOptedOut } from './author-optout.js';

const DEDUPE_MS = 24 * 60 * 60 * 1000;
const MAX_REPLY = 1900;

const seen = new Map(); // `${messageId}:${lang}` -> expiry timestamp
const waiting = new Map(); // our reply -> its timer, until it is removed

export const defaultDeps = {
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    async getConfig(guildId) { return (await import('./config.js')).getTranslationConfig(guildId); },
    async prefsOf(userId) { return (await import('./config.js')).getUserPrefs(userId); },
    async translate(text, opts) { return (await import('./translator.js')).translate(text, opts); },
    async isVoiceOptedOut(userId) { return (await import('../voice-transcription-manager.js')).isOptedOutStrict(userId); },
    async ignoreGuild(guildId) { return (await import("../../utils/custom-bot-check.js")).shouldIgnoreGuild(guildId); },
    async logWarn(msg) { (await import('../../utils/logger.js')).default.warn(msg); },
};

/** Test helper: forget every dedupe entry. */
export function _resetDedupe() { seen.clear(); }

function claim(key, now) {
    for (const [k, exp] of seen) if (exp <= now) seen.delete(k);
    if (seen.has(key)) return false;
    seen.set(key, now + DEDUPE_MS);
    return true;
}

/** Returns true when the reaction was a translation flag for this server (so the event stops). */
export async function handleTranslateReaction(reaction, user, deps = {}) {
    const d = { ...defaultDeps, ...deps };
    const warn = (msg) => Promise.resolve().then(() => d.logWarn?.(msg)).catch(() => {});
    const lang = langForFlag(reaction?.emoji?.name);
    if (!lang || !user || user.bot) return false;
    const guildId = reaction.message?.guildId ?? reaction.message?.guild?.id;
    if (!guildId) return false;

    // A guild served by a custom bot: only that bot answers, so the default bot would double-post.
    if (reaction.client?.isDefaultBot) {
        try { if (await d.ignoreGuild(guildId)) return false; } catch { return false; } // unknown: do not translate
    }

    let cfg;
    try { cfg = await d.getConfig(guildId); } catch { return false; }
    if (!cfg?.enabled || !cfg.reactions) return false;
    if (!(cfg.languages ?? []).includes(lang)) return false;

    let message;
    try {
        if (reaction.partial) await reaction.fetch();
        message = reaction.message;
        if (message.partial) await message.fetch();
    } catch (err) {
        await warn(`[Translate] reaction fetch failed: ${err.message}`);
        return true;
    }

    const text = message.content?.trim();
    const author = message.author;
    if (!author || author.bot || message.webhookId) return true;
    if (!isTranslatable(text)) return true;

    if (await isAuthorOptedOut(author.id, d)) return true; // fails closed

    const key = `${message.id}:${lang}`;
    if (!claim(key, d.now())) return true;

    let result = null;
    try {
        result = await d.translate(text, { to: lang, guildId, priority: 'background' });
    } catch (err) {
        await warn(`[Translate] reaction translate failed: ${err.message}`);
    }
    if (!result?.text) { seen.delete(key); return true; }
    // A flag in the message's own language: the "translation" is the message again, so post nothing.
    if (matchServerLang(result.from, [lang]) === lang || sameTextLoosely(result.text, text)) { seen.delete(key); return true; }

    const asker = String(user.displayName ?? user.globalName ?? user.username ?? 'someone').replace(/\s+/g, ' ');
    const content = `${lineTag(lang)} ${result.text.slice(0, MAX_REPLY)}\n-# asked by ${asker}`;
    try {
        const sent = await message.reply({ content, allowedMentions: { parse: [] } });
        const minutes = Number(cfg.reaction_delete_after_min) || 0;
        if (minutes > 0 && sent?.delete) {
            const timer = d.setTimer(() => { waiting.delete(sent); sent.delete().catch(() => {}); }, minutes * 60000);
            timer?.unref?.();
            waiting.set(sent, timer);
        }
    } catch (err) {
        seen.delete(key);
        await warn(`[Translate] reaction reply failed: ${err.message}`);
    }
    return true;
}

/** The bot is about to stop: remove the replies whose time has not come yet. At most `ms` long. → how many */
export async function removePendingTranslations(ms = 2000) {
    const replies = [...waiting.keys()];
    for (const timer of waiting.values()) clearTimeout(timer);
    waiting.clear();
    if (replies.length) await Promise.race([Promise.allSettled(replies.map((m) => m.delete())), new Promise((r) => { setTimeout(r, ms); })]);
    return replies.length;
}
