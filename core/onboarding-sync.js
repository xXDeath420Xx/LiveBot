/*
 * Role panels -> Discord Onboarding questions (migration 552).
 *
 * A panel with "Also show in Discord Onboarding" on (reaction_role_panels.onboarding_sync) becomes one onboarding
 * question (more than 12 roles: "Name (1/2)", "(2/2)"), so a member can pick the same roles while joining, later in
 * Channels & Roles, or on the panel itself — they are the same roles, so all three stay in step.
 *
 * Ownership: onboarding_panel_prompts records the question ids the bot made. A sync only ever replaces or removes
 * those; every question the server made itself is kept exactly as it is, in its place. Question and answer ids are
 * reused (answers matched by role), so members' existing picks survive an edit. The bot never switches onboarding
 * on or off and never changes its default channels: that stays with the server's Onboarding settings.
 *
 * Discord does not always keep the ids it is given. A question of ours whose id is not on record is therefore known by
 * its title and roles (isPanelQuestion) and taken over: before 2026-12-29 a new copy was added every 30 minutes until
 * the server was full of them. Copies from then are left alone here; { removeCopies: true } takes them out.
 *
 * Discord's limits (learned from its API, 2026-12-21): at most 12 answers a question; only 4 questions may show
 * while joining (more go to Channels & Roles only); default channels and answers may only use what @everyone can
 * see. Roles that gate the server (autoroles, the verified/member role, anything with moderator powers, level-locked
 * answers) are never offered, and panels named like rules / verification / age gates are never turned into
 * questions: answering a question must not let anyone skip the server's own gate.
 *
 * Runs right after a panel change on the dashboard (scheduleOnboardingSync, debounced per server) and every
 * 30 minutes in the bot process (panels also change by slash command, timezone roles and auto-role categories).
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { resolveBotForGuild } from '../utils/bot-resolver.js';
import { getAutoroleConfig } from './autoroles.js';

export const MAX_OPTIONS = 12;
export const MAX_IN_ONBOARDING = 4;
export const GATE_PANEL = /rules|agree|verif|age ?gate|18\+|nsfw|adult/i;
export const GATE_ROLE_NAME = /^\W*(members?|verified|verify|unverified|new ?members?|rules? ?accepted)\W*$/i;
// administrator, manage server / roles / channels / messages / webhooks, kick, ban, timeout
export const MOD_PERMS = [3n, 5n, 28n, 4n, 13n, 29n, 1n, 2n, 40n].reduce((a, b) => a | (1n << b), 0n);

let seq = 0n;
/** A new snowflake for a question or answer the bot makes (Discord wants the client to pick them). */
export function newId(now = Date.now()) {
    seq = (seq + 1n) % 4000n;
    return String(((BigInt(now) - 1420070400000n) << 22n) + seq);
}

/** A panel's question title: "notification-roles" -> "Notification roles". */
export function questionTitle(name) {
    const t = String(name || 'Pick your roles').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90) || 'Pick your roles';
    return t.replace(/^([^A-Za-z]*)([a-z])/, (m, a, b) => a + b.toUpperCase());
}

/** Why a mapping's role cannot be an answer, or null. ctx: { roles: Map(id -> role), botTop, gate: Set }. */
export function whyNotAnswer(mapping, ctx) {
    const role = ctx.roles.get(String(mapping.role_id));
    if (!role) return 'deleted role';
    if (role.managed) return 'managed role';
    if (role.position >= ctx.botTop) return 'above the bot';
    if (ctx.gate.has(role.id)) return 'gate role';
    if (GATE_ROLE_NAME.test(role.name)) return 'gate-like name';
    if (BigInt(role.permissions || 0) & MOD_PERMS) return 'moderator permissions';
    if (Number(mapping.min_level) > 0) return 'needs a level';
    return null;
}

// A Unicode emoji (pictograph, flag, keycap), optionally with its modifiers: nothing with letters in it.
const UNICODE_EMOJI = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3)[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\uFE0F\u200D\u20E3]*$/u;

