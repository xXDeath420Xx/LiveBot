/**
 * Player-facing text for Cards Against Humanity: the error codes the engine, the dashboard routes, the socket handler
 * and the deck importer return (`{ ok: false, reason }`), and the setting values shown in embeds (czar mode, timeout
 * policy, visibility, game state, why a game ended). Used by the Discord command, buttons, select menu and modals,
 * the dashboard routes and the socket handler, so a code never reaches a player raw.
 *
 * Pure: no Discord, no DB. Tested in tests/cah-text.test.js.
 */

/** Where a server admin changes the CAH rules: the server's settings page on the dashboard (dashboard/routes/cah.js). */
function settingsPage(ctx) {
    return /^\d{17,20}$/.test(String(ctx.guildId || ''))
        ? `the server's Cards Against Humanity settings on the dashboard (https://certifriedmultitool.com/manage/${ctx.guildId}/cah-config)`
        : "the server's Cards Against Humanity settings on the dashboard";
}

function packList(names) {
    const list = (Array.isArray(names) ? names : []).filter(Boolean);
    if (list.length === 0) return { text: 'One of the chosen packs', many: false };
    if (list.length === 1) return { text: list[0], many: false };
    if (list.length <= 5) return { text: `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`, many: true };
    return { text: `${list.slice(0, 5).join(', ')} and ${list.length - 5} more`, many: true };
}

function plural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }

/**
 * Codes -> text. A function gets (ctx, web) where ctx is the failed result itself (extra fields like nsfwDeckNames,
 * neededMore, maxBlankCards, retryAfter) and web is true when the text is for the website instead of Discord.
 */
