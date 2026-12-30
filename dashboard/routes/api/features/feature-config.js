/**
 * Generic feature-configuration API.
 *
 * One router for every feature declared in core/feature-config-spec.js, rather than one router
 * per feature. Field names are validated against the spec before they reach SQL, and column
 * names in table-backed features come from the spec too — never from the request body.
 */

import express from 'express';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import pool from '../../../../utils/db.js';
import logger from '../../../../utils/logger.js';
import { FEATURE_SPECS, getSpec } from '../../../../core/feature-config-spec.js';
import { getConfig, readConfig, setConfig, isEnabledValue } from '../../../../core/feature-config.js';
import { getVoiceInfo, getVoiceOptions } from '../../../../utils/piper-tts.js';
import { invalidateTranslationConfig } from '../../../../core/translate/config.js';
import { coerceChecks } from '../../../../core/feature-config-checks.js';
import { heatSteps, heatStepsToStore, heatValuesToStore } from '../../../../core/automod-heat.js';
import { parseDays, normaliseTime, isValidTimeZone } from '../../../../core/qotd-schedule.js';
import { MOUNTS } from '../../../../core/command-mounts.js';
import { commandType, isSlashPath } from '../../../../core/command-registration.js';
import { customBotWatchNotice } from '../../../../core/activities/watch/guild-config.js';
import { optInAfterSave, offNotice } from '../../../../core/opt-in-features.js';
import { refuseNewRewards } from '../../../../core/reward-roles.js';
import { refuseSwitchOn } from '../../../../core/given-roles.js';
import { whatIsMissing } from '../../../../core/bot-permissions.js';
import { actorIn, mayWriteIn } from '../../../../core/staff-rights.js';
import { listFor, runList, doing } from '../../../../core/page-lists/index.js';
import { NO_BOT } from '../../../../core/page-lists/words.js';
import { recordChange, diffFields, settingsSummary, pageFromReferer } from '../../../../core/dashboard-changes.js';

const router = express.Router({ mergeParams: true });

/** GET /api/guilds/:guildId/feature-config — every feature's spec and current values. */
router.get('/', async (req, res) => {
    try {
        const { guildId } = req.params;
        const out = {};
        for (const key of Object.keys(FEATURE_SPECS)) {
            out[key] = {
                spec: publicSpec(key),
                config: forPage(key, await getConfig(key, guildId)),
            };
        }
        res.json({ success: true, features: out });
    } catch (error) {
        logger.error('[API FeatureConfig GET all] Error:', { error: error.message });
        res.status(500).json({ error: 'Failed to load feature configuration' });
    }
});

/** Notes about this server only, shown above the settings when the page opens and brought up to date after a save. */
async function noticesFor(req, feature, config) {
    const { guildId } = req.params;
    const out = [];
    // Cinema in a server run by a custom-branded bot: members open Watch Together through their own install.
    if (feature === 'cinema') out.push(customBotWatchNotice(req.app?.locals?.client, guildId));
    // Cannabis / Grow (opt-in): say plainly that nothing works until Enabled is switched on.
    out.push(offNotice(feature, config));
    if (feature === 'staff-contact') {
        const { notPostedNotice } = await import('../../../../core/staff-contact-panel.js');
        out.push(await notPostedNotice(guildId).catch(() => null));
    }
    return out.filter(Boolean);
}

/** GET /api/guilds/:guildId/feature-config/:feature */
router.get('/:feature', async (req, res) => {
    try {
        const { guildId, feature } = req.params;
        const spec = getSpec(feature);
        if (!spec) return res.status(404).json({ error: `Unknown feature "${feature}"` });

        const client = global.botManager?.getClientForGuild?.(guildId) || req.app?.locals?.client || null;
        const current = spec.storage ? await getConfig(feature, guildId) : {};   // a part of another page may be a list and nothing else
        const payload = {
            success: true,
            spec: { ...publicSpec(feature), commandInfo: describeCommands(getSpec(feature).commands || [], client) },
            config: forPage(feature, current),
        };
        const notices = await noticesFor(req, feature, current);
        if (notices.length) payload.spec.notices = notices;

        // Voice pickers: with the voices made from a real person that may be heard in this server, and a note when the
        // saved one may not (an ordinary voice speaks instead; core/voice-clone/personal-voices.js).
        const voiceField = spec.fields.find(f => f.type === 'voice');
        if (voiceField) {
            const { offeredVoiceGroups, savedVoiceNotice } = await import('../../../../core/voice-clone/personal-voices.js');
            const where = { place: voiceField.place, guild: client?.guilds?.cache?.get(guildId) || { id: guildId } };
            const saved = current?.[voiceField.key] ? String(current[voiceField.key]) : null;
            payload.spec.voices = await offeredVoiceGroups(where, saved);
            const notice = await savedVoiceNotice(saved, where);
            if (notice) payload.spec.notices = [...(payload.spec.notices || []), notice];
        }

        // Context menus have no setup command — the menus are defined in code, so the guild's
        // rows are created on demand here. Opening the page is exactly when the list needs to
        // exist, and doing it lazily means a newly added menu appears without a migration.
        if (feature === 'context-menus') {
            await ensureContextMenuRows(guildId).catch(err => {
                logger.warn(`[API FeatureConfig] Could not seed context menu rows: ${err.message}`);
            });
        }

        // Some features also own a list of rows (watchers, channels, reports) that the settings
        // form cannot express. Ship it alongside so the page renders in one round trip.
        if (spec.list) {
            const list = await listFor(spec.list.editor);
            const ctx = whoAndWhere(req);
            Object.assign(payload, await listNow(spec, list, ctx));
            if (list?.options) payload.spec.listEdit = withOptions(spec.list.edit, await list.options(ctx).catch(() => ({})));
        }
        if (spec.board) payload.boardRows = await loadList(spec.board, guildId);

        res.json(payload);
    } catch (error) {
        logger.error('[API FeatureConfig GET] Error:', { error: error.message, feature: req.params.feature });
        res.status(500).json({ error: 'Failed to load feature configuration' });
    }
});

