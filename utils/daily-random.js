/*
 * The same answer all day and another one tomorrow (29 December 2026): fortunes, lucky numbers and horoscopes.
 *
 *   const rng = randomFor(userId, periodKey('daily'));     a generator in [0, 1) that depends on these texts and nothing else
 *
 * A member id must stay a text here: as a number it has more digits than JavaScript can hold, and the date that was added to it got lost.
 */
import crypto from 'node:crypto';
import { seededRng } from '../core/critters/rules/rng.js';

export function randomFor(...parts) {
    return seededRng(crypto.createHash('sha256').update(parts.join('|')).digest().readUInt32LE(0));
}

/** Today, this week (named after its Monday) or this month, in UTC. */
export function periodKey(period = 'daily', now = new Date()) {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    if (period === 'monthly') return day.toISOString().slice(0, 7);
    if (period === 'weekly') day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
    return `${period === 'weekly' ? 'week ' : ''}${day.toISOString().slice(0, 10)}`;
}

export default { randomFor, periodKey };
