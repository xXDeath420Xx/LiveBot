/*
 * Stream XP: the live side. Rules and the reasons behind them: core/stream-xp/rules.js.
 *
 *   createStreamXp(deps) → { refresh(), sample(), onMessage(), onRaid(), onNames(), onJoin(), onPart(), state(), stop() }
 *
 * How it knows who is where. One read-only, anonymous Twitch chat connection (deps.makeChat, tmi.js in production)
 * joins the live streams of linked members of servers with Stream XP on, and leaves them when they end. A stream
 * counts only for a linked member (rules.js TRUSTED_LINK_SOURCES: signed in, admin-linked, or seen streaming on it by
 * Discord); viewers count when linked, or by name (rules.js nameMatch) where the server allows it. It never
 * sends anything, and an anonymous connection is not listed among the channel's viewers or chatters. From it:
 *   - who is connected to chat (the NAMES list on joining, then JOIN / PART; Twitch sends these for channels with
 *     fewer than 1,000 chatters, which covers community streams), lurkers included;
 *   - chat messages (counted, never stored: only the member's own daily totals are kept, in stream_xp_daily);
 *   - raids (USERNOTICE msg-id=raid, with the raider's Twitch id).
 * Logged-out viewers and people with chat disconnected cannot be seen, so watch XP is a fair estimate, not a count.
 *
 * Which process acts. A server's XP is paid by the bot that serves it, in the process that holds that bot's gateway
 * session (deps.ownsGuild + deps.levelingFor), so a level-up posts through announceLevelUp like any other
 * (feedback: level-ups are never silent) and two processes never pay the same server.
 *
 * Privacy: viewers who opted out on /privacy/viewer (core/viewer-optouts.js) are respected: 'all' earns nothing and
 * leaves no row, 'chat' earns no chat XP. Nothing runs until that list has loaded.
 */
import {
    SAMPLE_MINUTES, streamXpConfig, trustedLinks, watchCredits, raidPays, countsAsMessage, underCap, dayKey,
    TRUSTED_LINK_SOURCES, nameMatch,
} from './rules.js';

export const REFRESH_MS = 2 * 60_000;
export const SAMPLE_MS = SAMPLE_MINUTES * 60_000;
export const RECENT_CHAT_MS = 10 * 60_000;
export const MEMBER_CACHE_MS = 10 * 60_000;
export const LOGIN_REFRESH_MS = 30 * 60_000;
export const JOIN_DELAY_MS = 600;

