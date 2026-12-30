/*
 * Leaderboard and viewer card in the CertiFried Twitch extension panel (Wave H, gap #60). Loyalty points and watch time only;
 * no Bits anywhere. Off until the streamer switches it on (Studio Web, Extension panel: leaderboard).
 *
 * Settings (profile settings key `extBoard`, cleanBoard):
 *   enabled       false by default
 *   periods       which tabs the panel offers: 'stream' | 'week' | 'month' | 'all' (at least one)
 *   kinds         'points' | 'watch' (at least one)
 *   size          5-25 names per list (10)
 *   showWarnings  false by default: a viewer's own card shows how many Twitch warnings they got here only when switched on
 *
 * Periods. CertiFried keeps all-time totals per viewer (core/stream-bot/viewers), not a total per week, so a period lists the
 * viewers SEEN in it, ranked by their all-time points or watch time ("this week" = watched or chatted in the last 7 days). The
 * panel says so. 'stream' is the current stream while live (Twitch's start time), otherwise the last 12 hours.
 *
 * Who is listed: Twitch and Kick records only (YouTube never earns points, and YouTube watch time is not listed either, so a
 * YouTube account never appears); the channel's bots (viewers/bots.js) are left out; a linked person counts once (their primary
 * record). The lists carry a display name, the platform and the number: no ids.
 *
 *   cleanBoard(input) → { ok, value, errors }        boardOf(profile) → settings with defaults
 *   periodSince(period, { now, startedAt }) → Date | null
 *   createBoardReader({ db, prefix?, now? })
 *     .leaders(profileId, { kind, since, exclude, limit }) → [{ place, name, platform, value }]
 *     .card(profileId, platformUserId, { exclude, warnings }) → { name, points, watchMinutes, place, watchPlace, rank, warnings? } | null
 *
 * Tested in tests/wave-h-ext-board.test.js (a fake db that answers the SQL below).
 */
export const BOARD_PERIODS = Object.freeze(['stream', 'week', 'month', 'all']);
export const BOARD_KINDS = Object.freeze(['points', 'watch']);
export const PERIOD_LABELS = Object.freeze({ stream: 'This stream', week: 'This week', month: 'This month', all: 'All time' });
export const KIND_LABELS = Object.freeze({ points: 'Points', watch: 'Watch time' });
export const BOARD_DEFAULTS = Object.freeze({ enabled: false, periods: Object.freeze(['stream', 'week', 'all']), kinds: Object.freeze(['points', 'watch']), size: 10, showWarnings: false });
const SIZE = [5, 25];
const DAY = 86_400_000;

const bool = (v, d) => (v === undefined || v === null ? d : v === true || v === 'true' || v === 'on' || v === 1 || v === '1');
const pick = (list, allowed, d) => {
    const out = Array.isArray(list) ? [...new Set(list.map(String).filter((x) => allowed.includes(x)))] : null;
    return out && out.length ? allowed.filter((x) => out.includes(x)) : [...d];
};

export function boardOf(profileOrSettings) {
    const raw = profileOrSettings?.settings ? profileOrSettings.settings.extBoard : profileOrSettings;
    const r = raw && typeof raw === 'object' ? raw : {};
    const n = Math.round(Number(r.size));
    return {
        enabled: bool(r.enabled, false),
        periods: pick(r.periods, BOARD_PERIODS, BOARD_DEFAULTS.periods),
        kinds: pick(r.kinds, BOARD_KINDS, BOARD_DEFAULTS.kinds),
        size: Number.isFinite(n) ? Math.min(SIZE[1], Math.max(SIZE[0], n)) : BOARD_DEFAULTS.size,
        showWarnings: bool(r.showWarnings, false),
    };
}

export function cleanBoard(input = {}) {
    const r = input && typeof input === 'object' ? input : {};
    const errors = [];
    if (Array.isArray(r.periods) && r.periods.length && !r.periods.some((p) => BOARD_PERIODS.includes(String(p)))) errors.push('Pick at least one period.');
    if (Array.isArray(r.kinds) && r.kinds.length && !r.kinds.some((k) => BOARD_KINDS.includes(String(k)))) errors.push('Pick points, watch time or both.');
    if (r.size !== undefined && r.size !== '' && !Number.isFinite(Number(r.size))) errors.push('The list size is a number from 5 to 25.');
    return { ok: !errors.length, errors, value: boardOf(r) };
}

/** The earliest last-seen time a period includes (null = all time). */
export function periodSince(period, { now = Date.now(), startedAt = null } = {}) {
    if (period === 'week') return new Date(now - 7 * DAY);
    if (period === 'month') return new Date(now - 30 * DAY);
    if (period === 'stream') {
        const t = startedAt ? new Date(startedAt).getTime() : NaN;
        return new Date(Number.isFinite(t) && t <= now ? t : now - 12 * 3600_000);
    }
    return null;
}

