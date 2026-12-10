/**
 * Smoke games on the Kick and Twitch channel pages (Tokes, Daily spark, Smoke sessions, Strains, Trivia), saved in
 * tokes_channels.features_enabled as tokes / spark / sessions / strains / trivia. Every one is OFF until the channel
 * switches it on: a game is on only when its switch is saved as true (the same rule both pages use to draw the
 * switch, feats[key] === true). The help command (!tokes / !help / !commands) is on only while some game is on.
 *
 * Leaderboards (!fireboard, !embers) belong to Tokes; !strain, !lineage and !elevated to Strains.
 */
export const GAME_FEATURE_BY_COMMAND = Object.freeze({
    lit: 'tokes', fireboard: 'tokes', embers: 'tokes',
    spark: 'spark',
    sesh: 'sessions', hit: 'sessions', pass: 'sessions', doused: 'sessions',
    strain: 'strains', lineage: 'strains', elevated: 'strains',
    trivia: 'trivia', answer: 'trivia'
});

export const SMOKE_GAMES = Object.freeze(['tokes', 'spark', 'sessions', 'strains', 'trivia']);

/** The help command's key: it lists the games, so it answers only while at least one of them is on. */
export const HELP_KEY = 'tokes';

/** @returns {boolean} true only for an explicit true (absent, false, "true", 1 are all off) */
export function isGameOn(feats, game) {
    return !!feats && typeof feats === 'object' && feats[game] === true;
}

/**
 * @param {object|null} feats       the channel's parsed features_enabled
 * @param {string}      commandKey  the built-in command's key (aliases are already resolved to it)
 * @returns {boolean} true when the command belongs to a game the channel has not switched on
 */
export function isGameSwitchedOff(feats, commandKey) {
    if (commandKey === HELP_KEY) return !SMOKE_GAMES.some((g) => isGameOn(feats, g));
    const game = Object.hasOwn(GAME_FEATURE_BY_COMMAND, commandKey) ? GAME_FEATURE_BY_COMMAND[commandKey] : null;
    return !!game && !isGameOn(feats, game);
}