/**
 * A mapping's emoji as Discord's option fields, or none. Dropdown panels keep the menu value (rr_select_...) in
 * emoji_id, not an emoji, so anything that is neither a custom emoji of this server nor a Unicode emoji is left off.
 */
export function emojiFields(raw, emojis = null) {
    const e = String(raw || '').trim();
    if (!e) return {};
    const custom = e.match(/^<?(a?):?\w*:?(\d{15,})>?$/);
    // Discord refuses a custom emoji from another server; those answers just go without one.
    if (custom) return emojis && !emojis.has(custom[2]) ? {} : { emoji_id: custom[2], ...(custom[1] ? { emoji_animated: true } : {}) };
    return UNICODE_EMOJI.test(e) ? { emoji_name: e } : {};
}

/**
 * The questions for one panel, reusing the ids of the ones it had (`previous`: [{ part, prompt }] in API form).
 * Returns [{ part, prompt }] — empty when the panel is a gate or has no usable answer.
 */
export function panelPrompts(panel, mappings, ctx, previous = [], now = Date.now()) {
    if (GATE_PANEL.test(panel.panel_name || '')) return [];
    const seen = new Set();
    const rows = [];
    for (const m of mappings) {
        if (whyNotAnswer(m, ctx) || seen.has(String(m.role_id))) continue;
        seen.add(String(m.role_id));
        rows.push(m);
    }
    const parts = [];
    for (let i = 0; i < rows.length; i += MAX_OPTIONS) parts.push(rows.slice(i, i + MAX_OPTIONS));
    const title = questionTitle(panel.panel_name);
    return parts.map((chunk, k) => {
        const prev = previous.find((p) => Number(p.part) === k)?.prompt;
        const prevOpt = new Map((prev?.options || []).map((o) => [String(o.role_ids?.[0]), o.id]));
        return {
            part: k,
            prompt: {
                id: prev?.id || newId(now),
                type: 0,
                title: parts.length > 1 ? `${title} (${k + 1}/${parts.length})` : title,
                single_select: panel.panel_mode === 'unique' && parts.length === 1,
                required: false,
                in_onboarding: true,
                options: chunk.map((m) => ({
                    id: prevOpt.get(String(m.role_id)) || newId(now),
                    title: String(m.label || ctx.roles.get(String(m.role_id)).name).slice(0, 50),
                    description: null,
                    emoji_id: null, emoji_name: null, emoji_animated: false,
                    ...emojiFields(m.emoji_id, ctx.emojis),
                    role_ids: [String(m.role_id)],
                    channel_ids: [],
                })),
            },
        };
    });
}

/** A question as Discord's GET returns it -> the form its PUT takes. */
export function toApiPrompt(p) {
    return {
        id: p.id, type: p.type ?? 0, title: p.title, single_select: !!p.single_select, required: !!p.required, in_onboarding: p.in_onboarding !== false,
        options: (p.options || []).map((o) => ({
            id: o.id, title: o.title, description: o.description || null,
            emoji_id: o.emoji?.id || o.emoji_id || null,
            emoji_name: o.emoji?.id ? null : (o.emoji?.name || o.emoji_name || null),
            emoji_animated: !!(o.emoji?.animated || o.emoji_animated),
            role_ids: [...(o.role_ids || [])].map(String), channel_ids: [...(o.channel_ids || [])].map(String),
        })),
    };
}

/**
 * The full question list: the server's own questions unchanged and in place, then the panels' in panel order.
 * Ours show while joining until MAX_IN_ONBOARDING questions do; the rest are Channels & Roles only.
 */
export function assemble(current, ownedIds, ours) {
    const theirs = current.filter((p) => !ownedIds.has(String(p.id))).map(toApiPrompt);
    let shown = theirs.filter((p) => p.in_onboarding).length;
    const mine = ours.map((p) => ({ ...p, in_onboarding: shown++ < MAX_IN_ONBOARDING }));
    return [...theirs, ...mine];
}

