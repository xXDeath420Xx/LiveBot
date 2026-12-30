/*
 * What our own bots change in Discord, why and for whom (2026-12-29).
 *
 * Discord's audit log names the bot, never the person who asked it to. Every discord.js request of every process passes
 * core/rest-delete-hook.js just before it is sent; for a change to a member, a channel, a role, the server ... it leaves a
 * note here: which bot, which feature (the first stack frame of the repo, as for deleted messages), the reason it gave, and
 * for whom (core/correlation.js: who used the command or button, who is signed in to the dashboard). core/log-who.js reads
 * the note when the audit entry names one of our bots, or where Discord writes no entry at all (cleared reactions).
 *
 * The last few notes of a key are kept in this process and in the shared Redis (cf:did:<key>, a list), because a change made
 * by the dashboard is logged by the process that holds the bot's gateway session. The key says what was changed, never a
 * token: routes with one (webhooks, interactions) are not looked at.
 */
import { featureLabel, withTimeout } from './delete-attribution.js';

export const KEY_PREFIX = 'cf:did:';
export const NOTE_TTL_MS = 10 * 60_000;
const KEEP = 5;                      // notes per key: two people may do the same to the same thing
const SAME_MOMENT_MS = 15_000;       // closer together than this, which of two requests a change was is not told by the time

/** Letters and digits only: Discord turns "Staff Chat!" into "staff-chat" before it tells anybody the name. */
const slug = (name) => String(name ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '').slice(0, 60);

/** A reason as it is compared with the one in Discord's entry. */
const words = (reason) => String(reason ?? '').slice(0, 300).replace(/\s+/g, ' ').trim();

/** The keys of a note: the hook writes them, the logs ask for them. */
export const noteKeys = Object.freeze({
    /** One role given to (add) or taken from a member. */
    role: (guildId, userId, roleId, add) => `role${add ? '+' : '-'}:${guildId}:${userId}:${roleId}`,
    /** Another change to a member: roles (several at once), nick, timeout, mute, deaf, channel, kick, ban, unban. */
    member: (guildId, userId, what) => `member:${guildId}:${userId}:${what}`,
    /** Anything with an id of its own: a channel, thread, role, emoji, sticker, sound, event, rule, the server. */
    thing: (id) => `thing:${id}`,
    /** The same, deleted. */
    gone: (id) => `gone:${id}`,
    /** Something new, noted before Discord gave it an id: by where it goes and its name. */
    made: (parentId, kind, name = '') => `made:${parentId}:${kind}:${slug(name)}`,
    /** What one role or member may do in one channel. */
    rule: (channelId, targetId) => `rule:${channelId}:${targetId}`,
    invite: (code) => `invite:${code}`,
    pin: (channelId) => `pin:${channelId}`,
    /** Reactions cleared from a message: all of them, or one emoji. */
    reactions: (messageId, emoji = '') => `react:${messageId}:${emoji}`,
});

const ID = '(\\d{17,20})';
const route = (path) => new RegExp(`^${path.replaceAll(':id', ID)}$`);
const K = noteKeys;
const MEMBER_FIELDS = { roles: 'roles', nick: 'nick', communication_disabled_until: 'timeout', mute: 'mute', deaf: 'deaf', channel_id: 'channel' };
const COLLECTIONS = { channels: 'channel', roles: 'role', emojis: 'emoji', stickers: 'sticker', 'soundboard-sounds': 'sound', 'scheduled-events': 'event', 'auto-moderation/rules': 'automod' };
const COLLECTION = `(${Object.keys(COLLECTIONS).join('|')})`;

