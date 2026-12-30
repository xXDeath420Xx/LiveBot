/*
 * Platforms whose go-live alerts are paused, because the bot has no allowed way to see who is live there.
 *
 * Rumble, since 27 November 2026: rumble.com answers our server with a bot check, its other web hosts close every
 * connection, and its live API only answers with a key every streamer would have to hand over. The bot does not go
 * around bot checks and does not ask streamers for keys, so there is nothing left to ask. No streamer can be added for
 * a paused platform and none is checked. Rows that exist keep their settings, and the server that has one is told on
 * its Streaming page (streaming.ejs).
 *
 * A platform comes back by giving it a module again (utils/platforms/), adding it to platformModules in
 * core/stream-manager.js and to the forms and commands that list platforms, and taking it off this list.
 */
const PAUSED = new Map([
    ['rumble', { name: 'Rumble', since: '27 November 2026' }],
]);

export const PAUSED_PLATFORMS = Object.freeze([...PAUSED.keys()]);

/** Why this platform's alerts are paused, in words for people. null when they are not. */
export function pausedPlatformText(platform) {
    const p = PAUSED.get(String(platform ?? '').trim().toLowerCase());
    return p ? `${p.name} alerts have been paused since ${p.since}: ${p.name} no longer lets bots see who is live.` : null;
}
