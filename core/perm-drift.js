/*
 * Permission-drift check, the live side (2026-11-22). Rules: core/perm-drift-logic.js.
 *
 * Once a day per server (and 15 minutes after a bot starts; and a few seconds after its settings change, or on the
 * banner's "Re-check now", core/perm-drift-recheck.js, which never notify), each bot checks the servers it serves: the features
 * turned on there against the bot's effective permissions:
 *   - its role position against the roles it must give or take (verification, autoroles, level and reaction roles,
 *     live role, muted / quarantine role, stat roles)
 *   - the channel overwrites on configured log, alert and feed channels (View Channel, Send Messages, Embed Links)
 *   - Ban / Kick / Timeout / Manage Messages / Manage Roles / View Audit Log for the moderation features
 *   - Pin Messages and Create Events, which Discord split off in February 2026 (dashboard only: the server took nothing away)
 * The result goes to guild_feature_config security_drift (core/security-guard-settings.js); the dashboard shows it as
 * a banner on the server overview. When something NEWLY breaks (a problem key not in the previous run), one notice
 * goes to the server log (system.permissionProblem). Server owners are DMed only when the server opted in
 * (security_guard.drift_dm_owner, off by default), and people who asked for it get it on their phone (core/web-push).
 *
 * Each source table is read on its own, so a table that does not exist (yet) only skips its checks.
 */
