/**
 * Moderation on a member's page — `/api/guilds/:guildId/member-moderation/:userId` (Roles, Members; _member-moderation.ejs).
 *
 *   GET    [?all=1]      who it is, their newest 100 cases or all, and for each action why this person cannot do it (null: they can)
 *   POST   /:action      warn | timeout | end-timeout | kick | ban | unban | note
 *                        { reason, length: '2h' | 'permanent' | '' (the server's default), delete_seconds }
 *   PUT    /cases/:id    { reason }
 *   DELETE /cases/:id
 *
 * The page opens with Manage Server or a bot-manager role. Neither is the right to ban or a higher rank, so every request asks Discord
 * at that moment who is pressing and whom it is about. The actions are those of /warn, /timeout, /kick and /admin mod
 * (core/member-actions.js): the same checks, case, message to the member and logs. A case that was changed or removed is kept in Recent
 * changes with who did it, and can be put back there.
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import * as actions from '../../../../core/member-actions.js';
import { CASE_TYPE_LABEL, caseById, caseRef, casesOf } from '../../../../core/infraction-cases.js';
import { pageFromReferer, recordChange } from '../../../../core/dashboard-changes.js';
import { expandReason } from '../../../../core/moderation-aliases.js';
import { describeMinutes, getModerationSettings } from '../../../../core/moderation-manager.js';
import { TEMP_BAN_LIMITS, parseModerationDuration } from '../../../../core/timed-moderation-logic.js';
import { userBits } from '../../../../core/user-display.js';

const router = express.Router({ mergeParams: true });
const SNOWFLAKE = /^\d{17,20}$/;
const REASON_MAX = 900;   // as in the commands: it has to fit a field of the mod log
const TIMEOUT_LIMITS = { minMs: 60_000, maxMs: 28 * 86_400_000 };   // Discord's own maximum
const DELETE_MAX = 7 * 86_400;   // and Discord's for the messages that go with a ban

/** What each one does, and how it reads afterwards. `reason: false`: it may be left out. */
const ACTIONS = {
    warn: { done: 'Warned', run: (by, user, o) => actions.warn(by, user, o) },
    timeout: { done: 'Timed out', length: TIMEOUT_LIMITS, run: (by, user, o) => actions.timeout(by, user, { ...o, ms: o.length.ms }) },
    'end-timeout': { done: 'Ended the timeout of', reason: false, run: (by, user, o) => actions.endTimeout(by, user, o) },
    kick: { done: 'Kicked', run: (by, user, o) => actions.kick(by, user, o) },
    ban: { done: 'Banned', length: TEMP_BAN_LIMITS, run: (by, user, o) => actions.ban(by, user, { ...o, duration: o.length }) },
    unban: { done: 'Unbanned', reason: false, run: (by, user, o) => actions.unban(by, user.id, o) },
    note: { done: 'Added a note about', run: (by, user, o) => actions.note(by, user, o) },
};
const DM = {
    sent: 'They got a direct message about it.',
    off: 'They were not told, because that message is switched off on the Moderation page.',
    failed: 'The message to them did not arrive. They may have direct messages closed.',
};
const nameOf = (user, member) => member?.displayName ?? user.globalName ?? user.username;

/** The person pressing, the member and the user, all asked of Discord now; null after the request was answered. */
async function open(req, res) {
    const { userId } = req.params;
    const guild = req.guildObject;
    if (!SNOWFLAKE.test(userId)) { res.status(400).json({ error: 'That is not a user ID.' }); return null; }
    const [by, member] = await Promise.all([actions.fromDashboard(guild, req.user), actions.liveMember(guild, userId)]);
    const user = member?.user ?? await guild.client.users.fetch(userId).catch(() => null);
    if (!user) { res.status(404).json({ error: 'No Discord user has that ID.' }); return null; }
    return { guild, by, member, user };
}
/** One route: open() first, and the same answer for a failure nobody foresaw. */
const route = (run) => async (req, res) => {
    try {
        const at = await open(req, res);
        if (at) await run(req, res, at);
    } catch (error) {
        logger.error(`[API member-moderation] ${req.method} ${req.path} in ${req.guildObject?.id}: ${error.message}`, { stack: error.stack });
        if (!res.headersSent) res.status(503).json({ error: 'Discord or the database did not answer just now. Load the member again to see what was done.' });
    }
};

