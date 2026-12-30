/*
 * Erasing the messages of former members: for /utilities erase, for the Moderation page, and for servers that erase on their own when
 * somebody leaves. core/member-purge.js reads and deletes; these are the jobs around it, one at a time in a server.
 *
 *   countErase   reads every channel and notes what would go: of whom, in which channels, and what stays. Deletes nothing.
 *   eraseCounted deletes what a finished count showed and nothing else: its people (whoever is back in the server by now stays), its
 *                channels, and messages up to the moment it was started. When the settings changed since, it has to be counted again.
 *   eraseNow     finds and deletes in one go: what the command does when somebody types the name of the server.
 *   resumeErase  goes on where a restart, or no answer from Discord, stopped it.   stopErase  what is deleted stays deleted, nothing further is touched.
 *
 *   eraseLater   somebody left, was kicked or was banned (events/guildMemberRemove.js, guildBanAdd.js). Where a server has chosen that, they
 *                go on a waiting list, and once the waiting time is over, unless they came back, everybody who is due is erased in one job:
 *                reading a whole server takes minutes, however many people it is about.
 *   takeUp       a bot has started (index.js): its waiting lists wait on and its automatic jobs go on. A job somebody had started is marked
 *                as interrupted; going on with it is up to them. An automatic job that Discord did not answer is tried again in ten minutes.
 *
 * The first five ask Discord for the right first (Administrator) and answer { ok: true, … } or { ok: false, text }. They run in the process
 * that holds the session of the server's bot, because a job takes minutes; the dashboard gets there with askOwner
 * (core/bot-bridge/owner.js) and reads the rest from the database.
 *
 * member_purge_jobs, one row per job. status 'planned' is somebody on the waiting list. target_ids [[user id, name], …]; result (migration
 * 687) what a count or an erase found. The names are taken out once the people are erased, and the rows go after 90 days.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { actorIn, liveMember, refuseAction } from './staff-rights.js';
import { exemptIds, findDeparted, getConfig, run, setConfig } from './member-purge.js';

export const NEEDED = 'You need the Administrator permission in this server to do that: it deletes messages for good.';
/** The longest wait before somebody who left is erased: a day. */
export const MAX_WAIT_MINUTES = 1440;
/** How long the copy of an erased message is kept: data_retention_policy, migration 687. */
export const COPY_DAYS = 30;
const STATUS = Object.freeze({ running: 'running', interrupted: 'interrupted', complete: 'finished', cancelled: 'cancelled', failed: 'failed' });
const INTERRUPTED = 'the bot was restarted while it ran';
const TRY_AGAIN_MS = 10 * 60_000;
const UNKNOWN_USER = 10013;   // Discord's code
const no = (text) => ({ ok: false, text });
/** Why this person may not, or null. */
export const refuseErase = (actor) => (!actor ? refuseAction(null, 'ban') : actor.free ? null : NEEDED);
const refusal = async (guild, by) => refuseErase(await actorIn(guild, String(by)));
const number = (v) => Number(v) || 0;

/** A JSON column, whichever way the driver gives it. */
export function fromJson(value, otherwise) {
    if (value && typeof value === 'object') return value;
    try { return JSON.parse(value) ?? otherwise; } catch { return otherwise; }
}

// ── rows ─────────────────────────────────────────────────────────────────────

export async function jobById(guildId, id) {
    const [[row]] = await pool.execute("SELECT * FROM member_purge_jobs WHERE id = ? AND guild_id = ? AND status <> 'planned'", [number(id), String(guildId)]);
    return row ?? null;
}

/** The last jobs of a server, the newest first. `manual`: only those somebody started. */
export async function lastJobs(guildId, limit = 10, { manual = false } = {}) {
    const [rows] = await pool.execute(`SELECT * FROM member_purge_jobs WHERE guild_id = ? AND status <> 'planned'${manual ? " AND reason = 'manual'" : ''} ORDER BY id DESC LIMIT ${Math.trunc(limit)}`, [String(guildId)]);
    return rows;
}

