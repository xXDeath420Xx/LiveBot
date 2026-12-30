/*
 * Delegated editors (Wave H, gap #54). A streamer lets another CertiFried account into named areas of their Studio Web: commands,
 * timers, chat filters, moderation, channel point rewards, automations, giveaways. Table stream_bot_editors (migration 511).
 *
 * Invites: the streamer makes a one-time link (only its sha256 is stored; it expires after 7 days). The other person opens it
 * signed in to CertiFried and accepts. The streamer can change the areas or revoke at any time; a revoked row is kept for the log.
 * Twitch editors (channel:read:editors) are offered as suggestions only: Twitch names are not CertiFried accounts, so the streamer
 * still sends them the link.
 *
 * Working as an editor: the editor picks the channel on /studio/web/editors ("Work on this channel"); the session remembers
 * { profileId }. From then on every address about a channel is the streamer's or nobody's (editorMiddleware): one that belongs to
 * an area the editor was given runs as the streamer (req.user.id becomes the streamer's account id, req.cfEditor = { by,
 * profileId, area, ownerName }), so every existing page and API works unchanged; any other is refused. Nothing ends up in the
 * editor's own channel by mistake. Only the Editors page itself stays the editor's, to switch back. Every change is logged with
 * the editor as the actor (log.js actorFromRequest). Connections, devices, imports and the like are in no area.
 * Switching channel also ends the page token (utils/csrf-protection.js), so a page that was open before it cannot save any more.
 *
 * On every other page of the site the editor stays themselves; res.locals.cfEditAs ({ ownerName, pages }) lets the menus show only
 * the pages of that channel they may open (core/site-places.js).
 *
 *   EDITOR_AREAS       { key: { label, pages: [address…], paths: [RegExp…] } }: an area has every address its pages use
 *   areaOfPath(path)   the area an address belongs to, or null
 *   channelAddress(path)   true for an address about the signed-in person's own channel (not one opened with its own key)
 *   createEditorStore({ db, prefix?, now? }) → { invite, accept, list, update, revoke, grantFor, editableBy, ownerOf, available }
 *   editorMiddleware({ storeP, cacheMs?, beforePage? })  (dashboard/server.js, after passport.session(); beforePage(req, res)
 *                      fills in what a page needs, because this runs before the site's own preferences step);  ownerOnly  a route an editor never has
 * Tested in tests/stream-bot-editors.test.js and tests/wave-h-db.test.js.
 */
import crypto from 'node:crypto';
import { renewCsrfToken } from '../../../utils/csrf-protection.js';

/** The given pages and what is under them, and the data addresses (under /stream/bot/api/) their scripts ask for. */
const area = (label, pages, api) => Object.freeze({ label, pages: Object.freeze(pages), paths: Object.freeze([new RegExp(`^(?:${pages.join('|')})(?:/|$)`), new RegExp(`^/stream/bot/api/(?:${api.join('|')})(?:/|$)`)]) });
export const EDITOR_AREAS = Object.freeze({
    commands: area('Commands', ['/studio/web/commands', '/stream/bot/commands'], ['commands', 'basics/(?:commands|reward-commands|public-page|shoutouts|bots)']),
    timers: area('Timers', ['/stream/bot/timers', '/studio/web/timers'], ['timers', 'basics/(?:timers|timer-groups)']),
    filters: area('Chat filters', ['/studio/web/filters'], ['chat-filters']),
    moderation: area('Moderation', ['/studio/web/moderation', '/studio/web/mod-settings', '/studio/web/chat-history', '/studio/web/tester'], ['moderation', 'chat/moderate']),
    rewards: area('Channel point rewards', ['/studio/web/rewards'], ['rewards', 'rewards-groups', 'rewards-rules']),
    // The editor's lists of overlays, lights and servers, the run history, and what Studio heard (the voice log on the page).
    automations: area('Automations', ['/stream/bot/automations', '/stream/bot/runs'], ['automations', 'runs', 'catalog', 'overlays/choices', 'devices/choices', 'guilds', 'voice/(?:log|learn|unlearn)']),
    giveaways: area('Giveaways', ['/studio/web/giveaways'], ['giveaways', 'giveaway-prizes']),
});
/** Pages about a channel, and the sign-ins that connect an account to one. */
const CHANNEL = /^\/(?:stream|studio\/web)(?:\/|$)|^\/auth\/(?:twitch|kick)\/streambot(?:\/bot|\/disconnect)?$/;
/** Opened with a key of their own, by OBS, a viewer or an app: they never ask who is signed in. */
const BY_KEY = /^\/stream\/bot\/(?:overlay|page|tips|hook|dock|deck|widget-frame|widget-media|ws|api\/(?:dev\/v1|ext|device|pair|link))(?:\/|$)|^\/studio\/web\/developer\/docs$/;
/** The Editors page and what it reads: always the signed-in person's own. */
const EDITORS_PAGE = /^\/studio\/web\/editors(?:\/|$)|^\/stream\/bot\/api\/(?:editors|activity)(?:\/|$)/;
export const AREA_KEYS = Object.freeze(Object.keys(EDITOR_AREAS));
export const INVITE_DAYS = 7;
export const MAX_EDITORS = 20;