/**
 * Save one feature's settings: validate `body` against the spec, write it, run the feature's after-save step and
 * record the change (core/dashboard-changes.js) with the exact before and after values of the fields that changed.
 * Shared by PUT /:feature and the page's Revert (dashboard/routes/api/features/changes.js).
 *   ctx.user      the signed-in user (req.user)
 *   ctx.page      the manage page the save came from
 *   ctx.raw       body holds stored values (a revert): written as they are, without the form coercion
 *   ctx.revertOf  the change row this save reverts
 * @returns {Promise<{ status: number, json: object, logged: boolean }>}
 */
export async function saveFeatureConfig(guildId, feature, body, ctx = {}) {
    const spec = getSpec(feature);
    if (!spec) return { status: 404, json: { error: `Unknown feature "${feature}"` }, logged: false };

    const patch = {};
    const rejected = [];
    let current = null;
    const input = body || {};

    // A role the feature hands to members (`gives`): one this person could give by hand (core/reward-roles.js), also when they put an
    // earlier value back. The saved one may stay.
    const guild = global.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId) || null;
    const refuseGiven = async (field, role) => {
        if (!field.gives || !role || !ctx.user?.id) return null;
        current ??= await getConfig(feature, guildId);
        return refuseNewRewards(guild, ctx.user.id, { role }, { role: current?.[field.key] });
    };
    // A channel the bot posts in for them (`posts`): one this person can write in, also when they put an earlier one back.
    const refusePlace = async (field, id) => {
        if (!field.posts || !id) return null;
        current ??= await getConfig(feature, guildId);
        if (String(current?.[field.key] ?? '') === String(id)) return null;
        if (!guild) return NO_BOT;
        const channel = guild.channels.cache.get(String(id));
        return channel ? refusePost(guild, await actorIn(guild, ctx.user?.id), channel) : `Invalid value for: ${field.label}`;
    };
    for (const field of spec.fields) {
        if (!(field.key in input)) continue;
        if (ctx.raw) {
            const no = await refuseGiven(field, input[field.key]) || await refusePlace(field, input[field.key]);
            if (no) return { status: 400, json: { error: no }, logged: false };
            patch[field.key] = input[field.key];
            continue;
        }
        let coerced = coerce(field, input[field.key]);
        // A voice that is no longer installed may still be re-saved unchanged (the page offers
        // it as "Current: ..."), so saving other settings never changes or blocks it.
        if (coerced === undefined && field.type === 'voice') {
            current ??= await getConfig(feature, guildId);
            if (String(current?.[field.key] ?? '') === String(input[field.key])) coerced = current[field.key];
        }
        if (coerced === undefined) { rejected.push(field.label); continue; }
        // An emptied number or choice goes back to its default: the page shows that for an empty value anyway, and many columns refuse NULL.
        if (coerced === null && field.default !== undefined && (field.type === 'number' || field.type === 'select')) coerced = field.default;
        // A voice made from a real person: only where that person allowed it. The one already saved may be re-saved.
        if (field.type === 'voice' && coerced) {
            const { mayVoiceSpeak, refusalText } = await import('../../../../core/voice-clone/personal-voices.js');
            const guild = global.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId) || { id: guildId };
            const may = await mayVoiceSpeak(coerced, { place: field.place, guild });
            if (!may.ok) {
                current ??= await getConfig(feature, guildId);
                if (String(current?.[field.key] ?? '') !== String(coerced)) return { status: 400, json: { error: refusalText(may.reason) }, logged: false };
            }
        }
        // Channel fields: each channel must be in this server and of the field's channelKind
        // (ChannelType), checked when the bot can see the server. A channel already saved may be
        // re-saved unchanged.
        if ((field.type === 'channel' || field.type === 'channels') && coerced !== null) {
            const guild = global.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId);
            if (guild) {
                current ??= await getConfig(feature, guildId);
                const saved = new Set(channelIdList(current?.[field.key]));
                const bad = channelIdList(coerced).find(id => !saved.has(id) && !channelFitsKind(guild.channels.cache.get(id), field.channelKind));
                if (bad) { rejected.push(field.label); continue; }
            }
        }
        const notTheirs = await refuseGiven(field, coerced) || await refusePlace(field, coerced);
        if (notTheirs) return { status: 400, json: { error: notTheirs }, logged: false };
        patch[field.key] = coerced;
    }

    if (rejected.length) {
        return { status: 400, json: { error: `Invalid value for: ${rejected.join(', ')}` }, logged: false };
    }
    if (!Object.keys(patch).length) {
        return { status: 400, json: { error: 'No recognised settings in request' }, logged: false };
    }

    // `required`: the feature cannot work without it (and its table refuses an empty one), so "saved" would be untrue.
    if (!ctx.raw) {
        const now = async (key) => (key in patch ? patch[key] : (current ??= await getConfig(feature, guildId))?.[key]);
        for (const field of spec.fields.filter((f) => f.required)) {
            let hidden = false;   // a field the page hides (hideIf) is not asked for
            for (const [k, v] of Object.entries(field.hideIf || {})) hidden ||= String(await now(k)) === String(v);
            if (hidden) continue;
            const v = await now(field.key);
            if (v === null || v === undefined || v === '' || v === '[]') return { status: 400, json: { error: `${field.type === 'text' ? 'Fill in' : 'Choose'} "${field.label}" first.` }, logged: false };
        }
    }

    const { value: before, failed: beforeUnread } = await readConfig(feature, guildId, { fresh: true });
    // Switching the feature on gives the roles it has stored again (core/given-roles.js).
    if ('enabled' in patch && ctx.user?.id) {
        const no = await refuseSwitchOn({ guild, guildId, userId: ctx.user.id }, feature, { on: [1, true, '1'].includes(patch.enabled), writes: { leader: patch.leaderboard_role_id } });
        if (no) return { status: 400, json: { error: no }, logged: false };
    }
    const config = await setConfig(feature, guildId, patch, ctx.user?.id || null);
    let extra = '';
    if (AFTER_SAVE[feature]) {
        extra = await AFTER_SAVE[feature](guildId, before, config).catch((err) => {
            logger.warn(`[API FeatureConfig] After-save step for ${feature} failed: ${err.message}`);
            return '';
        });
    }

    // Change history: only the fields whose value actually changed, so an unchanged re-save adds nothing. When either
    // side could not be read, the save is recorded without values and cannot be reverted (they would be the defaults).
    let logged = false;
    const { value: after, failed: afterUnread } = await readConfig(feature, guildId);
    const row = { guildId, user: ctx.user || null, page: ctx.page || null, method: ctx.revertOf ? 'REVERT' : 'PUT', route: `feature-config/${feature}`, revertOf: ctx.revertOf || null };
    if (beforeUnread || afterUnread) {
        await recordChange({ ...row, summary: `${spec.label} updated (the values could not be read, so this cannot be reverted)` });
        logged = true;
    } else {
        const diff = diffFields(Object.keys(patch), before, after, spec);
        if (Object.keys(diff.after).length) {
            const guild = global.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId) || null;
            const summary = (ctx.revertOf ? 'Reverted. ' : '') + (settingsSummary(spec, diff, guild) || `${spec.label} updated`);
            await recordChange({ ...row, summary, detail: { feature, before: diff.before, after: diff.after }, revertable: true });
            logged = true;
        }
    }
    return {
        status: 200,
        json: { success: true, message: extra ? `${spec.label} updated.${extra}` : `${spec.label} updated`, config: forPage(feature, config) },
        logged,
    };
}

