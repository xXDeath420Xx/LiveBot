/*
 * Public command lists (Nightbot, StreamElements, Moobot) for a connected Twitch channel, read without any sign-in.
 *
 *   fetchPublicLists({ login, twitchUserId }, { fetchImpl, timeoutMs }) →
 *       { nightbot, streamelements, moobot, status: { nightbot, streamelements, moobot } }
 *
 * status is 'found' | 'not_found' | 'unreachable' | 'empty'. The data field is the parsed JSON only when 'found', else null.
 * One bot failing never stops the others. timeoutMs is one deadline per bot (it covers that bot's whole
 * sequence of requests); each body is capped at 2 MB. The caller passes the login
 * and user id of the profile's own connected Twitch channel, never text typed by a user; both are still validated here.
 */
import { LOGIN } from './bot-common.js';
import { ImportError } from './zip.js';

export const PUBLIC_SOURCES = ['nightbot', 'streamelements', 'moobot'];
export const MAX_BODY_BYTES = 2_097_152;
const USER_AGENT = 'CertiFried command import (+https://certifriedmultitool.com)';
const USER_ID = /^\d{1,20}$/;

class NotFound extends Error {}
class Unreachable extends Error {}

/** Read a response body as text, refusing anything over MAX_BODY_BYTES. */
async function readCapped(res) {
    const declared = Number(res.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new Unreachable('too large');
    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let size = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > MAX_BODY_BYTES) { try { await reader.cancel(); } catch { /* already closed */ } throw new Unreachable('too large'); }
            chunks.push(value);
        }
        return Buffer.concat(chunks).toString('utf8');
    }
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) throw new Unreachable('too large');
    return text;
}

/** GET url → parsed JSON before `deadline` (ms epoch, shared by all of one bot's requests). 404 throws NotFound; every other failure throws Unreachable. */
async function getJson(fetchImpl, url, headers, deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Unreachable('timeout');
    const ctrl = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => { ctrl.abort(); reject(new Unreachable('timeout')); }, remaining); });
    const work = (async () => {
        let res;
        try {
            res = await fetchImpl(url, { method: 'GET', headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...headers }, signal: ctrl.signal });
        } catch { throw new Unreachable('network'); }
        if (res.status === 404) throw new NotFound();
        if (!res.ok) throw new Unreachable(`http ${res.status}`);
        const text = await readCapped(res);
        try { return JSON.parse(text); } catch { throw new Unreachable('bad json'); }
    })();
    work.catch(() => {});   // a late failure after the timeout must not become an unhandled rejection
    try { return await Promise.race([work, timeout]); } finally { clearTimeout(timer); }
}

/** Run one bot's lookup; turn its outcome into { status, data }. */
async function settle(run) {
    try {
        const { data, count } = await run();
        return count > 0 ? { status: 'found', data } : { status: 'empty', data: null };
    } catch (e) {
        if (e instanceof NotFound) return { status: 'not_found', data: null };
        return { status: 'unreachable', data: null };
    }
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

export async function fetchPublicLists({ login, twitchUserId } = {}, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
    if (typeof login !== 'string' || !LOGIN.test(login)) throw new ImportError('bad_login', 'That is not a Twitch login.');
    const hasId = twitchUserId !== undefined && twitchUserId !== null && twitchUserId !== '';
    if (hasId && !USER_ID.test(String(twitchUserId))) throw new ImportError('bad_login', 'That is not a Twitch user id.');
    // one deadline per bot: timeoutMs covers that bot's whole sequence of requests
    const bot = (run) => settle(() => {
        const deadline = Date.now() + timeoutMs;
        return run((url, headers = {}) => getJson(fetchImpl, url, headers, deadline));
    });

    const nightbot = () => bot(async (get) => {
        const ch = await get(`https://api.nightbot.tv/1/channels/t/${login}`);
        const id = ch?.channel?._id;
        if (typeof id !== 'string' || !id) throw new NotFound();
        const data = await get('https://api.nightbot.tv/1/commands', { 'Nightbot-Channel': id });
        if (!isObj(data) || !Array.isArray(data.commands)) throw new Unreachable('shape');
        return { data, count: data.commands.length };
    });

    const streamelements = () => bot(async (get) => {
        const ch = await get(`https://api.streamelements.com/kappa/v2/channels/${login}`);
        const id = ch?._id;
        if (typeof id !== 'string' || !/^[A-Za-z0-9]+$/.test(id)) throw new NotFound();
        const data = await get(`https://api.streamelements.com/kappa/v2/bot/commands/${id}/public`);
        if (!Array.isArray(data)) throw new Unreachable('shape');
        return { data, count: data.length };
    });

    const moobot = () => {
        if (!hasId) return Promise.resolve({ status: 'not_found', data: null });
        return bot(async (get) => {
            const data = await get(`https://api.moo.bot/1/channel/public/commands/list?channel=${String(twitchUserId)}`);
            if (isObj(data) && data._error) throw new NotFound();
            if (!isObj(data) || !Array.isArray(data.list)) throw new Unreachable('shape');
            return { data, count: data.list.length };
        });
    };

    const [nb, se, mb] = await Promise.all([nightbot(), streamelements(), moobot()]);
    return {
        nightbot: nb.data, streamelements: se.data, moobot: mb.data,
        status: { nightbot: nb.status, streamelements: se.status, moobot: mb.status },
    };
}
