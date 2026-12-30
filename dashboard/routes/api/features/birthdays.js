/**
 * Members' birthdays — /api/guilds/:guildId/birthdays (dashboard Birthdays page). The same as
 * /engage birthday setfor, remove and panel.
 *
 *   GET    /members?q=   members by name, ID or mention, each with the birthday saved for them (or null)
 *   PUT    /:userId      { month, day, year }   add or change one; no year = no age is shown
 *   DELETE /:userId      remove one (also for a member who left)
 *   POST   /panel        { channelId }          post the sign-up panel (core/birthday-panel.js)
 *
 * Gated by apiCheckGuildAdmin at the parent router (req.guildObject is the guild).
 */
import express from 'express';
import pool from '../../../../utils/db.js';
import logger from '../../../../utils/logger.js';
import { resolveMany } from '../../../../core/user-display.js';
import BirthdayManager from '../../../../core/birthday-manager.js';
import { validateBirthday, parseIntStrict } from '../../../../core/birthday-helpers.js';
import { birthdayPanelMessage } from '../../../../core/birthday-panel.js';

const router = express.Router({ mergeParams: true });
const SNOWFLAKE = /^\d{15,25}$/;

router.use((req, res, next) => (req.guildObject ? next() : res.status(503).json({ error: 'The bot is not connected to this server right now.' })));
router.param('userId', (req, res, next, id) => (SNOWFLAKE.test(id) ? next() : res.status(400).json({ error: 'That is not a Discord user ID.' })));

/** The member, or null when they are not in the server. Any other failure is thrown. */
async function memberOf(guild, userId) {
    try {
        return await guild.members.fetch(userId);
    } catch (err) {
        if ([10007, 10013].includes(Number(err?.code))) return null; // Unknown Member / Unknown User
        throw err;
    }
}

function fail(req, res, err, text) {
    logger.error(`[API birthdays] ${req.method} failed: ${err.message}`, { guildId: req.guildObject.id });
    res.status(500).json({ error: text });
}

router.get('/members', async (req, res) => {
    const guild = req.guildObject;
    try {
        const q = String(req.query.q || '').trim().replace(/^<@!?(\d+)>$/, '$1').slice(0, 100);
        if (!q) return res.json({ members: [] });
        const found = SNOWFLAKE.test(q)
            ? [await memberOf(guild, q)].filter(Boolean)
            : [...(await guild.members.search({ query: q.slice(0, 32), limit: 10 })).values()];
        const ids = found.map(m => String(m.id));
        const [saved] = ids.length
            ? await pool.query('SELECT user_id, month, day, year FROM user_birthdays WHERE guild_id = ? AND user_id IN (?)', [guild.id, ids])
            : [[]];
        const byId = new Map(saved.map(b => [String(b.user_id), { month: b.month, day: b.day, year: b.year ?? null }]));
        const users = resolveMany(guild, ids);
        res.json({ members: ids.map(id => ({ user: users[id] || { id }, birthday: byId.get(id) || null })) });
    } catch (err) {
        fail(req, res, err, 'The search failed. Try again.');
    }
});

router.post('/panel', async (req, res) => {
    const guild = req.guildObject;
    const channel = guild.channels.cache.get(String(req.body?.channelId || ''));
    if (!channel?.isTextBased?.() || channel.isVoiceBased?.()) return res.status(400).json({ error: 'Choose a text channel for the panel.' });
    const perms = guild.members.me ? channel.permissionsFor(guild.members.me) : null;
    if (!perms?.has(['ViewChannel', 'SendMessages', 'EmbedLinks'])) {
        return res.status(400).json({ error: `The bot needs View Channel, Send Messages and Embed Links in #${channel.name}.` });
    }
    try {
        await channel.send(birthdayPanelMessage());
        logger.info(`[API birthdays] ${req.user?.username} posted the birthday panel in ${channel.id}`, { guildId: guild.id });
        res.json({ success: true, message: `The panel was posted in #${channel.name}.` });
    } catch (err) {
        fail(req, res, err, 'Discord did not accept the panel. Nothing was posted.');
    }
});

router.put('/:userId', async (req, res) => {
    const guild = req.guildObject;
    const { userId } = req.params;
    const whole = (v) => parseIntStrict(v) ?? NaN;
    const month = whole(req.body?.month);
    const day = whole(req.body?.day);
    const year = String(req.body?.year ?? '').trim() ? whole(req.body.year) : null;
    const check = validateBirthday(month, day, year);
    if (!check.ok) return res.status(400).json({ error: check.error });
    try {
        if (!(await memberOf(guild, userId))) return res.status(404).json({ error: 'That person is not in this server.' });
        await new BirthdayManager(guild.client).setBirthday(userId, guild.id, month, day, year);
        res.json({ success: true, birthday: { month, day, year } });
    } catch (err) {
        fail(req, res, err, 'The birthday was not saved. Try again.');
    }
});

router.delete('/:userId', async (req, res) => {
    const guild = req.guildObject;
    try {
        const removed = await new BirthdayManager(guild.client).removeBirthday(req.params.userId, guild.id);
        if (!removed) return res.status(404).json({ error: 'No birthday was removed. There may be none saved for this member.' });
        res.json({ success: true });
    } catch (err) {
        fail(req, res, err, 'The birthday was not removed. Try again.');
    }
});

export default router;
