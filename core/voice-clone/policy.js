/*
 * Where a cloned voice may speak.
 *
 * 2026-11-20: viewer text was never spoken in a cloned voice. 2026-11-21 (owner decision): that blanket rule became a
 * VOICE-OWNER OPT-IN, off by default:
 *
 *   Always allowed      the voice owner's own automation ("Speak text on stream", voice "My own voice") with fixed text;
 *                       the voice owner's own messages read by the Discord channel reader; the owner's own preview.
 *   With the opt-in     (features.viewerText.on, set only by the voice's owner or a super-admin, recorded with who and
 *                       when): other people's text in the voice owner's OWN places only - their stream bot profile's
 *                       !tts / Speak text with variables / alert read-aloud, and the channel reader in Discord servers
 *                       the voice owner owns or manages. Never in anyone else's profile or server.
 *   Its owner only      /tools tts (a sound file of any text): only the words the owner types themselves.
 *   Never               bot replies, the AI DJ's talk between songs, knocks and spoken translations; any place not
 *                       listed here.
 *   "I said"            the channel reader says "I said" instead of "<name> says" when it reads the voice owner's own
 *                       message in their own voice: per-voice toggle features.iSaid.on, which defaults to the opt-in.
 *
 *   isOwnVoice(v) · hasTemplateVars(text) · viewerTextOn(features) · iSaidOn(features)
 *   ownVoiceStepError(step) → string | null              only an empty step is refused at save time now
 *   mayUseOwnVoice({ feature, text, profileOwnerId, voiceOwnerId, viewerTextAllowed }) → { ok, reason }
 *   readerVoiceAllowed({ voiceOwnerId, authorId, viewerTextAllowed, ownerManagesGuild }) → bool
 *   personalVoiceMaySpeak({ place, voiceOwnerId, status, ... }) → { ok, reason }   all of the above for a voice of a
 *                                                       person in piper_models; core/voice-clone/personal-voices.js
 *                                                       collects the facts and asks this for every speech path
 *   withOwnVoiceOption(catalog, enabled) → catalog
 * Pure; tested in tests/voice-clone.test.js and tests/voice-personal.test.js.
 */
import { OWN_VOICE_ID } from './constants.js';

export const FEATURES = Object.freeze({ AUTOMATION: 'automation', PREVIEW: 'preview' });
/** Places where other people's text can be spoken: allowed only with the voice owner's opt-in, in their own places. */
export const VIEWER_TEXT_FEATURES = Object.freeze(['viewer_tts', 'alert', 'chat_reader', 'media_default']);
/** Never, opt-in or not. */
export const NEVER_FEATURES = Object.freeze(['bot_reply']);

export const isOwnVoice = (v) => String(v || '') === OWN_VOICE_ID;
export const hasTemplateVars = (text) => /[{}]/.test(String(text ?? ''));
export const viewerTextOn = (features) => features?.viewerText?.on === true;
export function iSaidOn(features) {
    const v = features?.iSaid?.on;
    return v === true || v === false ? v : viewerTextOn(features);
}

export const OWN_VOICE_TEMPLATE_ERROR = '"My own voice" reads variables such as {message} only when you have allowed your voice for other people\'s messages on the Your voice page; otherwise it reads the text with your default voice.';

export function ownVoiceStepError(step) {
    if (!isOwnVoice(step?.voice)) return null;
    if (!String(step?.text ?? '').trim()) return 'enter what your voice should say.';
    return null;
}

export function mayUseOwnVoice({ feature, text, profileOwnerId, voiceOwnerId, viewerTextAllowed = false } = {}) {
    if (NEVER_FEATURES.includes(feature)) return { ok: false, reason: 'a cloned voice never speaks bot replies' };
    const known = feature === FEATURES.AUTOMATION || feature === FEATURES.PREVIEW || VIEWER_TEXT_FEATURES.includes(feature);
    if (!known) return { ok: false, reason: 'not a place this voice may speak' };
    if (!voiceOwnerId || String(profileOwnerId || '') !== String(voiceOwnerId)) return { ok: false, reason: 'only the voice\'s owner can use it, in their own places' };
    const viewerText = VIEWER_TEXT_FEATURES.includes(feature) || (feature === FEATURES.AUTOMATION && hasTemplateVars(text));
    if (viewerText && viewerTextAllowed !== true) return { ok: false, reason: 'the voice\'s owner has not allowed it for other people\'s messages' };
    return { ok: true, reason: null };
}