/** PUT /api/guilds/:guildId/feature-config/:feature */
router.put('/:feature', async (req, res) => {
    try {
        const { guildId, feature } = req.params;
        const r = await saveFeatureConfig(guildId, feature, req.body, { user: req.user, page: pageFromReferer(req.get('Referer'), guildId) || feature });
        // The middleware's generic row would only repeat this one without the values.
        res.locals.changeLogged = true;
        if (r.status === 200) r.json.notices = await noticesFor(req, feature, r.json.config);
        res.status(r.status).json(r.json);
    } catch (error) {
        logger.error('[API FeatureConfig PUT] Error:', { error: error.message, feature: req.params.feature });
        res.status(500).json({ error: 'Failed to save settings' });
    }
});

/**
 * Work a save must trigger in the bot, by feature. Each returns text appended to the save message.
 *   (guildId, before, after) -> Promise<string>
 */
const AFTER_SAVE = {
    // Cannabis / Grow (opt-in): the per-server slash commands follow the switch (core/opt-in-features.js); the
    // registration runs in the main bot process, asked over the bot bridge.
    cannabis: (g, b, a) => optInAfterSave('cannabis', g, b, a),
    grow: (g, b, a) => optInAfterSave('grow', g, b, a),
    // Translation: getTranslationConfig caches for 60 s per process; drop it so the change applies at once.
    translation: async (guildId) => {
        invalidateTranslationConfig(guildId);
        return '';
    },
    // Word alerts: /words comes and goes with the switch (core/guild-shortcuts.js).
    'word-alerts': async (guildId, before, after) => {
        const on = (c) => c?.enabled === 1 || c?.enabled === true;
        if (on(before) === on(after)) return '';
        (await import('../../../../core/guild-shortcuts.js')).refreshSoon(guildId);
        return on(after) ? ' Members can use /words here in a few minutes.' : '';
    },
    // Weekly recap: switching it on or moving the day starts with the next slot, and the page says when that is.
    'weekly-recap': async (guildId, before, after) => {
        const on = (c) => c?.enabled === 1 || c?.enabled === true;
        if (!on(after)) return '';
        const { nextRecap, restartRecapSchedule } = await import('../../../../core/weekly-recap-manager.js');
        if (!on(before) || String(before?.day_of_week) !== String(after.day_of_week) || String(before?.hour) !== String(after.hour)) await restartRecapSchedule(guildId);
        return ` Next post: ${(await nextRecap(guildId, after)).text}.`;
    },
    // Question of the Day: a server that switches it on again has not missed the questions of the time it was off.
    qotd: async (guildId, before, after) => {
        const { qotdSwitchOn, restartSchedules } = await import('../../../../core/qotd-channels.js');
        if (qotdSwitchOn(before) || !qotdSwitchOn(after)) return '';
        await restartSchedules(guildId);
        return ' Each channel asks at its next time.';
    },
    // Event reminders: an event that runs already is not announced as "starting now".
    'event-reminders': async (guildId, before, after) => {
        await (await import('../../../../core/event-reminder-manager.js')).afterSettings(guildId, before, after);
        return '';
    },
    // Staff contact: "Contact panel channel" is where the bot posts (and keeps) the contact panel.
    'staff-contact': async (guildId, before, after) => {
        const prev = before?.contact_channel_id ? String(before.contact_channel_id) : null;
        const next = after?.contact_channel_id ? String(after.contact_channel_id) : null;
        const guild = global.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId);
        if (!guild) return next ? ' The bot is not available right now, so the contact panel will be posted the next time you save.' : '';
        const { syncStaffContactPanel, describePanelSync } = await import('../../../../core/staff-contact-panel.js');
        return describePanelSync(await syncStaffContactPanel(guild, { previousChannelId: prev !== next ? prev : null }));
    },
    // Requests to be announced: the message with the button follows the switch and its channel, and whoever saves has seen
    // who may answer.
    'stream-requests': async (guildId) => {
        const { approversSeen, syncPanel } = await import('../../../../core/stream-requests.js');
        const said = await syncPanel(guildId);
        await approversSeen(guildId);
        return said ? ` ${said}` : '';
    },
    // Monthly stream round-up: switching it on starts with the next post due, and the page says when that is.
    'stream-roundup': async (guildId, before) => {
        const { settingsOf, startRoundup } = await import('../../../../core/stream-roundup.js');
        const was = settingsOf(before);
        const said = await startRoundup(guildId, { switchedOn: !was.on || !was.channelId });
        return said ? ` ${said}` : '';
    },
    // Orientation: a new guide channel moves the guide message there; an empty one removes it.
    orientation: async (guildId, before, after) => {
        const prev = before?.channel_id ? String(before.channel_id) : null;
        const next = after?.channel_id ? String(after.channel_id) : null;
        if (prev === next) return '';
        const client = global.botManager?.getClientForGuild?.(guildId) || null;
        const { moveOrientationMessage, describeOrientationMove } = await import('../../../../core/orientation-manager.js');
        return describeOrientationMove(await moveOrientationMessage(client, guildId,
            { fromChannelId: prev, messageId: before?.message_id ? String(before.message_id) : null, toChannelId: next }));
    },
};