router.get('/:userId', route(async (req, res, { guild, by, member, user }) => {
    const bannedNow = member ? null : await guild.bans.fetch({ user: user.id, force: true }).then((b) => ({ reason: b.reason ?? null })).catch((err) => (err?.code === 10026 ? null : undefined));
    const until = member?.communicationDisabledUntilTimestamp > Date.now() ? member.communicationDisabledUntilTimestamp : null;
    const why = (action) => actions.whyNot(by, action, user, member);
    const can = member
        ? { warn: await why('warn'), timeout: await why('mute'), ...(until ? { 'end-timeout': await why('unmute') } : {}), kick: await why('kick'), ban: await why('ban'), note: await why('note') }
        : { ...(bannedNow === null ? { ban: await why('ban') } : { unban: await why('unban') }), note: await why('note') };
    const { rows, total } = await casesOf(guild.id, user.id, req.query.all ? { limit: Number.MAX_SAFE_INTEGER } : {});
    const settings = await getModerationSettings(guild.id);
    res.json({
        user: { id: user.id, name: nameOf(user, member), username: user.username, inServer: !!member, bot: !!user.bot },
        banned: bannedNow ?? null, timedOutUntil: until, can,
        defaults: { timeout: describeMinutes(settings.defaultMuteMinutes), ban: describeMinutes(settings.defaultBanMinutes) },
        told: { ...settings.dmOn, timeout: settings.dmOn.mute, 'end-timeout': settings.dmOn.unmute },
        logged: !!settings.modLogChannelId, total,
        cases: await Promise.all(rows.map(async (r) => ({
            id: r.id, ref: caseRef(r), type: r.type, label: CASE_TYPE_LABEL[r.type] ?? r.type, reason: r.reason, length: describeMinutes(r.duration_minutes) || null,
            at: r.created_at, moderator: userBits(guild, r.moderator_id), fixed: await actions.whyNotCase(by, r, member),
        }))),
    });
}));

/** The reason as typed, with a /modreason short form expanded; or what is wrong with it. */
async function reasonOf(req, { needed = true, what = 'reason' } = {}) {
    const reason = await expandReason(req.guildObject.id, String(req.body?.reason ?? '').trim());
    if (!reason) return needed ? { error: `Write a ${what} first.` } : { reason: null };
    return reason.length > REASON_MAX ? { error: `That is ${reason.length} characters. At most ${REASON_MAX} fit.` } : { reason };
}

