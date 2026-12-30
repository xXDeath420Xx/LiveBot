/*
 * The real go-live pipeline (core/stream-manager.js and utils/announcer.js) against a made-up Discord, Twitch and database.
 * For the tests of what servers see: one post and one ping per stream, nothing taken from somebody who is still live, the live
 * role given and taken at the right time. No network, no database.
 *
 *   const w = await world({ ... });      see DEFAULTS below for what can be given
 *   w.live.set('alice', stream())        alice is live on Twitch from now on
 *   await w.cycle()                      one minute of the stream check, for every bot ({ setup: ALL_CLEANUPS } with every clean-up first,
 *                                        { redraw: true } as if the posts were last redrawn a while ago)
 *   w.posts(channelId)                   the messages in a channel now
 *   One channel per test where posts are edited: the announcer edits at most six times a minute in a channel, whoever asks.
 *   w.calls                              everything done on Discord, in order: ['send', channel, message], ['delete', ...], ['role+', ...]
 */
import './test-log-dir.js';
import axios from 'axios';
import { Collection, DiscordAPIError, WebhookClient } from 'discord.js';

// Read when these modules load, so set before they do.
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
process.env.LOG_LEVEL ||= 'error';
const { default: pool } = await import('../../utils/db.js');
const { default: platformCache } = await import('../../utils/platformCache.js');
const { _resetForTest: forgetLinkColumns } = await import('../../core/streamer-links.js');
const { _resetForTest: forgetTellMe } = await import('../../core/go-live-pings.js');
const { invalidateWebhookCache } = await import('../../utils/announcer.js');

export const MAIN_BOT = '100000000000000901';
export const G1 = '100000000000000001', G2 = '100000000000000002';
export const C1 = '100000000000000011', C2 = '100000000000000012', C3 = '100000000000000013';
export const LIVE = '100000000000000021', PING = '100000000000000022';
export const ALICE = '100000000000000031', BOB = '100000000000000032', MALLORY = '100000000000000033';

/** The clean-ups the scheduler runs before every so many checks, all in one (jobs/stream-check-scheduler.js). */
export const ALL_CLEANUPS = { shouldRunStaleCleanup: true, shouldRunOrphanCleanup: true, shouldRunUntrackedCleanup: true };

let worlds = 0;
let snow = 1_490_000_000_000_000_000n;
const nextId = () => String(++snow);
export const discordError = (code, message = 'Discord error', status = 404) => new DiscordAPIError({ code, message }, code, status, 'GET', 'https://discord.invalid', {});
export const stream = (o = {}) => ({ title: 'Playing games', game_name: 'Chess', viewer_count: 5, started_at: new Date(Date.now() - 60_000).toISOString().replace(/\.\d+Z/, 'Z'), thumbnail_url: 'https://img.invalid/{width}x{height}.jpg', tags: [], ...o });

const row = (r) => ({ ...r });
const like = (sql, re) => re.test(sql);
/** The SQL for "who this streamer is in that server" (core/streamer-links.js linkedUserSql) is LINK below; its rule is linkedUser(). */
const LINK = /COALESCE\(IF\((\w+)\.discord_link_source = 'signin', \1\.discord_user_id, NULL\), \w+\.linked_user_id, IF\(\1\.discord_link_source IS NULL, NULLIF\(\1\.discord_user_id, ''\), NULL\)\)|NULLIF\((\w+)\.discord_user_id, ''\)/g;

