/**
 * Optionally reads a translated voice caption aloud. Decision logic only: the connection, queue and
 * playback are the chat reader's (core/voice-reader-manager.js), so a spoken translation never talks
 * over a read message, and never over music. Pure of static imports; deps are injected in tests.
 */
import { voiceFor } from './langs.js';

export const MAX_PENDING = 5;

async function defaultDeps() {
    const reader = await import('../voice-reader-manager.js');
    // Strict: when the opt-out list never loaded in this process, nothing is spoken.
    const { isOptedOutStrict } = await import('../voice-transcription-manager.js');
    return {
        isMusicBusy: reader.isMusicBusy,
        pending: reader.pendingSpeech,
        speak: reader.speakTextInVoice,
        isOptedOut: isOptedOutStrict,
    };
}

/**
 * Speak `text` (already translated into `lang`) in the voice channel. `detected` is the language the
 * member actually spoke; when it equals `lang` there is nothing to translate and nothing is said.
 * Resolves true only when the text was actually spoken.
 */
export async function speakTranslation({ guild, channel, text, lang, detected = null, authorId = null, deps } = {}) {
    // No Piper voice for this language (Japanese, Thai...): stay silent, never error.
    const voice = voiceFor(lang);
    if (!voice || !guild || !channel || typeof text !== 'string' || !text.trim()) return false;
    if (detected && detected === lang) return false;
    const d = deps ?? await defaultDeps();
    if (authorId && d.isOptedOut?.(authorId)) return false;
    if (d.isMusicBusy(guild)) return false;
    if (d.pending(guild) >= MAX_PENDING) return false;
    return !!(await d.speak({ client: guild.client, guild, channel, text, voice, authorId }));
}
