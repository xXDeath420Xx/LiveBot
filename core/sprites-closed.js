/*
 * The sprite tracker was closed on 30 December 2026. (The Fortnite news feed and Fortnite in Game news go on; they have nothing to do with it.)
 *
 * Its tables stay until migrations/by-hand/781_drop_sprites.js has run. Until then this file is all that touches them:
 *   closeTrackerPosts()         once after a start: changes each tracker post into one sentence. What was done is marked in its row, so a
 *                               restart repeats nothing; what Discord did not answer for is tried again at the next start.
 *   exportTrackerAccounts(), deleteTrackerAccounts()   /privacy: the tracker accounts a member linked. Only our database is used.
 * Nothing reads the stored Epic sign-ins any more and nothing asks Epic for an account. After the drop all of this finds no tables and does
 * nothing; the file, its lines in core/privacy-map.js and the sentence on the privacy page can go then.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { fetchChannelIn } from '../utils/guild-channel.js';

export const CLOSED_ON = '30 December 2026';
export const POST_TEXT = `The sprite tracker was closed on ${CLOSED_ON}. This post is no longer updated.`;
const CLOSED = 2;   // epic_sprite_discord_embeds.broken: 0 fine, 1 could not be reached, 2 closed

const noTable = (err) => err?.code === 'ER_NO_SUCH_TABLE';
async function rowsOf(db, sql, params = []) {
    try { return (await db.execute(sql, params))[0]; } catch (err) { if (noTable(err)) return []; throw err; }
}
const botFor = (guildId) => global.botManager?.getClientForGuild?.(guildId) ?? global.botManager?.getDefaultClient?.() ?? null;

/** One tracker post becomes one sentence. True when that is done or can never be done (the post, the channel or the bot is gone). */
async function closePost(row, clientFor) {
    try {
        const channel = await fetchChannelIn(clientFor(row.guild_id), row.guild_id, row.channel_id);
        if (!channel) return false;
        const message = await channel.messages.fetch(row.message_id);
        await message.edit({ content: POST_TEXT, embeds: [], components: [], attachments: [], allowedMentions: { parse: [] } });
        return true;
    } catch (err) {
        return [10003, 10008, 50001, 50005].includes(Number(err?.code));   // no such channel, no such message, no access, another bot's message
    }
}

/** → how many posts were closed */
export async function closeTrackerPosts({ db = pool, clientFor = botFor } = {}) {
    let done = 0;
    for (const row of await rowsOf(db, 'SELECT id, guild_id, channel_id, message_id FROM epic_sprite_discord_embeds WHERE broken <> ?', [CLOSED])) {
        if (!(await closePost(row, clientFor))) continue;
        await db.execute('UPDATE epic_sprite_discord_embeds SET broken = ? WHERE id = ?', [CLOSED, row.id]);
        done++;
    }
    if (done) logger.info(`[SpritesClosed] ${done} tracker post(s) closed`);
    return done;
}

/** For index.js: once, when the bots have had time to connect. */
export function closeTrackerPostsSoon(ms = 2 * 60_000) {
    setTimeout(() => closeTrackerPosts().catch((err) => logger.warn(`[SpritesClosed] not finished, tried again at the next start: ${err.message}`)), ms).unref?.();
}

const linked = (db, userId) => rowsOf(db, 'SELECT sprite_account_id AS id FROM epic_sprite_discord_links WHERE discord_user_id = ?', [userId]);

/** What /privacy says about the tracker accounts a member linked. The Epic sign-in itself is never part of it. */
export async function exportTrackerAccounts(userId, db = pool) {
    const out = [];
    for (const { id } of await linked(db, userId)) {
        const [row] = await rowsOf(db, `SELECT display_name, username, share_id, is_public, created_at, first_synced_at, synced_at, state_json, garden_json, override_json, treasure_json
            FROM epic_sprite_accounts WHERE account_id = ?`, [id]);
        if (!row) continue;
        const { state_json, garden_json, override_json, treasure_json, ...plain } = row;
        const parsed = (text) => { try { return JSON.parse(text || 'null'); } catch { return null; } };
        out.push({
            epic_account_id: id, ...plain, epic_sign_in: 'stored, encrypted, no longer used; not included here',
            collection: parsed(state_json), earlier_collections: [garden_json, override_json, treasure_json].map(parsed).filter(Boolean),
            buy_back_list: await rowsOf(db, 'SELECT variant_name, source, added_at FROM epic_sprite_buyback WHERE account_id = ?', [id]),
            activity: await rowsOf(db, 'SELECT event_type, event_data, created_at FROM epic_sprite_events WHERE account_id = ? ORDER BY id DESC LIMIT 500', [id]),
        });
    }
    return out;
}

// Everything keyed by a tracker account. The account and the link that leads to it go last, so a delete that stops half-way can be run again.
const TABLES = [
    ['epic_sprite_events', 'account_id'], ['epic_sprite_buyback', 'account_id'], ['epic_sprite_discord_embeds', 'sprite_account_id'],
    ['epic_sprite_accounts', 'account_id'], ['epic_sprite_discord_links', 'sprite_account_id'],
];

/** Delete the tracker accounts a member linked, with everything kept for them. → { table: rows deleted } */
export async function deleteTrackerAccounts(userId, { db = pool, clientFor = botFor } = {}) {
    const deleted = {};
    for (const { id } of await linked(db, userId)) {
        const posts = await rowsOf(db, 'SELECT guild_id, channel_id, message_id FROM epic_sprite_discord_embeds WHERE sprite_account_id = ? AND broken <> ?', [id, CLOSED]);
        await Promise.all(posts.map((row) => closePost(row, clientFor)));
        for (const [table, column] of TABLES) {
            const [r] = await db.execute(`DELETE FROM ${table} WHERE ${column} = ?`, [id]);
            if (r.affectedRows) deleted[table] = (deleted[table] || 0) + r.affectedRows;
        }
    }
    return deleted;
}

export default { closeTrackerPosts, closeTrackerPostsSoon, exportTrackerAccounts, deleteTrackerAccounts };
