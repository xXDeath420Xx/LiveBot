/*
 * Stream bot, Bluesky: a streamer's own account shows that they are live, and posts for them. Off until they connect the account and switch an
 * automation with one of the two steps (steps.js) on.
 *
 *   createBlueskyService({ store, encryption, client, streamInfo, numbers, media, broadcastOf, getPicture, shrink, now, logger })
 *     view(pid)                       → { connected, handle, refused, badge, lastError }   for the Connections page; never the password
 *     connect(pid, { name, password }) → { ok } | { ok: false, error }                     disconnect(pid)
 *     badge(pid, { platform }, ev) / endBadge(pid) / post(pid, { text, platform, picture, media, once }, ev) → a step's { status, detail }
 *     onEvent(pid, ev)  tick()  start()  stop()
 *
 * The badge is the record app.bsky.actor.status/self with a link to the stream. It is written for an hour and renewed while the stream runs, so it
 * ends by itself when CertiFried cannot end it; it goes when the channel goes offline and comes back when that was a lost connection. Bluesky
 * shows it for Twitch and YouTube, not for Kick. A badge somebody changed or removed on Bluesky meanwhile is left alone (swapRecord).
 *
 * A post is the streamer's words and a card with the title and picture of the stream. Twitch has a picture some minutes after the start, so a
 * post can wait up to five minutes for it. One post for each stream, unless the step says otherwise.
 *
 * Stored in the profile's settings: `bluesky` { did, handle, secret (the app password, encrypted), status, lastError } and `blueskyState` { session
 * (encrypted), badge, waiting, postedFor }. Neither is in the activity log or readable in an export.
 * Tested in tests/stream-bot-bluesky.test.js.
 */
import { BlueskyError, richText } from './client.js';
import { STREAM_BREAK_MS } from '../session.js';

const MINUTE = 60_000;
const BADGE_MINUTES = 60;
const RENEW_MS = 15 * MINUTE;      // with this much left the badge is written again
const PICTURE_WAIT_MS = 5 * MINUTE;
const OFF_MS = 3 * MINUTE;         // the platform says offline for this long: the end was missed
const PICTURE_BYTES = 1_000_000;   // app.bsky.embed.external thumb
const SITE = Object.freeze({ twitch: 'Twitch', youtube: 'YouTube', kick: 'Kick' });
/** Bluesky's own list of sites whose links show as live. */
export const BADGE_SITES = Object.freeze(['twitch', 'youtube']);
export const APP_PASSWORD = /^[a-z0-9]{4}(?:-[a-z0-9]{4}){3}$/;
const NOT_CONNECTED = 'Bluesky is not connected. Connect it under Connections.';

