/*
 * Invite-use cache: which invite a new member used, by diffing every invite's use count.
 *
 * Why (2026-11-23, Kreator's Kingdom): the join log's old diff compared live invites only against
 * invite_tracking, and a code got a row there only when inviteCreate saw it. Every invite made before the
 * bot arrived (or while it was down) was invisible, so most joins logged no inviter. Now each bot keeps a
 * full snapshot of every invite in every guild it serves, seeded on ready and on guildCreate, kept current
 * by inviteCreate / inviteDelete and re-snapshotted after each join. invite_tracking is upserted with
 * every code so the dashboard sees the same thing.
 *
 * members-search (core/join-request-tracker.js) is Discord's exact answer and wins when it has one; this
 * diff is the fallback while the member is not indexed yet, and the source of the invite's details
 * (uses, channel, expiry, temporary) either way.
 *
 * Reading invites needs Manage Server (Administrator covers it). Without it the join log says so in a field
 * ("Invite: Unknown, <bot> lacks Manage Server") and a DEBUG line is logged once per guild per day. A server's own
 * missing permission is its admins' to fix (owner ruling 2026-11-23), so it is not a WARN: every WARN feeds the health
 * digest and jobs/new-error-alert.js, which raised a [NewError] line per guild name.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';

const caches = new Map();          // guildId -> { seededAt, invites: Map(code -> snap), vanity: { code, uses } | null }
const recentlyDeleted = new Map(); // guildId -> Map(code -> { snap, at })
const chains = new Map();          // guildId -> promise: diffs for one guild run one at a time
const warned = new Map();          // guildId -> 'YYYY-MM-DD' of the last missing-permission WARN

const RECENT_DELETE_MS = 15_000;
const SEED_SPACING_MS = 300;

/** The parts of an invite the join log shows. Works on a discord.js Invite or a plain object. */
export function snapshotInvite(inv) {
    if (!inv?.code) return null;
    return {
        code: inv.code,
        uses: Number(inv.uses) || 0,
        maxUses: Number(inv.maxUses) || 0,
        maxAge: Number(inv.maxAge) || 0,
        temporary: !!inv.temporary,
        inviterId: inv.inviter?.id || inv.inviterId || null,
        inviterTag: inv.inviter?.tag || inv.inviter?.username || inv.inviterTag || null,
        channelId: inv.channel?.id || inv.channelId || null,
        createdTimestamp: inv.createdTimestamp ?? null,
        expiresTimestamp: inv.expiresTimestamp ?? (inv.maxAge && inv.createdTimestamp ? inv.createdTimestamp + inv.maxAge * 1000 : null),
    };
}

/** True for the errors that mean "this bot may not read invites here". */
export function isPermissionError(err) {
    return err?.status === 403 || err?.code === 50013 || err?.code === 50001;
}

/**
 * The pure diff. `before` / `after` are Map(code -> snap); vanity is { code, uses } or null.
 * `deleted` holds invites Discord deleted in the last few seconds (a max-uses invite is deleted the moment
 * its last use is taken, and that INVITE_DELETE can arrive before the join is handled).
 * Returns { method: 'invite' | 'vanity' | null, invite: snap | null, candidates: [code], ambiguous: bool }.
 */
export function diffInvites(before, after, { vanityBefore = null, vanityAfter = null, deleted = new Map() } = {}) {
    const grew = [];
    for (const [code, now] of after) {
        const was = before.get(code);
        const prev = was ? was.uses : 0;   // a code we never saw was made after the snapshot, so it started at 0
        if (now.uses > prev) grew.push(now);
    }
    // Gone since the snapshot, and its last use would have used it up: consumed by this join.
    const consumed = [];
    const gone = new Map(deleted);
    for (const [code, was] of before) if (!after.has(code)) gone.set(code, was);
    for (const [, was] of gone) {
        if (was.maxUses > 0 && was.uses + 1 >= was.maxUses) consumed.push({ ...was, uses: was.uses + 1 });
    }
    const vanityGrew = !!(vanityAfter && vanityBefore && vanityAfter.code === vanityBefore.code
        && vanityAfter.uses > vanityBefore.uses);

    const candidates = [...grew, ...consumed];
    if (candidates.length === 1 && !vanityGrew) {
        return { method: 'invite', invite: candidates[0], candidates: [candidates[0].code], ambiguous: false };
    }
    if (candidates.length === 0 && vanityGrew) {
        return { method: 'vanity', invite: null, candidates: [], ambiguous: false, vanity: vanityAfter };
    }
    if (candidates.length + (vanityGrew ? 1 : 0) > 1) {
        // Two joins between snapshots: name the candidates, attribute none.
        return { method: null, invite: null, candidates: candidates.map(c => c.code).concat(vanityGrew ? ['vanity'] : []), ambiguous: true };
    }
    return { method: null, invite: null, candidates: [], ambiguous: false };
}

