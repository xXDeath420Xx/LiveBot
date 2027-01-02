/*
 * Where each loop over the bot clients runs once custom bots live in worker processes (reliability phase 3).
 *
 * With CF_BOT_WORKERS > 0 a moved bot's gateway session is in a cf-bots worker. The bot process keeps a REST-only client
 * for it (core/bot-bridge/consumer.js mode 'remote', botManager.remoteClients, with full member lists), and the worker
 * keeps REST-only clients for the main bot and the other workers' bots. So every loop that used to walk
 * botManager.clients has to decide which process acts for a moved bot:
 *
 *   bridge   runs once, in the bot process; moved bots are reached through their REST clients there
 *            (botManager.allClientEntries / allClientValues / getClient / getClientForGuild). Posting, editing,
 *            roles, member fetches and API polling all work over REST, and polling once avoids double posts.
 *   worker   runs in the process that holds the bot's session: the bot process for the main bot and every bot not
 *            moved, the worker for its own. Needed for voice and music, for the managers initializeManagers()
 *            attaches to a gateway client (polls, giveaways, reminders, stat displays, game patches), and for
 *            in-memory engines fed by the bot's own gateway events (Cat Bot, word games). Restart recovery uses
 *            core/bot-workers.js processOwnsBot / ownedGuildPredicate so two processes never touch one guild's state.
 *   local    only this process's own sessions, by design (supervisor, cache invalidation of local managers).
 *
 * tests/bot-loop-routing.test.js scans jobs/, core/ and utils/ for loops over the bot manager's clients and fails when
 * a file is not listed here, so a new loop gets a decision before it ships.
 */
import { privateValue } from './private-values.js';
export const LOOP_ROUTING = {
    // ---------------------------------------------------------------- jobs/
    'jobs/announcement-scheduler.js': ['bridge', 'the default manager posts every due row through getClientForGuild; a worker builds managers on demand for /manage announce'],
    'core/orientation-manager.js': ['bridge', 'reads only the ids of our bots (allClientValues) to know a guide as ours; the post itself is made by the client that joined or owns the guild'],
    'jobs/auto-meme-scheduler.js': ['bridge', 'a manager per bot, moved bots added per tick from allClientEntries'],
    'jobs/backup-scheduler.js': ['bridge', 'automatic snapshots of every guild of every bot (REST client snapshot has channels, roles, overwrites)'],
    'jobs/birthday-scheduler.js': ['bridge', 'birthday posts + roles for every bot through allClientEntries'],
    'jobs/community-support-rotation.js': ['bridge', 'guild lookup over every bot'],
    'jobs/fortnite-feed-checker.js': ['bridge', 'feed poll once; guild lookup over every bot'],
    'jobs/free-games-scheduler.js': ['bridge', 'one fetch; notifications pick the guild bot with getClient (core/free-games-manager.js)'],
    'jobs/game-patch-scheduler.js': ['worker', 'per-client gamePatchWatcherManager'],
    'jobs/giveaway-scheduler.js': ['worker', 'per-client giveawayManager; the default branch skips a REST main client'],
    'jobs/grow-reminder-scheduler.js': ['bridge', 'one tick over every bot (bots loaded later included)'],
    'jobs/join-request-sync.js': ['bridge', 'apply-to-join guilds of every bot'],
    'jobs/leveling-monthly-reset.js': ['bridge', 'guild lookup over every bot; role removal over REST'],
    'jobs/poll-scheduler.js': ['worker', 'per-client pollsManager; the default branch skips a REST main client'],
    'jobs/qotd-scheduler.js': ['bridge', 'the guild bot via getClient'],
    'jobs/reminder-scheduler.js': ['worker', 'per-client reminderManager timers'],
    'jobs/server-stats-scheduler.js': ['bridge', 'one count a day for the servers of every bot (members over REST for the moved ones)'],
    'jobs/social-feed-scheduler.js': ['bridge', 'X/Bluesky/YouTube/Reddit/RSS polled once, posted by every bot through pollsGuild'],
    'jobs/stat-display-scheduler.js': ['worker', 'per-client statDisplayManager'],
    'jobs/steam-watch-scheduler.js': ['bridge', 'the default manager posts through getClient (core/steam-watcher-manager.js)'],
    'jobs/stream-check-scheduler.js': ['bridge', 'live posts and live roles: every bot, its own guilds, once'],
    'jobs/streamer-departure-sweeper.js': ['bridge', 'present guilds of EVERY bot, or moved guilds would read as gone'],
    'jobs/temp-access-reaper.js': ['bridge', 'guild lookup over every bot'],
    'jobs/throne-scheduler.js': ['bridge', 'guild lookup over every bot'],
    'jobs/tiktok-video-checker.js': ['bridge', 'one adaptive poller; guild lookup over every bot'],
    'jobs/twitch-schedule-scheduler.js': ['bridge', 'a manager per bot, moved bots added per tick; a worker builds one on demand for the command'],
    'jobs/voice-camp-reconciler.js': ['worker', 'each process reconciles the camps of the bots it runs (core/voice-camp-manager.js)'],
    // ---------------------------------------------------------------- core/
    'core/achievement-hooks.js': ['local', 'the default client of this process'],
    'core/anti-nuke-manager.js': ['local', 'invalidates this process\'s managers; core/cache-bus.js reaches the others'],
    'core/auto-response-manager.js': ['local', 'invalidates this process\'s managers; core/cache-bus.js reaches the others'],
    'core/bluesky-feed.js': ['bridge', 'feed client and channel lookup over every bot'],
    'core/bot-supervisor.js': ['local', 're-logins only the sessions of this process'],
    'core/buymeacoffee-manager.js': ['bridge', 'channel lookup over every bot'],
    'core/catbot/spawn-manager.js': ['worker', 'spawn timers + message hook for the guilds this process owns'],
    'core/critters/jobs.js': ['bridge', 'guild lookup over every bot'],
    'core/fourtwenty-panel.js': ['bridge', 'the client that posted a panel, wherever it runs'],
    'core/stream-bot/community/lineup-panel.js': ['bridge', 'the bot that posted a line-up panel edits it, wherever its session runs'],
    'core/message-revisions.js': ['bridge', 'a lookup only: is the author one of our bots, whichever process holds it'],
    'core/departed-message-purge.js': ['bridge', 'present guilds of EVERY bot, or a server we are still in would read as departed and be purged'],
    'core/free-games-manager.js': ['bridge', 'the guild bot via getClient'],
    'core/global-ban-manager.js': ['bridge', 'fleet ids = every bot of ours'],
    'core/guild-presence-logic.js': ['bridge', '"served by another bot" counts every bot'],
    'core/guild-presence.js': ['bridge', 'present guilds of EVERY bot, or moved guilds would be marked left'],
    'core/guild-shortcuts.js': ['worker', 'deploys for this process\'s bots; custom-bot guilds from every bot; the main bot part in the bot process'],
    'core/server-transfer-manager.js': ['bridge', 'default-client fallback only'],
    'core/steam-watcher-manager.js': ['bridge', 'the guild bot via getClient'],
    'core/stream-manager.js': ['bridge', 'EventSub live checks, rescans and our-bot ids over every bot'],
    'core/throne-manager.js': ['bridge', 'channel lookup over every bot'],
    'core/twitter-feed.js': ['bridge', 'feed client lookup over every bot'],
    'core/youtube-feed.js': ['bridge', 'feed client lookup over every bot'],
    // ---------------------------------------------------------------- utils/
    'utils/owner-install-notifier.js': ['bridge', 'member overlap and owner guilds over every bot'],
    'utils/owner-protection.js': ['bridge', 'leave the guild with whichever bot is in it'],
    'utils/streamer-cross-pollinate.js': ['bridge', 'member/guild lookup over every bot (moved guilds keep full member lists in the bot process)'],
};