/** As the site's router sees an address: capitals and a slash at the end make no difference. */
const plain = (path) => String(path || '').split('?')[0].toLowerCase().replace(/(.)\/+$/, '$1');
export function areaOfPath(path) {
    const p = plain(path);
    for (const [k, a] of Object.entries(EDITOR_AREAS)) if (a.paths.some((re) => re.test(p))) return k;
    return null;
}
export const channelAddress = (path) => { const p = plain(path); return CHANNEL.test(p) && !BY_KEY.test(p); };
export function cleanAreas(list) {
    const arr = Array.isArray(list) ? list : String(list || '').split(',');
    return [...new Set(arr.map((x) => String(x).trim()).filter((x) => AREA_KEYS.includes(x)))];
}
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

export function createEditorStore({ db, prefix = 'stream_bot_', now = () => Date.now() } = {}) {
    const T = `\`${prefix}editors\``; const P = `\`${prefix}profiles\``;
    const row = (r) => r && ({ id: Number(r.id), profileId: Number(r.profile_id), userId: r.user_id || null, userName: r.user_name || null, label: r.label || null,
        areas: cleanAreas(r.areas), status: r.status, twitchLogin: r.twitch_login || null, createdAt: r.created_at, acceptedAt: r.accepted_at, revokedAt: r.revoked_at,
        inviteExpiresAt: r.invite_expires_at });
    let ready = null;
    const store = {
        async available() {
            if (ready !== null) return ready;
            try { await db.query(`SELECT 1 FROM ${T} LIMIT 1`); ready = true; } catch { ready = false; }
            return ready;
        },
        /** → { ok, code (shown once), editor } */
        async invite(profileId, { label = null, areas = [], twitchLogin = null, createdBy = null } = {}) {
            const a = cleanAreas(areas);
            if (!a.length) return { ok: false, error: 'Pick at least one area the editor may change.' };
            const [[n]] = await db.query(`SELECT COUNT(*) AS n FROM ${T} WHERE profile_id = ? AND status IN ('invited', 'active')`, [Number(profileId)]);
            if (Number(n?.n || 0) >= MAX_EDITORS) return { ok: false, error: `You can have ${MAX_EDITORS} editors and open invites.` };
            const code = crypto.randomBytes(24).toString('base64url');
            const tl = twitchLogin && /^[a-z0-9_]{1,25}$/i.test(String(twitchLogin)) ? String(twitchLogin).toLowerCase() : null;
            const [r] = await db.query(`INSERT INTO ${T} (profile_id, label, areas, status, invite_hash, invite_expires_at, twitch_login, created_by) VALUES (?, ?, ?, 'invited', ?, ?, ?, ?)`,
                [Number(profileId), label ? String(label).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60) || null : null, a.join(','), sha(code),
                    new Date(now() + INVITE_DAYS * 86_400_000), tl, createdBy ? String(createdBy).slice(0, 100) : null]);
            return { ok: true, code, editor: { id: Number(r.insertId), areas: a, label, status: 'invited' } };
        },
        /** The invite behind a code, for the accept page: { editor, ownerName } or null. */
        async peek(code) {
            if (!/^[A-Za-z0-9_-]{20,64}$/.test(String(code || ''))) return null;
            const [rows] = await db.query(`SELECT e.*, p.display_name, p.owner_discord_id FROM ${T} e JOIN ${P} p ON p.id = e.profile_id WHERE e.invite_hash = ? AND e.status = 'invited'`, [sha(code)]);
            const r = rows[0];
            if (!r || (r.invite_expires_at && new Date(r.invite_expires_at).getTime() < now())) return null;
            return { editor: row(r), ownerName: r.display_name || 'a streamer', ownerId: String(r.owner_discord_id) };
        },
        async accept(code, { userId, userName = null }) {
            const p = await store.peek(code);
            if (!p) return { ok: false, error: 'This invite link is used, expired or was withdrawn. Ask the streamer for a new one.' };
            if (String(p.ownerId) === String(userId)) return { ok: false, error: 'This is your own channel. Send the link to the person who will edit it.' };
            const [dup] = await db.query(`SELECT id FROM ${T} WHERE profile_id = ? AND user_id = ? AND status = 'active'`, [p.editor.profileId, String(userId)]);
            if (dup.length) {
                await db.query(`UPDATE ${T} SET areas = ?, status = 'revoked', invite_hash = NULL, revoked_at = ? WHERE id = ?`, [p.editor.areas.join(','), new Date(now()), p.editor.id]);
                await db.query(`UPDATE ${T} SET areas = ? WHERE id = ?`, [p.editor.areas.join(','), dup[0].id]);
                return { ok: true, editor: { ...p.editor, id: Number(dup[0].id), status: 'active' }, ownerName: p.ownerName };
            }
            const [r] = await db.query(`UPDATE ${T} SET user_id = ?, user_name = ?, status = 'active', invite_hash = NULL, accepted_at = ? WHERE id = ? AND status = 'invited'`,
                [String(userId), userName ? String(userName).slice(0, 100) : null, new Date(now()), p.editor.id]);
            if (!r.affectedRows) return { ok: false, error: 'This invite link was just used.' };
            return { ok: true, editor: { ...p.editor, userId: String(userId), status: 'active' }, ownerName: p.ownerName };
        },
        async list(profileId) {
            const [rows] = await db.query(`SELECT * FROM ${T} WHERE profile_id = ? ORDER BY status = 'revoked', id DESC LIMIT 100`, [Number(profileId)]);
            return rows.map(row).map((e) => ({ ...e, expired: e.status === 'invited' && e.inviteExpiresAt && new Date(e.inviteExpiresAt).getTime() < now() }));
        },
        async get(profileId, id) {
            const [rows] = await db.query(`SELECT * FROM ${T} WHERE profile_id = ? AND id = ?`, [Number(profileId), Number(id)]);
            return row(rows[0]) || null;
        },
        async update(profileId, id, { areas, label } = {}) {
            const cur = await store.get(profileId, id);
            if (!cur || cur.status === 'revoked') return { ok: false, error: 'That editor is not there any more.' };
            const a = areas !== undefined ? cleanAreas(areas) : cur.areas;
            if (!a.length) return { ok: false, error: 'Pick at least one area, or remove the editor.' };
            await db.query(`UPDATE ${T} SET areas = ?, label = ? WHERE id = ?`, [a.join(','), label !== undefined ? (String(label || '').trim().slice(0, 60) || null) : cur.label, cur.id]);
            return { ok: true, before: cur, after: { ...cur, areas: a } };
        },
        async revoke(profileId, id) {
            const cur = await store.get(profileId, id);
            if (!cur || cur.status === 'revoked') return { ok: false, error: 'That editor is not there any more.' };
            await db.query(`UPDATE ${T} SET status = 'revoked', invite_hash = NULL, revoked_at = ? WHERE id = ?`, [new Date(now()), cur.id]);
            return { ok: true, editor: cur };
        },
        /** An active grant of this account on this profile: { areas, ownerId, ownerName } or null. */
        async grantFor(profileId, userId) {
            const [rows] = await db.query(`SELECT e.areas, p.owner_discord_id, p.display_name FROM ${T} e JOIN ${P} p ON p.id = e.profile_id
                WHERE e.profile_id = ? AND e.user_id = ? AND e.status = 'active' LIMIT 1`, [Number(profileId), String(userId)]);
            const r = rows[0];
            return r ? { areas: cleanAreas(r.areas), ownerId: String(r.owner_discord_id), ownerName: r.display_name || 'the streamer' } : null;
        },
        /** The channels this account may edit: [{ profileId, ownerName, areas }]. */
        async editableBy(userId) {
            const [rows] = await db.query(`SELECT e.profile_id, e.areas, p.display_name FROM ${T} e JOIN ${P} p ON p.id = e.profile_id
                WHERE e.user_id = ? AND e.status = 'active' ORDER BY p.display_name LIMIT 50`, [String(userId)]);
            return rows.map((r) => ({ profileId: Number(r.profile_id), ownerName: r.display_name || 'A streamer', areas: cleanAreas(r.areas) }));
        },
    };
    return store;
}

