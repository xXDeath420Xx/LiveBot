/*
 * Stream bot Wave G (gap #32 with its refinement): an inventory for loyalty store items, viewer-to-viewer trades, stock that
 * refills by itself, and items the streamer hands out by hand.
 *
 *   Each store item has a delivery (set on the item, Community, Store):
 *     now        as before: redeeming runs the item's automation at once
 *     inventory  the item goes into the viewer's inventory; !use <item> later runs its automation ("Viewer used an item")
 *     manual     the redemption waits as "needs delivery" on Studio Web until the streamer marks it delivered or refunds it;
 *                the "A store item needs delivery" trigger fires so an automation can alert the streamer
 *   Refill: an item can go back up to N in stock every H hours (refill() runs every minute for all profiles).
 *
 *   createInventory({ estore, cstore, viewersRef, shopRef, settingsOf, raise, logger, now })
 *     deliver(profile, ev, item, row, redemptionId) → { reply }     called by the loyalty store when it redeems such an item
 *     run(profile, command, { ev, input }) → { reply, detail }      !inventory, !use, !trade
 *     refill()                                                      the restock tick
 *
 * Trades: !trade @name item [price] offers one item, free or for points; they answer !trade accept (or decline) within 60 s.
 * The points move first (strict), then the item; if the item is gone by then, the points go back. Twitch and Kick only:
 * YouTube viewers never earn or spend points (YouTube API policy III.F.3.c). Nothing here touches money.
 */
import { formatPoints } from '../viewers/settings.js';
import { POINTS_PLATFORMS, noRewards, YT_POINTS_REPLY } from '../youtube/policy.js';

export const INVENTORY_COMMANDS = Object.freeze([
    { key: 'inventory', label: 'What you own (!inventory)' },
    { key: 'use', label: 'Use an item (!use hydrate)' },
    { key: 'trade', label: 'Trade an item (!trade @name item [price], !trade accept)' },
]);
export const INVENTORY_COMMAND_KEYS = Object.freeze(INVENTORY_COMMANDS.map((c) => c.key));
const OFFER_MS = 60_000;

