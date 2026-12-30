/**
 * The public page of a channel, for links in posts, commands and pages.
 *
 * A YouTube channel is stored by its id (UC and 22 more characters) or by its handle, and each has its own address:
 * youtube.com/channel/<id> and youtube.com/@<handle>. The wrong one of the two is "not found".
 */
const YOUTUBE_ID = /^UC[\w-]{22}$/;
const PAGES = {
    twitch: (u) => `https://twitch.tv/${u}`,
    kick: (u) => `https://kick.com/${u}`,
    youtube: (u) => (YOUTUBE_ID.test(u) ? `https://www.youtube.com/channel/${u}` : `https://www.youtube.com/@${u}`),
    tiktok: (u) => `https://tiktok.com/@${u}`,
    facebook: (u) => `https://facebook.com/gaming/${u}`,
};

/** The address, or null for a platform without one here. */
export function channelUrl(platform, name) {
    const u = String(name ?? '').trim().replace(/^@/, '');
    return (u && PAGES[String(platform || '').toLowerCase()]?.(u)) || null;
}

export default channelUrl;
