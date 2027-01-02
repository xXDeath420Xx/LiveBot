/*
 * guild_bot_mapping when a custom bot joins a server (events/guildCreate.js).
 *
 * The row says which custom bot serves a server, and much reads it: the main bot leaves a mapped server's
 * reminders, birthdays, stream posts and modmail to the mapped bot, and a custom bot is only started when it
 * has a row (index.js). What was wrong on a join: every join wrote the row again, so a second custom bot that
 * was invited took the server away from the one serving it, and each start of the process rewrote
 * `assigned_at` for every server.
 *
 * A join now makes the row when there is none, leaves its own row alone, and takes another bot's row only
 * when that bot is known to be gone from the server.
 *
 * Leaving changes nothing here, on purpose. The row outlives the bot's membership: a bot that is removed and
 * invited again is started at the next restart because its row is still there, and the command pass skips a
 * server the bot is not in (core/bot-manager.js). Removing the row on a leave would keep such a bot from ever
 * starting again.
 */
import realPool from '../utils/db.js';

const same = (a, b) => String(a) === String(b);
/** Discord's answers for "no such member here" and "no such user at all". */
const NOT_A_MEMBER = new Set([10007, 10013]);

/** Does that bot serve the server now: true, false, or null when it cannot be told from this process. */
function servesNow(manager, botId, guildId) {
    const client = manager?.clients?.get?.(botId) ?? manager?.remoteClients?.get?.(botId) ?? null;
    if (!client || !client.isReady?.()) return null;
    return !!client.guilds?.cache?.has?.(guildId);
}

/** Is the bot that holds the row a member of the server, as Discord says: true, false, or null when not known. */
async function memberNow(guild, botId) {
    if (!guild?.members?.fetch) return null;
    try {
        return !!(await guild.members.fetch({ user: String(botId), force: true }));
    } catch (err) {
        return NOT_A_MEMBER.has(Number(err?.code)) ? false : null;
    }
}

/**
 * What this process remembers, brought in line with a row that is this bot's: the manager's table and the
 * bot's own list. The command pass, the shortcut pass every five minutes and the server-scoped commands read
 * these, not the table, so without this a server joined while running waited for the next restart.
 */
function remember(guildId, botId, { manager, client }) {
    const id = String(guildId);
    if (manager?.guildBotMapping?.set && !same(manager.guildBotMapping.get(id), botId)) manager.guildBotMapping.set(id, botId);
    if (client && Array.isArray(client.assignedGuilds) && !client.assignedGuilds.some((g) => same(g, id))) client.assignedGuilds.push(id);
}

/**
 * A custom bot is in a server (it joined, or the process started and found it there).
 *
 * → 'mapped'  the server is this bot's: the row was there, was made now, or was taken from a bot that has gone
 * → 'other'   another custom bot serves the server, or holds its row and nothing says it has gone: not changed
 *
 * `took` names the bot the row was taken from, for the log. `guild` is asked about the holder when this
 * process does not run it; `client` is the joining bot, whose list of servers follows the row.
 */
export async function mapOnJoin(guildId, botId, assignedBy, { db = realPool, manager = globalThis.botManager, guild = null, client = null } = {}) {
    const mapped = (took = null) => { remember(guildId, botId, { manager, client }); return { state: 'mapped', holder: botId, took }; };

    const [[row]] = await db.execute('SELECT bot_id FROM guild_bot_mapping WHERE guild_id = ?', [guildId]);
    if (!row) {
        // Made only if it is still not there: a row written in between is somebody's decision and stays.
        await db.execute(
            `INSERT INTO guild_bot_mapping (guild_id, bot_id, assigned_at, assigned_by)
             VALUES (?, ?, NOW(), ?)
             ON DUPLICATE KEY UPDATE guild_id = guild_id`,
            [guildId, botId, assignedBy ?? null]);
        const [[now]] = await db.execute('SELECT bot_id FROM guild_bot_mapping WHERE guild_id = ?', [guildId]);
        return !now || same(now.bot_id, botId) ? mapped() : { state: 'other', holder: now.bot_id, took: null };
    }
    if (same(row.bot_id, botId)) return mapped();

    // The row is another bot's. It is taken only from a bot that is known to be gone: one that runs here and
    // is not in the server, one that is no longer a custom bot at all, or one Discord says is not a member.
    // "Cannot be told" keeps the row.
    let gone = false;
    const here = servesNow(manager, row.bot_id, guildId);
    if (here === false) gone = true;
    else if (here === null) {
        const [known] = await db.execute('SELECT bot_id FROM custom_bots WHERE bot_id = ? LIMIT 1', [row.bot_id]);
        gone = (Array.isArray(known) && known.length === 0) || (await memberNow(guild, row.bot_id)) === false;
    }
    if (!gone) return { state: 'other', holder: row.bot_id, took: null };

    const [r] = await db.execute(
        'UPDATE guild_bot_mapping SET bot_id = ?, assigned_at = NOW(), assigned_by = ? WHERE guild_id = ? AND bot_id = ?',
        [botId, assignedBy ?? null, guildId, row.bot_id]);
    return r?.affectedRows === 1 ? mapped(row.bot_id) : { state: 'other', holder: row.bot_id, took: null };
}

export default { mapOnJoin };
