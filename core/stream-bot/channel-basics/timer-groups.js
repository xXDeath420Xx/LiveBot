/*
 * Wave A: timer groups. A group is a set of the streamer's timers that take turns: every interval the group posts ONE of its
 * timers (in order, or at random), so ten timed messages make one message every 15 minutes instead of ten. The group's own
 * "only while live", "after N chat lines" and "where it posts" replace those of its members while they are in it; a member that
 * is switched off is skipped, and one that cannot post passes its turn on. Timers in a group no longer fire on their own (timers.js
 * due() leaves out group_id IS NOT NULL).
 *
 *   Table stream_bot_timer_groups, and tokes_timers.group_id (migration 503).
 *   cleanGroup(body, ctx)                  → { ok, errors[], value }
 *   pickMember(members, group, rng)        → { member, index, nextIndex } | null      pure
 *   createTimerGroupStore({ db, prefix })  → list / get / create / update / remove / setMembers / due / markSent
 *   anyGroupDue(db)                        is any group due now (the minute job skips its work when none is)
 *   runDueGroups({ pool, fireRow, timerStore, logger })   the minute job's part (core/stream-bot/timer-job.js)
 * Tested in tests/wave-a-basics.test.js.
 */
import { TIMER_PLATFORMS, TIMER_LIMITS } from '../timers.js';

export const GROUP_LIMITS = Object.freeze({ perProfile: 20, members: 50, nameMax: 60 });

