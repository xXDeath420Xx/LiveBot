// Time zone roles: a reusable reaction-role preset.
//
// One dropdown panel (one role at a time) with a role per time zone, plus a "Remove my time zone
// role" option. It is an ordinary reaction_role_panels row, so the existing select handler gives and
// takes the roles; this module adds what a time zone panel needs on top:
//
//   - a curated zone catalogue (IANA zones under DST-proof names, never fixed offsets);
//   - applyTimezonePreset(): create the missing roles (neutral, not hoisted, not mentionable, no
//     permissions, placed just below the bot's highest role), reuse roles that already exist by name,
//     then create or update the panel. Applying twice creates nothing new;
//   - option descriptions with each zone's CURRENT UTC offset and local time, refreshed by
//     jobs/timezone-roles-refresh.js through the same refreshPanelMessage the dashboard uses;
//   - sync with core/timezone-manager.js both ways: picking a zone role saves that zone for
//     /timezone (unless the member's saved zone already means the same thing), and /timezone set
//     gives the matching role in every server where the preset is installed (not when the member
//     keeps their zone private). Taking the role off never clears the saved zone.
//
// Tables (migration 508): timezone_role_presets (one per guild) and timezone_role_preset_zones
// (role ↔ IANA zone). reaction_role_panels.clear_option_label adds the "remove" option.
import moment from 'moment-timezone';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { refuseNewRewards } from './reward-roles.js';

/** Discord allows 25 dropdown options; one is "Remove my time zone role". */
export const MAX_PRESET_ZONES = 24;
export const PANEL_TITLE = 'Time zone';
export const PANEL_PLACEHOLDER = 'Pick your time zone';
export const CLEAR_LABEL = 'Remove my time zone role';
export const PANEL_DESCRIPTION =
    'Pick where you are so people know your local time. ' +
    'Removing the role keeps the zone you saved for /timezone; `/timezone me reset` deletes that.';
/** Discord's "grey" role colour: neutral, so the zone roles never take over a member's name colour. */
export const ROLE_COLOR = 0x99AAB5;
export const MAX_LABEL = 80;

/**
 * The catalogue the dashboard offers, west to east. `preset: true` marks the 24 applied by default,
 * covering the Americas, Europe, Africa, the Middle East, South Asia, East Asia and Oceania.
 */
