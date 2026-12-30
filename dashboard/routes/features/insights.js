/**
 * Server insights and moderation accuracy, for the server's staff (2026-11-22).
 *
 *   GET /manage/:guildId/insights/data       heatmap in the server's timezone, busiest / quietest / dead channels,
 *                                            joins and leaves per week, retention cohorts (core/insights/insights-data.js)
 *   GET /manage/:guildId/mod-accuracy/data   detections by detector, automatic actions, reversals, signature catches,
 *                                            weekly trend (?days=30|90|180)
 *   GET  /manage/:guildId/insights/inviters        who brings in new members and how many stay (core/inviters.js)
 *   GET  /manage/:guildId/insights/recap           the year's facts worth showing, and the channels a picture can go to
 *   GET  /manage/:guildId/insights/recap/picture   that picture (?channel=, ?leave=names,emoji); no .png in the address,
 *                                                  because Cloudflare keeps such files
 *   POST /manage/:guildId/insights/recap           post it: { channel, leave, text } (core/year-recap.js)
 *
 * The whole /manage/:guildId namespace is behind checkAuth + checkGuildAdmin (dashboard/server.js), and every query
 * is scoped to :guildId. Answers come from the nightly rollups (migration 495) plus the small moderation tables, cached
 * per server for 5 minutes. Counts only: just the inviters and the year's picture name members, and never whoever hid from
 * leaderboards. Nothing here writes, apart from posting that picture when somebody presses Post.
 */
import express from 'express';
import { ChannelType, PermissionFlagsBits as P } from 'discord.js';
import pool from '../../../utils/db.js';
import logger from '../../../utils/logger.js';
import { loadServerInsights, loadModAccuracy } from '../../../core/insights/insights-data.js';
import { loadYearRecap, recapPicture, without, inText } from '../../../core/year-recap.js';
import { actorIn, mayWriteIn } from '../../../core/staff-rights.js';
import { rowName } from '../../../core/hidden-channels.js';
import { loadInviters } from '../../../core/inviters.js';
import { userBits } from '../../../core/user-display.js';

const router = express.Router();
const CACHE_MS = 5 * 60_000;
const cache = new Map();   // `${kind}:${guildId}:${arg}` -> { at, promise }

function cached(key, make) {
    let hit = cache.get(key);
    if (!hit || Date.now() - hit.at > CACHE_MS) {
        if (cache.size > 500) cache.clear();
        hit = { at: Date.now(), promise: make() };
        cache.set(key, hit);
        hit.promise.catch(() => cache.delete(key));
    }
    return hit.promise;
}

/** The server's channels as plain rows (threads included when cached), for channelHealth(). */
export function channelRows(guild) {
    if (!guild?.channels?.cache) return [];
    const out = [];
    for (const c of guild.channels.cache.values()) {
        let viewable = true;
        try { viewable = c.viewable !== false; } catch { viewable = true; }
        out.push({ id: c.id, name: rowName(c), type: c.type, parentId: c.parentId || null, viewable, createdAt: c.createdTimestamp || null });
    }
    return out;
}

const validGuild = (id) => /^\d{17,20}$/.test(String(id));

router.get('/manage/:guildId/insights/data', async (req, res) => {
    const { guildId } = req.params;
    if (!validGuild(guildId)) return res.status(400).json({ error: 'Bad server id' });
    try {
        const client = global.botManager?.getClientForGuild?.(guildId) || req.app?.locals?.client;
        const guild = client?.guilds?.cache?.get(guildId) || null;
        // The stored value, not getGuildTimezone() (which answers 'UTC' for unset too): the page says whether one is set.
        const [[row]] = await pool.execute('SELECT timezone FROM guild_settings WHERE guild_id = ?', [guildId]).catch(() => [[null]]);
        const tz = row?.timezone || '';
        const data = await cached(`ins:${guildId}:${tz}`, () => loadServerInsights(pool, guildId, { channels: channelRows(guild), tz }));
        res.set('Cache-Control', 'no-store').json({ ...data, botSeesServer: !!guild });
    } catch (error) {
        logger.error('[Insights] server insights failed', { guildId, error: error.message });
        res.status(500).json({ error: 'Could not load the server insights' });
    }
});

const DAYS = new Set([30, 90, 180]);
router.get('/manage/:guildId/mod-accuracy/data', async (req, res) => {
    const { guildId } = req.params;
    if (!validGuild(guildId)) return res.status(400).json({ error: 'Bad server id' });
    const days = DAYS.has(Number(req.query.days)) ? Number(req.query.days) : 90;
    try {
        const data = await cached(`mod:${guildId}:${days}`, () => loadModAccuracy(pool, guildId, { days }));
        res.set('Cache-Control', 'no-store').json(data);
    } catch (error) {
        logger.error('[Insights] moderation accuracy failed', { guildId, error: error.message });
        res.status(500).json({ error: 'Could not load moderation accuracy' });
    }
});

