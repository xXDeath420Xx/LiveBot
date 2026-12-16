/*
 * When a Cross-Network live card needs editing (jobs/cross-network-scheduler.js). Pure: no Discord, no DB.
 *
 * The scheduler used to fetch and re-edit every card every 5 minutes in one burst: about 85 cards, so ~170
 * requests to one announcement channel within a minute, which Discord answered with 429s every cycle
 * (2026-12-16, #certifried-communities-live). Now each card is looked at once in 5 minutes, spread over the
 * minutes (cardSlot), and only edited when something people can see has changed (refreshDue).
 */
import { createHash } from 'node:crypto';

export const REFRESH_SLOTS = 5;                 // each card is looked at every 5th minute, staggered
export const MAX_CARD_AGE_MS = 30 * 60_000;     // refreshed at least this often, so the viewer count isn't hours old
const VIEWER_STEP = 0.10;                       // a 10% move in viewers is worth an edit...
const VIEWER_MIN_STEP = 5;                      // ...but at least 5 viewers

/** Which minute (0..slots-1) of the cycle a card belongs to: stable per person, spread evenly. */
export function cardSlot(key, slots = REFRESH_SLOTS) {
    const h = createHash('sha1').update(String(key)).digest();
    return h.readUInt32BE(0) % slots;
}

/** What a reader sees on a card, from its embed JSON: the text that matters and the viewer count. */
export function cardFacts(embed) {
    const e = typeof embed?.toJSON === 'function' ? embed.toJSON() : (embed ?? {});
    const fields = Array.isArray(e.fields) ? e.fields : [];
    const viewersField = fields.find(f => f?.name === 'Viewers');
    const viewers = viewersField ? Number(String(viewersField.value).replace(/[^\d]/g, '')) || 0 : null;
    const text = [e.author?.name, e.title, e.url, e.image?.url, e.thumbnail?.url,
        ...fields.filter(f => f?.name !== 'Viewers').map(f => `${f.name}=${f.value}`)].join('\u0001');
    return { text, viewers };
}

/**
 * Should this card be edited now? `last` is what we last put on it ({ text, viewers, at }) or undefined when we don't
 * know (first look after a restart). True when the visible text changed, the viewer count moved enough, or it is old.
 */
export function refreshDue(last, next, now = Date.now()) {
    if (!last) return true;
    if (now - last.at >= MAX_CARD_AGE_MS) return true;
    if (last.text !== next.text) return true;
    if ((last.viewers === null) !== (next.viewers === null)) return true;
    if (last.viewers === null) return false;
    const step = Math.max(VIEWER_MIN_STEP, Math.round(last.viewers * VIEWER_STEP));
    return Math.abs(next.viewers - last.viewers) >= step;
}

/** Discord's "Unknown Message": the card was deleted by hand, so its tracking row can go. */
export const isUnknownMessage = (err) => err?.code === 10008;
