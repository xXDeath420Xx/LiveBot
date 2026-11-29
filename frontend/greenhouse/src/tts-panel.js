// CertiFried text to speech in the Twitch panel (Wave F, gap #70). Built ONLY with
// `node frontend/greenhouse/build.mjs --panel --with-tts` (entry src/panel-tts-entry.js); the default panel build, the version
// under Twitch review, does not contain this file.
//
// A "Text to speech" bar under the game. When the channel turned panel text to speech on, the viewer picks one of the
// streamer's voices, types a message and spends LOYALTY POINTS (the stream bot's free tally). Never Bits: this file has no
// Bits product, no Twitch.ext.bits call and no transaction receipt. The message goes through the same filters, review
// and limits as chat text to speech (core/stream-bot/tts on the server).
//
// Fetched URLs (Twitch guideline 2.12): https://certifriedmultitool.com/stream/bot/api/ext/tts/config and .../send, with the
// panel's extension token (Authorization: Bearer). Identity sharing is needed to spend points (the panel asks for it).
// Everything is built with createElement and text nodes (lib/dom.js h()); no HTML string is parsed.
import { h, fill } from './lib/dom.js';
import { SITE_ORIGIN } from './config.js';

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])$/;
const TTS_API = `${LOOPBACK.test(location.hostname) ? location.origin : SITE_ORIGIN}/stream/bot/api/ext/tts`;

let latestAuth = null;
const listeners = [];

// Catch the extension token before the game wires the helper: the game registers its own onAuthorized callback, and this
// wrapper passes every token to both.
const ext = window.Twitch && window.Twitch.ext;
if (ext && typeof ext.onAuthorized === 'function') {
    const original = ext.onAuthorized.bind(ext);
    ext.onAuthorized = (cb) => original((auth) => {
        latestAuth = auth;
        for (const fn of listeners) fn(auth);
        cb(auth);
    });
}

async function call(method, pathName, body) {
    if (!latestAuth || !latestAuth.token) return { ok: false, message: 'Twitch has not signed the panel in yet.' };
    try {
        const res = await fetch(`${TTS_API}/${pathName}`, {
            method,
            headers: { Authorization: `Bearer ${latestAuth.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        const data = await res.json().catch(() => ({}));
        return { ok: res.ok && data.ok !== false, ...data };
    } catch {
        return { ok: false, message: 'The connection failed. Try again.' };
    }
}

function mount() {
    const status = h('p', { class: 'tts-status', role: 'status', 'aria-live': 'polite' });
    const voice = h('select', { class: 'tts-voice', 'aria-label': 'Voice' });
    const text = h('textarea', { class: 'tts-text', rows: '2', maxlength: '300', 'aria-label': 'Your message' });
    const price = h('p', { class: 'tts-price' });
    const send = h('button', { class: 'btn btn-primary tts-send', type: 'button' }, 'Read it on stream');
    const share = h('button', { class: 'btn tts-share', type: 'button', hidden: true }, 'Share your Twitch identity');
    const body = h('div', { class: 'tts-body', hidden: true }, voice, text, price, h('div', { class: 'tts-actions' }, share, send), status);
    const toggle = h('button', { class: 'tts-toggle', type: 'button', 'aria-expanded': 'false' }, 'Text to speech');
    const bar = h('section', { class: 'tts-bar', hidden: true, 'aria-label': 'Text to speech' }, toggle, body);
    document.body.appendChild(bar);
    let cfg = null;

    toggle.addEventListener('click', () => {
        body.hidden = !body.hidden;
        toggle.setAttribute('aria-expanded', String(!body.hidden));
    });
    share.addEventListener('click', () => { if (ext && ext.actions && typeof ext.actions.requestIdShare === 'function') ext.actions.requestIdShare(); });

    function priceLine() {
        if (!cfg) return;
        const v = (cfg.voices || []).find((x) => x.tag === voice.value);
        const featured = v && v.premium;
        const cost = featured ? cfg.premiumCost : cfg.cost;
        const bal = cfg.balance == null ? '' : ` You have ${Number(cfg.balance).toLocaleString('en-US')}.`;
        fill(price, `Costs ${Number(cost).toLocaleString('en-US')} ${cfg.currency}${featured ? ' (featured voice)' : ''}.${bal}${cfg.review ? ' A moderator may check it first.' : ''}`);
    }
    voice.addEventListener('change', priceLine);

    async function load() {
        const r = await call('GET', 'config');
        if (!r.ok || !r.enabled) { bar.hidden = true; return; }
        cfg = r;
        bar.hidden = false;
        fill(voice, (r.voices || []).map((v) => h('option', { value: v.tag, selected: !!v.isDefault }, `${v.label}${v.premium ? ' (featured)' : ''}`)));
        text.setAttribute('maxlength', String(r.caps && r.caps.chars ? r.caps.chars : 300));
        share.hidden = !r.needsIdentity;
        send.disabled = !!r.needsIdentity || !r.known;
        fill(status, r.needsIdentity ? 'Share your Twitch identity so your points can be used.' : r.known ? '' : 'Say something in chat first, so the channel knows you.');
        priceLine();
    }

    send.addEventListener('click', async () => {
        const message = text.value.trim();
        if (!message) { fill(status, 'Type a message first.'); return; }
        send.disabled = true;
        const r = await call('POST', 'send', { text: message, voice: voice.value });
        send.disabled = false;
        if (!r.ok) { fill(status, r.message || 'That message cannot be read.'); return; }
        text.value = '';
        if (r.balance != null && cfg) cfg.balance = r.balance;
        priceLine();
        fill(status, r.status === 'review' ? 'Sent. A moderator checks it before it is read.' : 'Sent. It will be read in a moment.');
    });

    listeners.push(() => { load(); });
    if (latestAuth) load();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
else mount();