export const ZONE_CATALOGUE = [
    { key: 'hawaii', label: 'Hawaii', zone: 'Pacific/Honolulu', preset: true },
    { key: 'alaska', label: 'Alaska', zone: 'America/Anchorage', preset: true },
    { key: 'us_pacific', label: 'Pacific Time (US/Canada)', zone: 'America/Los_Angeles', preset: true },
    { key: 'us_mountain', label: 'Mountain Time (US/Canada)', zone: 'America/Denver', preset: true },
    { key: 'arizona', label: 'Arizona', zone: 'America/Phoenix', preset: true },
    { key: 'us_central', label: 'Central Time (US/Canada)', zone: 'America/Chicago', preset: true },
    { key: 'mexico', label: 'Mexico (Central)', zone: 'America/Mexico_City', preset: true },
    { key: 'us_eastern', label: 'Eastern Time (US/Canada)', zone: 'America/New_York', preset: true },
    { key: 'atlantic', label: 'Atlantic Time (Canada)', zone: 'America/Halifax', preset: true },
    { key: 'newfoundland', label: 'Newfoundland', zone: 'America/St_Johns' },
    { key: 'chile', label: 'Chile', zone: 'America/Santiago' },
    { key: 'brazil_argentina', label: 'Brazil / Argentina', zone: 'America/Sao_Paulo', preset: true },
    { key: 'utc', label: 'UTC / Iceland / Ghana', zone: 'Atlantic/Reykjavik' },
    { key: 'uk_ireland', label: 'UK / Ireland', zone: 'Europe/London', preset: true },
    { key: 'west_africa', label: 'West Africa', zone: 'Africa/Lagos', preset: true },
    { key: 'central_europe', label: 'Central Europe', zone: 'Europe/Berlin', preset: true },
    { key: 'south_africa', label: 'South Africa', zone: 'Africa/Johannesburg', preset: true },
    { key: 'eastern_europe', label: 'Eastern Europe', zone: 'Europe/Helsinki', preset: true },
    { key: 'turkey_moscow_arabia', label: 'Turkey / Moscow / Saudi Arabia', zone: 'Europe/Istanbul', preset: true },
    { key: 'east_africa', label: 'East Africa', zone: 'Africa/Nairobi' },
    { key: 'iran', label: 'Iran', zone: 'Asia/Tehran' },
    { key: 'gulf', label: 'Gulf (UAE / Oman)', zone: 'Asia/Dubai', preset: true },
    { key: 'pakistan', label: 'Pakistan', zone: 'Asia/Karachi', preset: true },
    { key: 'india', label: 'India', zone: 'Asia/Kolkata', preset: true },
    { key: 'nepal', label: 'Nepal', zone: 'Asia/Kathmandu' },
    { key: 'bangladesh', label: 'Bangladesh', zone: 'Asia/Dhaka' },
    { key: 'southeast_asia', label: 'Southeast Asia (Bangkok / Jakarta)', zone: 'Asia/Bangkok', preset: true },
    { key: 'china_sg_ph', label: 'China / Singapore / Philippines', zone: 'Asia/Shanghai', preset: true },
    { key: 'australia_west', label: 'Australia West', zone: 'Australia/Perth' },
    { key: 'japan_korea', label: 'Japan / Korea', zone: 'Asia/Tokyo', preset: true },
    { key: 'australia_central', label: 'Australia Central', zone: 'Australia/Adelaide' },
    { key: 'queensland', label: 'Queensland', zone: 'Australia/Brisbane' },
    { key: 'australia_east', label: 'Australia East', zone: 'Australia/Sydney', preset: true },
    { key: 'new_zealand', label: 'New Zealand', zone: 'Pacific/Auckland', preset: true },
];

export const DEFAULT_ZONES = ZONE_CATALOGUE.filter(z => z.preset).map(({ key, label, zone }) => ({ key, label, zone }));

// ── Offsets and labels ───────────────────────────────────────────────────────