// [methods, route, (match, body, method) => keys]
const CHANGES = [
    [['PUT', 'DELETE'], route('/guilds/:id/members/:id/roles/:id'), ([g, u, r], _b, m) => [K.role(g, u, r, m === 'PUT')]],
    [['PATCH'], route('/guilds/:id/members/:id'), ([g, u], body) => Object.entries(MEMBER_FIELDS).filter(([field]) => body?.[field] !== undefined).map(([, what]) => K.member(g, u, what))],
    [['PATCH'], route('/guilds/:id/members/(?:@|%40)me'), ([g], body, _m, botId) => (botId && body?.nick !== undefined ? [K.member(g, botId, 'nick')] : [])],
    [['DELETE'], route('/guilds/:id/members/:id'), ([g, u]) => [K.member(g, u, 'kick')]],
    [['PUT', 'DELETE'], route('/guilds/:id/bans/:id'), ([g, u], _b, m) => [K.member(g, u, m === 'PUT' ? 'ban' : 'unban')]],
    [['POST'], route('/guilds/:id/bulk-ban'), ([g], body) => (body?.user_ids || []).slice(0, 200).map((u) => K.member(g, u, 'ban'))],
    [['PATCH'], route('/guilds/:id'), ([g]) => [K.thing(g)]],
    [['POST'], new RegExp(`^/guilds/${ID}/${COLLECTION}$`), ([g, kind], body) => [K.made(g, COLLECTIONS[kind], body?.name)]],
    [['PATCH', 'DELETE'], new RegExp(`^/guilds/${ID}/${COLLECTION}/${ID}$`), ([, , id], _b, m) => [m === 'DELETE' ? K.gone(id) : K.thing(id)]],
    [['PATCH', 'DELETE'], route('/channels/:id'), ([c], _b, m) => [m === 'DELETE' ? K.gone(c) : K.thing(c)]],
    [['PUT', 'DELETE'], route('/channels/:id/permissions/:id'), ([c, o]) => [K.rule(c, o)]],
    [['POST'], route('/channels/:id/threads'), ([c], body) => [K.made(c, 'thread', body?.name)]],
    [['POST'], route('/channels/:id/messages/:id/threads'), ([c], body) => [K.made(c, 'thread', body?.name)]],
    [['POST'], route('/channels/:id/invites'), ([c]) => [K.made(c, 'invite')]],
    [['DELETE'], /^\/invites\/([A-Za-z0-9-]{2,40})$/, ([code]) => [K.invite(code)]],
    [['PUT', 'DELETE'], route('/channels/:id/pins/:id'), ([c]) => [K.pin(c)]],
    [['PUT', 'DELETE'], route('/channels/:id/messages/pins/:id'), ([c]) => [K.pin(c)]],
    [['DELETE'], route('/channels/:id/messages/:id/reactions'), ([, m]) => [K.reactions(m)]],
    [['DELETE'], new RegExp(`^/channels/${ID}/messages/${ID}/reactions/([^/]+)$`), ([, m, emoji]) => [K.reactions(m, emojiKey(emoji))]],
    [['POST'], /^\/stage-instances$/, (_x, body) => (/^\d{17,20}$/.test(String(body?.channel_id)) ? [K.made(body.channel_id, 'stage')] : [])],
    [['PATCH', 'DELETE'], route('/stage-instances/:id'), ([c]) => [K.made(c, 'stage')]],
];

/** One emoji as the key has it: the id of a custom one ("name:123", "%3Aname%3A123"), else the emoji itself. */
export function emojiKey(emoji) {
    let text = String(emoji ?? '');
    try { text = decodeURIComponent(text); } catch { /* not encoded */ }
    return text.match(/(\d{17,20})$/)?.[1] || text;
}

/**
 * The keys of what a REST request changes, or null when it changes nothing the logs tell of.
 * @param {string|null} botId  who asks, for the bot's own nickname
 */
export function changedBy(method, fullRoute, body, botId = null) {
    const m = String(method || '').toUpperCase();
    if (m === 'GET') return null;
    const path = String(fullRoute || '').split('?')[0];
    for (const [methods, re, keys] of CHANGES) {
        if (!methods.includes(m)) continue;
        const hit = path.match(re);
        if (!hit) continue;
        const list = keys(hit.slice(1), body, m, botId);
        return list.length ? list : null;
    }
    return null;
}

/** Voice channels that members make by joining the channel for it. core/log-manager.js knows by this name that the bot made or removed one. */
export const ROOM_FEATURE = 'temporary voice channels';

