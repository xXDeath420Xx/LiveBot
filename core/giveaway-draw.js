/**
 * Drawing a giveaway's winners, for the timed end, "End now" and every reroll (core/giveaway-manager.js endGiveaway).
 *
 * An entry is a party popper reaction on the giveaway's post. Everybody who reacted has the same chance: Discord hands reactions out
 * 100 at a time, so all pages are read. Nobody wins who is no longer in the server, and a reroll leaves out everybody who has won
 * this giveaway before.
 */
import { randomInt } from 'node:crypto';
import { ReactionType } from 'discord.js';

const PAGE = 100;

/** What to tell somebody whose reroll drew nobody (endGiveaway's `problem`). */
export const DRAW_PROBLEMS = Object.freeze({
    noEntries: 'Nobody has entered this giveaway.',
    nobodyLeft: 'There is nobody else to draw: everybody who entered has won already or is no longer in the server.',
    unavailable: 'The giveaway post could not be read, so nobody was drawn. If it still exists, try again in a moment.',
    drawnAlready: 'Somebody else has drawn the winners just now. Look at the giveaway again before you draw once more.',
});

function idList(json) {
    try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
}

/** Everybody who has won this giveaway so far (a giveaways row). */
export function earlierWinners(giveaway) {
    return [...new Set([...idList(giveaway.earlier_winners), ...idList(giveaway.winners)])];
}

/** The ids of everybody who gave this reaction, bots left out. */
async function entrantIds(reaction) {
    const ids = new Set();
    const types = reaction.countDetails?.burst > 0 ? [ReactionType.Normal, ReactionType.Super] : [ReactionType.Normal];
    for (const type of types) {
        let after = '0';
        for (;;) {
            const page = await reaction.users.fetch({ type, limit: PAGE, after });
            for (const user of page.values()) {
                if (!user.bot) ids.add(user.id);
                if (BigInt(user.id) > BigInt(after)) after = user.id;
            }
            if (page.size < PAGE) break;
        }
    }
    return [...ids];
}

/**
 * Members are looked up as they are drawn, so a giveaway with thousands of entries asks Discord no more than a small one.
 * @param {import('discord.js').Guild} guild
 * @param {import('discord.js').MessageReaction|null|undefined} reaction
 * @param {number} count
 * @param {string[]} [exclude]  user ids that cannot win
 * @returns {Promise<{ winners: import('discord.js').User[], entries: number }>}
 */
export async function drawWinners(guild, reaction, count, exclude = []) {
    const entrants = reaction ? await entrantIds(reaction) : [];
    const out = new Set(exclude);
    const left = entrants.filter((id) => !out.has(id));
    const winners = [];
    while (winners.length < count && left.length) {
        const [id] = left.splice(randomInt(left.length), 1);
        const member = await guild.members.fetch(id).catch((err) => {
            if (err?.code === 10007 || err?.code === 10013) return null;   // Unknown Member / Unknown User: not in the server
            throw err;
        });
        if (member) winners.push(member.user);
    }
    return { winners, entries: entrants.length };
}