/** How many people who left are on the waiting list of a server. */
export async function waitingIn(guildId) {
    const [[row]] = await pool.execute("SELECT COUNT(DISTINCT user_id) AS n FROM member_purge_jobs WHERE guild_id = ? AND status = 'planned'", [String(guildId)]);
    return number(row?.n);
}

/** The copies of what a job erased, in the order they were made, 2000 at a time. */
export async function* copiesOf(guildId, jobId) {
    for (let after = 0; ;) {
        const [rows] = await pool.execute(
            'SELECT id, channel_id, message_id, author_id, author_name, content, embeds FROM takeover_archived_messages WHERE purge_job_id = ? AND guild_id = ? AND id > ? ORDER BY id LIMIT 2000', [number(jobId), String(guildId), after]);
        if (!rows.length) return;
        yield rows;
        after = rows.at(-1).id;
    }
}

const finish = (jobId, stats, status) => pool.execute(
    'UPDATE member_purge_jobs SET status = ?, finished_at = NOW(), error = NULL, messages_found = ?, messages_deleted = ?, messages_failed = ? WHERE id = ?',
    [status, stats.found, stats.deleted, stats.failed, jobId]);

/** What a job found. Without migration 687 there is no place for it: then a count shows its totals only, and cannot be erased from. */
const saveResult = (jobId, result) => pool.execute('UPDATE member_purge_jobs SET result = ? WHERE id = ?', [JSON.stringify(result), jobId])
    .catch((err) => { if (err.code !== 'ER_BAD_FIELD_ERROR') throw err; });

/** Once somebody is erased, their name and id do not stay behind in the list of jobs. */
async function forgetNames(jobIds) {
    for (const id of jobIds.filter(Boolean)) {
        const [[row]] = await pool.execute('SELECT * FROM member_purge_jobs WHERE id = ?', [id]);
        if (!row) continue;
        const { people, ...rest } = fromJson(row.result, {});
        await pool.execute('UPDATE member_purge_jobs SET target_ids = NULL, user_id = NULL WHERE id = ?', [id]);
        await saveResult(id, { ...rest, erased: true, peopleTotal: people?.length ?? rest.peopleTotal ?? 0 });
    }
}

// ── what a count is good for ─────────────────────────────────────────────────

/** The settings that decide which messages go. */
export const settingsOf = (config) => ({ mentions: !!config.include_mentions, records: !!config.exempt_mod_logs, channels: exemptIds(config).sort() });
export const sameSettings = (plan, config) => JSON.stringify(plan?.settings) === JSON.stringify(settingsOf(config));

const nothing = () => ({ found: 0, deleted: 0, failed: 0, scanned: 0, byChannel: [], byPerson: new Map(), scope: [], skipped: [], blind: [], unread: [], tooOldForBulk: 0, byReason: {} });

/** The part of a job's numbers that is kept, for the page and for the erase after a count. */
const resultOf = (stats, people, more) => ({
    ...more,
    scope: stats.scope,
    channels: stats.byChannel.map(({ id, channel, found, deleted, failed }) => ({ id, name: channel, found, deleted, failed })),
    people: [...stats.byPerson].map(([id, messages]) => ({ id, name: people.get(id) ?? null, messages })).sort((a, b) => b.messages - a.messages),
    stays: stats.skipped.filter((s) => s.kind !== 'hidden').map(({ name, kind }) => ({ name, kind })),
    hidden: stats.skipped.filter((s) => s.kind === 'hidden').length,
    unread: stats.unread, blind: stats.blind, why: stats.byReason,
});

/** Without those who are in the server again. Throws when Discord does not answer, and then nothing is deleted. */
async function stillGone(guild, people) {
    const ids = [...people.keys()], here = new Set();
    for (let i = 0; i < ids.length; i += 100) {   // Discord answers for at most 100 people at once
        for (const id of (await guild.members.fetch({ user: ids.slice(i, i + 100) })).keys()) here.add(String(id));
    }
    return new Map([...people].filter(([id]) => !here.has(id)));
}

// ── one job at a time ────────────────────────────────────────────────────────

