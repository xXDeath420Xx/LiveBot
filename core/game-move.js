import { hasSomethingToCheck, isStillThere } from './something-to-check.js';

/*
 * When a message is a move in a game that reads what people type: counting, the word games, Cat Bot, the critters'
 * "owo hunt", the RPG and the music quiz.
 *
 * events/messageCreate.js stops at a message a game took, so nothing that follows looks at it: known scam pictures,
 * phishing, filtered words, spam. That is fine for a number or a word, and was a way past the checks for a number with a
 * picture next to it. A move is words only. Everything else goes through the checks first and is offered to the games
 * afterwards, when nothing removed it.
 */

/** Words only: no picture or file, no embed, no forwarded message, no link. */
export const isPlainMove = (message) => !hasSomethingToCheck(message);

/**
 * Offer a message that came through the checks to the games.
 * @param {Array<{ wants: (message) => any, play: (message) => Promise<boolean> }>} games `wants` is a cheap question (is
 *   there such a game in this channel), so that Discord is asked only where a game would look at the message
 * @returns {Promise<boolean>} true when a game took it
 */
export async function playAfterChecks(message, games) {
    const interested = [];
    for (const game of games) if (await game.wants(message)) interested.push(game);
    if (!interested.length || !(await isStillThere(message))) return false;
    for (const game of interested) if (await game.play(message)) return true;
    return false;
}
