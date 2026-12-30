/*
 * What the stream bot can do, on its start page (/stream/bot, views/stream-bot/_parts.ejs): the parts most streamers begin with, each
 * with one sentence, and every other page behind "More" (SBOT-16). Exact counts of 2026-12-29 showed that most parts have never been
 * used by anybody: with more than forty names of the same size nobody finds the ten that matter. Nothing is gone, and the menu is
 * as it was.
 *
 *   startParts(menu?) → { first: [{ href, label, about }], more: [{ label, about, pages: [{ href, label }] }] }
 *       The pages come from the one list of them (core/site-places.js CHANNEL_MENU): a new page appears under "More" by itself.
 *
 * Tested in tests/stream-bot-start-page.test.js.
 */
import { CHANNEL_MENU } from '../site-places.js';

export const FIRST = Object.freeze([
    ['/studio/web/commands', 'Commands', 'Ready-made chat commands to switch on, and your own.'],
    ['/stream/bot/automations', 'Automations', 'Something happens and the bot does something: a chat line, a sound, a scene in OBS, a post in Discord.'],
    ['/stream/bot/timers', 'Timers', 'Messages the bot posts in chat every so many minutes.'],
    ['/studio/web/alerts', 'Alerts', 'What shows on stream for a follow, a sub, a raid or a tip.'],
    ['/stream/bot/overlays', 'Overlays and widgets', 'Chat, goals, labels and more, each with an address for OBS.'],
    ['/studio/web/filters', 'Chat filters', 'Links, blocked words, capitals and spam, and what happens to whoever posts them.'],
    ['/stream/bot/viewers', 'Viewers and points', 'Who watches, for how long, and the points they earn.'],
    ['/studio/web/rewards', 'Channel point rewards', 'Make and change your rewards on Twitch and Kick.'],
    ['/stream/bot/music', 'Song requests', 'Viewers ask for songs in chat, and you decide what plays.'],
    ['/stream/bot/connections', 'Connections', 'Your channels, and the services your tips come from.'],
].map(([href, label, about]) => Object.freeze({ href, label, about })));

const START = '/stream/bot';

export function startParts(menu = CHANNEL_MENU) {
    const listed = new Set(menu.flatMap((s) => s.pages.map((p) => p.href)));
    const first = FIRST.filter((p) => listed.has(p.href));
    const shown = new Set([START, ...first.map((p) => p.href)]);
    const more = menu.map(({ label, about, pages }) => ({ label, about, pages: pages.filter((p) => !shown.has(p.href)).map(({ href, label: name }) => ({ href, label: name })) })).filter((s) => s.pages.length);
    return { first, more };
}

export default { FIRST, startParts };
