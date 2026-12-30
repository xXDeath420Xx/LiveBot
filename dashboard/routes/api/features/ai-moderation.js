/**
 * AI moderation API — `/api/guilds/:guildId/ai-moderation/*` (core/ai-moderation.js).
 *
 * The dashboard's AI moderation page (views/partials/manage/ai-moderation.ejs): on / off, per-category actions,
 * cloud consent, network sharing, image reading, limits; the catches with the AI's reason and Confirm / This was
 * fine; the weekly precision / recall report; signal weights; model status; a "try a message" box.
 *
 * Also "Act on its own" (core/auto-escalation.js): the esc_multichannel_* / esc_signature_* / esc_auto_* columns of
 * phishing_config, and the raid-wave esc_wave_* columns (migration 492), saved through message-threats saveSettings
 * (validated by cleanSettingsPatch).
 *
 * Gated by `apiCheckGuildAdmin` at the parent router. Every write re-checks the LIVE member: configure access
 * (owner, Administrator, Manage Server or a bot-manager role); a verdict on a catch needs that or Manage Messages.
 */
import express from 'express';
import { PermissionFlagsBits } from 'discord.js';
import logger from '../../../../utils/logger.js';
import ai from '../../../../core/ai-moderation.js';
import { getSettings, saveSettings } from '../../../../core/message-threats.js';
import autoEsc from '../../../../core/auto-escalation.js';
import { AUTO_ACTIONS, AUTO_ACTION_LABEL, LIMITS as AUTO_LIMITS, T as AUTO_T, WAVE_GUARDS, WAVE_GUARD_LABEL, WAVE_LIMITS } from '../../../../core/auto-escalation-logic.js';
import { liveConfigAccess } from '../../../../core/protection-exempt.js';
import { rowName } from '../../../../core/hidden-channels.js';

const router = express.Router({ mergeParams: true });
const tries = new Map();   // guildId -> [ms] dry runs in the last minute

async function actorFor(req) {
    if (req.isSuperAdmin) return { canConfigure: true, canReview: true, superAdmin: true };
    const a = await liveConfigAccess(req.guildObject, req.user.id);
    const canReview = a.ok || !!a.member?.permissions?.has(PermissionFlagsBits.ManageMessages);
    return { canConfigure: a.ok, canReview, superAdmin: false };
}

const fail = (res, where, err) => {
    logger.error(`[API ai-moderation] ${where} failed: ${err.message}`);
    res.status(500).json({ error: `Could not ${where}. Try again in a moment.` });
};

function userBits(guild, id) {
    const member = guild.members.cache.get(id);
    const user = member?.user || guild.client.users.cache.get(id) || null;
    return { id, name: member?.displayName ?? user?.globalName ?? user?.username ?? null, inServer: !!member };
}

router.get('/', async (req, res) => {
    const guild = req.guildObject;
    try {
        const [actor, config, catches, report, signals, usage, threats] = await Promise.all([
            actorFor(req), ai.getConfig(guild.id), ai.listCatches(guild.id, { limit: 60, status: String(req.query.status || 'all') }).catch(() => []),
            ai.report(guild.id, 8).catch(() => ({ ai: [], older: [] })), ai.signalTable(guild.id).catch(() => []), ai.usage(guild.id),
            getSettings(guild.id).catch(() => ({ row: null, settings: null })),
        ]);
        const esc = threats.settings?.autoEsc;
        res.json({
            actor,
            config: {
                enabled: config.enabled, actions: config.actions, cloudSetting: config.cloudSetting, cloudAllowed: config.cloudAllowed,
                shareNetwork: config.shareNetwork, shareChosen: config.shareChosen, useNetwork: config.useNetwork, scanImages: config.scanImages, dailyCap: config.dailyCap,
                minConfidence: config.minConfidence, timeoutMinutes: config.timeoutMinutes,
            },
            migrated: config.migrated || !config.hasRow,
            categories: ai.CATEGORIES.map(id => ({ id, label: ai.CATEGORY_LABEL[id], max: ai.MAX_ACTION[id] })),
            actions: ai.ACTIONS.map(id => ({ id, label: ai.ACTION_LABEL[id] })),
            catches: catches.map(c => ({ ...c, user: userBits(guild, c.userId), channelName: rowName(guild.channels.cache.get(c.channelId)) })),
            report, signals, usage, providers: ai.providerStatus(),
            autoEnforce: esc ? {
                multichannel: esc.multichannel, signature: esc.signature, action: esc.action, windowSeconds: esc.windowSeconds,
                minChannels: esc.minChannels, timeoutMinutes: esc.timeoutMinutes, dailyCap: esc.dailyCap, usedToday: await autoEsc.usedToday(guild.id),
                breakerTripped: esc.breakerTripped, migrated: esc.migrated || !threats.row,
                actions: AUTO_ACTIONS.map(id => ({ id, label: AUTO_ACTION_LABEL[id] })), limits: AUTO_LIMITS,
                thresholds: { aiFlag: AUTO_T.AI_FLAG, cachedVerdict: AUTO_T.CACHED_VERDICT, priorGuild: AUTO_T.PRIOR_JACCARD_GUILD, priorNetwork: AUTO_T.PRIOR_JACCARD_NETWORK },
                wave: esc.wave ? {
                    enabled: esc.wave.enabled, minAccounts: esc.wave.minAccounts, windowSeconds: esc.wave.windowSeconds, joinHours: esc.wave.joinHours,
                    guard: esc.wave.guard, guardMinutes: esc.wave.guardMinutes, slowmodeSeconds: esc.wave.slowmodeSeconds,
                    migrated: esc.wave.migrated || !threats.row, limits: WAVE_LIMITS, guards: WAVE_GUARDS.map(id => ({ id, label: WAVE_GUARD_LABEL[id] })),
                } : null,
            } : null,
        });
    } catch (err) { fail(res, 'load AI moderation', err); }
});