const chan = (c) => String(c || '').replace(/^#/, '').toLowerCase();

/**
 * deps:
 *   db              { query(sql, params) → [rows] }
 *   helix           { liveStreams(ids) → Map<twitchId, login>, usersByIds(ids) → [{ id, login }] }
 *   makeChat        () → { on(event, fn), connect(), disconnect(), join(login), part(login) }
 *   ownsGuild       (guildId) → boolean   this process pays this server
 *   levelingFor     (guildId) → LevelingManager | null   the serving bot's, in this process
 *   memberOf        async (guildId, discordId) → { roleIds: string[] } | null   null = not in the server
 *   noXp            (levelRow, roleIds) → boolean   the server's "no XP" roles
 *   optOutLevel     (platform, id) → null | 'chat' | 'all'
 *   optOutLevelLogin (platform, login) → the same, by login (name-matched lurkers are known by login only)
 *   usernamesOf     async (guildId) → Map<lower-case Discord username, discordId>   members, bots left out
 *   optOutsLoaded   () → boolean
 *   now, logger, sleep
 */
export function createStreamXp(deps) {
    const {
        db, helix, makeChat, ownsGuild, levelingFor, memberOf, noXp = () => false,
        optOutLevel = () => null, optOutLevelLogin = () => null, usernamesOf = async () => new Map(),
        optOutsLoaded = () => true, now = Date.now, logger = null,
        sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    } = deps;

    let guilds = new Map();         // guildId -> { cfg, row, members: Map<twitchId, discordId> }
    let links = { byTwitch: new Map(), byDiscord: new Map() };
    let live = new Map();           // twitchId -> login, the streams joined (or being joined)
    const loginToId = new Map();    // login -> twitchId
    const idToLogin = new Map();    // twitchId -> login
    const presence = new Map();     // channel login -> Set<login>
    const recentChat = new Map();   // channel twitchId -> Map<viewer twitchId, ts>
    const memberCache = new Map();  // `${guild}:${discord}` -> { at, member }
    const chatGate = new Map();     // `${guild}:${discord}` -> { at, text }
    const raidsSeen = new Map();    // `${guild}:${raider}:${target}` -> ts
    const earned = new Map();       // `${guild}:${discord}:${day}` -> capped XP today (watch + chat)
    let chat = null;
    let joined = new Set();         // channel logins joined
    let lastLoginRefresh = 0;
    let refreshing = null;
    let stopped = false;

    function rememberLogin(login, id) {
        const l = String(login || '').toLowerCase();
        if (!l || !id) return;
        loginToId.set(l, String(id));
        idToLogin.set(String(id), l);
    }

    const log = (lvl, msg, meta) => { try { logger?.[lvl]?.(`[StreamXP] ${msg}`, meta); } catch { /* ignore */ } };

    async function member(guildId, discordId) {
        const k = `${guildId}:${discordId}`;
        const hit = memberCache.get(k);
        if (hit && now() - hit.at < MEMBER_CACHE_MS) return hit.member;
        let m = null;
        try { m = await memberOf(guildId, discordId); } catch { m = null; }
        memberCache.set(k, { at: now(), member: m });
        return m;
    }

    function ensureChat() {
        if (chat) return chat;
        chat = makeChat();
        chat.on('message', (channel, tags, message, self) => { if (!self) api.onMessage(channel, tags, message).catch((e) => log('warn', 'chat message', { error: e.message })); });
        chat.on('raided', (channel, username, viewers, tags) => { api.onRaid(channel, tags, username).catch((e) => log('warn', 'raid', { error: e.message })); });
        chat.on('names', (channel, names) => api.onNames(channel, names));
        chat.on('join', (channel, username, self) => { if (!self) api.onJoin(channel, username); });
        chat.on('part', (channel, username, self) => { if (!self) api.onPart(channel, username); });
        chat.on('disconnected', () => { presence.clear(); });
        Promise.resolve(chat.connect()).catch((e) => log('warn', 'chat connect failed', { error: e?.message || String(e) }));
        return chat;
    }

    async function closeChat() {
        const c = chat;
        chat = null;
        joined = new Set();
        presence.clear();
        if (c) { try { await c.disconnect(); } catch { /* already closed */ } }
    }

    async function loadGuilds() {
        let rows = [];
        try {
            [rows] = await db.query('SELECT * FROM level_config WHERE enabled = 1 AND stream_xp_enabled = 1', []);
        } catch (err) {
            if (err.code === 'ER_BAD_FIELD_ERROR') return []; // migration 561 not applied yet
            throw err;
        }
        return rows.filter((r) => ownsGuild(String(r.guild_id)) && levelingFor(String(r.guild_id)));
    }

    /** Forget what can no longer matter: other days' totals, old cooldowns, chat of streams that ended. */
    function prune() {
        const t = now();
        const today = dayKey(t);
        for (const k of earned.keys()) if (!k.endsWith(`:${today}`)) earned.delete(k);
        for (const [k, at] of raidsSeen) if (t - at > 2 * 60 * 60_000) raidsSeen.delete(k);
        for (const [k, v] of chatGate) if (t - v.at > 2 * 60 * 60_000) chatGate.delete(k);
        for (const [k, v] of memberCache) if (t - v.at > MEMBER_CACHE_MS) memberCache.delete(k);
        for (const k of recentChat.keys()) if (!live.has(k)) recentChat.delete(k);
    }

    async function doRefresh() {
        prune();
        const rows = await loadGuilds();
        if (!rows.length) {
            guilds = new Map();
            live = new Map();
            if (chat) await closeChat();
            return;
        }
        const [linkRows] = await db.query(
            `SELECT discord_user_id, twitch_user_id, twitch_username, link_source, last_checked FROM community_twitch_links
             WHERE link_source IN (${TRUSTED_LINK_SOURCES.map(() => '?').join(', ')})`,
            [...TRUSTED_LINK_SOURCES],
        );
        links = trustedLinks(linkRows);
        for (const [tw, did] of links.byTwitch) { const l = links.byDiscord.get(did)?.login; if (l) rememberLogin(l, tw); }

        const next = new Map();
        const streamerIds = new Set();
        for (const row of rows) {
            const guildId = String(row.guild_id);
            const members = new Map();
            for (const [did, { twitchId }] of links.byDiscord) {
                if (await member(guildId, did)) members.set(twitchId, did);
            }
            const cfg = streamXpConfig(row);
            let usernames = new Map();
            if (cfg.matchNames) {
                try { usernames = (await usernamesOf(guildId)) || new Map(); }
                catch (err) { log('warn', 'member names unavailable', { guildId, error: err.message }); }
            }
            next.set(guildId, { cfg, row, members, usernames });
            for (const tw of members.keys()) streamerIds.add(tw);
        }
        guilds = next;

        // current logins of everyone linked (a renamed account keeps its id), every 30 minutes
        if (now() - lastLoginRefresh >= LOGIN_REFRESH_MS && streamerIds.size) {
            lastLoginRefresh = now();
            try {
                for (const u of await helix.usersByIds([...streamerIds])) if (u?.id && u?.login) rememberLogin(String(u.login).toLowerCase(), String(u.id));
            } catch (err) { log('warn', 'user lookup failed', { error: err.message }); }
        }

        let nowLive = new Map();
        if (streamerIds.size) {
            try { nowLive = await helix.liveStreams([...streamerIds]); }
            catch (err) { log('warn', 'live check failed; keeping the last list', { error: err.message }); nowLive = live; }
        }
        live = new Map([...nowLive].map(([id, login]) => [String(id), chan(login)]));
        for (const [id, login] of live) rememberLogin(login, id);

        const want = new Set(live.values());
        if (!want.size) { if (chat) await closeChat(); return; }
        const c = ensureChat();
        for (const login of [...joined]) {
            if (want.has(login)) continue;
            joined.delete(login);
            presence.delete(login);
            try { await c.part(login); } catch { /* not joined */ }
        }
        for (const login of want) {
            if (joined.has(login) || stopped) continue;
            joined.add(login);
            try { await c.join(login); } catch (err) { joined.delete(login); log('warn', `join ${login} failed`, { error: err?.message || String(err) }); }
            await sleep(JOIN_DELAY_MS);
        }
    }

    /**
     * Who is in a live stream's chat now: the chat list plus anyone who chatted recently. Keys are Twitch ids, or
     * `login:<login>` for someone known only by login (a lurker who never chatted; counted only if name-matched).
     */
    function presentKeys(channelId, login) {
        const ids = new Set();
        for (const l of presence.get(login) || []) ids.add(loginToId.get(l) || `login:${l}`);
        const recent = recentChat.get(channelId);
        if (recent) for (const [id, at] of recent) { if (now() - at <= RECENT_CHAT_MS) ids.add(id); else recent.delete(id); }
        return ids;
    }

    const keyParts = (key) => (String(key).startsWith('login:')
        ? { twitchId: null, login: String(key).slice(6) }
        : { twitchId: String(key), login: idToLogin.get(String(key)) || null });

    /** The member a viewer earns as in this server: their link, else (if the server allows) a name match. */
    function viewerDid(g, twitchId, login) {
        if (twitchId && g.members.has(String(twitchId))) return g.members.get(String(twitchId));
        if (!g.cfg.matchNames) return null;
        return nameMatch({ login, twitchId, usernames: g.usernames, links });
    }

    async function award(guildId, discordId, kind, xp, twitchId, login = null) {
        const g = guilds.get(guildId);
        if (!g || !(xp > 0)) return 0;
        const level = (twitchId ? optOutLevel('twitch', twitchId) : null) || (login ? optOutLevelLogin('twitch', login) : null);
        if (level === 'all' || (level === 'chat' && kind === 'chat')) return 0;
        const lm = levelingFor(guildId);
        if (!lm) return 0;
        const m = await member(guildId, discordId);
        if (!m || noXp(g.row, m.roleIds || [])) return 0;

        const day = dayKey(now());
        const k = `${guildId}:${discordId}:${day}`;
        if (!earned.has(k)) {
            let today = 0;
            try {
                const [r] = await db.query('SELECT capped_xp FROM stream_xp_daily WHERE guild_id = ? AND discord_user_id = ? AND day = ?', [guildId, discordId, day]);
                today = Number(r?.[0]?.capped_xp) || 0;
            } catch (err) { log('warn', 'daily total unreadable; no XP this time', { error: err.message }); return 0; }
            if (!earned.has(k)) earned.set(k, today);
        }
        const capped = kind !== 'raid';
        const give = capped ? underCap(xp, earned.get(k), g.cfg.dailyCap) : Math.floor(xp);
        if (!(give > 0)) return 0;
        if (capped) earned.set(k, earned.get(k) + give);
        try {
            await lm.addXP(guildId, discordId, give, true);
        } catch (err) {
            if (capped) earned.set(k, earned.get(k) - give);
            log('warn', 'XP not added', { guildId, kind, error: err.message });
            return 0;
        }
        const add = { watch: [SAMPLE_MINUTES, 0, 0], chat: [0, 1, 0], raid: [0, 0, 1] }[kind];
        try {
            await db.query(
                `INSERT INTO stream_xp_daily (guild_id, discord_user_id, day, watch_minutes, messages, raids, xp, capped_xp)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE watch_minutes = watch_minutes + VALUES(watch_minutes), messages = messages + VALUES(messages),
                    raids = raids + VALUES(raids), xp = xp + VALUES(xp), capped_xp = capped_xp + VALUES(capped_xp)`,
                [guildId, discordId, day, ...add, give, capped ? give : 0],
            );
        } catch (err) { log('warn', 'daily total not saved', { guildId, error: err.message }); }
        return give;
    }

    const api = {
        /** Re-read the settings and linked members, check who is live, join / leave their chats. Every 2 minutes. */
        async refresh() {
            if (stopped) return;
            if (refreshing) return refreshing;
            refreshing = doRefresh().catch((err) => log('warn', 'refresh failed', { error: err.message })).finally(() => { refreshing = null; });
            return refreshing;
        },

        /** The 5-minute check: watch XP for everyone in another member's live chat. */
        async sample() {
            if (stopped || !optOutsLoaded()) return [];
            const paid = [];
            for (const [guildId, g] of guilds) {
                if (!g.cfg.watch) continue;
                const channels = [];
                for (const [tw, login] of live) {
                    if (!g.members.has(tw)) continue;
                    channels.push({ channelId: tw, streamerTwitchId: tw, present: presentKeys(tw, login) });
                }
                if (!channels.length) continue;
                const members = new Map(g.members);
                if (g.cfg.matchNames) {
                    for (const c of channels) for (const key of c.present) {
                        if (members.has(key)) continue;
                        const { twitchId, login } = keyParts(key);
                        const did = viewerDid(g, twitchId, login);
                        if (did) members.set(key, did);
                    }
                }
                const viewerOf = new Map([...members].map(([key, did]) => [did, key]));
                for (const [did, channelId] of watchCredits(channels, members)) {
                    const { twitchId, login } = keyParts(viewerOf.get(did));
                    const xp = await award(guildId, did, 'watch', g.cfg.watch, twitchId, login);
                    if (xp) paid.push({ guildId, discordId: did, channelId, xp });
                }
            }
            return paid;
        },

        async onMessage(channel, tags = {}, text = '') {
            const channelId = String(tags['room-id'] || '');
            const viewerId = String(tags['user-id'] || '');
            if (!channelId || !viewerId || !live.has(channelId)) return [];
            const login = chan(channel);
            const viewerLogin = tags.username ? String(tags.username).toLowerCase() : null;
            if (tags.username) { rememberLogin(String(tags.username).toLowerCase(), viewerId); presence.get(login)?.add(String(tags.username).toLowerCase()); }
            if (!recentChat.has(channelId)) recentChat.set(channelId, new Map());
            recentChat.get(channelId).set(viewerId, now());
            if (viewerId === channelId || !optOutsLoaded()) return [];
            const paid = [];
            for (const [guildId, g] of guilds) {
                if (!g.cfg.chat || !g.members.has(channelId)) continue;
                const did = viewerDid(g, viewerId, viewerLogin);
                if (!did) continue;
                const k = `${guildId}:${did}`;
                const gate = chatGate.get(k);
                if (gate && now() - gate.at < g.cfg.chatCooldown * 1000) continue;
                if (!countsAsMessage(text, gate?.text ?? null)) continue;
                chatGate.set(k, { at: now(), text: String(text) });
                const xp = await award(guildId, did, 'chat', g.cfg.chat, viewerId, viewerLogin);
                if (xp) paid.push({ guildId, discordId: did, xp });
            }
            return paid;
        },

        async onRaid(channel, tags = {}, username = null) {
            const targetId = String(tags['room-id'] || '');
            const raiderId = String(tags['user-id'] || '');
            const raiderLogin = String(tags.login || tags['msg-param-login'] || username || '').toLowerCase() || null;
            if (!targetId || !raiderId || !optOutsLoaded()) return [];
            const paid = [];
            for (const [guildId, g] of guilds) {
                if (!g.cfg.raid) continue;
                const did = viewerDid(g, raiderId, raiderLogin);
                if (!did) continue;
                const members = g.members.has(raiderId) ? g.members : new Map([...g.members, [raiderId, did]]);
                const k = `${guildId}:${raiderId}:${targetId}`;
                if (!raidPays({ raiderTwitchId: raiderId, targetTwitchId: targetId, members, lastRaidAt: raidsSeen.get(k) ?? null, now: now() })) continue;
                raidsSeen.set(k, now());
                const xp = await award(guildId, did, 'raid', g.cfg.raid, raiderId, raiderLogin);
                if (xp) paid.push({ guildId, discordId: did, xp });
            }
            return paid;
        },

        onNames(channel, names = []) {
            const login = chan(channel);
            if (!joined.has(login)) return;
            if (!presence.has(login)) presence.set(login, new Set());
            const set = presence.get(login);
            for (const n of names) if (n) set.add(String(n).toLowerCase());
        },
        onJoin(channel, username) {
            const login = chan(channel);
            if (!joined.has(login) || !username) return;
            if (!presence.has(login)) presence.set(login, new Set());
            presence.get(login).add(String(username).toLowerCase());
        },
        onPart(channel, username) {
            presence.get(chan(channel))?.delete(String(username || '').toLowerCase());
        },

        /** For tests and the status log. */
        state() {
            return {
                guilds: [...guilds.keys()], live: [...live.values()], joined: [...joined],
                linked: links.byDiscord.size, chat: !!chat,
            };
        },

        async stop() {
            stopped = true;
            await closeChat();
        },
    };
    return api;
}
