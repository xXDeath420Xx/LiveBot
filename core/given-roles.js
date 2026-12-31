/*
 * Settings that make the bot give a role: may this person do this to them? (29 December 2026)
 *
 * The bot gives such a role to everybody the setting is about, the person who set it included. Opening the dashboard takes Manage Server or
 * the server's bot manager role, and neither of them is Manage Roles. So a role that is new in its place has to be one this person could
 * give by hand in Discord (core/reward-roles.js: the same question and the same sentences everywhere). What is set stays and keeps working,
 * whoever saves the rest of the page.
 *
 * A role is given anew, too, when other people get one that is set: the setting or its feature is switched on, a condition is dropped, a
 * panel is posted, moved or shown in Discord's onboarding. Then a role with staff permissions is asked about again. For an ordinary role
 * that is the server's own business, and nobody is asked.
 *
 *   refuseRoles(by, 'autoroles', { people: roles, bots: botRoles }, { on: enabled })   a save, with the values it is about to write
 *   refuseSwitchOn(by, 'leveling', { on })   a feature is switched on from anywhere: the feature catalogue, /setup, its own page or command
 *   refusePanel(by, panelId)             a role panel is posted or shown in onboarding
 *   refuseAutoTrack(by, was, now)        an auto-track rule is saved or switched on
 * by: { guild, guildId, userId }. Each is null, or the sentence that says why not. On the dashboard: dashboard/services/given-roles.js.
 *
 * Whoever saves asks right before writing, with the values that are written. Nothing here reads a request: code that did would have to know
 * which field each route saves, and the day the two differ, somebody sends the role that is checked in one field and the one that is saved
 * in another (tests/given-roles.test.js).
 *
 * Not asked: who is on the list of streamers. Members put themselves there (sign-up, self-promo, "that stream is mine"), so a live role is
 * for everybody who streams, and the page says so next to one with staff permissions.
 */
import pool from '../utils/db.js';
import { levelFromTotal, normalizeCurve, totalXp } from './xp-curve.js';
import { findStreamerRole } from './auto-track-rules.js';
import { isEnabledValue, readConfig } from './feature-config.js';
import { refuseNewRewards, roleIdsIn } from './reward-roles.js';

const rows = async (db, sql, args) => (await db.execute(sql, args))[0];
const first = async (db, sql, args) => (await rows(db, sql, args))[0] ?? {};
const joinGate = (guildId, db) => first(db, 'SELECT * FROM join_gate_config WHERE guild_id = ?', [guildId]);   // * : its columns came one by one
const byPlace = (found) => ({ roles: Object.fromEntries(found.map((r) => [String(r.place), r.role])) });
/** What the settings page of a feature has saved, with `on`. Not readable is an error: taken for "on already", it would let everything through. */
const onItsPage = async (feature, guildId) => {
    const { value, failed } = await readConfig(feature, guildId, { fresh: true });
    if (failed) throw new Error(`the settings of ${feature} could not be read`);
    return { ...value, on: isEnabledValue(value.enabled) };
};
/** Who gets it, as text that is the same for the same roles in any order. A role that was deleted in Discord does not count, unless it is all there is: then nobody got it. */
const same = (lists, guild) => [].concat(lists).map((list) => {
    const ids = roleIdsIn(list), there = ids.filter((id) => !guild || guild.roles.cache.has(id));
    return (there.length ? there : ids).sort().join('+');
}).join('|');

/**
 * saved(guildId, db)  { roles: place -> the role id(s) that are set there, on: is the setting on (left out: it has no switch),
 *                       who: the lists of roles it is limited to (left out: it has no such limit) }
 * everybody           everybody can get it without anybody deciding (new, verified, flagged, muted members), so it never has Administrator
 *                     or Manage Server, whoever chooses it
 * keptOut             it keeps somebody out, so it never has any staff permission: the bot would not give it (core/reward-roles.js)
 */
