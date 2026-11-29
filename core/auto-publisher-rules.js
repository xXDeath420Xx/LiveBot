/**
 * Which announcement channels the auto-publisher publishes (migration 516, auto_publisher_config.channel_ids).
 * Pure functions, no database: core/auto-publisher.js, /alerts autopublish and the dashboard's Utilities page
 * all use them, and tests/auto-publisher-channels.test.js covers them.
 *
 * channel_ids NULL means every announcement channel, which is how auto-publish worked before the column existed,
 * so a server that never chooses channels sees no change. A list means only those channels; a message in any
 * other channel is left alone. A saved value that cannot be read (or holds no channel ids) publishes nothing:
 * it fails closed, it never widens to every channel. Going back to every channel is always an explicit action
 * (/alerts autopublish all-channels, or "Every announcement channel" on the dashboard).
 */

/** Discord snowflakes only: anything else in a saved list or a form post is dropped. */
const SNOWFLAKE = /^\d{17,20}$/;

/** A server can choose this many channels; more are dropped (no server has close to this many announcement channels). */
export const MAX_AUTO_PUBLISH_CHANNELS = 100;

const isUnset = (value) => value === null || value === undefined || value === '';

/**
 * The saved list as an array of ids, or null for "every announcement channel" (only when nothing is saved).
 * Accepts the column as the pool returns it (a JSON string, since the pools use jsonStrings) or an array.
 * A saved value that is unreadable or has no valid ids gives [] (publish nothing; see channelListUnreadable).
 */
export function parseChannelIds(value) {
    if (isUnset(value)) return null;
    let list = value;
    if (typeof value === 'string') {
        try { list = JSON.parse(value); } catch { return []; }
    }
    if (!Array.isArray(list)) return [];
    return [...new Set(list.map(String).filter(id => SNOWFLAKE.test(id)))];
}

/** True when a saved value exists but holds no usable channel id (corrupt or hand-edited): nothing is published. */
export function channelListUnreadable(value) {
    const ids = parseChannelIds(value);
    return ids !== null && ids.length === 0;
}

/** The row as the bot uses it: { is_enabled, channel_ids (array | null), channel_ids_unreadable }. No row = off. */
export function configFromRow(row) {
    return {
        is_enabled: Boolean(row && Number(row.is_enabled) === 1),
        channel_ids: parseChannelIds(row?.channel_ids),
        channel_ids_unreadable: channelListUnreadable(row?.channel_ids),
    };
}

/** True when a message in this channel is published: no saved list = every channel, a list = only those. */
export function shouldPublishIn(channelIds, channelId) {
    const ids = parseChannelIds(channelIds);
    return ids === null || ids.includes(String(channelId));
}

/**
 * A list to save: deduplicated snowflakes for which `keep(id)` is true (the caller checks the guild's channels,
 * so ids from another server and text channels are dropped), capped at MAX_AUTO_PUBLISH_CHANNELS.
 * Nothing left gives null; callers treat that as "no channels chosen", never as "every channel".
 */
export function normalizeChannelIds(raw, keep = () => true) {
    const list = Array.isArray(raw) ? raw : (isUnset(raw) ? [] : [raw]);
    const ids = [...new Set(list.map(String).filter(id => SNOWFLAKE.test(id)))]
        .filter(id => keep(id))
        .slice(0, MAX_AUTO_PUBLISH_CHANNELS);
    return ids.length ? ids : null;
}

/**
 * The value to store in channel_ids: a JSON array, or SQL NULL for every channel. Only an explicit null means
 * NULL: an empty (or id-less) list throws, so a bug upstream can never turn "no channels" into "every channel".
 */
export function channelIdsForDb(ids) {
    if (ids === null) return null;
    const list = Array.isArray(ids) ? normalizeChannelIds(ids) : null;
    if (!list) throw new Error('channelIdsForDb: no channel ids to save (pass null for every announcement channel)');
    return JSON.stringify(list);
}

/**
 * Add one channel to the saved list. `full` is true (and nothing changes) at the cap.
 * @returns {{ ids: string[], changed: boolean, full: boolean }}
 */
export function addChannelId(current, channelId) {
    const ids = parseChannelIds(current) || [];
    const id = String(channelId);
    if (!SNOWFLAKE.test(id) || ids.includes(id)) return { ids, changed: false, full: false };
    if (ids.length >= MAX_AUTO_PUBLISH_CHANNELS) return { ids, changed: false, full: true };
    return { ids: [...ids, id], changed: true, full: false };
}

/**
 * Remove one channel from the saved list. The last chosen channel is never removed (`last` is true and nothing
 * changes): going back to every channel is /alerts autopublish all-channels, and stopping is disable.
 * @returns {{ ids: string[]|null, changed: boolean, last: boolean }}
 */
export function removeChannelId(current, channelId) {
    const ids = parseChannelIds(current);
    const id = String(channelId);
    if (!ids || !ids.includes(id)) return { ids, changed: false, last: false };
    if (ids.length === 1) return { ids, changed: false, last: true };
    return { ids: ids.filter(x => x !== id), changed: true, last: false };
}

/**
 * The dashboard's save (POST update-autopublisher): what to store in channel_ids.
 *   body.channel_scope  'all' | 'only'; missing = an older page without the picker (channels left as they are)
 *   body.channel_ids    the selected options (one string or an array)
 *   saved               the list saved now (array | null), so a chosen channel that was deleted since is kept
 *                       while it is still selected (it is listed as "deleted channel" and can be deselected)
 *   isAnnouncement(id)  true for an announcement channel of this server (freshly fetched)
 *   opts.stale          the fetch failed and isAnnouncement reads the bot's cache: a selected channel the cache
 *                       does not know is not dropped silently; the save is refused with a "reload" error
 * @returns {{ action: 'keep' } | { action: 'set', ids: string[]|null } | { action: 'error', error: string }}
 *   ids null = every announcement channel, only ever from an explicit 'all'.
 */
export const STALE_CHANNEL_LIST_ERROR = 'the_channel_list_may_be_out_of_date_reload_the_page_and_save_again';

export function dashboardChannelChoice(body, saved, isAnnouncement, { stale = false } = {}) {
    const scope = body?.channel_scope;
    if (scope === undefined || scope === null || scope === '') return { action: 'keep' };
    if (scope === 'all') return { action: 'set', ids: null };
    if (scope !== 'only') return { action: 'error', error: 'unknown_channel_choice' };
    const before = new Set(parseChannelIds(saved) || []);
    const keep = id => isAnnouncement(id) || before.has(id);
    const posted = normalizeChannelIds(body.channel_ids) || [];
    if (stale && posted.some(id => !keep(id))) return { action: 'error', error: STALE_CHANNEL_LIST_ERROR };
    const ids = normalizeChannelIds(posted, keep);
    if (!ids) return { action: 'error', error: 'choose_at_least_one_announcement_channel_or_pick_every_announcement_channel' };
    return { action: 'set', ids };
}

/** One line for replies and the dashboard: which channels are published. */
export function describeScope(channelIds) {
    const ids = Array.isArray(channelIds) ? channelIds : parseChannelIds(channelIds);
    if (!ids) return 'every announcement channel';
    if (!ids.length) return 'no channels (the saved channel list could not be read)';
    return ids.length === 1 ? 'only <#' + ids[0] + '>' : 'only ' + ids.map(id => '<#' + id + '>').join(', ');
}
