/*
 * Stream bot Wave G tables (migration 510). All SQL of the economy lives here; `prefix` lets tests use throwaway tables.
 *
 *   point_holds      escrow: points taken from a viewer while a bet is open, then committed (kept) or released (given back).
 *                    The take and the hold row are one transaction with a locked read of the balance, so a viewer can never
 *                    put the same points on two open bets, and a restart releases every hold that was still open.
 *   inventory        store items a viewer owns and has not used yet (!inventory, !use, !trade), per person (linked accounts share)
 *   tier_grants      loyalty tiers given by hand (or by an automation) with an optional expiry
 *   pass_progress    season pass XP and the tier reached, per person and season
 *   store_items      + delivery ('now' | 'inventory' | 'manual'), restock_to, restock_hours, restocked_at
 *   store_redemptions status 'pending' (waits for the streamer to deliver it by hand) and 'delivered'
 * Viewer rows are the stream bot's own records (stream_bot_viewers); a person's linked accounts share the primary row's id.
 * Tested in tests/wave-g-economy.test.js with fakes and in tests/wave-g-db.test.js (MariaDB).
 */
const str = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));
const NUM_MAX = 999_999_999_999;
export const DELIVERY = Object.freeze(['now', 'inventory', 'manual']);

export function createEconomyStore({ db, prefix = 'stream_bot_', now = () => Date.now() } = {}) {
    if (!db) throw new Error('createEconomyStore needs a db pool');
    if (!/^[a-z0-9_]{1,30}$/.test(prefix)) throw new Error('bad table prefix');
    const T = (n) => `\`${prefix}${n}\``;
    const HOLDS = T('point_holds'), INV = T('inventory'), GR = T('tier_grants'), PASS = T('pass_progress');
    const V = T('viewers'), H = T('viewer_history'), ITEMS = T('store_items'), RED = T('store_redemptions');
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    let ready = null;
    // MariaDB 11.8 (innodb_snapshot_isolation) refuses a locked read of a row another transaction changed since this one's
    // snapshot (ER_CHECKREAD), so two bets at the same moment can collide: the transaction is simply run again (up to 4 times).
    const RETRY = new Set(['ER_CHECKREAD', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);
    async function tx(fn) {
        for (let attempt = 0; ; attempt++) {
            const conn = await db.getConnection();
            try {
                await conn.beginTransaction();
                const out = await fn(async (sql, params = []) => (await conn.query(sql, params))[0]);
                await conn.commit();
                return out;
            } catch (err) {
                try { await conn.rollback(); } catch { /* gone */ }
                if (!RETRY.has(err?.code) || attempt >= 3) throw err;
            } finally { conn.release(); }
            await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 20)));
        }
    }
    const holdRow = (r) => r && ({ id: Number(r.id), profileId: Number(r.profile_id), viewerId: Number(r.viewer_id), amount: Number(r.amount), kind: r.kind, ref: r.ref,
        status: r.status, note: r.note || null, createdAt: r.created_at, settledAt: r.settled_at || null });

    const es = {
        prefix,
        /** True once migration 510 has created the tables (checked again every minute while false). */
        async available() {
            if (ready && (ready.ok || now() - ready.at < 60_000)) return ready.ok;
            try { for (const t of [HOLDS, INV, GR, PASS]) await q(`SELECT 1 FROM ${t} LIMIT 0`); ready = { ok: true, at: now() }; } catch { ready = { ok: false, at: now() }; }
            return ready.ok;
        },

        // ── escrow ──
        /**
         * Take `amount` from the person behind viewerId and keep it as an open hold. Strict: never below 0. YouTube records never
         * hold points (they have none to spend). → { ok, holdId, balance } | { ok: false, error: 'not_enough' | 'no_viewer' | 'youtube', balance }
         */
        async hold(profileId, viewerId, amount, { kind = 'bet', ref = null, note = null, actor = null } = {}) {
            const n = Math.round(Number(amount));
            if (!Number.isFinite(n) || n <= 0) return { ok: false, error: 'bad_amount' };
            return tx(async (t) => {
                const row = (await t(`SELECT id, person_id, platform FROM ${V} WHERE profile_id = ? AND id = ? FOR UPDATE`, [profileId, viewerId]))[0];
                if (!row) return { ok: false, error: 'no_viewer' };
                const target = Number(row.person_id || row.id);
                const locked = (await t(`SELECT points, platform FROM ${V} WHERE id = ? FOR UPDATE`, [target]))[0];
                if (row.platform === 'youtube' || locked?.platform === 'youtube') return { ok: false, error: 'youtube', balance: 0 };
                const cur = Number(locked?.points) || 0;
                if (cur < n) return { ok: false, error: 'not_enough', balance: cur };
                await t(`UPDATE ${V} SET points = ? WHERE id = ?`, [cur - n, target]);
                await t(`INSERT INTO ${H} (profile_id, viewer_id, kind, delta, balance, note, actor) VALUES (?, ?, 'hold', ?, ?, ?, ?)`,
                    [profileId, target, -n, cur - n, str(note || `Held for ${kind}`, 200), str(actor, 100)]);
                const r = await t(`INSERT INTO ${HOLDS} (profile_id, viewer_id, amount, kind, ref, status, note) VALUES (?, ?, ?, ?, ?, 'open', ?)`,
                    [profileId, target, n, str(kind, 16), str(ref, 64), str(note, 200)]);
                return { ok: true, holdId: Number(r.insertId), viewerId: target, balance: cur - n, before: cur };
            });
        },
        /** Keep the held points (the bet was lost or paid for something). Only an open hold; true when it changed. */
        async commit(profileId, holdId) {
            const r = await q(`UPDATE ${HOLDS} SET status = 'committed', settled_at = NOW() WHERE profile_id = ? AND id = ? AND status = 'open'`, [profileId, holdId]);
            return (r?.affectedRows || 0) > 0;
        },
        /** Give the held points back (cancelled, refunded, or cut off by a restart). Only an open hold, once. → { ok, balance } */
        async release(profileId, holdId, { note = null, actor = 'stream bot' } = {}) {
            return tx(async (t) => {
                const h = (await t(`SELECT * FROM ${HOLDS} WHERE profile_id = ? AND id = ? FOR UPDATE`, [profileId, holdId]))[0];
                if (!h || h.status !== 'open') return { ok: false, error: 'not_open' };
                await t(`UPDATE ${HOLDS} SET status = 'released', settled_at = NOW() WHERE id = ?`, [h.id]);
                // The hold was taken from a person's primary record; if that record was linked to another since, the points go there.
                const row = (await t(`SELECT id, person_id FROM ${V} WHERE id = ? FOR UPDATE`, [h.viewer_id]))[0];
                if (!row) return { ok: true, balance: null, gone: true };
                const v = (await t(`SELECT id, points FROM ${V} WHERE id = ? FOR UPDATE`, [Number(row.person_id || row.id)]))[0];
                if (!v) return { ok: true, balance: null, gone: true };
                const next = Math.min(NUM_MAX, (Number(v.points) || 0) + Number(h.amount));
                await t(`UPDATE ${V} SET points = ? WHERE id = ?`, [next, v.id]);
                await t(`INSERT INTO ${H} (profile_id, viewer_id, kind, delta, balance, note, actor) VALUES (?, ?, 'refund', ?, ?, ?, ?)`,
                    [profileId, v.id, Number(h.amount), next, str(note || `Given back: ${h.kind}`, 200), str(actor, 100)]);
                return { ok: true, balance: next, amount: Number(h.amount), viewerId: Number(v.id) };
            });
        },
        async getHold(profileId, id) { return holdRow((await q(`SELECT * FROM ${HOLDS} WHERE profile_id = ? AND id = ?`, [profileId, id]))[0]); },
        async openHolds(profileId = null) {
            return (await q(`SELECT * FROM ${HOLDS} WHERE status = 'open'${profileId ? ' AND profile_id = ?' : ''} ORDER BY id LIMIT 5000`, profileId ? [profileId] : [])).map(holdRow);
        },
        async countOpen(profileId) { return Number((await q(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS s FROM ${HOLDS} WHERE profile_id = ? AND status = 'open'`, [profileId]))[0].n); },
        async heldTotal(profileId) {
            const r = (await q(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS s FROM ${HOLDS} WHERE profile_id = ? AND status = 'open'`, [profileId]))[0];
            return { count: Number(r.n) || 0, points: Number(r.s) || 0 };
        },

        // ── inventory ──
        async addItem(profileId, viewerId, { itemId = null, name, qty = 1, source = 'store' }) {
            const n = Math.max(1, Math.min(1000, Math.round(Number(qty) || 1)));
            await q(`INSERT INTO ${INV} (profile_id, viewer_id, item_id, item_name, qty, source) VALUES (?, ?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE qty = LEAST(qty + VALUES(qty), 100000), item_id = COALESCE(VALUES(item_id), item_id)`,
            [profileId, viewerId, itemId, str(name, 60), n, str(source, 10)]);
            return true;
        },
        /** Take qty of a named item (case-insensitive) if the viewer has that many. → the row before, or null. */
        async takeItem(profileId, viewerId, name, qty = 1) {
            const n = Math.max(1, Math.round(Number(qty) || 1));
            return tx(async (t) => {
                const r = (await t(`SELECT * FROM ${INV} WHERE profile_id = ? AND viewer_id = ? AND LOWER(item_name) = LOWER(?) FOR UPDATE`, [profileId, viewerId, str(name, 60)]))[0];
                if (!r || Number(r.qty) < n) return null;
                if (Number(r.qty) === n) await t(`DELETE FROM ${INV} WHERE id = ?`, [r.id]);
                else await t(`UPDATE ${INV} SET qty = qty - ? WHERE id = ?`, [n, r.id]);
                return { itemId: r.item_id == null ? null : Number(r.item_id), name: r.item_name, qty: Number(r.qty) };
            });
        },
        async inventory(profileId, viewerId) {
            return (await q(`SELECT item_id, item_name, qty, source, updated_at FROM ${INV} WHERE profile_id = ? AND viewer_id = ? ORDER BY item_name LIMIT 100`, [profileId, viewerId]))
                .map((r) => ({ itemId: r.item_id == null ? null : Number(r.item_id), name: r.item_name, qty: Number(r.qty), source: r.source, updatedAt: r.updated_at }));
        },
        /** Linked accounts: the secondary row's items move to the primary (no double counting: each row's items are moved once). */
        async mergeInventory(profileId, fromViewerId, toViewerId) {
            const rows = await q(`SELECT * FROM ${INV} WHERE profile_id = ? AND viewer_id = ?`, [profileId, fromViewerId]);
            for (const r of rows) await es.addItem(profileId, toViewerId, { itemId: r.item_id, name: r.item_name, qty: Number(r.qty), source: r.source || 'link' });
            await q(`DELETE FROM ${INV} WHERE profile_id = ? AND viewer_id = ?`, [profileId, fromViewerId]);
            return rows.length;
        },

        // ── tiers given by hand ──
        async grantTier(profileId, viewerId, tierKey, { days = null, by = null } = {}) {
            const until = days ? new Date(now() + Math.min(3650, Math.max(1, Number(days))) * 86_400_000) : null;
            await q(`INSERT INTO ${GR} (profile_id, viewer_id, tier_key, expires_at, granted_by) VALUES (?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE expires_at = VALUES(expires_at), granted_by = VALUES(granted_by), created_at = CURRENT_TIMESTAMP`,
            [profileId, viewerId, str(tierKey, 20), until, str(by, 100)]);
            return { until };
        },
        async revokeGrant(profileId, id) { return ((await q(`DELETE FROM ${GR} WHERE profile_id = ? AND id = ?`, [profileId, id]))?.affectedRows || 0) > 0; },
        /** Unexpired grants: viewerId → [tierKey…] (all of a profile, or for some viewers). */
        async activeGrants(profileId, viewerIds = null) {
            const ids = viewerIds ? [...new Set(viewerIds.map(Number))].filter((x) => x > 0) : null;
            if (ids && !ids.length) return new Map();
            const rows = await q(`SELECT viewer_id, tier_key FROM ${GR} WHERE profile_id = ? AND (expires_at IS NULL OR expires_at > ?)${ids ? ` AND viewer_id IN (${ids.map(() => '?').join(', ')})` : ''}`,
                [profileId, new Date(now()), ...(ids || [])]);
            const out = new Map();
            for (const r of rows) { const k = Number(r.viewer_id); if (!out.has(k)) out.set(k, []); out.get(k).push(r.tier_key); }
            return out;
        },
        async listGrants(profileId) {
            return (await q(`SELECT g.id, g.viewer_id, g.tier_key, g.expires_at, g.granted_by, g.created_at, v.platform, v.login, v.display_name
                             FROM ${GR} g LEFT JOIN ${V} v ON v.id = g.viewer_id WHERE g.profile_id = ? ORDER BY g.id DESC LIMIT 500`, [profileId]))
                .map((r) => ({ id: Number(r.id), viewerId: Number(r.viewer_id), tier: r.tier_key, expiresAt: r.expires_at, by: r.granted_by, at: r.created_at,
                    platform: r.platform || null, name: r.display_name || r.login || '?', expired: !!(r.expires_at && new Date(r.expires_at).getTime() <= now()) }));
        },

        // ── season pass ──
        /** Add XP for many people at once: Map(viewerId → xp). Returns [{ viewerId, before, after }]. */
        async addXp(profileId, season, awards) {
            const out = [];
            for (const [vid, n] of awards) {
                const add = Math.max(0, Math.round(Number(n) || 0));
                if (!add) continue;
                const before = Number((await q(`SELECT xp FROM ${PASS} WHERE profile_id = ? AND viewer_id = ? AND season = ?`, [profileId, vid, season]))[0]?.xp) || 0;
                await q(`INSERT INTO ${PASS} (profile_id, viewer_id, season, xp) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE xp = LEAST(xp + VALUES(xp), 4000000000)`, [profileId, vid, str(season, 20), add]);
                out.push({ viewerId: Number(vid), before, after: before + add });
            }
            return out;
        },
        async setPassTier(profileId, viewerId, season, tier, badge = undefined) {
            await q(`UPDATE ${PASS} SET tier = ?${badge !== undefined ? ', badge = ?' : ''} WHERE profile_id = ? AND viewer_id = ? AND season = ?`,
                badge !== undefined ? [tier, str(badge, 30), profileId, viewerId, season] : [tier, profileId, viewerId, season]);
        },
        async passOf(profileId, viewerId, season) {
            const r = (await q(`SELECT xp, tier, badge FROM ${PASS} WHERE profile_id = ? AND viewer_id = ? AND season = ?`, [profileId, viewerId, season]))[0];
            return r ? { xp: Number(r.xp) || 0, tier: r.tier == null ? -1 : Number(r.tier), badge: r.badge || null } : { xp: 0, tier: -1, badge: null };
        },
        async passTop(profileId, season, limit = 10, exclude = []) {
            return (await q(`SELECT p.viewer_id, p.xp, p.tier, v.login, v.display_name FROM ${PASS} p LEFT JOIN ${V} v ON v.id = p.viewer_id
                             WHERE p.profile_id = ? AND p.season = ?${exclude.length ? ` AND (v.login IS NULL OR v.login NOT IN (${exclude.map(() => '?').join(', ')}))` : ''}
                             ORDER BY p.xp DESC LIMIT ${Math.min(50, Math.max(1, Number(limit) || 10))}`, [profileId, season, ...exclude]))
                .map((r) => ({ viewerId: Number(r.viewer_id), xp: Number(r.xp), tier: Number(r.tier), name: r.display_name || r.login || '?' }));
        },
        /** Linked accounts: the secondary's XP joins the primary's (once; the secondary row goes). */
        async mergePass(profileId, fromViewerId, toViewerId) {
            const rows = await q(`SELECT season, xp FROM ${PASS} WHERE profile_id = ? AND viewer_id = ?`, [profileId, fromViewerId]);
            for (const r of rows) await es.addXp(profileId, r.season, new Map([[toViewerId, Number(r.xp)]]));
            await q(`DELETE FROM ${PASS} WHERE profile_id = ? AND viewer_id = ?`, [profileId, fromViewerId]);
            return rows.length;
        },

        // ── store items: delivery and restock; deliveries waiting for the streamer ──
        async itemOptions(profileId) {
            try {
                return (await q(`SELECT id, name, cost, stock, enabled, delivery, restock_to, restock_hours, restocked_at, automation_id FROM ${ITEMS} WHERE profile_id = ? ORDER BY sort_order, id`, [profileId]))
                    .map((r) => ({ id: Number(r.id), name: r.name, cost: Number(r.cost) || 0, stock: r.stock == null ? null : Number(r.stock), enabled: !!r.enabled,
                        delivery: DELIVERY.includes(r.delivery) ? r.delivery : 'now', restockTo: r.restock_to == null ? null : Number(r.restock_to),
                        restockHours: r.restock_hours == null ? null : Number(r.restock_hours), restockedAt: r.restocked_at || null, automationId: r.automation_id == null ? null : Number(r.automation_id) }));
            } catch { return []; }
        },
        async setItemOptions(profileId, itemId, { delivery, restockTo, restockHours }) {
            const r = await q(`UPDATE ${ITEMS} SET delivery = ?, restock_to = ?, restock_hours = ? WHERE profile_id = ? AND id = ?`,
                [DELIVERY.includes(delivery) ? delivery : 'now', restockTo == null ? null : Math.max(0, Math.min(1_000_000, Math.round(Number(restockTo)))),
                    restockHours == null ? null : Math.max(1, Math.min(720, Math.round(Number(restockHours)))), profileId, itemId]);
            return (r?.affectedRows || 0) > 0;
        },
        /** Every item whose refill is due: stock back up to restock_to. One statement for all profiles. → rows changed */
        async restockDue() {
            try {
                const r = await q(`UPDATE ${ITEMS} SET stock = restock_to, restocked_at = ? WHERE restock_to IS NOT NULL AND restock_hours IS NOT NULL
                                   AND (restocked_at IS NULL OR restocked_at <= ? - INTERVAL restock_hours HOUR) AND (stock IS NULL OR stock < restock_to)`, [new Date(now()), new Date(now())]);
                return r?.affectedRows || 0;
            } catch { return 0; }
        },
        async pendingDeliveries(profileId) {
            return (await q(`SELECT id, item_id, item_name, platform, viewer_name, cost, status, note, created_at FROM ${RED} WHERE profile_id = ? AND status = 'pending' ORDER BY id LIMIT 200`, [profileId]))
                .map((r) => ({ id: Number(r.id), itemId: r.item_id == null ? null : Number(r.item_id), item: r.item_name, platform: r.platform, viewer: r.viewer_name, cost: Number(r.cost) || 0, at: r.created_at }));
        },
        async markDelivered(profileId, id, by) {
            const r = await q(`UPDATE ${RED} SET status = 'delivered', note = ? WHERE profile_id = ? AND id = ? AND status = 'pending'`, [str(`Delivered by ${by}`, 200), profileId, id]);
            return (r?.affectedRows || 0) > 0;
        },

        // ── point reset ──
        /** Every person's points go to keepPercent of what they had (history rows say so). Open holds are released first by the caller. */
        async resetPoints(profileId, keepPercent = 0, { actor = 'scheduled reset' } = {}) {
            const keep = Math.min(90, Math.max(0, Math.round(Number(keepPercent) || 0)));
            await q(`INSERT INTO ${H} (profile_id, viewer_id, kind, delta, balance, note, actor)
                     SELECT profile_id, id, 'reset', FLOOR(points * ? / 100) - points, FLOOR(points * ? / 100), ?, ? FROM ${V} WHERE profile_id = ? AND person_id IS NULL AND points > 0`,
            [keep, keep, keep ? `Points reset (kept ${keep}%)` : 'Points reset', str(actor, 100), profileId]);
            const r = await q(`UPDATE ${V} SET points = FLOOR(points * ? / 100) WHERE profile_id = ? AND person_id IS NULL AND points > 0`, [keep, profileId]);
            return r?.affectedRows || 0;
        },

        // ── privacy ──
        async exportAccounts(accounts = []) {
            const out = { holds: [], inventory: [], tiers: [], pass: [] };
            for (const { platform, id } of accounts) {
                const vids = (await q(`SELECT id FROM ${V} WHERE platform = ? AND platform_user_id = ?`, [String(platform), String(id)])).map((r) => Number(r.id));
                for (const vid of vids) {
                    out.holds.push(...(await q(`SELECT profile_id, amount, kind, status, created_at, settled_at FROM ${HOLDS} WHERE viewer_id = ? ORDER BY id DESC LIMIT 1000`, [vid])));
                    out.inventory.push(...(await q(`SELECT profile_id, item_name, qty, source, updated_at FROM ${INV} WHERE viewer_id = ?`, [vid])));
                    out.tiers.push(...(await q(`SELECT profile_id, tier_key, expires_at, created_at FROM ${GR} WHERE viewer_id = ?`, [vid])));
                    out.pass.push(...(await q(`SELECT profile_id, season, xp, tier, badge, updated_at FROM ${PASS} WHERE viewer_id = ?`, [vid])));
                }
            }
            return out;
        },
        async exportProfile(profileId) {
            return {
                inventory: await q(`SELECT viewer_id, item_name, qty, source, updated_at FROM ${INV} WHERE profile_id = ? LIMIT 5000`, [profileId]),
                tiers: await q(`SELECT viewer_id, tier_key, expires_at, granted_by, created_at FROM ${GR} WHERE profile_id = ? LIMIT 5000`, [profileId]),
                pass: await q(`SELECT viewer_id, season, xp, tier, badge FROM ${PASS} WHERE profile_id = ? LIMIT 5000`, [profileId]),
            };
        },
    };
    return es;
}

export default { createEconomyStore, DELIVERY };
