/*
 * Wave C Effect board data in /privacy (migration 506), called from core/stream-bot/privacy.js.
 *
 *   effectsExport(db, { profileId, accounts, prefix }) → { tables: { name: rows[] } }
 *       as the streamer: the requests in their Effect board log; as a viewer (their Twitch / Kick accounts): the effects they
 *       asked for in any streamer's channel
 *   effectsDelete(db, { accounts, prefix }) → { table: count }
 *       a viewer's requests. A streamer's own rows go with their profile (FK cascade).
 * Nothing here throws when migration 506 has not run.
 */
import { createEffectStore } from './store.js';

export async function effectsExport(db, { profileId = null, accounts = [], prefix = 'stream_bot_' } = {}) {
    const tables = {};
    try {
        const s = createEffectStore({ db, prefix });
        if (!(await s.available())) return { tables };
        if (profileId) { const rows = await s.exportProfile(profileId); if (rows.length) tables[`${prefix}effect_requests`] = rows; }
        if (accounts.length) { const rows = await s.exportAccounts(accounts); if (rows.length) tables[`${prefix}effect_requests_you_made`] = rows; }
    } catch { /* not created yet */ }
    return { tables };
}

export async function effectsDelete(db, { accounts = [], prefix = 'stream_bot_' } = {}) {
    const counts = {};
    try {
        const s = createEffectStore({ db, prefix });
        if (!accounts.length || !(await s.available())) return counts;
        const n = await s.deleteAccounts(accounts);
        if (n) counts[`${prefix}effect_requests`] = n;
    } catch { /* not created yet */ }
    return counts;
}

export default { effectsExport, effectsDelete };
