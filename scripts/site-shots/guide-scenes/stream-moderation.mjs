// Screenshots for the stream-moderation guide: the Chat filters and Moderation pages of Studio Web. Their scripts read the settings from
// /stream/bot/api/chat-filters and /stream/bot/api/moderation*; the answers here are built with the routes' own cleaners, the people are invented.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export default async function ({ page, ctx }) {
    const imp = (rel) => import(pathToFileURL(path.join(ctx.root, rel)).href);
    const [{ cleanAutomodSettings }, { cleanModeration }] = await Promise.all([imp('services/certifried-bot/kick-automod.js'), imp('core/stream-bot/moderation/settings.js')]);
    const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
    const automod = cleanAutomodSettings({
        links: true, caps: true, caps_pct: 70, min_len_for_caps: 12, repeats: true, words: 'cheap followers, scam*', lookalikes: true,
        punish: { links: { action: 'repeat', seconds: 600, windowMin: 10 }, words: { action: 'timeout', seconds: 600 } },
    }).value;
    ctx.stub(/^\/stream\/bot\/api\/chat-filters$/, () => ({ ok: true, channels: [{ channelId: '900000001', name: 'maplehollow_tv', automod, emoteFilter: false, trouble: null, removal: { ok: true }, timeouts: { ok: true } }] }));
    page('stream-moderation-filters', 'studio-web-filters', {}, {
        alt: 'The Chat filters page for maplehollow_tv: the rules for links, capital letters and repeats are switched on, each with its own limit, and two phrases are banned.',
        guides: ['stream-moderation'], height: 1180,
    });

    const ok = { ok: true };
    ctx.stub(/^\/stream\/bot\/api\/moderation$/, () => ({
        ok: true, settings: cleanModeration({}, {}).value, lockdown: { on: false }, sweeps: [], pings: [{ from: 'BrambleByte', text: 'Your microphone is muted', at: ago(2) }],
        abilities: { lockdownModes: ok, shield: ok }, channels: [{ platform: 'twitch', login: 'maplehollow_tv' }], heldCount: 1, tablesReady: true,
    }));
    ctx.stub(/^\/stream\/bot\/api\/moderation\/automod$/, () => ({ ok: true, ability: ok, autoDeny: false, held: [{ messageId: 'demo-1', user: { name: 'Quiet_Lurker' }, category: 'swearing', level: 2, text: 'that boss is a pain in the backside' }] }));
    ctx.stub(/^\/stream\/bot\/api\/moderation\/unban-requests$/, () => ({ ok: true, ability: ok, canResolve: ok, requests: [{ id: 'demo-2', user: { name: 'Fennel_Fox' }, status: 'pending', createdAt: ago(180), text: 'Sorry about the link last week. I did not know the rule.' }] }));
    ctx.stub(/^\/stream\/bot\/api\/moderation\/shared$/, () => ({ ok: true, ready: true, matches: [] }));
    page('stream-moderation-page', 'studio-web-moderation', {}, {
        alt: 'The Moderation page: a ping from a moderator, the button that starts a lockdown, the sweep with Preview and Sweep, a message that AutoMod is holding and an unban request.',
        guides: ['stream-moderation'], height: 1500,
    });
}
