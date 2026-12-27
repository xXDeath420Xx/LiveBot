/*
 * Stream XP: the rules (pure, no DB, no Discord, no Twitch). Owner request 2026-12-27, for Member72's server.
 *
 * A server that switches Stream XP on (Leveling page, level_config.stream_xp_*) gives its members server XP for
 * supporting each other on Twitch:
 *   watch  watch_xp for each 5-minute check a member is in another member's live chat (lurking counts: Twitch lists
 *          everyone connected to chat, chatting or not). At most ONE stream per check, so lurking in several tabs
 *          earns no more than one.
 *   chat   chat_xp for a message in another member's live stream, at most once per chat_cooldown seconds; messages of
 *          3 characters or less, and a repeat of the member's previous message, do not count.
 *   raid   raid_xp to the streamer who raids another member's live stream, at most once per raider and target per
 *          RAID_REPEAT_MS.
 * Watch and chat XP together stop at daily_cap per member per day (UTC; 0 = no cap). Raids are not capped.
 * Nobody earns anything in their own stream.
 *
 * Who counts: members who linked their Twitch account themselves (community_twitch_links.link_source 'oauth', the
 * /link/twitch sign-in, or 'confirmed' by staff). Name-match guesses ('guess') never count: crediting a guess would
 * give one person's support to somebody else. The member's stream counts once they are linked, and the server they
 * are in has Stream XP on.
 */

export const SAMPLE_MINUTES = 5;
export const RAID_REPEAT_MS = 30 * 60_000;
export const MIN_MESSAGE_CHARS = 4;
/*
 * community_twitch_links.link_source values that prove who a Twitch account belongs to:
 *   oauth     the member signed in to it at /link/twitch
 *   admin     a server admin linked it (Twitch role sync page)
 *   confirmed set by hand / migration 194
 *   presence  Discord showed the member streaming on it (the Streaming status comes from the Twitch account they
 *             connected to Discord; events/presenceUpdate.js records it)
 * 'guess' (a name match, the column default) never counts. When two links disagree, the stronger source wins, then
 * the most recent.
 */
export const TRUSTED_LINK_SOURCES = Object.freeze(['oauth', 'admin', 'confirmed', 'presence']);
const SOURCE_RANK = Object.freeze({ oauth: 3, admin: 2, confirmed: 2, presence: 1 });

/** Twitch logins: 3-25 of a-z 0-9 _ (Discord usernames may also hold '.', which never matches). */
export const TWITCH_LOGIN = /^[a-z0-9_]{3,25}$/;

/** Ranges the Leveling page accepts (core/leveling-settings.js saves within them). */
export const LIMITS = Object.freeze({
    watch: [0, 100], chat: [0, 100], chatCooldown: [10, 3600], raid: [0, 1000], dailyCap: [0, 100000],
});
export const STREAM_XP_DEFAULTS = Object.freeze({
    enabled: false, watch: 10, chat: 5, chatCooldown: 60, raid: 100, dailyCap: 500, matchNames: true,
});

const clamp = (v, [lo, hi], dflt) => {
    const n = Number(v);
    if (v === null || v === undefined || v === '' || !Number.isFinite(n)) return dflt;
    return Math.min(hi, Math.max(lo, Math.round(n)));
};

/** A level_config row → the Stream XP settings (columns from migration 561; missing columns → the defaults). */
export function streamXpConfig(row = {}) {
    const d = STREAM_XP_DEFAULTS;
    return {
        enabled: row?.stream_xp_enabled === 1 || row?.stream_xp_enabled === true || row?.stream_xp_enabled === '1',
        watch: clamp(row?.stream_xp_watch, LIMITS.watch, d.watch),
        chat: clamp(row?.stream_xp_chat, LIMITS.chat, d.chat),
        chatCooldown: clamp(row?.stream_xp_chat_cooldown_seconds, LIMITS.chatCooldown, d.chatCooldown),
        raid: clamp(row?.stream_xp_raid, LIMITS.raid, d.raid),
        dailyCap: clamp(row?.stream_xp_daily_cap, LIMITS.dailyCap, d.dailyCap),
        // migration 562; a missing column means the default (on)
        matchNames: row?.stream_xp_match_names === undefined || row?.stream_xp_match_names === null
            ? d.matchNames
            : (row.stream_xp_match_names === 1 || row.stream_xp_match_names === true || row.stream_xp_match_names === '1'),
    };
}

/** The Leveling page's form → the level_config columns (always inside LIMITS). */
export function streamXpColumnsFromForm(body = {}) {
    const on = (v) => v === true || v === 1 || v === '1' || v === 'on' || v === 'true';
    const d = STREAM_XP_DEFAULTS;
    return {
        stream_xp_enabled: on(body.stream_xp_enabled) ? 1 : 0,
        stream_xp_watch: clamp(body.stream_xp_watch, LIMITS.watch, d.watch),
        stream_xp_chat: clamp(body.stream_xp_chat, LIMITS.chat, d.chat),
        stream_xp_chat_cooldown_seconds: clamp(body.stream_xp_chat_cooldown_seconds, LIMITS.chatCooldown, d.chatCooldown),
        stream_xp_raid: clamp(body.stream_xp_raid, LIMITS.raid, d.raid),
        stream_xp_daily_cap: clamp(body.stream_xp_daily_cap, LIMITS.dailyCap, d.dailyCap),
        stream_xp_match_names: on(body.stream_xp_match_names) ? 1 : 0,
    };
}

/** "2026-12-27" for a time (UTC day: the daily cap's day). */
export const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);

