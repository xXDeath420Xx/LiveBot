/*
 * Text to speech 2 (Wave F, gap #13): a viewer's message read into parts, with voice tags and sound bites.
 *
 *   parseMessage(text, { voices, sounds, startVoice, caps }) → {
 *       parts: [{ kind: 'speech', voice, text } | { kind: 'sound', id, tag }],
 *       voicesUsed: [voiceId]   every voice a tag switched to (in order, once each)
 *       sounds: [soundId]       every sound bite kept (in order; the same one twice counts twice)
 *       ignoredVoices, ignoredSounds   tags past the caps (removed from the text, not read)
 *       chars, truncated        speech characters kept; true when text past caps.chars was cut
 *   }
 *     voices      Map: tag (lower case) → voice id. Only the streamer's enabled voices (library.js).
 *     sounds      Map: tag (lower case) → sound id. Only the streamer's enabled sound bites.
 *     startVoice  the voice before any tag: the viewer's saved voice (!voice) or the streamer's default.
 *     caps        { voices: most voice switches, sounds: most sound bites, chars: most speech characters }
 *
 * The syntax, in CertiFried's own words (the public guide explains it):
 *   - A voice tag is the voice's tag word followed straight by a colon and then a space or the end: "amy: hello there".
 *     It must start the message or follow a space. Everything after it is read in that voice until the next tag.
 *     A word with a colon that is not an enabled voice ("note: this") is ordinary text, and so is a link ("https://…").
 *   - A sound bite is its tag in round brackets: "(airhorn)". Brackets around anything else stay text.
 * Tags past the caps are dropped from the text; nothing in them is read aloud. Pure: no I/O.
 * Tested in tests/wave-f-tts.test.js.
 */

export const TAG = /^[a-z0-9_]{1,24}$/;
export const PARSE_DEFAULT_CAPS = Object.freeze({ voices: 3, sounds: 5, chars: 300 });

// group 1: what precedes a voice tag (start or a space), group 2: the voice tag, group 3: a sound tag in brackets
const TOKEN = /(^|\s)([A-Za-z0-9_]{1,24}):(?=\s|$)|\(\s*([A-Za-z0-9_]{1,24})\s*\)/g;

export function parseMessage(text, { voices = new Map(), sounds = new Map(), startVoice = null, caps = {} } = {}) {
    const C = { ...PARSE_DEFAULT_CAPS, ...caps };
    const src = String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ');
    const parts = [];
    const voicesUsed = [];
    const kept = [];
    let voice = startVoice || null;
    let buf = '';
    let chars = 0;
    let truncated = false;
    let switches = 0;
    let ignoredVoices = 0;
    let ignoredSounds = 0;

    const flush = () => {
        const t = buf.replace(/\s+/g, ' ').trim();
        buf = '';
        if (!t) return;
        const room = Math.max(0, C.chars - chars);
        if (room <= 0) { truncated = true; return; }
        let s = t;
        if (t.length > room) { s = t.slice(0, room).trim(); truncated = true; }
        if (!s) return;
        chars += s.length;
        const last = parts[parts.length - 1];
        if (last && last.kind === 'speech' && last.voice === voice) last.text += ` ${s}`;
        else parts.push({ kind: 'speech', voice, text: s });
    };

    let at = 0;
    for (const m of src.matchAll(TOKEN)) {
        const end = m.index + m[0].length;
        if (m[2] !== undefined) {
            const id = voices.get(m[2].toLowerCase());
            if (!id) continue;   // not one of the streamer's voices: ordinary text
            buf += src.slice(at, m.index) + (m[1] || '');
            at = end;
            if (switches >= C.voices) { ignoredVoices++; continue; }
            flush();
            voice = id;
            switches++;
            if (!voicesUsed.includes(id)) voicesUsed.push(id);
        } else {
            const id = sounds.get(m[3].toLowerCase());
            if (!id) continue;
            buf += src.slice(at, m.index);
            at = end;
            if (kept.length >= C.sounds) { ignoredSounds++; continue; }
            flush();
            parts.push({ kind: 'sound', id, tag: m[3].toLowerCase() });
            kept.push(id);
        }
    }
    buf += src.slice(at);
    flush();
    return { parts, voicesUsed, sounds: kept, ignoredVoices, ignoredSounds, chars, truncated };
}

/** True when the message used a premium voice (as a tag or as the start voice) or any sound bite. */
export function usesPremium(parsed, isPremium) {
    if (!parsed) return false;
    if (parsed.sounds.length) return true;
    return parsed.parts.some((p) => p.kind === 'speech' && p.voice && isPremium(p.voice));
}

/**
 * The same message without premium: premium voices read in `fallbackVoice`, sound bites left out. Used when a source's
 * amount is below its premium minimum (the message is still read, in a standard voice).
 */
export function withoutPremium(parsed, isPremium, fallbackVoice) {
    const parts = [];
    for (const p of parsed.parts) {
        if (p.kind === 'sound') continue;
        const voice = p.voice && isPremium(p.voice) ? fallbackVoice : p.voice;
        const last = parts[parts.length - 1];
        if (last && last.voice === voice) last.text += ` ${p.text}`;
        else parts.push({ kind: 'speech', voice, text: p.text });
    }
    return { ...parsed, parts, sounds: [], voicesUsed: parsed.voicesUsed.filter((v) => !isPremium(v)), downgraded: true };
}

/** The message as plain words (no tags), for logs, the review list and the blocklist check. */
export function plainText(parsed) {
    return (parsed?.parts || []).filter((p) => p.kind === 'speech').map((p) => p.text).join(' ').trim();
}

export default { parseMessage, usesPremium, withoutPremium, plainText, TAG, PARSE_DEFAULT_CAPS };