export function cleanGroup(b = {}, ctx = {}) {
    const errors = [];
    const name = String(b.name ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, GROUP_LIMITS.nameMax);
    if (!name) errors.push('Give the group a name.');
    const interval = Math.round(Number(b.intervalMin));
    if (!Number.isInteger(interval) || interval < TIMER_LIMITS.intervalMin || interval > TIMER_LIMITS.intervalMax) errors.push(`The interval is ${TIMER_LIMITS.intervalMin} to ${TIMER_LIMITS.intervalMax} minutes.`);
    const lines = b.minChatLines === '' || b.minChatLines == null ? 0 : Math.round(Number(b.minChatLines));
    if (!Number.isInteger(lines) || lines < 0 || lines > TIMER_LIMITS.linesMax) errors.push(`Chat lines is a whole number from 0 to ${TIMER_LIMITS.linesMax}.`);
    const platforms = TIMER_PLATFORMS.includes(b.platforms) ? b.platforms : 'all';
    if ((platforms === 'youtube' || platforms === 'everywhere') && !ctx.youtube) errors.push('YouTube is not set up on this server yet, so a group cannot post there.');
    const ids = [...new Set((Array.isArray(b.timerIds) ? b.timerIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (ids.length > GROUP_LIMITS.members) errors.push(`At most ${GROUP_LIMITS.members} timers in a group.`);
    if (ctx.ownTimerIds) for (const id of ids) if (!ctx.ownTimerIds.has(id)) { errors.push('Pick timers from your own list.'); break; }
    return { ok: !errors.length, errors: [...new Set(errors)], value: {
        name, intervalMin: Number.isInteger(interval) ? interval : 15, minChatLines: Number.isInteger(lines) ? lines : 0, platforms,
        onlyLive: b.onlyLive === true || b.onlyLive === 'true', rotation: b.rotation === 'random' ? 'random' : 'rotate',
        enabled: b.enabled === undefined ? true : b.enabled === true || b.enabled === 'true', timerIds: ids.slice(0, GROUP_LIMITS.members),
    } };
}

/** The member to post now. members: the group's timers in id order (rows); disabled ones are skipped. */
export function pickMember(members, group, rng = Math.random) {
    const on = (members || []).filter((m) => Number(m.is_enabled));
    if (!on.length) return null;
    if (group.rotation === 'random') {
        const index = Math.min(on.length - 1, Math.floor(rng() * on.length));
        return { member: on[index], index, nextIndex: Number(group.next_index) || 0 };
    }
    const index = Math.abs(Number(group.next_index) || 0) % on.length;
    return { member: on[index], index, nextIndex: (index + 1) % on.length };
}

export const groupView = (g, members = []) => ({
    id: Number(g.id), name: g.name, intervalMin: Number(g.interval_min), minChatLines: Number(g.min_chat_lines) || 0, onlyLive: !!Number(g.only_live),
    platforms: g.platforms || 'all', rotation: g.rotation === 'random' ? 'random' : 'rotate', enabled: !!Number(g.enabled),
    lastSentAt: g.last_sent_at ? new Date(g.last_sent_at).toISOString() : null, timerIds: members.map((m) => Number(m.id)),
});

export function createTimerGroupStore({ db, prefix = 'stream_bot_', timersTable = 'tokes_timers' } = {}) {
    if (!/^[a-z0-9_]{1,30}$/.test(prefix) || !/^[a-z0-9_]{1,64}$/.test(timersTable)) throw new Error('bad table name');
    const G = `\`${prefix}timer_groups\``;
    const TT = `\`${timersTable}\``;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    const store = {
        async list(profileId) {
            const groups = await q(`SELECT * FROM ${G} WHERE profile_id = ? ORDER BY id`, [profileId]);
            const members = groups.length ? await q(`SELECT id, group_id FROM ${TT} WHERE profile_id = ? AND group_id IS NOT NULL ORDER BY id`, [profileId]) : [];
            return groups.map((g) => groupView(g, members.filter((m) => Number(m.group_id) === Number(g.id))));
        },
        async get(profileId, id) { return (await q(`SELECT * FROM ${G} WHERE profile_id = ? AND id = ?`, [profileId, id]))[0] || null; },
        async count(profileId) { return Number((await q(`SELECT COUNT(*) AS n FROM ${G} WHERE profile_id = ?`, [profileId]))[0].n); },
        async create(profileId, v) {
            const r = await q(`INSERT INTO ${G} (profile_id, name, interval_min, min_chat_lines, only_live, platforms, rotation, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [profileId, v.name, v.intervalMin, v.minChatLines, v.onlyLive ? 1 : 0, v.platforms, v.rotation, v.enabled ? 1 : 0]);
            const id = Number(r.insertId);
            await store.setMembers(profileId, id, v.timerIds);
            return id;
        },
        async update(profileId, id, v) {
            await q(`UPDATE ${G} SET name = ?, interval_min = ?, min_chat_lines = ?, only_live = ?, platforms = ?, rotation = ?, enabled = ?, next_index = 0 WHERE profile_id = ? AND id = ?`,
                [v.name, v.intervalMin, v.minChatLines, v.onlyLive ? 1 : 0, v.platforms, v.rotation, v.enabled ? 1 : 0, profileId, id]);
            await store.setMembers(profileId, id, v.timerIds);
        },
        /** The group's members become exactly `ids` (the profile's own timers only); a timer is in one group at most. */
        async setMembers(profileId, id, ids) {
            await q(`UPDATE ${TT} SET group_id = NULL WHERE profile_id = ? AND group_id = ?`, [profileId, id]);
            if (ids?.length) await q(`UPDATE ${TT} SET group_id = ? WHERE profile_id = ? AND id IN (?)`, [id, profileId, ids]);
        },
        async remove(profileId, id) {
            await q(`UPDATE ${TT} SET group_id = NULL WHERE profile_id = ? AND group_id = ?`, [profileId, id]);
            return (await q(`DELETE FROM ${G} WHERE profile_id = ? AND id = ?`, [profileId, id])).affectedRows > 0;
        },
        async due() {
            return q(`SELECT * FROM ${G} WHERE enabled = 1 AND (last_sent_at IS NULL OR last_sent_at <= (NOW() - INTERVAL interval_min MINUTE)) ORDER BY id LIMIT 200`);
        },
        async members(groupId) {
            return q(`SELECT t.id, t.channel_id, t.profile_id, t.name, t.message, t.extra_messages, t.rotation, t.next_index, t.interval_min, t.is_enabled,
                t.only_live, t.min_chat_lines, t.automation_id, t.platforms, t.last_sent_at, t.send_count, t.created_at, t.only_category, t.only_category_op
                FROM ${TT} t WHERE t.group_id = ? ORDER BY t.id`, [groupId]);
        },
        /** The next one's turn, without having posted: the group stays due. */
        async passTurn(id, nextIndex) { await q(`UPDATE ${G} SET next_index = ? WHERE id = ?`, [Number(nextIndex) || 0, id]); },
        async markSent(id, nextIndex) { await q(`UPDATE ${G} SET last_sent_at = NOW(), next_index = ? WHERE id = ?`, [Number(nextIndex) || 0, id]); },
    };
    return store;
}

export async function anyGroupDue(db, prefix = 'stream_bot_') {
    try {
        const [rows] = await db.query(`SELECT 1 FROM \`${prefix}timer_groups\` WHERE enabled = 1 AND (last_sent_at IS NULL OR last_sent_at <= (NOW() - INTERVAL interval_min MINUTE)) LIMIT 1`);
        return rows.length > 0;
    } catch { return false; }
}

export async function runDueGroups({ pool, fireRow, timerStore = null, logger = null, rng = Math.random, prefix = 'stream_bot_' }) {
    const gs = createTimerGroupStore({ db: pool, prefix });
    let sent = 0;
    for (const g of await gs.due()) {
        try {
            const members = await gs.members(g.id);
            // A member held back only by its own "only while my category is" (migration 532), or one that cannot post at all (its
            // automation is off, no message), does not stall the group: the next member in turn is tried in the same minute
            // (each at most once).
            let turn = g;
            const tried = new Set();
            for (let tries = 0; tries < Math.max(1, members.length); tries++) {
                const pick = pickMember(g.rotation === 'random' ? members.filter((m) => !tried.has(m.id)) : members, turn, rng);
                if (!pick) break;
                tried.add(pick.member.id);
                // The member as the group sees it: the group's profile, where it posts, live gate and chat lines (its category filter stays its own).
                const row = { ...pick.member, profile_id: g.profile_id, platforms: g.platforms, only_live: g.only_live, min_chat_lines: g.min_chat_lines };
                const r = await fireRow(row);
                if (r?.sent) {
                    await gs.markSent(g.id, pick.nextIndex);
                    if (timerStore) await timerStore.markSent(pick.member.id, r.nextIndex).catch(() => {});
                    sent++;
                    break;
                }
                if (!r?.heldByCategory && !r?.cannotPost) {
                    // The platform refused the message: the next minute is the next timer's.
                    if (r?.refused && pick.nextIndex !== Number(g.next_index)) await gs.passTurn(g.id, pick.nextIndex);
                    break;
                }
                turn = { ...turn, next_index: g.rotation === 'random' ? turn.next_index : pick.nextIndex };
            }
        } catch (err) {
            logger?.warn?.('[KickTimers] timer group error', { groupId: g.id, error: err?.message });
        }
    }
    return { sent };
}

export default { cleanGroup, pickMember, groupView, createTimerGroupStore, anyGroupDue, runDueGroups, GROUP_LIMITS };
