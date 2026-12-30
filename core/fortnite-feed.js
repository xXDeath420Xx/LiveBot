/*
 * A server's Fortnite feed (fortnite_feeds, posted by jobs/fortnite-feed-checker.js): added, changed and removed on the Content feeds page.
 *
 * What was posted is remembered per server and source (fortnite_feed_seen), so a source goes to one channel of a server. A new source
 * starts with everything that is there now as seen and posts only what comes after; for that to hold when a source comes back later, what was
 * remembered goes when it is taken out.
 */
import pool from '../utils/db.js';

/** What the feed can post. The same names as on the page (partials/manage/feeds.ejs FN_SOURCES). */
export const FORTNITE_SOURCES = Object.freeze({ vice: 'Vice', epic_news: 'Epic news', epic_status: 'Epic status', cosmetics: 'New cosmetics', shop: 'Item shop' });

/** Something the person can put right; the message is shown to them. */
export class FortniteFeedError extends Error {}

const sourcesOf = (feed) => { try { return JSON.parse(feed.sources || '[]'); } catch { return []; } };
const named = (keys) => keys.map((k) => FORTNITE_SOURCES[k]).join(', ');

/** The chosen sources: known ones, at least one, and none that another feed of this server posts already. */
async function checked(guildId, wanted, exceptId = 0) {
    const keys = Object.keys(FORTNITE_SOURCES).filter((k) => wanted.includes(k));
    if (!keys.length) throw new FortniteFeedError('Choose at least one thing to post.');
    const [others] = await pool.execute('SELECT id, sources FROM fortnite_feeds WHERE guild_id = ? AND id <> ?', [guildId, exceptId]);
    const taken = keys.filter((k) => others.some((f) => sourcesOf(f).includes(k)));
    if (taken.length) throw new FortniteFeedError(`Already posted in another channel of this server: ${named(taken)}. Take it out there first.`);
    return keys;
}

async function forget(guildId, keys) {
    for (const key of keys) await pool.execute('DELETE FROM fortnite_feed_seen WHERE guild_id = ? AND source = ?', [guildId, key]);
}

/** @returns {Promise<{ id: number, sources: string[] }>} */
export async function addFortniteFeed(guildId, { channelId, sources, pingRoleId = null }) {
    const keys = await checked(guildId, sources);
    await forget(guildId, keys);
    const [made] = await pool.execute('INSERT INTO fortnite_feeds (guild_id, channel_id, sources, ping_role_id, posted_from) VALUES (?, ?, ?, ?, NOW())',
        [guildId, channelId, JSON.stringify(keys), pingRoleId]);
    return { id: made.insertId, sources: keys };
}

/** Change what one feed posts. `switches`: { shop: true, vice: false }; what is not named stays. False when there is no such feed. */
export async function changeFortniteSources(guildId, id, switches) {
    const [[feed]] = await pool.execute('SELECT id, sources FROM fortnite_feeds WHERE id = ? AND guild_id = ?', [id, guildId]);
    if (!feed) return false;
    const before = sourcesOf(feed);
    const keys = await checked(guildId, Object.keys(FORTNITE_SOURCES).filter((k) => switches[k] ?? before.includes(k)), id);
    await forget(guildId, before.filter((k) => !keys.includes(k)));
    await pool.execute('UPDATE fortnite_feeds SET sources = ? WHERE id = ? AND guild_id = ?', [JSON.stringify(keys), id, guildId]);
    return true;
}

/** False when there is no such feed. */
export async function removeFortniteFeed(guildId, id) {
    const [[feed]] = await pool.execute('SELECT id, sources FROM fortnite_feeds WHERE id = ? AND guild_id = ?', [id, guildId]);
    if (!feed) return false;
    await pool.execute('DELETE FROM fortnite_feeds WHERE id = ? AND guild_id = ?', [id, guildId]);
    await forget(guildId, sourcesOf(feed));
    return true;
}

export default { FORTNITE_SOURCES, addFortniteFeed, changeFortniteSources, removeFortniteFeed };
