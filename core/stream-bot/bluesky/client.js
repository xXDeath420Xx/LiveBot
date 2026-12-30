/*
 * Stream bot, Bluesky: the calls to a streamer's own account, signed in with an app password (which cannot change the account itself).
 * AT Protocol, com.atproto.* on the server that keeps the account; docs read 2026-12-29 (bsky.network/docs, github.com/bluesky-social/atproto).
 *
 *   createBlueskyClient({ get, post })              get/post: utils/safe-fetch.js, because the account's server is the streamer's choice
 *     signIn(handle or did, password) → session     { did, handle, server, auth, access, refresh }
 *     refresh(session) → session                    signOut(session)
 *     call(session, method, body)                   → the answer; body an object, or { bytes, type } for a picture
 *   Throws BlueskyError with plain words: 'account' (unknown), 'password' (not accepted), 'expired' (refresh or sign in again), 'changed'
 *   (somebody else wrote the record since), 'busy' (429), 'down' (no answer), 'refused'.
 *   richText(text) → { text, facets }               300 signs at most; links and hashtags can be clicked, @names stay text: nobody is notified
 *
 * Accounts on Bluesky's own servers (*.host.bsky.network) sign in at bsky.social, all others at their server.
 * Tested in tests/stream-bot-bluesky.test.js.
 */
import { publicFetch, publicPost } from '../../../utils/safe-fetch.js';

const PUBLIC = 'https://public.api.bsky.app/xrpc';
const DID = /^did:(?:plc|web):[A-Za-z0-9.%_:-]{1,200}$/;
export const POST_SIGNS = 300;

export class BlueskyError extends Error {
    constructor(code, message) { super(message); this.name = 'BlueskyError'; this.code = code; }
}
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
const down = () => new BlueskyError('down', 'Bluesky did not answer. Try again in a minute.');

export function createBlueskyClient({ get = publicFetch, post = publicPost } = {}) {
    async function read(url) {
        let r;
        try { r = await get(url, { timeoutMs: 10_000, maxBytes: 256 * 1024 }); } catch { throw down(); }
        if (r.status >= 500) throw down();
        return r.ok ? parse(await r.text()) : null;
    }
    async function send(url, { token = null, body = null } = {}) {
        const bytes = body?.bytes;
        let r;
        try {
            r = await post(url, { timeoutMs: 20_000, body: bytes || (body ? JSON.stringify(body) : ''),
                headers: { Accept: 'application/json', ...(body ? { 'Content-Type': bytes ? body.type : 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
        } catch { throw down(); }
        const data = parse(r.text) || {};
        if (r.ok) return data;
        if (r.status === 429) throw new BlueskyError('busy', 'Bluesky asks to wait a while before the next try.');
        if (r.status >= 500) throw down();
        if (['AccountTakedown', 'AccountDeactivated', 'AccountSuspended'].includes(data.error)) throw new BlueskyError('password', 'Bluesky has switched this account off.');
        if (data.error === 'InvalidSwap') throw new BlueskyError('changed', 'It was changed on Bluesky in the meantime.');
        if (r.status === 401 || ['ExpiredToken', 'InvalidToken'].includes(data.error)) throw new BlueskyError('expired', 'The Bluesky sign-in ran out.');
        throw new BlueskyError('refused', `Bluesky refused it${data.message ? `: ${String(data.message).slice(0, 200)}` : '.'}`);
    }

    /** Which account that is, and the server that keeps it. */
    async function find(name) {
        const did = DID.test(name) ? name : (await read(`${PUBLIC}/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(name)}`))?.did;
        const doc = DID.test(String(did)) ? await read(did.startsWith('did:plc:') ? `https://plc.directory/${did}` : `https://${decodeURIComponent(did.slice(8).split(':')[0])}/.well-known/did.json`) : null;
        const endpoint = (Array.isArray(doc?.service) ? doc.service : []).find((s) => String(s?.id).endsWith('#atproto_pds'))?.serviceEndpoint;
        if (!endpoint) throw new BlueskyError('account', `Bluesky does not know ${DID.test(name) ? 'this account any more' : `@${name}`}. Check the name, such as maple.bsky.social.`);
        let server;
        try { server = new URL(String(endpoint)); } catch { throw new BlueskyError('account', 'The server of that Bluesky account has no valid address.'); }
        return { did, server: server.origin, auth: server.hostname.endsWith('.host.bsky.network') ? 'https://bsky.social' : server.origin };
    }
    const sessionOf = (where, d) => ({ did: where.did, server: where.server, auth: where.auth, handle: String(d.handle || where.handle || ''), access: d.accessJwt, refresh: d.refreshJwt });

    return {
        async signIn(name, password) {
            const where = await find(name);
            try {
                return sessionOf(where, await send(`${where.auth}/xrpc/com.atproto.server.createSession`, { body: { identifier: where.did, password } }));
            } catch (err) {
                throw err.code === 'expired' ? new BlueskyError('password', 'Bluesky did not accept the app password. Make a new one on Bluesky and connect again.') : err;
            }
        },
        refresh: async (s) => sessionOf(s, await send(`${s.auth}/xrpc/com.atproto.server.refreshSession`, { token: s.refresh })),
        signOut: (s) => send(`${s.auth}/xrpc/com.atproto.server.deleteSession`, { token: s.refresh }),
        call: (s, method, body) => send(`${s.server}/xrpc/${method}`, { token: s.access, body }),
    };
}

const LINK = /https?:\/\/[^\s<>"]+[^\s<>"'.,;:!?)\]}]/g;
const TAG = /(?<=^|\s)#(?!\d+(?:\s|$))[^\s#.,;:!?()[\]{}"'<>]{1,64}/gu;

export function richText(raw) {
    const signs = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(String(raw ?? '').replace(/\r\n?/g, '\n').trim())].map((x) => x.segment);
    const text = signs.length > POST_SIGNS ? `${signs.slice(0, POST_SIGNS - 1).join('')}…` : signs.join('');
    const at = (i) => Buffer.byteLength(text.slice(0, i));
    const facet = (m, feature) => ({ index: { byteStart: at(m.index), byteEnd: at(m.index + m[0].length) }, features: [feature] });
    const facets = [...[...text.matchAll(LINK)].map((m) => facet(m, { $type: 'app.bsky.richtext.facet#link', uri: m[0] })),
        ...[...text.matchAll(TAG)].map((m) => facet(m, { $type: 'app.bsky.richtext.facet#tag', tag: m[0].slice(1) }))];
    return { text, facets };
}

export default { createBlueskyClient, BlueskyError, richText, POST_SIGNS };