/** Gateway-bound state that is not a loop over clients but follows the same rule (worker = the session's process). */
export const SESSION_BOUND = {
    'index.js initMusicSystem': 'discord-player + extractors + DJ + panels + queue restore; a worker hosts its own on one of its clients',
    'core/music-queue-persistence.js': 'restores only queues of guilds this process owns (ownedGuildPredicate)',
    'core/voice-camp-manager.js': 'joins/rejoins camp only with a client whose session is here (getLocalClientForGuild)',
    'core/voice-recorder.js': 'recovers only recordings of guilds this process owns',
    'core/voice-transcription-manager.js': 'picks up only interrupted sessions of guilds this process owns',
    'core/spotify-connect-manager.js': 'go-librespot sessions are driven by the bot process only; a worker plays Spotify tracks through the matched source',
    'core/word-game-manager.js': 'a worker rehydrates active games; their messages arrive only in the session\'s process',
    'core/open-games.js': 'ends running games (blackjack, trivia, ...) whose time is up, only of guilds this process owns (ownedGuildPredicate)',
    'events/ready.js timers (autoArchiveJournals, scheduledGrowTips, serverStats, weeklyPolls)': 'per client, in the session\'s process',
};

export function routeOf(file) {
    const r = LOOP_ROUTING[file];
    return r ? { where: r[0], why: r[1] } : null;
}

/**
 * The production rollout (reliability phase 3), least-used bots first, the owner's busiest bots last. Each step is
 * .env CF_BOT_WORKERS=2 plus CF_BOT_WORKER_BOTS (the bots moved so far; "all" at the end) and a promote, then 30 min of
 * Loki + /api/health. Usage measured 2026-11-21 (command_usage 14 d, music_play_log 30 d).
 */
const moved = privateValue('botRollout', { first: [], second: [], last: [] });   // which bots: config/private/values.js
export const ROLLOUT = [
    { step: 1, worker: 0, bots: moved.first, note: 'three bots with 0 commands; live at prod-20261121-160223' },
    { step: 2, worker: 1, bots: moved.second, note: 'three more with 0 commands; live at prod-20261121-165341 (after the worker id fix)' },
    { step: 3, worker: 'both', allExcept: moved.last, note: 'every bot with no commands in 14 days (all but the five of step 4); live at prod-20261121-172514' },
    { step: 4, worker: 'both', all: true, note: 'the five busiest last; live at prod-20261121-175921 (all 43 custom bots in cf-bots)' },
];