const words = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** Is this question (API form) the one a panel makes? Its title, and answers that give that panel's roles and nothing else. */
export function isPanelQuestion(prompt, title, roleIds) {
    return words(prompt.title) === words(title) && prompt.options.length > 0
        && prompt.options.every((o) => !o.channel_ids.length && o.role_ids.length > 0 && o.role_ids.every((id) => roleIds.has(String(id))));
}

const answerRoles = (prompt) => prompt.options.flatMap((o) => o.role_ids.map(String)).sort().join();

const comparable = (prompts) => JSON.stringify(prompts.map((p) => ({ ...p, options: p.options.map((o) => ({ ...o, emoji_name: o.emoji_id ? null : o.emoji_name })) })));

/** Roles that gate the server, from its own settings. */
export async function gateRoles(guildId, db = pool) {
    const gate = new Set();
    const ar = await getAutoroleConfig(guildId).catch(() => null);
    [...(ar?.roles || []), ar?.legacyRoleId].filter(Boolean).forEach((r) => gate.add(String(r)));
    for (const sql of [
        'SELECT verified_role_id a, unverified_role_id b FROM verify_config WHERE guild_id = ?',
        'SELECT verification_role_id a, NULL b FROM join_gate_config WHERE guild_id = ?',
        'SELECT verified_role_id a, NULL b FROM invite_policy WHERE guild_id = ?',
        'SELECT auto_role_id a, NULL b FROM welcome_settings WHERE guild_id = ?',
    ]) {
        try { const [rows] = await db.query(sql, [guildId]); for (const r of rows) [r.a, r.b].filter(Boolean).forEach((x) => gate.add(String(x))); } catch { /* table not there */ }
    }
    return gate;
}

async function saveState(db, guildId, ok, message) {
    await db.execute(
        `INSERT INTO onboarding_sync_state (guild_id, synced_at, ok, message) VALUES (?, NOW(), ?, ?)
         ON DUPLICATE KEY UPDATE synced_at = NOW(), ok = VALUES(ok), message = VALUES(message)`,
        [guildId, ok ? 1 : 0, String(message || '').slice(0, 255)]).catch(() => {});
}

const codesOf = (body) => JSON.stringify(body?.errors || body || {}).match(/[A-Z_]{8,}/g) || [];

/** Discord's refusal in words. */
function refusal(res) {
    if (res?.status === 403) return 'the bot needs Manage Server and Manage Roles to edit onboarding';
    if ((res?.body?.errors?.prompts?._errors || []).some((e) => e.code === 'BASE_TYPE_MAX_LENGTH')) {
        return 'the server already has as many onboarding questions as Discord allows. Remove some in Server Settings > Onboarding';
    }
    return `Discord refused the questions: ${codesOf(res?.body).join(', ') || res?.status}`;
}

async function recordQuestions(db, guildId, rows) {
    await db.execute('DELETE FROM onboarding_panel_prompts WHERE guild_id = ?', [guildId]);
    for (const r of rows) await db.execute('INSERT INTO onboarding_panel_prompts (guild_id, prompt_id, panel_id, part) VALUES (?, ?, ?, ?)', r);
}

const REASON = 'CertiFried: role panels shown in onboarding';

/**
 * The questions this sync made, from Discord's audit log (it goes back 45 days): made by the bot, with the reason only this sync gives, and
 * not changed by anybody else since. A question somebody made by hand, here or on the dashboard's own onboarding page, is never among them.
 * Empty when the bot may not read the audit log.
 */