/** For what stays the streamer's inside an area (connecting an account), and the Editors page's own addresses. */
export const ownerOnly = (req, res, next) => (req.cfEditor ? res.status(403).json({ ok: false, error: 'owner_only', message: 'Only the streamer can do this.' }) : next());

/**
 * The editor switch for every request. storeP: () => Promise<editor store>. Does something only while the session says the
 * signed-in account works on another channel and the address is about a channel: it then runs as the streamer, or is refused.
 */
export function editorMiddleware({ storeP, cacheMs = 20_000, now = () => Date.now(), beforePage = null } = {}) {
    const cache = new Map();
    async function grantOf(profileId, userId) {
        const key = `${profileId}:${userId}`;
        let hit = cache.get(key);
        if (!hit || now() - hit.at > cacheMs) {
            hit = { at: now(), grant: await (await storeP()).grantFor(profileId, userId) };
            if (cache.size > 1000) cache.clear();
            cache.set(key, hit);
        }
        return hit.grant;
    }
    /** A page says it in words with a way on; a script gets the same sentence. */
    async function refuse(req, res, text, { status = 403, grant = null } = {}) {
        if (req.method !== 'GET' || /\/api\//.test(plain(req.path))) return res.status(status).json({ ok: false, error: text, message: text, notShared: true });
        res.setHeader('Cache-Control', 'no-store');
        await beforePage?.(req, res);
        return res.status(status).render('studio-web-not-shared', { user: req.user, text, areas: (grant?.areas || []).map((a) => ({ label: EDITOR_AREAS[a].label, href: EDITOR_AREAS[a].pages[0] })) });
    }
    return async function cfEditorSwitch(req, res, next) {
        const want = req.session?.cfEditFor;
        if (!want || !req.user?.id) return next();
        const own = EDITORS_PAGE.test(plain(req.path));
        const forMenus = (g) => { res.locals.cfEditAs = { ownerName: g.ownerName, pages: g.areas.flatMap((a) => EDITOR_AREAS[a].pages) }; };
        if (!own && !channelAddress(req.path)) {
            if (req.method === 'GET' && !/\/api\//.test(plain(req.path))) {
                try { const g = await grantOf(want.profileId, req.user.id); if (g) forMenus(g); } catch { /* the menus show their own channels */ }
            }
            return next();
        }
        let grant;
        try { grant = await grantOf(want.profileId, req.user.id); } catch {
            return own ? next() : refuse(req, res, 'CertiFried could not check whose channel you are working on, so nothing was done. Try again in a minute.', { status: 503 });
        }
        if (!grant) {
            delete req.session.cfEditFor;
            renewCsrfToken(req, res);
            return own ? next() : refuse(req, res, 'You no longer have access to that channel, so nothing was done. You are back on your own channel: reload the page to see it.');
        }
        const area = areaOfPath(req.path);
        const inArea = !own && !!area && grant.areas.includes(area);
        res.locals.cfEditing = { ownerName: grant.ownerName, areas: grant.areas.map((a) => EDITOR_AREAS[a].label), inArea };
        forMenus(grant);
        if (own) return next();
        if (!inArea) return refuse(req, res, `${grant.ownerName} has not shared this part with you, so nothing was done. Switch back on the Editors page to work on your own channel.`, { grant });
        const by = { id: String(req.user.id), name: req.user.global_name || req.user.username || null };
        req.cfEditor = { by, profileId: Number(want.profileId), area, ownerName: grant.ownerName };
        // The server list in the session is the editor's: the streamer's pages never offer it (dashboard/routes/stream-bot.js serversFor).
        req.user = Object.assign(Object.create(Object.getPrototypeOf(req.user) || Object.prototype), req.user, { id: grant.ownerId, cfEditorOf: grant.ownerName, guilds: [] });
        return next();
    };
}

export default { EDITOR_AREAS, AREA_KEYS, areaOfPath, channelAddress, cleanAreas, createEditorStore, ownerOnly, editorMiddleware };