/** A channel / channels value (id, JSON array text or array) as a list of ids. */
function channelIdList(value) {
    if (value === null || value === undefined || value === '') return [];
    if (Array.isArray(value)) return value.map(String);
    const text = String(value);
    if (text.startsWith('[')) {
        try { const parsed = JSON.parse(text); return Array.isArray(parsed) ? parsed.map(String) : []; } catch { return []; }
    }
    return [text];
}

/**
 * Whether a channel suits a spec field's channelKind, by ChannelType (the same rule the page's pickers
 * use): 'text' = text or announcement, 'voice' = voice or stage, 'category' = category, none = any of those.
 */
function channelFitsKind(channel, kind) {
    if (!channel) return false;
    const text = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
    const voice = [ChannelType.GuildVoice, ChannelType.GuildStageVoice];
    if (kind === 'text') return text.includes(channel.type);
    if (kind === 'voice') return voice.includes(channel.type);
    if (kind === 'category') return channel.type === ChannelType.GuildCategory;
    return text.includes(channel.type) || voice.includes(channel.type);
}

// ── Lists (core/page-lists) ────────────────────────────────────────────────────────────────────

/** Who is asking about which server, as the lists take it. */
function whoAndWhere(req) {
    const { guildId } = req.params;
    const client = global.botManager?.getClientForGuild?.(guildId) || null;
    const guild = client?.guilds?.cache?.get(guildId) || null;
    const user = req.user ? { id: String(req.user.id), name: req.user.global_name || req.user.username || null } : null;
    return { guildId, guild, client: guild ? client : null, user };
}

/** A feature's list as it is now: { rows, addOff, start }, addOff being why nothing can be added right now, start what a new row begins with. A list that cannot be read is empty. */
async function listNow(spec, list, ctx) {
    if (!list?.rows) return { rows: await loadList(spec.list, ctx.guildId) };
    try {
        return { rows: await list.rows(ctx), addOff: await list.addOff?.(ctx) || null, start: await list.start?.(ctx) };
    } catch (err) {
        logger.warn(`[API FeatureConfig] Could not read the list ${spec.list.editor}: ${err.message}`);
        return { rows: [] };
    }
}

