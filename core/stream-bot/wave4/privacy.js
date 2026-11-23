/*
 * Stream bot wave 4 data in /privacy (migration 484), called from core/stream-bot/privacy.js.
 *
 *   wave4Export(db, { accounts, prefix }) → { tables: { name: rows[] } }   the groups a viewer was put in, in every channel
 *   wave4Delete(db, { accounts, prefix }) → { table: count }
 * A streamer's own groups go with their profile (FK cascade); a viewer's memberships also go when their viewer record is
 * deleted (FK cascade on stream_bot_viewers). Values that expire are rows of stream_bot_variables, already covered.
 * Nothing here throws when migration 484 has not run.
 */
import { createGroupStore } from './groups.js';

export async function wave4Export(db, { accounts = [], prefix = 'stream_bot_' } = {}) {
    const tables = {};
    try {
        const gs = createGroupStore({ db, prefix });
        if (!accounts.length || !(await gs.available())) return { tables };
        const rows = await gs.exportAccounts(accounts);
        if (rows.length) tables[`${prefix}group_members_about_you`] = rows;
    } catch { /* not created yet */ }
    return { tables };
}

export async function wave4Delete(db, { accounts = [], prefix = 'stream_bot_' } = {}) {
    const counts = {};
    try {
        const gs = createGroupStore({ db, prefix });
        if (!accounts.length || !(await gs.available())) return counts;
        const n = await gs.deleteAccounts(accounts);
        if (n) counts[`${prefix}group_members`] = n;
    } catch { /* not created yet */ }
    return counts;
}

export default { wave4Export, wave4Delete };
