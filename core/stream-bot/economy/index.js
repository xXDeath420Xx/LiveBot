/*
 * Stream bot Wave G (2026-11-23, competitor-gap-analysis.md wave G: items 14, 15, 32, 41, 52, 56, 63; wave-g-report.md):
 * point games and the economy. Module map:
 *
 *   rules.js      the games' rules and odds, tiers, pass tiers, reset timing (pure, seeded rng)
 *   settings.js   the `economy` profile settings (each game, drops, tiers, reset, pass, link, trade); `economyState` (lock box,
 *                 season, last reset) (pure)
 *   store.js      migration 510: point holds (escrow), inventory, tier grants, season pass XP, store item delivery and refill
 *   escrow.js     points held for open bets, committed or given back; restart recovery
 *   games.js      roulette, fishing, bomb, steal, lock box, hot potato, race, last standing, bet pool, hangman, scramble, trivia
 *   drops.js      point drops in chat
 *   inventory.js  !inventory, !use, !trade; delivery to the inventory or by hand; stock refill
 *   loyalty.js    tiers with earn multipliers, the season pass, scheduled resets, !link
 *   register.js   the steps, triggers and variables; the chat commands as switched-off automations
 *   hooks.js      economyHooks: the escrow for the older games, the inventory for the loyalty store
 *   privacy.js    /privacy export
 *
 *   attachEconomy(box) → service (box.economy), called once from core/stream-bot/index.js build(), after Wave C.
 *     Wraps feed.publish (chat: scramble and trivia answers, drop claims, season pass XP) and the viewer store's link (so the
 *     inventory and season XP of a linked account move across once). Hooks into the viewer service's watch-time sample
 *     (tier multipliers, pass XP). start(): open holds a restart cut off are given back; the drop, refill and reset ticks.
 * Everything is switched off until the streamer turns it on (Studio Web, Points games and economy). Loyalty points only: nothing
 * can be bought with money, nothing converts points into anything with a cash value, no Bits. YouTube never earns or spends.
 */
import { economyOf, stateOf as cleanState, cleanEconomy } from './settings.js';
import { createEconomyStore } from './store.js';
import { createEscrow } from './escrow.js';
import { createEconomyGames, GAME_COMMAND_KEYS } from './games.js';
import { createDrops } from './drops.js';
import { createInventory, INVENTORY_COMMAND_KEYS } from './inventory.js';
import { createLoyalty, LOYALTY_COMMAND_KEYS } from './loyalty.js';
import { economyActions, ECONOMY_EVENT_TYPES, ECONOMY_INTERNAL, ECONOMY_VARS, ECONOMY_VAR_NAMES, seedEconomyCommands } from './register.js';
import { economyHooks } from './hooks.js';
import { formatPoints } from '../viewers/settings.js';
import { passTierIndex } from './rules.js';

const SETTINGS_MS = 15_000;
// The registered steps reach the newest attached service (one per process; tests attach several fake ones).
const ref = { current: null };

