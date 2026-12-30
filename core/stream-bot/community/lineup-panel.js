/*
 * The self-updating Discord line-up panel: one embed per stream bot profile, in a channel the streamer picks on the
 * dashboard, showing the game (live or offline), who is playing now, who is up next and whether the line-up is open.
 * Modelled on core/fourtwenty-panel.js; the table is stream_bot_lineup_panels (migration 530).
 *
 *   createPanelStore({ db, prefix }) → { available(), get(pid), upsert(pid, row), setStatus(pid, status, error), remove(pid), listActive(),
 *     inChannel(channelId) }   inChannel: the panels (not gone) posted in one channel, for ./lineup-discord.js
 *   lineupPanelView({ title, lineup, live, now }) → { title, status, open, playing, next, waiting, more, at }   (pure)
 *   buildLineupPanel(view) → { embeds: [json], components: [the Join / Leave / My spot row], allowedMentions: { parse: [] } } (pure)
 *     The buttons (PANEL_BUTTONS custom ids) carry no profile id: ./lineup-discord.js finds the panel by the message they are on.
 *     A panel posted before the buttons existed gets them on its next edit (every panel is edited once after a restart).
 *   onPanelChannelsChanged(fn) / panelChannelsChanged(channelIds): post() and remove() tell ./lineup-discord.js which
 *     channels gained or lost a panel (here and, through the cache bus, in the bot processes), so its channel cache forgets them.
 *   panelSignature(view) → string; two views with the same signature render the same panel (the time is left out)
 *   liveOfChannels(box, pid) → { platform, category } | null: the first live channel, Twitch, then Kick, then YouTube
 *   createLineupPanel({ panels, lineupOf, liveOf, profileOf, clients, canManage, debounceMs, minGapMs, tickMs, now, logger })
 *     → { schedule(pid), refresh(pid), post(profile, { guildId, channelId }), remove(pid), status(pid), start(), stop() }
 *   deletePanelMessage(row, clients = defaultClients()) → true when Discord took the message down (best effort, never throws).
 *     Through the bot that posted it, else the server's bot; works in the dashboard process too (bridge REST clients).
 *     /privacy delete (core/stream-bot/privacy.js) calls it before the profile goes, since the row goes with the profile.
 *
 * Nothing is posted by itself: a panel exists only after the streamer adds it on the dashboard (post()). After that,
 * games.js calls schedule(pid) on every stored line-up change. schedule() does nothing until start(); then one edit a
 * few seconds (debounceMs) after a burst of changes, never two edits of one panel within minGapMs, and a change during
 * an edit gives one more edit afterwards. A minute tick (tickMs) refreshes every active panel whose signature changed:
 * the stream going live or offline, a new category, and changes written by another process. Only start() creates
 * timers, so importing this module has no side effects (dashboard routers may import it).
 *
 * Statuses (shown on the dashboard): ok; gone (the message or channel was deleted in Discord: never edited or posted
 * again until the streamer posts it again); no_access (50001/50013: kept, retried on the next change); no_bot (the bot
 * that posted it is not running: retried by the minute tick, so a panel heals by itself after a restart or a bot coming
 * back); error (Discord refused the edit: an HTTP 4xx other than 429 is kept with its signature and retried on the next
 * line-up change, like no_access; a 5xx, 408, 429, network or other failure is retried by the minute tick with a back-off per
 * panel of 1, 2, 4, 8, 16 then 30 minutes, reset by a successful edit, a post, a remove, or the panel turning gone, no_access
 * or no_bot). The stored error text is a
 * fixed plain sentence (PANEL_TEXT); Discord's own message goes to the log only.
 * Viewer text goes through escapeMarkdown, every message has allowedMentions { parse: [] }, and the embed stays inside
 * Discord's limits (field values <= 1000 characters with "and N more" when cut). Tested in tests/stream-bot-lineup-panel.test.js
 * (DB-free) and tests/stream-bot-lineup-db.test.js (the table and the store).
 */
import { escapeMarkdown, PermissionFlagsBits } from 'discord.js';
import { registerInvalidator, publishInvalidate } from '../../cache-bus.js';
import { fetchChannelIn, guildChannel } from '../../../utils/guild-channel.js';

