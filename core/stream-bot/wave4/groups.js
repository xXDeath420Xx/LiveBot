/*
 * Stream bot wave 4: viewer groups (Streamer.bot user groups, Firebot custom roles; parity R14, E57).
 *
 * A group is a name the streamer makes up ("regulars", "artists", "vip-raiders"); members are viewer records
 * (stream_bot_group_members, migration 484). Groups have no special powers: automations use them.
 *
 *   createGroupStore({ db, prefix })
 *     available() / add(pid, group, viewerId, by) → { added } / remove(pid, group, viewerId) → { removed }
 *     groupsOf(pid, viewerId) → [name] / members(pid, group, limit) / list(pid) → [{ name, count }] / clear(pid, group)
 *     exportAccounts(accounts) / deleteAccounts(accounts)     /privacy (wave4/privacy.js)
 *   groupActions({ ref, raise })      group.add "Put a viewer in a group", group.remove "Take a viewer out of a group"
 *   groupCondition(ref)               "In a group" (the event's viewer is, or is not, in a group)
 *   groupVars(ref)                    {user.groups} (comma list) for registerTemplateVars
 *
 * Limits: 30 groups per profile, 5000 members per group. Group names: letters, numbers, space, _ . -, up to 40, compared
 * without regard to capitals (stored lower case).
 * Tested in tests/stream-bot-wave4.test.js.
 */
import { botEvent } from './events.js';

export const GROUP_NAME = /^[a-z0-9][a-z0-9 _.-]{0,39}$/;
export const GROUP_LIMITS = Object.freeze({ groups: 30, members: 5000 });
export const cleanGroup = (v) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 40);

export function createGroupStore({ db, prefix = 'stream_bot_' } = {}) {
    const T = (n) => `\`${prefix}${n}\``;
    let ok = null;
    return {
        async available() {
            if (ok !== null) return ok;
            try { await db.query(`SELECT 1 FROM ${T('group_members')} LIMIT 1`); ok = true; } catch { ok = false; }
            return ok;
        },
        async add(pid, group, viewerId, by = null) {
            const [[c]] = await db.query(`SELECT COUNT(DISTINCT group_name) AS g, COALESCE(SUM(group_name = ?), 0) AS here FROM ${T('group_members')} WHERE profile_id = ?`, [group, pid]);
            if (!Number(c.here) && Number(c.g) >= GROUP_LIMITS.groups) return { added: false, error: `at most ${GROUP_LIMITS.groups} groups` };
            if (Number(c.here) >= GROUP_LIMITS.members) return { added: false, error: `at most ${GROUP_LIMITS.members} in a group` };
            const [r] = await db.query(`INSERT IGNORE INTO ${T('group_members')} (profile_id, group_name, viewer_id, added_by) VALUES (?, ?, ?, ?)`,
                [pid, group, viewerId, by ? String(by).slice(0, 100) : null]);
            return { added: r.affectedRows > 0 };
        },
        async remove(pid, group, viewerId) {
            const [r] = await db.query(`DELETE FROM ${T('group_members')} WHERE profile_id = ? AND group_name = ? AND viewer_id = ?`, [pid, group, viewerId]);
            return { removed: r.affectedRows > 0 };
        },
        async groupsOf(pid, viewerId) {
            const [rows] = await db.query(`SELECT group_name FROM ${T('group_members')} WHERE profile_id = ? AND viewer_id = ? ORDER BY group_name`, [pid, viewerId]);
            return rows.map((r) => r.group_name);
        },
        async members(pid, group, limit = 200) {
            const n = Math.min(5000, Math.max(1, Number(limit) || 200));
            const [rows] = await db.query(`SELECT v.id, v.platform, v.login, v.display_name, m.added_at, m.added_by FROM ${T('group_members')} m JOIN ${T('viewers')} v ON v.id = m.viewer_id
                WHERE m.profile_id = ? AND m.group_name = ? ORDER BY m.added_at DESC LIMIT ${n}`, [pid, group]);
            return rows;
        },
        async list(pid) {
            const [rows] = await db.query(`SELECT group_name AS name, COUNT(*) AS count FROM ${T('group_members')} WHERE profile_id = ? GROUP BY group_name ORDER BY group_name`, [pid]);
            return rows.map((r) => ({ name: r.name, count: Number(r.count) }));
        },
        async clear(pid, group) {
            const [r] = await db.query(`DELETE FROM ${T('group_members')} WHERE profile_id = ? AND group_name = ?`, [pid, group]);
            return r.affectedRows;
        },
        async exportAccounts(accounts) {
            const out = [];
            for (const { platform, id } of accounts || []) {
                if (!platform || !id) continue;
                const [rows] = await db.query(`SELECT m.profile_id, m.group_name, m.added_at FROM ${T('group_members')} m JOIN ${T('viewers')} v ON v.id = m.viewer_id
                    WHERE v.platform = ? AND v.platform_user_id = ? LIMIT 1000`, [platform, String(id)]);
                out.push(...rows.map((r) => ({ platform, ...r })));
            }
            return out;
        },
        async deleteAccounts(accounts) {
            let n = 0;
            for (const { platform, id } of accounts || []) {
                if (!platform || !id) continue;
                const [r] = await db.query(`DELETE m FROM ${T('group_members')} m JOIN ${T('viewers')} v ON v.id = m.viewer_id WHERE v.platform = ? AND v.platform_user_id = ?`, [platform, String(id)]);
                n += r.affectedRows;
            }
            return n;
        },
    };
}

