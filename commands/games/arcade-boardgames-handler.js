/*
 * /arcade fourinarow | tictactoe | memory | gofish (2026-12-28): the option groups and the routing into
 * core/board-games/manager.js, which plays the games. Kept here so commands/games/arcade.js stays a list.
 */
import { handlePlay, handleStats, handleLeaderboard } from '../../core/board-games/manager.js';

export const BOARD_GAMES = Object.freeze({
    fourinarow: 'Four in a Row: drop pieces and line up four, against a member or the bot',
    tictactoe: 'Tic-tac-toe against a member or the bot',
    memory: 'Memory: flip cards to find matching pairs, solo, against a member or the bot',
    gofish: 'Go Fish: ask for cards and collect books of four, against a member or the bot',
});

const DIFFICULTY = [
    { name: 'Easy', value: 'easy' },
    { name: 'Normal', value: 'normal' },
    { name: 'Hard', value: 'hard' },
];

/** The subcommand group for one game: play, stats, leaderboard. */
export function boardGameGroup(group, game) {
    return group
        .setName(game)
        .setDescription(BOARD_GAMES[game])
        .addSubcommand((sub) => {
            sub.setName('play')
                .setDescription(game === 'memory'
                    ? 'Challenge a member, play the bot (no opponent), or play solo'
                    : 'Challenge a member, or leave out the opponent to play the bot')
                .addUserOption((opt) => opt.setName('opponent').setDescription('Member to challenge (leave out to play the bot)'))
                .addStringOption((opt) => opt.setName('difficulty').setDescription('How well the bot plays (games against the bot only)')
                    .addChoices(...DIFFICULTY));
            if (game === 'memory') {
                sub.addBooleanOption((opt) => opt.setName('solo').setDescription('Play on your own for your best score'))
                    .addStringOption((opt) => opt.setName('size').setDescription('Board size (default 4 × 4)')
                        .addChoices({ name: '4 × 4 (8 pairs)', value: 'small' }, { name: '4 × 5 (10 pairs)', value: 'large' }));
            }
            return sub;
        })
        .addSubcommand((sub) => sub.setName('stats').setDescription('A member\'s record (yours if you leave out the user)')
            .addUserOption((opt) => opt.setName('user').setDescription('Member to look up')))
        .addSubcommand((sub) => sub.setName('leaderboard').setDescription('Most wins against members in this server'));
}

export async function handle(interaction, game, subcommand) {
    switch (subcommand) {
        case 'play': return handlePlay(interaction, game);
        case 'stats': return handleStats(interaction, game);
        case 'leaderboard': return handleLeaderboard(interaction, game);
        default: return null;
    }
}
