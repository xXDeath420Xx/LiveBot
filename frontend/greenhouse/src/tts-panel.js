// Text to speech in the Twitch panel (CertiFried Wave F, gap #70; in the package since 1.1.0, opened by extras.js). The viewer picks one
// of the streamer's voices, types a message and spends LOYALTY POINTS, the stream bot's free tally; nothing here can be bought. The
// message goes through the same filters, checks and limits as text to speech from chat (core/stream-bot/tts on the server), and the
// sound plays in the streamer's own broadcast, never in this panel.
//
// A message needs the viewer's shared identity (Twitch guideline 7.1), and the last one read is shown with its sender's name (7.3).
// Everything is built with createElement and text nodes (lib/dom.js h()).
import { h, fill } from './lib/dom.js';
import { shareIdentity } from './lib/twitch.js';
import { ask } from './lib/ext-api.js';

const LOOK_AGAIN_MS = 15_000;
const count = (n) => Number(n || 0).toLocaleString('en-US');

function createTts() {
    const last = h('p', { class: 'card tts-last', hidden: true });
    const status = h('p', { class: 'parts-status', role: 'status', 'aria-live': 'polite' });
    const voice = h('select', { class: 'parts-select', id: 'tts-voice', on: { change: () => priceLine() } });
    const text = h('textarea', { class: 'tts-text', id: 'tts-text', rows: '3', maxlength: '300' });
    const price = h('p', { class: 'small muted' });
    const send = h('button', { class: 'btn btn-primary', type: 'button', disabled: true, on: { click: () => sendIt() } }, 'Read it on stream');
    const share = h('button', { class: 'btn btn-primary', type: 'button', hidden: true, on: { click: shareIdentity } }, 'Share your Twitch identity');
    const el = h('div', { class: 'parts-body' },
        h('label', { class: 'tts-label', for: 'tts-voice' }, 'Voice'), voice,
        h('label', { class: 'tts-label', for: 'tts-text' }, 'Your message'), text,
        price, h('div', { class: 'row-actions' }, share, send), status, last);
    let cfg = null;
    let timer = null;

    function priceLine() {
        const picked = (cfg.voices || []).find((v) => v.tag === voice.value);
        const cost = picked && picked.premium ? cfg.premiumCost : cfg.cost;
        const balance = cfg.balance == null ? '' : ` You have ${count(cfg.balance)}.`;
        fill(price, `Costs ${count(cost)} ${cfg.currency}${picked && picked.premium ? ' (featured voice)' : ''}.${balance}${cfg.review ? ' It may be checked before it is read.' : ''}`);
    }

    async function load() {
        const r = await ask('GET', 'tts/config');
        if (!r.ok || !r.enabled) { cfg = null; send.disabled = true; fill(status, r.message || 'Text to speech is switched off.'); return; }
        const chosen = voice.value;
        const names = (list) => (list || []).map((v) => v.tag).join();
        if (!cfg || names(cfg.voices) !== names(r.voices)) {
            fill(voice, (r.voices || []).map((v) => h('option', { value: v.tag, selected: chosen ? v.tag === chosen : !!v.isDefault }, `${v.label}${v.premium ? ' (featured)' : ''}`)));
        }
        cfg = r;
        text.setAttribute('maxlength', String((r.caps && r.caps.chars) || 300));
        share.hidden = !r.needsIdentity;
        send.hidden = !!r.needsIdentity;
        send.disabled = !r.known;
        fill(status, r.needsIdentity ? 'Share your Twitch identity so your points can be used and your name is shown with your message.'
            : r.known ? null : 'Say something in chat first, so the channel knows you.');
        priceLine();
    }

    async function look() {
        if (document.hidden) return;
        const r = await ask('GET', 'tts/last');
        if (!r.ok) return;
        last.hidden = !r.last;
        if (r.last) fill(last, h('span', { class: 'small muted' }, 'Read on stream'), h('strong', null, String(r.last.name)), h('span', null, String(r.last.text)));
    }

    async function sendIt() {
        const message = text.value.trim();
        if (!message) { fill(status, 'Type a message first.'); text.focus(); return; }
        send.disabled = true;
        const r = await ask('POST', 'tts/send', { text: message, voice: voice.value });
        send.disabled = false;
        if (!r.ok) { fill(status, r.message || 'That message cannot be read.'); return; }
        text.value = '';
        if (r.balance != null) cfg.balance = r.balance;
        priceLine();
        fill(status, r.status === 'review' ? 'Sent. The streamer or a moderator checks it before it is read.' : 'Sent. It will be read in a moment.');
        look();
    }

    return {
        el,
        async show() {
            clearInterval(timer);
            timer = setInterval(look, LOOK_AGAIN_MS);
            await Promise.all([load(), look()]);
        },
        hide() { clearInterval(timer); }
    };
}

export const ttsPart = { key: 'tts', label: 'Text to speech', create: createTts };