/** How much of `xp` still fits under the day's cap (raids pass `cap` 0). */
export function underCap(xp, earnedToday, cap) {
    const want = Math.max(0, Math.floor(Number(xp) || 0));
    if (!cap) return want;
    return Math.max(0, Math.min(want, cap - Math.max(0, Number(earnedToday) || 0)));
}

/** Does a chat message count (not 3 characters or less, not the member's previous message again)? */
export function countsAsMessage(text, previous = null) {
    const t = String(text ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
    if (t.length < MIN_MESSAGE_CHARS) return false;
    return previous == null || t !== String(previous).trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Who earns watch XP in one check, and in which stream.
 *   channels  [{ channelId, streamerTwitchId, present: Set<twitchUserId> }]  the live streams of this server's members
 *   members   Map<twitchUserId, discordUserId>                              this server's linked members
 * → Map<discordUserId, channelId>. A member in several streams is credited once, to the stream with the fewest
 * credited supporters so far (spreads support, like a lurk rotation); never in their own stream.
 */
export function watchCredits(channels = [], members = new Map()) {
    const credited = new Map();
    const counts = new Map(channels.map((c) => [String(c.channelId), 0]));
    // smallest audiences first, then by channel id, so the result does not depend on input order
    const order = [...channels].sort((a, b) => (a.present?.size || 0) - (b.present?.size || 0) || String(a.channelId).localeCompare(String(b.channelId)));
    const wants = new Map(); // discord id -> [channelId...]
    for (const c of order) {
        for (const tw of c.present || []) {
            const did = members.get(String(tw));
            if (!did || String(tw) === String(c.streamerTwitchId)) continue;
            if (!wants.has(did)) wants.set(did, []);
            wants.get(did).push(String(c.channelId));
        }
    }
    for (const [did, list] of [...wants.entries()].sort((a, b) => a[1].length - b[1].length || a[0].localeCompare(b[0]))) {
        let best = list[0];
        for (const ch of list) if (counts.get(ch) < counts.get(best)) best = ch;
        credited.set(did, best);
        counts.set(best, counts.get(best) + 1);
    }
    return credited;
}

/** May this raid pay (raider ≠ target, both linked members of the server, not the same pair again within RAID_REPEAT_MS)? */
export function raidPays({ raiderTwitchId, targetTwitchId, members, lastRaidAt = null, now }) {
    if (!raiderTwitchId || !targetTwitchId || String(raiderTwitchId) === String(targetTwitchId)) return false;
    if (!members.has(String(raiderTwitchId)) || !members.has(String(targetTwitchId))) return false;
    return lastRaidAt == null || now - lastRaidAt >= RAID_REPEAT_MS;
}

/**
 * Linked accounts → one Twitch account per member and one member per Twitch account, from rows of
 * community_twitch_links (any server's row: one sign-in covers every server). Rows that are not TRUSTED_LINK_SOURCES
 * are ignored. When a Twitch account is linked to two Discord accounts (or a member to two Twitch accounts), the
 * stronger source wins (SOURCE_RANK), then the most recent link.
 *   rows [{ discord_user_id, twitch_user_id, twitch_username, link_source, last_checked }]
 * → { byTwitch: Map<twitchId, discordId>, byDiscord: Map<discordId, { twitchId, login }>, byLogin: Map<login, discordId> }
 */
export function trustedLinks(rows = []) {
    const t = (r) => (r.last_checked ? new Date(r.last_checked).getTime() : 0) || 0;
    const good = rows.filter((r) => TRUSTED_LINK_SOURCES.includes(r.link_source)
        && /^\d{1,20}$/.test(String(r.twitch_user_id ?? '')) && /^\d{15,25}$/.test(String(r.discord_user_id ?? '')))
        .sort((a, b) => (SOURCE_RANK[b.link_source] || 0) - (SOURCE_RANK[a.link_source] || 0) || t(b) - t(a));
    const byDiscord = new Map();
    const byTwitch = new Map();
    const byLogin = new Map();
    for (const r of good) {
        const did = String(r.discord_user_id);
        const tw = String(r.twitch_user_id);
        if (byDiscord.has(did) || byTwitch.has(tw)) continue;
        byDiscord.set(did, { twitchId: tw, login: String(r.twitch_username || '').toLowerCase() || null });
        byTwitch.set(tw, did);
        const login = String(r.twitch_username || '').toLowerCase();
        if (login && !byLogin.has(login)) byLogin.set(login, did);
    }
    return { byTwitch, byDiscord, byLogin };
}

/*
 * Name matching, for viewers only (servers' "Twitch names that match Discord usernames" switch, on by default): a
 * Twitch viewer whose login is exactly a member's Discord username (the unique @name, never the changeable nickname)
 * earns as that member, with no linking. Real links always win: a Twitch account linked to anyone is never name-matched,
 * and neither is a member linked to a different Twitch account. Never used to decide which streams count (otherwise
 * a member renaming themselves after a large streamer would make every member watching that streamer earn).
 *   login      the viewer's Twitch login;  twitchId  their Twitch id when known (chat, raids), else null
 *   usernames  Map<lower-case Discord username, discordId> of the server's members (bots left out)
 *   links      trustedLinks(...)
 * → discordId | null
 */
export function nameMatch({ login, twitchId = null, usernames, links }) {
    const l = String(login || '').toLowerCase();
    if (!usernames?.size || !TWITCH_LOGIN.test(l)) return null;
    if (twitchId && links?.byTwitch?.has(String(twitchId))) return null;
    if (links?.byLogin?.has(l)) return null;
    const did = usernames.get(l);
    if (!did || links?.byDiscord?.has(String(did))) return null;
    return String(did);
}