export const PANEL_STATUSES = Object.freeze(['ok', 'gone', 'no_access', 'no_bot', 'error']);
const ACTIVE = Object.freeze(['ok', 'no_access', 'no_bot', 'error']);
const SNOWFLAKE = /^\d{5,20}$/;
const GONE_CODES = new Set([10003, 10008]);      // Unknown Channel, Unknown Message
const ACCESS_CODES = new Set([50001, 50013]);    // Missing Access, Missing Permissions
const BACKOFF_MIN = Object.freeze([1, 2, 4, 8, 16, 30]); // minutes between minute-tick retries after a transient failure

/** How a failed Discord call is handled: gone, no_access, rejected (4xx: wait for a change) or transient (back off). */
export function failureKind(err) {
    const code = Number(err?.code);
    if (GONE_CODES.has(code)) return 'gone';
    if (ACCESS_CODES.has(code)) return 'no_access';
    const status = Number(err?.status);
    if (Number.isInteger(status) && status >= 400 && status < 500 && status !== 429 && status !== 408) return 'rejected'; // 408: a timeout, try again
    return 'transient';
}

export const PANEL_TEXT = Object.freeze({
    gone: 'The panel message was deleted in Discord.',
    noAccess: 'CertiFried cannot see or post in that channel.',
    youNoAccess: 'You cannot post in that channel yourself, so the panel cannot go there.',
    noBot: 'The bot that posted the panel is not running. If that bot was removed, post the panel again.',
    notManaged: 'You no longer manage that server.',
    notInServer: 'CertiFried is not in that server.',
    badChannel: 'That channel is gone or is not a text channel in that server.',
    pick: 'Pick a server and a channel.',
    refused: 'Discord did not accept the panel. Try again in a minute.',
    unreadable: 'The line-up could not be read. Try again in a minute.',
    notSaved: 'The panel could not be saved. Try again in a minute.',
    retrying: 'Discord did not accept the update. CertiFried will try again.',
    rejected: 'Discord did not accept the update. CertiFried will try again when the line-up changes.',
});

/** The panel's buttons (interactions/handlerRegistry.js routes the `sblineup:` prefix to ./lineup-discord.js). */
export const PANEL_BUTTONS = Object.freeze({ join: 'sblineup:join', leave: 'sblineup:leave', pos: 'sblineup:pos', modal: 'sblineup:note' });
const BUTTON_ROW = Object.freeze({
    type: 1,
    components: Object.freeze([
        Object.freeze({ type: 2, style: 3, label: 'Join', custom_id: PANEL_BUTTONS.join }),
        Object.freeze({ type: 2, style: 2, label: 'Leave', custom_id: PANEL_BUTTONS.leave }),
        Object.freeze({ type: 2, style: 2, label: 'My spot', custom_id: PANEL_BUTTONS.pos }),
    ]),
});
const buttonRow = () => ({ type: 1, components: BUTTON_ROW.components.map((b) => ({ ...b })) });

export const PANEL_CHANNELS_BUS = 'core/stream-bot/community/lineup-panel.js#panelChannelsChanged';
const channelListeners = new Set();
/** fn(channelIds) runs when a panel is posted, moved or removed: in this process and (cache bus) in the others. */
export function onPanelChannelsChanged(fn) {
    if (typeof fn !== 'function' || channelListeners.has(fn)) return;
    channelListeners.add(fn);
    registerInvalidator(PANEL_CHANNELS_BUS, fn);
}
/** A panel went into or out of these channels. Never throws. */
export function panelChannelsChanged(channelIds) {
    const ids = [...new Set((channelIds || []).map((c) => String(c ?? '')).filter((c) => SNOWFLAKE.test(c)))];
    if (!ids.length) return;
    for (const fn of channelListeners) { try { fn(ids); } catch { /* a cache times out by itself */ } }
    try { publishInvalidate(PANEL_CHANNELS_BUS, [ids]); } catch { /* a cache times out by itself */ }
}

