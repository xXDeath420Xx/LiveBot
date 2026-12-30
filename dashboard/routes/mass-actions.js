/*
 * Mass actions page (views/partials/manage/mass.ejs): one role given to or taken from a list of members, or a list kicked or banned.
 *
 *   POST /manage/:guildId/mass-assign-role   roleId + userIds, or target_role_id: everybody with that role
 *   POST /manage/:guildId/mass-remove-role   roleId + userIds; no userIds: everybody who has the role
 *   POST /manage/:guildId/mass-kick          userIds (or role_id) + reason
 *   POST /manage/:guildId/mass-ban           the same + deleteMessageDays; ids of people who are not in the server are banned by id
 *
 * checkGuildAdmin proves Manage Server or a bot-manager role, no more, so every route also asks core/staff-rights.js what this
 * person may do in Discord. A kick or ban leaves out protected roles (Moderation page), the bot owner and the person asking, and
 * each one gets a case (core/infraction-cases.js), so it shows in the member's history. Bans go up to 200 at a time where the
 * bot has Manage Server (core/mass-moderation.js).
 *
 * The page posts with fetch and shows the JSON answer; a plain form post gets the same sentence on the redirect.
 */
import logger from '../../utils/logger.js';
import { logFeatureEvent, userLabel } from '../../core/feature-log.js';
import { actorIn, refuseAction, refuseRole } from '../../core/staff-rights.js';
import { protectedRoleFor } from '../../core/moderation-manager.js';
import { insertInfraction } from '../../core/infraction-cases.js';
import { banAbsentIds, banMany } from '../../core/mass-moderation.js';
import { everyone, holdersOf } from '../../core/all-members.js';
import { membersOf as findMembers } from '../../core/user-resolve.js';
import { isProtectedFromBanCommands } from '../../utils/owner-protection.js';

const defaults = { protectedRoleFor, insertInfraction };

const roleIdOf = (body) => String(body?.roleId || body?.role_id || '').trim();
/** Commas, spaces or new lines between the ids; the same split as the page's own count. Each id once. */
function userIdsOf(body) {
    const tokens = String(body?.userIds ?? body?.user_ids ?? '').split(/[\s,]+/).filter(Boolean);
    const valid = tokens.filter((t) => /^\d{17,20}$/.test(t));
    return { ids: [...new Set(valid)], invalid: tokens.length - valid.length };
}
// X-Audit-Log-Reason is ASCII-only: anything else makes Discord reject the whole request.
const auditText = (reason, fallback) => String(reason || '').replace(/[^\x20-\x7E]/g, '').trim().slice(0, 400) || fallback;