const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });
const WHO = f('who', 'select', 'Who', { options: ['event', 'named'], default: 'event', optionLabels: { event: 'The viewer of this event', named: 'A viewer by name' } });
const VIEWER = f('viewer', 'template', 'Viewer name (for "A viewer by name"), such as {arg1}', { optional: true, showWhen: { who: ['named'] } });

function validateGroupStep(s, out, err) {
    out.group = cleanGroup(s.group);
    if (!GROUP_NAME.test(out.group)) err('enter the group name: letters, numbers, spaces, _ . or -, up to 40.');
    out.who = s.who === 'named' ? 'named' : 'event';
    out.viewer = String(s.viewer ?? '').slice(0, 200);
    if (out.who === 'named' && !out.viewer.trim()) err('enter the viewer\'s name or a variable such as {arg1}.');
}

async function targetViewer(ref, step, ctx) {
    const viewers = ref.viewers();
    if (!viewers) return { error: 'viewer records are not running' };
    if (step.who === 'named') {
        const name = String(await ctx.render(step.viewer)).trim().replace(/^@/, '');
        const row = name ? await viewers.service.findTarget(ctx.profile.id, ctx.ev, name) : null;
        return row ? { row } : { skip: `no viewer called ${name.slice(0, 40)} here yet` };
    }
    const row = await viewers.service.ensureViewer(ctx.profile.id, ctx.ev);
    return row ? { row } : { skip: 'this event has no viewer' };
}

const userOf = (row) => ({ id: String(row.platform_user_id ?? row.id), login: row.login || null, name: row.display_name || row.name || row.login || 'viewer', roles: [] });

export function groupActions({ ref, raise }) {
    const mk = (add) => ({
        type: add ? 'group.add' : 'group.remove', label: add ? 'Put a viewer in a group' : 'Take a viewer out of a group', target: 'server', group: 'Viewers',
        fields: [f('group', 'text', 'Group name, such as regulars'), WHO, VIEWER],
        templates: ['viewer'],
        help: add ? 'Groups are your own lists of viewers. Use the "In a group" condition to check them, and {user.groups} to show them. At most 30 groups.' : 'Nothing happens when the viewer is not in the group.',
        validate: validateGroupStep,
        async execute(step, ctx) {
            const gs = ref.groups;
            if (!gs || !(await gs.available())) return { status: 'failed', detail: 'groups start after the next CertiFried update (migration 484)' };
            const t = await targetViewer(ref, step, ctx);
            if (t.error) return { status: 'failed', detail: t.error };
            if (t.skip) return { status: 'skipped', detail: t.skip };
            const who = t.row.display_name || t.row.login || 'viewer';
            if (ctx.dryRun) return { status: 'dry', detail: `would ${add ? 'put' : 'take'} ${who} ${add ? 'in' : 'out of'} ${step.group}` };
            const r = add ? await gs.add(ctx.profile.id, step.group, t.row.id, ctx.automation?.name ? `automation ${ctx.automation.name}` : null) : await gs.remove(ctx.profile.id, step.group, t.row.id);
            if (r.error) return { status: 'failed', detail: r.error };
            const changed = add ? r.added : r.removed;
            if (changed && !ctx.test) {
                raise(ctx.profile.id, botEvent(add ? 'group.added' : 'group.removed', { platform: t.row.platform, user: userOf(t.row), message: step.group, metadata: { group: step.group } }));
            }
            return { status: 'ok', detail: changed ? `${who} ${add ? 'is now in' : 'is no longer in'} ${step.group}` : `${who} ${add ? 'was already in' : 'was not in'} ${step.group}` };
        },
    });
    return [mk(true), mk(false)];
}

export function groupCondition(ref) {
    return {
        type: 'group', label: 'In a group', help: 'The viewer of the event is, or is not, in one of your groups.',
        fields: [{ name: 'group', kind: 'text', label: 'Group name' },
            { name: 'op', kind: 'select', label: 'Is', options: ['in', 'not'], optionLabels: { in: 'In the group', not: 'Not in the group' }, default: 'in' }],
        validate(c, err) {
            const group = cleanGroup(c.group);
            if (!GROUP_NAME.test(group)) err('In a group: enter the group name.');
            return { type: 'group', group, op: c.op === 'not' ? 'not' : 'in' };
        },
        load: {
            key: 'groups',
            async fn({ ev, profileId }) {
                const gs = ref.groups;
                const viewers = ref.viewers();
                if (!gs || !viewers || !ev?.user?.id || !(await gs.available())) return null;
                const row = await viewers.service.ensureViewer(profileId, ev);
                return row ? await gs.groupsOf(profileId, row.id) : [];
            },
        },
        check(c, ev, ctx) {
            const list = ctx.loaded?.groups;
            if (!Array.isArray(list)) return { ok: c.op === 'not', detail: 'no viewer record to check' };
            const inIt = list.includes(c.group);
            return { ok: c.op === 'not' ? !inIt : inIt, detail: inIt ? `in ${c.group}` : `not in ${c.group}` };
        },
    };
}

export function groupVars(ref) {
    return {
        names: ['user.groups'],
        vars: [{ token: '{user.groups}', description: 'The groups the viewer is in, such as regulars, artists' }],
        async values({ ev, profileId, template }) {
            if (!/\{user\.groups\}/i.test(template || '')) return {};
            const gs = ref.groups;
            const viewers = ref.viewers();
            if (!gs || !viewers || !ev?.user?.id || !(await gs.available())) return { 'user.groups': '' };
            const row = await viewers.service.ensureViewer(profileId, ev);
            return { 'user.groups': row ? (await gs.groupsOf(profileId, row.id)).join(', ') : '' };
        },
    };
}

export default { createGroupStore, groupActions, groupCondition, groupVars, GROUP_NAME, GROUP_LIMITS, cleanGroup };