async function madeByThisSync(call, guildId, botId) {
    const entries = async (type) => {
        const out = [];
        for (let before = ''; out.length < 1000;) {
            const r = await call(`/guilds/${guildId}/audit-logs?action_type=${type}&limit=100${before && `&before=${before}`}`);
            const page = r.status === 200 && Array.isArray(r.body?.audit_log_entries) ? r.body.audit_log_entries : null;
            if (!page) return null;
            out.push(...page);
            if (page.length < 100) break;
            before = page.at(-1).id;
        }
        return out;
    };
    const [made, changed] = [await entries(163), await entries(164)];   // ONBOARDING_PROMPT_CREATE, ONBOARDING_PROMPT_UPDATE
    if (!made || !changed) return new Set();
    const touched = new Set(changed.filter((e) => String(e.user_id) !== String(botId) || e.reason !== REASON).map((e) => String(e.target_id)));
    return new Set(made.filter((e) => String(e.user_id) === String(botId) && e.reason === REASON).map((e) => String(e.target_id)).filter((id) => !touched.has(id)));
}

/**
 * Bring one server's onboarding in line with its panels. deps: db, bot ({ rest(path, init) } from
 * utils/bot-resolver.js resolveBotForGuild), now. Returns { ok, changed, message }.
 * removeCopies: also take out further copies of our own questions (a one-time repair, never done by the regular pass), and the ones whose
 * panel was renamed since, which only Discord's audit log still knows as ours.
 * dryRun: write nothing anywhere; the result carries plan: { keep, remove }.
 */