export async function world({
    guilds = [{ id: G1, channels: [C1, C2], roles: [LIVE, PING], members: [ALICE, BOB, MALLORY] }],
    streamers = [{ streamer_id: 1, platform: 'twitch', platform_user_id: '501', username: 'alice', discord_user_id: ALICE }],
    subscriptions = [{ subscription_id: 1, guild_id: G1, streamer_id: 1, announcement_channel_id: C1, live_role_id: LIVE }],
    guildRows = {},
    announcements = [],
    bots = null,                // [{ botId, guilds: [ids] }] for servers with a bot of their own
    mapping = [],               // guild_bot_mapping rows
    linkColumns = true,         // false: a database from before migration 630
    signIns = [],               // [{ platform, account_id, login, user_id }]: accounts people signed in to
    tellMe = [],                // [[guildId, streamer_id, user_id]]: who chose "Tell me next time" (guildRows go_live_tell_me: 1 is the server's switch)
} = {}) {
    // A stream manager of its own for each world: what it remembers of one (posts, waiting times) must not reach the next.
    const sm = await import(`../../core/stream-manager.js?world=${++worlds}`);
    forgetLinkColumns();
    forgetTellMe();
    const calls = [];
    const live = new Map();     // login -> stream()
    const twitch = { requests: [], fail: null };   // fail: (url) => status | null

    // ---------------------------------------------------------------- database
    const t = {
        streamers: streamers.map((s) => ({ profile_image_url: null, discord_user_id: null, discord_link_source: null, ...s })),
        subscriptions: subscriptions.map((s, i) => ({
            subscription_id: i + 1, announcement_channel_id: null, live_role_id: null, ping_role_id: null, custom_message: null, override_nickname: null, override_avatar_url: null,
            post_as_streamer: null, team_subscription_id: null, delete_on_end: 1, edit_on_end: 0, tracking_origin: 'unknown', paused: 0, departed_at: null, permanent: 0,
            linked_user_id: null, link_source: null, ...s,
        })),
        guilds: guilds.map((g) => ({ guild_id: g.id, guild_channel_id: null, guild_role_id: null, use_webhook_persona: 0, stream_ignored_roles: null, announcement_message: null, ...(guildRows[g.id] || {}) })),
        live_announcements: announcements.map((a, i) => ({ id: i + 1, offline_check_count: 0, delete_on_end: 1, edit_on_end: 0, ping_message_id: null, last_title: null, last_game: null, render_style: null, created_at: new Date(), ...a })),
        live_role_grants: [],
        go_live_pings: tellMe.map(([guild_id, streamer_id, user_id]) => ({ guild_id, streamer_id, user_id })),
        sign_ins: signIns,
        community_twitch_links: [], twitch_role_sync_members: [], twitch_role_sync_config: [],
        feed_latency_ledger: [],
        stream_uptime: [],
    };
    let annId = 1000;
    const linkedUser = (sub, s) => {
        if (!linkColumns) return s.discord_user_id || null;
        if (s.discord_link_source === 'signin') return s.discord_user_id;
        return sub.linked_user_id || (s.discord_link_source == null ? s.discord_user_id || null : null);
    };
    const ann = (g, p, u, c) => t.live_announcements.find((a) => a.guild_id === g && a.platform === p && a.username === u && a.channel_id === c);
    const unknownSql = [];
    const streamerOf = (sub) => t.streamers.find((x) => x.streamer_id === Number(sub.streamer_id));
    const here = (guildId, streamerId) => t.subscriptions.filter((s) => s.guild_id === guildId && Number(s.streamer_id) === Number(streamerId));

    /** core/streamer-links.js, the sign-up, the departures and the Twitch role sync. */
    function linkQuery(q, p) {
        const changed = (rows, f) => { rows.forEach(f); return [{ affectedRows: rows.length }]; };
        if (like(q, /^SELECT LINK AS user_id/)) return [here(p[0], p[1]).map((s) => ({ user_id: linkedUser(s, streamerOf(s)), source: linkColumns ? (streamerOf(s).discord_link_source === 'signin' ? 'signin' : s.link_source) : null })).sort((a, b) => !a.user_id - !b.user_id).slice(0, 1)];
        if (like(q, /^SELECT DISTINCT streamer_id FROM subscriptions WHERE guild_id = \? AND \(streamer_id = \?( OR subscription_id IN \(\?\))?\)$/)) return [[...new Set(t.subscriptions.filter((s) => s.guild_id === p[0]
            && (s.streamer_id === Number(p[1]) || (p[2] || []).includes(s.subscription_id))).map((s) => s.streamer_id))].map((streamer_id) => ({ streamer_id }))];
        if (like(q, /^UPDATE subscriptions SET linked_user_id = \?/)) return changed(here(p[2], p[3]).filter((s) => !q.includes('linked_user_id IS NULL') || !s.linked_user_id), (s) => Object.assign(s, { linked_user_id: p[0], link_source: p[1] }));
        if (like(q, /^UPDATE streamers SET discord_user_id = \? WHERE/)) return changed(t.streamers.filter((s) => s.streamer_id === Number(p[1]) && !s.discord_user_id), (s) => { s.discord_user_id = p[0]; });
        if (like(q, /^UPDATE streamers SET discord_user_id = \?, discord_link_source = \?/)) return changed(t.streamers.filter((s) => s.streamer_id === p[2]), (s) => Object.assign(s, { discord_user_id: p[0], discord_link_source: p[1] }));
        if (like(q, /^UPDATE subscriptions sub JOIN streamers s .* SET sub\.linked_user_id = s\.discord_user_id/)) return changed(t.subscriptions.filter((s) => !s.linked_user_id && !s.link_source && streamerOf(s).discord_link_source == null && /^[0-9]{17,20}$/.test(streamerOf(s).discord_user_id || '')), (s) => Object.assign(s, { linked_user_id: streamerOf(s).discord_user_id, link_source: 'old' }));
        if (like(q, /^UPDATE streamers SET discord_link_source = 'old'/)) return changed(t.streamers.filter((s) => s.discord_link_source == null && s.discord_user_id), (s) => { s.discord_link_source = 'old'; });
        if (like(q, /^SELECT 1 FROM streamers WHERE streamer_id = \? AND discord_user_id = \? AND discord_link_source = 'signin'/)) return [t.streamers.filter((s) => s.streamer_id === Number(p[0]) && s.discord_user_id === p[1] && s.discord_link_source === 'signin').map(row)];
        if (like(q, /^SELECT .* AS account_id/)) return [q.includes('FROM stream_platform_accounts') ? t.sign_ins.map(row) : q.includes('FROM community_twitch_links') ? t.community_twitch_links.filter((l) => l.link_source === 'oauth').map((l) => ({ platform: 'twitch', account_id: l.twitch_user_id, login: l.twitch_username, user_id: l.discord_user_id })) : []];
        if (like(q, /^SELECT streamer_id, platform, platform_user_id, discord_user_id, discord_link_source FROM streamers/)) return [t.streamers.filter((s) => s.discord_link_source === 'signin' || p[0]?.includes(String(s.platform_user_id))).map(row)];
        // departures
        if (like(q, /^UPDATE subscriptions sub JOIN streamers s .* SET sub\.paused = 1/)) return changed(t.subscriptions.filter((s) => s.guild_id === p[1] && linkedUser(s, streamerOf(s)) === p[2] && !(q.includes("<> 'claim'") && s.link_source === 'claim') && !s.permanent && s.tracking_origin !== 'external' && !s.departed_at), (s) => Object.assign(s, { paused: 1, departed_at: new Date(), departed_reason: p[0] }));
        if (like(q, /^UPDATE subscriptions sub JOIN streamers s .* SET sub\.paused = 0/)) return changed(t.subscriptions.filter((s) => s.guild_id === p[0] && linkedUser(s, streamerOf(s)) === p[1] && s.departed_at), (s) => Object.assign(s, { paused: 0, departed_at: null, departed_reason: null }));
        // the sign-up
        if (like(q, /^SELECT streamer_id FROM streamers WHERE platform = \? AND platform_user_id = \?/)) return [t.streamers.filter((s) => s.platform === p[0] && String(s.platform_user_id) === String(p[1])).map(row)];
        if (like(q, /^SELECT streamer_id, platform_user_id FROM streamers WHERE platform = \? AND LOWER\(username\)/)) return [t.streamers.filter((s) => s.platform === p[0] && s.username.toLowerCase() === String(p[1]).toLowerCase()).map(row)];
        if (like(q, /^UPDATE streamers SET (platform_user_id = \?, )?username = \?/)) return [{ affectedRows: 1 }];
        if (like(q, /^INSERT INTO streamers \(platform, platform_user_id, username, profile_image_url\)/)) { const id = Math.max(0, ...t.streamers.map((s) => s.streamer_id)) + 1; t.streamers.push({ streamer_id: id, platform: p[0], platform_user_id: p[1], username: p[2], discord_user_id: null, discord_link_source: null }); return [{ insertId: id }]; }
        if (like(q, /^SELECT subscription_id, announcement_channel_id, departed_reason FROM subscriptions/)) return [here(p[0], p[1]).map((s) => ({ departed_reason: null, ...s }))];
        if (like(q, /^INSERT INTO subscriptions \(guild_id, streamer_id, announcement_channel_id, paused, delete_on_end, edit_on_end\)/)) { t.subscriptions.push({ subscription_id: t.subscriptions.length + 100, guild_id: p[0], streamer_id: p[1], announcement_channel_id: p[2], paused: 0, delete_on_end: p[3], edit_on_end: p[4], live_role_id: null, tracking_origin: 'unknown', linked_user_id: null, link_source: null, departed_at: null }); return [{ insertId: 1 }]; }
        if (like(q, /^UPDATE subscriptions SET paused = 0, departed_at = NULL, departed_reason = NULL WHERE subscription_id = \?/)) return changed(t.subscriptions.filter((s) => s.subscription_id === p[0]), (s) => Object.assign(s, { paused: 0, departed_at: null, departed_reason: null }));
        // roles from Twitch
        if (like(q, /^SELECT discord_user_id, twitch_user_id, twitch_username, link_source FROM community_twitch_links WHERE guild_id = \?/)) return [t.community_twitch_links.filter((l) => l.guild_id === p[0]).map(row)];
        if (like(q, /^SELECT discord_user_id, twitch_user_id FROM twitch_link_refusals WHERE guild_id = \?/)) return [[]];
        if (like(q, /^SELECT DISTINCT LINK AS discord_user_id, s\.platform_user_id AS twitch_user_id/)) return [t.subscriptions.filter((s) => s.guild_id === p[0] && streamerOf(s).platform === 'twitch' && linkedUser(s, streamerOf(s))).map((s) => ({ discord_user_id: linkedUser(s, streamerOf(s)), twitch_user_id: streamerOf(s).platform_user_id, twitch_username: streamerOf(s).username }))];
        if (like(q, /^SELECT discord_user_id, twitch_user_id, is_vip, is_mod FROM twitch_role_sync_members/)) return [t.twitch_role_sync_members.filter((m) => m.guild_id === p[0]).map(row)];
        if (like(q, /^INSERT INTO twitch_role_sync_members/)) { t.twitch_role_sync_members = t.twitch_role_sync_members.filter((m) => !(m.guild_id === p[0] && m.discord_user_id === p[1])); t.twitch_role_sync_members.push({ guild_id: p[0], discord_user_id: p[1], twitch_user_id: p[2], twitch_username: p[3], is_vip: p[4], is_mod: p[5] }); return [{ affectedRows: 1 }]; }
        return null;
    }

    async function query(sql, params = []) {
        const q = String(sql).replace(/\s+/g, ' ').trim().replace(LINK, 'LINK');
        if (like(q, /^SHOW COLUMNS FROM subscriptions LIKE 'linked_user_id'/)) return [linkColumns ? [{ Field: 'linked_user_id' }] : []];
        const links = linkQuery(q, params);
        if (links) return links;
        if (like(q, /^SELECT sub\.subscription_id, sub\.guild_id, COALESCE\(sub\.announcement_channel_id/)) {
            // what is given for a condition, wherever it stands in the query
            const given = (condition) => { const at = q.indexOf(condition); return at < 0 ? null : params[q.slice(0, at).split('?').length - 1].map(String); };
            const only = given('s.streamer_id IN (?)'), notOn = given('s.platform NOT IN (?)') || [];
            const mapped = new Set(mapping.map((m) => m.guild_id));
            const botId = q.includes('WHERE bot_id = ?') ? String(params[0]) : null;
            return [t.subscriptions.filter((s) => !s.paused
                && (botId ? mapping.some((m) => m.guild_id === s.guild_id && String(m.bot_id) === botId) : q.includes('NOT IN (SELECT guild_id FROM guild_bot_mapping)') ? !mapped.has(s.guild_id) : true)
                && (!only || only.includes(String(s.streamer_id))) && !notOn.includes(streamerOf(s).platform)).map((sub) => {
                const s = t.streamers.find((x) => x.streamer_id === sub.streamer_id);
                return { ...sub, sub_channel_id: sub.announcement_channel_id, explicit_channel_id: sub.announcement_channel_id, sub_role_id: sub.live_role_id,
                    streamer_id: s.streamer_id, username: s.username, platform: s.platform, profile_image_url: s.profile_image_url, platform_user_id: s.platform_user_id, discord_user_id: linkedUser(sub, s) };
            })];
        }
        if (like(q, /^SELECT id, announcement_channel_id AS team_channel_id/)) return [[]];
        if (like(q, /^SELECT g\.guild_id, g\.announcement_channel_id AS guild_channel_id/)) return [t.guilds.map(row)];
        if (like(q, /^SELECT default_edit_on_end, default_delete_on_end FROM guilds/)) return [[{ default_edit_on_end: 0, default_delete_on_end: 1 }]];
        if (like(q, /FROM (guild|global)_streamer_blocklist|FROM guild_streamer_auto_track|FROM guild_live_channel_rules|FROM stream_render_style|FROM guild_config|FROM channel_settings|filter_categories|FROM twitch_teams|FROM cross_network/)) return [[]];
        if (like(q, /^SELECT guild_id, bot_id FROM guild_bot_mapping/)) return [mapping.map(row)];
        if (like(q, /^SELECT bot_id FROM guild_bot_mapping/)) return [mapping.filter((m) => m.guild_id === params[0]).map(row)];
        // "Tell me next time"
        if (like(q, /^SELECT go_live_tell_me FROM guilds WHERE guild_id = \?/)) return [t.guilds.filter((g) => g.guild_id === params[0]).map(row)];
        if (like(q, /^SELECT user_id FROM go_live_pings WHERE guild_id = \? AND streamer_id = \?/)) return [t.go_live_pings.filter((x) => x.guild_id === params[0] && x.streamer_id === params[1]).map(row)];
        if (like(q, /^DELETE FROM go_live_pings WHERE guild_id = \? AND user_id = \?/)) { t.go_live_pings = t.go_live_pings.filter((x) => x.guild_id !== params[0] || x.user_id !== params[1]); return [{ affectedRows: 1 }]; }
        // live_announcements
        if (like(q, /^SELECT \* FROM live_announcements$/)) return [t.live_announcements.map(row)];
        if (like(q, /^SELECT message_id, streamer_id, platform, username, discord_user_id/)) { const a = ann(params[0], params[1], params[2], params[3]); return [a ? [row(a)] : []]; }
        if (like(q, /^SELECT id, channel_id, message_id, delete_on_end, ping_message_id FROM live_announcements/)) return [t.live_announcements.filter((a) => a.guild_id === params[0] && a.platform === params[1] && a.username === params[2] && !params[3].includes(a.channel_id)).map(row)];
        if (like(q, /^SELECT id FROM live_announcements WHERE message_id = \?/)) return [t.live_announcements.filter((a) => a.message_id === params[0]).map(row)];
        if (like(q, /^SELECT 1 FROM live_announcements WHERE guild_id = \? AND channel_id = \?/)) return [t.live_announcements.filter((a) => a.guild_id === params[0] && a.channel_id === params[1] && a.platform === params[2] && a.username === params[3] && a.message_id === params[4]).map(row)];
        if (like(q, /^SELECT streamer_id(, username, channel_id|, message_id)? FROM live_announcements WHERE guild_id = \?/)) return [t.live_announcements.filter((a) => a.guild_id === params[0]).map(row)];
        if (like(q, /^INSERT INTO live_announcements/)) {
            const [guild_id, platform, username, channel_id, message_id, streamer_id, discord_user_id, stream_started_at, delete_on_end, edit_on_end, ping_message_id = null] = params;
            const a = ann(guild_id, platform, username, channel_id);
            if (a && !q.includes('ON DUPLICATE KEY')) throw Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
            if (a) Object.assign(a, { message_id, stream_started_at, offline_check_count: 0, delete_on_end, edit_on_end, ping_message_id: ping_message_id ?? a.ping_message_id });
            else t.live_announcements.push({ id: ++annId, guild_id, platform, username, channel_id, message_id, streamer_id, discord_user_id, stream_started_at, offline_check_count: 0, delete_on_end, edit_on_end, ping_message_id, last_title: null, last_game: null, render_style: null, created_at: new Date() });
            return [{ affectedRows: 1 }];
        }
        if (like(q, /^UPDATE live_announcements SET last_title = \?/)) { const a = ann(...params.slice(-4)); if (a) Object.assign(a, { last_title: params[0], last_game: params[1], render_style: params[2], last_viewer_count: params[3], peak_viewer_count: params[4] }); return [{ affectedRows: a ? 1 : 0 }]; }
        if (like(q, /^UPDATE live_announcements SET offline_check_count = \?/)) { const a = ann(params[1], params[2], params[3], params[4]); if (a) a.offline_check_count = params[0]; return [{ affectedRows: a ? 1 : 0 }]; }
        if (like(q, /^DELETE FROM live_announcements/)) {
            const keep = like(q, /WHERE id = \?/) ? (a) => a.id !== params[0]
                : like(q, /WHERE guild_id = \? AND platform = \? AND username = \? AND channel_id = \?/) ? (a) => a !== ann(...params)
                    : like(q, /channel_id = \? AND streamer_id = \?/) ? (a) => !(a.guild_id === params[0] && a.channel_id === params[1] && a.streamer_id === params[2])
                        : like(q, /message_id = 'PENDING'/) ? (a) => a.message_id !== 'PENDING' || Date.now() - a.created_at < 300_000
                            : like(q, /WHERE created_at < DATE_SUB\(NOW\(\), INTERVAL 24 HOUR\)/) ? (a) => Date.now() - a.created_at < 86_400_000 : null;
            if (keep) { const n = t.live_announcements.length; t.live_announcements = t.live_announcements.filter(keep); return [{ affectedRows: n - t.live_announcements.length }]; }
        }
        if (like(q, /^SELECT (la\.)?\* FROM live_announcements (la )?WHERE (la\.)?message_id != 'PENDING'/)) {
            const day = 86_400_000;
            const seen = (a) => t.stream_uptime.some((u) => u.streamer_id === a.streamer_id && Date.now() - u.last_seen_at < day);
            return [t.live_announcements.filter((a) => a.message_id !== 'PENDING' && ((Date.now() - a.created_at > params[0] * 60_000 && a.offline_check_count >= params[1])
                || (q.includes('NOT EXISTS ( SELECT 1 FROM stream_uptime') && Date.now() - a.created_at > day && !seen(a)))).map(row)];
        }
        if (like(q, /^SELECT la\.\* FROM live_announcements la LEFT JOIN subscriptions s/)) {
            return [t.live_announcements.filter((a) => a.message_id !== 'PENDING' && !t.subscriptions.some((s) => s.guild_id === a.guild_id && s.streamer_id === a.streamer_id && (!q.includes('paused') || !s.paused))).map(row)];
        }
        if (like(q, /^SELECT la\.\*, st\.platform_user_id FROM live_announcements la/)) return [t.live_announcements.filter((a) => a.message_id !== 'PENDING').map(row)];
        // the ledger, the history, the role records: enough to answer their own questions
        if (like(q, /^SELECT 1 FROM feed_latency_ledger/)) return [t.feed_latency_ledger.filter((r) => r.platform === params[0] && r.source_id === params[1] && r.channel_id === params[2] && r.status === 'sent').map(row)];
        if (like(q, /^INSERT IGNORE INTO feed_latency_ledger/)) { t.feed_latency_ledger.push({ platform: params[0], source_id: params[1], channel_id: params[2], status: 'claimed' }); return [{ affectedRows: 1 }]; }
        if (like(q, /^UPDATE feed_latency_ledger SET status = 'sent'/)) { const [platform, source_id, channel_id] = params.slice(-3); for (const r of t.feed_latency_ledger) if (r.platform === platform && r.source_id === source_id && r.channel_id === channel_id) r.status = 'sent'; return [{ affectedRows: 1 }]; }
        if (like(q, /^SELECT UNIX_TIMESTAMP\(created_at\)/)) return [[]];
        if (like(q, /^INSERT INTO stream_uptime/)) {
            let u = t.stream_uptime.find((x) => x.open_key === params[7]);
            if (!u) t.stream_uptime.push(u = { id: t.stream_uptime.length + 1, streamer_id: params[0], platform: params[1], username: params[2], stream_start: params[3], open_key: params[7] });
            Object.assign(u, { viewers: params[4], title: params[5], last_seen_at: new Date() });
            return [{ insertId: u.id }];
        }
        if (like(q, /stream_uptime/)) return like(q, /^SELECT/) ? [[]] : [{ affectedRows: 0 }];
        if (like(q, /^INSERT INTO live_role_grants/)) { t.live_role_grants.push({ guild_id: params[0], user_id: params[1], role_id: params[2] }); return [{ affectedRows: 1 }]; }
        if (like(q, /^DELETE FROM live_role_grants/)) { t.live_role_grants = t.live_role_grants.filter((g) => !(g.guild_id === params[0] && g.user_id === params[1] && g.role_id === params[2])); return [{ affectedRows: 1 }]; }
        if (like(q, /^SELECT 1 FROM live_role_grants/)) return [t.live_role_grants.filter((g) => g.guild_id === params[0] && g.user_id === params[1] && g.role_id === params[2]).map(() => ({ 1: 1 }))];
        if (like(q, /^SELECT guild_id, user_id, role_id FROM live_role_grants/)) return [t.live_role_grants.map(row)];
        if (like(q, /^SELECT .* AS id, sub\.live_role_id AS subRoleId/)) {
            const [guildId, ids] = params;
            return [t.subscriptions.filter((s) => s.guild_id === guildId && (!q.includes('paused') || !s.paused)).map((sub) => {
                const s = t.streamers.find((x) => x.streamer_id === sub.streamer_id);
                return { id: linkedUser(sub, s), subRoleId: sub.live_role_id, teamRoleId: null, guildRoleId: t.guilds.find((g) => g.guild_id === guildId)?.guild_role_id ?? null };
            }).filter((r) => ids.includes(r.id))];
        }
        if (like(q, /^SELECT DISTINCT s\.streamer_id, s\.username, s\.platform/)) return [t.subscriptions.filter((s) => s.guild_id === params[0] && !s.paused).map((sub) => row(t.streamers.find((x) => x.streamer_id === sub.streamer_id)))];
        if (like(q, /^SELECT DISTINCT announcement_channel_id, guild_id FROM subscriptions/)) return [t.subscriptions.filter((s) => s.announcement_channel_id).map((s) => ({ announcement_channel_id: s.announcement_channel_id, guild_id: s.guild_id }))];
        if (like(q, /^SELECT DISTINCT announcement_channel_id/)) return [[]];
        if (like(q, /^SELECT guild_id, SUM\(edit_on_end = 1\)/)) return [guilds.map((g) => { const l = t.subscriptions.filter((s) => s.guild_id === g.id); return { guild_id: g.id, edit_count: l.filter((s) => s.edit_on_end).length, total: l.length }; })];
        if (like(q, /^SELECT sub\.guild_id, s\.platform, s\.username FROM subscriptions sub JOIN streamers s .* WHERE sub\.delete_on_end = 0 AND sub\.edit_on_end = 0/)) return [t.subscriptions.filter((s) => !s.delete_on_end && !s.edit_on_end).map((s) => ({ guild_id: s.guild_id, platform: streamerOf(s).platform, username: streamerOf(s).username }))];
        if (like(q, /^SELECT streamer_id, profile_image_url FROM streamers/)) return [t.streamers.filter((s) => s.username === params[0]).map(row)];
        if (like(q, /^(UPDATE (subscriptions SET last_announced_at|streamers SET profile_image_url)|INSERT INTO (global_stats|webhook_registry|guild_webhooks))/)) return [{ affectedRows: 1 }];
        const extra = w.sql?.(q, params, t);
        if (extra !== undefined) return extra;
        unknownSql.push(q.slice(0, 160));
        return [/^SELECT|^SHOW/.test(q) ? [] : { affectedRows: 0 }];
    }
    pool.query = query; pool.execute = query;
    pool.getConnection = async () => ({ query, execute: query, release() {} });

    // ---------------------------------------------------------------- Discord
    const guildObjects = new Map();
    const channels = new Map();
    const makeClient = ({ botId = null, userId = MAIN_BOT, guildIds }) => {
        const mine = guildIds.map((id) => guildObjects.get(id));
        const client = {
            botId, isDefaultBot: !botId, user: { id: userId, username: 'Bot', displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/bot.png' }, isReady: () => true,
            guilds: { cache: new Collection(mine.map((g) => [g.id, g])), fetch: async (id) => mine.find((g) => g.id === id) || (() => { throw discordError(10004, 'Unknown Guild'); })() },
            channels: {
                cache: new Collection(mine.flatMap((g) => [...g.channels.cache.entries()])),
                fetch: async (id) => { const c = channels.get(id); if (!c) throw discordError(10003, 'Unknown Channel'); return c; },
            },
            users: { fetch: async (id) => ({ id, displayAvatarURL: () => `https://cdn.discordapp.com/avatars/${id}.png` }) },
        };
        for (const g of mine) { g.client = client; for (const c of g.channels.cache.values()) c.client = client; }
        return client;
    };
    for (const g of guilds) {
        const guild = { id: g.id, name: `Server ${g.id}`, ownerId: '100000000000000999' };
        guild.roles = { cache: new Collection((g.roles || []).map((id) => [id, { id, name: `role ${id}`, managed: false }])), fetch: async (id) => (id ? guild.roles.cache.get(id) || null : guild.roles.cache) };
        const members = new Collection((g.members || []).map((id) => {
            const m = { id, guild, user: { id, tag: `user${id.slice(-2)}`, username: `user${id.slice(-2)}`, bot: false, displayAvatarURL: () => `https://cdn.discordapp.com/avatars/${id}.png` } };
            m.roles = {
                cache: new Collection(),
                add: async (r) => { calls.push(['role+', id, r.id ?? r]); m.roles.cache.set(r.id ?? r, r); },
                remove: async (r) => { calls.push(['role-', id, r.id ?? r]); m.roles.cache.delete(r.id ?? r); },
            };
            return [id, m];
        }));
        // The bot knows `known` of its members by heart (all, unless given) and can ask for the others. Several at once: only those who are in the server come back.
        const cache = g.known ? members.filter((m) => g.known.includes(m.id)) : members;
        guild.members = { cache, me: null, fetch: async (o) => {
            const id = typeof o === 'string' ? o : o?.user;
            if (Array.isArray(id)) { calls.push(['who', g.id, id.length]); if (g.silent) throw new Error('Members didn\'t arrive in time.'); return members.filter((m) => id.includes(m.id)); }
            const m = members.get(id) || (id === guild.client?.user.id ? { id } : null);
            if (!m) throw discordError(10007, 'Unknown Member');
            return m;
        } };
        guild.channels = { cache: new Collection((g.channels || []).map((id) => {
            const messages = new Collection();
            const channel = {
                id, guildId: g.id, guild, name: `channel-${id.slice(-2)}`, isTextBased: () => true,
                // hidden: { [channelId]: [member ids] } who cannot see a channel. noWebhooks: what the bot itself may not.
                permissionsFor: (who) => ({ has: () => (members.has(who?.id ?? who) ? !g.hidden?.[id]?.includes(who?.id ?? who) : !g.noWebhooks) }),
                store: messages,
                send: async (o) => post(channel, o, { id: channel.client.user.id, bot: true }, null),
                messages: {
                    fetch: async (o) => {
                        const one = typeof o === 'string' ? o : o?.message;
                        if (one) { const m = messages.get(one); if (!m) throw discordError(10008, 'Unknown Message'); return m; }
                        return new Collection([...messages.entries()].reverse().slice(0, o?.limit || 50));
                    },
                    delete: async (id2) => { if (!messages.delete(id2)) throw discordError(10008, 'Unknown Message'); calls.push(['delete', id, id2]); },
                },
                // webhooks: [{ id, channelId }], made by our bot. Take one out of the list and it was deleted in the server.
                fetchWebhooks: async () => new Collection((g.webhooks || []).filter((h) => h.channelId === id).map((h) => [h.id, { ...h, token: 'token', name: 'CertiFried MultiTool', owner: { id: guild.client.user.id } }])),
            };
            channels.set(id, channel);
            return [id, channel];
        })) };
        // As in discord.js: a server finds its own channels only, and says of another one's that it is not its own.
        guild.channels.fetch = async (id) => { const c = guild.channels.cache.get(id); if (c) return c; throw channels.has(id) ? Object.assign(new Error('not of this server'), { code: 'GuildChannelUnowned' }) : discordError(10003, 'Unknown Channel'); };
        guildObjects.set(g.id, guild);
    }
    function post(channel, o, author, webhookId) {
        const id = nextId();
        const toEmbed = (e) => (e?.toJSON ? e.toJSON() : e);
        const m = {
            id, channelId: channel.id, channel, guildId: channel.guildId, author, webhookId, content: o.content || '', embeds: (o.embeds || []).map(toEmbed), components: o.components || [], allowedMentions: o.allowedMentions,
            username: o.username, get editable() { return !webhookId && author.id === channel.client.user.id; },
            edit: async (e) => { calls.push(['edit', channel.id, id]); if (e.embeds) m.embeds = e.embeds.map(toEmbed); if (e.content !== undefined) m.content = e.content || ''; if (e.components) m.components = e.components; m.edited = (m.edited || 0) + 1; return m; },
            delete: async () => { calls.push(['delete', channel.id, id]); channel.store.delete(id); return m; },
        };
        channel.store.set(id, m);
        calls.push(['send', channel.id, id, m.content || m.embeds[0]?.author?.name || '']);
        return m;
    }

    // A webhook writes in its channel, and only finds what it wrote itself. w.webhookFails = () => an error, to refuse it.
    const hookOf = (id) => guilds.flatMap((g) => g.webhooks || []).find((h) => h.id === id);
    const viaHook = (self, kind, run) => { w.hookTries.push(kind); const e = w.webhookFails?.(); if (e) throw e; const h = hookOf(self.id); if (!h) throw discordError(10015, 'Unknown Webhook'); return run(channels.get(h.channelId)); };
    WebhookClient.prototype.send = async function (o) { return viaHook(this, 'send', (c) => post(c, o, { id: this.id, bot: true, username: o.username }, this.id)); };
    WebhookClient.prototype.editMessage = async function (id, o) { return viaHook(this, 'edit', (c) => { const m = c.store.get(id); if (!m || m.webhookId !== this.id) throw discordError(10008, 'Unknown Message'); return m.edit(o); }); };
    for (const [id, c] of channels) invalidateWebhookCache(c.guildId, id);

    const custom = (bots || []).map((b) => ({ ...b }));
    const customGuilds = new Set(custom.flatMap((b) => b.guilds));
    const main = makeClient({ guildIds: guilds.map((g) => g.id).filter((id) => !customGuilds.has(id)) });
    const clients = new Map([['default', main]]);
    custom.forEach((b, i) => clients.set(b.botId, makeClient({ botId: b.botId, userId: `10000000000000091${i}`, guildIds: b.guilds })));
    const clientOf = (guildId) => [...clients.values()].find((c) => c.guilds.cache.has(guildId)) || main;
    global.botManager = { clients, allClientValues: () => [...clients.values()], allClientEntries: () => [...clients.entries()], getClientForGuild: clientOf, getDefaultClient: () => main, defaultBotId: 'default' };

    // ---------------------------------------------------------------- Twitch
    process.env.TWITCH_CLIENT_ID ||= 'test'; process.env.TWITCH_CLIENT_SECRET ||= 'test';
    axios.post = async () => ({ data: { access_token: 'test', expires_in: 3600 } });
    axios.get = async (url) => {
        const u = new URL(url);
        twitch.requests.push(u.pathname + u.search);
        const status = twitch.fail?.(u);
        if (status) throw Object.assign(new Error(`Request failed with status code ${status}`), { isAxiosError: true, response: { status, data: { message: 'no' } } });
        if (u.pathname.endsWith('/streams')) {
            const ids = u.searchParams.getAll('user_id'), logins = u.searchParams.getAll('user_login').map((l) => l.toLowerCase());
            const asked = t.streamers.filter((s) => s.platform === 'twitch' && (ids.includes(String(s.platform_user_id)) || logins.includes(s.username.toLowerCase())));
            return { data: { data: asked.filter((s) => live.has(s.username)).map((s) => ({ user_id: String(s.platform_user_id), user_login: s.username, type: 'live', ...live.get(s.username) })) } };
        }
        return { data: { data: [] } };
    };

    const w = {
        sm, t, calls, live, twitch, main, clients, channels, guild: (id) => guildObjects.get(id), post, unknownSql, sql: null, webhookFails: null, hookTries: [],
        forgetWebhooks: () => { for (const [id, c] of channels) invalidateWebhookCache(c.guildId, id); },
        member: (guildId, id) => guildObjects.get(guildId).members.cache.get(id),
        posts: (channelId) => [...channels.get(channelId).store.values()],
        did: (kind) => calls.filter((c) => c[0] === kind),
        /** One minute of the check: every bot looks at its own servers (jobs/stream-check-scheduler.js). */
        async cycle(times = 1, { setup = null, redraw = false, ...opts } = {}) {
            for (let i = 0; i < times; i++) {
                platformCache.cache.clear();
                if (redraw) for (const a of sm.getLiveAnnouncements().values()) a.refreshedAt = 0;
                if (setup) await sm.performCycleSetup(main, { currentPass: 1, ...setup });
                for (const c of clients.values()) await sm.checkStreamers(c, { currentPass: 1, ...opts });
            }
        },
        restart() { sm.getLiveAnnouncements().clear(); platformCache.cache.clear(); },
    };
    w.restart();
    return w;
}
