/*
 * Text to speech 2 (Wave F, gap #68): the voice and sound-bite library a streamer picks from.
 *
 *   licenceOf(cardText) → { kind, text, url }      the licence line of a Piper MODEL_CARD, sorted into:
 *       open           public domain, CC0, Apache, MIT                   (on by default)
 *       attribution    CC BY / CC BY-SA: free to use with credit; the public guide credits it   (on by default)
 *       noncommercial  CC BY-NC(-SA): only for channels that earn nothing from the stream   (off by default)
 *       restricted     a research or custom licence (the Blizzard "lessac" set)            (off by default)
 *       unknown        no licence written down                                              (off by default)
 *   voiceCatalog({ ownerDiscordId, listVoices, readCard }) → [{ id, label, engine, locale, gender, licence, defaultTag,
 *       defaultOn, defaultPremium }]   the English Piper and Kokoro voices on this server (community/speech.js ttsVoices,
 *       which already leaves out every voice trained from a real person unless it is the streamer's own, opted in).
 *       Kokoro voices are premium by default (more natural, more server time); Piper voices are standard.
 *   effectiveLibrary(settings, catalog, sounds) → { voices: [{ ..., on, tag, premium }], sounds: [{ id, name, on, tag }],
 *       defaultVoice, voiceTags: Map, soundTags: Map, isPremium(id), enabled(id) }
 *
 * Only voices CertiFried may use are offered: Piper and Kokoro models with their published licences, and a streamer's own
 * cloned voice only on their own channel with their opt-in (Own voice stays invite-only; core/voice-clone). There are no
 * celebrity or impersonation voices, and none can be added here: the list is what is installed on this server. Sound bites
 * are the streamer's own uploads (core/stream-bot/sounds.js). Tested in tests/wave-f-tts.test.js.
 */
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { cleanTag } from './settings.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export function licenceOf(card) {
    const line = String(card || '').split(/\r?\n/).find((l) => /licen[cs]e/i.test(l)) || '';
    const text = line.replace(/^[*\s-]*licen[cs]e:?\s*/i, '').trim().slice(0, 160);
    const url = (text.match(/https?:\/\/\S+/) || [null])[0];
    const t = text.toLowerCase();
    let kind = 'unknown';
    if (!text || /^see (url|license)/.test(t)) kind = 'unknown';
    else if (/-nc|by-nc|non-?commercial|by nc/.test(t.replace(/\s+/g, ' '))) kind = 'noncommercial';
    else if (/blizzard|research/.test(t)) kind = 'restricted';
    else if (/public domain|cc0|apache|mit\b/.test(t)) kind = 'open';
    else if (/cc[- ]?by|creativecommons\.org\/licenses\/by(-sa)?\//.test(t)) kind = 'attribution';
    return { kind, text: text || 'Not written down', url };
}
export const LICENCE_LABEL = Object.freeze({
    open: 'Free to use', attribution: 'Free to use with credit', noncommercial: 'Non-commercial only', restricted: 'Research licence', unknown: 'Licence not recorded', own: 'Your own voice',
});
const DEFAULT_ON = new Set(['open', 'attribution', 'own']);

/** "kokoro_am_michael" → "michael", "amy_low" → "amy_low". */
export function defaultTagFor(id) {
    const s = String(id);
    const k = s.match(/^kokoro_[a-z]{2}_([a-z0-9]+)$/);
    return cleanTag(k ? k[1] : s);
}

const cardCache = new Map();
async function readCardDefault(info) {
    if (!info || info.engine === 'kokoro') return null;
    const name = info.actualVoiceName || info.name;
    const file = path.join(ROOT, 'piper_models', String(info.locale || ''), String(name || ''), String(info.quality || 'medium'), 'MODEL_CARD');
    if (cardCache.has(file)) return cardCache.get(file);
    const text = await fs.readFile(file, 'utf8').catch(() => null);
    cardCache.set(file, text);
    return text;
}