/** "2 members" */
const count = (n, one = 'member', many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** What was left out and why, as one sentence; nothing when nobody was. */
const skippedText = (rows) => {
    const parts = rows.filter(([n]) => n > 0).map(([n, why]) => `${n} ${why}`);
    return parts.length ? ` Left out: ${parts.join(', ')}.` : '';
};
/** Case numbers for the log: "12", "12 to 31", or the list when other cases came in between. */
export function caseList(numbers) {
    const n = numbers.filter(Boolean);
    if (n.length < 2) return n.length ? String(n[0]) : null;
    return n.at(-1) - n[0] === n.length - 1 ? `${n[0]} to ${n.at(-1)}` : n.join(', ').slice(0, 1000);
}

export function registerMassActionRoutes(app, { checkAuth, checkGuildAdmin, deps = {} }) {
    const d = { ...defaults, ...deps };

    const answer = (req, res, ok, text) => (req.xhr
        ? res.status(ok ? 200 : 400).json(ok ? { success: true, message: text } : { success: false, error: text })
        : res.redirect(`/manage/${req.params.guildId}?page=mass&${ok ? 'success' : 'error'}=${encodeURIComponent(text)}`));

    /** One route: the server, who is asking, and the same answer for a failure nobody foresaw. */
    const route = (path, run) => app.post(`/manage/:guildId/${path}`, checkAuth, checkGuildAdmin, async (req, res) => {
        const guild = req.guildObject;
        const no = (text) => answer(req, res, false, text);
        const yes = (text) => answer(req, res, true, text);
        try {
            return await run({ req, guild, actor: await actorIn(guild, req.user.id), no, yes });
        } catch (error) {
            logger.error(`[MassAction] ${path} failed in ${guild?.id}: ${error.message}`);
            return no('That did not work. Nothing more was changed. Try again in a moment.');
        }
    });

    async function membersOf(guild, ids) {
        const { members, complete } = await findMembers(guild, ids, { fetchMs: 20_000 });
        if (!complete) throw new Error('Discord did not say who is in the server');   // they would all look as if they had left
        return { members: ids.filter((id) => members.has(id)).map((id) => members.get(id)), notFound: ids.filter((id) => !members.has(id)) };
    }
    const everybodyWith = async (guild, roleId) => {
        const { members, complete } = await everyone(guild);
        if (!complete) throw new Error('Discord did not send the full member list');   // half of them would look like all
        return holdersOf(members, roleId);
    };

    // ── roles ────────────────────────────────────────────────────────────────

    /** Give (or take) one role. `pick` says who, `has` whether a member is already as asked. */
    async function changeRole({ req, guild, actor, no, yes }, { give, targets }) {
        const role = guild.roles.cache.get(roleIdOf(req.body));
        if (!role) return no(roleIdOf(req.body) ? 'That role no longer exists.' : 'Pick a role first.');
        const refused = refuseRole(actor, role, { give });
        if (refused) return no(refused);
        if (!role.editable) return no('The bot cannot change that role. Check that it has Manage Roles and that its own role is higher.');

        const { ids, invalid } = userIdsOf(req.body);
        const { members, notFound } = ids.length ? await membersOf(guild, ids) : { members: await targets(role), notFound: [] };
        let done = 0, failed = 0, already = 0;
        const reason = auditText(req.body.reason, `Mass ${give ? 'assign' : 'remove'} via dashboard`);
        for (const member of members) {
            if (member.roles.cache.has(role.id) === give) { already++; continue; }
            try { await (give ? member.roles.add(role, reason) : member.roles.remove(role, reason)); done++; }
            catch (err) { failed++; logger.warn(`[MassAction] ${give ? 'Assign' : 'Remove'} failed for ${member.id}: ${err.message}`); }
        }
        logger.info(`[MassAction] ${give ? 'Assigned' : 'Removed'} role ${role.id} for ${done} members in ${guild.id} by ${req.user.id} (already so: ${already}, failed: ${failed}, not in guild: ${notFound.length}, invalid ids: ${invalid})`);
        const rest = skippedText([[already, give ? 'already had it' : 'did not have it'], [notFound.length, 'not in the server'], [failed, 'refused by Discord'], [invalid, 'without a valid user ID']]);
        if (!done) return (already && !failed ? yes : no)(`Nobody was changed.${rest}`);
        return yes(`${give ? 'Gave' : 'Took'} "${role.name}" ${give ? 'to' : 'from'} ${count(done)}.${rest}`);
    }

    route('mass-assign-role', (ctx) => {
        const from = String(ctx.req.body.target_role_id || ctx.req.body.targetRoleId || '').trim();
        const { ids, invalid } = userIdsOf(ctx.req.body);
        // User ids, or the members of another role, are the only two ways to say who. Neither would mean every member in the
        // server, which nobody intends.
        if (!ids.length && !from) return ctx.no(invalid ? 'None of those is a user ID (17 to 20 digits).' : 'Enter at least one user ID.');
        return changeRole(ctx, { give: true, targets: () => everybodyWith(ctx.guild, from) });
    });

    route('mass-remove-role', (ctx) => {
        const { ids, invalid } = userIdsOf(ctx.req.body);
        if (invalid && !ids.length) return ctx.no('None of those is a user ID (17 to 20 digits).');
        return changeRole(ctx, { give: false, targets: (role) => everybodyWith(ctx.guild, role.id) });
    });

    // ── kick and ban ─────────────────────────────────────────────────────────

    /** `actAll` takes the members nobody protects, calls `record` for each one it removed and returns how many it could not. */
    async function removeMembers({ req, guild, actor, no, yes }, { action, type, done: past, possible, actAll, absent = null, extraFields = () => [] }) {
        const refused = refuseAction(actor, action);
        if (refused) return no(refused);
        const { ids, invalid } = userIdsOf(req.body);
        const roleId = roleIdOf(req.body);
        if (!ids.length && !roleId) return no(invalid ? 'None of those is a user ID (17 to 20 digits).' : 'Enter at least one user ID.');
        if (!ids.length && !guild.roles.cache.has(roleId)) return no('That role no longer exists.');
        const { members, notFound } = ids.length ? await membersOf(guild, ids) : { members: await everybodyWith(guild, roleId), notFound: [] };

        const reason = auditText(req.body.reason, `Mass ${action} via dashboard`);
        const caseReason = String(req.body.reason || '').trim().slice(0, 900) || reason;
        const cases = [];
        const record = async (userId) => {
            try {
                const { caseNumber } = await d.insertInfraction({ guildId: guild.id, userId, moderatorId: req.user.id, type, reason: caseReason });
                cases.push(caseNumber);
            } catch (err) { logger.error(`[MassAction] no case for ${userId} in ${guild.id}: ${err.message}`); }
        };
        const n = { done: 0, failed: 0, rank: 0, kept: 0, bot: 0 };
        const chosen = [];
        for (const member of members) {
            if (member.id === actor.id || refuseAction(actor, action, member)) n.rank++;
            else if (isProtectedFromBanCommands(member.id) || await d.protectedRoleFor(guild, member)) n.kept++;
            else if (!possible(member)) n.bot++;
            else chosen.push(member);
        }
        const failed = await actAll(chosen, reason, record);
        for (const { id, error } of failed) logger.warn(`[MassAction] ${action} failed for ${id}: ${error.message}`);
        n.failed = failed.length;
        n.done = chosen.length - failed.length;
        const gone = absent ? await absent(notFound, reason, record) : { banned: 0, failed: 0, skipped: 0 };
        n.done += gone.banned; n.failed += gone.failed; n.kept += gone.skipped;
        const missing = absent ? 0 : notFound.length;

        logger.info(`[MassAction] ${past} ${n.done} in ${guild.id} by ${req.user.id} (not in guild: ${notFound.length}, rank: ${n.rank}, protected: ${n.kept}, above the bot: ${n.bot}, failed: ${n.failed}, invalid ids: ${invalid})`);
        if (n.done) {
            void logFeatureEvent(() => (guild), () => (action === 'ban' ? 'moderation.ban' : 'moderation.kick'), () => ({
                title: action === 'ban' ? '🔨 Members Banned (Mass Action)' : '👢 Members Kicked (Mass Action)',
                fields: [[past, n.done], ['Cases', caseList(cases)], ['Left out: same rank or higher', n.rank || null], ['Left out: protected', n.kept || null],
                    ['Left out: above the bot', n.bot || null], ['Failed', n.failed || null], ['Not in server', missing || null], ...extraFields(gone),
                    ['Moderator', userLabel(req.user)], ['Where', 'Web dashboard'], ['Reason', caseReason, false]],
            }));
        }
        const rest = skippedText([[n.rank, 'with your rank or a higher one'], [n.kept, 'protected'], [n.bot, 'above the bot'],
            [missing, 'not in the server'], [n.failed, 'refused by Discord'], [invalid, 'without a valid user ID']]);
        return n.done ? yes(`${past} ${count(n.done)}.${rest}`) : no(`Nobody was ${past.toLowerCase()}.${rest}`);
    }

    route('mass-kick', (ctx) => removeMembers(ctx, {
        action: 'kick', type: 'Kick', done: 'Kicked',
        possible: (m) => m.kickable,
        actAll: async (chosen, reason, record) => {
            const failed = [];
            for (const m of chosen) {
                try { await m.kick(reason); } catch (error) { failed.push({ id: m.id, error }); continue; }
                await record(m.id);
            }
            return failed;
        },
    }));

    route('mass-ban', (ctx) => {
        const days = Math.min(7, Math.max(0, parseInt(ctx.req.body.deleteMessageDays, 10) || 0));
        return removeMembers(ctx, {
            action: 'ban', type: 'Ban', done: 'Banned',
            possible: (m) => m.bannable,
            actAll: async (chosen, reason, record) => (await banMany(ctx.guild, chosen, { reason, deleteMessageSeconds: days * 86400, onBanned: record })).failed,
            // People who already left are banned by id, as the page says.
            absent: (ids, reason, onBanned) => banAbsentIds(ctx.guild, ids, { reason, deleteMessageSeconds: days * 86400, onBanned }),
            extraFields: (gone) => [['Banned by ID (not in the server)', gone.banned || null], ['Messages deleted', days ? `${days} day(s)` : null]],
        });
    });
}

export default { registerMassActionRoutes, caseList };