/** '2h' -> { ms, minutes }, 'permanent', or null for the server's default length. */
async function lengthOf(guildId, action, limits, typed) {
    if (action === 'ban' && typed === 'permanent') return { length: 'permanent' };
    if (typed) {
        const length = parseModerationDuration(typed, limits);
        return length.ok ? { length } : { error: length.error.replace(/`/g, '') };
    }
    if (action === 'ban') return { length: null };   // the default ban length is looked up where the ban is made
    const { defaultMuteMinutes: minutes } = await getModerationSettings(guildId);
    return minutes ? { length: { ms: minutes * 60_000, minutes } } : { error: 'Choose how long.' };
}

/** The case each one writes, for those that would simply be done again: a kick or a ban finds nobody the second time. */
const WRITES = { warn: 'Warn', note: 'Note', timeout: 'Mute' };
const AGAIN_MS = 2 * 60_000;
/**
 * The same request once more: the answer to the first one got lost, and the button was pressed again. A warning counts for the escalation
 * rules and is told to the member, so once is enough. @returns the case it wrote the first time, or null
 */
async function doneAlready(guild, by, user, member, action, reason, length) {
    if (!WRITES[action] || (action === 'timeout' && !(member?.communicationDisabledUntilTimestamp > Date.now()))) return null;
    const { rows } = await casesOf(guild.id, user.id, { limit: 5 });
    return rows.find((c) => c.type === WRITES[action] && c.moderator_id === by.user.id && c.reason === reason && Date.now() - new Date(c.created_at).getTime() < AGAIN_MS
        && (action !== 'timeout' || Number(c.duration_minutes) === Math.floor(length.ms / 60_000))) ?? null;
}

router.post('/:userId/:action', route(async (req, res, { guild, by, member, user }) => {
    const { action } = req.params;
    const spec = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;
    if (!spec) return res.status(404).json({ error: 'There is no such action.' });
    const given = await reasonOf(req, { needed: spec.reason !== false, what: action === 'note' ? 'note' : 'reason' });
    const time = spec.length ? await lengthOf(guild.id, action, spec.length, String(req.body?.length ?? '').trim()) : {};
    if (given.error || time.error) return res.status(400).json({ error: given.error ?? time.error });

    const before = await doneAlready(guild, by, user, member, action, given.reason, time.length);
    if (before) {
        res.locals.changeLogged = true;   // the first one is in Recent changes
        return res.json({ success: true, message: `${spec.done} ${nameOf(user, member)} a moment ago already, with the same words (${caseRef(before)}). It was not done a second time.`, caseNumber: before.case_number ?? null });
    }

    const deleteSeconds = Math.min(DELETE_MAX, Math.max(0, Number.parseInt(req.body?.delete_seconds, 10) || 0));
    const out = await spec.run(by, user, { reason: given.reason, length: time.length, deleteSeconds, member });
    if (!out.ok) return res.status(400).json({ error: out.text });
    const name = nameOf(user, member);
    // A ban on somebody who was banned in the meantime only changes when that ban ends.
    const message = 'caseNumber' in out
        ? [`${spec.done} ${name}.`, out.caseNumber && `This is case ${out.caseNumber}.`, DM[out.dm]].filter(Boolean).join(' ')
        : `${name} was banned already. When that ban ends was changed.`;
    res.locals.changeSummary = `${spec.done} ${name} (${user.id})${out.caseNumber ? `, case ${out.caseNumber}` : ''}`;
    res.json({ success: true, message, caseNumber: out.caseNumber ?? null });
}));

// ── one case ─────────────────────────────────────────────────────────────────

/** A change to a case: load it, let `run` change it, and keep it as it was in the change history. */
const caseRoute = (method, run) => route(async (req, res, { guild, by, member, user }) => {
    const row = /^\d{1,10}$/.test(req.params.caseId) ? await caseById(guild.id, req.params.caseId) : null;
    if (!row || row.user_id !== user.id) return res.status(404).json({ error: 'That case is gone already. Load the member again.' });
    const out = await run(req, by, row, member);
    if (!out.ok) return res.status(400).json({ error: out.text });
    res.locals.changeLogged = true;
    if (out.summary) {
        await recordChange({
            guildId: guild.id, user: req.user, page: pageFromReferer(req.get('Referer'), guild.id), method, route: 'member-moderation/cases',
            summary: `${caseRef(row)} (${CASE_TYPE_LABEL[row.type] ?? row.type}) of ${nameOf(user, member)} ${out.summary}`,
            detail: { case: { row, ...(out.reason === undefined ? {} : { reason: out.reason }) } }, revertable: true,
        });
    }
    res.json({ success: true, message: out.text });
});
const quoted = (text) => (text ? `"${text.length > 200 ? `${text.slice(0, 197)}...` : text}"` : 'no reason');

router.put('/:userId/cases/:caseId', caseRoute('PUT', async (req, by, row, member) => {
    const { reason, error } = await reasonOf(req);
    if (error) return { ok: false, text: error };
    if (reason === row.reason) return { ok: true, text: 'The reason is the same as before.' };
    const out = await actions.editCase(by, row, { reason, member });
    return out.ok ? { ...out, reason, summary: `has another reason: ${quoted(row.reason)} → ${quoted(reason)}` } : out;
}));

router.delete('/:userId/cases/:caseId', caseRoute('DELETE', async (_req, by, row, member) => {
    const out = await actions.removeCase(by, row, { member });
    return out.ok ? { ...out, summary: `was removed. It said: ${quoted(row.reason)}` } : out;
}));

export default router;