const ERRORS = {
    // createGame (core/cah-manager.js)
    nsfw_deck_requires_opt_in: (ctx, web) => {
        const p = packList(ctx.nsfwDeckNames);
        const is = p.many ? 'are' : 'is';
        if (web) {
            return `${p.text} ${is} marked NSFW. Tick "Allow NSFW packs" under Advanced settings, or untick ${p.many ? 'those packs' : 'that pack'}. `
                + `If the game is posted to a Discord server, that server must also allow NSFW packs (a server admin turns this on in ${settingsPage(ctx)}).`;
        }
        return `${p.text} ${is} marked NSFW, so the game's NSFW option has to be on to use ${p.many ? 'them' : 'it'}: start again with \`/cah start nsfw:True\`. `
            + `This server must also allow NSFW packs. A server admin can turn that on with \`/cah config set nsfw_allowed:True\`, or with "Allow NSFW packs" in ${settingsPage(ctx)}. `
            + 'To play without NSFW cards, host the game from certifriedmultitool.com/cah and pick packs that are not marked NSFW.';
    },
    nsfw_not_allowed_in_guild: (ctx, web) => `${web ? 'That' : 'This'} server does not allow NSFW packs. `
        + `A server admin can turn on "Allow NSFW packs" in ${settingsPage(ctx)}, or use \`/cah config set nsfw_allowed:True\`. `
        + `Otherwise start the game with NSFW ${web ? 'packs not allowed' : 'off'}.`,
    blanks_not_allowed_in_guild: (ctx, web) => `${web ? 'That' : 'This'} server does not allow blank (write-your-own) cards. Set blank cards to 0, `
        + `or a server admin can allow them in ${settingsPage(ctx)} or with \`/cah config set blank_cards_allowed:True\`.`,
    too_many_blanks: (ctx, web) => (Number.isInteger(ctx.maxBlankCards)
        ? `${web ? 'That' : 'This'} server allows at most ${plural(ctx.maxBlankCards, 'blank card', 'blank cards')} per game. Lower the number.`
        : `${web ? 'That' : 'This'} server allows fewer blank cards per game. Lower the number.`),
    deck_not_allowed: (ctx) => {
        const p = packList(ctx.deckNames);
        return `${p.text} ${p.many ? 'are' : 'is'} someone else's private deck. Ask its owner for the share code and add it with that, or pick other packs.`;
    },
    channel_has_game: () => 'There is already a Cards Against Humanity game in that channel. Finish it or end it first (`/cah end`), or use another channel.',
    insert_failed: () => 'Could not save the game. Please try again in a moment.',

    // addPlayer / removePlayer
    already_joined: () => 'You are already in this game.',
    game_in_progress: () => 'This game has already started. Wait for the next lobby.',
    wrong_password: () => 'Wrong password. Ask the host for the right one.',
    not_in_game: () => 'You are not in this game.',

    // startGame
    not_in_lobby: () => 'This game has already started.',
    need_host: () => 'The host has to be in the lobby before the game can start.',
    need_3_players: (ctx) => (Number.isInteger(ctx.neededMore) && ctx.neededMore > 0
        ? `You need ${plural(ctx.neededMore, 'more player', 'more players')} to start. A game needs at least 3 seats (Rando Cardrissian bots count).`
        : 'A game needs at least 3 players to start (Rando Cardrissian bots count).'),
    load_failed: () => 'Could not load the card packs. Please try again.',
    insufficient_cards: () => 'The chosen packs do not have enough cards for this many players. Pick more or bigger packs.',
    not_host: () => 'Only the host can do that.',
    no_deck_ids: () => 'Give the deck numbers to use, separated by commas. `/cah decks list` shows them.',

    // submitCards
    not_submitting: () => 'Cards cannot be played right now. Wait for the next round.',
    czar_cannot_submit: () => 'You are the Card Czar this round, so you pick the winner instead of playing a card.',
    already_submitted: () => 'You have already played your cards this round. Waiting on the others.',
    wrong_pick_count: () => 'Pick exactly as many cards as the prompt asks for.',
    duplicate_cards: () => 'You picked the same card twice.',
    card_not_in_hand: () => 'That card is not in your hand any more. Open your hand again with View My Hand.',
    blank_needs_text: () => 'Write something on the blank card first.',
    blank_too_long: () => 'A blank card answer can be at most 200 characters.',
    custom_text_only_on_blanks: () => 'Only blank cards can have your own text.',

    // burnHand / addReaction (website)
    burn_disabled: () => 'New hands are turned off in this game.',
    already_burned: () => 'You already took a new hand this round.',
    not_enough_points: () => 'A new hand costs 1 point, and you have none yet.',
    bad_reaction: () => 'That reaction is not available.',

    // pickWinner
    not_judging: () => 'It is not time to pick a winner right now.',
    not_czar: () => 'Only the Card Czar can pick the winner.',
    judging_order_missing: () => 'This round could not be judged. The host can end the game and start a new one.',
    bad_submission: () => 'That answer is not part of this round any more.',
    winner_left: () => 'That player has left the game. Pick another answer.',
    round_error: () => 'Something went wrong finishing this round. Please try again.',

    // lookups, relay, dashboard + socket
    no_such_game: () => 'This game has ended or no longer exists.',
    unreachable: () => 'Could not reach the game right now. Please try again in a moment.',
    auth_required: () => 'Pick a name or log in to join.',
    not_authenticated: () => 'Pick a name or log in first.',
    cant_kick_self: () => 'You cannot remove yourself. Use End game instead.',
    start_threw: () => 'The game could not start because of an error. Please try again.',
    game_full: () => 'This game is full.',
    guests_cant_host_guild_games: () => 'Log in with Discord to post a game to a Discord server.',
    guild_required_for_guild_only: () => 'Pick a Discord server.',
    bot_not_in_guild: () => 'The bot is not in that server.',
    not_in_guild: () => 'You are not a member of that server.',
    invalid_channel: () => 'Pick a text channel in that server that you and the bot can both post in.',
    rate_limited: (ctx) => (Number.isFinite(ctx.retryAfter)
        ? `Too many requests. Try again in ${plural(Math.ceil(ctx.retryAfter), 'second', 'seconds')}.`
        : 'You have started several games in the last few minutes. Wait a little and try again.'),
    username_length: () => 'Pick a name between 2 and 24 characters.',
    username_chars: () => 'Names can use letters, numbers, spaces, dashes, dots and underscores only.',
    session_save_failed: () => 'Could not save your name. Try again.',

    // deck importer (core/cah-deck-importer.js)
    invalid_code: () => 'That deck code does not look right. Codes are 3 to 8 letters and numbers.',
    fetch_failed: () => 'Could not reach the deck site. Try again later.',
    empty_deck: () => 'That deck has no cards.',
    db_error: () => 'Could not save the deck. Try again.',
    seed_error: () => 'Could not set up the built-in deck. Try again.',
    worker_threw: () => 'The import failed.',
    already_running: () => 'A deck discovery is already running.',
    missing_code: () => 'Enter a deck code.',
    missing_codes: () => 'Enter at least one deck code.',
    no_valid_codes: () => 'None of those look like deck codes.',
    too_many_codes: (ctx) => `That is too many codes at once. The limit is ${Number.isInteger(ctx.limit) ? ctx.limit : 50}.`,

    // other dashboard routes
    not_found: () => 'Not found.',
    empty: () => 'Write something first.',
    admin_only: () => 'Only a CertiFried admin can do that.',
    force_end_failed: () => 'Could not end that game. Try again.',
    no_valid_fields: () => 'Nothing to change.',
};