const OPEN_COLOUR = 0x3BA55C;
const CLOSED_COLOUR = 0x747F8D;
const PLATFORM_LABEL = Object.freeze({ twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube' });
const NAME_MAX = 25;
const NOTE_MAX = 80;
const NEXT_SHOWN = 10;
const PLAYING_SHOWN = 25;
const FIELD_MAX = 1000;   // Discord allows 1024; the margin keeps a rounding slip away from error 50035
const TITLE_NAME_MAX = 100;
const CATEGORY_MAX = 100;

/** At most n UTF-16 units, never half a surrogate pair. */
function cut(text, n) {
    let s = text === null || text === undefined ? '' : String(text);
    if (s.length <= n) return s;
    s = s.slice(0, Math.max(0, n));
    if (/[\ud800-\udbff]$/.test(s)) s = s.slice(0, -1);
    return s;
}
const esc = (s) => escapeMarkdown(String(s), { maskedLink: true });
const person = (e) => ({ name: cut(String(e?.name || e?.login || '').replace(/\s+/g, ' ').trim() || 'someone', NAME_MAX), note: cut(String(e?.note || '').replace(/\s+/g, ' ').trim(), NOTE_MAX) });

/** What the panel shows, from the line-up state (lineup.js v2, as games.lineup.state returns it) and the live state. */
export function lineupPanelView({ title, lineup, live = null, now = Date.now() } = {}) {
    const playing = Array.isArray(lineup?.playing) ? lineup.playing : [];
    const list = Array.isArray(lineup?.list) ? lineup.list : [];
    const platform = PLATFORM_LABEL[live?.platform];
    const status = live && platform
        ? `Live now: ${cut(String(live.category || '').trim(), CATEGORY_MAX) || 'no category set'} on ${platform}`
        : 'Offline';
    const next = list.slice(0, NEXT_SHOWN).map(person);
    const t = typeof now === 'function' ? now() : now;
    return {
        title: cut(String(title || '').trim(), TITLE_NAME_MAX),
        status,
        open: lineup?.open === true,
        playing: playing.map(person),
        next,
        waiting: list.length,
        more: list.length - next.length,
        at: new Date(Number.isFinite(Number(t)) ? Number(t) : Date.now()).toISOString(),
    };
}

/** Everything the panel shows except the time. */
export function panelSignature(view) {
    const { at, ...rest } = view || {};
    return JSON.stringify(rest);
}

/**
 * Numbered lines `${i}. ${name}: ${note}` within FIELD_MAX, then "and N more" for the people not shown. When the lines
 * do not fit, the notes are shortened first (everyone shown keeps a line), then people are left out.
 */
const NOTE_STEPS = Object.freeze([NOTE_MAX, 60, 45, 30, 20, 10, 0]);
function listValue(people, extra, empty) {
    if (!people.length && !extra) return empty;
    const names = people.map((p) => esc(p.name));
    const notes = new Map(); // `${i}:${max}` → the escaped note cut to max
    const noteOf = (i, max) => {
        const k = `${i}:${max}`;
        if (!notes.has(k)) {
            const n = people[i].note;
            notes.set(k, esc(n.length > max ? (max > 1 ? `${cut(n, max - 1).trimEnd()}…` : '') : n));
        }
        return notes.get(k);
    };
    const build = (count, noteMax) => {
        const lines = [];
        for (let i = 0; i < count; i++) { const note = noteOf(i, noteMax); lines.push(`${i + 1}. ${names[i]}${note ? `: ${note}` : ''}`); }
        const more = extra + (people.length - count);
        if (more > 0) lines.push(`and ${more} more`);
        return lines.join('\n');
    };
    for (let count = people.length; count >= 0; count--) {
        for (const noteMax of NOTE_STEPS) {
            const v = build(count, noteMax);
            if (v.length <= FIELD_MAX) return v;
        }
    }
    return cut(`and ${people.length + extra} more`, FIELD_MAX);
}

export function buildLineupPanel(view) {
    const shownPlaying = view.playing.slice(0, PLAYING_SHOWN);
    const embed = {
        title: cut(view.title ? `Line-up: ${esc(view.title)}` : 'Line-up', 256),
        description: esc(view.status),
        color: view.open ? OPEN_COLOUR : CLOSED_COLOUR,
        fields: [
            { name: `Playing now (${view.playing.length})`, value: listValue(shownPlaying, view.playing.length - shownPlaying.length, 'Nobody yet') },
            { name: `Up next (${view.waiting})`, value: listValue(view.next, view.more, 'Nobody is waiting.') },
        ],
        footer: { text: view.open ? 'Open: type !join here or in stream chat' : 'Closed' },
        timestamp: view.at,
    };
    return { embeds: [embed], components: [buttonRow()], allowedMentions: { parse: [] } };
}

/** The first live channel of the profile, in the order Twitch, Kick, YouTube; null when none is live. */
export async function liveOfChannels(box, pid) {
    let chans = [];
    try { chans = (await box?.io?.channelsFor(pid)) || []; } catch { return null; }
    for (const platform of ['twitch', 'kick', 'youtube']) {
        for (const c of chans.filter((x) => x.platform === platform)) {
            const info = await Promise.resolve(box?.streamInfo?.get({ profileId: pid, platform, channelId: String(c.platform_user_id) })).catch(() => null);
            if (info?.live) return { platform, category: info.category || '' };
        }
    }
    return null;
}

// ─────────────────────────────────────────────────────────────── the table

export function createPanelStore({ db, prefix = 'stream_bot_', now = () => Date.now() } = {}) {
    const T = `\`${prefix}lineup_panels\``;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    const rowOf = (r) => (r ? {
        profileId: Number(r.profile_id), guildId: String(r.guild_id), channelId: String(r.channel_id),
        messageId: r.message_id ?? null, botUserId: r.bot_user_id ?? null, status: r.status, error: r.error ?? null,
        editedAt: r.edited_at ?? null, createdAt: r.created_at ?? null, updatedAt: r.updated_at ?? null,
    } : null);
    const id = (v, what) => { const s = String(v ?? ''); if (!SNOWFLAKE.test(s)) throw new Error(`bad ${what} id`); return s; };
    const optId = (v, what) => (v === null || v === undefined || v === '' ? null : id(v, what));
    const statusOf = (s) => { if (!PANEL_STATUSES.includes(s)) throw new Error(`bad panel status ${s}`); return s; };
    const errorOf = (e) => (e === null || e === undefined || e === '' ? null : cut(String(e), 255));
    let ready = null;
    return {
        /** False until migration 530 has run (checked again a minute later). */
        async available() {
            if (ready && (ready.ok || now() - ready.at < 60_000)) return ready.ok;
            try { await q(`SELECT 1 FROM ${T} LIMIT 0`); ready = { ok: true, at: now() }; } catch { ready = { ok: false, at: now() }; }
            return ready.ok;
        },
        async get(pid) {
            return rowOf((await q(`SELECT * FROM ${T} WHERE profile_id = ?`, [Number(pid)]))[0]);
        },
        /** The panel of a profile (one per profile; a new post replaces the row). An ok row counts as just edited. */
        async upsert(pid, { guildId, channelId, messageId = null, botUserId = null, status = 'ok', error = null } = {}) {
            const st = statusOf(status);
            await q(`INSERT INTO ${T} (profile_id, guild_id, channel_id, message_id, bot_user_id, status, error, edited_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, IF(? = 'ok', NOW(), NULL))
                     ON DUPLICATE KEY UPDATE guild_id = VALUES(guild_id), channel_id = VALUES(channel_id), message_id = VALUES(message_id),
                         bot_user_id = VALUES(bot_user_id), status = VALUES(status), error = VALUES(error), edited_at = VALUES(edited_at)`,
            [Number(pid), id(guildId, 'guild'), id(channelId, 'channel'), optId(messageId, 'message'), optId(botUserId, 'bot'), st, errorOf(error), st]);
        },
        async setStatus(pid, status, error = null) {
            const st = statusOf(status);
            await q(`UPDATE ${T} SET status = ?, error = ?, edited_at = IF(? = 'ok', NOW(), edited_at) WHERE profile_id = ?`,
                [st, errorOf(error), st, Number(pid)]);
        },
        async remove(pid) {
            await q(`DELETE FROM ${T} WHERE profile_id = ?`, [Number(pid)]);
        },
        /** The panels (not gone) in one channel: the Discord side of the line-up (!join there, the buttons). */
        async inChannel(channelId) {
            const c = String(channelId ?? '');
            if (!SNOWFLAKE.test(c)) return [];
            return (await q(`SELECT * FROM ${T} WHERE channel_id = ? AND status <> 'gone' ORDER BY updated_at DESC, profile_id`, [c])).map(rowOf);
        },
        /** The panels the minute tick looks at: not gone. */
        async listActive() {
            return (await q(`SELECT * FROM ${T} WHERE status IN (${ACTIVE.map(() => '?').join(', ')}) ORDER BY profile_id`, [...ACTIVE])).map(rowOf);
        },
    };
}

// ─────────────────────────────────────────────────────────────── Discord

export function defaultClients() {
    return {
        forGuild: (g) => globalThis.botManager?.getClientForGuild?.(g) || null,
        byBotUserId: (id) => globalThis.botManager?.allClientValues?.().find((c) => c.isReady?.() && c.user?.id === id) || null,
    };
}

/** The dashboard's own rule (owner, Administrator or Manage Server), checked live through the bot. */
export async function defaultCanManage(guild, ownerId) {
    const { liveConfigAccess } = await import('../../protection-exempt.js');
    return liveConfigAccess(guild, String(ownerId));
}

/** Take a panel's message down (best effort): through the bot that posted it, else the server's bot. True when it went. */
export async function deletePanelMessage(row, clients = defaultClients()) {
    if (!row?.messageId) return false;
    try {
        const client = clients.byBotUserId(row.botUserId) || clients.forGuild(row.guildId);
        if (!client) return false;
        const ch = await fetchChannelIn(client, row.guildId, row.channelId);
        if (!ch?.messages?.delete) return false;
        await ch.messages.delete(row.messageId);
        return true;
    } catch { return false; /* already gone, or no access: nothing more to do */ }
}

export function createLineupPanel({
    panels, lineupOf, liveOf = async () => null, profileOf, clients = defaultClients(), canManage = defaultCanManage,
    debounceMs = 4000, minGapMs = 5000, tickMs = 60_000, now = () => Date.now(), logger = null,
} = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[LineupPanel] ${msg}`, meta); } catch { /* ignore */ } };
    const lastSig = new Map();     // pid → signature last shown (in memory: after a restart every panel is refreshed once)
    const lastEditAt = new Map();  // pid → when the last edit or post started or finished (the later)
    const sched = new Map();       // pid → { timer, running, dirty }
    const chains = new Map();      // pid → tail of that panel's promise chain (refresh, post and remove never overlap)
    const backoff = new Map();     // pid → { step, until }: transient failures, honoured by the minute tick
    let started = false;
    let interval = null;
    let ticking = false;

    function serial(pid, fn) {
        const key = Number(pid);
        const run = (chains.get(key) || Promise.resolve()).then(fn);
        const tail = run.then(() => {}, () => {});
        chains.set(key, tail);
        tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
        return run;
    }
    const st = (pid) => { const k = Number(pid); if (!sched.has(k)) sched.set(k, { timer: null, running: false, dirty: false }); return sched.get(k); };
    const waitFor = (pid) => Math.max(debounceMs, (lastEditAt.get(Number(pid)) ?? -Infinity) + minGapMs - now());

    async function viewFor(pid, profile) {
        const [lineup, live] = await Promise.all([lineupOf(pid), Promise.resolve().then(() => liveOf(pid)).catch(() => null)]);
        return lineupPanelView({ title: profile?.displayName || '', lineup, live, now: now() });
    }
    async function setStatus(pid, row, status, error) {
        if (row.status === status && (row.error ?? null) === (error ?? null) && status !== 'ok') return;
        await panels.setStatus(pid, status, error);
    }

    /** Bring one panel up to date (inside the panel's chain). Edits only when what it shows changed. */
    async function doRefresh(pid) {
        pid = Number(pid);
        if (panels.available && !(await panels.available())) return { result: 'unavailable' };
        const row = await panels.get(pid);
        if (!row) return { result: 'none' };
        if (row.status === 'gone') return { result: 'gone' };
        if (!row.messageId) return { result: 'none' };
        const profile = await profileOf(pid);
        if (!profile) return { result: 'none' };
        const view = await viewFor(pid, profile);
        const sig = panelSignature(view);
        if (lastSig.get(pid) === sig) return { result: 'same' };
        const wait = (lastEditAt.get(pid) ?? -Infinity) + minGapMs - now();
        if (wait > 0) { schedule(pid); return { result: 'deferred' }; } // never two edits within minGapMs, whoever asks
        const client = clients.byBotUserId(row.botUserId);
        if (!client) {
            lastSig.delete(pid);
            backoff.delete(pid);
            await setStatus(pid, row, 'no_bot', PANEL_TEXT.noBot);
            return { result: 'no_bot' };
        }
        lastEditAt.set(pid, now());
        try {
            const channel = await fetchChannelIn(client, row.guildId, row.channelId);
            await channel.messages.edit(row.messageId, buildLineupPanel(view));
        } catch (err) {
            lastEditAt.set(pid, now());
            const code = err?.code;
            const kind = failureKind(err);
            if (kind === 'gone') {
                lastSig.delete(pid);
                backoff.delete(pid);
                await setStatus(pid, row, 'gone', PANEL_TEXT.gone);
                log('info', 'panel deleted in Discord; no more edits', { profileId: pid, guildId: row.guildId, channelId: row.channelId, code });
                return { result: 'gone' };
            }
            if (kind === 'no_access') {
                lastSig.set(pid, sig); // once per change, not every minute
                backoff.delete(pid);
                await setStatus(pid, row, 'no_access', PANEL_TEXT.noAccess);
                log('warn', 'cannot edit panel (access)', { profileId: pid, guildId: row.guildId, channelId: row.channelId, code });
                return { result: 'no_access' };
            }
            if (kind === 'rejected') {
                lastSig.set(pid, sig); // Discord refused this content: try again when the line-up changes, not every minute
                backoff.delete(pid);
                await setStatus(pid, row, 'error', PANEL_TEXT.rejected);
                log('warn', 'Discord refused the panel edit; retried on the next change', { profileId: pid, code, status: err?.status, error: err?.message });
                return { result: 'rejected' };
            }
            lastSig.delete(pid);
            const step = Math.min((backoff.get(pid)?.step ?? -1) + 1, BACKOFF_MIN.length - 1);
            backoff.set(pid, { step, until: now() + BACKOFF_MIN[step] * 60_000 });
            await setStatus(pid, row, 'error', PANEL_TEXT.retrying);
            log('warn', 'panel edit failed; retried later', { profileId: pid, code, status: err?.status, error: err?.message, retryInMin: BACKOFF_MIN[step] });
            return { result: 'error' };
        }
        lastEditAt.set(pid, now());
        lastSig.set(pid, sig);
        backoff.delete(pid);
        await panels.setStatus(pid, 'ok', null); // edited_at; a failure here is logged by the caller, the edit stands
        return { result: 'edited' };
    }

    /** Runs one refresh for the scheduler and the tick: a change while it runs marks it dirty for one more. */
    async function run(pid) {
        const s = st(pid);
        if (s.running) { s.dirty = true; return; }
        s.running = true; s.dirty = false;
        try {
            await serial(pid, () => doRefresh(pid));
        } catch (err) {
            log('warn', 'panel refresh failed', { profileId: Number(pid), error: err?.message });
        } finally {
            s.running = false;
            if (s.dirty) { s.dirty = false; schedule(pid); }
            if (!s.timer && !s.running && !s.dirty) sched.delete(Number(pid));
        }
    }

    /** A line-up change: one edit after the debounce, never two within minGapMs; no-op until start(). */
    function schedule(pid) {
        if (!started || pid === null || pid === undefined || !Number.isFinite(Number(pid))) return;
        const s = st(pid);
        if (s.running) { s.dirty = true; return; }
        if (s.timer) return;
        s.timer = setTimeout(() => { s.timer = null; run(pid); }, waitFor(pid));
        s.timer.unref?.();
    }

    async function tick() {
        if (ticking) return; // a slow minute must not overlap the next
        ticking = true;
        try {
            if (panels.available && !(await panels.available())) return;
            for (const row of await panels.listActive()) {
                if (!started) break;
                const s = sched.get(row.profileId);
                if (s && (s.timer || s.running)) continue;
                const b = backoff.get(row.profileId);
                if (b && b.until > now()) continue; // a transient failure: wait out the back-off
                await run(row.profileId);
            }
        } catch (err) {
            log('warn', 'minute check failed', { error: err?.message });
        } finally {
            ticking = false;
        }
    }

    const deleteMessage = (row) => deletePanelMessage(row, clients);

    /** Post the panel in a channel (the dashboard), replacing the profile's earlier panel. `{ ok, error? }`. */
    async function post(profile, { guildId, channelId } = {}) {
        const pid = Number(profile?.id);
        const g = String(guildId ?? ''); const c = String(channelId ?? '');
        if (!Number.isFinite(pid) || !SNOWFLAKE.test(g) || !SNOWFLAKE.test(c)) return { ok: false, error: PANEL_TEXT.pick };
        return serial(pid, async () => {
            const client = clients.forGuild(g);
            const guild = client?.guilds?.cache?.get?.(g);
            if (!client || !guild) return { ok: false, error: PANEL_TEXT.notInServer };
            const access = await Promise.resolve().then(() => canManage(guild, profile.ownerDiscordId)).catch(() => null);
            if (!access?.ok) return { ok: false, error: PANEL_TEXT.notManaged };
            const channel = await guildChannel(guild, c);
            if (!channel || String(channel.guildId) !== g || typeof channel.send !== 'function' || (typeof channel.isTextBased === 'function' && !channel.isTextBased())) {
                return { ok: false, error: PANEL_TEXT.badChannel };
            }
            const perms = typeof channel.permissionsFor === 'function' && client.user ? channel.permissionsFor(client.user) : null;
            if (perms && typeof perms.has === 'function' && !perms.has(['ViewChannel', 'SendMessages', 'EmbedLinks'])) return { ok: false, error: PANEL_TEXT.noAccess };
            // The streamer must be able to post there themselves, or the panel would put text in a channel they cannot see.
            if (!channel.permissionsFor?.(access.member)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) return { ok: false, error: PANEL_TEXT.youNoAccess };
            let view; let msg;
            try {
                view = await viewFor(pid, profile);
            } catch (err) {
                log('warn', 'panel post: could not read the line-up', { profileId: pid, error: err?.message });
                return { ok: false, error: PANEL_TEXT.unreadable };
            }
            try {
                msg = await channel.send(buildLineupPanel(view));
            } catch (err) {
                log('warn', 'panel post failed', { profileId: pid, guildId: g, channelId: c, code: err?.code, error: err?.message });
                return { ok: false, error: ACCESS_CODES.has(Number(err?.code)) ? PANEL_TEXT.noAccess : PANEL_TEXT.refused };
            }
            // From here the new message exists in Discord: if it cannot be recorded, take it down again so no panel is left
            // that nothing will ever edit. The old panel is deleted only once the new one is stored.
            let old;
            try {
                old = await panels.get(pid);
                await panels.upsert(pid, { guildId: g, channelId: c, messageId: String(msg.id), botUserId: String(client.user.id), status: 'ok', error: null });
            } catch (err) {
                log('warn', 'panel post: could not store the panel; its message is deleted again', { profileId: pid, guildId: g, channelId: c, error: err?.message });
                try { await (channel.messages?.delete ? channel.messages.delete(msg.id) : msg.delete?.()); } catch { /* best effort */ }
                return { ok: false, error: PANEL_TEXT.notSaved };
            }
            if (old?.messageId && !(old.channelId === c && old.messageId === String(msg.id))) await deleteMessage(old);
            panelChannelsChanged([c, old?.channelId]);
            lastSig.set(pid, panelSignature(view));
            lastEditAt.set(pid, now());
            backoff.delete(pid);
            return { ok: true, guildId: g, channelId: c, messageId: String(msg.id) };
        });
    }

    /** Take the panel down: the message (best effort, through the bot that posted it) and the row. */
    async function remove(profileId) {
        const pid = Number(profileId);
        const s = sched.get(pid);
        if (s?.timer) clearTimeout(s.timer);
        sched.delete(pid);
        return serial(pid, async () => {
            const row = await panels.get(pid);
            if (!row) return { ok: true, removed: false };
            await deleteMessage(row);
            await panels.remove(pid);
            panelChannelsChanged([row.channelId]);
            lastSig.delete(pid); lastEditAt.delete(pid); backoff.delete(pid);
            return { ok: true, removed: true };
        });
    }

    async function status(profileId) {
        const row = await panels.get(Number(profileId));
        if (!row) return null;
        return { guildId: row.guildId, channelId: row.channelId, messageId: row.messageId, status: row.status, error: row.error, editedAt: row.editedAt };
    }

    return {
        schedule,
        /** Refresh one panel now (still at most one edit per minGapMs: a too-early call is scheduled instead). */
        refresh: (pid) => serial(pid, () => doRefresh(pid)),
        post, remove, status,
        start() {
            if (started) return;
            started = true;
            interval = setInterval(() => { tick(); }, tickMs);
            interval.unref?.();
        },
        stop() {
            started = false;
            if (interval) clearInterval(interval);
            interval = null;
            for (const s of sched.values()) if (s.timer) clearTimeout(s.timer);
            sched.clear();
        },
        _state: { lastSig, lastEditAt, sched, backoff },
    };
}

export default { createLineupPanel, createPanelStore, lineupPanelView, buildLineupPanel, panelSignature, liveOfChannels, deletePanelMessage, PANEL_BUTTONS, onPanelChannelsChanged, panelChannelsChanged };