const withOptions = (fields, options = {}) => fields.map((f) => (options[f.key] ? { ...f, options: options[f.key] } : f));

/** The fields of a button's form: `only` names the form a field belongs to when it is not in both. */
function formOf(listSpec, op) {
    if (op === 'add' || op === 'edit') return listSpec.edit.filter((f) => !f.only || f.only === op);
    return (listSpec.actions || []).find((a) => a.key === op)?.fields || [];
}

/** showIf / hideIf, given how to read the other values; a list of values means any of them. isShown() in feature-config.ejs is the same rule. */
function isShown(field, value) {
    const is = ([key, want]) => [].concat(want).some((w) => String(value(key)) === String(w));
    return Object.entries(field.showIf || {}).every(is) && !Object.entries(field.hideIf || {}).some(is);
}

/** Why the bot does not post in that channel for this person, or null. */
async function refusePost(guild, actor, channel) {
    return whatIsMissing(guild, 'post', ['ViewChannel', 'SendMessages', 'EmbedLinks'], channel)
        || (await mayWriteIn(actor, channel) ? null : `You cannot write in #${channel.name} yourself, so the bot does not post there for you.`);
}

/** Why the bot does not ping these roles for this person, or null: they are for people who could ping them by hand. */
function refusePing(guild, actor, roleIds) {
    if (actor?.free || actor?.permissions?.has(PermissionFlagsBits.MentionEveryone)) return null;
    const role = roleIds.map((id) => guild.roles.cache.get(id)).find((r) => r && !r.mentionable);
    return role ? `You cannot ping @${role.name} yourself, so the bot does not do it for you. It takes the permission Mention @everyone, @here and All Roles.` : null;
}

/**
 * What somebody typed into the form of a row, checked: { values } or { error }. A field the form does not show is left out, `required` ones
 * have to be filled in, channels and roles are this server's. Where the bot will post (`posts`) and whom it will ping (`pings`) has to be
 * something this person can do in Discord too; what the row had before may stay.
 */
async function readForm(fields, body, { guild, userId, saved = {} }) {
    const sent = body && typeof body === 'object' ? body : {};
    const value = (key) => (key in sent ? sent[key] : saved[key]);
    let actor;
    const asking = async () => (actor === undefined ? (actor = await actorIn(guild, userId)) : actor);
    const values = {};
    for (const field of fields.filter((f) => isShown(f, value))) {
        const wrong = (more = '') => ({ error: `Invalid value for: ${field.label}${more}` });
        let v = field.key in sent ? coerce(field, sent[field.key]) : saved[field.key] ?? field.default ?? null;
        if (v === undefined) return wrong(field.type === 'number' && field.max !== undefined ? ` (${Number(field.min || 0).toLocaleString('en-US')} to ${Number(field.max).toLocaleString('en-US')})` : '');
        if (['roles', 'channels'].includes(field.type)) v = channelIdList(v);
        if (typeof v === 'string') v = v.trim();
        if (field.required && (v === null || v === '' || v.length === 0)) {
            return { error: `${['text', 'number', 'multiline', 'datetime'].includes(field.type) ? 'Fill in' : 'Choose'} "${field.label}" first.` };
        }
        const had = channelIdList(saved[field.key]);
        const fresh = /^(channel|role)s?$/.test(field.type) ? channelIdList(v).filter((id) => !had.includes(id)) : [];
        if (fresh.length) {
            if (!guild) return { error: NO_BOT };
            if (field.type.startsWith('role')) {
                if (fresh.some((id) => id === guild.id || !guild.roles.cache.has(id))) return wrong();
                const no = field.pings ? refusePing(guild, await asking(), fresh) : null;
                if (no) return { error: no };
            } else {
                if (fresh.some((id) => !channelFitsKind(guild.channels.cache.get(id), field.channelKind))) return wrong();
                const no = field.posts ? await refusePost(guild, await asking(), guild.channels.cache.get(fresh[0])) : null;
                if (no) return { error: no };
            }
        }
        values[field.key] = v === '' ? null : v;
    }
    return { values };
}

/** What the always open rows send: the fields that are in the body, checked one by one. */
function coerceRow(spec, body) {
    const patch = {};
    const rejected = [];
    for (const field of spec.list.edit) {
        if (!(field.key in (body || {}))) continue;
        const v = coerce(field, body[field.key]);
        if (v === undefined) { rejected.push(field.label); continue; }
        // The editors take arrays for role lists; coerce() returns the stored JSON text.
        patch[field.key] = field.type === 'roles' ? JSON.parse(v) : v;
    }
    return { patch, rejected };
}