export async function attachEconomy(box, o = {}) {
    const { store, feed, logger, pool } = box;
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotEconomy] ${msg}`, meta); } catch { /* ignore */ } };
    const now = o.now || (() => Date.now());
    const prefix = store.prefix || 'stream_bot_';
    const estore = o.estore || createEconomyStore({ db: pool, prefix, now });
    const viewersRef = { get current() { return box.viewers || null; } };
    const engineRef = { get current() { return box.engine || null; } };
    const shopRef = { get current() { return box.community?.shop || null; } };

    // ── settings and state, cached briefly; a save clears the cache ──
    const cache = new Map();
    async function settingsOf(pid) {
        const hit = cache.get(Number(pid));
        if (hit && now() - hit.at < SETTINGS_MS) return hit.value;
        const value = economyOf(await store.getSettingsKey(pid, 'economy').catch(() => null));
        cache.set(Number(pid), { at: now(), value });
        return value;
    }
    async function saveSettings(pid, input) {
        const cur = await store.getSettingsKey(pid, 'economy').catch(() => null);
        const v = cleanEconomy(input, cur || {});
        if (!v.ok) return v;
        await store.setSettingsKey(pid, 'economy', v.value);
        cache.delete(Number(pid));
        return v;
    }
    const stateOf = async (pid) => cleanState(await store.getSettingsKey(pid, 'economyState').catch(() => null));
    const saveState = (pid, st) => store.setSettingsKey(pid, 'economyState', st);
    const raise = (pid, ev) => Promise.resolve(box.ingest?.internal?.(pid, ev)).catch(() => {});
    const channelsOf = (pid) => box.io.channelsFor(pid);
    async function profileOf(pid) { return store.getProfile(Number(pid)).catch(() => null); }
    async function isLive(profile) {
        for (const c of (await channelsOf(profile.id).catch(() => [])).filter((x) => ['twitch', 'kick'].includes(x.platform))) {
            const i = await box.io.streamInfo?.(profile.id, { platform: c.platform, channelId: c.platform_user_id }).catch(() => null);
            if (i?.live) return true;
        }
        return false;
    }
    async function profilesWhere(path, value) {
        try {
            const [rows] = await pool.query(`SELECT id FROM \`${prefix}profiles\` WHERE enabled = 1 AND JSON_UNQUOTE(JSON_EXTRACT(settings, ?)) = ?`, [path, value]);
            return rows.map((r) => Number(r.id));
        } catch { return []; }
    }

    const escrow = createEscrow({ estore, viewersRef, logger });
    const games = createEconomyGames({ settingsOf, stateOf, saveState, viewersRef, escrow, io: box.io, raise, logger, now, rng: o.rng, timers: o.timers !== false });
    const drops = createDrops({ settingsOf, profilesWithDrops: () => profilesWhere('$.economy.drops.enabled', 'true'), profileOf, channelsOf, isLive, viewersRef, io: box.io, raise, logger, now, rng: o.rng });
    const inventory = createInventory({ estore, cstore: box.community?.cstore || null, viewersRef, shopRef, engineRef, store, settingsOf, raise, logger, now });
    const loyalty = createLoyalty({ estore, cstore: box.community?.cstore || null, viewersRef, settingsOf, stateOf, saveState, raise, logger, now });
    economyHooks.escrow = escrow;
    economyHooks.inventory = inventory;

    // ── registration ──
    const [actionsMod, eventsMod, renderMod] = await Promise.all([import('../actions.js'), import('../events.js'), import('../render.js')]);
    for (const def of economyActions(ref)) actionsMod.registerActionType(def);
    for (const def of ECONOMY_EVENT_TYPES) eventsMod.registerEventType(def);
    for (const t of ECONOMY_INTERNAL) box.ingest?.allowInternal?.(t, { store: true });
    eventsMod.registerDescriber?.((ev) => {
        if (ev.type === 'economy.drop') return `Point drop: ${formatPoints(ev.amount)} for typing ${ev.message}`;
        if (ev.type === 'economy.game') return `${ev.user?.name || 'Someone'}: ${ev.message} paid ${formatPoints(ev.amount)}`;
        if (ev.type === 'pass.tier') return `Season pass tier reached: ${ev.message}`;
        if (ev.type === 'inventory.used') return `${ev.user?.name || 'Someone'} used ${ev.message}`;
        if (ev.type === 'store.pending') return `${ev.user?.name || 'Someone'} redeemed ${ev.message}: deliver it by hand`;
        return null;
    });
    renderMod.registerTemplateVars?.({
        names: ECONOMY_VAR_NAMES, vars: ECONOMY_VARS,
        values: async ({ ev, profileId, template = '' }) => {
            const out = { 'user.tier': '', 'user.pass_xp': '0', 'user.pass_tier': '', 'user.badge': '', 'lockbox.jackpot': '0' };
            if (!profileId || !/\{(user\.(tier|pass_xp|pass_tier|badge)|lockbox\.jackpot)\}/i.test(String(template))) return out;
            try {
                const s = await settingsOf(profileId);
                out['lockbox.jackpot'] = formatPoints((await stateOf(profileId)).lockbox.jackpot);
                const row = ev?.user?.id && ['twitch', 'kick'].includes(ev.platform) && box.viewers?.vstore ? await box.viewers.vstore.byAccount(profileId, ev.platform, ev.user.id) : null;
                if (!row || !(await estore.available())) return out;
                out['user.tier'] = (await loyalty.tierOf(profileId, row))?.name || '';
                if (s.pass.enabled) {
                    const se = await loyalty.season(profileId, s);
                    const p = await estore.passOf(profileId, row.personId || row.id, se.key);
                    const i = passTierIndex(s.pass.tiers, p.xp);
                    out['user.pass_xp'] = formatPoints(p.xp);
                    out['user.pass_tier'] = i >= 0 ? s.pass.tiers[i].name : '';
                    out['user.badge'] = p.badge || '';
                }
            } catch { /* the defaults */ }
            return out;
        },
    });

    // ── the viewer service: tier multipliers and season XP from the watch-time sample; linked accounts merge once ──
    const vsvc = box.viewers?.service;
    vsvc?.setEarnMultiplier?.((pid, totals) => loyalty.multiplier(pid, totals));
    vsvc?.addWatchHook?.((pid, platform, rows, minutes) => loyalty.onWatch(pid, platform, rows, minutes).catch((err) => log('debug', 'pass XP failed', { error: err?.message })));
    const vstore = box.viewers?.vstore;
    if (vstore && typeof vstore.link === 'function' && !vstore.__economyLink) {
        const link = vstore.link.bind(vstore);
        vstore.link = async (profileId, aId, bId, opts) => {
            const r = await link(profileId, aId, bId, opts);
            if (r?.ok && await estore.available().catch(() => false)) {
                const other = Number(r.primaryId) === Number(aId) ? Number(bId) : Number(aId);
                await estore.mergeInventory(profileId, other, r.primaryId).catch((err) => log('warn', 'inventory merge failed', { error: err?.message }));
                await estore.mergePass(profileId, other, r.primaryId).catch((err) => log('warn', 'pass merge failed', { error: err?.message }));
            }
            return r;
        };
        vstore.__economyLink = true;
    }

    // ── chat ──
    const publish = feed.publish.bind(feed);
    feed.publish = (profileId, ev) => {
        publish(profileId, ev);
        if (ev?.type !== 'chat' || ev.test || ev.metadata?.echo === true) return;   // CertiFried's own lines earn and play nothing
        (async () => {
            await drops.onChat(profileId, ev);
            await games.onChat(profileId, ev);
            await loyalty.onChat(profileId, ev);
        })().catch((err) => log('debug', 'chat hook failed', { error: err?.message }));
    };

    async function command(profile, cmd, { ev, input = '' } = {}) {
        if (GAME_COMMAND_KEYS.includes(cmd)) return games.run(profile, cmd, { ev, input });
        if (cmd === 'drop') {
            if (!(await settingsOf(profile.id)).drops.enabled) return { reply: null, detail: 'point drops are switched off' };
            if (['youtube'].includes(ev?.platform)) return { reply: null, detail: 'drops are started from Twitch or Kick chat' };
            return drops.command(profile, ev, input);
        }
        if (INVENTORY_COMMAND_KEYS.includes(cmd)) return inventory.run(profile, cmd, { ev, input });
        if (LOYALTY_COMMAND_KEYS.includes(cmd)) return loyalty.run(profile, cmd, { ev, input });
        return { reply: null, detail: `unknown command ${cmd}` };
    }

    const timers = [];
    const service = {
        estore, escrow, games, drops, inventory, loyalty, settingsOf, saveSettings, stateOf, command,
        viewerFor: (pid, ev) => box.viewers?.service?.ensureViewer(pid, ev) || null,
        seed: (profileId) => seedEconomyCommands(store, profileId),
        forget: (pid) => cache.delete(Number(pid)),
        async status(profile) {
            const pid = profile.id;
            const ready = await estore.available().catch(() => false);
            const st = await stateOf(pid);
            return {
                tablesReady: ready, games: games.status(pid), drops: drops.status(pid), lockbox: { jackpot: st.lockbox.jackpot, guesses: st.lockbox.guesses },
                season: st.season, lastResetAt: st.lastResetAt ? new Date(st.lastResetAt).toISOString() : null,
                held: ready ? await estore.heldTotal(pid) : { count: 0, points: 0 },
            };
        },
        start() {
            if (timers.length) return;
            escrow.recover().then((n) => { if (n) log('info', 'points held by bets a restart cut off were given back', { holds: n }); }).catch(() => {});
            const every = (ms, fn) => { const t = setInterval(() => { Promise.resolve(fn()).catch((err) => log('warn', 'tick failed', { error: err?.message })); }, ms); t.unref?.(); timers.push(t); };
            every(30_000, () => drops.tick());
            every(60_000, () => inventory.refill());
            every(15 * 60_000, async () => {
                const ids = [...new Set([...(await profilesWhere('$.economy.reset.mode', 'monthly')), ...(await profilesWhere('$.economy.reset.mode', 'season'))])];
                if (ids.length) await loyalty.tick(ids);
            });
        },
        stop() { while (timers.length) clearInterval(timers.pop()); games.close(); },
    };
    ref.current = service;
    return service;
}

export default { attachEconomy };
