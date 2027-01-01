/*
 * A pasted list of streamers (Streamers page, "Paste a list"): what each line means. Nothing is looked up or written here.
 *
 * One streamer per line. A line is a link to the channel (twitch.tv/name, kick.com/name, youtube.com/@handle,
 * youtube.com/channel/UC…, tiktok.com/@name), or a bare name, which belongs to the platform chosen in the window. Lists are copied out
 * of another bot's dashboard, so a line may start with a bullet or a number, carry an @, end in a comma, or be the row of a table: the
 * link in it counts, else the name it starts with. A line that names somebody an earlier line named is a duplicate; a line that names nobody is
 * said so, with the reason. The names are checked the way the platforms write them, so nothing odd reaches a lookup.
 */
import { parseYouTubeStreamUrl } from './auto-track-rules.js';
import { pausedPlatformText } from './paused-platforms.js';

/** The platforms "Add a streamer" offers (partials/manage/add-streamer.ejs). */
export const PASTE_PLATFORMS = Object.freeze(['twitch', 'youtube', 'kick', 'tiktok']);
// Looked up with words out of the pasted text, so none of these has the names every object has ("constructor", "__proto__").
const table = (o) => Object.freeze(Object.assign(Object.create(null), o));
export const PLATFORM_LABEL = table({ twitch: 'Twitch', youtube: 'YouTube', kick: 'Kick', tiktok: 'TikTok' });

const UC = /^UC[A-Za-z0-9_-]{22}$/;
// Twitch: what utils/platforms/twitch.js isValidTwitchUsername lets through to Helix.
const NAME = table({
    twitch: /^[A-Za-z0-9_]{4,25}$/,
    kick: /^[A-Za-z0-9_-]{2,40}$/,
    tiktok: /^[A-Za-z0-9_.]{2,24}$/,
    youtube: /^[\p{L}\p{N}_.\-·]{3,30}$/u,
});
const NAME_RULE = table({
    twitch: 'A Twitch name has 4 to 25 letters, digits or underscores.',
    kick: 'A Kick name has letters, digits, dashes or underscores.',
    tiktok: 'A TikTok name has letters, digits, dots or underscores.',
    youtube: 'Give the @handle of the YouTube channel, or its UC… code.',
});

/** Whether `name` can be a channel of `platform`, as the platform writes names. */
export function validName(platform, name) {
    if (typeof name !== 'string' || !NAME[platform]) return false;
    return platform === 'youtube' && UC.test(name) ? true : NAME[platform].test(name);
}

const PLATFORM_WORD = table({ twitch: 'twitch', 'twitch.tv': 'twitch', kick: 'kick', 'kick.com': 'kick', youtube: 'youtube', yt: 'youtube', tiktok: 'tiktok' });
// The first cell of a table's heading row.
const HEADINGS = new Set(['streamer', 'streamers', 'name', 'names', 'username', 'usernames', 'user', 'users', 'channel', 'channels', 'login', 'platform', 'account']);
const HOSTS = table({
    'twitch.tv': 'twitch', 'kick.com': 'kick', 'tiktok.com': 'tiktok',
    'youtube.com': 'youtube', 'youtu.be': 'youtube', 'music.youtube.com': 'youtube', 'gaming.youtube.com': 'youtube',
});
// Pages of the sites that are not somebody's channel.
const NOT_A_CHANNEL = table({
    twitch: new Set(['directory', 'videos', 'settings', 'p', 'team', 'downloads', 'jobs', 'turbo', 'subscriptions', 'wallet', 'inventory', 'drops', 'search', 'popout', 'moderator', 'u', 'friends', 'store', 'legal', 'privacy']),
    kick: new Set(['categories', 'category', 'browse', 'following', 'search', 'dashboard', 'popout', 'video', 'videos', 'clips']),
});
const NOT_SUPPORTED = 'That is not a link to a Twitch, Kick, YouTube or TikTok channel.';
const LINK = /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}\/\S*/i;

/**
 * The channel a link names: { platform, name }, or { reason } when it is a link and names no channel that can be added,
 * or null when the text is no link at all.
 */