/** What a log calls a feature that changes members, channels or roles; anything else has its name from the delete logs. */
const LABELS = Object.freeze({
    'core/autoroles.js': 'join roles',
    'core/reaction-role-manager.js': 'reaction roles',
    'core/leveling-manager.js': 'level reward',
    'jobs/leveling-monthly-reset.js': 'monthly level reset',
    'core/statrole-manager.js': 'stat roles',
    'core/stream-manager.js': 'live role',
    'core/live-role-grants.js': 'live role',
    'core/presence-live-role.js': 'live role',
    'core/mute-role.js': 'mute role',
    'core/verification.js': 'verification',
    'core/sticky-roles-manager.js': 'sticky roles',
    'core/loyalty-manager.js': 'loyalty reward',
    'core/kofi-manager.js': 'Ko-fi role',
    'core/boost-thanks.js': 'booster role',
    'core/colour-picker-manager.js': 'colour roles',
    'core/timezone-roles.js': 'timezone roles',
    'core/auto-role-categories.js': 'automatic category roles',
    'core/birthday-manager.js': 'birthday',
    'jobs/birthday-scheduler.js': 'birthday',
    'core/community-goals-manager.js': 'community goal',
    'core/word-game-results.js': 'word game leader',
    'core/trade-manager.js': 'trade',
    'core/auto-track-platforms.js': 'streamer role',
    'jobs/twitch-role-sync-scheduler.js': 'Twitch role sync',
    'core/temp-access-manager.js': 'temporary access',
    'jobs/temp-access-reaper.js': 'temporary access',
    'core/guest-trials.js': 'temporary access',
    'core/role-invites.js': 'invite links with a role',
    'core/member-actions.js': 'member page',
    'core/timed-moderation-manager.js': 'timed moderation',
    'core/escalation-manager.js': 'warning steps',
    'core/auto-escalation.js': 'AutoMod escalation',
    'core/anti-nuke-manager.js': 'anti-nuke',
    'core/raid-lockdown.js': 'raid lockdown',
    'core/lockdown-manager.js': 'lockdown',
    'core/quarantine.js': 'quarantine',
    'core/alt-detection.js': 'alt detection',
    'core/spammer-guard.js': 'spammer check',
    'core/join-gate.js': 'join gate',
    'core/name-filters.js': 'name filter',
    'core/avatar-protection.js': 'avatar protection',
    'core/nsfw-protection.js': 'NSFW protection',
    'core/global-ban-manager.js': 'global ban list',
    'core/network-gate.js': 'network gate',
    'core/auto-prune.js': 'auto-prune',
    'core/inactivity-prune.js': 'inactivity prune',
    'core/voice-rooms.js': ROOM_FEATURE,
    'core/voice-knock.js': ROOM_FEATURE,
    'core/voice-room-actions.js': ROOM_FEATURE,
    'core/voice-roles.js': 'voice channel roles',
    'core/twitch-schedule-events.js': 'Twitch schedule',
    'events/voiceStateUpdate.js': ROOM_FEATURE,
    'core/stat-display-manager.js': 'counter channels',
    'core/channel-access-manager.js': 'channel access',
    'core/post-threads.js': 'channel post rules',
    'core/ticket-manager.js': 'tickets',
    'core/modmail-manager.js': 'modmail',
    'core/backup-restore.js': 'backup restore',
    'core/takeover-catalogue.js': 'server takeover',
    'core/takeover-manager.js': 'server takeover',
    'core/tune-up/tune-up-apply.js': 'server tune-up',
    'core/basics.js': 'Turn on the basics',
    'core/bulk-role-creator.js': 'bulk roles',
    'core/voice-recorder.js': 'voice recording',
    'core/afk-manager.js': 'AFK status',
    'core/counting-manager.js': 'counting game',
});

/** The words for the feature behind a change, or null when the stack named none. */
export function changeLabel(feature) {
    if (!feature?.file) return null;
    return LABELS[feature.file] || featureLabel(feature.file, feature.fn);
}

// These act on what a member has reached or is, whatever they were doing: a level reward that comes in the middle of
// "/daily" is a level reward, not "/daily".
const ON_THEIR_OWN = new Set([
    'core/autoroles.js', 'core/leveling-manager.js', 'jobs/leveling-monthly-reset.js', 'core/statrole-manager.js', 'core/stream-manager.js',
    'core/live-role-grants.js', 'core/presence-live-role.js', 'core/mute-role.js', 'core/sticky-roles-manager.js', 'core/community-goals-manager.js',
    'core/word-game-results.js', 'core/birthday-manager.js', 'jobs/birthday-scheduler.js', 'core/stat-display-manager.js',
]);

// Many people's doing. Whoever happened to finish it did not ask for the roles that twenty others get.
const FOR_NOBODY = new Set(['core/community-goals-manager.js', 'core/word-game-results.js']);

/** What a note says of a change: which feature, and the command or page through which somebody asked for it. */
export function changeWords(feature, requester) {
    return {
        label: changeLabel(feature),
        forId: FOR_NOBODY.has(feature?.file) ? null : requester?.userId || null,
        via: feature?.file && ON_THEIR_OWN.has(feature.file) ? null : requester?.via || null,
    };
}

/**
 * The notes themselves: this process's memory plus the shared Redis. Writing never holds up the change it is about.
 * @param {object} [deps]
 * @param {() => Promise<object|null>} [deps.getRedis]  ioredis-shaped client (multi, mget) or null
 */
