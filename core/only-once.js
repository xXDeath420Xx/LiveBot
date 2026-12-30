/**
 * A double click, or two moderators on the same card in the same moment: the second press hears that it is being done, and nothing
 * happens twice.
 *
 *   await onlyOnce(`ticket:${guildId}:${userId}`, () => openTheTicket(), () => interaction.reply('It is being opened.'))
 *
 *   await inTurn(`cat:${guildId}:${userId}`, () => lookThenPay())
 *                                   the other way round: nobody is turned away, everybody is handled one after the other and sees what
 *                                   the one before has done (a cooldown, an empty purse, a bag with something new in it)
 *
 * All presses of one server reach the same process, so memory is enough for what belongs to one server. What a person takes along from
 * server to server (fishing), and what a restart or the dashboard could touch as well, is decided by its row instead: a lock, or an UPDATE
 * that names the state it was read in.
 */
import { MutexManager } from '../utils/mutex.js';

const running = new Set();
const turns = new MutexManager({ name: 'Turns' });
export const inTurn = (key, work) => turns.runExclusive(key, work);

export async function onlyOnce(key, work, busy = null) {
    if (running.has(key)) return busy?.();
    running.add(key);
    try { return await work(); } finally { running.delete(key); }
}

export default onlyOnce;
