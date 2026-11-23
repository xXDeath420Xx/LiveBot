/*
 * Stream bot overlays, wave 3 (W3.10): Stream Boss, Sponsors and Clock. Rules are pure; createExtraWidgets() keeps the Stream
 * Boss state and is called from service.js (initialState, onEvent, testWidget, invalidate).
 *
 *   bossDamage(cfg, ev)          how much an event hurts the boss (0: none). Twitch and Kick only: follows, subs and gifts, Bits,
 *                                Kicks, raids, and tips from the tip services (YouTube activity never counts)
 *   bossHit(state, cfg, ev, dmg) → { state, defeated }   the boss's own support heals instead (when healSelf is on); at 0 HP
 *                                the attacker becomes the next boss with more HP (baseHp + hpStep for each boss so far)
 *   parseSponsors(value)         "Text | image name" lines (or a list) → [{ text, media }]
 *   createExtraWidgets({ ostore, media, persist, entries, sendAll, now, log })
 *     initialState(o)            { boss } for boss; { items } for sponsors (image names resolved to media ids); {} for clock
 *     onEvent(pid, ev)           damage every Stream Boss overlay of the profile, open or not (state kept like a goal's progress)
 *     test(o)                    a pretend hit for the Test button (nothing stored)
 *     reset(pid, overlayId)      a fresh boss
 *     stale(pid)                 forget the cached boss list (settings saved)
 * Tested in tests/stream-bot-wave3.test.js.
 */
const n = (v) => { const x = typeof v === 'number' ? v : Number.parseFloat(v); return Number.isFinite(x) ? x : 0; };
const PLATFORMS = new Set(['twitch', 'kick', 'streamelements', 'streamlabs', 'kofi', 'bmac', 'throne', 'fourthwall', 'tipeee']);
const CACHE_MS = 60_000;

export function bossDamage(cfg, ev) {
    if (!ev || !cfg || !PLATFORMS.has(ev.platform)) return 0;
    const m = ev.metadata || {};
    const amt = Math.max(0, n(ev.amount));
    switch (ev.type) {
        case 'follow': return n(cfg.followDamage);
        case 'sub': return m.isGift ? 0 : n(cfg.subDamage);
        case 'resub': return n(cfg.subDamage);
        case 'gift_sub': return n(cfg.subDamage) * Math.max(1, Math.round(n(m.count) || amt || 1));
        case 'cheer': return Math.round(amt * n(cfg.bitDamage));
        case 'bits.used': return m.kind === 'cheer' ? 0 : Math.round(amt * n(cfg.bitDamage));   // cheers arrive as 'cheer' too
        case 'kicks.gifted': return Math.round(amt * n(cfg.bitDamage));
        case 'raid': return Math.round(amt * n(cfg.raidDamage));
        case 'tip': return Math.round(amt * n(cfg.tipDamage));
        default: return 0;
    }
}

const nameOf = (ev) => (ev?.user?.name ? String(ev.user.name).slice(0, 40) : null);
export function freshBoss(cfg, level = 1, name = null) {
    const maxHp = Math.max(1, Math.round(n(cfg.baseHp) + n(cfg.hpStep) * Math.max(0, level - 1)));
    return { name: name || cfg.startName || 'The streamer', hp: maxHp, maxHp, level };
}

export function bossHit(state, cfg, ev, dmg) {
    const s = state && state.maxHp ? { ...state } : freshBoss(cfg);
    const who = nameOf(ev);
    if (!dmg) return { state: s, defeated: false, change: 0 };
    if (cfg.healSelf && who && who.toLowerCase() === String(s.name).toLowerCase()) {
        const before = s.hp;
        s.hp = Math.min(s.maxHp, s.hp + dmg);
        return { state: s, defeated: false, change: s.hp - before, heal: true, by: who };
    }
    if (dmg < s.hp) { s.hp -= dmg; return { state: s, defeated: false, change: -dmg, by: who }; }
    const next = freshBoss(cfg, (s.level || 1) + 1, who || 'Someone');
    return { state: next, defeated: true, change: -s.hp, by: who, previous: s.name };
}

