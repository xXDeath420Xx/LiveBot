/*
 * Collab partners for templates (2026-12-14). Registers {collab.names} {collab.links} {collab.channels} {collab.count} {collab.text}
 * with render.js;
 * worked out only when a text uses one of them, from:
 *   - Twitch Shared Chat: the newest shared_chat.* event of the profile (already received and stored, core/stream-bot/extras) from
 *     the last 12 hours: a begin or update lists the channels, an end means none;
 *   - the @names in the current stream title (io.streamInfo, cached 60 s);
 * without the profile's own linked channels. While the stream is known to be offline the answer is nobody.
 *
 *   attachCollab(box) → { valuesFor(profileId, ev) }   called from core/stream-bot/index.js build() (after io exists)
 * Nothing is stored; nothing is called that the bot does not already call ({stream.title} uses the same cached read).
 */
import { sharedPartners, titleMentions, collabPartners, collabValues } from './logic.js';

const NAMES = ['collab.names', 'collab.links', 'collab.channels', 'collab.count', 'collab.text'];
export const COLLAB_VARS = Object.freeze([
    { token: '{collab.text}', description: 'Who you are playing with, as a sentence with each name and their Twitch link (Shared Chat and the @names in your title), or that you are in no collab' },
    { token: '{collab.names}', description: 'The names of who you are playing with ("Fern_Ishikawa and Hazelwren"); empty when nobody' },
    { token: '{collab.links}', description: 'Their Twitch links (https://twitch.tv/name …)' },
    { token: '{collab.channels}', description: 'Each name with their Twitch link ("Fern_Ishikawa: https://twitch.tv/fern_ishikawa and Hazelwren: https://twitch.tv/hazelwren")' },
    { token: '{collab.count}', description: 'How many people you are playing with' },
]);
const SHARED_TYPES = ['shared_chat.begin', 'shared_chat.update', 'shared_chat.end'];

export async function attachCollab(box, { pool = box.pool, table = 'stream_bot_events' } = {}) {
    const renderMod = await import('../render.js');

    async function valuesFor(profileId, ev) {
        const [last, channels, info] = await Promise.all([
            pool.query(`SELECT type, metadata FROM \`${table}\` WHERE profile_id = ? AND type IN (?, ?, ?) AND occurred_at >= NOW() - INTERVAL 12 HOUR
                ORDER BY occurred_at DESC, id DESC LIMIT 1`, [profileId, ...SHARED_TYPES]).then(([rows]) => rows[0] || null).catch(() => null),
            box.store.listChannels(profileId).catch(() => []),
            box.io?.streamInfo ? box.io.streamInfo(profileId, ev).catch(() => null) : null,
        ]);
        const own = channels.flatMap((c) => [c.login, c.display_name]).filter(Boolean);
        const offline = info && info.live === false;
        const partners = offline ? [] : collabPartners({ shared: sharedPartners(last), mentioned: titleMentions(info?.title), own });
        const streamer = channels.find((c) => c.platform === 'twitch')?.display_name || channels[0]?.display_name || 'The streamer';
        return collabValues(partners, { streamer });
    }

    renderMod.registerTemplateVars({
        names: NAMES, vars: COLLAB_VARS,
        values: ({ ev, profileId, template }) => (profileId && /\{collab\./i.test(String(template || '')) ? valuesFor(profileId, ev) : {}),
    });
    return { valuesFor };
}
