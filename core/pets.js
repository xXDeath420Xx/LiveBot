/*
 * Pets of /economy pet (user_pets).
 *
 * A pet gets hungry, bored and tired by itself. Its row holds how it was when somebody last looked after it, and since when (last_fed,
 * last_played, last_slept); now() works out how it is. Nothing else lowers the values: a job used to do it as well, every six hours, so
 * pets went hungry twice as fast, and feeding did not start the clock again, so a fed pet could be more tired than before.
 *
 * Looking after a pet gives it points (xp). At level × 100 it is a level higher and the points start again.
 */
import db from '../utils/db.js';

/** Points per hour. Hunger goes up, the other two go down. */
export const PER_HOUR = Object.freeze({ hunger: 5, happiness: 3, energy: 4 });
const within = (n) => Math.min(100, Math.max(0, Math.round(n)));

/** How a pet is at this moment. */
export function petNow(pet, at = Date.now()) {
    const hours = (time) => (time ? Math.max(0, at - new Date(time).getTime()) / 3600_000 : 0);
    return {
        hunger: within(pet.hunger + Math.floor(hours(pet.last_fed) * PER_HOUR.hunger)),
        happiness: within(pet.happiness - Math.floor(hours(pet.last_played) * PER_HOUR.happiness)),
        energy: within(pet.energy - Math.floor(hours(pet.last_slept) * PER_HOUR.energy)),
    };
}

/** Points on top of what a pet has: { level, xp, grew } */
export function grow({ level, xp }, points) {
    let l = Math.max(1, Number(level) || 1), x = (Number(xp) || 0) + points;
    const from = l;
    while (x >= l * 100) { x -= l * 100; l++; }
    return { level: l, xp: x, grew: l - from };
}

export async function getPet(guildId, userId, conn = db, lock = false) {
    const [[pet]] = await conn.execute(`SELECT * FROM user_pets WHERE user_id = ? AND guild_id = ?${lock ? ' FOR UPDATE' : ''}`, [userId, guildId]);
    return pet || null;
}

/** A new pet, or null when this member has one here already. */
export async function adopt(guildId, userId, { name, type }) {
    const now = new Date();
    const [r] = await db.execute(
        'INSERT IGNORE INTO user_pets (user_id, guild_id, pet_name, pet_type, last_fed, last_played, last_slept) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [userId, guildId, name, type, now, now, now]);
    return r.affectedRows ? getPet(guildId, userId) : null;
}

/**
 * Look after a pet. `act` sees how it is now and answers what it becomes, { hunger?, happiness?, energy?, xp }, or { refuse } with the
 * sentence for the member. All three clocks start again, because all three values are written as they are now.
 * @returns {Promise<{ pet, refuse?, hunger, happiness, energy, level, grew } | null>} null: no pet
 */
export async function care(guildId, userId, act) {
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const pet = await getPet(guildId, userId, conn, true);
        const is = pet && petNow(pet);
        const will = pet && act(is, pet);
        if (!pet || will.refuse) {
            await conn.rollback();
            return pet ? { pet, ...will } : null;
        }
        const next = Object.fromEntries(['hunger', 'happiness', 'energy'].map((k) => [k, within(will[k] ?? is[k])]));
        const { level, xp, grew } = grow(pet, will.xp);
        const now = new Date();
        await conn.execute(
            'UPDATE user_pets SET hunger = ?, happiness = ?, energy = ?, level = ?, xp = ?, last_fed = ?, last_played = ?, last_slept = ? WHERE id = ?',
            [next.hunger, next.happiness, next.energy, level, xp, now, now, now, pet.id]);
        await conn.commit();
        return { pet, ...next, level, xp, grew };
    } catch (error) {
        await conn.rollback();
        throw error;
    } finally {
        conn.release();
    }
}

export async function rename(guildId, userId, name) {
    const [r] = await db.execute('UPDATE user_pets SET pet_name = ? WHERE user_id = ? AND guild_id = ?', [name, userId, guildId]);
    return r.affectedRows > 0;
}

/** Let a pet go. Returns the pet there was, or null. */
export async function release(guildId, userId) {
    const pet = await getPet(guildId, userId);
    if (pet) await db.execute('DELETE FROM user_pets WHERE id = ?', [pet.id]);
    return pet;
}

export default { petNow, grow, getPet, adopt, care, rename, release };