export function parseSponsors(value) {
    const lines = Array.isArray(value) ? value : String(value ?? '').split(/\r?\n/);
    const out = [];
    for (const raw of lines) {
        const item = typeof raw === 'object' && raw ? raw : (() => { const [t, m] = String(raw).split('|'); return { text: t, media: m }; })();
        const text = String(item.text ?? '').trim().slice(0, 120);
        const media = String(item.media ?? '').trim().slice(0, 120);
        if (text || media) out.push({ text, media });
        if (out.length >= 12) break;
    }
    return out;
}

export function createExtraWidgets({ ostore, media = null, persist, entries, sendAll, now = () => Date.now(), log = () => {} } = {}) {
    const bosses = new Map();   // pid → { at, list: [{ id, config, state }] }

    async function bossesFor(pid) {
        const hit = bosses.get(pid);
        if (hit && now() - hit.at < CACHE_MS) return hit.list;
        const list = (await ostore.list(pid)).filter((o) => o.type === 'boss').map((o) => {
            const prev = hit?.list.find((x) => x.id === o.id);
            return { id: o.id, config: o.config, state: prev?.state || (o.state?.boss?.maxHp ? o.state.boss : freshBoss(o.config)) };
        });
        bosses.set(pid, { at: now(), list });
        return list;
    }
    const view = (b) => ({ name: b.name, hp: Math.max(0, Math.round(b.hp)), maxHp: b.maxHp, level: b.level || 1 });
    function push(pid, b, extra = {}) {
        persist(pid, b.id, { boss: b.state });
        const e = entries.get(b.id);
        if (!e) return;
        e.overlay = { ...e.overlay, state: { ...(e.overlay.state || {}), boss: b.state } };
        sendAll(e, 'boss', { boss: view(b.state), ...extra });
    }

    async function sponsorItems(o) {
        const items = parseSponsors(o.config?.items);
        let byName = new Map();
        if (media && items.some((i) => i.media)) {
            try { byName = new Map((await media.list(o.profileId)).map((m) => [String(m.name || '').toLowerCase(), m])); } catch { byName = new Map(); }
        }
        return items.map((i) => {
            const m = i.media ? byName.get(i.media.toLowerCase()) : null;
            return { text: i.text, media: m ? m.id : null, kind: m ? m.kind : null };
        });
    }

    return {
        bossDamage, bossHit,
        async initialState(o) {
            if (o.type === 'boss') { const b = (await bossesFor(o.profileId)).find((x) => x.id === o.id); return { boss: view(b ? b.state : freshBoss(o.config)) }; }
            if (o.type === 'sponsors') return { items: await sponsorItems(o) };
            return {};
        },
        async onEvent(pid, ev) {
            if (!ev || ev.test) return;
            for (const b of await bossesFor(pid)) {
                const dmg = bossDamage(b.config, ev);
                if (!dmg) continue;
                const r = bossHit(b.state, b.config, ev, dmg);
                b.state = r.state;
                push(pid, b, { hit: { by: r.by, change: r.change, heal: !!r.heal, defeated: r.defeated, previous: r.previous || null } });
            }
        },
        test(o) {
            const b = o.state?.boss?.maxHp ? o.state.boss : freshBoss(o.config);
            const r = bossHit(b, o.config, { user: { name: 'MapleFan_88' } }, Math.max(1, Math.round(b.maxHp / 5)));
            return { boss: view(r.state), hit: { by: 'MapleFan_88', change: r.change, heal: false, defeated: r.defeated, previous: r.previous || null }, test: true };
        },
        async reset(pid, overlayId) {
            const b = (await bossesFor(Number(pid))).find((x) => x.id === Number(overlayId));
            if (!b) return { ok: false, error: 'that Stream Boss no longer exists' };
            b.state = freshBoss(b.config);
            push(Number(pid), b, {});
            return { ok: true, boss: view(b.state) };
        },
        stale(pid) { const hit = bosses.get(Number(pid)); if (hit) hit.at = 0; },
        _bosses: bosses,
    };
}

export default { bossDamage, bossHit, freshBoss, parseSponsors, createExtraWidgets };
