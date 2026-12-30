/**
 * Rich link previews in Discord ("component embeds", docs.discord.com/developers/link-previews/component-embeds, read
 * 2026-12-29): a JSON block in a page's <head> that Discord draws instead of the plain preview. The page passes it to
 * partials/site-head.ejs as `discordCard`; the og: tags stay, for every other site and for a card Discord cannot use.
 *
 * Discord drops the whole preview when a card breaks a rule, so cards are only built here: at most 3,000 bytes, one
 * container on top, link buttons with nothing but their address and label.
 *
 * A card holds nothing that the page does not show to somebody who is not signed in. Discord keeps a preview for about 30
 * minutes, and a message keeps the one it got, so a card says when its numbers are from.
 * Tested in tests/discord-card.test.js.
 */
import { safeName } from '../../core/role-tools.js';
import { themeColor } from '../../core/guild-theme.js';

export const CARD_BYTES = 3000;   // Discord's limit, with escapes counted as written
const TOP = 5;

const text = (content) => ({ type: 10, content });
const line = () => ({ type: 14 });
const button = (label, url) => ({ type: 2, style: 5, label, url });
const number = (n) => Number(n || 0).toLocaleString('en-US');
/** Text by somebody else at the start of a line: a leading #, > or - is only that character. */
const paragraph = (value, max) => safeName(value, max).replace(/^\s*([#>-])/, '\\$1');

/** The card as text for a <script> block, or null when it is too big: then the plain preview is used. */
export function cardJson(components, { color = null } = {}) {
    const json = JSON.stringify({ component: { type: 17, ...(color === null ? {} : { accent_color: color }), components } })
        .replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    return Buffer.byteLength(json) <= CARD_BYTES ? json : null;
}

/**
 * /lb/:guildId: the first five of the page that was linked. `users` are the page's own rows (dashboard/routes/
 * public-leaderboard.js), so nobody is in it who left or may not be named (core/privacy-settings.js mayBeNamedClause), and
 * there is a card only while the server's levels are on, which is what makes the page public.
 * `period`: the tab "This week" or "This month" was linked, { label, measure: 'xp'|'messages' } (core/level-periods.js).
 */
export function levelBoardCard({ guild, users, total, url, period = null, now = Date.now() }) {
    if (!users.length) return null;
    const heading = text(`## [${safeName(guild.name, 100)}](${url})\nLevel leaderboard${period ? `, ${period.label.toLowerCase()}` : ''}: ${number(guild.memberCount)} members, ${number(total)} ranked`);
    const of = (u) => (period ? `${number(u.points)} ${period.measure === 'xp' ? 'XP' : 'messages'}, level ${number(u.level)}` : `level ${number(u.level)}, ${number(u.totalXP)} XP`);
    const rows = users.slice(0, TOP).map((u) => `${u.rank}. **${safeName(u.displayName)}**: ${of(u)}`);
    return cardJson([
        guild.icon ? { type: 9, components: [heading], accessory: { type: 11, media: { url: `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png?size=128` } } } : heading,
        line(),
        text(rows.join('\n')),
        text(`-# Standings from <t:${Math.floor(now / 1000)}:f>`),
        { type: 1, components: [button('Open the leaderboard', url)] },
    ], { color: Number.parseInt(themeColor(guild.id, 'primary').slice(1), 16) });
}

const SITES = { twitch: 'Watch on Twitch', kick: 'Watch on Kick' };

/**
 * /stream/bot/page/:key. `view` is what the page draws (core/stream-bot/channel-basics/public-page.js buildPublicView).
 * The page never prints its own address, because the key in it is the only thing that keeps it unlisted, so neither does
 * the card: whoever sees it has the link above it. No page, no card: both are there only while the streamer has it on.
 */
export function streamerCard({ view }) {
    const next = view.schedule.map((s) => ({ ...s, at: Math.floor(Date.parse(s.start) / 1000) })).filter((s) => s.at > 0).slice(0, 3)
        .map((s) => `<t:${s.at}:f>${s.title ? ` ${safeName(s.title, 140)}` : ''}${s.category ? ` (${safeName(s.category)})` : ''}`);
    const commands = view.commandSets.reduce((n, set) => n + set.commands.length, 0);
    const watch = [...new Map(view.channels.filter((c) => c.url && SITES[c.platform]).map((c) => [c.platform, button(SITES[c.platform], c.url)])).values()];
    return cardJson([
        text([`## ${safeName(view.name)}`, view.about ? paragraph(view.about, 300) : null].filter(Boolean).join('\n')),
        ...(next.length ? [line(), text(['**Next streams**', ...next].join('\n'))] : []),
        ...(commands ? [text(`-# ${number(commands)} chat command${commands === 1 ? '' : 's'} on the page`)] : []),
        ...(watch.length ? [{ type: 1, components: watch }] : []),
    ]);
}
