/**
 * Erasing the messages of former members — `/api/guilds/:guildId/erase` (Moderation page, _erase-members.ejs).
 *
 *   GET   /            the settings, the last job somebody started, and what came before it
 *   GET   /progress    the numbers of that job, while it runs: without names, and without asking Discord anything
 *   PUT   /settings    what a departure erases, and what an erase leaves alone
 *   POST  /count       { userId?, days? }: reads every channel and deletes nothing
 *   POST  /:id/start   erase what count :id showed        POST /:id/resume, POST /:id/stop
 *   GET   /:id/copy    the copy of what job :id erased, as a file, while it is kept
 *
 * The same jobs as /utilities erase (core/member-erase.js), which asks Discord for Administrator each time. They take minutes, so they run
 * in the process that holds the session of the server's bot. Whoever is not an administrator gets the numbers without names.
 */
import express from 'express';
import { ChannelType } from 'discord.js';
import logger from '../../../../utils/logger.js';
import { askOwner, guildHere } from '../../../../core/bot-bridge/owner.js';
import { AT_BOT, COPY_DAYS, copiesOf, fromJson, lastJobs, refuseErase, sameSettings, saveEraseSettings, waitingIn } from '../../../../core/member-erase.js';
import { exemptIds, getConfig } from '../../../../core/member-purge.js';
import { pickable } from '../../../../core/hidden-channels.js';
import { actorIn } from '../../../../core/staff-rights.js';
import { csvCell } from '../../../../core/verification-log-logic.js';

const router = express.Router({ mergeParams: true });
const SHOWN = 100;   // people and channels of one job on the page; the numbers count all of them
const DAY = 86_400_000;
const route = (run) => async (req, res) => {
    try { await run(req, res, req.guildObject); } catch (error) {
        logger.error(`[API erase] ${req.method} ${req.path} in ${req.guildObject?.id}: ${error.message}`, { stack: error.stack });
        if (!res.headersSent) res.status(503).json({ error: 'The bot, Discord or the database did not answer just now. Try again in a moment.' });
        else res.destroy();
    }
};
const plural = (n, one, many) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** What the page shows of a job. `config`: to see whether a count still fits the settings. */
function view(row, config, names) {
    const result = fromJson(row.result, {});
    const live = !Number(row.dry_run), one = row.kind === 'member', people = result.people ?? [];
    const found = Number(row.messages_found) || 0;
    const seconds = (new Date(row.finished_at ?? row.started_at) - new Date(row.started_at)) / 1000;
    return {
        id: row.id, live, status: row.status, automatic: row.reason !== 'manual', one, days: row.max_age_days || null, at: row.started_at, end: row.finished_at, error: row.error || null,
        finding: row.phase === 'find', channelsDone: Number(row.channels_done) || 0, channelsTotal: Number(row.channels_total) || 0, read: Number(row.messages_scanned) || 0,
        found, deleted: Number(row.messages_deleted) || 0, failed: Number(row.messages_failed) || 0, peopleTotal: result.peopleTotal ?? people.length,
        // A count that can be erased from; and about how long that takes: reading the server once more (a count of everybody has read it twice), and half a second a message.
        ready: !live && row.status === 'complete' && found > 0 && !!result.scope && !result.erased, outdated: !!result.scope && !sameSettings(result, config), erased: !!result.erased,
        minutes: Math.max(1, Math.round((seconds / (one ? 1 : 2) + found / 2) / 60)),
        mentions: !!result.settings?.mentions, hidden: result.hidden ?? 0,
        copyUntil: names && live && result.copied && Number(row.messages_deleted) && row.finished_at && Date.now() - new Date(row.finished_at) < COPY_DAYS * DAY ? new Date(new Date(row.finished_at).getTime() + COPY_DAYS * DAY) : null,
        channels: names ? (result.channels ?? []).slice(0, SHOWN) : [], channelCount: (result.channels ?? []).length,
        people: names ? people.slice(0, SHOWN).map((p) => ({ id: p.id, username: p.name, messages: p.messages })) : [],
        stays: names ? result.stays ?? [] : [], unread: names ? result.unread ?? [] : [], blind: names ? result.blind ?? [] : [],
    };
}

/** Channels with messages or posts, for the picker, and the chosen ones the bot has lost sight of. */
const WITH_MESSAGES = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice, ChannelType.GuildStageVoice, ChannelType.GuildForum, ChannelType.GuildMedia]);
const choices = (guild, chosen) => pickable([...guild.channels.cache.values()].filter((c) => WITH_MESSAGES.has(c.type)), new Set(chosen))
    .map((c) => ({ id: c.id, name: c.name })).sort((a, b) => a.name.localeCompare(b.name));

router.get('/progress', route(async (req, res, guild) => {
    const [[job], config] = await Promise.all([lastJobs(guild.id, 1, { manual: true }), getConfig(guild.id)]);
    return res.json({ job: job ? view(job, config, false) : null });
}));

router.get('/', route(async (req, res, guild) => {
    const [actor, config, [manual], all, waiting] = await Promise.all([actorIn(guild, req.user.id), getConfig(guild.id), lastJobs(guild.id, 1, { manual: true }), lastJobs(guild.id, 10), waitingIn(guild.id)]);
    const why = refuseErase(actor), names = !why;
    const { enabled, on_leave, on_kick, on_ban, include_mentions, exempt_mod_logs, archive_before } = config;
    return res.json({
        canErase: names, why, waiting,
        settings: { ...Object.fromEntries(Object.entries({ enabled, on_leave, on_kick, on_ban, include_mentions, exempt_mod_logs, archive_before }).map(([k, v]) => [k, !!Number(v)])), grace_minutes: Number(config.grace_minutes) || 0, exempt_channels: exemptIds(config) },
        channels: choices(guild, exemptIds(config)),
        job: manual ? view(manual, config, names) : null,
        earlier: all.filter((row) => row.id !== manual?.id).map((row) => ({ ...view(row, config, names), channels: [], people: [], stays: [] })),
    });
}));

