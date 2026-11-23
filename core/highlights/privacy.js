/*
 * Stream highlights in /privacy (migration 485), called from core/stream-bot/privacy.js for a streamer's own profile.
 *
 *   highlightsExport(db, profileId) → { name: rows[] }   their broadcasts, moments and per-minute chat counts
 * Delete: every highlights table has a foreign key to stream_bot_profiles with ON DELETE CASCADE, so deleting the profile
 * removes them. There is nothing about viewers to export or delete: no text, no names and no chatter ids are stored.
 * Nothing here throws when migration 485 has not run.
 */
import { createHighlightStore } from './store.js';

export async function highlightsExport(db, profileId) {
    const out = {};
    if (!db || !profileId) return out;
    try {
        const s = createHighlightStore({ db });
        if (!(await s.available())) return out;
        const { streams, moments, minutes } = await s.exportProfile(profileId);
        if (streams.length) out.highlight_streams = streams;
        if (moments.length) out.highlight_moments = moments;
        if (minutes.length) out.highlight_chat_minutes = minutes;
    } catch { /* not created yet */ }
    return out;
}

export default { highlightsExport };