function today() { return new Date().toISOString().slice(0, 10); }

/** Note (DEBUG, never WARN) once per guild per day that this bot cannot read invites. Returns true when it logged. */
export function warnMissingPermission(guild, what = 'Manage Server') {
    const day = today();
    if (warned.get(guild.id) === day) return false;
    warned.set(guild.id, day);
    const bot = guild.client?.user?.tag || guild.client?.user?.username || 'the bot';
    logger.debug(`[InviteCache] ${bot} lacks ${what} in ${guild.name || ''} (${guild.id}): join logs cannot name the invite or inviter`, {
        guildId: guild.id, category: 'memberJoin',
    });
    return true;
}

async function fetchVanity(guild) {
    if (!guild.vanityURLCode && !guild.features?.includes?.('VANITY_URL')) return null;
    try {
        const v = await guild.fetchVanityData();
        return v?.code ? { code: v.code, uses: Number(v.uses) || 0 } : null;
    } catch {
        return null;
    }
}

/** Live invites as Map(code -> snap), or { forbidden: true } / { error }. */
async function fetchLive(guild) {
    try {
        const coll = await guild.invites.fetch({ cache: false });
        const map = new Map();
        for (const inv of coll.values()) { const s = snapshotInvite(inv); if (s) map.set(s.code, s); }
        return { invites: map };
    } catch (err) {
        if (isPermissionError(err)) return { forbidden: true };
        return { error: err?.message || String(err) };
    }
}

/** invite_tracking gets every live code with its current uses (one statement). Never throws. */
async function persist(guildId, invites) {
    if (!invites.size) return;
    const rows = [...invites.values()].map(s => [guildId, s.code, s.inviterId || 'unknown', s.uses]);
    try {
        await pool.query(
            `INSERT INTO invite_tracking (guild_id, invite_code, inviter_id, uses) VALUES ?
             ON DUPLICATE KEY UPDATE uses = VALUES(uses),
                inviter_id = IF(VALUES(inviter_id) = 'unknown', inviter_id, VALUES(inviter_id))`,
            [rows]);
    } catch (err) {
        logger.debug(`[InviteCache] invite_tracking upsert failed for ${guildId}: ${err.message}`);
    }
}

/** Snapshot one guild. Returns { ok, forbidden }. */
export async function seedGuild(guild) {
    const live = await fetchLive(guild);
    if (live.forbidden) {
        warnMissingPermission(guild);
        caches.set(guild.id, { seededAt: Date.now(), invites: new Map(), vanity: null, forbidden: true });
        return { ok: false, forbidden: true };
    }
    if (live.error) return { ok: false, forbidden: false };
    const vanity = await fetchVanity(guild);
    caches.set(guild.id, { seededAt: Date.now(), invites: live.invites, vanity, forbidden: false });
    await persist(guild.id, live.invites);
    return { ok: true, forbidden: false };
}

/**
 * Snapshot every guild this client serves, a few hundred ms apart. `skip(guildId)` (async) lets the
 * default bot leave the servers a custom bot serves to that bot.
 */