export function channelFromLink(raw) {
    const text = String(raw ?? '').trim();
    if (!/^https?:\/\//i.test(text) && !LINK.test(text)) return null;
    let u;
    try { u = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`); } catch { return { reason: NOT_SUPPORTED }; }
    const host = u.hostname.toLowerCase().replace(/\.$/, '').replace(/^(?:www|m|go)\./, '');
    const platform = HOSTS[host];
    const parts = u.pathname.split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
    if (!platform) {
        const other = host.split('.').at(-2) || '';
        return { reason: pausedPlatformText(other) || NOT_SUPPORTED };
    }
    if (platform === 'youtube') {
        const yt = parseYouTubeStreamUrl(u.href);
        if (yt?.channelId) return { platform, name: yt.channelId };
        const handle = yt?.url ? /\/@([^/]+)$/.exec(yt.url)?.[1] : null;
        if (handle && validName(platform, handle)) return { platform, name: handle };
        if (yt?.videoId) return { reason: 'That is a link to a video. Give the link to the channel.' };
        return { reason: 'Give the link with the @handle of the channel, or the one with /channel/.' };
    }
    let name = parts[0] || '';
    if (platform === 'tiktok') {
        if (!name.startsWith('@')) return { reason: 'Give the link to the TikTok profile, the one with the @name.' };
        name = name.slice(1);
    } else if (NOT_A_CHANNEL[platform].has(name.toLowerCase())) {
        return { reason: `That is a page of ${PLATFORM_LABEL[platform]}, not somebody's channel.` };
    }
    name = name.replace(/^@/, '');
    return validName(platform, name) ? { platform, name } : { reason: NAME_RULE[platform] };
}

// Zero-width characters and the byte order mark come along with copied text; a non-breaking space is a space.
const tidy = (s) => String(s).replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').replace(/[\u00A0\u2007\u202F]/g, ' ');
// What stands before the name in a list: bullets, "1." / "2)" / "(3)", a ticked box, the first bar of a table row.
const LEAD = /^(?:[-*•·‣▪◦–—>|]+\s*|\(?\d{1,4}[.)]\s+|\[[ xX✓]?\]\s*)/u;
// Brackets, quotes and the comma a line ends in; "<link>" and "[name](link)" are how chat programs write links.
const unwrap = (s) => s.replace(/^[<(\[{"'`]+/, '').replace(/[>)\]}"'`,;]+$/, '');
/** One name for one account in a list, however it was typed: 'twitch:somename'. */
export const streamerKey = (platform, name) => `${platform}:${platform === 'youtube' && UC.test(name) ? name : name.toLowerCase()}`;

function readLine(rawLine, defaultPlatform) {
    let s = tidy(rawLine).trim();
    for (let i = 0; i < 4 && LEAD.test(s); i++) s = s.replace(LEAD, '');
    if (!s) return null;

    // A link to a channel anywhere on the line is the streamer, whatever else the row says. Another link (to a picture, to a
    // Discord channel) is passed over, unless the line starts with it.
    const words = s.split(/[\s|]+/).map(unwrap).filter(Boolean);
    for (const [i, w] of words.entries()) {
        const md = /\]\((\S+?)\)?$/.exec(w);   // [name](link)
        const found = channelFromLink(md ? md[1] : w);
        if (found?.platform || (found && i === 0)) return found;
    }

    // A table row: its first cell. Cells are apart by a tab, a bar, a comma, a semicolon or more than one space.
    const cells = s.split(/\t|\||,|;| {2,}/).map((c) => c.trim()).filter(Boolean);
    const first = (cells[0] || '').split(/\s+/).map(unwrap).filter(Boolean);
    if (!first.length) return { reason: 'No name on this line.' };
    let platform = defaultPlatform;
    let name = first[0];
    const said = PLATFORM_WORD[name.toLowerCase().replace(/:$/, '')];
    const next = first[1] || (cells[1] || '').split(/\s+/).map(unwrap).filter(Boolean)[0];
    if (said && next) { platform = said; name = next; }
    else if (/^[a-z.]+:[^/]/i.test(name) && PLATFORM_WORD[name.split(':')[0].toLowerCase()]) {   // twitch:name
        platform = PLATFORM_WORD[name.split(':')[0].toLowerCase()];
        name = name.slice(name.indexOf(':') + 1);
    } else if (cells.length + first.length > 2 && HEADINGS.has(name.toLowerCase())) {
        return { reason: 'This looks like the heading of a table.' };
    }
    name = name.replace(/^@+/, '').replace(/[:.]+$/, '');
    if (!validName(platform, name)) return { reason: NAME_RULE[platform] };
    // "Some Name": a name as it is shown, not as it is written in the address, and its first word may be somebody else. Words after
    // the name pass only when they are the other columns of a row: a #channel, an @role, a number.
    const after = said ? first.slice(2) : first.slice(1);
    if (!after.every((w) => /^[#@<]|^\d+$/.test(w))) return { reason: 'More than one word on this line. Give the name as it is written in the address of the channel.' };
    return { platform, name };
}

/**
 * @param {string} text             what was pasted
 * @param {string} defaultPlatform  the platform of a bare name
 * @returns {{ entries: Array<{ line: number, text: string, status: 'ok'|'bad'|'duplicate', platform?: string, name?: string, key?: string,
 *            reason?: string, firstLine?: number }> }}  one entry per line that is not empty; line counts from 1
 */
export function parsePastedStreamers(text, defaultPlatform = 'twitch') {
    const platform = PASTE_PLATFORMS.includes(defaultPlatform) ? defaultPlatform : 'twitch';
    const entries = [];
    const seen = new Map();   // key -> line
    const lines = String(text ?? '').split(/\r\n|\r|\n/);
    lines.forEach((raw, i) => {
        const found = readLine(raw, platform);
        if (!found) return;
        const entry = { line: i + 1, text: tidy(raw).trim().slice(0, 120) };
        // A platform whose alerts are paused takes no new streamers, as in "Add a streamer" (core/paused-platforms.js).
        const reason = found.reason || pausedPlatformText(found.platform);
        if (reason) entries.push({ ...entry, status: 'bad', reason });
        else {
            const key = streamerKey(found.platform, found.name);
            const firstLine = seen.get(key);
            if (firstLine) entries.push({ ...entry, status: 'duplicate', platform: found.platform, name: found.name, key, firstLine });
            else {
                seen.set(key, i + 1);
                entries.push({ ...entry, status: 'ok', platform: found.platform, name: found.name, key });
            }
        }
    });
    return { entries };
}

export default { PASTE_PLATFORMS, PLATFORM_LABEL, validName, streamerKey, channelFromLink, parsePastedStreamers };