/** A button of a list: read its form, do it (core/page-lists), and answer with the list as it is then. */
async function pressButton(req, res, op, rowId = null) {
    const { feature, guildId } = req.params;
    const spec = getSpec(feature);
    const list = await listFor(spec?.list?.editor);
    const refuse = (error, status = 400) => res.status(status).json({ error });
    if (!doing(list, op) || (op === 'add' && spec.list.canAdd === false)) return refuse(op === 'add' ? 'Rows cannot be added here' : 'This list cannot be edited here', 404);
    if (rowId !== null && !(list.rowId || /^\d{1,25}$/).test(rowId)) return refuse('Bad row id');
    const ctx = whoAndWhere(req);

    let values;
    if (list.rows) {
        const row = rowId === null ? null : (await list.rows(ctx)).find((r) => String(r.id) === rowId);
        if (rowId !== null && !row) return refuse('That is not on the list any more. Reload the page.', 404);
        if (row && !row.can.includes(op)) return refuse('That cannot be done now. Reload the page.');
        if (op === 'add') {
            if (spec.list.whenOn && !isEnabledValue((await getConfig(feature, guildId)).enabled)) return refuse(`${spec.label} is switched off in this server. Switch it on at the top of this page and save, then try again.`);
            const off = await list.addOff?.(ctx);
            if (off) return refuse(off);
        }
        const form = await readForm(withOptions(formOf(spec.list, op), await list.options?.(ctx)), req.body, { guild: ctx.guild, userId: ctx.user?.id, saved: row?.values });
        if (form.error) return refuse(form.error);
        values = form.values;
    } else if (op === 'add') {   // the rows are always open; a new one is a channel
        values = { id: String(req.body?.id || '') };
        if (!/^\d{15,25}$/.test(values.id)) return refuse('Pick a channel first');
    } else {
        const { patch, rejected } = coerceRow(spec, req.body);
        if (rejected.length) return refuse(`Invalid value for: ${rejected.join(', ')}`);
        if (!Object.keys(patch).length) return refuse('Nothing to change');
        values = patch;
    }

    const r = await runList(guildId, spec.list.editor, op, { id: rowId, values, user: ctx.user });
    if (!r.ok) return res.status(400).json({ error: r.error, ...(r.choices ? { choices: r.choices } : {}) });
    if (r.log) res.locals.changeSummary = r.log;   // the line under "Recent changes"
    const now = await listNow(spec, list, ctx);
    const key = list.rows ? 'id' : spec.list.key;
    return res.json({ success: true, message: r.say, ...now, row: now.rows.find((x) => String(x[key]) === (rowId ?? values.id)) || null });
}

const button = (op, failed) => async (req, res) => {
    try {
        await pressButton(req, res, op || req.params.action, req.params.rowId ?? null);
    } catch (error) {
        logger.error(`[API FeatureConfig list ${op || req.params.action}] Error:`, { error: error.message, feature: req.params.feature });
        res.status(500).json({ error: failed });
    }
};

/** /api/guilds/:guildId/feature-config/:feature/rows: Add, Edit (Save), Remove, and the list's own buttons (Start, Stop ...). */
router.post('/:feature/rows', button('add', 'Failed to add'));
router.put('/:feature/rows/:rowId', button('edit', 'Failed to save'));
router.delete('/:feature/rows/:rowId', button('remove', 'Failed to remove'));
router.post('/:feature/rows/:rowId/:action', button(null, 'That did not work. Try again in a moment.'));

/**
 * Coerce and validate one field. Returns `undefined` for a value that fails validation, which
 * the caller turns into a 400 — silently storing a clamped or empty value would leave the page
 * showing something the user did not choose.
 */
function coerce(field, raw) {
    switch (field.type) {
        case 'toggle':
            return raw ? 1 : 0;

        case 'number': {
            if (raw === '' || raw === null) return null;
            const n = Number(raw);
            if (!Number.isFinite(n)) return undefined;
            if (field.min !== undefined && n < field.min) return undefined;
            if (field.max !== undefined && n > field.max) return undefined;
            // `scale`: the page shows the stored value times scale (a 0.05 chance as 5 %); store it back.
            return field.scale ? Math.trunc(n) / field.scale : Math.trunc(n);
        }

        case 'select':
            if (raw === '' || raw === null) return null;
            return field.options?.some(o => o.value === raw) ? raw : undefined;

        case 'color': {
            if (!raw) return null;
            return /^#?[0-9a-f]{6}$/i.test(String(raw)) ? String(raw).replace(/^#?/, '#') : undefined;
        }

        case 'channel':
        case 'role': {
            if (!raw) return null;
            return /^\d{15,25}$/.test(String(raw)) ? String(raw) : undefined;
        }

        case 'channels':
        case 'roles': {
            const list = Array.isArray(raw)
                ? raw
                : String(raw || '').split(',').map(s => s.trim()).filter(Boolean);
            if (list.some(id => !/^\d{15,25}$/.test(String(id)))) return undefined;
            // Stored as JSON so it round-trips as an array regardless of backing store.
            return JSON.stringify(list.map(String));
        }

        case 'voice': {
            // A Piper voice with a model on disk, or a Kokoro voice while Kokoro is installed.
            if (raw === '' || raw === null || raw === undefined) return null;
            const id = String(raw);
            const info = /^[A-Za-z0-9_-]{1,64}$/.test(id) ? getVoiceInfo(id) : null;
            return info && info.installed !== false ? id : undefined;
        }

        case 'checks':
            return coerceChecks(field, raw);

        case 'numbers':
            return heatValuesToStore(raw);

        case 'steps':
            return heatStepsToStore(raw);

        case 'days': {
            // Weekdays as full lowercase names in week order, stored as a JSON array.
            const days = parseDays(raw);
            if (raw && (Array.isArray(raw) ? raw.length : String(raw).trim()) && !days.length) return undefined;
            return days.length ? JSON.stringify(days) : null;
        }

        case 'time':
            if (raw === '' || raw === null || raw === undefined) return null;
            return normaliseTime(raw)?.slice(0, 5) ?? undefined;

        case 'timezone':
            if (raw === '' || raw === null || raw === undefined) return null;
            return isValidTimeZone(String(raw)) ? String(raw) : undefined;

        case 'datetime': {
            // A moment: the page turns what was typed in the viewer's own clock into ISO text. In milliseconds from here on.
            if (raw === '' || raw === null || raw === undefined) return null;
            const at = Date.parse(String(raw));
            return Number.isFinite(at) ? at : undefined;
        }

        case 'text':
        case 'multiline':
        case 'message':
            // The same limits the page sets as maxlength. 'message' is text the bot posts, so
            // Discord's 2000-character message limit unless the spec gives a lower maxLength.
            // `list: true`: "rock, pop" is saved as ["rock","pop"] (the column holds a JSON array).
            if (field.list) return field.each === 'time' ? timesToJson(raw) : listToJson(raw);
            if (raw === null || raw === undefined) return null;
            return String(raw).slice(0, field.maxLength || (field.type === 'message' ? 2000 : field.type === 'multiline' ? 4000 : 500));

        default:
            return undefined;
    }
}