/** The job each server has in this process: guild id -> { id, cancelled }, id null while it starts. Two would delete under each other. */
const active = new Map();
const runsHere = (row) => active.get(String(row.guild_id))?.id === row.id;

/** Start a job, or go on with one, unless this server has one. `begin` notes it in the table and answers with what `perform` needs, or null: nothing to do. */
async function alone(guild, begin) {
    const other = active.get(guild.id);
    if (other) return no(other.id ? `Job #${other.id} is still running in this server. Wait for it, or stop it first.` : 'Another one is starting in this server just now.');
    const signal = { id: null, cancelled: false };
    active.set(guild.id, signal);
    let job = null;
    try { job = await begin(); } finally { if (!job) active.delete(guild.id); }
    if (!job) return no('Nothing to do.');
    signal.id = job.jobId;
    void work(guild, signal, job);   // not awaited by anybody: it takes minutes
    return { ok: true, jobId: job.jobId };
}

async function work(guild, signal, job) {
    const { jobId, live } = job;
    let outcome;
    try {
        outcome = { jobId, live, cancelled: false, ...await perform(guild, signal, job) };
        logger.info(`[MemberErase] job ${jobId} in ${guild.id}: ${live ? `deleted ${outcome.stats.deleted}, failed ${outcome.stats.failed}` : `found ${outcome.stats.found}`}${outcome.cancelled ? ', stopped' : ''}`);
    } catch (error) {
        logger.error(`[MemberErase] job ${jobId} in ${guild.id} stopped: ${error.message}`);
        // It stands where it is, with what it had found and deleted by then, and can go on from there.
        outcome = { jobId, live, error: error.forPeople ? error.message : 'Discord or the database did not answer' };
        await pool.execute("UPDATE member_purge_jobs SET status = 'interrupted', error = ? WHERE id = ?", [outcome.error, jobId]).catch(() => {});
    }
    active.delete(guild.id);
    try { await job.onDone?.(outcome); } catch (error) { logger.warn(`[MemberErase] job ${jobId}: could not tell the result: ${error.message}`); }
    if (outcome.error) lookLater(guild, TRY_AGAIN_MS); else await eraseWaiting(guild);
}

/**
 * @param {{ jobId: number, live: boolean, targets: Map<string, string|null>|null, maxAgeDays?: number|null, plan: object, countId?: number|null, resume?: object|null }} job
 *        targets: null = find out who has left. plan: { until, scope } of the count an erase follows. resume: what was done before a restart
 */
async function perform(guild, signal, { jobId, live, targets, maxAgeDays = null, plan, countId = null, resume = null }) {
    const config = await getConfig(guild.id);
    let stats = { ...nothing(), ...resume?.carry };
    let people = targets;
    if (!people) {
        const { departed, error } = await findDeparted(guild, { config, jobId, signal, maxAgeDays, resumeFrom: resume?.done, known: resume?.known });
        if (error) throw Object.assign(new Error(error), { forPeople: true });
        people = new Map(departed.map((d) => [d.id, d.name]));
        // Kept with the job: finding them is half the work, and going on after a restart must not repeat it.
        await pool.execute("UPDATE member_purge_jobs SET target_ids = ?, users_total = ?, done_channels = NULL, channels_done = 0, phase = 'purge' WHERE id = ?", [JSON.stringify([...people]), people.size, jobId]);
    }
    if (live) people = await stillGone(guild, people);
    // Noted after every channel, so that a job a restart interrupts still shows all of it in the end.
    const note = (s) => saveResult(jobId, resultOf(s, people, { until: plan.until, settings: settingsOf(config), countId, copied: live && !!config.archive_before }));
    if (people.size && !signal.cancelled) {
        stats = await run(guild, people, {
            dryRun: !live, jobId, config, signal, maxAgeDays, until: plan.until ?? null, only: plan.scope ?? null, onProgress: note,
            ...(targets && { resumeFrom: resume?.done, carry: resume?.carry }),
        });
    }
    await note(stats);
    await finish(jobId, stats, signal.cancelled ? 'cancelled' : 'complete');
    if (live && !signal.cancelled) await forgetNames([jobId, countId]);
    return { stats, people: people.size, cancelled: signal.cancelled };
}

