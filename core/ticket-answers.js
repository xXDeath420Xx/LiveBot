/**
 * Form answers in a ticket, and the Twitch-channel check, shared by every place an application opens a ticket:
 * the website page (dashboard/routes/public/stream-team.js) and a ticket panel in Discord
 * (interactions/buttons/ticket_create.js, and the step-by-step flow in interactions/buttons/form_flow.js).
 */
import { resolveStreamerIdentity } from '../utils/platforms/resolve-identity.js';
import { embedsOf } from './long-text.js';

/**
 * The answers as embed fields, every one in full: one per question (name = the question, value = the answer), going on in more fields and
 * more embeds from makeEmbed() as needed. `first` is the first of the embeds. messagesOf() (core/long-text.js) then says which of them
 * fit in one message.
 */
export const answerEmbeds = (first, responses, makeEmbed) => embedsOf(first,
    Object.entries(responses || {}).map(([name, answer]) => ({ name, value: String(answer ?? '').trim() || '(no answer)' })), makeEmbed);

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
