/*
 * Wave B moderation data in /privacy (migration 505), called from core/stream-bot/privacy.js.
 *
 *   moderationExport(db, { profileId, accounts, prefix }) → { tables: { name: rows[] } }
 *       as the streamer: their moderation log, chat history, shared-ban membership and the bans they shared;
 *       as a viewer (their Twitch / Kick / YouTube accounts): their lines in any streamer's chat history and shared-list rows about them
 *   moderationDelete(db, { accounts, prefix }) → { table: count }
 *       a viewer's chat history lines, shared-list rows and matches about them. A streamer's own rows go with their profile
 *       (FK cascade), so nothing else is needed for them.
 * Nothing here throws when migration 505 has not run.
 */
import { createModStore } from './store.js';

export async function moderationExport(db, { profileId = null, accounts = [], prefix = 'stream_bot_' } = {}) {
    const tables = {};
    try {
        const s = createModStore({ db, prefix });
        if (!(await s.available())) return { tables };
        if (profileId) {
            for (const [name, rows] of Object.entries(await s.exportProfile(profileId))) if (rows?.length) tables[`${prefix}${name}`] = rows;
        }
        if (accounts.length) {
            const a = await s.exportAccounts(accounts);
            if (a.chat.length) tables[`${prefix}chat_log_your_messages`] = a.chat;
            if (a.sharedBans.length) tables[`${prefix}shared_bans_about_you`] = a.sharedBans;
        }
    } catch { /* not created yet */ }
    return { tables };
}

export async function moderationDelete(db, { accounts = [], prefix = 'stream_bot_' } = {}) {
    const counts = {};
    try {
        const s = createModStore({ db, prefix });
        if (!accounts.length || !(await s.available())) return counts;
        for (const [t, n] of Object.entries(await s.deleteAccounts(accounts))) if (n) counts[`${prefix}${t}`] = n;
    } catch { /* not created yet */ }
    return counts;
}

export default { moderationExport, moderationDelete };