async function newJob(guild, { by, kind, userId = null, live, maxAgeDays, targets = null }) {
    const [row] = await pool.execute(
        `INSERT INTO member_purge_jobs (guild_id, user_id, kind, reason, status, dry_run, users_total, started_by, max_age_days, progress, phase, target_ids)
         VALUES (?, ?, ?, 'manual', 'running', ?, ?, ?, ?, 'starting', ?, ?)`,
        [String(guild.id), userId, kind, live ? 0 : 1, targets?.size ?? 0, String(by), maxAgeDays, targets ? 'purge' : 'find', targets ? JSON.stringify([...targets]) : null]);
    return row.insertId;
}

// ── what somebody starts ─────────────────────────────────────────────────────

const daysOf = (value) => { const n = Math.trunc(Number(value)); return n > 0 ? n : null; };

/** Start a job about everybody who left, or about one person, who must not be in the server. */
async function start(guild, { by, userId = null, maxAgeDays = null, live, onDone }) {
    const why = await refusal(guild, by);
    if (why) return no(why);
    let targets = null;
    if (userId) {
        if (!/^\d{17,20}$/.test(String(userId))) return no('Choose the person first.');
        let user, member;
        try {
            user = await guild.client.users.fetch(String(userId));
            member = await liveMember(guild, user.id);
        } catch (err) {
            return no(Number(err?.code) === UNKNOWN_USER ? 'Discord knows nobody with this ID.' : 'Discord did not answer just now. Try again in a moment.');
        }
        if (member) return no(`${user.username} is still in this server. This only erases people who have left.`);
        targets = new Map([[user.id, user.username]]);
    }
    const days = daysOf(maxAgeDays);
    return alone(guild, async () => {
        const plan = { until: Date.now() };
        const jobId = await newJob(guild, { by, kind: targets ? 'member' : 'backfill', userId: targets ? String(userId) : null, live, maxAgeDays: days, targets });
        return { jobId, live, targets, maxAgeDays: days, plan, onDone };
    });
}

/** Count what an erase would take. Deletes nothing. */
export const countErase = (guild, { by, userId, maxAgeDays, onDone }) => start(guild, { by, userId, maxAgeDays, onDone, live: false });

/** Find and delete in one go. Only for a command that made the person type the name of the server. */
export const eraseNow = (guild, { by, userId, maxAgeDays, onDone }) => start(guild, { by, userId, maxAgeDays, onDone, live: true });

/** Erase what a count showed. */
export async function eraseCounted(guild, { by, countId, onDone }) {
    const why = await refusal(guild, by);
    if (why) return no(why);
    const count = await jobById(guild.id, countId);
    if (!count || !Number(count.dry_run) || count.status !== 'complete') return no('Count first, so that you see what goes.');
    const plan = fromJson(count.result, null);
    if (!plan) return no('This needs a database update (migration 687) that has not run yet. Nothing was erased.');
    if (plan.erased) return no('What this count showed is erased already. Count again for what is left.');
    const targets = new Map(fromJson(count.target_ids, []));
    if (!targets.size || !number(count.messages_found)) return no('This count found nothing to erase.');
    if (!sameSettings(plan, await getConfig(guild.id))) return no('The settings were changed since this count. Count again, so that you see what goes.');
    return alone(guild, async () => {
        const maxAgeDays = daysOf(count.max_age_days);
        const jobId = await newJob(guild, { by, kind: count.kind, userId: count.user_id, live: true, maxAgeDays, targets });
        await saveResult(jobId, { until: plan.until, scope: plan.scope, settings: plan.settings, countId: count.id });   // for going on after a restart
        return { jobId, live: true, targets, maxAgeDays, plan, countId: count.id, onDone };
    });
}

const sum = (list, key) => list.reduce((n, x) => n + number(x[key]), 0);

