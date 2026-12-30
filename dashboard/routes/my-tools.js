/*
 * Your tools (/settings/tools): what a person has for themselves, for anybody signed in with Discord: their time zone, the
 * language they read translations in, the name the bot says for them, their reminders and the words they follow in servers. /my,
 * /setnick and /words in Discord (commands/tools/my.js, voice/setnick.js, community/words.js) use the same functions.
 *
 *   GET  /settings/tools
 *   POST /settings/tools/time              { zone, clock, hidden }   an empty zone deletes it
 *   POST /settings/tools/language          { language }              'auto': the language of their Discord
 *   POST /settings/tools/name              { name }                  what the bot calls them when it reads aloud; empty: their Discord name
 *   POST /settings/tools/reminders         { when, about, repeat }
 *   POST /settings/tools/reminders/delete  { id }
 *   POST /settings/tools/words             { server, word }
 *   POST /settings/tools/words/delete      { id }
 * Every POST is CSRF-checked by the global middleware and answers with a redirect and a note. Only the signed-in person's own
 * rows are read or written. Tested in tests/my-tools-page.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { clearUser, formatIn, getUserSettings, resolveZone, setUserPrefs, setUserZone, zoneNames } from '../../core/timezone-manager.js';
import { getUserPrefs, setUserLanguage } from '../../core/translate/config.js';
import { LANGS, LANGUAGE_META } from '../../core/translate/langs.js';
import { cleanName, getUserSpokenName, setUserSpokenName, NAME_MAX } from '../../core/spoken-names.js';
import { remindersOf, removeReminder } from '../../core/reminder-manager.js';
import { addReminder, everyText, problemText } from '../../core/personal-tools.js';
import { followWord, problemText as wordProblem, serversWithAlerts, unfollow, wordsFollowed } from '../../core/word-alerts.js';

const PAGE = '/settings/tools';
const text = (v, max = 200) => String(typeof v === 'string' ? v : '').trim().slice(0, max);

/** The person as the main bot knows them: it sends the reminders, so it must be able to write to them. */
async function mainBotUser(userId) {
    const client = globalThis.botManager?.getDefaultClient?.();
    return client?.users?.fetch ? client.users.fetch(userId).catch(() => null) : null;
}

/** Somebody in a server, through the bot that serves it: that one sends the alerts. Null when they are not in it. */
async function memberOf(guildId, userId) {
    const guild = globalThis.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId);
    const member = guild ? await guild.members.fetch(userId).catch(() => null) : null;
    return member ? { guild: { id: guild.id, name: guild.name }, user: member.user } : null;
}