export function createBoardReader({ db, prefix = 'stream_bot_', now = () => Date.now() } = {}) {
    if (!/^[a-z0-9_]{1,30}$/.test(prefix)) throw new Error('bad table prefix');
    const V = `\`${prefix}viewers\``;
    const E = `\`${prefix}events\``;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    const exList = (exclude) => (exclude || []).map((s) => String(s).toLowerCase()).filter(Boolean).slice(0, 1000);
    const exSql = (ex, col = 'login') => (ex.length ? ` AND (${col} IS NULL OR ${col} NOT IN (${ex.map(() => '?').join(', ')}))` : '');
    const nameOf = (r) => String(r.display_name || r.login || 'Someone').slice(0, 40);

    return {
        async leaders(profileId, { kind = 'points', since = null, exclude = [], limit = 10 } = {}) {
            const n = Math.min(SIZE[1], Math.max(1, Math.round(Number(limit) || 10)));
            const ex = exList(exclude);
            const seen = since ? ' AND last_seen_at >= ?' : '';
            const seenP = since ? [since] : [];
            if (kind === 'watch') {
                const rows = await q(`SELECT COALESCE(person_id, id) AS pid, SUM(watch_minutes) AS value FROM ${V}
                    WHERE profile_id = ? AND platform <> 'youtube'${seen}${exSql(ex)} GROUP BY pid HAVING value > 0 ORDER BY value DESC, pid ASC LIMIT ${n}`,
                [profileId, ...seenP, ...ex]);
                if (!rows.length) return [];
                const names = new Map((await q(`SELECT id, platform, login, display_name FROM ${V} WHERE profile_id = ? AND id IN (${rows.map(() => '?').join(', ')})`,
                    [profileId, ...rows.map((r) => r.pid)])).map((r) => [Number(r.id), r]));
                return rows.map((r, i) => {
                    const p = names.get(Number(r.pid)) || {};
                    return { place: i + 1, name: nameOf(p), platform: p.platform === 'kick' ? 'kick' : 'twitch', value: Number(r.value) || 0 };
                });
            }
            const rows = await q(`SELECT platform, login, display_name, points FROM ${V}
                WHERE profile_id = ? AND person_id IS NULL AND platform <> 'youtube' AND points > 0${seen}${exSql(ex)} ORDER BY points DESC, id ASC LIMIT ${n}`,
            [profileId, ...seenP, ...ex]);
            return rows.map((r, i) => ({ place: i + 1, name: nameOf(r), platform: r.platform === 'kick' ? 'kick' : 'twitch', value: Number(r.points) || 0 }));
        },

        async card(profileId, platformUserId, { exclude = [], warnings = false } = {}) {
            const row = (await q(`SELECT * FROM ${V} WHERE profile_id = ? AND platform = 'twitch' AND platform_user_id = ?`, [profileId, String(platformUserId)]))[0];
            if (!row) return null;
            const primaryId = Number(row.person_id || row.id);
            const all = await q(`SELECT id, platform, points, watch_minutes, rank_name, person_id FROM ${V} WHERE profile_id = ? AND (id = ? OR person_id = ?)`, [profileId, primaryId, primaryId]);
            const primary = all.find((r) => Number(r.id) === primaryId) || row;
            const points = primary.platform === 'youtube' ? 0 : Number(primary.points) || 0;
            const watchMinutes = all.filter((r) => r.platform !== 'youtube').reduce((s, r) => s + (Number(r.watch_minutes) || 0), 0);
            const ex = exList(exclude);
            const place = points > 0 ? 1 + Number((await q(`SELECT COUNT(*) AS n FROM ${V} WHERE profile_id = ? AND person_id IS NULL AND platform <> 'youtube' AND points > ?${exSql(ex)}`,
                [profileId, points, ...ex]))[0]?.n || 0) : null;
            const watchPlace = watchMinutes > 0 ? 1 + Number((await q(`SELECT COUNT(*) AS n FROM (SELECT COALESCE(person_id, id) AS pid, SUM(watch_minutes) AS w FROM ${V}
                WHERE profile_id = ? AND platform <> 'youtube'${exSql(ex)} GROUP BY pid HAVING w > ?) x`, [profileId, ...ex, watchMinutes]))[0]?.n || 0) : null;
            const out = { name: nameOf(row), points, watchMinutes, place, watchPlace, rank: primary.rank_name || null, firstSeenAt: row.first_seen_at || null };
            if (warnings) {
                out.warnings = Number((await q(`SELECT COUNT(*) AS n FROM ${E} WHERE profile_id = ? AND platform = 'twitch' AND type = 'mod.warning' AND actor_id = ? AND is_test = 0`,
                    [profileId, String(platformUserId)]))[0]?.n || 0);
            }
            void now;
            return { ...out, viewerRow: row };   // viewerRow: for the tier lookup on the server; the route never sends it
        },
    };
}

export default { BOARD_PERIODS, BOARD_KINDS, BOARD_DEFAULTS, PERIOD_LABELS, KIND_LABELS, boardOf, cleanBoard, periodSince, createBoardReader };