/** Take a job up again where something stopped it. One about certain people stays about them: it never looks for everybody who left. */
async function takenUp(row, onDone) {
    await pool.execute("UPDATE member_purge_jobs SET status = 'running', error = NULL WHERE id = ?", [row.id]);
    const known = new Map(fromJson(row.target_ids, []));
    if (!known.size && row.user_id) known.set(String(row.user_id), null);
    const finding = row.phase === 'find' && row.kind === 'backfill';
    const kept = fromJson(row.result, {});
    // A count starts again with the channel it was in, so what it had counted there does not count; what an erase had deleted there is gone.
    const found = Number(row.dry_run) && kept.channels ? sum(kept.channels, 'found') : number(row.messages_found);
    return {
        jobId: row.id, live: !Number(row.dry_run), targets: finding ? null : known, maxAgeDays: daysOf(row.max_age_days), countId: kept.countId ?? null, onDone,
        plan: { until: kept.until ?? new Date(row.started_at).getTime(), scope: kept.scope ?? null },
        // What it had found and deleted before the restart. Without it the job reports only its own tail.
        resume: {
            done: fromJson(row.done_channels, []), known,
            carry: {
                found, deleted: number(row.messages_deleted), failed: number(row.messages_failed), scanned: finding ? 0 : number(row.messages_scanned),
                byChannel: (kept.channels ?? []).map(({ name, ...rest }) => ({ ...rest, channel: name })), byPerson: new Map((kept.people ?? []).map((p) => [p.id, p.messages])), byReason: kept.why, unread: kept.unread ?? [],
            },
        },
    };
}

/** Go on with a job that was interrupted, the newest one when no number is given. */
export async function resumeErase(guild, { by, jobId = null, onDone }) {
    const why = await refusal(guild, by);
    if (why) return no(why);
    const row = jobId ? await jobById(guild.id, jobId) : (await lastJobs(guild.id, 50, { manual: true })).find((j) => j.status === 'interrupted');
    if (!row) return no(jobId ? `There is no job #${jobId} in this server.` : 'Nothing was interrupted.');
    if (row.status !== 'interrupted') return no(`Job #${row.id} is ${STATUS[row.status] ?? row.status}, not interrupted.`);
    const kept = fromJson(row.result, null);
    if (!Number(row.dry_run) && kept?.settings && !sameSettings(kept, await getConfig(guild.id))) return no(`The settings were changed since job #${row.id} was started. Leave it and count again, so that you see what goes.`);
    const started = await alone(guild, () => takenUp(row, onDone));
    return started.ok ? { ...started, live: !Number(row.dry_run) } : started;
}

export async function stopErase(guild, { by, jobId }) {
    const why = await refusal(guild, by);
    if (why) return no(why);
    const row = await jobById(guild.id, jobId);
    if (!row) return no(`There is no job #${jobId} in this server.`);
    if (runsHere(row)) {
        active.get(guild.id).cancelled = true;
        return { ok: true, text: `Stopping job #${row.id}. ${Number(row.dry_run) ? 'Nothing was deleted.' : 'What is deleted stays deleted; nothing further is touched.'}` };
    }
    if (!['running', 'interrupted'].includes(row.status)) return no(`Job #${row.id} is already ${STATUS[row.status] ?? row.status}.`);
    await pool.execute("UPDATE member_purge_jobs SET status = 'cancelled', finished_at = NOW() WHERE id = ?", [row.id]);
    return { ok: true, text: `Job #${row.id} is cancelled.` };
}

/** What the dashboard may ask the process of the server's bot for (core/bot-bridge/server.js 'erase.call'). */
export const AT_BOT = Object.freeze({ count: countErase, erase: eraseCounted, resume: resumeErase, stop: stopErase });

// ── when somebody leaves ─────────────────────────────────────────────────────