/** The followed words by server: those of the person's servers that have word alerts, and any other they still follow words in. */
async function wordsByServer(user) {
    const rows = await wordsFollowed(user.id);
    const names = new Map((user.guilds || []).map((g) => [String(g.id), g.name]));
    const on = await serversWithAlerts([...new Set([...names.keys(), ...rows.map((r) => String(r.guild_id))])]);
    return [...on, ...new Set(rows.map((r) => String(r.guild_id)))].filter((id, i, all) => all.indexOf(id) === i)
        .map((id) => ({ id, name: names.get(id) || 'A server you are not in', canAdd: on.has(id) && names.has(id), on: on.has(id),
            words: rows.filter((r) => String(r.guild_id) === id).map((r) => ({ id: r.id, word: r.word })) }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

export function createMyToolsRouter({ userFromBot = mainBotUser, inServer = memberOf, limits = true } = {}) {
    const router = express.Router();
    const form = express.urlencoded({ extended: false, limit: '32kb' });
    const limit = limits ? rateLimit({ windowMs: 60 * 60_000, limit: 240, standardHeaders: true, legacyHeaders: false, message: 'Too many changes. Wait a few minutes.' }) : (req, res, next) => next();
    const signedIn = (req, res, next) => (req.isAuthenticated?.() && req.user?.id ? next() : res.redirect(`/auth/discord?returnTo=${encodeURIComponent(PAGE)}`));

    /** One change: `fn` returns the note to show ({ ok, text }) in the section it belongs to. */
    const change = (section, fn) => [signedIn, limit, form, async (req, res) => {
        let note;
        try { note = await fn(req.body || {}, req); } catch (err) {
            logger.warn('[YourTools] change failed', { section, error: err?.message });
            note = { ok: false, text: 'That did not save. Try again in a minute.' };
        }
        if (req.session) req.session.toolsNote = { section, ...note };
        res.redirect(303, `${PAGE}#${section}`);
    }];

    router.get('/settings/tools', signedIn, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const note = req.session?.toolsNote || null;
        if (req.session) delete req.session.toolsNote;
        try {
            const [time, prefs, spokenName, reminders, servers] = await Promise.all([getUserSettings(req.user.id), getUserPrefs(req.user.id), getUserSpokenName(req.user.id), remindersOf(req.user.id),
                wordsByServer(req.user).catch((err) => { logger.warn('[YourTools] followed words', { error: err.message }); return []; })]);
            return res.render('settings-tools', {
                user: req.user, note, time, servers, language: prefs?.language ?? null, spokenName, nameMax: NAME_MAX, zones: zoneNames(),
                languages: LANGS.map((l) => ({ code: l, name: LANGUAGE_META[l].name, label: LANGUAGE_META[l].label })).sort((a, b) => a.label.localeCompare(b.label)),
                now: time ? formatIn(new Date(), time.time_zone, time.time_format) : null,
                reminders: reminders.map((r) => ({
                    id: r.id, text: r.message, at: new Date(r.remind_at).toISOString(), inChannel: !Number(r.is_dm), every: everyText(r.recurring_interval),
                    when: formatIn(r.remind_at, time?.time_zone || 'Etc/UTC', time?.time_format || '24'),
                })),
            });
        } catch (err) {
            logger.error('[YourTools] page failed', { error: err.message });
            return res.status(500).render('error-tailwind', { user: req.user, error: 'Your tools could not be loaded. Try again in a minute.' });
        }
    });

    router.post('/settings/tools/time', ...change('time', async (body, req) => {
        const raw = text(body.zone, 64);
        if (!raw) {
            await clearUser(req.user.id);
            return { ok: true, text: 'Your time zone is deleted.' };
        }
        const zone = resolveZone(raw);
        if (!zone) return { ok: false, text: `There is no time zone "${raw}". Choose a city from the list, such as Berlin or New York.` };
        await setUserZone(req.user.id, zone);
        await setUserPrefs(req.user.id, { timeFormat: body.clock === '24' ? '24' : '12', privateMode: body.hidden === '1' });
        return { ok: true, text: `Saved. In ${zone} it is ${formatIn(new Date(), zone, body.clock === '24' ? '24' : '12')}.` };
    }));

    router.post('/settings/tools/language', ...change('language', async (body, req) => {
        const code = text(body.language, 10);
        if (code !== 'auto' && !LANGS.includes(code)) return { ok: false, text: 'Choose a language from the list.' };
        if (!await setUserLanguage(req.user.id, code === 'auto' ? null : code)) return { ok: false, text: 'That did not save. Try again in a minute.' };
        return { ok: true, text: code === 'auto' ? 'Saved. Translations for you use the language of your Discord.' : `Saved. Translations for you are in ${LANGUAGE_META[code].label}.` };
    }));

    router.post('/settings/tools/name', ...change('name', async (body, req) => {
        const typed = text(body.name);
        const name = cleanName(typed);
        if (typed && !name) return { ok: false, text: 'That needs at least one letter. Spell your name the way it sounds.' };
        await setUserSpokenName(req.user.id, name);
        return { ok: true, text: name ? `Saved. When the bot reads your messages aloud, it says "${name} says".` : 'Saved. The bot says your Discord name again.' };
    }));

    router.post('/settings/tools/reminders', ...change('reminders', async (body, req) => {
        const user = await userFromBot(req.user.id);
        if (!user) return { ok: false, text: 'CertiFried cannot be reached right now. Try again in a minute.' };
        const r = await addReminder({ user, when: text(body.when), about: text(body.about, 5000), repeat: text(body.repeat, 10) || null });
        if (!r.ok) return { ok: false, text: r.problem === 'zone' ? 'Set your time zone above first, so that 8pm is your 8pm.' : problemText(r.problem).replaceAll('`', '') };
        const own = await getUserSettings(req.user.id);
        return { ok: true, text: `Saved. CertiFried will message you on ${formatIn(r.at, own?.time_zone || 'Etc/UTC', own?.time_format || '24')}.` };
    }));

    router.post('/settings/tools/reminders/delete', ...change('reminders', async (body, req) => {
        const gone = /^\d{1,10}$/.test(body.id || '') && await removeReminder(Number(body.id), req.user.id);
        return gone ? { ok: true, text: 'Deleted.' } : { ok: false, text: 'That reminder is not there any more.' };
    }));

    router.post('/settings/tools/words', ...change('words', async (body, req) => {
        const guildId = /^\d{17,20}$/.test(body.server || '') ? body.server : null;
        const there = guildId && await inServer(guildId, req.user.id);
        if (!there) return { ok: false, text: 'CertiFried does not find you in that server right now. Try again in a minute.' };
        const r = await followWord({ ...there, text: text(body.word) });
        return r.ok ? { ok: true, text: `You follow "${r.word}" in ${there.guild.name} now.` } : { ok: false, text: wordProblem(r.problem) };
    }));

    router.post('/settings/tools/words/delete', ...change('words', async (body, req) => {
        const [gone] = /^\d{1,10}$/.test(body.id || '') ? await unfollow(req.user.id, { ids: [Number(body.id)] }) : [];
        return gone ? { ok: true, text: `You no longer follow "${gone.word}" there.` } : { ok: false, text: 'You do not follow that word any more.' };
    }));

    return router;
}

export default createMyToolsRouter();
