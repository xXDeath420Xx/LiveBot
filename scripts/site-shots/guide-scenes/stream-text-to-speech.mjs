// Screenshots for the stream-text-to-speech guide: the Text to speech page of Studio Web, its controls and queue on top, then where messages
// come from. The script reads /stream/bot/api/tts and /rewards; the settings here come from the route's own cleaner, the messages are invented.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export default async function ({ page, ctx }) {
    const S = await import(pathToFileURL(path.join(ctx.root, 'core/stream-bot/tts/settings.js')).href);
    const settings = S.cleanTtsPlus({
        enabled: true, review: { holdSec: 5, approval: 'viewers' },
        sources: { chat: { on: true, cost: 100, premiumCost: 300 }, bits: { on: true, min: 100, premiumMin: 500 }, tips: { on: true, min: 1, premiumMin: 5 }, points: { on: true, rewards: [{ platform: 'twitch', id: 'demo-read', title: 'Read my message' }] } },
    }, {}).value;
    const say = (id, name, source, display, o = {}) => ({ id, source, platform: 'twitch', user: { name }, display, cost: 0, payment: 'free', ...o });
    const licence = { kind: 'free', text: 'Free to use' };
    const voice = (id, label, tag) => ({ id, label, tag, licence, licenceLabel: 'Free to use', on: true, premium: false, defaultOn: true });
    ctx.stub(/^\/stream\/bot\/api\/tts$/, () => ({
        ok: true, settings, tablesReady: true, statusUrl: null, volume: 80, defaultVoice: 'amy', sounds: [], conflicts: [], guideUrl: null, publicPageOn: false,
        voices: [voice('amy', 'Amy (medium, female) · US English', 'amy'), voice('alan', 'Alan (medium, male) · British English', 'alan')],
        queue: { paused: false, muted: false, held: [], playing: [], review: [say('t1', 'Wren_Reads', 'chat', 'Good luck with the boss, you have got this', { cost: 100, payment: 'points' })],
            waiting: [say('t2', 'MapleFan_88', 'bits', 'Happy birthday from the whole orchard'), say('t3', 'Pip', 'points', 'Can you say hello to my cat', { payment: 'channel_points' })], recent: [] },
        mediaPage: { open: 1, settingsHref: '/stream/bot/community/media' }, permissions: { points: { ok: true }, bits: { ok: true }, resub: { ok: true }, channels: [{ platform: 'twitch', login: 'maplehollow_tv' }] },
    }));
    ctx.stub(/^\/stream\/bot\/api\/tts\/viewers$/, () => ({ ok: true, tablesReady: true, viewers: [] }));
    const locals = { extUrl: '#', limits: S.TTS2_LIMITS, who: S.WHO_LABEL, approval: S.APPROVAL_LABEL };
    page('stream-text-to-speech-page', 'studio-web-tts', locals, {
        alt: 'The Text to speech page: Pause, Skip, Mute and the volume, a message from Wren_Reads with Approve and Turn down, and two more messages that wait to be read.',
        guides: ['stream-text-to-speech'], height: 1000,
    });
    page('stream-text-to-speech-sources', 'studio-web-tts', locals, {
        alt: 'Where messages come from: the switch for text to speech, then the chat command with its price in points, YouTube chat, Bits and tips, each with a switch and a minimum.',
        guides: ['stream-text-to-speech'], height: 1000,
        prepare: { fn: () => { window.scrollTo(0, document.querySelector('#tts-form').getBoundingClientRect().top + window.scrollY - 76); } },
    });
}