/** Run `work` for the server as its own bot sees it; anything unexpected becomes one plain sentence. */
const forServer = (sentence, work) => async (req, res) => {
    const guild = req.guildObject;
    if (!guild) return res.status(503).json({ error: 'The bot is not connected to this server right now. Try again in a minute.' });
    try {
        await work(guild, req, res);
    } catch (error) {
        logger.error('[Insights] request failed', { guildId: guild.id, path: req.path, error: error.message });
        res.status(500).json({ error: sentence });
    }
};

router.get('/manage/:guildId/insights/inviters', forServer('Could not load who invited them.', async (guild, req, res) => {
    const found = await cached(`inviters:${guild.id}`, async () => {
        const { inviters, ...rest } = await loadInviters(guild);
        // CFUser.cell on the page looks up the names of people who left.
        const userOf = ({ id, member }) => (member
            ? { ...userBits(guild, id), username: member.user.username, displayName: member.displayName, inServer: true } : { ...userBits(guild, id), left: rest.complete });
        return { ...rest, inviters: inviters.map((i) => ({ user: userOf(i), bot: !!i.member?.user.bot, joined: i.joined, recent: i.recent, here: i.here })) };
    });
    res.set('Cache-Control', 'no-store').json(found);
}));

// ── the year in one picture ──

/** Where the bot can post a picture and this person could write themselves, in the order Discord shows them. */
async function postChannels(guild, userId) {
    const actor = await actorIn(guild, userId), me = guild.members.me;
    const found = [...guild.channels.cache.values()]
        .filter((c) => (c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
            && c.permissionsFor(me)?.has([P.ViewChannel, P.SendMessages, P.AttachFiles]));
    const may = await Promise.all(found.map((c) => mayWriteIn(actor, c)));
    return found.filter((_, n) => may[n])
        .sort((a, b) => (a.parent?.rawPosition ?? -1) - (b.parent?.rawPosition ?? -1) || a.rawPosition - b.rawPosition);
}

/** The channel somebody picked, or null. What the picture may name depends on who can see that channel. */
const audienceOf = (guild, id) => (validGuild(id) ? guild.channels.cache.get(String(id)) ?? null : null);
const yearOf = (guild, audience) => cached(`year:${guild.id}:${audience?.id ?? ''}`, () => loadYearRecap(pool, guild, { audience }));
const leaveOf = (value) => (Array.isArray(value) ? value : String(value ?? '').split(',')).map(String).filter(Boolean);

router.get('/manage/:guildId/insights/recap', forServer('Could not gather the numbers. Try again in a minute.', async (guild, req, res) => {
    const recap = await yearOf(guild, audienceOf(guild, req.query.channel));
    res.set('Cache-Control', 'no-store').json({
        year: recap.year, title: recap.title, enough: recap.enough, facts: recap.facts.map(({ key, label, text }) => ({ key, label, text })),
        channels: recap.enough ? (await postChannels(guild, req.user.id)).map((c) => ({ id: c.id, name: c.name })) : [],
    });
}));

router.get('/manage/:guildId/insights/recap/picture', forServer('Could not draw the picture. Try again in a minute.', async (guild, req, res) => {
    const recap = without(await yearOf(guild, audienceOf(guild, req.query.channel)), leaveOf(req.query.leave));
    if (!recap.enough || !recap.facts.length) return res.status(404).json({ error: 'There is nothing to show.' });
    res.set({ 'Cache-Control': 'private, no-store', 'Content-Type': 'image/png' }).send(await recapPicture(guild, recap));
}));

router.post('/manage/:guildId/insights/recap', express.json(), forServer('Discord did not take the picture. Try again in a minute.', async (guild, req, res) => {
    const channel = (await postChannels(guild, req.user.id)).find((c) => c.id === String(req.body?.channel ?? ''));
    if (!channel) return res.status(400).json({ error: 'Pick a channel where both you and the bot can write, and the bot can attach files.' });
    const text = String(req.body?.text ?? '').trim();
    if (text.length > 2000) return res.status(400).json({ error: `The text is ${text.length} characters long. Discord takes 2,000.` });
    const recap = without(await yearOf(guild, channel), leaveOf(req.body?.leave));
    if (!recap.enough || !recap.facts.length) return res.status(400).json({ error: 'There is nothing to show. Tick at least one thing.' });
    const message = await channel.send({
        content: text || undefined, allowedMentions: { parse: [] },
        files: [{ attachment: await recapPicture(guild, recap), name: `our-${recap.year}.png`, description: inText(guild, recap) }],
    });
    logger.info('[Insights] year picture posted', { guildId: guild.id, channelId: channel.id, userId: req.user.id });
    res.json({ channel: channel.name, url: message.url });
}));

export default router;