export const SETTINGS = {
    // The role somebody has while they are live: for the whole server, one streamer, one team.
    'server live roles': {
        saved: async (guildId, db) => {
            const s = await first(db, 'SELECT * FROM guilds WHERE guild_id = ?', [guildId]);   // * : presence_live_role_id is migration 546
            return { roles: { live: s.live_role_id, presence: s.presence_live_role_id } };
        },
    },
    'streamer live roles': {   // place: the subscription's number
        saved: async (guildId, db) => byPlace(await rows(db, 'SELECT subscription_id AS place, live_role_id AS role FROM subscriptions WHERE guild_id = ? AND live_role_id IS NOT NULL', [guildId])),
    },
    'team live roles': {   // place: the team's number
        saved: async (guildId, db) => byPlace(await rows(db, 'SELECT id AS place, live_role_id AS role FROM twitch_teams WHERE guild_id = ? AND live_role_id IS NOT NULL', [guildId])),
    },
    // For the channel's moderators and VIPs on Twitch. Staff permissions are what the first one is for.
    'Twitch roles': {
        saved: async (guildId, db) => {
            const s = await first(db, 'SELECT * FROM twitch_role_sync_config WHERE guild_id = ?', [guildId]);   // * : sync_roles is migration 639
            return { roles: { moderators: s.mod_role_id, vips: s.vip_role_id }, on: Number(s.sync_roles ?? s.enabled) === 1 };
        },
    },
    // Everybody who joins.
    autoroles: {
        everybody: true,
        saved: async (guildId, db) => {
            const s = await first(db, 'SELECT * FROM autoroles_config WHERE guild_id = ?', [guildId]);   // * : bot_roles and the limits are migration 419
            return { roles: { people: s.roles_to_assign, bots: s.bot_roles }, on: Number(s.is_enabled) === 1, who: [s.require_roles, s.ignore_roles] };
        },
    },
    // The older single role. It counts for people while the auto roles above are off or empty (core/autoroles.js), so that is its switch.
    'welcome role': {
        everybody: true,
        saved: async (guildId, db) => {
            const s = await first(db, 'SELECT auto_role_id FROM welcome_settings WHERE guild_id = ?', [guildId]);
            const newer = await first(db, 'SELECT is_enabled, roles_to_assign FROM autoroles_config WHERE guild_id = ?', [guildId]);
            return { roles: { people: s.auto_role_id }, on: !(Number(newer.is_enabled) === 1 && roleIdsIn(newer.roles_to_assign).length) };
        },
    },
    // Everybody who verifies, or has not yet.
    'verified roles': {
        everybody: true,
        saved: async (guildId, db) => {
            const s = await first(db, 'SELECT verified_role_id, unverified_role_id, enabled FROM verify_config WHERE guild_id = ?', [guildId]);
            return { roles: { verified: s.verified_role_id, unverified: s.unverified_role_id }, on: Number(s.enabled) === 1 };
        },
    },
    // Members the bot suspects or punishes.
    'flag role for avatars': {
        everybody: true, keptOut: true,
        saved: async (guildId, db) => {
            const s = await joinGate(guildId, db);
            return { roles: { flag: s.avatar_flag_role_id }, on: Number(s.avatar_enabled) === 1 };
        },
    },
    'flag role for names': {
        everybody: true, keptOut: true,
        saved: async (guildId, db) => {
            const s = await joinGate(guildId, db);
            return { roles: { flag: s.name_flag_role_id }, on: Number(s.name_filters_enabled) === 1 };
        },
    },
    'flag role for spammers': {
        everybody: true, keptOut: true,
        saved: async (guildId, db) => {
            const s = await joinGate(guildId, db);
            return { roles: { flag: s.spammer_role_id }, on: Number(s.spammer_enabled) === 1 && s.spammer_action === 'flag' };
        },
    },
    'mute role': {
        everybody: true, keptOut: true,
        saved: async (guildId, db) => ({ roles: { mute: (await first(db, 'SELECT muted_role_id FROM moderation_config WHERE guild_id = ?', [guildId])).muted_role_id } }),
    },
    'quarantine role': {
        everybody: true, keptOut: true,
        saved: async (guildId, db) => {
            const s = await first(db, 'SELECT quarantine_role_id, is_enabled FROM quarantine_config WHERE guild_id = ?', [guildId]);
            return { roles: { quarantine: s.quarantine_role_id }, on: Number(s.is_enabled) === 1 };
        },
    },
    'birthday role': {
        saved: async (guildId, db) => {
            const s = await first(db, 'SELECT birthday_role_id, enabled FROM birthday_config WHERE guild_id = ?', [guildId]);
            return { roles: { birthday: s.birthday_role_id }, on: Number(s.enabled) === 1 };
        },
    },
    // What members earn or buy. Their own pages check each entry where it is saved; here they count when the feature is switched on.
    'level rewards': {
        saved: async (guildId, db) => ({
            roles: { rewards: (await rows(db, 'SELECT role_id FROM level_role_rewards WHERE guild_id = ?', [guildId])).map((r) => r.role_id) },
            on: Number((await first(db, 'SELECT enabled FROM level_config WHERE guild_id = ?', [guildId])).enabled) === 1,
        }),
    },
    'shop roles': {
        saved: async (guildId, db) => ({
            roles: { items: (await rows(db, 'SELECT role_id FROM shop_items WHERE guild_id = ? AND is_active = 1 AND role_id IS NOT NULL', [guildId])).map((r) => r.role_id) },
            on: Number((await first(db, 'SELECT enabled FROM economy_config WHERE guild_id = ?', [guildId])).enabled ?? 1) === 1,   // on until somebody switches it off
        }),
    },
    'loyalty rewards': {
        saved: async (guildId, db) => ({
            roles: { rewards: (await rows(db, 'SELECT role_id FROM loyalty_rewards WHERE guild_id = ? AND enabled = 1 AND role_id IS NOT NULL', [guildId])).map((r) => r.role_id) },
            on: (await onItsPage('loyalty', guildId)).on,
        }),
    },
    'community goals': {
        saved: async (guildId, db) => ({
            roles: { rewards: (await rows(db, "SELECT reward_json FROM community_goals WHERE guild_id = ? AND status = 'active'", [guildId])).map((r) => r.reward_json) },
            on: (await onItsPage('communitygoals', guildId)).on,
        }),
    },
    'word game leader': {
        saved: async (guildId) => {
            const s = await onItsPage('wordgames', guildId);
            return { roles: { leader: s.leaderboard_role_id }, on: s.on };
        },
    },
    // For members of a Destiny 2 clan. Chosen without staff permissions (core/destiny/roles.js); one that got some later is asked about here.
    'Destiny clan roles': {
        everybody: true,
        saved: async (guildId, db) => {
            const s = await onItsPage('destiny', guildId);
            return { roles: { clans: (await rows(db, 'SELECT role_id FROM destiny_clan_roles WHERE guild_id = ?', [guildId])).map((r) => r.role_id) }, on: s.on };
        },
    },
};

