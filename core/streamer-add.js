/*
 * A streamer onto a server's list, by hand: the one way in for "Add a streamer" and for "Paste a list" (Streamers page).
 *
 *   addStreamerToServer  the platform account is known (utils/platforms/resolve-identity.js found it); its shared streamers row is
 *                        found or made, and this server's subscription with the settings given. Somebody who is on the list stays as
 *                        they are. Somebody paused or removed here starts again when one person is added, and is left alone and said
 *                        so when a whole list is.
 *   lookUp               who the names are, for a list: Twitch a hundred names a call (Helix takes that many), the others one by one
 *                        with the same lookup as one streamer. "Not there" and "no answer" are told apart on every platform.
 *   oneAtATime           a database lock with a name: one list a server at a time, and one add a server at a time, across every
 *                        process of the dashboard.
 *   proofFor             what Check found out about a name, signed, so that Add does not ask the platform a second time. Add takes
 *                        only an answer with this server's signature under it; any other name is looked up again.
 *   checkPasted          what would happen to each line; reads only.
 *   addPasted            does it, line by line, through addStreamerToServer, and says what happened to each.
 *
 * Nothing is posted from here. A streamer who is live while they are added gets their post from the next round of the stream check,
 * like anybody added with "Add a streamer" (core/stream-manager.js; the ledger counts it as a catch-up, not as a slow alert).
 */
import crypto from 'node:crypto';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { resolveStreamerIdentity, upsertStreamerByIdentity } from '../utils/platforms/resolve-identity.js';
import { restartSubscriptions } from './streamer-departure.js';
import { linkInServer } from './streamer-links.js';
import { findBlockedStreamer } from './streamer-blocklist.js';
import { PLATFORM_LABEL, streamerKey } from './streamer-paste.js';

/** Twitch names per request: one Helix users call. The page sends a longer list in parts. */
export const WINDOW = 100;
/** Names per request on the platforms that are asked one by one (Kick, TikTok, YouTube). */
export const SLOW_WINDOW = 20;
/** How long one request looks names up before it hands back what it has. Well inside the 100 seconds the proxy waits. */
export const BUDGET_MS = 20_000;

const stopped = (rows) => rows.every((r) => Number(r.paused) || r.departed_at);

/** What oneAtATime gives back when somebody else holds the lock. */
export const BUSY = Symbol('busy');
/** How long one add waits for another add of the same server. */
const ADD_WAIT_S = 10;

/**
 * Run `fn` while holding the database lock `name` (GET_LOCK: one holder, whichever process asks). → what fn gives, or BUSY when the
 * lock was not free within `waitSeconds`. The lock has its own connection for as long as fn runs; fn's queries use the pool as ever.
 * A `db` that cannot hand out a connection (the query stub of a test) runs fn without a lock.
 */
export async function oneAtATime(name, fn, { db = pool, waitSeconds = 0 } = {}) {
    if (typeof db?.getConnection !== 'function') return fn();
    const conn = await db.getConnection();
    let locked = false;
    try {
        const [[got]] = await conn.query('SELECT GET_LOCK(?, ?) AS ok', [name, waitSeconds]);
        if (Number(got?.ok) !== 1) return BUSY;
        locked = true;
        return await fn();
    } finally {
        // A connection that still holds the lock never goes back to the pool: its next user would hold it without knowing.
        let released = !locked;
        if (locked) {
            try { const [[r]] = await conn.query('SELECT RELEASE_LOCK(?) AS ok', [name]); released = Number(r?.ok) === 1; } catch { released = false; }
        }
        if (released) conn.release(); else conn.destroy();
    }
}

/**
 * @param {{ guildId: string, platform: string, identity: { platformUserId: string, canonicalUsername: string, profileImageUrl?: string|null },
 *           settings?: { channelId?: string|null, overrideNickname?: string|null, customMessage?: string|null, pingRoleId?: string|null,
 *                        deleteOnEnd?: number, editOnEnd?: number },
 *           discordUserId?: string|null, restart?: boolean }} what   restart false: a paused or removed streamer is not started again
 * @returns {Promise<{ status: 'added'|'restarted'|'on_list'|'paused', streamerId: number, subscriptionId?: number, name: string }>}
 */