export async function seedClient(client, { skip = null, spacingMs = SEED_SPACING_MS } = {}) {
    let seeded = 0;
    for (const guild of client.guilds.cache.values()) {
        try {
            if (isSeeded(guild.id)) continue;
            if (skip && await skip(guild.id)) continue;
            const r = await seedGuild(guild);
            if (r.ok) seeded++;
        } catch (err) {
            logger.debug(`[InviteCache] seed failed for ${guild.id}: ${err.message}`);
        }
        if (spacingMs) await new Promise(r => { const t = setTimeout(r, spacingMs); t.unref?.(); });
    }
    logger.info(`[InviteCache] ${client.user?.tag || 'bot'} snapshotted invites in ${seeded} guild(s)`);
    return seeded;
}

export function noteInviteCreate(invite) {
    const guildId = invite?.guild?.id;
    const c = guildId && caches.get(guildId);
    const s = snapshotInvite(invite);
    if (c && s) c.invites.set(s.code, s);
}

export function noteInviteDelete(invite) {
    const guildId = invite?.guild?.id;
    const c = guildId && caches.get(guildId);
    if (!c || !invite?.code) return;
    const was = c.invites.get(invite.code);
    c.invites.delete(invite.code);
    if (was) {
        if (!recentlyDeleted.has(guildId)) recentlyDeleted.set(guildId, new Map());
        recentlyDeleted.get(guildId).set(invite.code, { snap: was, at: Date.now() });
    }
}

function takeRecentDeletes(guildId) {
    const m = recentlyDeleted.get(guildId);
    const out = new Map();
    if (!m) return out;
    const cutoff = Date.now() - RECENT_DELETE_MS;
    for (const [code, { snap, at }] of m) if (at >= cutoff) out.set(code, snap);
    recentlyDeleted.delete(guildId);
    return out;
}

export function isSeeded(guildId) { return caches.has(guildId); }

/** The cached snapshot of one code (after the latest diff), or null. */
export function cachedInvite(guildId, code) {
    return caches.get(guildId)?.invites.get(code) || null;
}

async function diffInner(guild) {
    const before = caches.get(guild.id);
    const live = await fetchLive(guild);
    if (live.forbidden) {
        warnMissingPermission(guild);
        return { method: null, invite: null, candidates: [], ambiguous: false, forbidden: true, seeded: !!before };
    }
    if (live.error) {
        return { method: null, invite: null, candidates: [], ambiguous: false, forbidden: false, seeded: !!before, error: live.error };
    }
    const vanityAfter = await fetchVanity(guild);
    const deleted = takeRecentDeletes(guild.id);
    caches.set(guild.id, { seededAt: before?.seededAt || Date.now(), invites: live.invites, vanity: vanityAfter, forbidden: false });
    persist(guild.id, live.invites).catch(() => {});
    if (!before || before.forbidden) {
        // First look at this guild: nothing to compare against yet, only a vanity can be read.
        return { method: null, invite: null, candidates: [], ambiguous: false, forbidden: false, seeded: false, vanity: vanityAfter };
    }
    const d = diffInvites(before.invites, live.invites, { vanityBefore: before.vanity, vanityAfter, deleted });
    return { ...d, forbidden: false, seeded: true, vanity: vanityAfter };
}

/** Which invite the member who just joined used, and refresh the snapshot. Serialised per guild. */
export function diffAfterJoin(guild) {
    const prev = chains.get(guild.id) || Promise.resolve();
    const next = prev.then(() => diffInner(guild)).catch(err => {
        logger.debug(`[InviteCache] diff failed in ${guild.id}: ${err.message}`);
        return { method: null, invite: null, candidates: [], ambiguous: false, forbidden: false, seeded: false, error: err.message };
    });
    chains.set(guild.id, next.then(() => {}, () => {}));
    return next;
}

/** For tests. */
export function _reset() { caches.clear(); recentlyDeleted.clear(); chains.clear(); warned.clear(); }
export function _setCache(guildId, value) { caches.set(guildId, value); }

export default {
    snapshotInvite, isPermissionError, diffInvites, warnMissingPermission, seedGuild, seedClient,
    noteInviteCreate, noteInviteDelete, isSeeded, cachedInvite, diffAfterJoin,
};