export async function syncGuildOnboarding(guildId, { db = pool, bot = null, now = Date.now(), log = logger, gate = null, removeCopies = false, dryRun = false } = {}) {
    const [panels] = await db.query('SELECT id, panel_name, panel_mode, onboarding_sync FROM reaction_role_panels WHERE guild_id = ? ORDER BY id', [guildId]);
    const [owned] = await db.query('SELECT prompt_id, panel_id, part FROM onboarding_panel_prompts WHERE guild_id = ?', [guildId]);
    const synced = panels.filter((p) => Number(p.onboarding_sync) === 1);
    if (!synced.length && !owned.length) return { ok: true, changed: false, message: 'no panel is shown in onboarding' };

    const keep = async (ok, message) => { if (!dryRun) await saveState(db, guildId, ok, message); };
    const b = bot || await resolveBotForGuild(guildId, { db });
    const call = async (path, init) => {
        const r = await fetch(`https://discord.com/api/v10${path}`, {
            ...init, headers: { Authorization: `Bot ${b.token}`, 'Content-Type': 'application/json', 'X-Audit-Log-Reason': REASON, ...(init?.headers || {}) },
        });
        const text = await r.text();
        return { status: r.status, body: text ? JSON.parse(text) : null };
    };
    const [onb, guild, member] = await Promise.all([
        call(`/guilds/${guildId}/onboarding`), call(`/guilds/${guildId}`), call(`/guilds/${guildId}/members/${b.botId}`),
    ]);
    if (onb.status !== 200 || guild.status !== 200) {
        const message = onb.status === 403 || guild.status === 403 ? 'the bot needs Manage Server to edit onboarding' : `Discord answered ${onb.status}/${guild.status}`;
        await keep(false, message);
        return { ok: false, changed: false, message };
    }
    // Without the bot's own roles every role looks out of its reach, and all of its questions would be taken away.
    if (member.status !== 200 || !Array.isArray(member.body?.roles)) {
        const message = 'Discord did not say which roles the bot has, so nothing was changed. It is tried again within 30 minutes';
        await keep(false, message);
        return { ok: false, changed: false, message };
    }
    const roles = new Map(guild.body.roles.map((r) => [r.id, r]));
    const botTop = Math.max(0, ...member.body.roles.map((id) => roles.get(id)?.position || 0));
    const ctx = { roles, botTop, gate: gate || await gateRoles(guildId, db), emojis: new Set((guild.body.emojis || []).map((e) => String(e.id))) };
    const [maps] = synced.length
        ? await db.query(`SELECT panel_id, role_id, emoji_id, label, min_level FROM reaction_role_mappings WHERE panel_id IN (${synced.map(() => '?').join(',')}) ORDER BY panel_id, id`, synced.map((p) => p.id))
        : [[]];

    const current = onb.body.prompts || [];
    const before = current.map(toApiPrompt);
    const byId = new Map(before.map((p) => [String(p.id), p]));
    const ownedIds = new Set(owned.map((o) => String(o.prompt_id)));
    const rows = [];
    const ours = [];
    const copies = [];
    const made = removeCopies ? await madeByThisSync(call, guildId, b.botId) : new Set();
    let takenOver = 0;
    for (const p of synced) {
        const mappings = maps.filter((m) => Number(m.panel_id) === Number(p.id));
        const roleIds = new Set(mappings.map((m) => String(m.role_id)));
        const previous = owned.filter((o) => Number(o.panel_id) === Number(p.id) && byId.has(String(o.prompt_id))).map((o) => ({ part: o.part, prompt: byId.get(String(o.prompt_id)) }));
        for (const q of panelPrompts(p, mappings, ctx, previous, now)) {
            const same = before.filter((c) => !ownedIds.has(String(c.id)) && isPanelQuestion(c, q.prompt.title, roleIds));
            same.push(...before.filter((c) => made.has(String(c.id)) && !ownedIds.has(String(c.id)) && !same.includes(c) && answerRoles(c) === answerRoles(q.prompt)));   // renamed since
            // Not on record, but there: take that one over instead of adding another.
            if (same.length && !previous.some((x) => Number(x.part) === q.part)) {
                const mine = same.shift();
                previous.push({ part: q.part, prompt: mine });
                ownedIds.add(String(mine.id));
                takenOver++;
            }
            copies.push(...same);
        }
        for (const q of panelPrompts(p, mappings, ctx, previous, now)) {
            ours.push(q.prompt);
            rows.push([guildId, q.prompt.id, p.id, q.part]);
        }
    }
    copies.push(...before.filter((c) => made.has(String(c.id)) && !ours.some((o) => String(o.id) === String(c.id))));
    if (removeCopies) copies.forEach((c) => ownedIds.add(String(c.id)));
    let prompts = assemble(current, ownedIds, ours);
    if (dryRun) {
        const line = (q) => ({ id: q.id, title: q.title, answers: q.options.length, joining: q.in_onboarding });
        return { ok: true, changed: false, message: 'dry run', plan: { keep: prompts.map(line), remove: before.filter((b) => !prompts.some((q) => q.id === b.id)).map(line) } };
    }
    if (comparable(prompts) === comparable(before)) {
        if (takenOver) await recordQuestions(db, guildId, rows);
        await saveState(db, guildId, true, `${ours.length} question${ours.length === 1 ? '' : 's'} from panels, up to date`);
        return { ok: true, changed: false, enabled: !!onb.body.enabled, message: 'up to date' };
    }
    const notes = [];
    let res = null;
    let wrote = false;
    for (let attempt = 0; attempt < 8; attempt++) {
        // A retry that came back to what Discord already holds: nothing to write.
        if (attempt && comparable(prompts) === comparable(before)) { res = { status: 200, body: { prompts: current } }; break; }
        res = await call(`/guilds/${guildId}/onboarding`, { method: 'PUT', body: JSON.stringify({ prompts, default_channel_ids: onb.body.default_channel_ids, enabled: onb.body.enabled, mode: onb.body.mode }) });
        if (res.status === 200) { wrote = true; break; }
        const codes = codesOf(res.body);
        const mine = prompts.filter((q) => ours.some((o) => o.id === q.id));
        if (codes.includes('TOO_MANY_ONBOARDING_PROMPTS') && mine.length) {
            const shownMine = mine.filter((q) => q.in_onboarding);
            if (shownMine.length) { shownMine[shownMine.length - 1].in_onboarding = false; notes.push('one more question moved to Channels & Roles only'); continue; }
            const drop = mine[mine.length - 1];
            prompts = prompts.filter((q) => q.id !== drop.id);
            notes.push(`"${drop.title}" left out (Discord's question limit)`);
            const i = rows.findIndex((r) => r[1] === drop.id); if (i >= 0) rows.splice(i, 1);
            continue;
        }
        if (codes.some((c) => /EMOJI/.test(c))) {
            prompts.forEach((q) => { if (ours.some((o) => o.id === q.id)) q.options.forEach((o) => { o.emoji_id = null; o.emoji_name = null; o.emoji_animated = false; }); });
            notes.push('emojis left off (Discord would not take them)');
            continue;
        }
        break;
    }
    if (res?.status !== 200) {
        const message = refusal(res);
        await saveState(db, guildId, false, message);
        log.warn('[OnboardingSync] refused', { guildId, status: res?.status, codes: codesOf(res?.body) });
        return { ok: false, changed: false, message };
    }
    // Record the questions Discord now holds: under the id we gave, or the one it chose instead.
    const held = (res.body.prompts || []).map(toApiPrompt);
    const notOurs = new Set(prompts.filter((q) => !ours.some((o) => o.id === q.id)).map((q) => String(q.id)));
    const recorded = [];
    for (const [, id, panelId, part] of rows) {
        const sent = ours.find((o) => o.id === id);
        const roleIds = new Set(sent.options.flatMap((o) => o.role_ids));
        const kept = held.find((k) => String(k.id) === String(id))
            || held.find((k) => !notOurs.has(String(k.id)) && !recorded.some((x) => x[1] === String(k.id)) && isPanelQuestion(k, sent.title, roleIds));
        if (kept) recorded.push([guildId, String(kept.id), panelId, part]);
    }
    await recordQuestions(db, guildId, recorded);
    const message = `${rows.length} question${rows.length === 1 ? '' : 's'} from panels ${wrote ? 'saved' : 'up to date'}${notes.length ? ` (${notes.join('; ')})` : ''}`;
    await saveState(db, guildId, true, message);
    if (wrote) log.info('[OnboardingSync] saved', { guildId, questions: rows.length, notes });
    return { ok: true, changed: wrote, enabled: !!onb.body.enabled, message };
}