/** 330 → "UTC+05:30", -480 → "UTC-08:00", 0 → "UTC+00:00". */
export function formatOffset(minutes) {
    const sign = minutes < 0 ? '-' : '+';
    const abs = Math.abs(minutes);
    return `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/** The option description: the zone's offset and local time at `now`, e.g. "UTC-07:00 · 5:00 AM Wed". */
export function describeZone(zone, now = new Date()) {
    const m = moment(now).tz(zone);
    return `${formatOffset(m.utcOffset())} · ${m.format('h:mm A ddd')}`;
}

/** Offsets on the 1st and 15th of every month of `now`'s year: a zone's DST rules for that year. */
function offsetProfile(zone, now = new Date()) {
    const year = new Date(now).getUTCFullYear();
    const out = [];
    for (let month = 0; month < 12; month++) {
        for (const day of [1, 15]) out.push(moment(Date.UTC(year, month, day, 12)).tz(zone).utcOffset());
    }
    return out.join(',');
}

/** Same offsets all year (Europe/Paris ≡ Europe/Berlin, America/Toronto ≡ America/New_York). */
export function zonesEquivalent(a, b, now = new Date()) {
    if (!a || !b) return false;
    if (a === b) return true;
    if (!moment.tz.zone(a) || !moment.tz.zone(b)) return false;
    return offsetProfile(a, now) === offsetProfile(b, now);
}

/** The preset entry a saved zone belongs to: the same IANA zone first, else one with the same rules. */
export function matchPresetZone(userZone, zones, now = new Date()) {
    if (!userZone || !zones?.length) return null;
    return zones.find(z => z.zone === userZone)
        || zones.find(z => zonesEquivalent(z.zone, userZone, now))
        || null;
}

/**
 * Validate a zone list from the dashboard: catalogue keys, or `{ label, zone }` rows (labels edited, or
 * zones the catalogue lacks). Duplicate zones and labels are refused, as is anything past 24.
 * @returns {{ zones: Array<{key?:string,label:string,zone:string}>, errors: string[] }}
 */
export function normaliseZoneList(input) {
    const errors = [];
    const zones = [];
    const list = Array.isArray(input) ? input : [];
    if (!list.length) errors.push('Pick at least one time zone.');
    for (const item of list) {
        const base = typeof item === 'string' ? ZONE_CATALOGUE.find(z => z.key === item) : null;
        if (typeof item === 'string' && !base) { errors.push(`Unknown zone "${item}".`); continue; }
        const zone = String(base?.zone ?? item?.zone ?? '').trim();
        const label = String((typeof item === 'object' && item?.label) || base?.label || '').trim().replace(/\s+/g, ' ');
        if (!moment.tz.zone(zone)) { errors.push(`"${zone || '(empty)'}" is not an IANA time zone.`); continue; }
        if (!label) { errors.push(`${zone} needs a name.`); continue; }
        if (label.length > MAX_LABEL) { errors.push(`"${label.slice(0, 30)}…" is longer than ${MAX_LABEL} characters.`); continue; }
        if (zones.some(z => z.label.toLowerCase() === label.toLowerCase())) { errors.push(`"${label}" is listed twice.`); continue; }
        if (zones.some(z => z.zone === zone)) { errors.push(`${zone} is listed twice.`); continue; }
        const key = base?.key ?? ZONE_CATALOGUE.find(z => z.zone === zone)?.key;
        zones.push({ ...(key ? { key } : {}), label, zone });
    }
    if (zones.length > MAX_PRESET_ZONES) {
        errors.push(`Discord allows ${MAX_PRESET_ZONES} zones on one panel (plus the remove option); you picked ${zones.length}.`);
    }
    return { zones, errors };
}

// ── Storage ──────────────────────────────────────────────────────────────────

/** The DB side, injectable so the logic is testable without a database. */
export function dbStore(db = pool) {
    return {
        async getPreset(guildId) {
            const [rows] = await db.execute('SELECT * FROM timezone_role_presets WHERE guild_id = ?', [guildId]);
            return rows[0] || null;
        },
        async getPresetByPanel(panelId) {
            const [rows] = await db.execute('SELECT * FROM timezone_role_presets WHERE panel_id = ?', [panelId]);
            return rows[0] || null;
        },
        async listPresets() {
            const [rows] = await db.execute('SELECT * FROM timezone_role_presets ORDER BY guild_id');
            return rows;
        },
        async getZones(guildId) {
            const [rows] = await db.execute(
                'SELECT role_id, zone, label, position FROM timezone_role_preset_zones WHERE guild_id = ? ORDER BY position, label',
                [guildId]);
            return rows;
        },
        async savePreset(guildId, panelId, zones) {
            await db.execute(
                `INSERT INTO timezone_role_presets (guild_id, panel_id) VALUES (?, ?)
                 ON DUPLICATE KEY UPDATE panel_id = VALUES(panel_id)`, [guildId, panelId]);
            await db.execute('DELETE FROM timezone_role_preset_zones WHERE guild_id = ?', [guildId]);
            for (const [i, z] of zones.entries()) {
                await db.execute(
                    'INSERT INTO timezone_role_preset_zones (guild_id, role_id, zone, label, position) VALUES (?, ?, ?, ?, ?)',
                    [guildId, z.role_id, z.zone, z.label, i]);
            }
        },
        async touchRefresh(guildId) {
            await db.execute('UPDATE timezone_role_presets SET last_refresh_at = NOW() WHERE guild_id = ?', [guildId]);
        },
        async getPanel(panelId) {
            const [rows] = await db.execute('SELECT * FROM reaction_role_panels WHERE id = ?', [panelId]);
            return rows[0] || null;
        },
        async createPanel({ guildId, channelId }) {
            const [r] = await db.execute(
                `INSERT INTO reaction_role_panels
                   (guild_id, channel_id, message_id, panel_name, description, embed_color, panel_mode,
                    interaction_type, max_selections, placeholder_text, clear_option_label)
                 VALUES (?, ?, NULL, ?, ?, ?, 'unique', 'select_menu', 1, ?, ?)`,
                [guildId, channelId, PANEL_TITLE, PANEL_DESCRIPTION, '#99AAB5', PANEL_PLACEHOLDER, CLEAR_LABEL]);
            return r.insertId;
        },
        /** The panel settings the preset relies on (an admin's title, text and colour edits are kept). */
        async enforcePanelShape(panelId) {
            await db.execute(
                `UPDATE reaction_role_panels SET panel_mode = 'unique', interaction_type = 'select_menu',
                    max_selections = 1, clear_option_label = COALESCE(clear_option_label, ?) WHERE id = ?`,
                [CLEAR_LABEL, panelId]);
        },
        async getMappings(panelId) {
            const [rows] = await db.execute('SELECT * FROM reaction_role_mappings WHERE panel_id = ? ORDER BY id ASC', [panelId]);
            return rows;
        },
        /** Make the panel's mappings exactly `rows` ({role_id,label,description}), in that order. */
        async syncMappings(panelId, rows) {
            const [current] = await db.execute('SELECT id, role_id FROM reaction_role_mappings WHERE panel_id = ? ORDER BY id ASC', [panelId]);
            const wanted = rows.map(r => r.role_id);
            const inOrder = current.map(c => c.role_id).join(',') === wanted.join(',');
            if (!inOrder) {
                // Dropdown order follows mapping ids, so a changed list is rewritten in zone order.
                await db.execute('DELETE FROM reaction_role_mappings WHERE panel_id = ?', [panelId]);
                for (const r of rows) {
                    await db.execute(
                        'INSERT INTO reaction_role_mappings (panel_id, role_id, emoji_id, label, description, button_style) VALUES (?, ?, NULL, ?, ?, ?)',
                        [panelId, r.role_id, r.label, r.description, 'secondary']);
                }
                return;
            }
            for (const r of rows) {
                await db.execute('UPDATE reaction_role_mappings SET label = ?, description = ? WHERE panel_id = ? AND role_id = ?',
                    [r.label, r.description, panelId, r.role_id]);
            }
        },
        async updateDescriptions(panelId, rows) {
            for (const r of rows) {
                await db.execute('UPDATE reaction_role_mappings SET description = ? WHERE panel_id = ? AND role_id = ?',
                    [r.description, panelId, r.role_id]);
            }
        },
    };
}

// ── Discord side ─────────────────────────────────────────────────────────────

/**
 * The single move that puts one role under the bot: the position just below the bot's highest role. Ties
 * sort older roles first, so it lands right under the role already holding that position (usually one of
 * the bot's own roles). Discord refuses a
 * bot any position at or above its own highest role, and a bulk renumbering that would need room above
 * the bot (24 new roles at position 1 under a bot at 43) is refused outright; a single move is accepted
 * and Discord then renumbers the list itself, keeping every other role's order.
 * @returns {{role: string, position: number} | null} null when there is no room or nothing to do
 */
export function planRoleMove({ roles, botTopPosition, roleId }) {
    const target = botTopPosition - 1;
    if (target < 1) return null; // nothing but @everyone below the bot
    const role = roles.find(r => r.id === roleId);
    if (!role || role.position >= botTopPosition) return null;
    // Already directly under the bot's highest role (only other roles at the target sit above it)?
    const above = roles.filter(r => r.position > role.position && r.position < botTopPosition);
    if (role.position === target && above.length === 0) return null;
    return { role: roleId, position: target };
}

/** Discord's display order, top first: position, then older (smaller id) first among ties. */
export function displayOrder(roles) {
    return [...roles].sort((a, b) => b.position - a.position || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
}

/**
 * Are `roleIds` already where placeRolesUnderBot would put them: the first at the position just below the
 * bot's highest role (or right under the older roles holding that position), the rest following it in
 * order? Then a re-sync has nothing to move.
 */
export function rolesAlreadyPlaced({ roles, botTopPosition, roleIds }) {
    const target = botTopPosition - 1;
    const byId = new Map(roles.map(r => [r.id, r]));
    const first = byId.get(roleIds[0]);
    if (!first) return false;
    const older = (a, b) => BigInt(a.id) < BigInt(b.id);
    const atTarget = roles.filter(r => r.position === target && r.id !== first.id);
    const inPlace = first.position === target
        ? atTarget.every(r => older(r, first))
        : first.position === target - 1 && atTarget.length > 0 && atTarget.every(r => older(r, first));
    if (!inPlace) return false;
    const order = displayOrder(roles.filter(r => r.position < botTopPosition)).map(r => r.id);
    const at = order.indexOf(first.id);
    return roleIds.every((id, k) => order[at + k] === id);
}

/**
 * Move `roleIds` under the bot's roles, first id highest: one move each, last id first, re-reading the
 * positions in between because Discord renumbers after every move.
 * @returns {Promise<{moved: number, error: string|null}>}
 */
export async function placeRolesUnderBot(guild, roleIds) {
    let moved = 0;
    try {
        await guild.roles.fetch();
        const me = await guild.members.fetchMe();
        if (rolesAlreadyPlaced({
            roles: [...guild.roles.cache.values()].map(r => ({ id: r.id, position: r.position })),
            botTopPosition: me.roles.highest.position, roleIds,
        })) return { moved: 0, error: null };
    } catch (err) {
        return { moved: 0, error: err.message };
    }
    for (const id of [...roleIds].reverse()) {
        try {
            await guild.roles.fetch();
            const me = await guild.members.fetchMe();
            const move = planRoleMove({
                roles: [...guild.roles.cache.values()].map(r => ({ id: r.id, position: r.position })),
                botTopPosition: me.roles.highest.position,
                roleId: id,
            });
            if (!move) continue;
            await guild.roles.setPositions([move]);
            moved++;
        } catch (err) {
            // The roles work wherever they are below the bot; report rather than undo.
            logger.warn(`[TimezoneRoles] Could not move zone role ${id} under the bot in ${guild.id}: ${err.message}`);
            return { moved, error: err.message };
        }
    }
    return { moved, error: null };
}

function roleList(guild) {
    return [...guild.roles.cache.values()];
}

/**
 * Find or create one role per zone. A role the preset recorded earlier is reused by id (even if an admin
 * renamed it), else a role with the zone's exact name (case-insensitive), else a new one.
 */
export async function ensureZoneRoles(guild, zones, { knownByZone = new Map(), reason = 'Time zone roles preset', placeAll = false, mayTake = null } = {}) {
    const created = [];
    const reused = [];
    const out = [];
    const byName = new Map();
    for (const r of roleList(guild).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))) {
        const k = r.name.toLowerCase();
        if (!byName.has(k)) byName.set(k, r);
    }
    const known = (z) => guild.roles.cache.get(knownByZone.get(z.zone) || '');
    // Whoever applies the preset writes the names, so a role that is only taken by its name could be any role of the server.
    const taken = zones.filter((z) => !known(z)).map((z) => byName.get(z.label.toLowerCase())?.id).filter(Boolean);
    const no = taken.length ? await mayTake(taken) : null;
    if (no) return { refused: no };
    for (const z of zones) {
        let role = known(z) || byName.get(z.label.toLowerCase());
        if (role) {
            reused.push(role);
        } else {
            role = await guild.roles.create({
                name: z.label, colors: { primaryColor: ROLE_COLOR }, hoist: false, mentionable: false, permissions: [], reason,
            });
            byName.set(z.label.toLowerCase(), role);
            created.push(role);
        }
        out.push({ ...z, role_id: role.id, role });
    }

    // New roles go under the bot's roles. placeAll (Re-sync) moves every preset role back there, in list
    // order, including any an admin moved; a plain apply leaves existing roles where they are.
    const toPlace = placeAll ? out.map(z => z.role_id) : created.map(r => r.id);
    const placement = toPlace.length ? await placeRolesUnderBot(guild, toPlace) : { moved: 0, error: null };
    return { zones: out, created, reused, placement };
}

function mappingRows(zones, now) {
    return zones.map(z => ({ role_id: z.role_id, label: z.label, description: describeZone(z.zone, now) }));
}

/**
 * Install or update the preset in a guild. Idempotent: roles are reused, the panel is updated in place,
 * and a message is posted only when the panel has none (or its message was deleted).
 *
 * @param {object} o
 * @param {import('discord.js').Guild} o.guild
 * @param {string} o.userId       Who applies it: a role that exists already goes on the panel only if they could give it.
 * @param {string} [o.channelId]  Where to post on first install (later applies keep the panel's channel).
 * @param {Array} [o.zones]       Catalogue keys or {label, zone}; defaults to DEFAULT_ZONES.
 * @param {object} o.botClient    The client that serves the guild (posts and edits the message).
 * @param {boolean} [o.placeAll]  Re-sync: move every preset role back under the bot's roles, not only new ones.
 */
export async function applyTimezonePreset({
    guild, userId, channelId, zones = DEFAULT_ZONES.map(z => z.key), botClient, refuse = refuseNewRewards,
    store = dbStore(), panelIo = null, now = new Date(), placeAll = false,
}) {
    const io = panelIo || await defaultPanelIo();
    const { zones: list, errors } = normaliseZoneList(zones);
    if (errors.length) return { ok: false, errors };

    const existing = await store.getPreset(guild.id);
    let panel = existing ? await store.getPanel(existing.panel_id) : null;
    if (!panel && !channelId) return { ok: false, errors: ['Pick the channel the panel goes in.'] };

    const known = existing ? await store.getZones(guild.id) : [];
    const { refused, zones: withRoles, created, reused, placement } = await ensureZoneRoles(guild, list, {
        knownByZone: new Map(known.map(k => [k.zone, k.role_id])), placeAll, mayTake: (panel) => refuse(guild, userId, { panel }, {}),
    });
    if (refused) return { ok: false, errors: [refused] };

    if (!panel) {
        const panelId = await store.createPanel({ guildId: guild.id, channelId });
        panel = await store.getPanel(panelId);
    } else {
        await store.enforcePanelShape(panel.id);
        panel = await store.getPanel(panel.id);
    }
    await store.syncMappings(panel.id, mappingRows(withRoles, now));
    await store.savePreset(guild.id, panel.id, withRoles.map(z => ({ role_id: z.role_id, zone: z.zone, label: z.label })));

    let messageId = panel.message_id && panel.message_id !== 'PENDING' ? panel.message_id : null;
    let posted = false;
    let live = messageId ? await io.refresh({ guildId: guild.id, panelId: panel.id, botClient }) : 'not_posted';
    if (live === 'not_posted' || live === 'message_gone') {
        const res = await io.post({ panel: await store.getPanel(panel.id), mappings: await store.getMappings(panel.id), botClient });
        if (!res.ok) return { ok: false, errors: [res.error], created: created.map(r => r.name) };
        messageId = res.message.id;
        posted = true;
        live = 'posted';
    }

    logger.info(`[TimezoneRoles] Preset applied in ${guild.id}: ${withRoles.length} zones, ${created.length} roles created, ${reused.length} reused, panel ${panel.id} (${live})`);
    return {
        ok: true,
        panelId: panel.id,
        channelId: panel.channel_id,
        messageId,
        posted,
        live,
        zones: withRoles.map(z => ({ label: z.label, zone: z.zone, role_id: z.role_id })),
        created: created.map(r => ({ id: r.id, name: r.name })),
        reused: reused.map(r => ({ id: r.id, name: r.name })),
        placement,
    };
}

async function defaultPanelIo() {
    const rr = await import('./reaction-role-manager.js');
    return { refresh: rr.refreshPanelMessage, post: rr.postPanelMessage };
}

/** Rewrite the offset/local-time descriptions and edit the posted panel. */
export async function refreshPresetPanel({ guildId, botClient, store = dbStore(), panelIo = null, now = new Date() }) {
    const preset = await store.getPreset(guildId);
    if (!preset) return 'not_installed';
    const zones = await store.getZones(guildId);
    if (!zones.length) return 'no_zones';
    await store.updateDescriptions(preset.panel_id, mappingRows(zones, now));
    const io = panelIo || await defaultPanelIo();
    const live = await io.refresh({ guildId, panelId: preset.panel_id, botClient });
    await store.touchRefresh(guildId);
    return live;
}

/** What the dashboard shows: installed?, the zones with role names and live offsets, the panel. */
export async function presetStatus(guild, { store = dbStore(), now = new Date() } = {}) {
    const preset = await store.getPreset(guild.id);
    if (!preset) return { installed: false };
    const panel = await store.getPanel(preset.panel_id);
    const zones = await store.getZones(guild.id);
    return {
        installed: true,
        panelId: preset.panel_id,
        panelExists: !!panel,
        channelId: panel?.channel_id ?? null,
        messageId: panel?.message_id && panel.message_id !== 'PENDING' ? panel.message_id : null,
        lastRefreshAt: preset.last_refresh_at ?? null,
        zones: zones.map(z => ({
            label: z.label, zone: z.zone, role_id: z.role_id,
            role_name: guild.roles.cache.get(z.role_id)?.name ?? null,
            now: describeZone(z.zone, now),
        })),
    };
}

// ── Sync with the timezone manager ───────────────────────────────────────────

async function tzManager() {
    return import('./timezone-manager.js');
}

/**
 * Called by the dropdown handler after a pick on any panel. On a time zone panel, a newly added zone
 * role saves that zone for /timezone, unless the member's saved zone already means the same (a member
 * on Europe/Paris who picks "Central Europe" keeps Europe/Paris). Their private setting is left as is.
 * @returns {Promise<string|null>} a line for the member's private reply
 */
export async function syncZoneFromPanelPick({ panelId, guildId, userId, addedRoleIds, store = dbStore(), tz = null, now = new Date() }) {
    if (!addedRoleIds?.length) return null;
    const preset = await store.getPresetByPanel(panelId);
    if (!preset || preset.guild_id !== guildId) return null;
    const zones = await store.getZones(guildId);
    const picked = zones.find(z => addedRoleIds.includes(z.role_id));
    if (!picked) return null;

    const t = tz || await tzManager();
    const settings = await t.getUserSettings(userId);
    if (settings?.time_zone && zonesEquivalent(settings.time_zone, picked.zone, now)) {
        return null;
    }
    await t.setUserZone(userId, picked.zone);
    return `Your time zone for \`/timezone\` is now **${picked.zone}**.`;
}