const GENERIC = 'Something went wrong. Please try again.';

/** Friendly text for a CAH error code. `ctx` is the failed result (or any object with its extra fields). */
export function cahErrorText(reason, ctx = {}, { web = false } = {}) {
    const fn = ERRORS[reason];
    if (!fn) return GENERIC;
    return fn(ctx || {}, web);
}

/** Every code with its own text (tests check the engine's codes are all covered). */
export const KNOWN_ERROR_CODES = Object.freeze(Object.keys(ERRORS));

// ─── Setting values shown in embeds ─────────────────────────────────────────

export const CZAR_MODE_LABELS = Object.freeze({
    rotate: 'Takes turns',
    random: 'Random',
    previous_winner: 'Previous winner',
});
export const TIMEOUT_POLICY_LABELS = Object.freeze({
    skip: 'skip the player',
    auto_random: 'play a random card for them',
    strike_kick: '3 strikes and out',
});
export const VISIBILITY_LABELS = Object.freeze({
    private: 'Private',
    guild_only: 'This server',
    public: 'Public',
});
export const STATE_LABELS = Object.freeze({
    LOBBY: 'Waiting in the lobby',
    DEALING: 'Dealing cards',
    SUBMITTING: 'Players are picking cards',
    JUDGING: 'The Card Czar is judging',
    SCORING: 'Scoring the round',
    ROUND_END: 'Round over',
    GAME_END: 'Game over',
    ABANDONED: 'Cancelled',
});
export const END_REASON_LABELS = Object.freeze({
    points_reached: 'A player reached the winning score',
    round_limit: 'The round limit was reached',
    insufficient_players: 'Not enough players were left',
    out_of_black_cards: 'The prompt cards ran out',
    ended_by_host: 'Ended by the host',
    admin_force_end: 'Ended by an admin',
    watchdog_stuck: 'Ended because nobody played for a long time',
});
export const PHASE_LABELS = Object.freeze({
    submitting: 'while picking cards',
    judging: 'while judging',
    SUBMITTING: 'while picking cards',
    JUDGING: 'while judging',
});

/** "some_value" -> "Some value": the fallback so an unmapped value still never shows as a code. */
export function humanize(value) {
    const s = String(value ?? '').replace(/[_-]+/g, ' ').trim().toLowerCase();
    return s ? s[0].toUpperCase() + s.slice(1) : '';
}

const pick = (map) => (value) => map[value] ?? humanize(value);
export const czarModeLabel = pick(CZAR_MODE_LABELS);
export const timeoutPolicyLabel = pick(TIMEOUT_POLICY_LABELS);
export const visibilityLabel = pick(VISIBILITY_LABELS);
export const stateLabel = pick(STATE_LABELS);
export const endReasonLabel = pick(END_REASON_LABELS);
export const phaseLabel = pick(PHASE_LABELS);
