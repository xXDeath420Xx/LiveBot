/*
 * Word games and the channels they live in: /wordgame <game> setup, disable and finish, and the list on the Word Games page
 * (core/page-lists/word-games.js). One place for both.
 *
 * It has to run in the process that gets the server's messages: the running games are kept there (core/word-game-manager.js).
 */
import { EmbedBuilder } from 'discord.js';
import { initState as lastLetterInit } from './games/last-letter.js';
import { initState as storyInit, storyParts } from './games/one-word-story.js';
import { initState as coordleInit } from './games/coordle.js';
import { boardEmbed as coordleBoardEmbed } from './games/coordle-runtime.js';
import { boardMessagePayload as wordseekPayload, freshGridState as wordseekFresh } from './games/wordseek-runtime.js';
import * as wordBank from './word-bank.js';
import { createSession, endSession, getSessionByChannel, bindChannel, unbindChannel, saveState } from './word-game-manager.js';
import { announceResult, resultEmbed } from './word-game-results.js';

/** Posts a game's board in its channel and remembers the message. A board that could not be posted is made on the first move. */
const boardPoster = (payloadFor) => async (channel, session) => {
  try {
    const sent = await channel.send(payloadFor(session.state));
    session.state.boardMessageId = sent.id;
    await saveState(session);
  } catch { /* made on the first move */ }
};

export const WORD_GAMES = Object.freeze({
  last_letter: {
    type: 'last_letter', label: 'Last Letter', emoji: '🔤',
    init: () => lastLetterInit(),
    startBlurb: 'Post a word — each next word must begin with the previous word’s last letter. No repeats, real words only.',
    endLine: (s) => `🏁 Last Letter ended after **${s.state.count}** words.`,
  },
  one_word_story: {
    type: 'one_word_story', label: 'One Word Story', emoji: '📖',
    init: () => storyInit(),
    startBlurb: 'Add **one word** at a time to build a story together — you can’t go twice in a row.\n• End a sentence with punctuation: `Demon.` or a lone `.` `!` `?` (new sentence starts on its own line)\n• Post `---` for a new paragraph\n• **Delete your word** to take it back, then post a new one',
    endLine: (s) => `🏁 Story ended with **${s.state.words.length}** words.`,
  },
  coordle: {
    type: 'coordle', label: 'Coordle', emoji: '🟩',
    init: () => coordleInit(wordBank.randomAnswer(5) || 'crane'),
    afterStart: boardPoster((state) => ({ embeds: [coordleBoardEmbed(state)] })),
    startBlurb: 'Guess the secret **5-letter word** together — type 5-letter words. 6 shared guesses.',
    endLine: (s) => `🏳️ Coordle ended — the word was **${s.state.answer.toUpperCase()}**.`,
  },
  wordseek: {
    type: 'wordseek', label: 'WordSeek', emoji: '🔡',
    init: () => wordseekFresh(),
    // The grid in the message itself (wide and readable), the rest in an embed.
    afterStart: boardPoster(wordseekPayload),
    startBlurb: 'Find the hidden words in the grid — type any word you spot. Longer words score more.',
    endLine: (s) => `🏳️ WordSeek ended — the words were: **${s.state.words.map(w => w.toUpperCase()).join(', ')}**.`,
  },
});

/** The whole story as embeds: a long one is cut between words. */
export function storyEmbeds(session, title, color, empty = '*(no words were added)*') {
  const parts = storyParts(session.state);
  return (parts.length ? parts : [empty]).map((text, i) => new EmbedBuilder().setColor(color).setDescription(text).setTitle(i ? `${title} (${i + 1})` : title));
}

/** "Announce results in" (Word Games page) for a game that somebody stopped. A long story goes in several messages. */
export function announceEnded(client, session, sourceChannelId) {
  const [story = null, ...rest] = session.gameType === 'one_word_story' ? storyParts(session.state) : [];
  return announceResult({
    client, guildId: session.guildId, sourceChannelId,
    embed: resultEmbed(session.gameType, session.state, { outcome: 'ended', story, channelId: session.channelId }),
    more: rest.map((text) => new EmbedBuilder().setColor(0x57F287).setDescription(text)),
  });
}

/** Give a game a channel of its own. @returns {Promise<{ ok: true, game: object } | { ok: false, error: string }>} */
export async function openWordChannel({ guildId, channel, type, by }) {
  const game = Object.hasOwn(WORD_GAMES, type) ? WORD_GAMES[type] : null;
  if (!game) return { ok: false, error: 'Unknown game.' };
  if (getSessionByChannel(channel.id)) return { ok: false, error: `A word game is already active in ${channel}.` };
  let state;
  try { state = game.init(); } catch { return { ok: false, error: 'The word list isn’t loaded yet — try again in a moment.' }; }
  await bindChannel({ guildId, channelId: channel.id, gameType: game.type, createdBy: by });
  const session = await createSession({ guildId, channelId: channel.id, gameType: game.type, mode: 'persistent', hostUserId: by, state });
  if (game.afterStart) await game.afterStart(channel, session);
  return { ok: true, game };
}

/** Take a game's channel away from it. @returns {Promise<object|null>} the game that was running there, as it stood */
export async function closeWordChannel(guildId, channelId) {
  const running = getSessionByChannel(channelId);
  await unbindChannel(guildId, channelId);
  return running;
}

/** A story channel starts over: the story so far is finished, an empty one begins. @returns {Promise<object>} the finished one */
export async function restartStory(session) {
  await endSession(session, 'ended');
  await createSession({ guildId: session.guildId, channelId: session.channelId, gameType: session.gameType, mode: 'persistent', hostUserId: session.hostUserId, state: WORD_GAMES.one_word_story.init() });
  return session;
}
