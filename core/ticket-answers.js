/**
 * Form answers in a ticket, and the Twitch-channel check, shared by every place an application opens a ticket:
 * the website page (dashboard/routes/public/stream-team.js) and a ticket panel in Discord
 * (interactions/buttons/ticket_create.js, and the step-by-step flow in interactions/buttons/form_flow.js).
 */
import { resolveStreamerIdentity } from '../utils/platforms/resolve-identity.js';

/**
 * The answers as embed fields: one per question (name = the question, value = the answer), an answer longer than
 * a field continues in the next one, and a full embed (25 fields or about 6000 characters) continues in a new one
 * from makeEmbed(), up to Discord's 10 per message. Used to be one "Form Responses" field: cut at 1024 characters
 * on the website, and on Discord a message Discord refused outright once the answers passed 1024. Returns the
 * embeds to send, `first` included.
 */
export function answerEmbeds(first, responses, makeEmbed) {
    const embeds = [first];
    const size = (e) => (e.data.title || '').length + (e.data.description || '').length
        + (e.data.fields || []).reduce((n, f) => n + f.name.length + f.value.length, 0);
    const add = (name, value) => {
        let e = embeds[embeds.length - 1];
        if ((e.data.fields || []).length >= 25 || size(e) + name.length + value.length > 5800) {
            if (embeds.length >= 10) return false;
            e = makeEmbed();
            embeds.push(e);
        }
        e.addFields({ name, value });
        return true;
    };
    for (const [question, answer] of Object.entries(responses || {})) {
        const name = String(question).slice(0, 250) || 'Question';
        const text = String(answer ?? '').trim() || '(no answer)';
        for (let i = 0; i < text.length; i += 1024) {
            if (!add(i ? `${name.slice(0, 236)} (continued)` : name, text.slice(i, i + 1024))) return embeds;
        }
    }
    return embeds;
}

/** A Twitch login from a URL, @name or bare name, or ''. */
export function parseTwitchHandle(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    // URL form: https://twitch.tv/<name> (optionally with www / query / trailing slash)
    const urlMatch = s.match(/(?:twitch\.tv\/)([A-Za-z0-9_]+)/i);
    if (urlMatch) return urlMatch[1];
    // @name or bare name
    s = s.replace(/^@/, '');
    // Keep only the first token, strip anything non-handle.
    const tokenMatch = s.match(/[A-Za-z0-9_]+/);
    return tokenMatch ? tokenMatch[0] : '';
}

/** The form's Twitch question: the first whose wording mentions Twitch, or null. */
export function twitchQuestion(questions) {
    return (questions || []).find(q => /twitch/i.test(q.question_text || '')) || null;
}

/**
 * Check a Twitch answer names a real channel. Resolves { ok: true, login } with the channel's own spelling, or
 * { ok: false } (blank, unparseable, unknown, or the lookup failed).
 */
export async function checkTwitchAnswer(raw, resolve = resolveStreamerIdentity) {
    const handle = parseTwitchHandle(raw);
    if (!handle) return { ok: false };
    let identity = null;
    try { identity = await resolve('twitch', handle); } catch { identity = null; }
    if (!identity || !identity.platformUserId) return { ok: false };
    return { ok: true, login: identity.canonicalUsername || handle };
}
