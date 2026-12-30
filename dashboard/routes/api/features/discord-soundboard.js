/**
 * Guild Soundboard sounds API — thin wrapper over Discord's
 * `/guilds/{id}/soundboard-sounds` via discord.js's `guild.soundboardSounds`.
 *
 * CRUD operations:
 *   GET    /                 — list every custom sound on the guild
 *   POST   /                 — create one (a form: the file as "sound", name, volume, emojiId or emojiName, reason)
 *   PATCH  /:soundId         — rename / re-emoji / adjust volume
 *   DELETE /:soundId         — remove a sound
 *
 * Sound size limit: 512 KB MP3/OGG (Discord's cap). How long it may be is
 * left to Discord.
 *
 * All routes gated by `apiCheckGuildAdmin` at the parent router.
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { mayChange, whatIsMissing } from '../../../../core/bot-permissions.js';
import { sniffAudio } from '../../../../core/stream-bot/sounds.js';
import { oneFile } from '../../../middleware/one-file.js';

const router = express.Router({ mergeParams: true });
const SNOWFLAKE = /^\d{15,25}$/;

function serialiseSound(s) {
    return {
        id: s.soundId ?? s.id,
        guildId: s.guildId ?? null,
        name: s.name,
        volume: s.volume,
        emoji: s.emojiId
            ? { id: s.emojiId, name: s.emojiName ?? null, animated: !!s.emojiAnimated }
            : (s.emojiName ? { id: null, name: s.emojiName, animated: false } : null),
        available: s.available !== false,
        userId: s.user?.id ?? s.userId ?? null,
    };
}

// Discord counts soundboard sounds as "expressions", like emoji and stickers.
const cannotAdd = (guild) => whatIsMissing(guild, 'add sounds', ['CreateGuildExpressions']);

/** 403 with the reason when the bot may not change this sound: one somebody else added needs Manage Expressions. */
async function mayTouch(req, res, soundId) {
    const guild = req.guildObject;
    const sound = await guild.soundboardSounds.fetch(soundId);
    if (mayChange(guild.members.me, 'GuildExpressions', sound.user?.id ?? sound.userId)) return true;
    res.status(403).json({ error: whatIsMissing(guild, 'change sounds that others added', ['ManageGuildExpressions']) });
    return false;
}

/** GET / — list all sounds. */
router.get('/', async (req, res) => {
    try {
        const sounds = await req.guildObject.soundboardSounds.fetch();
        res.json({ missing: cannotAdd(req.guildObject), sounds: [...sounds.values()].map(serialiseSound) });
    } catch (err) {
        logger.error('[API soundboard GET] failed', { err: err.message });
        res.status(500).json({ error: err?.message ?? 'Failed to fetch sounds' });
    }
});

const mayAdd = (req, res, next) => {
    const missing = cannotAdd(req.guildObject);
    return missing ? res.status(403).json({ error: missing }) : next();
};

/** POST / — upload a new sound. */
router.post('/', mayAdd, oneFile('sound', 512 * 1024), async (req, res) => {
    try {
        const { name, volume, emojiId, emojiName, reason } = req.body;
        if (typeof name !== 'string' || name.trim().length < 2) return res.status(400).json({ error: 'A name is required (2–32 chars).' });
        // Only ever the file that was sent: discord.js takes a text for an address, or for a file of ours, and opens it.
        const contentType = sniffAudio(req.file.buffer)?.mime;
        if (contentType !== 'audio/mpeg' && contentType !== 'audio/ogg') return res.status(400).json({ error: 'That file is not an MP3 or OGG sound.' });

        const opts = { name: name.trim().slice(0, 32), file: req.file.buffer, contentType };
        if (volume && Number(volume) >= 0 && Number(volume) <= 1) opts.volume = Number(volume);
        if (SNOWFLAKE.test(String(emojiId))) opts.emojiId = String(emojiId);
        else if (emojiName) opts.emojiName = String(emojiName);
        if (reason) opts.reason = String(reason).slice(0, 512);

        const created = await req.guildObject.soundboardSounds.create(opts);
        logger.info('[API soundboard POST] created', { guildId: req.params.guildId, soundId: created.soundId, by: req.user?.id });
        res.json({ success: true, sound: serialiseSound(created) });
    } catch (err) {
        if (err?.code === 50013) return res.status(403).json({ error: 'Discord refused — missing permission.' });
        if (err?.code === 50046) return res.status(400).json({ error: 'Invalid sound file (format must be MP3 or OGG, under 512 KB, 5.2 s or shorter).' });
        logger.error('[API soundboard POST] failed', { err: err.message });
        res.status(500).json({ error: err?.message ?? 'Failed to create sound' });
    }
});

/** PATCH /:soundId — rename / recolor / change emoji / change volume. */
router.patch('/:soundId', async (req, res) => {
    try {
        const soundId = req.params.soundId;
        if (!SNOWFLAKE.test(String(soundId))) return res.status(400).json({ error: 'Invalid sound id.' });
        if (!(await mayTouch(req, res, soundId))) return;

        const patch = {};
        if (req.body?.name !== undefined) {
            if (typeof req.body.name !== 'string') return res.status(400).json({ error: 'name must be a string.' });
            patch.name = req.body.name.trim().slice(0, 32);
        }
        if (typeof req.body?.volume === 'number' && req.body.volume >= 0 && req.body.volume <= 1) patch.volume = req.body.volume;
        if (req.body?.emoji !== undefined) {
            if (req.body.emoji === null) { patch.emojiId = null; patch.emojiName = null; }
            else if (req.body.emoji?.id && SNOWFLAKE.test(String(req.body.emoji.id))) patch.emojiId = String(req.body.emoji.id);
            else if (req.body.emoji?.name) patch.emojiName = String(req.body.emoji.name);
        }
        if (!Object.keys(patch).length) return res.status(400).json({ error: 'Nothing to patch.' });
        if (req.body?.reason) patch.reason = String(req.body.reason).slice(0, 512);

        const edited = await req.guildObject.soundboardSounds.edit(soundId, patch);
        logger.info('[API soundboard PATCH] updated', { guildId: req.params.guildId, soundId, by: req.user?.id });
        res.json({ success: true, sound: serialiseSound(edited) });
    } catch (err) {
        if (err?.code === 10109) return res.status(404).json({ error: 'That sound no longer exists.' });
        if (err?.code === 50013) return res.status(403).json({ error: 'Discord refused — missing permission.' });
        logger.error('[API soundboard PATCH] failed', { err: err.message });
        res.status(500).json({ error: err?.message ?? 'Failed to update sound' });
    }
});

/** DELETE /:soundId — remove a sound. */
router.delete('/:soundId', async (req, res) => {
    try {
        const soundId = req.params.soundId;
        if (!SNOWFLAKE.test(String(soundId))) return res.status(400).json({ error: 'Invalid sound id.' });
        if (!(await mayTouch(req, res, soundId))) return;
        await req.guildObject.soundboardSounds.delete(soundId, req.body?.reason ? String(req.body.reason).slice(0, 512) : undefined);
        logger.info('[API soundboard DELETE] removed', { guildId: req.params.guildId, soundId, by: req.user?.id });
        res.json({ success: true });
    } catch (err) {
        if (err?.code === 10109) return res.status(404).json({ error: 'That sound no longer exists.' });
        if (err?.code === 50013) return res.status(403).json({ error: 'Discord refused — missing permission.' });
        logger.error('[API soundboard DELETE] failed', { err: err.message });
        res.status(500).json({ error: err?.message ?? 'Failed to delete sound' });
    }
});

export default router;