let piper = null;
async function piperInfo(id) {
    piper ||= await import('../../../utils/piper-tts.js');
    return piper.getVoiceInfo?.(id) || null;
}

export async function voiceCatalog({ ownerDiscordId = null, listVoices = null, voiceInfo = piperInfo, readCard = readCardDefault } = {}) {
    const list = listVoices ? await listVoices(ownerDiscordId) : await (await import('../community/speech.js')).ttsVoices(ownerDiscordId);
    const out = [];
    const tags = new Set();
    for (const v of list) {
        const info = await voiceInfo(v.value).catch(() => null);
        const engine = info?.engine === 'kokoro' || /^kokoro_/.test(v.value) ? 'kokoro' : 'piper';
        let licence;
        if (info?.ownerId) licence = { kind: 'own', text: 'A voice trained from your own recordings', url: null };
        else if (engine === 'kokoro') licence = { kind: 'open', text: 'Apache-2.0 (Kokoro-82M)', url: 'https://huggingface.co/hexgrad/Kokoro-82M' };
        else licence = licenceOf(await readCard(info));
        let tag = defaultTagFor(v.value);
        if (tags.has(tag)) tag = cleanTag(v.value);
        tags.add(tag);
        out.push({
            id: v.value, label: String(v.label || v.value).slice(0, 80), engine, locale: info?.locale || null, gender: info?.gender || null,
            licence, licenceLabel: LICENCE_LABEL[licence.kind], defaultTag: tag, defaultOn: DEFAULT_ON.has(licence.kind), defaultPremium: engine === 'kokoro',
        });
    }
    return out;
}

/**
 * What the parser and the pages use: each catalog voice with the streamer's choices over the defaults, the enabled sound
 * bites, and tag maps. A saved tag that collides with another wins over the other's default tag; a voice id the server no
 * longer has is dropped. `defaultVoice` is the streamer's pick when it is enabled, else the first enabled standard voice.
 */
export function effectiveLibrary(s, catalog = [], soundList = []) {
    const lib = s?.library || { voices: {}, sounds: {}, defaultVoice: '' };
    const used = new Set();
    const voices = catalog.map((c) => {
        const e = lib.voices?.[c.id] || {};
        return { ...c, on: e.on === undefined ? c.defaultOn : !!e.on, premium: e.premium === undefined ? c.defaultPremium : !!e.premium, savedTag: e.tag || null };
    });
    for (const v of voices) if (v.savedTag) used.add(v.savedTag);
    for (const v of voices) {
        v.tag = v.savedTag || (used.has(v.defaultTag) ? cleanTag(v.id) : v.defaultTag);
        used.add(v.tag);
        delete v.savedTag;
    }
    const sounds = soundList.map((x) => {
        const e = lib.sounds?.[x.id] || {};
        let tag = e.tag || cleanTag(x.name) || x.id;
        if (used.has(tag) && !e.tag) tag = `${tag}_${x.id.slice(0, 4)}`;
        used.add(tag);
        return { id: x.id, name: x.name, on: !!e.on, tag };
    });
    const on = voices.filter((v) => v.on);
    const pickDefault = on.find((v) => v.id === lib.defaultVoice) || on.find((v) => !v.premium) || on[0] || null;
    const voiceTags = new Map(on.map((v) => [v.tag, v.id]));
    const soundTags = new Map(sounds.filter((x) => x.on).map((x) => [x.tag, x.id]));
    const premiumSet = new Set(on.filter((v) => v.premium).map((v) => v.id));
    const enabledSet = new Set(on.map((v) => v.id));
    return {
        voices, sounds, defaultVoice: pickDefault?.id || null, voiceTags, soundTags,
        isPremium: (id) => premiumSet.has(id), enabled: (id) => enabledSet.has(id),
        tagOf: (id) => voices.find((v) => v.id === id)?.tag || null,
        byTag: (tag) => voiceTags.get(String(tag || '').toLowerCase()) || null,
    };
}

export default { licenceOf, voiceCatalog, effectiveLibrary, defaultTagFor, LICENCE_LABEL };
