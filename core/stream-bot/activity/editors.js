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
 * { profileId }. editorMiddleware(): on a request whose path belongs to an area the editor was given, the request runs as the
 * streamer (req.user.id becomes the streamer's account id, req.cfEditor = { by, profileId, area, ownerName }) so every existing
 * Studio Web page and API works unchanged; any other path runs as the editor themself. Every change is logged with the editor as
 * the actor (log.js actorFromRequest). Owner-only pages (Connections, Devices, Editors, Developer API, Packs, Imports, …) are in
 * no area, so an editor never reaches them as the streamer.
 *
 *   EDITOR_AREAS, areaOfPath(path)
 *   createEditorStore({ db, prefix?, now? }) → { invite, accept, list, update, revoke, grantFor, editableBy, ownerOf, available }
 *   editorMiddleware({ storeP, cacheMs? })  (dashboard/server.js, after passport.session())
 * Tested in tests/wave-h-editors.test.js.
 */
import crypto from 'node:crypto';

export const EDITOR_AREAS = Object.freeze({
    commands: { label: 'Commands', paths: [/^\/studio\/web\/commands$/, /^\/stream\/bot\/api\/basics\/commands(\/|$)/, /^\/stream\/bot\/api\/commands(\/|$)/,
        /^\/stream\/bot\/commands(\/|$)/, /^\/stream\/bot\/api\/twitch-channel\/[^/]+\/(commands|custom|responders|phrase-lists)(\/|$)/] },
    timers: { label: 'Timers', paths: [/^\/stream\/bot\/timers$/, /^\/studio\/web\/timers$/, /^\/stream\/bot\/api\/timers(\/|$)/, /^\/stream\/bot\/api\/basics\/(timers|timer-groups)(\/|$)/] },
    filters: { label: 'Chat filters', paths: [/^\/studio\/web\/filters$/, /^\/stream\/bot\/api\/chat-filters(\/|$)/] },
    moderation: { label: 'Moderation', paths: [/^\/studio\/web\/(moderation|mod-settings)$/, /^\/stream\/bot\/api\/moderation(\/|$)/] },
    rewards: { label: 'Channel point rewards', paths: [/^\/studio\/web\/rewards$/, /^\/stream\/bot\/api\/(rewards|rewards-groups|rewards-rules)(\/|$)/] },
    automations: { label: 'Automations', paths: [/^\/stream\/bot\/automations(\/|$)/, /^\/stream\/bot\/api\/automations(\/|$)/] },
    giveaways: { label: 'Giveaways', paths: [/^\/studio\/web\/giveaways$/, /^\/stream\/bot\/api\/giveaways(\/|$)/, /^\/stream\/bot\/api\/giveaway-prizes(\/|$)/] },
});
export const AREA_KEYS = Object.freeze(Object.keys(EDITOR_AREAS));
export const INVITE_DAYS = 7;
export const MAX_EDITORS = 20;

export function areaOfPath(path) {
    const p = String(path || '').split('?')[0];
    for (const [k, a] of Object.entries(EDITOR_AREAS)) if (a.paths.some((re) => re.test(p))) return k;
    return null;
}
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

/**
 * The editor switch for every request. storeP: () => Promise<editor store>. Runs only when the session says the signed-in account
 * works on another channel and the path belongs to an area. Never throws: on any problem the request runs as the editor themself.
 */
export function editorMiddleware({ storeP, cacheMs = 20_000, now = () => Date.now() } = {}) {
    const cache = new Map();
    return async function cfEditorSwitch(req, res, next) {
        try {
            const want = req.session?.cfEditFor;
            if (!want || !req.user?.id) return next();
            const area = areaOfPath(req.path);
            const key = `${want.profileId}:${req.user.id}`;
            let hit = cache.get(key);
            if (!hit || now() - hit.at > cacheMs) {
                const store = await storeP();
                hit = { at: now(), grant: await store.grantFor(want.profileId, req.user.id) };
                if (cache.size > 1000) cache.clear();
                cache.set(key, hit);
            }
            const grant = hit.grant;
            if (!grant) { delete req.session.cfEditFor; return next(); }
            res.locals.cfEditing = { ownerName: grant.ownerName, areas: grant.areas.map((a) => EDITOR_AREAS[a].label), inArea: !!(area && grant.areas.includes(area)) };
            if (!area || !grant.areas.includes(area)) return next();
            const by = { id: String(req.user.id), name: req.user.global_name || req.user.username || null };
            req.cfEditor = { by, profileId: Number(want.profileId), area, ownerName: grant.ownerName };
            req.user = Object.assign(Object.create(Object.getPrototypeOf(req.user) || Object.prototype), req.user, { id: grant.ownerId, cfEditorOf: grant.ownerName });
            return next();
        } catch {
            return next();
        }
    };
}

export default { EDITOR_AREAS, AREA_KEYS, areaOfPath, cleanAreas, createEditorStore, editorMiddleware };