const WHEN = Object.freeze({ leave: 'on_leave', kick: 'on_kick', ban: 'on_ban' });
const wanted = (config, reason) => !!(config.enabled && config[WHEN[reason]]);
/** The main bot leaves a server with a bot of its own to that one, as its events do. */
const ofAnotherBot = async (guild) => !!guild.client?.isDefaultBot && await shouldIgnoreGuild(guild.id);
const dropWaiting = (ids) => pool.execute(`DELETE FROM member_purge_jobs WHERE status = 'planned' AND id IN (${ids.map(() => '?').join(', ')})`, ids);
/** Look at the waiting list of a server in a while. Never holds the process open. */
const lookLater = (guild, ms) => { setTimeout(() => { void eraseWaiting(guild); }, Math.max(0, ms)).unref?.(); };

/** Bans of the last minute: a ban also raises the event for leaving, which does not know that it was one. */
const banned = new Set();

/** Somebody left ('leave'), was kicked ('kick') or was banned ('ban'). Nothing happens unless the server has chosen it. */
export async function eraseLater(guild, userId, reason) {
    const key = `${guild.id}:${userId}`;
    if (reason === 'ban') { banned.add(key); setTimeout(() => banned.delete(key), 60_000).unref?.(); }
    else if (banned.has(key)) return { queued: false, why: 'it was a ban' };
    const config = await getConfig(guild.id);
    if (!config.enabled || (reason !== 'ban' && !wanted(config, reason))) return { queued: false, why: `erasing on ${reason} is off for this server` };
    if (await ofAnotherBot(guild)) return { queued: false, why: 'the server has a bot of its own' };
    const [waiting] = await pool.execute("SELECT id FROM member_purge_jobs WHERE guild_id = ? AND user_id = ? AND status = 'planned'", [String(guild.id), String(userId)]);
    if (!wanted(config, reason)) {   // a ban, and banned people are to stay: also when they are on the list as somebody who left
        if (waiting.length) await dropWaiting(waiting.map((row) => row.id));
        return { queued: false, why: 'erasing on ban is off for this server' };
    }
    if (waiting.length) return { queued: false, why: 'already waiting' };
    await pool.execute(
        `INSERT INTO member_purge_jobs (guild_id, user_id, kind, reason, status, dry_run, phase, target_ids) VALUES (?, ?, 'member', ?, 'planned', 0, 'purge', ?)`,
        [String(guild.id), String(userId), reason, JSON.stringify([[String(userId), null]])]);
    lookLater(guild, number(config.grace_minutes) * 60_000);
    return { queued: true, inMinutes: number(config.grace_minutes) };
}

/** Go on with an automatic job that stands still, or erase everybody on the waiting list of a server whose time is over, in one job. Never throws. */
async function eraseWaiting(guild) {
    try {
        const [[any]] = await pool.execute("SELECT id FROM member_purge_jobs WHERE guild_id = ? AND (status = 'planned' OR (status = 'interrupted' AND reason <> 'manual')) LIMIT 1", [String(guild.id)]);
        if (!any) return;   // the usual case, and nobody who presses a button meanwhile has to wait
        await alone(guild, async () => {   // while another job runs, that one looks here when it is finished
            const config = await getConfig(guild.id);
            const [[stopped]] = await pool.execute("SELECT * FROM member_purge_jobs WHERE guild_id = ? AND status = 'interrupted' AND reason <> 'manual' ORDER BY id LIMIT 1", [String(guild.id)]);
            if (stopped && config.enabled) return takenUp(stopped);
            if (stopped) await pool.execute("UPDATE member_purge_jobs SET status = 'cancelled', finished_at = NOW() WHERE guild_id = ? AND status = 'interrupted' AND reason <> 'manual'", [String(guild.id)]);   // switched off since
            const [rows] = await pool.execute("SELECT id, user_id, reason FROM member_purge_jobs WHERE guild_id = ? AND status = 'planned' AND started_at <= NOW() - INTERVAL ? MINUTE ORDER BY id", [String(guild.id), number(config.grace_minutes)]);
            if (!rows.length) return null;
            // Whoever came back stays, and so does everybody when the server has switched it off since.
            const targets = await stillGone(guild, new Map(rows.filter((row) => wanted(config, row.reason)).map((row) => [String(row.user_id), null])));
            const [job, ...rest] = targets.size ? rows.map((row) => row.id) : [null, ...rows.map((row) => row.id)];
            if (rest.length) await dropWaiting(rest);
            if (!job) return null;
            await pool.execute("UPDATE member_purge_jobs SET status = 'running', kind = ?, target_ids = ?, users_total = ?, started_at = NOW(), progress = 'starting' WHERE id = ?",
                [targets.size > 1 ? 'backfill' : 'member', JSON.stringify([...targets]), targets.size, job]);
            return { jobId: job, live: true, targets, plan: { until: Date.now() } };
        });
    } catch (error) {
        logger.warn(`[MemberErase] waiting list of ${guild.id}: ${error.message}. Trying again in ten minutes`);
        lookLater(guild, TRY_AGAIN_MS);
    }
}