/** Feature -> the setting whose roles it gives: the keys of the catalogue (core/feature-flags.js) and of the settings pages (core/feature-config-spec.js). */
const OF_FEATURE = Object.freeze({
    leveling: 'level rewards', birthdays: 'birthday role', verification: 'verified roles', economy: 'shop roles', loyalty: 'loyalty rewards',
    community_goals: 'community goals', communitygoals: 'community goals', word_games: 'word game leader', wordgames: 'word game leader', destiny: 'Destiny clan roles',
});

/**
 * Why this person may not save these roles, or null.
 * @param {{ guild: import('discord.js').Guild|null, guildId: string, userId: string|null }} by
 * @param {keyof typeof SETTINGS} setting
 * @param {Record<string, unknown>} writes  place -> the role id(s) this save puts there. undefined, or left out: the save leaves that place alone.
 * @param {object} [more]
 * @param {unknown} [more.on]     is the setting on after this save? Left out: the save does not touch the switch.
 * @param {unknown[]} [more.who]  the lists of roles it is limited to after this save. Left out: the save does not touch them.
 * @param {boolean} [more.anew]   other people get its roles by this, whatever the switch says
 */
export async function refuseRoles({ guild, guildId, userId }, setting, writes, { on, who, anew = false, db = pool } = {}) {
    const { saved: read, everybody = false, keptOut = false } = SETTINGS[setting];
    if (on === undefined && who === undefined && !anew && !roleIdsIn(writes).length) return null;   // names no role and touches no switch
    const saved = await read(String(guildId), db);
    // Then it is about the roles after this save: also one that is set already and that this save does not name.
    const isOn = on === undefined ? saved.on !== false : !!on;
    const again = anew || (isOn && (saved.on === false || (who !== undefined && same(who, guild) !== same(saved.who, guild))));
    const after = { ...saved.roles };
    for (const [place, value] of Object.entries(writes)) if (value !== undefined) after[place] = value;
    return refuseNewRewards(guild ?? null, userId, again ? after : writes, saved.roles, { noStaff: everybody, keptOut, anew: again });
}

/**
 * Why this person may not switch a feature on, or null: the roles it has stored are given again then. Nobody is asked while it is on already,
 * when this save switches it off, and for features that give no role.
 * @param {string} feature  a key of OF_FEATURE; any other is a feature that gives no role
 * @param {{ on?: unknown, writes?: Record<string, unknown> }} [more]  on: is it on after this save (a box that is not ticked sends
 *        nothing, so undefined is off)? Without it: it is switched on. writes: what the same save puts into the setting (SETTINGS)
 */