/**
 * A config as the page shows it: number fields with a `scale` multiplied into page units (a stored
 * 0.05 chance becomes 5 %). coerce() divides them back on save.
 */
/** A `list` field's value as stored: a JSON array of up to 50 trimmed, non-empty strings. */
export function listToJson(raw) {
    const parts = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
    return JSON.stringify([...new Set(parts.map((s) => String(s).trim().slice(0, 100)).filter(Boolean))].slice(0, 50));
}

/** A `list` field with `each: 'time'`: "9:30, 14:00" as ["09:30","14:00"], or undefined when one of them is not a time (the runtime would skip it without a word). */
export function timesToJson(raw) {
    const parts = (Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,;]+/)).map((s) => String(s).trim()).filter(Boolean);
    const times = parts.map((s) => normaliseTime(s)?.slice(0, 5));
    return times.includes(undefined) ? undefined : JSON.stringify([...new Set(times)].sort().slice(0, 50));
}

/** A stored `list` value (JSON array text, an array, or older plain text) as the page shows it: "a, b". */
export function listForPage(v) {
    if (v === null || v === undefined || v === '') return '';
    if (Array.isArray(v)) return v.join(', ');
    try { const a = JSON.parse(String(v)); if (Array.isArray(a)) return a.join(', '); } catch {}
    return String(v);
}

export function forPage(key, config) {
    const spec = FEATURE_SPECS[key];
    if (!spec || !config) return config;
    let out = config;
    for (const f of spec.fields) {
        if (f.list && f.key in config) {
            if (out === config) out = { ...config };
            out[f.key] = listForPage(config[f.key]);
            continue;
        }
        if (f.type === 'steps' && f.key in config) {
            if (out === config) out = { ...config };
            out[f.key] = heatSteps(config[f.key]).reverse();   // both stored forms as one list, the lowest heat first
            continue;
        }
        if (f.type !== 'number' || !f.scale || config[f.key] === null || config[f.key] === undefined || config[f.key] === '') continue;
        const n = Number(config[f.key]);
        if (!Number.isFinite(n)) continue;
        if (out === config) out = { ...config };
        out[f.key] = Math.round(n * f.scale * 1000) / 1000;
    }
    return out;
}

