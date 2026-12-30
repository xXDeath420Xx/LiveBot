/**
 * Stay in voice API — `/api/guilds/:guildId/voice-stay` (2026-12-29). core/voice-stay.js does the work.
 *
 * The parent router applied apiCheckGuildAdmin + botContext, so `req.botClient` is the bot serving this server.
 *
 *   GET  /   the stay choice, automatic captions, the voice and text channels, and the reader / captions /
 *            translation switches this page shows (their own settings stay on their pages, saved through
 *            the generic /feature-config API)
 *   PUT  /   { mode: 'off'|'last'|'channel', channelId?, autoCaptions? }
 */
import express from 'express';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import logger from '../../../../utils/logger.js';
import { getConfig } from '../../../../core/feature-config.js';
import { getStay, setStay, describeStay, applyStayNow, getSettings, saveSettings, MODES } from '../../../../core/voice-stay.js';
import { channelTag, rowName } from '../../../../core/hidden-channels.js';
import { pickerChannels } from '../../../services/channel-picker.js';

const router = express.Router({ mergeParams: true });
const VOICE = new Set([ChannelType.GuildVoice, ChannelType.GuildStageVoice]);
const TEXT = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice]);
const truthy = v => v === 1 || v === true || v === '1';

function idList(v) {
    if (!v) return [];
    if (Array.isArray(v)) return v.map(String);
    try { const p = JSON.parse(v); return Array.isArray(p) ? p.map(String) : []; } catch { return String(v).split(',').map(s => s.trim()).filter(Boolean); }
}

async function channelsOf(guild) {
    const me = guild.members.me;
    const all = await pickerChannels(guild, c => VOICE.has(c.type) || TEXT.has(c.type));
    const parentName = (c) => rowName(c.parentId ? guild.channels.cache.get(c.parentId) : null);
    const can = (c, ...flags) => { const p = me ? c.permissionsFor(me) : null; return !!p && flags.every(f => p.has(f)); };
    return {
        voiceChannels: all.filter(c => VOICE.has(c.type)).map(c => ({
            id: c.id, name: c.name, parent: parentName(c), stage: c.type === ChannelType.GuildStageVoice,
            canJoin: can(c, PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect),
        })),
        textChannels: all.filter(c => TEXT.has(c.type)).map(c => ({ id: c.id, name: c.name, parent: parentName(c), voice: c.type === ChannelType.GuildVoice })),
    };
}

router.get('/', async (req, res) => {
    try {
        const { guildId } = req.params;
        const guild = req.botClient?.guilds?.cache?.get(guildId);
        if (!guild) return res.status(503).json({ error: 'The bot is not connected to this server right now.' });
        const [stay, settings, reader, transcription, translation] = await Promise.all([
            getStay(guildId), getSettings(guildId, { fresh: true }),
            getConfig('voice-reader', guildId), getConfig('voice-transcription', guildId), getConfig('translation', guildId),
        ]);
        res.json({
            success: true,
            stay: { ...stay, summary: describeStay(stay).replace(/<#\d+>/, 'that channel') },
            settings,
            ...await channelsOf(guild),
            reader: {
                enabled: truthy(reader?.enabled),
                textChannels: idList(reader?.text_channels),
                voiceChannelId: reader?.voice_channel_id ? String(reader.voice_channel_id) : null,
                requireInVoice: reader?.require_in_voice === undefined ? true : truthy(reader.require_in_voice),
            },
            transcription: {
                enabled: transcription?.enabled === undefined ? true : truthy(transcription.enabled),
                captionChannelId: transcription?.caption_channel_id ? String(transcription.caption_channel_id) : null,
                liveCaptions: transcription?.live_captions === undefined ? true : truthy(transcription.live_captions),
            },
            translation: {
                enabled: truthy(translation?.enabled),
                voiceCaptions: truthy(translation?.voice_captions),
                languages: idList(translation?.languages).length,
            },
        });
    } catch (error) {
        logger.error('[API VoiceStay GET] Error:', { error: error.message });
        res.status(500).json({ error: 'Failed to load the stay in voice settings' });
    }
});

router.put('/', async (req, res) => {
    try {
        const { guildId } = req.params;
        const guild = req.botClient?.guilds?.cache?.get(guildId);
        if (!guild) return res.status(503).json({ error: 'The bot is not connected to this server right now.' });
        const body = req.body || {};
        const messages = [];
        let stay = null;

        if (body.mode !== undefined) {
            if (!MODES.includes(body.mode)) return res.status(400).json({ error: 'Pick off, wherever it was last used, or a channel.' });
            let channelId = null;
            if (body.mode === 'channel') {
                const ch = guild.channels.cache.get(String(body.channelId || ''));
                if (!ch || !VOICE.has(ch.type)) return res.status(400).json({ error: 'Pick a voice channel in this server.' });
                channelId = ch.id;
            }
            stay = await setStay(guildId, body.mode, channelId);
            const now = await applyStayNow(guildId, stay, { client: req.botClient });
            const where = stay.mode === 'channel' ? describeStay(stay).replace(`<#${channelId}>`, channelTag(guild.channels.cache.get(channelId), 'that channel')) : describeStay(stay);
            messages.push(`Saved: the bot ${where}.${now || (stay.mode === 'channel' ? ' It joins within two minutes.' : '')}`);
            logger.info(`[VoiceStay] ${guildId} set to ${stay.mode}${channelId ? ` ${channelId}` : ''} on the dashboard by ${req.user?.id || '?'}`);
        }
        let settings = null;
        if (body.autoCaptions !== undefined) {
            settings = await saveSettings(guildId, { autoCaptions: body.autoCaptions === true }, req.user?.id || null);
            messages.push(settings.autoCaptions ? 'Live captions now start when someone joins the stay channel.' : 'Live captions no longer start by themselves.');
        }
        if (!messages.length) return res.status(400).json({ error: 'Nothing to save.' });
        res.json({ success: true, message: messages.join(' '), stay: stay ?? await getStay(guildId), settings: settings ?? await getSettings(guildId, { fresh: true }) });
    } catch (error) {
        logger.error('[API VoiceStay PUT] Error:', { error: error.message });
        res.status(500).json({ error: error.message?.startsWith('Pick') ? error.message : 'Failed to save' });
    }
});

export default router;