export async function refuseSwitchOn(by, feature, more = {}) {
    const { writes = {}, db = pool } = more;
    return OF_FEATURE[feature] ? refuseRoles(by, OF_FEATURE[feature], writes, { on: 'on' in more ? !!more.on : true, db }) : null;
}

/**
 * Why this person may not change that member's level by hand, or null: every reward role up to the new level is given with it, so for one
 * with staff permissions it takes what giving that role takes.
 * @param {{ action: 'set'|'add'|'remove'|'set-level', amount: number }} change  as core/leveling-manager.js adjustMemberXP() takes it
 */
export async function refuseLevel({ guild, guildId, userId }, memberId, { action, amount }, db = pool) {
    const rewards = await rows(db, 'SELECT level, role_id FROM level_role_rewards WHERE guild_id = ?', [guildId]);
    if (!rewards.length || action === 'remove') return null;
    const was = await first(db, 'SELECT level, xp FROM user_levels WHERE guild_id = ? AND user_id = ?', [guildId, memberId]);
    const curve = normalizeCurve((await first(db, 'SELECT * FROM level_config WHERE guild_id = ?', [guildId])).xp_curve);
    const before = Number(was.level) || 0;
    const after = action === 'set-level' ? amount : levelFromTotal(action === 'set' ? amount : totalXp(before, Number(was.xp) || 0, curve) + amount, curve).level;
    const given = { rewards: rewards.filter((r) => Number(r.level) > before && Number(r.level) <= after).map((r) => r.role_id) };
    return refuseNewRewards(guild ?? null, userId, given, given, { anew: true });
}

/**
 * Why this person may not bring levels over from another bot, or null: whom the list raises past a reward gets that role.
 * @param {{ before: { level: number }, after: { level: number } }[]} members
 */
export async function refuseLevelList({ guild, guildId, userId }, members, db = pool) {
    const rewards = await rows(db, 'SELECT level, role_id FROM level_role_rewards WHERE guild_id = ?', [guildId]);
    const given = { rewards: rewards.filter((r) => members.some((m) => (Number(m.before?.level) || 0) < Number(r.level) && Number(m.after.level) >= Number(r.level))).map((r) => r.role_id) };
    return refuseNewRewards(guild ?? null, userId, given, given, { anew: true });
}

/** Why this person may not give out coins or loyalty points, or null: a role with staff permissions that is on offer for them is only a purchase away. */
export async function refuseCurrency({ guild, guildId, userId }, what, db = pool) {
    const { roles } = await SETTINGS[what === 'points' ? 'loyalty rewards' : 'shop roles'].saved(String(guildId), db);
    return refuseNewRewards(guild ?? null, userId, roles, roles, { anew: true });
}

/** Posting a role panel, or showing it in Discord's onboarding, lets other people take its roles. Why this person may not do that, or null. */
export async function refusePanel({ guild, userId }, panelId, db = pool) {
    const roles = { panel: (await rows(db, 'SELECT role_id FROM reaction_role_mappings WHERE panel_id = ?', [panelId])).map((r) => r.role_id) };
    return refuseNewRewards(guild ?? null, userId, roles, roles, { anew: true });
}

/**
 * Why this person may not save an auto-track rule, or null: its live role goes to everybody the rule finds, and so does the server's role
 * named "Streamer" unless that is switched off. What is set stays; a role with staff permissions is asked about again when the rule is
 * switched on or finds more members than before: another role or none to have, a lower level, YouTube or Kick as well.
 * @param {object|null} was  the row as it is; null: a new rule
 * @param {object} now       the columns this save writes; undefined: left alone
 */
export async function refuseAutoTrack({ guild, userId }, was, now) {
    const after = { ...was, ...Object.fromEntries(Object.entries(now).filter(([, v]) => v !== undefined)) };
    const more = (key) => Number(after[key]) === 1 && Number(was[key]) !== 1;
    const anew = !was || more('enabled') || String(after.role_id || '') !== String(was.role_id || '') || Number(after.min_level || 0) < Number(was.min_level || 0)
        || more('track_youtube') || more('track_kick') || more('grant_streamer_role');
    const streamer = Number(after.grant_streamer_role ?? 1) === 1 ? findStreamerRole(guild?.roles?.cache?.values())?.id : null;
    return refuseNewRewards(guild ?? null, userId, { live: after.live_role_id, streamer }, { live: was?.live_role_id, streamer }, { anew });
}

export default { SETTINGS, refuseAutoTrack, refuseCurrency, refuseLevel, refuseLevelList, refusePanel, refuseRoles, refuseSwitchOn };
