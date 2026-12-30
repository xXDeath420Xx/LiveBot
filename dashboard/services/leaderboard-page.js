/*
 * One page of a server's public leaderboard (/lb/:guildId): who is on it and at which rank.
 *
 * The members come from the list the dashboard has already loaded for the server (core/bot-bridge/consumer.js
 * guildHydrationMiddleware). Asking Discord for each of the 25 people instead took 3 to 7 seconds a visit. Only when that
 * list is not complete is Discord asked for the people missing from it, and never waited for longer than `waitMs`.
 */
export const PER_PAGE = 25;

/** True when everyone in the server is in the list, so someone who is not in it has left. */
export const listComplete = (guild) => !!guild.bridgeMembersComplete || guild.members.cache.size >= guild.memberCount;

/**
 * @param {object} guild
 * @param {{ user_id: string }[]} ranked  everyone with XP, best first
 * @returns {Promise<{ page, totalPages, total, limit, entries: { rank, row, member }[] }>}
 */
export async function leaderboardPage(guild, ranked, { page = 1, limit = PER_PAGE, waitMs = 1500 } = {}) {
    const have = guild.members.cache;
    const complete = listComplete(guild);
    // Ranks count the people who are here, so a rank is never missing or given twice across pages.
    const rows = complete ? ranked.filter((r) => have.has(r.user_id)) : ranked;
    const totalPages = Math.max(1, Math.ceil(rows.length / limit));
    const at = Math.min(Math.max(1, page), totalPages);
    const start = (at - 1) * limit;
    const slice = rows.slice(start, start + limit);
    const missing = slice.map((r) => r.user_id).filter((id) => !have.has(id));
    let found = null;
    if (missing.length) {
        let timer;
        const late = new Promise((resolve) => { timer = setTimeout(resolve, waitMs, null); });
        found = await Promise.race([Promise.resolve(guild.members.fetch({ user: missing })).catch(() => null), late]);
        clearTimeout(timer);
    }
    const entries = slice.map((row, i) => ({ rank: start + i + 1, row, member: have.get(row.user_id) || found?.get?.(row.user_id) || null })).filter((e) => e.member);
    return { page: at, totalPages, total: rows.length, limit, entries };
}

export default { leaderboardPage, listComplete, PER_PAGE };