const timers = new Map();
/** After a panel change: sync that server a few seconds later (several quick edits make one sync). Never throws. */
export function scheduleOnboardingSync(guildId, delayMs = 4000) {
    if (!guildId) return;
    clearTimeout(timers.get(guildId));
    const t = setTimeout(() => {
        timers.delete(guildId);
        syncGuildOnboarding(String(guildId)).catch((err) => logger.warn('[OnboardingSync] failed', { guildId, error: err?.message }));
    }, delayMs);
    t.unref?.();
    timers.set(guildId, t);
}

let reconcileTask = null;
/** Bot process: every 30 minutes, every server with a panel shown in onboarding (or questions still to remove). */
export function startOnboardingReconcile({ intervalMs = 30 * 60_000, db = pool } = {}) {
    if (reconcileTask) return reconcileTask;
    const pass = async () => {
        let guilds = [];
        try {
            [guilds] = await db.query(`SELECT DISTINCT guild_id FROM reaction_role_panels WHERE onboarding_sync = 1
                                       UNION SELECT DISTINCT guild_id FROM onboarding_panel_prompts`);
        } catch (err) { if (err?.code !== 'ER_BAD_FIELD_ERROR' && err?.code !== 'ER_NO_SUCH_TABLE') logger.warn('[OnboardingSync] reconcile read failed', { error: err?.message }); return; }
        for (const g of guilds) {
            await syncGuildOnboarding(String(g.guild_id), { db }).catch((err) => logger.warn('[OnboardingSync] reconcile failed', { guildId: g.guild_id, error: err?.message }));
        }
    };
    const first = setTimeout(pass, 120_000); first.unref?.();
    reconcileTask = setInterval(pass, intervalMs); reconcileTask.unref?.();
    return reconcileTask;
}
export function stopOnboardingReconcile() { if (reconcileTask) { clearInterval(reconcileTask); reconcileTask = null; } }

export default { syncGuildOnboarding, scheduleOnboardingSync, startOnboardingReconcile, stopOnboardingReconcile, panelPrompts, assemble, toApiPrompt, isPanelQuestion };
