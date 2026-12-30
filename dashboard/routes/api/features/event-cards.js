/**
 * Event sign-ups API (core/event-cards.js), for the page "Event sign-ups and reminders" (event-reminders).
 *   GET    /api/guilds/:guildId/event-cards              what is still to come, with who answered, and the date polls that are open
 *   POST   /api/guilds/:guildId/event-cards              post a new event
 *   PATCH  /api/guilds/:guildId/event-cards/:id          change one ({ ...event, tell }: tell those who are in about a new time)
 *   POST   /api/guilds/:guildId/event-cards/:id/repost   post its card once more
 *   POST   /api/guilds/:guildId/event-cards/:id/cancel   cancel it ({ all: also its repeats, tell })
 *   POST   /api/guilds/:guildId/event-cards/picture      store a picture (multipart, field "picture") and answer with its link
 *   POST   /api/guilds/:guildId/event-cards/polls                post a poll that finds a date
 *   POST   /api/guilds/:guildId/event-cards/polls/:id/choose     make the event of one of its dates ({ ...event, place })
 *   POST   /api/guilds/:guildId/event-cards/polls/:id/repost     post its card once more
 *   POST   /api/guilds/:guildId/event-cards/polls/:id/cancel     cancel it
 *   GET    /api/guilds/:guildId/event-cards/calendar     the calendar link, or null; POST makes a new one, DELETE switches it off
 * Every rule, the rights of the person included, is in core/event-cards.js and core/event-date-polls.js, which /schedule signup uses as
 * well; the calendar is core/event-calendar.js.
 */
import express from 'express';
import multer from 'multer';
import logger from '../../../../utils/logger.js';
import { cancelEvent, createEvent, editEvent, listEvents, markDeleted, notMigrated, repeatOf, repeatText, repostEvent } from '../../../../core/event-cards.js';
import { cancelPoll, choosePoll, createPoll, listPolls, repostPoll } from '../../../../core/event-date-polls.js';
import { calendarLink, dropCalendarLink, newCalendarLink } from '../../../../core/event-calendar.js';
import { PICTURE_MAX, savePicture } from '../../../../core/event-card-picture.js';
import { mentionNames } from '../../../../core/embed-user-names.js';
import { pingProblem } from '../../../../core/feed-target.js';

const router = express.Router({ mergeParams: true });
const FIELDS = ['title', 'start', 'timezone', 'channel_id', 'note', 'image_url', 'seats', 'remind_minutes', 'repeat', 'ping_role_id'];
const POLL_FIELDS = ['title', 'dates', 'closes', 'timezone', 'channel_id', 'note', 'ping_role_id'];
const SHOWN = 100;   // names for one list
const inputOf = (body, fields = FIELDS) => Object.fromEntries(fields.map((name) => [name, body?.[name]]));
const linkTo = (row) => (row.message_id ? `https://discord.com/channels/${row.guild_id}/${row.channel_id}/${row.message_id}` : null);
const NOT_YET = 'Event sign-ups are not ready yet. Try again in a few minutes.';

const guildOf = (req) => global.botManager?.getClientForGuild?.(req.params.guildId)?.guilds.cache.get(req.params.guildId) ?? null;

/** Run one action on the server and answer with what it says. */
function act(what, run) {
    return async (req, res) => {
        const guild = guildOf(req);
        if (!guild) return res.status(503).json({ error: 'The bot is not connected to this server right now.' });
        try {
            const done = await run(guild, req);
            if (done.error) return res.status(400).json({ error: done.error });
            const row = done.row;
            const notes = [
                done.problem,
                done.late ? 'No reminder goes out, because the event starts too soon for it.' : null,
                row?.ping_role_id && what !== 'cancel' ? pingProblem(guild, guild.channels.cache.get(row.channel_id) ?? null, row.ping_role_id) : null,
            ].filter(Boolean);
            res.json({ ok: true, id: row?.id, next: done.next?.starts_at ?? null, ...(notes.length ? { note: notes.join(' ') } : {}) });
        } catch (error) {
            if (notMigrated(error)) return res.status(503).json({ error: NOT_YET });
            logger.error(`[API Event cards] ${what} failed`, { guildId: guild.id, error: error.message });
            res.status(500).json({ error: 'Something went wrong. Try again in a moment.' });
        }
    };
}