router.post('/settings', async (req, res) => {
    const actor = await actorFor(req);
    if (!actor.canConfigure) return res.status(403).json({ error: 'You need Manage Server, Administrator or a bot-manager role in this server.' });
    const b = req.body || {};
    const patch = {};
    for (const k of ['enabled', 'actions', 'cloud', 'shareNetwork', 'useNetwork', 'scanImages', 'dailyCap', 'minConfidence', 'timeoutMinutes']) if (k in b) patch[k] = b[k];
    try {
        // "Act on its own" (core/auto-escalation.js): its own columns, validated by message-threats cleanSettingsPatch.
        if (b.autoEnforce && typeof b.autoEnforce === 'object') {
            const a = b.autoEnforce;
            const cols = {};
            if ('multichannel' in a) cols.esc_multichannel_enabled = !!a.multichannel;
            if ('signature' in a) cols.esc_signature_enabled = !!a.signature;
            if ('action' in a) cols.esc_auto_action = String(a.action);
            if ('windowSeconds' in a) cols.esc_auto_window_seconds = a.windowSeconds;
            if ('minChannels' in a) cols.esc_auto_min_channels = a.minChannels;
            if ('timeoutMinutes' in a) cols.esc_auto_timeout_minutes = a.timeoutMinutes;
            if ('dailyCap' in a) cols.esc_auto_daily_cap = a.dailyCap;
            if (a.wave && typeof a.wave === 'object') {
                const w = a.wave;
                if ('enabled' in w) cols.esc_wave_enabled = !!w.enabled;
                if ('minAccounts' in w) cols.esc_wave_min_accounts = w.minAccounts;
                if ('windowSeconds' in w) cols.esc_wave_window_seconds = w.windowSeconds;
                if ('joinHours' in w) cols.esc_wave_join_hours = w.joinHours;
                if ('guard' in w) cols.esc_wave_guard = String(w.guard);
                if ('guardMinutes' in w) cols.esc_wave_guard_minutes = w.guardMinutes;
                if ('slowmodeSeconds' in w) cols.esc_wave_slowmode_seconds = w.slowmodeSeconds;
            }
            const out = await saveSettings(req.guildObject, cols, req.user.id);
            if (!out.ok) return res.status(400).json({ error: out.error });
            if (!Object.keys(patch).length) return res.json(out);
        }
        const out = await ai.saveConfig(req.guildObject, patch, req.user.id);
        if (!out.ok) return res.status(400).json({ error: out.error });
        res.json(out);
    } catch (err) { fail(res, 'save AI moderation settings', err); }
});

router.post('/catches/:id/label', async (req, res) => {
    const actor = await actorFor(req);
    if (!actor.canReview) return res.status(403).json({ error: 'You need Manage Messages, Manage Server or a bot-manager role in this server.' });
    const id = Number(req.params.id);
    const label = String(req.body?.label || '');
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Bad catch id.' });
    try {
        const out = await ai.labelDetection(req.guildObject, id, label, { by: req.user.id, source: 'dashboard' });
        if (!out.ok) return res.status(400).json({ error: out.error });
        res.json(out);
    } catch (err) { fail(res, 'save that verdict', err); }
});

router.post('/try', async (req, res) => {
    const actor = await actorFor(req);
    if (!actor.canConfigure) return res.status(403).json({ error: 'You need Manage Server, Administrator or a bot-manager role in this server.' });
    const text = String(req.body?.text || '').slice(0, 1500);
    if (!text.trim()) return res.status(400).json({ error: 'Type a message to check.' });
    const now = Date.now();
    const recent = (tries.get(req.guildObject.id) || []).filter(t => now - t < 60_000);
    if (recent.length >= 10) return res.status(429).json({ error: 'Ten checks a minute at most. Try again shortly.' });
    recent.push(now); tries.set(req.guildObject.id, recent);
    try { res.json(await ai.dryRun(req.guildObject, text)); } catch (err) { fail(res, 'check that message', err); }
});

export default router;
