/*
 * Stream bot, Bluesky: connects service.js to the stream bot (core/stream-bot/index.js build(), after the stream's numbers and the
 * overlays) and adds the two automation steps.
 *
 *   bluesky.badge  "Set my Bluesky live badge"                 on or off, and which channel it leads to
 *   bluesky.post   "Post on Bluesky with title and picture"    the words, which channel it leads to, which picture, once for each stream
 *   attachBluesky(box) → the service (start(), stop(), view(), connect(), disconnect())
 */
import { createBlueskyClient } from './client.js';
import { createBlueskyService } from './service.js';

const f = (name, kind, label, extra = {}) => ({ name, kind, label, ...extra });
const pick = (v, options, d) => (options.includes(v) ? v : d);
const HELP = 'Connect your Bluesky account under Connections first.';

export function blueskySteps(service) {
    return [
        {
            type: 'bluesky.badge', label: 'Set my Bluesky live badge', target: 'server', group: 'Bluesky',
            fields: [f('mode', 'select', 'Do', { options: ['on', 'off'], optionLabels: { on: 'Show the badge', off: 'Take it off' }, default: 'on', rerender: true }),
                f('platform', 'select', 'Leads to', { options: ['event', 'twitch', 'youtube'], optionLabels: { event: 'The channel that went live', twitch: 'Twitch', youtube: 'YouTube' }, default: 'event', showWhen: { mode: ['on'] } })],
            help: `${HELP} Your profile picture gets a live badge that leads to your stream. It goes away by itself when the stream ends. Bluesky shows it for Twitch and YouTube, not for Kick.`,
            validate(s, out) { out.mode = pick(s.mode, ['on', 'off'], 'on'); if (out.mode === 'on') out.platform = pick(s.platform, ['event', 'twitch', 'youtube'], 'event'); },
            async execute(s, ctx) {
                if (ctx.dryRun) return { status: 'dry', detail: s.mode === 'off' ? 'would take your live badge off' : 'would show your live badge' };
                return s.mode === 'off' ? service.endBadge(ctx.profile.id) : service.badge(ctx.profile.id, s, ctx.ev);
            },
        },
        {
            type: 'bluesky.post', label: 'Post on Bluesky with title and picture', target: 'server', group: 'Bluesky',
            fields: [f('text', 'template', 'What to say (300 signs at most)', { default: 'I am live: {stream.title}' }),
                f('platform', 'select', 'Leads to', { options: ['event', 'twitch', 'youtube', 'kick'], optionLabels: { event: 'The channel that went live', twitch: 'Twitch', youtube: 'YouTube', kick: 'Kick' }, default: 'event' }),
                f('picture', 'select', 'Picture', { options: ['stream', 'media', 'none'], optionLabels: { stream: 'A picture of the stream (waits up to 5 minutes for it)', media: 'One of my own', none: 'None' }, default: 'stream', rerender: true }),
                f('media', 'text', 'My picture (its name in your media)', { suggest: 'media', showWhen: { picture: ['media'] } }),
                f('once', 'select', 'How often', { options: ['stream', 'always'], optionLabels: { stream: 'Once for each stream', always: 'Every time this runs' }, default: 'stream' })],
            templates: ['text'],
            help: `${HELP} Under your words there is a card with the title and picture of your stream that leads to it. Names with @ notify nobody.`,
            validate(s, out, err) {
                out.text = String(s.text ?? '').slice(0, 2000).trim();
                if (!out.text) err('enter what to say.');
                out.platform = pick(s.platform, ['event', 'twitch', 'youtube', 'kick'], 'event');
                out.picture = pick(s.picture, ['stream', 'media', 'none'], 'stream');
                if (out.picture === 'media') { out.media = String(s.media ?? '').slice(0, 200).trim(); if (!out.media) err('pick a picture from your media.'); }
                out.once = pick(s.once, ['stream', 'always'], 'stream');
            },
            async execute(s, ctx) {
                const text = (await ctx.render(s.text)).trim();
                if (!text) return { status: 'skipped', detail: 'the message came out empty' };
                if (ctx.dryRun) return { status: 'dry', detail: `would post on Bluesky: ${text.slice(0, 300)}` };
                return service.post(ctx.profile.id, { ...s, text, once: s.once !== 'always' }, ctx.ev);
            },
        },
    ];
}

/** A picture as a JPEG that fits: at most 1200 wide and maxBytes. */
export async function shrinkPicture(buffer, maxBytes) {
    const { default: sharp } = await import('sharp');
    for (const quality of [85, 65, 45]) {
        const out = await sharp(buffer).rotate().resize({ width: 1200, withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality }).toBuffer();
        if (out.length <= maxBytes) return out;
    }
    return null;
}

export async function attachBluesky(box) {
    const { store, feed, pool, logger } = box;
    const [{ default: encryption }, { publicFetch }, { registerActionType }, fs] = await Promise.all([
        import('../../../utils/encryption.js'), import('../../../utils/safe-fetch.js'), import('../actions.js'), import('node:fs/promises')]);
    const service = createBlueskyService({
        store, encryption, client: createBlueskyClient(), streamInfo: box.streamInfo, numbers: () => box.numbers, logger, shrink: shrinkPicture,
        getPicture: (url) => publicFetch(url, { maxBytes: 10 * 1024 * 1024, timeoutMs: 10_000 }),
        broadcastOf: (pid, channelId) => box.youtube?.service?.broadcastFor(pid, channelId)?.broadcastId || null,
        /** One of the streamer's own pictures by name (Overlays page), as bytes. */
        media: async (pid, name) => {
            const lib = box.overlays?.media;
            const m = (await lib?.list(pid) || []).find((x) => x.kind === 'image' && x.name.toLowerCase() === String(name).toLowerCase());
            return m ? fs.readFile(lib.filePath(pid, m)).catch(() => null) : null;
        },
    });
    for (const def of blueskySteps(service)) registerActionType(def);
    const publish = feed.publish.bind(feed);
    feed.publish = (pid, ev) => {
        publish(pid, ev);
        service.onEvent(Number(pid), ev).catch((err) => logger?.warn?.(`[StreamBotBluesky] event failed: ${err?.message}`));
    };
    const start = service.start;
    service.start = async () => start((await pool.query(`SELECT id FROM \`${store.table('profiles')}\` WHERE JSON_EXTRACT(settings, '$.blueskyState') IS NOT NULL`))[0].map((r) => Number(r.id)));
    return service;
}

export default { attachBluesky, blueskySteps, shrinkPicture };