/** The spec minus anything the browser has no business knowing (table and column names). */
function publicSpec(key) {
    const s = getSpec(key);
    return {
        key,
        label: s.label,
        icon: s.icon,
        iconPack: s.iconPack || 'fas',
        colour: s.colour,
        blurb: s.blurb,
        commands: s.commands || [],
        category: s.category || null,
        note: s.note || null,
        noteLink: s.noteLink || null,   // { href, text }: a page of this site, after the note
        // Off until switched on in the dashboard (cannabis, grow); a failed read counts as off.
        optIn: s.optIn === true,
        // Present only when nothing in the runtime reads this feature's table. The page turns
        // it into a banner rather than silently offering controls that do nothing.
        unwired: s.unwired || null,
        fields: s.fields.map(f => ({ ...f, wired: f.wired !== false })),
        // Optional section order and descriptions; fields name their section with `group`.
        groups: Array.isArray(s.groups) ? s.groups : null,
        // The voice picker's options (Piper groups first, then Kokoro), only for specs that have one.
        voices: s.fields.some(f => f.type === 'voice') ? getVoiceOptions() : undefined,
        hasList: !!s.list,
        listTitle: s.list?.title || null,
        listEmpty: s.list?.empty || null,
        listLabels: s.list?.labels || null,
        // Per-column display: 'number', 'date' or a { value: label } map (otherwise a bare 1/0 shows as Yes/No).
        listFormat: s.list?.format || null,
        // Rows that are edited here (core/page-lists). Always open: field keys double as the row's column names.
        listKey: s.list?.editor ? s.list.key : null,
        listEdit: s.list?.editor ? s.list.edit : null,
        listAddLabel: s.list?.editor && s.list.canAdd !== false ? (s.list.addLabel || 'Add') : null,
        // How the editable rows are worded: ['channel', 'channels'], the Save button, and the line under each name.
        listNoun: s.list?.editor ? (s.list.noun || ['channel', 'channels']) : null,
        listSaveLabel: s.list?.editor ? (s.list.saveLabel || 'Save channel') : null,
        listMeta: s.list?.editor ? (s.list.meta || null) : null,
        // Folded: every row is a name, what to know about it and its buttons; a form opens for Edit and Add.
        listFolded: s.list?.folded ? { desc: s.list.desc || null, actions: s.list.actions || [], remove: s.list.remove || null, addSave: s.list.addSave || null, empty: s.list.empty || null } : null,
        listFirst: s.list?.first === true,   // before the settings: the list is what the page is for
        // A second list that is only read, under the first (the hunters of all time under the hunt).
        board: s.board ? { title: s.board.title, labels: s.board.labels, format: s.board.format || null } : null,
    };
}

/**
 * The spec's command paths ('/voice reader enable', '/fun owoify') with the description the bot
 * registers for them and the key their settings are saved under on the Commands page ('voice:reader',
 * 'owoify'): command-restrictions keys a subcommand group or a plain subcommand as 'command:name',
 * and a command moved under another (core/command-mounts.js) by its own name. A path the bot does
 * not have keeps a null key and description, so the page still lists it.
 */
function describeCommands(paths, client) {
    const commands = client?.commands;
    return paths.map((path) => {
        const words = String(path).trim().replace(/^\//, '').split(/\s+/).filter(Boolean);
        const out = { path: String(path), description: null, key: null };
        if (!words.length || !commands?.get) return out;
        let base = words[0];
        let rest = words.slice(1);
        if (words.length >= 2) {
            const moved = Object.entries(MOUNTS).find(([child, m]) => !m.drop && m.parent === words[0] && (m.as ?? child) === words[1]);
            if (moved) { base = moved[0]; rest = words.slice(2); }
        }
        const cmd = commands.get(base);
        if (!cmd) return out;
        let json = null;
        try { json = cmd.data?.toJSON?.() || null; } catch { json = null; }
        out.key = base;
        out.description = json?.description || null;
        // Not in Discord's menu (core/command-registration.js): it only works typed as a message.
        if (rest.length ? !isSlashPath(base, rest.join(' '), cmd) : commandType(base, cmd, json) === 'text') out.typed = true;
        if (rest.length) {
            const opt = (json?.options || []).find((o) => o.name === rest[0] && (o.type === 1 || o.type === 2));
            if (!opt) return out;
            out.key = `${base}:${rest[0]}`;
            out.description = opt.description || out.description;
            if (rest[1] && opt.type === 2) {
                const sub = (opt.options || []).find((o) => o.name === rest[1] && o.type === 1);
                if (sub?.description) out.description = sub.description;
            }
        }
        return out;
    });
}

/**
 * Seed context_menu_config from the context-menu commands that actually exist on disk, so the
 * page lists the real set rather than whatever a guild happened to have rows for.
 */
async function ensureContextMenuRows(guildId) {
    const { readdirSync, existsSync } = await import('node:fs');
    const { join, dirname } = await import('node:path');
    const { fileURLToPath } = await import('node:url');

    const dir = join(dirname(fileURLToPath(import.meta.url)), '../../../../commands/context');
    if (!existsSync(dir)) return;

    const menus = [];
    for (const file of readdirSync(dir).filter(f => f.endsWith('.js'))) {
        try {
            const mod = await import(`file://${join(dir, file)}`);
            const json = mod.default?.data?.toJSON?.();
            if (!json?.name) continue;
            // ApplicationCommandType: 2 = User, 3 = Message.
            menus.push({ name: json.name, type: json.type === 2 ? 'user' : 'message' });
        } catch { /* a broken menu file should not break the page */ }
    }

    const { ensureRows } = await import('../../../../core/context-menu-config.js');
    await ensureRows(guildId, menus);
}

async function loadList(listSpec, guildId) {
    try {
        const names = listSpec.editor
            ? [...new Set([listSpec.key, ...listSpec.columns, ...listSpec.edit.map(f => f.key)])]
            : listSpec.columns;
        const cols = names.map(c => `\`${c}\``).join(', ');
        const [rows] = await pool.execute(
            `SELECT ${cols} FROM \`${listSpec.table}\` WHERE guild_id = ? ORDER BY 1 DESC LIMIT 100`,
            [guildId]
        );
        return rows;
    } catch (err) {
        // A missing table is not fatal — the settings form is still useful without the list.
        logger.warn(`[API FeatureConfig] Could not load list from ${listSpec.table}: ${err.message}`);
        return [];
    }
}

export default router;
