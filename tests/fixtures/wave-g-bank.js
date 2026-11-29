/*
 * Wave G tests (tests/wave-g-*.test.js): an in-memory stand-in for the viewer records, the viewer service, the viewer store and the
 * economy store (holds, inventory, tier grants, season XP), so the games, escrow, drops, inventory and loyalty run without a
 * database. Nobody's real points are touched.
 */
/** An in-memory bank of viewer records: ids → { platform, platformUserId, login, points, personId, watchMinutes }. */
export function makeBank(start = 1000) {
    const rows = new Map();
    let next = 1;
    const holds = new Map();
    let holdN = 0;
    const inv = new Map();      // `${viewer}|${name}` → { itemId, name, qty, source }
    const grants = [];
    const pass = new Map();     // `${viewer}|${season}` → { xp, tier, badge }
    const primary = (id) => { const r = rows.get(Number(id)); return r?.personId || Number(id); };
    const rowOf = (id) => { const r = rows.get(Number(id)); return r ? { id: Number(id), ...r, name: r.login, roles: r.roles || [] } : null; };
    function seen(platform, user) {
        for (const [id, r] of rows) if (r.platform === platform && r.platformUserId === String(user.id)) return rowOf(id);
        const id = next++;
        rows.set(id, { platform, platformUserId: String(user.id), login: String(user.login || '').toLowerCase(), points: platform === 'youtube' ? 0 : start, personId: null, watchMinutes: 0, roles: user.roles || [] });
        return rowOf(id);
    }
    const history = [];
    const svc = {
        async ensureViewer(pid, e) { return e?.user?.id && ['twitch', 'kick', 'youtube'].includes(e.platform) ? seen(e.platform, e.user) : null; },
        async changePoints(pid, id, amount, o = {}) {
            const t = primary(id); const r = rows.get(t);
            if (!r) return { ok: false, error: 'no_viewer' };
            const next_ = r.points + Math.round(amount);
            if (amount > 0 && (r.platform === 'youtube' || rows.get(Number(id))?.platform === 'youtube')) return { ok: false, error: 'youtube', balance: r.points };
            if (next_ < 0 && o.strict) return { ok: false, error: 'not_enough', balance: r.points };
            const before = r.points; r.points = Math.max(0, next_);
            history.push({ id: t, delta: r.points - before, kind: o.kind });
            return { ok: true, before, balance: r.points, change: r.points - before, targetId: t };
        },
        async findTarget(pid, e, name) { const l = String(name).replace(/^@/, '').toLowerCase(); for (const [id, r] of rows) if (r.login === l && (!e?.platform || r.platform === e.platform)) return rowOf(id); return null; },
        async settingsFor() { return { currency: 'points' }; },
    };
    const vstore = {
        async available() { return true; },
        async person(pid, id) { const t = primary(id); const all = [...rows.entries()].filter(([k, r]) => k === t || r.personId === t); return { primary: rowOf(t), points: rows.get(t).points, totals: { watchMinutes: all.reduce((s, [, r]) => s + r.watchMinutes, 0) } }; },
        async get(pid, id) { return rowOf(id); },
        async byLogin(pid, login, platform) { return svc.findTarget(pid, platform ? { platform } : null, login); },
        async byAccount(pid, platform, uid) { for (const [id, r] of rows) if (r.platform === platform && r.platformUserId === String(uid)) return rowOf(id); return null; },
        async transfer(pid, from, to, n) {
            const a = primary(from); const b = primary(to);
            if (a === b) return { ok: false, error: 'same' };
            if (rows.get(a).points < n) return { ok: false, error: 'not_enough', balance: rows.get(a).points };
            rows.get(a).points -= n; rows.get(b).points += n;
            return { ok: true, from: a, to: b };
        },
        async link(pid, aId, bId) {
            let a = rows.get(Number(aId)); let b = rows.get(Number(bId));
            if (!a || !b || a.platform === b.platform) return { ok: false, error: 'same_platform' };
            if (a.personId || b.personId || [...rows.values()].some((r) => r.personId === Number(aId) || r.personId === Number(bId))) return { ok: false, error: 'already_linked' };
            let [pa, pb] = [Number(aId), Number(bId)];
            if (a.platform === 'youtube') { [pa, pb] = [pb, pa]; [a, b] = [b, a]; }
            const moved = b.platform === 'youtube' ? 0 : b.points;
            a.points += moved; if (b.platform !== 'youtube') b.points = 0; b.personId = pa;
            return { ok: true, primaryId: pa, moved };
        },
    };
    const estore = {
        async available() { return true; },
        async hold(pid, viewerId, amount, o = {}) {
            const t = primary(viewerId); const r = rows.get(t);
            if (r.platform === 'youtube') return { ok: false, error: 'youtube', balance: 0 };
            if (r.points < amount) return { ok: false, error: 'not_enough', balance: r.points };
            r.points -= amount;
            const id = ++holdN; holds.set(id, { id, profileId: pid, viewerId: t, amount, kind: o.kind, status: 'open' });
            return { ok: true, holdId: id, balance: r.points };
        },
        async commit(pid, id) { const h = holds.get(id); if (!h || h.status !== 'open') return false; h.status = 'committed'; return true; },
        async release(pid, id) { const h = holds.get(id); if (!h || h.status !== 'open') return { ok: false, error: 'not_open' }; h.status = 'released'; rows.get(primary(h.viewerId)).points += h.amount; return { ok: true }; },
        async openHolds() { return [...holds.values()].filter((h) => h.status === 'open'); },
        async countOpen() { return [...holds.values()].filter((h) => h.status === 'open').length; },
        async heldTotal() { const o = [...holds.values()].filter((h) => h.status === 'open'); return { count: o.length, points: o.reduce((s, h) => s + h.amount, 0) }; },
        async addItem(pid, v, { itemId = null, name, qty = 1, source }) { const k = `${v}|${name.toLowerCase()}`; const e = inv.get(k) || { itemId, name, qty: 0, source }; e.qty += qty; inv.set(k, e); return true; },
        async takeItem(pid, v, name, qty = 1) { const k = `${v}|${String(name).toLowerCase()}`; const e = inv.get(k); if (!e || e.qty < qty) return null; const before = e.qty; e.qty -= qty; if (!e.qty) inv.delete(k); return { itemId: e.itemId, name: e.name, qty: before }; },
        async inventory(pid, v) { return [...inv.entries()].filter(([k]) => k.startsWith(`${v}|`)).map(([, e]) => ({ ...e })); },
        async mergeInventory(pid, from, to) { for (const [k, e] of [...inv.entries()]) if (k.startsWith(`${from}|`)) { await estore.addItem(pid, to, e); inv.delete(k); } },
        async grantTier(pid, v, key, { days }) { grants.push({ v, key, until: days ? Date.now() + days * 86_400_000 : null }); return { until: days ? new Date(Date.now() + days * 86_400_000) : null }; },
        async activeGrants(pid, ids) { const m = new Map(); for (const g of grants) if (!ids || ids.map(Number).includes(Number(g.v))) { if (!m.has(Number(g.v))) m.set(Number(g.v), []); m.get(Number(g.v)).push(g.key); } return m; },
        async addXp(pid, season, awards) { const out = []; for (const [v, n] of awards) { const k = `${v}|${season}`; const e = pass.get(k) || { xp: 0, tier: -1, badge: null }; const before = e.xp; e.xp += n; pass.set(k, e); out.push({ viewerId: Number(v), before, after: e.xp }); } return out; },
        async setPassTier(pid, v, season, tier, badge) { const e = pass.get(`${v}|${season}`); e.tier = tier; if (badge !== undefined) e.badge = badge; },
        async passOf(pid, v, season) { return pass.get(`${v}|${season}`) || { xp: 0, tier: -1, badge: null }; },
        async mergePass(pid, from, to) { for (const [k, e] of [...pass.entries()]) if (k.startsWith(`${from}|`)) { await estore.addXp(pid, k.split('|')[1], new Map([[to, e.xp]])); pass.delete(k); } },
        async resetPoints(pid, keep) { let n = 0; for (const r of rows.values()) if (!r.personId && r.points > 0) { r.points = Math.floor(r.points * keep / 100); n++; } return n; },
        async restockDue() { return 0; },
    };
    return { rows, holds, inv, pass, svc, vstore, estore, history, primary, seen, pointsOf: (platform, uid) => { for (const [id, r] of rows) if (r.platform === platform && r.platformUserId === String(uid)) return rows.get(primary(id)).points; return null; } };
}
