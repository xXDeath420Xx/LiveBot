/*
 * What the Music page's General and Playback forms save (POST /manage/:guildId/music/config and /music/advanced in
 * dashboard/server.js), as music_config columns for utils/music_helpers.js updateMusicConfig. "Only in these channels" and
 * the start volume are saved only when the form sent them (it always does), so nothing else that posts here clears them.
 * Pure; tested in tests/music-page.test.js.
 */
const SNOWFLAKE = /^\d{17,20}$/;
const id = (value) => (SNOWFLAKE.test(String(value ?? '')) ? String(value) : null);
const ids = (value) => [...new Set([].concat(value ?? []).map(id).filter(Boolean))];
const on = (value) => (value === 'on' ? 1 : 0);
/** A whole number from 1 to 100, or `otherwise` when nothing usable was typed. */
const percent = (value, otherwise) => { const n = parseInt(value, 10); return n > 0 ? Math.min(100, n) : otherwise; };

export function musicGeneralFrom(body = {}) {
    return {
        enabled: on(body.enabled),
        dj_role_id: id(body.djRoleId),
        ...('musicChannelIds' in body ? { text_channel_ids: JSON.stringify(ids(body.musicChannelIds)) } : {}),
    };
}

/** The Web player form (POST /music/web-player). */
export const webPlayerFrom = (body = {}) => ({ web_player: on(body.webPlayer) });

export function musicPlaybackFrom(body = {}) {
    return {
        autoplay_enabled: on(body.autoplayEnabled),
        autoplay_source: body.autoplaySource === 'ai' ? 'ai' : 'youtube',
        request_channel_id: id(body.requestChannelId),
        vote_skip_enabled: on(body.voteSkipEnabled),
        vote_skip_percentage: percent(body.voteSkipPercentage, 50),
        ...('startVolume' in body ? { start_volume: percent(body.startVolume, null) } : {}),
        // Only a switch somebody moved is stored. Left alone it stays "not chosen": on once the bot has the permission.
        ...('songStatusWas' in body && on(body.songStatus) !== Number(body.songStatusWas) ? { song_status: on(body.songStatus) } : {}),
    };
}