/** A bot has started: see at the top. */
export async function takeUp(client) {
    const ids = [...client.guilds.cache.keys()];
    if (!ids.length) return;
    const [rows] = await pool.query("SELECT *, TIMESTAMPDIFF(SECOND, started_at, NOW()) AS age FROM member_purge_jobs WHERE guild_id IN (?) AND (status IN ('planned', 'running') OR (status = 'interrupted' AND reason <> 'manual')) ORDER BY id", [ids]);
    for (const row of rows) {
        const guild = client.guilds.cache.get(String(row.guild_id));
        if (runsHere(row) || await ofAnotherBot(guild)) continue;
        if (row.status === 'planned') {
            lookLater(guild, (number((await getConfig(guild.id)).grace_minutes) * 60 - number(row.age)) * 1000);
            continue;
        }
        logger.warn(`[MemberErase] job ${row.id} in ${guild.id} was interrupted${row.reason === 'manual' ? ', can be resumed' : ', going on'}`);
        await pool.execute("UPDATE member_purge_jobs SET status = 'interrupted', error = ? WHERE id = ? AND status = 'running'", [INTERRUPTED, row.id]);
        if (row.reason !== 'manual') lookLater(guild, 0);
    }
}

// ── settings ─────────────────────────────────────────────────────────────────

const SWITCHES = Object.freeze(['enabled', 'on_leave', 'on_kick', 'on_ban', 'include_mentions', 'exempt_mod_logs', 'archive_before']);

/** Save what a departure erases, and what an erase leaves alone. Only what is given changes. */
export async function saveEraseSettings(guild, { by, exempt_channels: channels, grace_minutes: minutes, ...rest }) {
    const why = await refusal(guild, by);
    if (why) return no(why);
    const patch = Object.fromEntries(SWITCHES.filter((k) => rest[k] !== undefined && rest[k] !== null).map((k) => [k, rest[k] ? 1 : 0]));
    if (minutes !== undefined && minutes !== null) {
        const n = Number(minutes);
        if (minutes === '' || !Number.isInteger(n) || n < 0 || n > MAX_WAIT_MINUTES) return no(`Wait from 0 to ${MAX_WAIT_MINUTES} minutes.`);
        patch.grace_minutes = n;
    }
    if (channels !== undefined) {
        const ids = [...new Set([].concat(channels ?? []).map(String))];
        // Asked again before one is dropped: a channel that is wrongly taken for deleted would be erased in.
        if (ids.some((id) => !guild.channels.cache.has(id))) {
            try { await guild.channels.fetch(); } catch { return no('Discord did not answer just now, so the channels could not be checked. Nothing was saved. Try again in a moment.'); }
        }
        patch.exempt_channels = ids.filter((id) => guild.channels.cache.has(id)).join(',') || null;
    }
    return { ok: true, settings: Object.keys(patch).length ? await setConfig(guild.id, patch) : await getConfig(guild.id) };
}

export default {
    NEEDED, MAX_WAIT_MINUTES, AT_BOT, countErase, eraseCounted, eraseNow, resumeErase, stopErase, eraseLater, takeUp, saveEraseSettings, lastJobs, jobById, waitingIn, settingsOf, sameSettings, fromJson,
};