import { pushNeedsFixing } from './web-push/index.js';
import { agreementNeeds, loadAgreementState } from './settings-agreement.js';
import { PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { logFeatureEvent } from './feature-log.js';
import { findProblems, newProblems, idsIn, plainText, CHANNEL_PERMS, PROTECTION_PERMS } from './perm-drift-logic.js';
import { PAGE_NEEDS } from './page-needs.js';
import { getDriftState, saveDriftState, getGuardSettings } from './security-guard-settings.js';
import { mayCreate as mayCreateWebhook } from './webhook-registry.js';
import { normaliseNukeAction } from './anti-nuke-action.js';
import { channelTag } from './hidden-channels.js';
import { keptOutProblem } from './reward-roles.js';

const DAY_MS = 24 * 3600 * 1000;
const FIRST_RUN_MS = 15 * 60 * 1000;
const GAP_MS = 250;   // between servers, so a run never floods the database

async function rows(sql, params) {
    try {
        const [r] = await pool.execute(sql, params);
        return r;
    } catch (err) {
        if (err?.code !== 'ER_NO_SUCH_TABLE' && err?.code !== 'ER_BAD_FIELD_ERROR') logger.debug(`[PermDrift] query skipped: ${err.message}`);
        return [];
    }
}
const on = (v) => v === 1 || v === true || v === '1';

/** Everything the server's enabled features need from the bot. */
export async function collectNeeds(guildId, guild = null) {
    const g = [guildId];
    const needs = [];
    const ch = (id, feature, perms = CHANNEL_PERMS) => { if (id) needs.push({ kind: 'channel', id: String(id), feature, perms }); };
    const role = (id, feature) => { if (id) needs.push({ kind: 'role', id: String(id), feature }); };
    const perms = (feature, list) => needs.push({ kind: 'guild', feature, perms: list });
    const setup = (key, feature, text, fix, page = null) => needs.push({ kind: 'setup', key, feature, text, fix, page });
    // A role that keeps somebody out and has staff permissions is not given (core/reward-roles.js): said here before it is needed.
    const keepsOut = (id, what, feature, page) => {
        const problem = keptOutProblem(guild?.roles?.cache?.get(String(id ?? '')), what);
        if (problem) setup(`setup:${what}-role:powers`, feature, problem.text, problem.fix, page);
    };

    // Logging: the log channel, the evidence channel and per-category routes; attribution needs the audit log.
    const [log] = await rows('SELECT enabled, log_channel_id, evidence_channel_id FROM logging_config WHERE guild_id = ?', g);
    if (log && on(log.enabled ?? 1)) {
        ch(log.log_channel_id, 'Logging');
        ch(log.evidence_channel_id, 'Logging evidence', ['ViewChannel', 'SendMessages', 'EmbedLinks', 'AttachFiles']);
        if (log.log_channel_id) perms('Logging', ['ViewAuditLog']);
        const routes = await rows('SELECT DISTINCT channel_id FROM log_channel_routing WHERE guild_id = ? AND enabled = 1', g);
        for (const r of routes) ch(r.channel_id, 'Logging');
        // On, but nowhere to write (audit B-11: 5 servers logged nothing and nothing said so).
        if (!log.log_channel_id && !routes.some((r) => r.channel_id)) {
            setup('setup:logging:no-channel', 'Logging', 'Logging is turned on, but no log channel is set, so nothing is being logged.',
                'Pick a log channel on the Logging page (or turn logging off).', 'logging');
        }
    }

    // "Who pinged me?" (core/deleted-pings.js) cannot tell a moderator's delete from the author's without the audit log.
    const { getSettings: deletedPings } = await import('./deleted-pings.js');
    if ((await deletedPings(guildId).catch(() => null))?.enabled) perms('Deleted pings', ['ViewAuditLog']);

    // Anti-nuke: the response's permission, the audit log, its alert channel.
    const [nuke] = await rows('SELECT * FROM anti_nuke_config WHERE guild_id = ?', g);
    if (nuke && on(nuke.enabled)) {
        perms('Anti-nuke', PROTECTION_PERMS.antiNuke[normaliseNukeAction(nuke.action_on_trigger)]);
        ch(nuke.alert_channel_id, 'Anti-nuke alerts');
    }

    // Message threats / phishing: delete and act on members; its evidence and alert channels.
    const [ph] = await rows('SELECT enabled, threat_channel_id, alert_channel_id FROM phishing_config WHERE guild_id = ?', g);
    if (ph && on(ph.enabled)) {
        perms('Phishing protection', PROTECTION_PERMS.phishing);
        ch(ph.threat_channel_id, 'Message threats');
        ch(ph.alert_channel_id, 'Phishing alerts');
    }

    // The leaked-secret scanner is on unless the server turned it off.
    const guard = await getGuardSettings(guildId);
    if (guard.secret_scan) perms('Leaked-secret scanner', ['ManageMessages']);

    const [raid] = await rows('SELECT enabled, alert_channel_id FROM raid_detection_config WHERE guild_id = ?', g);
    if (raid && on(raid.enabled)) { perms('Raid protection', PROTECTION_PERMS.raid); ch(raid.alert_channel_id, 'Raid alerts'); }

    for (const [table, feature] of [['global_ban_config', 'Global bans'], ['adaptive_spam_config', 'Spam detection'], ['selfbot_detection_config', 'Self-bot detection']]) {
        const [r] = await rows(`SELECT enabled, alert_channel_id FROM ${table} WHERE guild_id = ?`, g);
        if (r && on(r.enabled)) ch(r.alert_channel_id, feature);
    }
    const [gb] = await rows('SELECT enabled FROM global_ban_config WHERE guild_id = ?', g);
    if (gb && on(gb.enabled)) perms('Global bans', ['BanMembers']);

    const [mod] = await rows('SELECT mod_log_channel_id, muted_role_id FROM moderation_config WHERE guild_id = ?', g);
    if (mod) { ch(mod.mod_log_channel_id, 'Moderation log'); role(mod.muted_role_id, 'Mute role'); keepsOut(mod.muted_role_id, 'mute', 'Mute role', 'moderation'); }

    const [tk] = await rows('SELECT log_channel_id FROM ticket_config WHERE guild_id = ?', g);
    if (tk) ch(tk.log_channel_id, 'Ticket log');

    // Roles the bot gives.
    const [vf] = await rows('SELECT enabled, verified_role_id, unverified_role_id FROM verify_config WHERE guild_id = ?', g);
    if (vf && on(vf.enabled)) { role(vf.verified_role_id, 'Verification'); role(vf.unverified_role_id, 'Verification'); }
    const [ar] = await rows('SELECT is_enabled, roles_to_assign, bot_roles FROM autoroles_config WHERE guild_id = ?', g);
    if (ar && on(ar.is_enabled)) for (const id of [...idsIn(ar.roles_to_assign), ...idsIn(ar.bot_roles)]) role(id, 'Autoroles');
    for (const r of await rows('SELECT DISTINCT role_id FROM level_role_rewards WHERE guild_id = ?', g)) role(r.role_id, 'Level rewards');
    for (const r of await rows(`SELECT DISTINCT m.role_id FROM reaction_role_mappings m JOIN reaction_role_panels p ON p.id = m.panel_id WHERE p.guild_id = ?`, g)) role(r.role_id, 'Reaction roles');
    const [q] = await rows('SELECT is_enabled, quarantine_role_id FROM quarantine_config WHERE guild_id = ?', g);
    if (q && on(q.is_enabled)) { role(q.quarantine_role_id, 'Quarantine'); keepsOut(q.quarantine_role_id, 'quarantine', 'Quarantine', 'quarantine'); }
    const [flags] = await rows('SELECT * FROM join_gate_config WHERE guild_id = ?', g);
    if (on(flags?.avatar_enabled)) keepsOut(flags.avatar_flag_role_id, 'avatars', 'Avatar protection', 'avatar-protection');
    if (on(flags?.name_filters_enabled)) keepsOut(flags.name_flag_role_id, 'names', 'Name filters', 'name-filters');
    if (on(flags?.spammer_enabled) && flags.spammer_action === 'flag') keepsOut(flags.spammer_role_id, 'spammers', 'Flagged spammers', 'security');
    for (const r of await rows('SELECT DISTINCT role_id FROM statrole_configs WHERE guild_id = ?', g)) role(r.role_id, 'Stat roles');
    for (const r of await rows('SELECT role_id FROM voice_roles WHERE guild_id = ?', g)) role(r.role_id, 'Voice channel roles');
    for (const r of await rows('SELECT DISTINCT r.role_id FROM destiny_clan_roles r JOIN destiny_settings s ON s.guild_id = r.guild_id AND s.enabled = 1 AND s.clan_roles_enabled = 1 WHERE r.guild_id = ?', g)) role(r.role_id, 'Destiny 2 clan roles');
    for (const r of await rows('SELECT DISTINCT live_role_id FROM subscriptions WHERE guild_id = ? AND live_role_id IS NOT NULL AND live_role_id <> \'\'', g)) role(r.live_role_id, 'Live role');

    // Feed channels.
    for (const r of await rows('SELECT DISTINCT announcement_channel_id AS c FROM subscriptions WHERE guild_id = ? AND (paused IS NULL OR paused = 0)', g)) ch(r.c, 'Stream announcements');
    // Streamers with no channel of their own in a server with no default announcement channel: their go-lives have
    // nowhere to go (Willow's Place, 2026-11-21). Team subscriptions use the team's channel, so they do not count.
    const [gd] = await rows('SELECT announcement_channel_id, use_webhook_persona FROM guilds WHERE guild_id = ?', g);
    // Posts in the streamer's name, or with the server's own bot picture, go through a webhook. Without the permission the bot
    // posts them under its own name (utils/announcer.js), unless the server switched webhooks off, which is a choice.
    if (await mayCreateWebhook(guildId)) {
        const [own] = await rows("SELECT 1 AS picture FROM guild_config WHERE guild_id = ? AND bot_avatar_url <> ''", g);
        for (const r of await rows('SELECT DISTINCT announcement_channel_id AS c, post_as_streamer AS p FROM subscriptions WHERE guild_id = ? AND (paused IS NULL OR paused = 0) AND team_subscription_id IS NULL', g)) {
            if (own || on(r.p ?? gd?.use_webhook_persona)) ch(r.c || gd?.announcement_channel_id, 'Stream announcements in the streamer\'s name', ['ManageWebhooks']);
        }
    }
    if (gd && !gd.announcement_channel_id) {
        const [nc] = await rows(`SELECT COUNT(*) AS n FROM subscriptions WHERE guild_id = ? AND (paused IS NULL OR paused = 0)
            AND (announcement_channel_id IS NULL OR announcement_channel_id = '') AND team_subscription_id IS NULL`, g);
        const n = Number(nc?.n || 0);
        if (n > 0) {
            setup('setup:streams:no-channel', 'Stream announcements',
                `${n} streamer${n === 1 ? ' has' : 's have'} no announcement channel and the server has no default one, so ${n === 1 ? 'its go-live is' : 'their go-lives are'} not posted.`,
                'Set a default announcement channel in the stream settings, or give each streamer a channel.', 'streamers');
        }
    }
    for (const [sql, feature] of [
        ['SELECT DISTINCT discord_channel_id AS c FROM youtube_feeds WHERE guild_id = ?', 'YouTube feed'],
        ['SELECT DISTINCT channel_id AS c FROM twitter_feeds WHERE guild_id = ?', 'Twitter/X feed'],
        ['SELECT DISTINCT channel_id AS c FROM reddit_feeds WHERE guild_id = ?', 'Reddit feed'],
        ['SELECT DISTINCT channel_id AS c FROM rss_feeds WHERE guild_id = ?', 'RSS feed'],
        ['SELECT DISTINCT channel_id AS c FROM bluesky_feeds WHERE guild_id = ?', 'Bluesky feed'],
        ['SELECT DISTINCT channel_id AS c FROM twitch_clip_feeds WHERE guild_id = ?', 'Twitch clips feed'],
        ['SELECT DISTINCT discord_channel_id AS c FROM free_games_subscriptions WHERE guild_id = ?', 'Free games feed'],
    ]) for (const r of await rows(sql, g)) ch(r.c, feature);

    const [boost] = await rows('SELECT boost_enabled, boost_channel_id, boost_role_id FROM welcome_settings WHERE guild_id = ?', g);
    if (boost && on(boost.boost_enabled)) { ch(boost.boost_channel_id, 'Boost thanks'); role(boost.boost_role_id, 'Boost thanks'); }

    const [bump] = await rows('SELECT enabled, channel_id FROM bump_reminders WHERE guild_id = ?', g);
    if (bump && on(bump.enabled)) ch(bump.channel_id, 'Bump reminder', ['ViewChannel', 'SendMessages']);

    for (const r of await rows("SELECT DISTINCT submit_channel_id AS c FROM ticket_forms WHERE guild_id = ? AND submit_channel_id <> ''", g)) ch(r.c, 'Form responses');

    for (const r of await rows('SELECT channel_id FROM channel_post_rules WHERE guild_id = ? AND enabled = 1 AND thread_enabled = 1', g)) ch(r.channel_id, 'Threads under posts', ['ViewChannel', 'CreatePublicThreads']);

    for (const r of await rows('SELECT DISTINCT channel_id FROM steam_game_nights WHERE guild_id = ? AND title IS NOT NULL AND closed_at IS NULL', g)) ch(r.channel_id, 'Event sign-ups');
    for (const r of await rows('SELECT DISTINCT channel_id FROM event_date_polls WHERE guild_id = ? AND closed_at IS NULL', g)) ch(r.channel_id, 'Date polls');
    // The song under the voice channel: only where somebody switched it on. Not chosen means on where the permission is there.
    const [music] = await rows('SELECT enabled, song_status FROM music_config WHERE guild_id = ?', g);
    if (music && on(music.enabled) && on(music.song_status)) needs.push({ kind: 'guild', feature: 'The song under the voice channel', perms: ['SetVoiceChannelStatus'], quiet: true, page: 'music' });

    const [recap] = await rows('SELECT enabled, channel_id FROM weekly_recap_config WHERE guild_id = ?', g);
    if (recap && on(recap.enabled)) ch(recap.channel_id, 'Weekly recap');

    // Question of the Day, confessions, starboards, birthdays, scheduled messages and event announcements.
    for (const page of Object.keys(PAGE_NEEDS)) needs.push(...await needsOfPage(page, guildId));

    // Split off by Discord on 23 February 2026, so a server that added the bot before that never granted it.
    if ((await rows('SELECT id FROM recurring_events WHERE guild_id = ? AND active = 1 LIMIT 1', g)).length) {
        needs.push({ kind: 'guild', feature: 'Repeating events', perms: ['CreateEvents'], quiet: true });
    }
    if ((await rows('SELECT id FROM twitch_schedule_sync_config WHERE guild_id = ? AND is_enabled = 1 AND discord_events = 1 LIMIT 1', g)).length) {
        needs.push({ kind: 'guild', feature: 'Discord events from a Twitch schedule', perms: ['CreateEvents'], quiet: true, page: 'twitch-schedules' });
    }

    // Settings that only work together (core/settings-agreement.js): on with nowhere to post, gates nobody can pass.
    try {
        needs.push(...agreementNeeds(await loadAgreementState(guildId, rows, guild)));
    } catch (err) {
        logger.debug(`[PermDrift] agreement checks skipped: ${err.message}`);
    }

    return needs;
}

/** What the feature of one page needs (core/page-needs.js): shown on the dashboard only. */
async function needsOfPage(page, guildId) {
    if (!Object.hasOwn(PAGE_NEEDS, page)) return [];
    try {
        return (await PAGE_NEEDS[page](guildId, rows)).map((n) => ({ ...n, quiet: true, page }));
    } catch (err) {
        logger.debug(`[PermDrift] ${page} skipped: ${err.message}`);
        return [];
    }
}

/** What is missing before the feature of this page works, as it is now, for the top of the page: [{ text, fix }]. */
export async function pageProblems(page, guild) {
    if (!guild?.members?.me) return [];
    const needs = (await needsOfPage(page, guild.id)).filter((n) => !n.said);
    return findProblems(needs, botState(guild)).map((p) => ({ text: plainText(p.text), fix: p.fix }));
}

/** The bot's side of the comparison, from discord.js caches (no API calls). */
export function botState(guild) {
    const me = guild.members.me;
    const has = (p) => !!me?.permissions?.has?.(PermissionFlagsBits[p]);
    return {
        has,
        channel: (id) => {
            const c = guild.channels.cache.get(id);
            if (!c) return null;
            const p = me ? c.permissionsFor?.(me) : null;
            // Threads inherit from their parent; Send Messages there is Send Messages in Threads.
            const inThread = typeof c.isThread === 'function' && c.isThread();
            return { tag: channelTag(c), has: (perm) => !!p?.has?.(PermissionFlagsBits[inThread && perm === 'SendMessages' ? 'SendMessagesInThreads' : perm]) };
        },
        role: (id) => {
            const r = guild.roles.cache.get(id);
            return r ? { name: r.name, position: r.position, managed: !!r.managed } : null;
        },
        botTop: me?.roles?.highest?.position ?? 0,
        botRoleName: me?.roles?.highest?.name ?? null,
    };
}

/**
 * Check one server, store the result, announce what newly broke. Returns the stored state.
 * notify: false (the re-checks after a settings change and the banner's "Re-check now", core/perm-drift-recheck.js)
 * only stores the state: nothing is posted in the server and nobody is DMed.
 * @param {import('discord.js').Guild} guild
 * @param {{ notify?: boolean }} [opts]
 * @param {object} [deps] for tests: replaces the database reads and writes and the server log
 */
export async function checkGuild(guild, { notify = true } = {}, deps = {}) {
    if (!guild?.members?.me) return null;
    const d = { collectNeeds, getDriftState, saveDriftState, getGuardSettings, logFeatureEvent, pushNeedsFixing, ...deps };
    const needs = await d.collectNeeds(guild.id, guild);
    const problems = findProblems(needs, botState(guild));
    const previous = await d.getDriftState(guild.id);
    // Setup problems (nothing configured where something must be) show on the dashboard banner only: they never post
    // in the server, and a server with logging on but no channel has nowhere to post anyway.
    const fresh = (previous ? newProblems(problems, previous.keys) : problems).filter((p) => !p.quiet);
    const state = {
        checkedAt: new Date().toISOString(), botId: guild.client.user?.id ?? null,
        problems: problems.slice(0, 50), keys: problems.map((p) => p.key), needs: needs.length,
    };
    await d.saveDriftState(guild.id, state);

    if (notify && fresh.length) {
        const list = fresh.slice(0, 10).map((p) => `• ${p.text}\n  ${p.fix}`).join('\n');
        logger.info(`[PermDrift] ${fresh.length} new permission problem(s) in ${guild.id}: ${fresh.map((p) => p.key).join(', ')}`, { category: 'permDrift', guildId: guild.id });
        void d.logFeatureEvent(() => guild, 'system.permissionProblem', () => ({
            title: '🔧 Bot Permissions Changed',
            description: `Something the bot needs stopped working:\n${list}${fresh.length > 10 ? `\n…and ${fresh.length - 10} more on the dashboard.` : ''}`.slice(0, 4000),
            fields: [['All problems', String(problems.length)], ['Checked', `<t:${Math.floor(Date.now() / 1000)}:R>`]],
        }));
        d.pushNeedsFixing(guild.id);
        const guard = await d.getGuardSettings(guild.id);
        if (guard.drift_dm_owner) {
            const owner = await guild.fetchOwner().catch(() => null);
            await owner?.send({ content: `The bot lost permissions it needs in **${guild.name}**:\n${list}`.slice(0, 1990), allowedMentions: { parse: [] } })
                .catch((err) => logger.debug(`[PermDrift] owner DM failed for ${guild.id}: ${err.message}`));
        }
    }
    return state;
}

/** One pass over every server this client serves. */
export async function runForClient(client) {
    let checked = 0;
    let withProblems = 0;
    for (const guild of client.guilds.cache.values()) {
        try {
            if (client.isDefaultBot && await shouldIgnoreGuild(guild.id)) continue;
            const state = await checkGuild(guild);
            if (state) { checked++; if (state.problems.length) withProblems++; }
        } catch (err) {
            logger.warn(`[PermDrift] check failed for ${guild.id}: ${err.message}`, { category: 'permDrift' });
        }
        await new Promise((r) => setTimeout(r, GAP_MS).unref?.());
    }
    logger.info(`[PermDrift] Daily check done for bot ${client.user?.id ?? '?'}: ${checked} server(s), ${withProblems} with problems`, { category: 'permDrift' });
    return { checked, withProblems };
}

/** Start the daily check for one bot client (index.js initializeManagers). Returns a stop function. */
export function startPermDrift(client) {
    if (process.env.CF_OFFLINE_MODE === '1') return () => {};
    let timer = null;
    let running = false;
    const run = async () => {
        if (running || !client.isReady?.()) return;
        running = true;
        try { await runForClient(client); } finally { running = false; }
    };
    const first = setTimeout(() => { run(); timer = setInterval(run, DAY_MS); timer.unref?.(); }, FIRST_RUN_MS);
    first.unref?.();
    return () => { clearTimeout(first); if (timer) clearInterval(timer); };
}

export default { collectNeeds, botState, checkGuild, runForClient, startPermDrift };
