/*
 * "Pick your roles" reminder (migration 551). A server turns it on on the Welcome page with a number of days
 * (welcome_settings.role_reminder_days, 0 = off). Each member who joins while it is on gets a row in
 * welcome_role_reminders due that many days later (scheduleRoleReminder, from core/greeting-manager.js on join). When it
 * is due (jobs/role-reminder-scheduler.js, every 30 minutes) the member is DMed once, and only if they are still in
 * the server, have accepted the rules, and still hold no role they picked themselves: every role but @everyone,
 * Discord-managed roles (boosters, integrations) and the server's autoroles counts as picked.
 * Members who were already in the server when it was turned on are never reminded.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { renderTemplate } from './template-resolver.js';
import { nameTextMentions } from './embed-user-names.js';
import { getAutoroleConfig } from './autoroles.js';

export const REMINDER_DAY_CHOICES = Object.freeze([0, 1, 2, 3, 5, 7, 14]);
export const DEFAULT_ROLE_REMINDER = "Hi {user.display}! You joined {server} a little while ago but haven't picked any roles yet. Roles show what you're into and get you pinged for the things you care about. Head back to the server and pick a few whenever you like.";
const BATCH = 100;

/** Days as stored: one of REMINDER_DAY_CHOICES, else 0 (off). */
export function reminderDaysOf(value) {
    const n = Number(value);
    return REMINDER_DAY_CHOICES.includes(n) ? n : 0;
}

/**
 * Has this member picked a role of their own? `ignore` holds the role ids that do not count (the autoroles).
 * @param {{ id: string, roles: { cache: Map<string, { id: string, managed?: boolean }> }, guild: { id: string } }} member
 */
export function hasPickedRoles(member, ignore = new Set()) {
    for (const role of member.roles.cache.values()) {
        if (role.id === member.guild.id || role.managed || ignore.has(String(role.id))) continue;
        return true;
    }
    return false;
}

/** A join while the reminder is on: the member is due `days` later (a rejoin starts the wait again). Never throws. */
export async function scheduleRoleReminder(member, config, { db = pool } = {}) {
    const days = reminderDaysOf(config?.role_reminder_days);
    if (!days || member.user?.bot) return false;
    try {
        await db.execute(
            `INSERT INTO welcome_role_reminders (guild_id, user_id, due_at, status) VALUES (?, ?, NOW() + INTERVAL ? DAY, 'pending')
             ON DUPLICATE KEY UPDATE due_at = VALUES(due_at), status = 'pending', outcome = NULL, done_at = NULL`,
            [member.guild.id, member.id, days]
        );
        return true;
    } catch (err) {
        if (err?.code !== 'ER_NO_SUCH_TABLE') logger.warn('[RoleReminder] could not schedule', { guildId: member.guild.id, error: err?.message });
        return false;
    }
}

async function finish(db, row, status, outcome) {
    await db.execute('UPDATE welcome_role_reminders SET status = ?, outcome = ?, done_at = NOW() WHERE guild_id = ? AND user_id = ?',
        [status, outcome, row.guild_id, row.user_id]);
}

/**
 * Send the reminders that are due. Each row is claimed (pending -> sending) before anything is sent, so two runs never
 * DM anyone twice. deps: botManager (getClientForGuild), autoroles (guildId -> { roles, legacyRoleId }).
 * @returns {Promise<{ sent: number, skipped: number }>}
 */
export async function runRoleReminders({ db = pool, botManager = globalThis.botManager, autoroles = (g) => getAutoroleConfig(g), log = logger } = {}) {
    const out = { sent: 0, skipped: 0 };
    let rows;
    try {
        [rows] = await db.query(
            `SELECT r.guild_id, r.user_id, ws.role_reminder_days, ws.role_reminder_message
               FROM welcome_role_reminders r JOIN welcome_settings ws ON ws.guild_id = r.guild_id
              WHERE r.status = 'pending' AND r.due_at <= NOW() ORDER BY r.due_at LIMIT ${BATCH}`);
    } catch (err) {
        if (err?.code !== 'ER_NO_SUCH_TABLE' && err?.code !== 'ER_BAD_FIELD_ERROR') log.error('[RoleReminder] read failed', { error: err?.message });
        return out;
    }
    for (const row of rows) {
        const [claim] = await db.execute("UPDATE welcome_role_reminders SET status = 'sending' WHERE guild_id = ? AND user_id = ? AND status = 'pending'", [row.guild_id, row.user_id]);
        if (!claim?.affectedRows) continue;
        try {
            if (!reminderDaysOf(row.role_reminder_days)) { await finish(db, row, 'skipped', 'turned_off'); out.skipped++; continue; }
            const client = botManager?.getClientForGuild?.(row.guild_id);
            const guild = client?.guilds?.cache?.get(row.guild_id) || await client?.guilds?.fetch?.(row.guild_id).catch(() => null);
            if (!guild) { await finish(db, row, 'skipped', 'no_bot'); out.skipped++; continue; }
            const member = await guild.members.fetch(row.user_id).catch(() => null);
            if (!member) { await finish(db, row, 'skipped', 'left'); out.skipped++; continue; }
            if (member.pending) { await finish(db, row, 'skipped', 'rules_not_accepted'); out.skipped++; continue; }
            const cfg = await autoroles(row.guild_id).catch(() => null);
            const ignore = new Set([...(cfg?.roles || []), ...(cfg?.legacyRoleId ? [cfg.legacyRoleId] : [])].map(String));
            if (hasPickedRoles(member, ignore)) { await finish(db, row, 'skipped', 'has_roles'); out.skipped++; continue; }
            const text = renderTemplate(row.role_reminder_message || DEFAULT_ROLE_REMINDER, { member, guild, legacyUser: 'tag' }).slice(0, 2000).trim();
            if (!text) { await finish(db, row, 'skipped', 'empty'); out.skipped++; continue; }
            try {
                // Pings are suppressed, so name anyone mentioned: a bare <@id> can draw as @unknown-user.
                await member.send({ content: await nameTextMentions(text, guild), allowedMentions: { parse: [] } });
                await finish(db, row, 'sent', null);
                out.sent++;
            } catch (err) {
                await finish(db, row, 'skipped', err?.code === 50007 ? 'dms_closed' : 'send_failed');
                out.skipped++;
            }
        } catch (err) {
            log.warn('[RoleReminder] reminder failed', { guildId: row.guild_id, error: err?.message });
            await finish(db, row, 'skipped', 'error').catch(() => {});
            out.skipped++;
        }
    }
    if (out.sent || out.skipped) log.info(`[RoleReminder] ${out.sent} sent, ${out.skipped} skipped`);
    return out;
}