const BODY = Object.freeze(['enabled', 'on_leave', 'on_kick', 'on_ban', 'include_mentions', 'exempt_mod_logs', 'archive_before', 'grace_minutes', 'exempt_channels']);
const LEAVING = Object.freeze([['on_leave', 'leave'], ['on_kick', 'are kicked'], ['on_ban', 'are banned']]);

router.put('/settings', route(async (req, res, guild) => {
    const given = Object.fromEntries(BODY.filter((k) => Object.hasOwn(req.body ?? {}, k)).map((k) => [k, req.body[k]]));
    if (given.enabled && !LEAVING.some(([k]) => given[k])) return res.status(400).json({ error: 'Choose when people are erased: when they leave, are kicked or are banned.' });
    const r = await saveEraseSettings(guild, { by: req.user.id, ...given });
    if (!r.ok) return res.status(400).json({ error: r.text });
    const s = r.settings, when = new Intl.ListFormat('en', { type: 'disjunction' }).format(LEAVING.filter(([k]) => s[k]).map(([, words]) => words));
    const kept = exemptIds(s).length;
    res.locals.changeSummary = `Erasing former members: ${s.enabled ? `automatically ${plural(Number(s.grace_minutes) || 0, 'minute', 'minutes')} after they ${when}` : 'only by hand'}; what mentions them ${s.include_mentions ? 'goes too' : 'stays'}; `
        + `moderation records ${s.exempt_mod_logs ? 'stay' : 'go too'}; ${plural(kept, 'channel', 'channels')} left alone; ${s.archive_before ? 'with a copy' : 'without a copy'}`;
    return res.json({ message: s.enabled ? 'Saved. Whoever leaves from now on is erased.' : 'Saved' });
}));

/** Ask the process that holds the bot's session; answers what the function there answers. */
async function atBot(guildId, action, args) {
    const { botManager } = globalThis;
    const here = botManager && guildHere(botManager, guildId);
    if (here) return AT_BOT[action](here, args);
    const r = await askOwner(botManager, guildId, 'erase.call', { action, ...args });
    if (!r?.result) throw new Error('no process answers for the bot of this server');
    return r.result;
}

/** The answer to a request that starts or stops something. `said`: { message, summary } from the answer. */
const act = (action, args, said) => route(async (req, res, guild) => {
    const r = await atBot(guild.id, action, { by: req.user.id, ...args(req) });
    if (!r.ok) return res.status(400).json({ error: r.text });
    const { message, summary } = said(r);
    if (summary) res.locals.changeSummary = summary;
    return res.json({ message, jobId: r.jobId ?? null });
});

// An empty ID is a missing one, not everybody.
const whose = (id) => (id === undefined || id === null ? null : String(id).replace(/\D/g, '') || 'nobody');
router.post('/count', act('count', (req) => ({ userId: whose(req.body?.userId), maxAgeDays: req.body?.days }), () => ({ message: 'Counting. You can leave this page.' })));
router.post('/:id/start', act('erase', (req) => ({ countId: req.params.id }), (r) => ({ message: 'Erasing. You can leave this page.', summary: `Started erasing the messages of former members (job ${r.jobId})` })));
router.post('/:id/resume', act('resume', (req) => ({ jobId: req.params.id }), (r) => ({ message: 'It goes on.', summary: r.live ? `Went on erasing the messages of former members (job ${r.jobId})` : `Went on counting the messages of former members (job ${r.jobId})` })));
router.post('/:id/stop', act('stop', (req) => ({ jobId: req.params.id }), (r) => ({ message: r.text, summary: 'Stopped a job that counts or erases the messages of former members' })));

router.get('/:id/copy', route(async (req, res, guild) => {
    const why = refuseErase(await actorIn(guild, req.user.id));
    if (why) return res.status(403).json({ error: why });
    const channel = (id) => guild.channels.cache.get(id)?.name ?? id;
    let started = false;
    for await (const rows of copiesOf(guild.id, req.params.id)) {
        if (!started) {
            started = true;
            logger.info(`[API erase] ${req.user.id} downloaded the copy of job ${req.params.id} in ${guild.id}`);
            res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="erased-messages-${Number(req.params.id)}.csv"`, 'Cache-Control': 'no-store' });
            res.write('﻿Time (UTC),Channel,Name,User ID,Message\r\n');
        }
        res.write(rows.map((r) => [new Date(Number(BigInt(r.message_id) >> 22n) + 1420070400000).toISOString().replace('T', ' ').slice(0, 19), channel(r.channel_id), r.author_name, r.author_id,
            [r.content, ...fromJson(r.embeds, []).flatMap((e) => [e.title, e.description, ...(e.fields ?? []).map((f) => `${f.name}: ${f.value}`)])].filter(Boolean).join('\n')].map(csvCell).join(',') + '\r\n').join(''));
    }
    if (!started) return res.status(404).json({ error: `There is no copy of this job. A copy is kept for ${COPY_DAYS} days.` });
    return res.end();
}));

export default router;