export function createNoteStore({ getRedis = async () => null, ttlMs = NOTE_TTL_MS, localMax = 20_000, now = Date.now, timeoutMs = 400, log = null } = {}) {
    const local = new Map();   // key -> { notes, oldest first, exp }
    const used = new Map();    // a note that stood for a change on its own -> exp

    const redis = async () => {
        try { return (await withTimeout(Promise.resolve(getRedis()), timeoutMs)) || null; } catch { return null; }
    };

    /** @param {{ botId: string|null, label?: string|null, reason?: string|null, forId?: string|null, via?: string|null }} did */
    function put(keys, did) {
        const note = {
            b: did.botId || null, l: did.label || null, r: did.reason ? String(did.reason).slice(0, 300) : null,
            q: did.forId || null, v: did.via || null, t: now(),
        };
        for (const key of keys) {
            const notes = [...(local.get(key)?.notes || []), note].slice(-KEEP);
            local.delete(key);
            local.set(key, { notes, exp: now() + ttlMs });
        }
        while (local.size > localMax) local.delete(local.keys().next().value);
        return redis().then(async (r) => {
            if (!r) return;
            const json = JSON.stringify(note);
            const tx = r.multi();
            for (const key of keys) {
                tx.rpush(KEY_PREFIX + key, json);
                tx.ltrim(KEY_PREFIX + key, -KEEP, -1);
                tx.pexpire(KEY_PREFIX + key, ttlMs);
            }
            await withTimeout(tx['exec'](), timeoutMs);
        }).catch((err) => { log?.debug?.(`[ActionNotes] Redis write failed: ${err.message}`); });
    }

    /** Every note of these keys: [{ key, note }]. Both places are read, because another process may have done something since. */
    async function notesOf(list) {
        const all = list.flatMap((key) => (local.get(key)?.notes || []).map((note) => ({ key, note })));
        const r = await redis();
        if (r) {
            try {
                const tx = r.multi();
                for (const key of list) tx.lrange(KEY_PREFIX + key, 0, -1);
                const answers = await withTimeout(tx['exec'](), timeoutMs);
                (answers || []).forEach(([, values], i) => { for (const v of values || []) { try { all.push({ key: list[i], note: JSON.parse(v) }); } catch { /* not a note */ } } });
            } catch (err) { log?.debug?.(`[ActionNotes] Redis read failed: ${err.message}`); }
        }
        return all.filter(({ note }) => now() - note.t < ttlMs);
    }

    /**
     * The note of the request that made a change: the newest under any of these keys. An older one is of another request, whatever its
     * key says. A wrong name is worse than none, so two people who did the same at the same moment are both left out.
     * @param {object} [o]
     * @param {string|null} [o.botId]   only a note of this bot
     * @param {string|null} [o.reason]  the reason in Discord's entry. Discord writes back the one it was sent, so a note with another
     *                                  one is of another request. Left out: there is no entry
     * @param {number} [o.freshMs]      only one written this recently; it then stands for one change only
     */
    async function find(keys, { botId = null, reason = undefined, freshMs = 0 } = {}) {
        const list = [...new Set((keys || []).filter(Boolean))];
        if (!list.length) return null;
        let all = (await notesOf(list)).filter(({ note }) => !botId || note.b === botId);
        if (reason !== undefined) {
            const said = words(reason);
            const same = all.filter(({ note }) => words(note.r) === said);
            all = same.length ? same : all.filter(({ note }) => !note.r);   // a request whose reason was not seen
        }
        for (const [k, exp] of used) if (exp <= now()) used.delete(k);
        const mark = ({ key, note }) => `${key}@${note.t}:${note.q}`;
        if (freshMs) all = all.filter((n) => now() - n.note.t <= freshMs && !used.has(mark(n)));
        if (!all.length) return null;
        const newest = all.reduce((a, b) => (b.note.t >= a.note.t ? b : a));
        const near = all.filter(({ note }) => newest.note.t - note.t < SAME_MOMENT_MS);
        const clear = near.every(({ note }) => note.q === newest.note.q);
        if (freshMs) for (const n of clear ? [newest] : near) used.set(mark(n), now() + ttlMs);
        if (clear) return newest.note;
        const agreed = (field) => (near.every(({ note }) => note[field] === newest.note[field]) ? newest.note[field] : null);
        return { ...newest.note, q: null, l: agreed('l'), v: agreed('v'), r: agreed('r') };
    }

    return { put, find, _local: local };
}