/** The stream's picture, as its platform publishes it; none yet: null. */
const PICTURES = Object.freeze({
    twitch: (l, t) => [`https://static-cdn.jtvnw.net/previews-ttv/live_user_${encodeURIComponent(l.login)}-1280x720.jpg?t=${t}`],
    youtube: (l) => (l.video ? [`https://i.ytimg.com/vi/${l.video}/maxresdefault_live.jpg`, `https://i.ytimg.com/vi/${l.video}/hqdefault_live.jpg`] : []),
    kick: (l) => (/^https:\/\//.test(String(l.thumbnail)) ? [l.thumbnail] : []),
});
const address = (l) => ({ twitch: `https://www.twitch.tv/${l.login}`, kick: `https://kick.com/${l.login}`, youtube: l.video ? `https://www.youtube.com/watch?v=${l.video}` : `https://www.youtube.com/channel/${l.channelId}/live` }[l.platform]);

/** What was typed as the account's name: @maple, maple.bsky.social, a link to the profile, or a did. */
export function accountName(raw) {
    const s = String(raw ?? '').trim().replace(/^https?:\/\/bsky\.app\/profile\//i, '').replace(/^@/, '').replace(/\/.*$/, '');
    if (/^did:(?:plc|web):[A-Za-z0-9.%_:-]{1,200}$/.test(s)) return s;
    const name = s.toLowerCase();
    if (/^[a-z0-9-]{1,63}$/.test(name)) return `${name}.bsky.social`;
    return /^(?=.{3,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(name) ? name : null;
}

export function createBlueskyService({ store, encryption, client, streamInfo, numbers = () => null, media = null, broadcastOf = () => null, getPicture, shrink = async (b) => b, now = () => Date.now(), logger = null }) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotBluesky] ${msg}`, meta); } catch { /* ignore */ } };
    const seal = (v) => JSON.stringify(encryption.encrypt(JSON.stringify(v)));
    const open = (s) => { try { return JSON.parse(encryption.decrypt(JSON.parse(s))); } catch { return null; } };
    const states = new Map();   // profileId → blueskyState
    const queues = new Map();   // profileId → the call under way: a refresh token works once
    let timer = null;

    async function stateOf(pid) {
        if (!states.has(pid)) states.set(pid, (await store.getSettingsKey(pid, 'blueskyState')) || {});
        return states.get(pid);
    }
    const keep = async (pid, change) => {
        const next = { ...(await stateOf(pid)), ...change };
        states.set(pid, next);
        await store.setSettingsKey(pid, 'blueskyState', next);
    };
    const inTurn = (pid, fn) => {
        const p = (queues.get(pid) || Promise.resolve()).catch(() => {}).then(fn);
        queues.set(pid, p);
        return p;
    };

    /** fn(session) with a sign-in that works: the kept one, refreshed, or a new one with the app password. */
    async function signedIn(pid, fn) {
        const account = await store.getSettingsKey(pid, 'bluesky');
        if (!account?.secret) throw new BlueskyError('none', NOT_CONNECTED);
        if (account.status === 'refused') throw new BlueskyError('password', account.lastError);
        const renew = async (old) => {
            try {
                const s = (old && await client.refresh(old).catch((err) => { if (!['expired', 'refused'].includes(err.code)) throw err; return null; })) || await client.signIn(account.did, open(account.secret));
                await keep(pid, { session: seal(s) });
                return s;
            } catch (err) {
                if (['password', 'account'].includes(err.code)) await store.setSettingsKey(pid, 'bluesky', { ...account, status: 'refused', lastError: err.message });
                throw err;
            }
        };
        const kept = open((await stateOf(pid)).session);
        const session = kept || await renew(null);
        try { return await fn(session); } catch (err) {
            if (err.code !== 'expired') throw err;
            return fn(await renew(session));
        }
    }
    /** A step's result from fn, in the profile's turn. */
    const step = (pid, fn) => inTurn(pid, async () => {
        try { return await fn(); } catch (err) {
            if (!(err instanceof BlueskyError)) log('warn', 'failed', { profileId: pid, error: err?.message });
            return { status: err.code === 'none' ? 'skipped' : 'failed', detail: err instanceof BlueskyError ? err.message : 'Something went wrong on our side.' };
        }
    });

    /** The channel a badge or a post leads to: the event's own, else one that is live, else (for a post) the first. */
    async function linkFor(pid, ev, want, sites) {
        const all = (await store.listChannels(pid)).filter((c) => sites.includes(c.platform) && (want === 'event' || c.platform === want));
        const own = all.find((c) => c.platform === ev?.platform && String(c.platform_user_id) === String(ev.channelId));
        let first = null;
        for (const c of own ? [own] : all) {
            const channelId = String(c.platform_user_id);
            if (ev?.type === 'stream.online') streamInfo.forget?.(c.platform, channelId);   // the minute-old answer still says offline
            const info = await streamInfo.get({ profileId: pid, platform: c.platform, channelId });
            const link = { platform: c.platform, channelId, login: c.login, name: c.display_name || c.login, title: info?.title || '', category: info?.category || '', live: !!info?.live || (c === own && ev.type === 'stream.online'),
                video: c.platform === 'youtube' ? broadcastOf(pid, channelId) : null };
            if (link.live) return link;
            first ||= link;
        }
        return first;
    }

    /** The stream's picture as its platform has it now, small enough for Bluesky; null: none yet. */
    async function streamPicture(pid, l) {
        const thumbnail = l.platform === 'kick' ? (await streamInfo.get({ profileId: pid, platform: 'kick', channelId: l.channelId }))?.thumbnail : null;
        for (const url of PICTURES[l.platform]({ ...l, thumbnail }, now())) {
            const r = await getPicture(url).catch(() => null);
            if (r?.ok && r.buffer?.length && !/404_preview/.test(r.url || '')) return r.buffer;   // Twitch's stand-in for "no picture yet"
        }
        return null;
    }
    async function upload(session, buffer) {
        const bytes = buffer && await Promise.resolve(shrink(buffer, PICTURE_BYTES)).catch(() => null);
        if (!bytes?.length || bytes.length > PICTURE_BYTES) return null;
        return (await client.call(session, 'com.atproto.repo.uploadBlob', { bytes, type: 'image/jpeg' })).blob || null;
    }
    const card = (l, thumb) => ({ $type: 'app.bsky.embed.external', external: { uri: address(l), title: (l.title || `${l.name} is live`).slice(0, 300), description: [l.category, `Live on ${SITE[l.platform]}`].filter(Boolean).join(', '), ...(thumb ? { thumb } : {}) } });

    // ── the badge ──
    async function writeBadge(pid, l, before = null) {
        const at = now();
        const pic = await streamPicture(pid, l);
        const r = await signedIn(pid, async (session) => client.call(session, 'com.atproto.repo.putRecord', {
            repo: session.did, collection: 'app.bsky.actor.status', rkey: 'self', ...(before?.cid ? { swapRecord: before.cid } : {}),
            record: { $type: 'app.bsky.actor.status', status: 'app.bsky.actor.status#live', createdAt: new Date(at).toISOString(), durationMinutes: BADGE_MINUTES, embed: card(l, await upload(session, pic)) },
        }));
        await keep(pid, { badge: { platform: l.platform, channelId: l.channelId, cid: r.cid, until: at + BADGE_MINUTES * MINUTE } });
    }
    async function removeBadge(pid) {
        const { badge } = await stateOf(pid);
        if (badge?.cid) {
            await signedIn(pid, (session) => client.call(session, 'com.atproto.repo.deleteRecord', { repo: session.did, collection: 'app.bsky.actor.status', rkey: 'self', swapRecord: badge.cid }))
                .catch((err) => { if (err.code !== 'changed') throw err; });   // not ours any more
        }
        return !!badge?.cid;
    }
    const badge = (pid, { platform = 'event' } = {}, ev = null) => step(pid, async () => {
        const have = (await stateOf(pid)).badge;
        if (ev?.type === 'stream.online' && have?.cid && have.until > now()) return { status: 'skipped', detail: 'the badge is on already' };   // another of your channels went live first
        const l = await linkFor(pid, ev, platform, BADGE_SITES);
        if (!l) return { status: 'skipped', detail: 'Bluesky shows the badge for Twitch and YouTube only, and no such channel is linked' };
        if (!l.live) return { status: 'skipped', detail: `you are not live on ${SITE[l.platform]}` };
        await writeBadge(pid, l);
        return { status: 'ok', detail: `the live badge leads to ${address(l)}` };
    });
    const endBadge = (pid) => step(pid, async () => {
        const was = await removeBadge(pid);
        await keep(pid, { badge: null });
        return was ? { status: 'ok', detail: 'the live badge is gone' } : { status: 'skipped', detail: 'the badge was not on' };
    });

    // ── posts ──
    async function send(pid, { text, link, pic }) {
        const said = richText(text);
        await signedIn(pid, async (session) => client.call(session, 'com.atproto.repo.createRecord', { repo: session.did, collection: 'app.bsky.feed.post',
            record: { $type: 'app.bsky.feed.post', text: said.text, createdAt: new Date(now()).toISOString(), ...(said.facets.length ? { facets: said.facets } : {}), embed: card(link, await upload(session, pic)) } }));
    }
    const post = (pid, { text, platform = 'event', picture: want = 'stream', media: mediaName = '', once = true }, ev = null) => step(pid, async () => {
        if (!(await store.getSettingsKey(pid, 'bluesky'))?.secret) throw new BlueskyError('none', NOT_CONNECTED);
        const link = await linkFor(pid, ev, platform, Object.keys(SITE));
        if (!link) return { status: 'skipped', detail: 'no linked channel to lead to' };
        const goesLive = ev?.type === 'stream.online';
        if (goesLive && !link.live) return { status: 'skipped', detail: `you are not live on ${SITE[link.platform]} yet` };   // its own "went live" comes too
        const stream = (await numbers()?.of(pid).catch(() => null)) || null;
        const start = stream?.live ? stream.start : null;
        const state = await stateOf(pid);
        if (once && start != null && state.postedFor === start) return { status: 'skipped', detail: 'there is a post about this stream already' };
        const pic = want === 'stream' ? await streamPicture(pid, link) : want === 'media' ? await media(pid, mediaName) : null;
        if (goesLive && want === 'stream' && !pic) {
            await keep(pid, { postedFor: start ?? state.postedFor, waiting: { text, link, until: now() + PICTURE_WAIT_MS } });
            return { status: 'ok', detail: `goes out when ${SITE[link.platform]} has a picture of the stream, in five minutes at the latest` };
        }
        await send(pid, { text, link, pic });
        await keep(pid, { postedFor: start ?? state.postedFor });
        return { status: 'ok', detail: `posted${want === 'media' && !pic ? ' without a picture (there is none with that name in your media)' : ''}: ${richText(text).text.slice(0, 200)}` };
    });

    // ── while the stream runs ──
    async function look(pid) {
        const { badge: b, waiting: w } = await stateOf(pid);
        if (w) {
            const pic = await streamPicture(pid, w.link);
            if (pic || now() >= w.until) {
                await keep(pid, { waiting: null });   // before sending: a failure is not tried for ever
                const r = await step(pid, async () => { await send(pid, { text: w.text, link: w.link, pic }); return { status: 'ok', detail: '' }; });
                if (r.status !== 'ok') log('info', 'post failed', { profileId: pid, detail: r.detail });
            }
        }
        if (!b) return;
        if (b.pausedAt) { if (now() - b.pausedAt > STREAM_BREAK_MS) await keep(pid, { badge: null }); return; }
        const info = await streamInfo.get({ profileId: pid, platform: b.platform, channelId: b.channelId });
        if (info && !info.live) {
            if (now() > b.until) await keep(pid, { badge: null });   // it ended by itself
            else if (!b.offAt) await keep(pid, { badge: { ...b, offAt: now() } });
            else if (now() - b.offAt >= OFF_MS) await endBadge(pid);
            return;
        }
        if (b.offAt && info) await keep(pid, { badge: { ...b, offAt: null } });
        if (b.until - now() > RENEW_MS) return;
        await step(pid, async () => {
            const l = await linkFor(pid, { platform: b.platform, channelId: b.channelId }, b.platform, BADGE_SITES);
            try { if (l) await writeBadge(pid, l, b); } catch (err) {
                if (err.code === 'changed') await keep(pid, { badge: null }); else throw err;   // the streamer took it off, or set another
            }
            return { status: 'ok', detail: '' };
        });
    }
    const active = async (pid) => { const s = await stateOf(pid); return !!(s.badge || s.waiting); };

    async function onEvent(pid, ev) {
        if (ev?.test || !['stream.online', 'stream.offline'].includes(ev?.type) || !(states.has(pid) && await active(pid))) return;
        const s = await stateOf(pid);
        const here = (x) => x && x.platform === ev.platform && x.channelId === String(ev.channelId);
        if (ev.type === 'stream.offline') {
            if (here(s.waiting?.link)) await keep(pid, { waiting: null });
            if (here(s.badge) && s.badge.cid) await step(pid, async () => { await removeBadge(pid); await keep(pid, { badge: { platform: s.badge.platform, channelId: s.badge.channelId, pausedAt: now() } }); return { status: 'ok' }; });
        } else if (here(s.badge) && s.badge.pausedAt && now() - s.badge.pausedAt <= STREAM_BREAK_MS) {
            await keep(pid, { badge: null });
            await badge(pid, { platform: s.badge.platform }, ev);
        }
    }
    async function tick() {
        for (const pid of [...states.keys()]) {
            try { if (await active(pid)) await look(pid); } catch (err) { log('warn', 'check failed', { profileId: pid, error: err?.message }); }
        }
    }

    return {
        badge, endBadge, post, onEvent, tick,
        async view(pid) {
            const a = await store.getSettingsKey(pid, 'bluesky');
            const s = a?.secret ? await store.getSettingsKey(pid, 'blueskyState') : null;
            return { connected: !!a?.secret, handle: a?.handle || null, refused: a?.status === 'refused', lastError: a?.lastError || null, badge: !!s?.badge?.cid && s.badge.until > now() };
        },
        async connect(pid, { name, password }) {
            const who = accountName(name);
            if (!who) return { ok: false, error: 'Enter your Bluesky name, such as maple.bsky.social.' };
            const secret = String(password ?? '').trim().toLowerCase();
            if (!APP_PASSWORD.test(secret)) return { ok: false, error: 'That is not an app password. Do not use your normal password: on Bluesky open Settings, Privacy and security, App passwords, and make one. It looks like abcd-efgh-ijkl-mnop.' };
            return inTurn(pid, async () => {
                try {
                    const s = await client.signIn(who, secret);
                    await store.setSettingsKey(pid, 'bluesky', { did: s.did, handle: s.handle, secret: seal(secret), addedAt: new Date(now()).toISOString(), status: 'ok', lastError: null });
                    states.set(pid, {});
                    await keep(pid, { session: seal(s) });
                    return { ok: true, handle: s.handle };
                } catch (err) {
                    if (!(err instanceof BlueskyError)) log('warn', 'connect failed', { error: err?.message });
                    return { ok: false, error: err instanceof BlueskyError ? err.message : 'Something went wrong on our side. Try again.' };
                }
            });
        },
        /** Takes the badge off, ends the sign-in on Bluesky and forgets the password; also when Bluesky does not answer. */
        async disconnect(pid) {
            await endBadge(pid);
            const s = open((await stateOf(pid)).session);
            if (s) await client.signOut(s).catch(() => {});
            states.delete(pid);
            await store.setSettingsKey(pid, 'bluesky', null);
            await store.setSettingsKey(pid, 'blueskyState', null);
        },
        /** After a restart: badges and posts under way go on (profileIds: those with a blueskyState). */
        async start(profileIds = []) {
            if (timer) return;
            timer = setInterval(() => { tick().catch(() => {}); }, MINUTE);
            timer.unref?.();
            for (const pid of profileIds) await stateOf(pid).catch(() => {});
        },
        stop() { clearInterval(timer); timer = null; },
    };
}

export default { createBlueskyService, accountName, APP_PASSWORD, BADGE_SITES };