export function createInventory({ estore, cstore = null, viewersRef, shopRef = { current: null }, engineRef = { current: null }, store = null, settingsOf,
    raise = async () => {}, logger = null, now = () => Date.now() } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotInventory] ${msg}`, meta); } catch { /* ignore */ } };
    const svc = () => viewersRef?.current?.service || null;
    const vst = () => viewersRef?.current?.vstore || null;
    const offers = new Map();   // `${pid}:${buyerPerson}` → offer
    const person = (row) => row.personId || row.id;
    async function currency(pid) { try { return (await svc().settingsFor(pid)).currency || 'points'; } catch { return 'points'; } }
    const fire = (pid, type, ev, extra) => { try { raise(pid, { platform: 'bot', type, channelId: ev?.channelId ?? null, user: ev?.user ? { ...ev.user } : null, amount: extra.amount ?? null,
        currency: 'points', message: extra.message ?? null, raw: null, occurredAt: new Date(now()), dedupeKey: null, internal: true, metadata: { ...extra.metadata, viewerPlatform: ev?.platform || null } })?.catch?.(() => {}); } catch { /* best effort */ } };

    async function deliver(profile, ev, item, row, redemptionId) {
        const pid = profile.id;
        const who = ev?.user?.name || ev?.user?.login || 'You';
        if (item.delivery === 'inventory') {
            await estore.addItem(pid, person(row), { itemId: item.id, name: item.name, qty: 1, source: 'store' });
            return { reply: `${who} bought ${item.name}. It is in your inventory: use it any time with !use ${item.name.split(' ')[0].toLowerCase()}.` };
        }
        // manual: the store wrote the redemption as 'pending'; the streamer delivers it from Studio Web
        fire(pid, 'store.pending', ev, { amount: item.cost, message: item.name, metadata: { item: item.name, itemId: item.id, redemptionId } });
        return { reply: `${who} redeemed ${item.name}. The streamer will hand it over soon.` };
    }

    async function me(pid, ev) { if (!ev?.user?.id || !POINTS_PLATFORMS.includes(ev.platform) || !svc()) return null; return svc().ensureViewer(pid, ev); }
    const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    function pickOwned(list, text) {
        const want = norm(text);
        if (!want) return null;
        return list.find((i) => norm(i.name) === want) || (list.filter((i) => norm(i.name).startsWith(want)).length === 1 ? list.find((i) => norm(i.name).startsWith(want)) : null);
    }

    async function useItem(profile, ev, text) {
        const pid = profile.id;
        const row = await me(pid, ev);
        if (!row) return { reply: null, detail: 'no viewer for this event' };
        const owned = await estore.inventory(pid, person(row));
        const it = pickOwned(owned, text);
        if (!it) return { reply: owned.length ? `You do not have "${String(text).trim().slice(0, 40)}". You have: ${owned.slice(0, 8).map((i) => `${i.name} x${i.qty}`).join(', ')}.` : 'Your inventory is empty.' };
        const took = await estore.takeItem(pid, person(row), it.name, 1);
        if (!took) return { reply: `You do not have ${it.name} any more.` };
        let ran = null;
        const item = it.itemId && cstore ? await cstore.getItem(pid, it.itemId).catch(() => null) : null;
        if (item?.automationId && engineRef.current && store) {
            const a = await store.getAutomation(pid, item.automationId).catch(() => null);
            if (a) {
                const run = await engineRef.current.runAutomation(profile, a, ev, { source: 'store', manual: true, vars: { 'args.item': it.name, 'args.cost': String(item.cost) } }).catch((err) => ({ status: 'failed', detail: err?.message }));
                ran = run?.status || null;
                if (['failed', 'skipped'].includes(ran)) {
                    await estore.addItem(pid, person(row), { itemId: it.itemId, name: it.name, qty: 1, source: 'refund' });
                    return { reply: `${it.name} could not be used just now, so you still have it.`, detail: `automation ${ran}` };
                }
            }
        }
        fire(pid, 'inventory.used', ev, { message: it.name, metadata: { item: it.name, itemId: it.itemId, left: took.qty - 1 } });
        return { reply: `${ev.user.name || ev.user.login} used ${it.name}${took.qty - 1 ? ` (${took.qty - 1} left)` : ''}.`, detail: ran ? `automation ${ran}` : 'no automation' };
    }

    async function trade(profile, ev, args) {
        const pid = profile.id;
        if (!(await settingsOf(pid)).trade.enabled) return { reply: null, detail: 'trades are switched off' };
        const row = await me(pid, ev);
        if (!row) return { reply: null, detail: 'no viewer for this event' };
        const cur = await currency(pid);
        const sub = String(args[0] || '').toLowerCase();
        const who = ev.user.name || ev.user.login;
        if (sub === 'accept' || sub === 'decline') {
            const k = `${pid}:${person(row)}`;
            const o = offers.get(k);
            if (!o || o.until < now()) { offers.delete(k); return { reply: `${who}, nobody is offering you a trade right now.` }; }
            offers.delete(k);
            if (sub === 'decline') return { reply: `${who} turned down ${o.fromName}'s ${o.item}.` };
            if (o.price) {
                const t = await vst().transfer(pid, row.id, o.fromRow.id, o.price, { note: `Bought ${o.item} from ${o.fromName}`, actor: 'trade' });
                if (!t.ok) return { reply: t.error === 'not_enough' ? `${who}, ${o.item} costs ${formatPoints(o.price)} ${cur} and you have ${formatPoints(t.balance)}.` : 'The trade did not go through.' };
            }
            const took = await estore.takeItem(pid, person(o.fromRow), o.item, 1);
            if (!took) {
                if (o.price) await vst().transfer(pid, o.fromRow.id, row.id, o.price, { note: `Trade undone: ${o.item} was gone`, actor: 'trade', owed: true }).catch(() => null);
                return { reply: `${o.fromName} no longer has ${o.item}, so nothing changed hands.` };
            }
            await estore.addItem(pid, person(row), { itemId: took.itemId, name: took.name, qty: 1, source: 'trade' });
            return { reply: `${who} got ${took.name} from ${o.fromName}${o.price ? ` for ${formatPoints(o.price)} ${cur}` : ''}.` };
        }
        const targetName = String(args[0] || '').replace(/^@/, '');
        if (!targetName || args.length < 2) return { reply: 'Use it like this: !trade @name item, or !trade @name item 500 to sell it for points.' };
        const target = await svc().findTarget(pid, ev, targetName);
        if (!target || noRewards(target.platform)) return { reply: `I have not seen ${targetName.slice(0, 25)} here yet.` };
        if (person(target) === person(row)) return { reply: 'You cannot trade with yourself.' };
        const last = args[args.length - 1];
        const price = args.length >= 3 && /^\d{1,9}$/.test(last) ? Number(last) : 0;
        const itemText = (price ? args.slice(1, -1) : args.slice(1)).join(' ');
        const it = pickOwned(await estore.inventory(pid, person(row)), itemText);
        if (!it) return { reply: `${who}, you do not have "${itemText.slice(0, 40)}".` };
        if (offers.size > 10_000) offers.clear();
        offers.set(`${pid}:${person(target)}`, { fromRow: row, fromName: who, item: it.name, price, until: now() + OFFER_MS });
        return { reply: `${target.name}, ${who} offers you ${it.name}${price ? ` for ${formatPoints(price)} ${cur}` : ' for free'}. Type !trade accept or !trade decline within a minute.` };
    }

    async function run(profile, command, { ev, input = '' } = {}) {
        if (noRewards(ev?.platform)) return { reply: YT_POINTS_REPLY, detail: 'the inventory is Twitch and Kick only' };
        if (!(await estore.available())) return { reply: null, detail: 'the inventory starts after the next CertiFried update' };
        const pid = profile.id;
        const args = String(input || '').trim().split(/\s+/).filter(Boolean);
        if (command === 'inventory') {
            const row = await me(pid, ev);
            if (!row) return { reply: null, detail: 'no viewer for this event' };
            const list = await estore.inventory(pid, person(row));
            const who = ev.user.name || ev.user.login;
            return { reply: list.length ? `${who} has: ${list.slice(0, 12).map((i) => `${i.name} x${i.qty}`).join(', ')}${list.length > 12 ? ', …' : ''}. Use one with !use <item>.` : `${who}, your inventory is empty.` };
        }
        if (command === 'use') return args.length ? useItem(profile, ev, args.join(' ')) : { reply: 'Use it like this: !use <item>. Type !inventory to see what you have.' };
        if (command === 'trade') return trade(profile, ev, args);
        return { reply: null, detail: `unknown command ${command}` };
    }

    async function refill() {
        const n = await estore.restockDue().catch(() => 0);
        if (n) log('info', 'store items refilled', { items: n });
        return n;
    }

    return { deliver, run, refill, useItem, _state: { offers } };
}

export default { createInventory, INVENTORY_COMMANDS, INVENTORY_COMMAND_KEYS };