export async function addStreamerToServer(what, deps = {}) {
    // Looking for the row and writing it are two steps. Two adds of one streamer at the same moment, with different channels, both
    // found nothing and both wrote. So a server's adds go one after the other, from "Add a streamer" and from a list alike.
    const done = await oneAtATime(`cf:streamer-add:${what.guildId}`, () => addNow(what, deps), { db: deps.db || pool, waitSeconds: ADD_WAIT_S });
    if (done === BUSY) throw Object.assign(new Error('Another streamer is still being added to this server.'), { code: 'LIST_BUSY' });
    return done;
}

async function addNow({ guildId, platform, identity, settings = {}, discordUserId = null, restart = true },
    { db = pool, upsert = upsertStreamerByIdentity, restartPaused = restartSubscriptions, link = linkInServer } = {}) {
    const { channelId = null, overrideNickname = null, customMessage = null, pingRoleId = null, deleteOnEnd = 1, editOnEnd = 0 } = settings;
    const name = identity.canonicalUsername;
    const streamerId = await upsert(db, platform, identity);

    const [existing] = await db.execute('SELECT subscription_id, paused, departed_at FROM subscriptions WHERE guild_id = ? AND streamer_id = ?', [guildId, streamerId]);
    if (existing.length) {
        if (!restart) return { status: stopped(existing) ? 'paused' : 'on_list', streamerId, name };
        // Followed here already: a paused or removed streamer starts again, with what was filled in now.
        if (!await restartPaused(guildId, { streamerId })) return { status: 'on_list', streamerId, name };
        // Their earlier settings stay; a channel, name or message given now replaces the old one.
        if (existing.length === 1 && (channelId || overrideNickname || customMessage)) {
            await db.execute(
                `UPDATE subscriptions SET announcement_channel_id = COALESCE(?, announcement_channel_id),
                        override_nickname = COALESCE(?, override_nickname), custom_message = COALESCE(?, custom_message)
                  WHERE subscription_id = ? AND guild_id = ?`,
                [channelId || null, overrideNickname, customMessage, existing[0].subscription_id, guildId]);
        }
        return { status: 'restarted', streamerId, name };
    }

    const columns = ['guild_id', 'streamer_id', 'announcement_channel_id', 'override_nickname', 'custom_message', 'delete_on_end', 'edit_on_end'];
    const values = [guildId, streamerId, channelId || null, overrideNickname || null, customMessage || null, deleteOnEnd, editOnEnd];
    if (pingRoleId) { columns.push('ping_role_id'); values.push(pingRoleId); }
    let made;
    try {
        [made] = await db.execute(`INSERT INTO subscriptions (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, values);
    } catch (err) {
        if (err?.code === 'ER_DUP_ENTRY') return { status: 'on_list', streamerId, name };   // somebody else added them this second
        throw err;
    }
    // The member they are, for this server only (core/streamer-links.js).
    if (discordUserId) await link({ guildId, streamerId, userId: discordUserId, source: 'staff' });
    return { status: 'added', streamerId, subscriptionId: made?.insertId ?? null, name };
}

/** Where an account stands on a server's list, without changing anything: 'new', 'on_list' or 'paused' (paused or removed). */
export async function whereOnList(guildId, platform, identity, { db = pool } = {}) {
    const [rows] = await db.execute(
        `SELECT sub.paused, sub.departed_at FROM subscriptions sub JOIN streamers s ON s.streamer_id = sub.streamer_id
          WHERE sub.guild_id = ? AND s.platform = ? AND (s.platform_user_id = ? OR LOWER(s.username) = LOWER(?))`,
        [guildId, platform, String(identity.platformUserId), identity.canonicalUsername]);
    if (!rows.length) return 'new';
    return stopped(rows) ? 'paused' : 'on_list';
}

const twitchUsersNow = async (logins, opts) => (await import('../utils/platforms/twitch.js')).getTwitchUsers(logins, opts);
const youtubeIdNow = async (handle) => (await import('../utils/platforms/youtube.js')).channelUcFor(handle);
const twitchLiveNow = async (channels) => (await import('../utils/platforms/twitch.js')).liveStreams(channels);

// YouTube handles the API said it does not have, and until when that is believed: Check, then Add, then Check again spend the
// quota once. Kept by each process of the dashboard for itself. Handles it does have are kept by utils/platforms/youtube.js.
const youtubeMisses = new Map();
const MISS_MS = 10 * 60_000;
const MISSES_KEPT = 5000;

/**
 * Who these names are on their platforms.
 * @param {Array<{ platform: string, name: string, key: string }>} wanted
 * @returns {Promise<Map<string, { identity: object, unverified?: boolean } | { missing: true } | { noAnswer: true }>>} by key. A name that
 *          is not in the map was not reached before `until`: ask again for it.
 */
export async function lookUp(wanted, { twitchUsers = twitchUsersNow, resolve = resolveStreamerIdentity, youtubeId = youtubeIdNow, until = Infinity, clock = Date.now, misses = youtubeMisses } = {}) {
    const found = new Map();
    const twitch = wanted.filter((w) => w.platform === 'twitch');
    for (let i = 0; i < twitch.length; i += WINDOW) {
        if (clock() >= until) break;
        const batch = twitch.slice(i, i + WINDOW);
        const logins = batch.map((w) => w.name.toLowerCase());
        const failed = [];
        let users = [];
        try { users = await twitchUsers(logins, { failed }) || []; } catch { failed.push(...logins); }
        const byLogin = new Map(users.map((u) => [String(u.login || '').toLowerCase(), u]));
        const lost = new Set(failed.map((l) => String(l).toLowerCase()));
        for (const [n, w] of batch.entries()) {
            const u = byLogin.get(logins[n]);
            // The same three fields resolveStreamerIdentity makes of a Twitch user.
            if (u?.id) found.set(w.key, { identity: { platformUserId: String(u.id), canonicalUsername: u.login || logins[n], profileImageUrl: u.profile_image_url || null } });
            else found.set(w.key, lost.has(logins[n]) ? { noAnswer: true } : { missing: true });
        }
    }
    for (const w of wanted) {
        if (w.platform === 'twitch') continue;
        if (clock() >= until) break;
        let unverified = false;
        if (w.platform === 'youtube') {
            // "Add a streamer" keeps a YouTube name as it is typed. A list is asked about first: null is "no such channel".
            const handle = w.name.toLowerCase();
            if (misses.get(handle) > clock()) { found.set(w.key, { missing: true }); continue; }
            const uc = await youtubeId(w.name).catch(() => undefined);
            if (uc === null) {
                if (misses.size >= MISSES_KEPT) misses.clear();
                misses.set(handle, clock() + MISS_MS);
                found.set(w.key, { missing: true });
                continue;
            }
            unverified = uc === undefined;
        }
        // Kick and TikTok tell "no such account" from "could not ask" when they are handed `report` (utils/platforms/resolve-identity.js).
        const report = {};
        const identity = await resolve(w.platform, w.name, { report });
        found.set(w.key, identity ? { identity, ...(unverified ? { unverified: true } : {}) } : report.noAnswer ? { noAnswer: true } : { missing: true });
    }
    return found;
}

// What Check found out about a name, with this server's signature: Add takes it in place of a second lookup for a quarter of an hour.
const PROOF_MS = 15 * 60_000;
const proofSecret = () => process.env.SESSION_SECRET || process.env.BOT_ENCRYPTION_KEY || '';
const proofSig = (secret, guildId, platform, p) => crypto.createHmac('sha256', String(secret))
    .update(JSON.stringify(['paste-checked', String(guildId), platform, p.id, p.name, p.image, p.exp])).digest('base64url');

/** @returns {{ id: string, name: string, image: string|null, exp: number, sig: string } | null} null where nothing can be signed with */
export function proofFor(guildId, platform, identity, { secret = proofSecret(), clock = Date.now } = {}) {
    if (!secret) return null;
    const p = { id: String(identity.platformUserId), name: String(identity.canonicalUsername), image: identity.profileImageUrl || null, exp: clock() + PROOF_MS };
    return { ...p, sig: proofSig(secret, guildId, platform, p) };
}

/** The account in a proof, when it is this server's, for this name, signed here and not too old. Otherwise null: the name is looked up. */
export function identityFromProof(guildId, platform, name, proof, { secret = proofSecret(), clock = Date.now } = {}) {
    if (!secret || !proof || typeof proof !== 'object') return null;
    const p = { id: proof.id, name: proof.name, image: proof.image ?? null, exp: proof.exp };
    if (typeof p.id !== 'string' || typeof p.name !== 'string' || !(p.image === null || typeof p.image === 'string')) return null;
    if (!Number.isFinite(p.exp) || typeof proof.sig !== 'string' || p.exp <= clock()) return null;
    if (streamerKey(platform, p.name) !== streamerKey(platform, name)) return null;
    const good = Buffer.from(proofSig(secret, guildId, platform, p));
    const given = Buffer.from(proof.sig);
    if (good.length !== given.length || !crypto.timingSafeEqual(good, given)) return null;
    return { platformUserId: p.id, canonicalUsername: p.name, profileImageUrl: p.image };
}

const label = (platform) => PLATFORM_LABEL[platform] || platform;
// What a line's result is called on the page, and one sentence more where the name alone leaves a question.
const SAY = {
    new: () => ['Will be added'],
    added: () => ['Added'],
    on_list: () => ['Already on this list'],
    paused: () => ['Paused or removed here', 'Not changed. Start it again on the list, or put it back under Recently removed.'],
    blocked: () => ['Blocked here', 'On the blocked streamers list of this server.'],
    not_found: (p) => [`Not found on ${label(p)}`],
    no_answer: (p) => [`No answer from ${label(p)}`, 'Try again in a moment.'],
    failed: () => ['Not saved', 'Try again in a moment.'],
    bad: () => ['Not understood'],
    duplicate: () => ['Listed twice'],
};
/** @returns {{ say: string, why?: string }} the words for a result; `why` given here replaces the usual second sentence */
export function sayStatus(status, platform, why = null) {
    const [say, usual] = Object.hasOwn(SAY, status) ? SAY[status](platform) : [String(status)];
    const more = why || usual;
    return more ? { say, why: more } : { say };
}
/** A streamer who is live while they are added: said before, so the post is no surprise. */
export const LIVE_NOW = 'Live now. Their alert is posted within a few minutes of adding.';

/**
 * What "Add" would do with each line of a pasted list. Reads only.
 * @param {{ guildId: string, entries: ReturnType<import('./streamer-paste.js').parsePastedStreamers>['entries'], from?: number }} what
 * @returns {Promise<{ total: number, from: number, next: number|null, lines: Array<{ line: number, text: string, platform?: string,
 *           name?: string, status: string, say: string, why?: string, live?: boolean }> }>}  next: where to go on, null at the end
 */
export async function checkPasted({ guildId, entries, from = 0 }, deps = {}) {
    const { db = pool, blocked = findBlockedStreamer, live = twitchLiveNow, clock = Date.now, budgetMs = BUDGET_MS } = deps;
    const start = Math.max(0, Math.min(Math.trunc(Number(from)) || 0, entries.length));
    // One part: up to a hundred Twitch names (one call) and up to twenty names of the platforms that are asked one by one.
    let end = start;
    for (let fast = 0, slow = 0; end < entries.length; end++) {
        const e = entries[end];
        if (e.status !== 'ok') continue;
        if (e.platform === 'twitch' ? fast >= WINDOW : slow >= SLOW_WINDOW) break;
        if (e.platform === 'twitch') fast++; else slow++;
    }
    const part = entries.slice(start, end);
    const found = await lookUp(part.filter((e) => e.status === 'ok'), { ...deps, until: clock() + budgetMs, clock });

    const lines = [];
    const accounts = new Map();   // platform:account id -> line, for two names of one account
    let next = end < entries.length ? end : null;
    for (const [i, e] of part.entries()) {
        const base = { line: e.line, text: e.text, ...(e.platform ? { platform: e.platform, name: e.name } : {}) };
        if (e.status === 'bad') { lines.push({ ...base, status: 'bad', ...sayStatus('bad', null, e.reason) }); continue; }
        if (e.status === 'duplicate') { lines.push({ ...base, status: 'duplicate', ...sayStatus('duplicate', null, `Same as line ${e.firstLine}.`) }); continue; }
        const hit = found.get(e.key);
        if (!hit) { next = start + i; break; }
        if (!hit.identity) { const status = hit.noAnswer ? 'no_answer' : 'not_found'; lines.push({ ...base, status, ...sayStatus(status, e.platform) }); continue; }
        const { identity } = hit;
        const account = `${e.platform}:${identity.platformUserId}`;
        if (accounts.has(account)) { lines.push({ ...base, status: 'duplicate', ...sayStatus('duplicate', null, `Same account as line ${accounts.get(account)}.`) }); continue; }
        accounts.set(account, e.line);
        const status = await blocked(guildId, { platform: e.platform, platformUserId: identity.platformUserId, username: identity.canonicalUsername })
            ? 'blocked' : await whereOnList(guildId, e.platform, identity, { db });
        const unsure = status === 'new' && hit.unverified ? `${label(e.platform)} could not be asked whether this channel is there.` : null;
        // Somebody new whose platform answered: Add gets the answer with it. A YouTube name nobody could ask about is asked again there.
        const proof = status === 'new' && !hit.unverified ? proofFor(guildId, e.platform, identity, deps) : null;
        lines.push({ ...base, name: identity.canonicalUsername, status, ...sayStatus(status, e.platform, unsure), ...(proof ? { proof } : {}) });
    }

    // Who of the new ones is live this minute (Twitch says so for a hundred at a time): they are posted soon after they are added.
    const fresh = lines.filter((l) => l.status === 'new' && l.platform === 'twitch');
    if (fresh.length) {
        // Asked by name: the answers come back under the name (utils/platforms/twitch.js liveStreams).
        const answers = await Promise.resolve().then(() => live(fresh.map((l) => ({ username: l.name })))).catch(() => null);
        for (const l of fresh) if (answers?.get?.(l.name.toLowerCase())) { l.live = true; l.why = LIVE_NOW; }
    }
    return { total: entries.length, from: start, next, lines };
}

/**
 * Add the streamers of a checked list. Each one goes the way of "Add a streamer"; nobody who is paused or removed here is started again.
 * @param {{ guildId: string, items: Array<{ line: number, platform: string, name: string, key: string, proof?: object }>,
 *           settings: { channelId: string, pingRoleId?: string|null, deleteOnEnd: number, editOnEnd: number } }} what
 * @returns {Promise<{ results: Array<{ line: number, platform: string, name: string, status: string, say: string }>, next: number|null, added: number }>}
 *          next: the index in `items` to send again from (their names were not looked up in time), null when all were done
 */
export async function addPasted({ guildId, items, settings }, deps = {}) {
    const { blocked = findBlockedStreamer, add = addStreamerToServer, clock = Date.now, budgetMs = BUDGET_MS } = deps;
    // A name Check looked up comes with the answer and this server's signature under it: it is not asked again. Every other name is.
    const known = new Map();
    for (const it of items) {
        const identity = identityFromProof(guildId, it.platform, it.name, it.proof, deps);
        if (identity) known.set(it.key, { identity });
    }
    // Of the names to ask one by one, twenty a request; the page sends the rest again.
    let cut = items.length;
    const ask = [];
    for (let i = 0, slow = 0; i < items.length; i++) {
        if (known.has(items[i].key)) continue;
        if (items[i].platform !== 'twitch' && ++slow > SLOW_WINDOW) { cut = i; break; }
        ask.push(items[i]);
    }
    const found = await lookUp(ask, { ...deps, until: clock() + budgetMs, clock });
    const results = [];
    let next = cut < items.length ? cut : null;
    let added = 0;
    for (const [i, it] of items.slice(0, cut).entries()) {
        const hit = known.get(it.key) || found.get(it.key);
        if (!hit) { next = i; break; }
        let status;
        let name = it.name;
        if (!hit.identity) status = hit.noAnswer ? 'no_answer' : 'not_found';
        else {
            name = hit.identity.canonicalUsername;
            try {
                if (await blocked(guildId, { platform: it.platform, platformUserId: hit.identity.platformUserId, username: name })) status = 'blocked';
                else {
                    const done = await add({ guildId, platform: it.platform, identity: hit.identity, settings, restart: false }, deps);
                    status = done.status;
                    if (status === 'added') added++;
                }
            } catch (err) {
                logger.error('[Streaming] A pasted streamer could not be added', { guildId, platform: it.platform, error: err.message, category: 'streams' });
                status = 'failed';
            }
        }
        results.push({ line: it.line, platform: it.platform, name, status, ...sayStatus(status, it.platform) });
    }
    return { results, next, added };
}

export default { WINDOW, SLOW_WINDOW, BUDGET_MS, LIVE_NOW, BUSY, oneAtATime, addStreamerToServer, whereOnList, lookUp, proofFor, identityFromProof, checkPasted, addPasted, sayStatus };