/** The Discord channel reader: may it read this author's message in this owner's voice? */
export function readerVoiceAllowed({ voiceOwnerId, authorId, viewerTextAllowed = false, ownerManagesGuild = false } = {}) {
    if (!voiceOwnerId) return true;   // a stock voice
    if (String(authorId) === String(voiceOwnerId)) return true;
    return viewerTextAllowed === true && ownerManagesGuild === true;
}

/** Where a voice in piper_models could be picked or heard. */
export const PLACES = Object.freeze({
    CHAT_READER: 'chat_reader',   // a member's message read aloud in a voice channel
    COMMAND: 'tts_command',       // /tools tts
    PREVIEW: 'preview',           // a sample clip on the dashboard
    AI_DJ: 'ai_dj',               // the DJ's own words
    VIEWER_TTS: 'viewer_tts',     // the stream bot reading viewers' text
    ALERT: 'alert',               // the message of a stream alert
});
const SWITCHED_OFF = Object.freeze(['suspended', 'deleted']);

/**
 * May this voice speak here? `voiceOwnerId` is the person it was made from (none: an ordinary voice, always yes),
 * `speakerId` whose words they are, `profileOwnerId` whose stream bot it is. A place that is not listed is refused.
 */
export function personalVoiceMaySpeak({ place = null, voiceOwnerId = null, status = null, speakerId = null, profileOwnerId = null, viewerTextAllowed = false, ownerManagesGuild = false } = {}) {
    const yes = { ok: true, reason: null };
    if (!voiceOwnerId) return yes;
    if (SWITCHED_OFF.includes(status)) return { ok: false, reason: 'it is switched off' };
    if (place === PLACES.CHAT_READER) {
        return readerVoiceAllowed({ voiceOwnerId, authorId: speakerId, viewerTextAllowed, ownerManagesGuild }) ? yes
            : { ok: false, reason: 'they have not allowed it for other people in this server' };
    }
    if (place === PLACES.COMMAND || place === PLACES.PREVIEW) {
        return String(speakerId || '') === String(voiceOwnerId) ? yes : { ok: false, reason: 'only they can use it' };
    }
    if (place === PLACES.VIEWER_TTS || place === PLACES.ALERT) return mayUseOwnVoice({ feature: place, profileOwnerId, voiceOwnerId, viewerTextAllowed });
    return { ok: false, reason: 'it never speaks here' };
}

export const OWN_VOICE_LABEL = 'My own voice';

export function withOwnVoiceOption(catalog, enabled) {
    if (!enabled || !catalog?.actions) return catalog;
    return {
        ...catalog,
        actions: catalog.actions.map((a) => {
            if (a?.type !== 'tts.say') return a;
            return {
                ...a,
                fields: (a.fields || []).map((f) => (f?.name !== 'voice' ? f : {
                    ...f,
                    options: [...(f.options || []).filter((o) => o !== OWN_VOICE_ID), OWN_VOICE_ID],
                    optionLabels: { ...(f.optionLabels || {}), [OWN_VOICE_ID]: OWN_VOICE_LABEL },
                })),
            };
        }),
    };
}

export default { FEATURES, VIEWER_TEXT_FEATURES, NEVER_FEATURES, PLACES, isOwnVoice, hasTemplateVars, viewerTextOn, iSaidOn, ownVoiceStepError, mayUseOwnVoice, readerVoiceAllowed, personalVoiceMaySpeak, withOwnVoiceOption, OWN_VOICE_TEMPLATE_ERROR, OWN_VOICE_LABEL };
