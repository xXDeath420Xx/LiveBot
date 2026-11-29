/*
 * Wave F text to speech data in /privacy (migration 509), called from core/stream-bot/privacy.js.
 *
 *   ttsExport(db, { profileId, accounts, prefix }) → { tables: { name: rows[] } }
 *       as the streamer: the voices viewers saved in their channel and the request bookkeeping; as a viewer (their Twitch,
 *       Kick or YouTube accounts): the voices they saved and their requests in any streamer's channel
 *   ttsDelete(db, { accounts, prefix }) → { table: count }   a viewer's rows. A streamer's own rows go with their profile.
 * Nothing here throws when migration 509 has not run.
 */
import { createTtsStore } from './store.js';

export async function ttsExport(db, { profileId = null, accounts = [], prefix = 'stream_bot_' } = {}) {
    const tables = {};
    try {
        const s = createTtsStore({ db, prefix });
        if (!(await s.available())) return { tables };
        if (profileId) {
            const r = await s.exportProfile(profileId);
            if (r.voices.length) tables[`${prefix}tts_voices`] = r.voices;
            if (r.requests.length) tables[`${prefix}tts_requests`] = r.requests;
        }
        if (accounts.length) {
            const r = await s.exportAccounts(accounts);
            if (r.voices.length) tables[`${prefix}tts_voices_you_saved`] = r.voices;
            if (r.requests.length) tables[`${prefix}tts_requests_you_made`] = r.requests;
        }
    } catch { /* not created yet */ }
    return { tables };
}

export async function ttsDelete(db, { accounts = [], prefix = 'stream_bot_' } = {}) {
    const counts = {};
    try {
        const s = createTtsStore({ db, prefix });
        if (!accounts.length || !(await s.available())) return counts;
        const n = await s.deleteAccounts(accounts);
        if (n.voices) counts[`${prefix}tts_voices`] = n.voices;
        if (n.requests) counts[`${prefix}tts_requests`] = n.requests;
    } catch { /* not created yet */ }
    return counts;
}

export default { ttsExport, ttsDelete };