router.get('/', async (req, res) => {
    const { guildId } = req.params;
    try {
        const guild = guildOf(req);
        const [events, polls] = [await listEvents(guildId), await listPolls(guildId)];
        if (guild) await Promise.all([markDeleted(guild, events), markDeleted(guild, polls)]);
        const ids = new Set([
            ...events.flatMap((e) => [e.host_id, ...[e.seated, e.waiting, e.maybe].flatMap((list) => list.slice(0, SHOWN).map((a) => a.id))]),
            ...polls.flatMap((p) => [p.host_id, ...[p.none, ...p.tally.map((d) => d.who)].flatMap((list) => list.slice(0, SHOWN))]),
        ]);
        const names = await mentionNames(guild, ids);
        const people = (list) => ({ count: list.length, names: list.slice(0, SHOWN).map((a) => names[a.id ?? a] ?? 'Unknown member') });
        res.json({ events: events.map((e) => ({
            id: e.id, title: e.title, note: e.note ?? '', image_url: e.image_url ?? '', seats: e.seats, starts_at: e.starts_at, remind_minutes: e.remind_minutes,
            channel_id: e.channel_id, ping_role_id: e.ping_role_id ?? '', repeat: repeatOf(e.repeat_rule), repeat_text: repeatText(e.repeat_rule), host: names[e.host_id] ?? 'Unknown member',
            url: linkTo(e), problem: e.problem,
            in: people(e.seated), waiting: people(e.waiting), maybe: people(e.maybe), out: e.out.length,
        })), polls: polls.map((p) => ({
            id: p.id, title: p.title, note: p.note ?? '', channel_id: p.channel_id, host: names[p.host_id] ?? 'Unknown member', closes_at: p.closes_at, closed: !!p.stopped_at,
            voters: p.voters, none: people(p.none), url: linkTo(p), problem: p.problem,
            dates: p.tally.map((d) => ({ place: d.i, at: new Date(d.at), past: d.at <= Date.now(), best: p.best.includes(d.i), can: people(d.who) })),
        })) });
    } catch (error) {
        if (notMigrated(error)) return res.status(503).json({ error: NOT_YET });
        logger.error('[API Event cards] list failed', { guildId, error: error.message });
        res.status(500).json({ error: 'Could not load the events.' });
    }
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: PICTURE_MAX, files: 1, fields: 5 } }).single('picture');
router.post('/picture', (req, res, next) => upload(req, res, (err) => {
    if (!err) return next();
    res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `The picture can be at most ${PICTURE_MAX / 1048576} MB.` : 'The picture did not arrive. Try again.' });
}), async (req, res) => {
    try {
        const saved = await savePicture(req.params.guildId, req.file?.buffer);
        res.status(saved.error ? 400 : 200).json(saved);
    } catch (error) {
        logger.error('[API Event cards] picture failed', { guildId: req.params.guildId, error: error.message });
        res.status(500).json({ error: 'The picture could not be saved. Try again in a moment.' });
    }
});

router.post('/polls', act('poll', (guild, req) => createPoll({ guild, userId: req.user.id, input: inputOf(req.body, POLL_FIELDS) })));
router.post('/polls/:id/choose', act('choose', (guild, req) => choosePoll({ guild, userId: req.user.id, id: req.params.id, place: Number(req.body?.place), input: inputOf(req.body) })));
router.post('/polls/:id/repost', act('poll repost', (guild, req) => repostPoll({ guild, userId: req.user.id, id: req.params.id })));
router.post('/polls/:id/cancel', act('cancel', (guild, req) => cancelPoll({ guild, id: req.params.id })));

/** The calendar link: null when it is off. */
const calendar = (run) => async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store').json({ link: await run(req.params.guildId) ?? null });
    } catch (error) {
        if (notMigrated(error)) return res.status(503).json({ error: NOT_YET });
        logger.error('[API Event cards] calendar link failed', { guildId: req.params.guildId, error: error.message });
        res.status(500).json({ error: 'Something went wrong. Try again in a moment.' });
    }
};
router.get('/calendar', calendar((guildId) => calendarLink(guildId)));
router.post('/calendar', calendar((guildId) => newCalendarLink(guildId)));
router.delete('/calendar', calendar((guildId) => dropCalendarLink(guildId)));

router.post('/', act('create', (guild, req) => createEvent({ guild, userId: req.user.id, input: inputOf(req.body) })));
router.patch('/:id', act('edit', (guild, req) => editEvent({ guild, userId: req.user.id, id: req.params.id, input: inputOf(req.body), tellThem: req.body?.tell === true })));
router.post('/:id/repost', act('repost', (guild, req) => repostEvent({ guild, userId: req.user.id, id: req.params.id })));
router.post('/:id/cancel', act('cancel', (guild, req) => cancelEvent({ guild, id: req.params.id, all: req.body?.all === true, tellThem: req.body?.tell !== false })));

export default router;
