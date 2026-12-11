/*
 * Per-viewer channel point redemption counts. Every surface (server analytics card, stream bot Viewers card, the !redeems
 * chat command, the /redeems Discord command) reads through this module so the rules are identical everywhere:
 *   - a viewer is redeemer_user_id; rows from before the id was stored fall back to the lowercased login and fold into the
 *     id group that carried that login (a rename never splits a viewer);
 *   - refunded redemptions (status = 'canceled') are not counted; rows without a reward_id are skipped;
 *   - periods are 30 / 90 / 365 days, default 365.
 * All values are bound parameters. The only interpolated pieces are the validated table name and the period integer.
 */

export const PERIOD_DAYS = Object.freeze([30, 90, 365]);
export const DEFAULT_DAYS = 365;
const SNOWFLAKE = /^\d{17,20}$/;

/** 30 | 90 | 365; anything else is the fallback. */
export function periodDays(v, fallback = DEFAULT_DAYS) {
    const n = Number(v);
    return PERIOD_DAYS.includes(n) ? n : fallback;
}

/**
 * Accents, punctuation and case removed, spaces collapsed: "Song-Request!" and "song request" compare equal.
 * Emoji-only titles normalise to '' and so can't be matched by name (matchReward answers none for them).
 */
export function normalizeTitle(s) {
    return String(s ?? '')
        .normalize('NFKD')
        .replace(/\p{M}+/gu, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .replace(/\s+/g, ' ');
}

/**
 * Find one reward by what a person typed. Stages: exact, unique prefix, unique substring, all words present.
 * More than one hit at a stage means the answer is ambiguous (the caller lists them); no hit anywhere is { none: true }.
 */
export function matchReward(rewards, query) {
    const q = normalizeTitle(query);
    const list = (rewards || []).map((r) => ({ r, t: normalizeTitle(r.title) }));
    if (!q) return { none: true };
    const words = q.split(' ');
    const stages = [
        (t) => t === q,
        (t) => t.startsWith(q),
        (t) => t.includes(q),
        (t) => words.every((w) => t.includes(w)),
    ];
    for (const hit of stages) {
        const found = list.filter((x) => hit(x.t)).map((x) => x.r);
        if (found.length === 1) return { reward: found[0] };
        if (found.length > 1) return { ambiguous: found };
    }
    return { none: true };
}

const ts = (v) => { const n = v instanceof Date ? v.getTime() : Date.parse(v); return Number.isFinite(n) ? n : 0; };
const newer = (a, b) => (ts(b) > ts(a) ? b : a);

/**
 * Fold id-less groups (key "login:x") into the id that owns login x. `owners` is the channel-wide ownership map
 * (lowercased login -> { id, login?, display_name? }) holding ONLY logins that exactly one id ever carried; a login two ids
 * carried is owned by nobody and stays its own entry. If the owner id has no group in this list (it redeemed another reward
 * or in another period) the legacy group becomes that id's group. Without `owners` it is derived from the id groups' logins
 * (same single-owner rule). Groups: { key, user_id, login, display_name, logins[], count, last_at }.
 */
export function mergeLegacyGroups(groups, owners = null) {
    const idGroups = [];
    const legacy = [];
    for (const g of groups || []) {
        const copy = { ...g, logins: [...new Set((g.logins || []).map((l) => String(l).toLowerCase()))] };
        (copy.user_id ? idGroups : legacy).push(copy);
    }
    if (!owners) {
        const carried = new Map();   // login -> id groups that carried it
        for (const g of idGroups) for (const l of g.logins) carried.set(l, [...(carried.get(l) || []), g]);
        owners = new Map();
        for (const [l, gs] of carried) if (gs.length === 1) owners.set(l, { id: gs[0].user_id });
    }
    const byId = new Map(idGroups.map((g) => [String(g.user_id), g]));
    const out = [...idGroups];
    for (const g of legacy) {
        const login = String(g.login ?? g.logins[0] ?? String(g.key || '').replace(/^login:/, '')).toLowerCase();
        const owner = owners.get(login);
        if (!owner) { out.push(g); continue; }
        let t = byId.get(String(owner.id));
        if (!t) {
            t = { key: String(owner.id), user_id: String(owner.id), login: owner.login ?? login, display_name: owner.display_name ?? null, logins: [], count: 0, last_at: g.last_at };
            byId.set(String(owner.id), t);
            out.push(t);
        }
        if (!t.logins.includes(login)) t.logins.push(login);
        t.count += g.count;
        t.last_at = newer(t.last_at, g.last_at);
    }
    return out;
}

const byCountThenRecent = (a, b) => (b.count - a.count) || (ts(b.last_at) - ts(a.last_at));
// newest non-null value of a column in the group (GROUP_CONCAT skips NULLs)
const newestOf = (col) => `SUBSTRING_INDEX(GROUP_CONCAT(${col} ORDER BY redeemed_at DESC SEPARATOR '\\n'), '\\n', 1)`;

export function createRedemptionCounts({ db, table = 'twitch_redemption_events' } = {}) {
    if (!/^[a-z0-9_]+$/.test(table)) throw new Error('bad table name');
    const T = `\`${table}\``;
    const where = (days) => `broadcaster_id = ? AND reward_id IS NOT NULL AND redeemed_at > DATE_SUB(NOW(), INTERVAL ${periodDays(days)} DAY) AND (status IS NULL OR status <> 'canceled')`;
    // someone to attribute the row to (rewards() and byViewer() count the same rows, so their totals agree)
    const hasViewer = '(redeemer_user_id IS NOT NULL OR redeemer_user_login IS NOT NULL)';
    const q = async (sql, params) => (await db.query(sql, params))[0];
    const cap = (n, dflt) => { const v = Math.floor(Number(n)); return v > 0 ? Math.min(v, 1000) : dflt; };

    /**
     * THE ownership rule for id-less (legacy) logins, used by byViewer, forViewer and idForLogin: every id that ever carried a
     * login in this channel (all rewards, all time, refunds included). A login is owned only when exactly one id carried it.
     * Returns { owners: login -> { id, login, display_name } (sole owners only), carried: login -> Set(ids) }.
     */
    async function ownership(broadcasterId) {
        const rows = await q(`SELECT redeemer_user_id AS id, redeemer_user_login AS login, ${newestOf('redeemer_user_name')} AS display_name, MAX(redeemed_at) AS at
            FROM ${T} WHERE broadcaster_id = ? AND redeemer_user_id IS NOT NULL AND redeemer_user_login IS NOT NULL GROUP BY redeemer_user_id, redeemer_user_login`, [String(broadcasterId)]);
        const carried = new Map();
        const latest = new Map();   // id -> newest login and name that id used
        for (const r of rows) {
            const l = String(r.login).toLowerCase(), id = String(r.id);
            carried.set(l, (carried.get(l) || new Set()).add(id));
            const cur = latest.get(id);
            if (!cur || ts(r.at) > ts(cur.at)) latest.set(id, { login: l, display_name: r.display_name ?? null, at: r.at });
        }
        const owners = new Map();
        for (const [l, ids] of carried) {
            if (ids.size !== 1) continue;
            const id = [...ids][0], me = latest.get(id);
            owners.set(l, { id, login: me.login, display_name: me.display_name });
        }
        return { owners, carried };
    }

    const api = {
        /** Rewards redeemed in the period, most redeemed first (at most 100). */
        async rewards(broadcasterId, { days } = {}) {
            const rows = await q(`SELECT reward_id, ${newestOf('reward_title')} AS title, MAX(reward_kind) AS kind, COUNT(*) AS total, MAX(redeemed_at) AS last_at
                FROM ${T} WHERE ${where(days)} AND ${hasViewer} GROUP BY reward_id ORDER BY total DESC, last_at DESC LIMIT 100`, [String(broadcasterId)]);
            return rows.map((r) => ({ reward_id: r.reward_id, title: r.title ?? r.reward_id, kind: r.kind, total: Number(r.total), last_at: r.last_at }));
        },

        /** Who redeemed one reward, most first. total counts every viewer, not only the page returned. */
        async byViewer(broadcasterId, rewardId, { days, limit = 100 } = {}) {
            const rows = await q(`SELECT COALESCE(redeemer_user_id, CONCAT('login:', redeemer_user_login)) AS gkey,
                    MAX(redeemer_user_id) AS user_id,
                    ${newestOf('redeemer_user_login')} AS login,
                    ${newestOf('redeemer_user_name')} AS display_name,
                    GROUP_CONCAT(DISTINCT redeemer_user_login) AS logins,
                    COUNT(*) AS cnt, MAX(redeemed_at) AS last_at
                FROM ${T} WHERE ${where(days)} AND reward_id = ? AND ${hasViewer}
                GROUP BY gkey`, [String(broadcasterId), String(rewardId)]);
            const groups = rows.map((r) => ({
                key: r.gkey, user_id: r.user_id ?? null, login: r.login == null ? null : String(r.login).toLowerCase(), display_name: r.display_name ?? null,
                logins: r.logins ? String(r.logins).split(',').map((l) => l.toLowerCase()) : [], count: Number(r.cnt), last_at: r.last_at,
            }));
            const { owners } = groups.some((g) => !g.user_id) ? await ownership(broadcasterId) : { owners: new Map() };
            const viewers = mergeLegacyGroups(groups, owners).map((g) => ({
                user_id: g.user_id, login: g.login, display_name: g.display_name || g.login, count: g.count, last_at: g.last_at,
            })).sort(byCountThenRecent);
            return { total: viewers.reduce((n, v) => n + v.count, 0), viewers: viewers.slice(0, cap(limit, 100)) };
        },

        /**
         * One viewer's counts per reward (optionally one reward), most first. Id-less rows are added for logins this id solely
         * carried (same rule as byViewer), and for the login given with the id when no id ever carried it (byViewer lists those
         * rows as that login's own entry, so the dashboard and !redeems agree); a login another id owns or two ids shared is never
         * claimed by an id. A login alone that nobody owns (or two ids shared) matches its id-less rows only.
         * excludeRedemptionId leaves out the rows of that one redemption (the {reward.count} variable adds it back as 1).
         */
        async forViewer(broadcasterId, { userId = null, login = null } = {}, { rewardId = null, days, limit = 5, excludeRedemptionId = null } = {}) {
            const b = String(broadcasterId);
            const own = await ownership(b);
            const lg = login ? String(login).toLowerCase() : null;
            let id = userId ? String(userId) : null;
            if (!id && lg && own.owners.has(lg)) id = own.owners.get(lg).id;
            const logins = new Set();
            if (id) {
                for (const [l, o] of own.owners) if (o.id === id) logins.add(l);
                if (lg && !own.carried.has(lg)) logins.add(lg);
            } else if (lg) logins.add(lg);
            const who = [];
            const params = [b];
            if (id) { who.push('redeemer_user_id = ?'); params.push(id); }
            if (logins.size) { who.push(`(redeemer_user_id IS NULL AND redeemer_user_login IN (${[...logins].map(() => '?').join(',')}))`); params.push(...logins); }
            if (!who.length) return [];
            let sql = `SELECT reward_id, ${newestOf('reward_title')} AS title, COUNT(*) AS cnt, MAX(redeemed_at) AS last_at
                FROM ${T} WHERE ${where(days)} AND (${who.join(' OR ')})`;
            if (rewardId) { sql += ' AND reward_id = ?'; params.push(String(rewardId)); }
            if (excludeRedemptionId) { sql += ' AND (redemption_id IS NULL OR redemption_id <> ?)'; params.push(String(excludeRedemptionId)); }
            sql += ' GROUP BY reward_id ORDER BY cnt DESC, last_at DESC';
            const rows = await q(sql, params);
            return rows.slice(0, cap(limit, 5)).map((r) => ({ reward_id: r.reward_id, title: r.title ?? r.reward_id, count: Number(r.cnt), last_at: r.last_at }));
        },

        /** How many times one reward was redeemed in the channel in the period (byViewer's total: the same rows, one query). */
        async rewardTotal(broadcasterId, rewardId, { days } = {}) {
            if (!rewardId) return 0;
            const rows = await q(`SELECT COUNT(*) AS total FROM ${T} WHERE ${where(days)} AND reward_id = ? AND ${hasViewer}`, [String(broadcasterId), String(rewardId)]);
            return Number(rows[0]?.total) || 0;
        },

        /** The Twitch id that solely owns a login in this channel, or null when unknown or two ids used it. */
        async idForLogin(broadcasterId, login) {
            if (!login) return null;
            return (await ownership(broadcasterId)).owners.get(String(login).toLowerCase())?.id ?? null;
        },
    };
    return api;
}

/** 1st, 2nd, 3rd, 4th, 11th, 12th, 13th, 21st, 101st, 111th … ('' for anything that is not a whole number of 0 or more). */
export function ordinal(n) {
    const v = Number(n);
    if (!Number.isInteger(v) || v < 0) return '';
    const h = v % 100;
    const suffix = h >= 11 && h <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[v % 10] || 'th';
    return `${v}${suffix}`;
}

/**
 * {reward.count} for a stream bot event: how many times the person behind a Twitch channel point redemption has redeemed
 * that reward in the last 365 days, this one included, refunds not counted (forViewer's rules, so it agrees with !redeems
 * and the dashboard card). null when it does not apply: not a Twitch redemption, no reward id, no redeemer id.
 *
 * The automation can run before or after the EventSub handler stores this redemption's row (twitch-analytics-ingest.js
 * ingestRedemption). So the stored rows are counted WITHOUT this redemption's id (redemption_id = the event's
 * metadata.redemptionId, both Twitch's event id) and 1 is added: one query, the same answer either way. An event without a
 * redemption id (Twitch always sends one) is null too, since its row could not be told apart and might be counted twice.
 */
export async function countForEvent(counts, ev) {
    const m = ev?.metadata || {};
    if (!counts || ev?.platform !== 'twitch' || ev?.type !== 'redemption') return null;
    if (!ev.channelId || !m.rewardId || !m.redemptionId || !ev.user?.id) return null;
    const rows = await counts.forViewer(String(ev.channelId), { userId: String(ev.user.id), login: ev.user.login || null },
        { rewardId: String(m.rewardId), days: DEFAULT_DAYS, limit: 1, excludeRedemptionId: String(m.redemptionId) });
    return (rows[0]?.count || 0) + 1;
}

/**
 * The Twitch channel a Discord server's analytics are connected to: twitch_role_sync_config (enabled, with an id).
 * Fallback (controller ruling, amendment 2): no stream bot profile is linked to a server, so when the server has no analytics
 * connection the server OWNER's stream bot profile (stream_bot_profiles.owner_discord_id) is used: its Twitch channel, the
 * lowest profile id if several. Callers pass ownerDiscordId (interaction.guild.ownerId). `prefix` is the stream bot table
 * prefix (tests use throwaway tables). Otherwise null.
 */
export async function broadcasterForGuild(db, guildId, { ownerDiscordId = null, prefix = 'stream_bot_' } = {}) {
    if (!SNOWFLAKE.test(String(guildId || ''))) return null;
    const [rows] = await db.query(`SELECT broadcaster_twitch_id AS id, broadcaster_twitch_username AS login FROM twitch_role_sync_config
        WHERE guild_id = ? AND enabled = 1 AND broadcaster_twitch_id IS NOT NULL AND broadcaster_twitch_id <> '' LIMIT 1`, [String(guildId)]);
    if (rows[0]) return { id: String(rows[0].id), login: rows[0].login ?? null };
    if (!SNOWFLAKE.test(String(ownerDiscordId || ''))) return null;
    if (!/^[a-z0-9_]{1,30}$/.test(prefix)) throw new Error('bad table prefix');
    const [own] = await db.query(`SELECT c.platform_user_id AS id, c.login AS login FROM \`${prefix}profiles\` p
        JOIN \`${prefix}channels\` c ON c.profile_id = p.id AND c.platform = 'twitch'
        WHERE p.owner_discord_id = ? AND p.enabled = 1 ORDER BY p.id ASC, c.id ASC LIMIT 1`, [String(ownerDiscordId)]);
    return own[0] ? { id: String(own[0].id), login: own[0].login ?? null } : null;
}

/** The Twitch account a Discord user linked through OAuth (twitch_oauth_accounts). */
export async function linkedTwitch(db, discordUserId) {
    if (!/^\d{17,20}$/.test(String(discordUserId || ''))) return null;
    const [rows] = await db.query('SELECT twitch_user_id AS id, twitch_username AS login FROM twitch_oauth_accounts WHERE discord_user_id = ? LIMIT 1', [String(discordUserId)]);
    return rows[0] ? { id: String(rows[0].id), login: rows[0].login ?? null } : null;
}