/**
 * Called by /timezone set: give the member the role matching their new zone and take off the preset's
 * other roles. Nothing happens where the preset isn't installed, or when the member keeps their zone
 * private (a role would show it to everyone).
 * @returns {Promise<{status: string, role?: string, removed?: string[]}>}
 */
export async function syncRoleFromZone({ guild, member, zone, privateMode = false, store = dbStore(), now = new Date() }) {
    if (!guild || !member || !zone) return { status: 'skipped' };
    const preset = await store.getPreset(guild.id);
    if (!preset) return { status: 'not_installed' };
    if (privateMode) return { status: 'private' };
    const zones = await store.getZones(guild.id);
    const match = matchPresetZone(zone, zones, now);
    const held = zones.map(z => z.role_id).filter(id => member.roles.cache.has(id));
    const remove = held.filter(id => id !== match?.role_id);
    const reason = 'Time zone roles: /timezone set';
    if (remove.length) await member.roles.remove(remove, reason);
    if (!match) return { status: 'no_match', removed: remove };
    if (!guild.roles.cache.get(match.role_id)) return { status: 'role_gone', removed: remove };
    if (!member.roles.cache.has(match.role_id)) await member.roles.add(match.role_id, reason);
    return { status: 'ok', role: match.label, removed: remove };
}
