/*
 * Telling a streamer that a restream destination is not getting their stream. The relay decides when (stream-relay/src/
 * problems.js) and asks through POST /internal/stream-problem; this writes the Discord message, updates it when the
 * destination is back, and sends the short notification to phones that have them on.
 * Turned off on /stream (user preference restreamMessages, on by default).
 */
import logger from '../utils/logger.js';
import { getPreferences } from './user-preferences.js';
import { getPush } from './web-push/index.js';

const PAGE_URL = 'https://certifriedmultitool.com/stream';
const plain = (s, max) => String(s ?? '').replace(/[`*_~|<>@\\\n\r]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const listed = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
const seconds = (ms) => `<t:${Math.floor(ms / 1000)}:t>`;

export function howLong(ms) {
    const s = Math.max(1, Math.round(ms / 1000));
    const [h, m] = [Math.floor(s / 3600), Math.floor((s % 3600) / 60)];
    if (h) return `${h} h${m ? ` ${m} min` : ''}`;
    return m ? `${m} min${m < 5 && s % 60 ? ` ${s % 60} s` : ''}` : `${s} s`;
}

/** What the relay sent, checked: { name, error, downAt, backAt }. */
export function cleanDestinations(list) {
    const time = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
    return (Array.isArray(list) ? list : []).slice(0, 8).map((d) => ({
        name: plain(d?.name || d?.platform, 60) || 'A destination', error: plain(d?.error, 180) || null, downAt: time(d?.downAt), backAt: time(d?.backAt),
    })).filter((d) => d.downAt);
}

/** ffmpeg's last line, as something a person can act on. Anything unknown is shown as it is. */
const REASONS = [
    [/connection refused/i, 'It refused the connection.'],
    [/input\/output error|unauthori[sz]ed|authentication/i, 'It turned the stream away, usually because of a wrong or expired stream key.'],
    [/broken pipe|connection reset|error closing file|end of file/i, 'It closed the connection.'],
    [/timed out|timeout/i, 'It stopped answering.'],
    [/name or service not known|failed to resolve|no route|unreachable/i, 'Its address could not be reached.'],
];
export const reason = (error) => (error ? REASONS.find(([re]) => re.test(error))?.[1] ?? `Last error: \`${error}\`` : '');

export function problemText(destinations) {
    const down = destinations.filter((d) => !d.backAt);
    const title = down.length ? `Your stream is not reaching ${listed(down.map((d) => d.name))}` : 'Your stream reaches every destination again';
    const lines = destinations.map((d) => (d.backAt
        ? `- ${d.name}: connected again after ${howLong(d.backAt - d.downAt)}`
        : `- ${d.name}: not connected since ${seconds(d.downAt)}. ${reason(d.error)}`.trimEnd()));
    return [`**${title}**`, ...lines,
        ...(down.length ? ['', 'CertiFried keeps trying to connect. Your other destinations are not affected. If the stream key is wrong, correct it on the Restream page: the next try uses it.'] : []),
        `-# ${PAGE_URL} (these messages can be turned off there)`].join('\n');
}

/**
 * Send the message, or update the one in `ref`. Resolves to { ref } for the next update, or { ref: null } when nothing was
 * sent (turned off, closed DMs).
 */
export async function tellStreamer({ userId, destinations, ref = null, client = globalThis.botManager?.getDefaultClient?.(), push = getPush, prefs = getPreferences }) {
    const list = cleanDestinations(destinations);
    if (!list.length || (await prefs(userId)).restreamMessages === false) return { ref: null };
    const payload = { content: problemText(list), allowedMentions: { parse: [] } };
    const down = list.filter((d) => !d.backAt).map((d) => d.name);
    if (!ref && down.length) {
        Promise.resolve().then(() => push().notifyUser(String(userId), 'studio', { title: 'Your stream', body: `Not reaching ${listed(down)}`.slice(0, 140), url: '/stream', tag: 'restream' })).catch(() => {});
    }
    try {
        const user = await client.users.fetch(String(userId));
        if (ref) { await (await user.createDM()).messages.edit(ref, payload); return { ref }; }
        return { ref: (await user.send(payload)).id };
    } catch (err) {
        logger.debug(`[Restream] message to the streamer not ${ref ? 'updated' : 'sent'}: ${err.message}`);
        return { ref };
    }
}

export default { tellStreamer, problemText, cleanDestinations, howLong };
