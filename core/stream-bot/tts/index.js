/*
 * Stream bot Wave F: text to speech 2 and remote overlay controls (2026-11-23, competitor-gap-analysis.md wave F, gaps #13,
 * #66, #67, #68, #69, #70; wave-f-report.md). Module map:
 *
 *   parse.js     voice tags ("amy: hello") and sound bites ("(airhorn)") with per-message caps (pure)
 *   settings.js  the `ttsPlus` settings: sources and their minimums, premium pricing, caps, review, library (pure)
 *   library.js   the voices on this server with their licences, the streamer's enabled voices and sound bites
 *   queue.js     one queue per channel: hold, moderator review, pause, mute, skip, clear, replay
 *   remote.js    hide / show / reload overlay pages; Studio's 'remote.control' request
 *   steps.js     tts.control, overlay.control, the tts.review trigger          ext.js   the Twitch extension backend (#70)
 *   store.js     saved viewer voices and request bookkeeping (migration 509)  privacy.js  /privacy export and delete
 *
 *   attachTts(box) → service (box.tts), called once from core/stream-bot/index.js build(), after Wave E.
 *     Wraps feed.publish: chat (!tts, !voice, !voices, the moderators' !ttsmod), cheers, tips, resubs, KICKs and channel point
 *     redemptions linked as TTS rewards. Routes the "Speak text on stream" step (community media.say) through the same queue,
 *     so pause, skip and mute cover every message. Answers CertiFried Studio's 'remote.control' (its Stream Deck plugin).
 *
 * Everything new is off until the streamer turns it on (ttsPlus.enabled and each source). Points are the stream bot's own
 * free tally; Bits, tips, resubs and KICKs are only read. YouTube can play TTS (its own free row) but never costs or earns
 * points. Voices are only the Piper and Kokoro voices installed here (library.js); Own voice stays invite-only.
 */
import { ttsPlusOf, cleanTtsPlus, decideSource, needsReview, allowedFor } from './settings.js';
import { parseMessage, usesPremium, withoutPremium, plainText } from './parse.js';
import { voiceCatalog, effectiveLibrary } from './library.js';
import { createTtsQueue } from './queue.js';
import { createOverlayRemote, parseRemote } from './remote.js';
import { ttsSteps, TTS_EVENT_TYPES } from './steps.js';
import { createTtsStore } from './store.js';
import { prepareSpeech } from '../community/speech.js';
import { compileFilter, findEntry } from '../../word-filter-logic.js';

const current = { service: null };
const CATALOG_MS = 60 * 60_000;
const FILTERS = new Map();
const blockFilter = (words) => {
    if (!words?.length) return null;
    const k = words.join('\n');
    if (!FILTERS.has(k)) { if (FILTERS.size > 200) FILTERS.clear(); FILTERS.set(k, compileFilter(words)); }
    return FILTERS.get(k);
};
/** "Cheer100 good luck Corgo50" → "good luck" (cheermotes are a word followed by a number). */
export const stripCheers = (text) => String(text || '').replace(/(^|\s)[A-Za-z]+\d+(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
const isMod = (roles) => (roles || []).some((r) => r === 'broadcaster' || r === 'moderator');

/** "!ttsmod approve 2" → { action: 'approve', n: 2 } ; null when it is not the moderators' command. */
export function parseModCommand(text, command = 'ttsmod') {
    const m = String(text || '').trim().match(/^!([a-z0-9_]{1,20})(?:\s+([a-z]+))?(?:\s+(\d{1,3}))?\s*$/i);
    if (!m || m[1].toLowerCase() !== command) return null;
    const action = (m[2] || 'status').toLowerCase();
    if (!['status', 'pause', 'resume', 'skip', 'mute', 'unmute', 'clear', 'replay', 'approve', 'reject', 'volume'].includes(action)) return { action: 'help' };
    return { action, n: m[3] ? Number(m[3]) : null };
}

export async function attachTts(box, o = {}) {
    const { store, feed, logger, pool, hub } = box;
    const [actionsMod, eventsMod] = await Promise.all([import('../actions.js'), import('../events.js')]);
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotTTS] ${msg}`, meta); } catch { /* ignore */ } };
    const tstore = o.tstore || createTtsStore({ db: pool, prefix: store.prefix || 'stream_bot_' });
    let tablesReady = await tstore.available().catch(() => false);
    const now = o.now || (() => Date.now());
    const media = () => box.community?.media || null;

    // ── profiles and libraries, cached briefly ──
    const profiles = new Map();
    async function profileOf(pid) {
        const hit = profiles.get(Number(pid));
        if (hit && now() - hit.at < 20_000) return hit.p;
        const p = await store.getProfile(Number(pid)).catch(() => null);
        if (profiles.size > 5000) profiles.clear();
        profiles.set(Number(pid), { at: now(), p });
        return p;
    }
    const catalogs = new Map();   // owner -> { at, list }
    async function catalogFor(profile) {
        const k = String(profile?.ownerDiscordId || '');
        const hit = catalogs.get(k);
        if (hit && now() - hit.at < CATALOG_MS) return hit.list;
        const list = o.catalog ? await o.catalog(profile) : await voiceCatalog({ ownerDiscordId: profile?.ownerDiscordId || null }).catch(() => []);
        catalogs.set(k, { at: now(), list });
        return list;
    }
    async function soundsFor(profile) {
        try { return (await box.sounds?.list(profile.id)) || []; } catch { return []; }
    }
    async function libraryFor(profile, s = ttsPlusOf(profile)) {
        return effectiveLibrary(s, await catalogFor(profile), await soundsFor(profile));
    }
    const forget = (pid) => { profiles.delete(Number(pid)); };

    // ── chat replies (YouTube at most once a minute: each line costs part of the daily YouTube allowance) ──
    const ytReplyAt = new Map();
    async function reply(profile, where, text) {
        if (!where?.platform || !['twitch', 'kick', 'youtube'].includes(where.platform)) return;
        if (where.platform === 'youtube') {
            if (now() - (ytReplyAt.get(profile.id) || 0) < 60_000) return;
            ytReplyAt.set(profile.id, now());
        }
        try {
            const chans = await box.io.channelsFor(profile.id);
            const c = chans.find((x) => x.platform === where.platform && String(x.platform_user_id) === String(where.channelId)) || chans.find((x) => x.platform === where.platform);
            if (c) await box.io.sendChat({ profileId: profile.id, platform: c.platform, channelId: c.platform_user_id, login: c.login, text: String(text).slice(0, 400) });
        } catch { /* a reply is best effort */ }
    }
    const raise = (pid, ev) => { try { box.ingest.internal(pid, ev); } catch { /* best effort */ } };

    // ── loyalty points and channel points ──
    const vsvc = () => box.viewers?.service || null;
    async function hold(profile, platform, user, cost, note) {
        const v = vsvc();
        if (!v) return { ok: false, error: 'Loyalty points are not available right now.' };
        const row = await v.ensureViewer(profile.id, { platform, user });
        if (!row) return { ok: false, error: 'CertiFried does not know you yet. Say something in chat first.' };
        const r = await v.changePoints(profile.id, row.id, -cost, { strict: true, kind: 'tts', note: String(note).slice(0, 200), actor: `chat:${user?.login || '?'}` });
        if (r.ok) return { ok: true, viewerId: row.id };
        if (r.error === 'not_enough') return { ok: false, error: `that message costs ${cost.toLocaleString('en-US')} points and you have ${(Number(r.balance) || 0).toLocaleString('en-US')}.` };
        return { ok: false, error: 'your points could not be used just now.' };
    }
    async function settle(pid, it, how, why) {
        const p = it.payment || {};
        const profile = await profileOf(pid);
        if (p.kind === 'points' && how === 'refund' && it.cost > 0 && it.viewerId) {
            const r = await vsvc()?.changePoints(pid, it.viewerId, it.cost, { kind: 'tts', note: `Text to speech refund: ${String(why || '').slice(0, 120)}`, actor: 'stream bot' }).catch(() => null);
            if (!r?.ok) log('warn', 'points refund failed', { profileId: pid });
        }
        if (p.kind === 'channel_points' && p.redemptionId && p.rewardId && !p.autoFulfilled) {
            try {
                if (it.platform === 'kick') await box.control?.kick?.redemption(String(it.channelId), p.redemptionId, how === 'done');
                else await box.control?.twitch?.updateRedemption(pid, { rewardId: p.rewardId, redemptionId: p.redemptionId, status: how === 'done' ? 'FULFILLED' : 'CANCELED' });
            } catch (err) { log('warn', 'redemption update failed', { profileId: pid, error: err?.message }); }
        }
        if (it.reqId && tablesReady) await tstore.setRequest(pid, it.reqId, how === 'done' ? 'played' : 'refunded').catch(() => {});
        if (it.kind === 'say' && how !== 'done') it.done?.({ ok: false, status: 'skipped', detail: `not read: ${why || 'dropped'}` });
        void profile;
    }

    // ── playing a message on the Media Share page ──
    let origSay = null;
    async function play(pid, it) {
        const profile = await profileOf(pid);
        const m = media();
        if (!profile || !m) return { ok: false, detail: 'text to speech is not running yet (restart needed)' };
        if (it.kind === 'say') {
            const r = await (origSay ? origSay(profile, it.sayArgs) : { ok: false, detail: 'not running' });
            it.done?.(r);
            return { ok: r.ok !== false, detail: r.detail };
        }
        // Paid messages wait for a page: with no Media Share source open, they are given back instead of read to nobody.
        if (['points', 'channel_points'].includes(it.payment?.kind) && !m.pageCount?.(pid)) return { ok: false, detail: 'the CertiFried Media Share source is not open in OBS' };
        const s = ttsPlusOf(profile);
        const r = await m.speakParts(profile, it.parts, { maxMs: s.caps.seconds * 1000, msgId: it.id });
        return { ok: !!r.ok, detail: r.detail };
    }

    const queue = o.queue || createTtsQueue({
        play, settle, now, timers: o.timers !== false, log,
        onControl: (pid, action, data) => {
            const m = media();
            if (!m) return;
            if (action === 'clear') m.dropPending?.(pid);
            m.broadcast?.(pid, 'ttsctl', { action, ...data });
        },
        onState: (pid, view) => { media()?.broadcast?.(pid, 'ttsstate', { paused: view.paused, muted: view.muted, waiting: view.waiting.length + view.held.length, review: view.review.length }); },
        onReview: (pid, b) => raise(pid, { platform: 'bot', type: 'tts.review', channelId: null, user: b.user ? { id: null, login: b.user.login, name: b.user.name, roles: [] } : null,
            amount: null, currency: null, message: b.display, raw: null, occurredAt: new Date(now()), dedupeKey: null, metadata: { source: b.source, id: b.id } }),
    });

    // A Media Share page that opens learns whether TTS is paused or muted, and the volume.
    media()?.onAttach?.(async (pid, client) => {
        try {
            const v = queue.view(pid);
            const ts = await media().ttsSettingsOf(pid);
            client.send('ttsstate', { paused: v.paused, muted: v.muted, volume: ts.volume, waiting: v.waiting.length + v.held.length, review: v.review.length });
        } catch { /* best effort */ }
    });

    // ── "Speak text on stream" (community/register.js tts.say) goes through the same queue ──
    const m0 = media();
    if (m0 && typeof m0.say === 'function') {
        origSay = m0.say.bind(m0);
        m0.say = (profile, args = {}) => new Promise((resolve) => {
            const r = queue.add(profile.id, { kind: 'say', source: 'automation', platform: 'bot', user: null, display: String(args.text || '').slice(0, 300), parts: [], payment: { kind: 'free' }, cost: 0,
                sayArgs: args, done: resolve, needsApproval: false, holdSec: 0 });
            if (!r.ok) resolve({ ok: false, status: 'skipped', detail: 'the text to speech queue is full' });
            else if (r.status !== 'waiting' || queue.isPaused(profile.id)) resolve({ ok: true, status: 'queued', detail: 'waiting in the text to speech queue (paused, or other messages first)' });
        });
    } else log('warn', 'community media share is not loaded: the Speak text step bypasses the TTS queue');

    // ── accepting a message ──
    const lastAt = new Map();   // `${pid}:${platform}:${userId}` -> ms (per-viewer cooldown)
    /**
     * a = { source, platform, channelId, user, text, amount, months, rewardId, payment: { kind, rewardId, redemptionId, autoFulfilled } }
     * → { ok, id, status, reason, error, cost }
     */
    async function accept(profile, a) {
        const s = ttsPlusOf(profile);
        const lib = await libraryFor(profile, s);
        const plat = a.platform;
        if (!lib.defaultVoice) return { ok: false, reason: 'no_voice', error: 'no voices are switched on' };
        // the streamer's TTS-only blocklist refuses the whole message
        const bf = blockFilter(s.blockWords);
        if (bf && String(a.text || '').split(/\s+/).some((tok) => tok && findEntry(tok, bf))) return { ok: false, reason: 'blocked', error: 'that message cannot be read' };
        let start = lib.defaultVoice;
        if (s.viewerVoice.on && a.user?.id && tablesReady && plat !== 'bot') {
            const saved = await tstore.getVoice(profile.id, plat, a.user.id).catch(() => null);
            if (saved && lib.enabled(saved.voice)) start = saved.voice;
        }
        let parsed = parseMessage(a.text, { voices: lib.voiceTags, sounds: lib.soundTags, startVoice: start, caps: s.caps });
        let premium = usesPremium(parsed, lib.isPremium);
        let d = decideSource({ source: a.source, platform: plat, amount: a.amount, months: a.months, rewardId: a.rewardId, premium, s });
        if (!d.ok) return { ok: false, reason: d.reason, error: d.reason };
        if (premium && !d.premiumOk) {
            const fallback = lib.isPremium(lib.defaultVoice) ? (lib.voices.find((v) => v.on && !v.premium)?.id || lib.defaultVoice) : lib.defaultVoice;
            parsed = withoutPremium(parsed, lib.isPremium, fallback);
            premium = false;
            d = decideSource({ source: a.source, platform: plat, amount: a.amount, months: a.months, rewardId: a.rewardId, premium, s });
        }
        // the profanity mask and "a link" (the existing TTS settings) on every speech part
        const ts = await media()?.ttsSettingsOf?.(profile.id).catch(() => null);
        const parts = [];
        for (const p of parsed.parts) {
            if (p.kind === 'sound') { parts.push(p); continue; }
            const t = prepareSpeech(p.text, { mask: ts?.mask !== false, words: ts?.words || [], maxChars: 500 });
            if (t) parts.push({ ...p, text: t });
        }
        if (!parts.some((p) => p.kind === 'speech') && !parts.some((p) => p.kind === 'sound')) return { ok: false, reason: 'empty', error: 'there is nothing to read' };
        const name = a.user?.name || a.user?.login || null;
        if (s.readNames && name && a.source !== 'automation') parts.unshift({ kind: 'speech', voice: lib.defaultVoice, text: prepareSpeech(`${name} says`, { mask: true, maxChars: 80 }) });
        // loyalty points are held now and given back if the message is not read
        let viewerId = null;
        const cost = plat === 'youtube' ? 0 : d.cost;   // YouTube never costs points
        let payment = a.payment || { kind: cost > 0 ? 'points' : ['bits', 'tips', 'resub', 'kicks'].includes(a.source) ? 'event' : 'free' };
        if (cost > 0) {
            const h = await hold(profile, plat, a.user, cost, `Text to speech${premium ? ' (featured voice or sound bite)' : ''}`);
            if (!h.ok) return { ok: false, reason: 'points', error: h.error };
            viewerId = h.viewerId;
            payment = { kind: 'points' };
        }
        const item = {
            source: a.source, platform: plat, channelId: a.channelId || null, user: a.user || null, display: plainText({ parts }).slice(0, 500), parts, payment, cost, viewerId,
            premium, needsApproval: a.source !== 'automation' && needsReview(s.review, a.user?.roles || []), holdSec: a.source === 'automation' ? 0 : s.review.holdSec,
        };
        if (tablesReady && ['points', 'channel_points'].includes(payment.kind)) {
            item.reqId = await tstore.addRequest(profile.id, { platform: plat, channelId: a.channelId, user: a.user, viewerId, source: a.source, payment, cost }).catch(() => null);
        }
        const r = queue.add(profile.id, item);
        if (!r.ok) {
            await settle(profile.id, { ...item, id: null }, 'refund', 'the queue is full');
            return { ok: false, reason: 'full', error: 'the text to speech queue is full' };
        }
        return { ok: true, id: r.id, status: r.status, cost, premium, downgraded: !!parsed.downgraded };
    }

    // ── moderator controls (chat, Studio Web, Studio, steps) ──
    async function control(profile, action, { value = null, id = null, n = null, by = 'a moderator' } = {}) {
        const pid = profile.id;
        const pick = (status) => (id ? { id } : n ? queue.nth(pid, n, status) : queue.nth(pid, 1, status));
        switch (action) {
            case 'pause': queue.pause(pid); return { ok: true, detail: 'Text to speech paused.' };
            case 'resume': queue.resume(pid); return { ok: true, detail: 'Text to speech resumed.' };
            case 'mute': queue.mute(pid); return { ok: true, detail: 'Text to speech muted.' };
            case 'unmute': queue.unmute(pid); return { ok: true, detail: 'Text to speech unmuted.' };
            case 'skip': { const r = await queue.skip(pid, id); return r.ok ? { ok: true, detail: r.dropped ? 'Message dropped.' : 'Skipped.' } : r; }
            case 'clear': { const r = await queue.clear(pid, by); return { ok: true, detail: `Cleared ${r.cleared} waiting message${r.cleared === 1 ? '' : 's'}.` }; }
            case 'replay': { const r = await queue.replay(pid); return r.ok ? { ok: true, detail: 'Reading the last message again.' } : r; }
            case 'approve': case 'reject': {
                const it = pick('review') || (action === 'reject' ? pick('held') : null);
                if (!it) return { ok: false, error: 'No message is waiting for a moderator.' };
                const r = action === 'approve' ? await queue.approve(pid, it.id, by) : await queue.reject(pid, it.id, by);
                return r.ok ? { ok: true, detail: action === 'approve' ? 'Approved.' : 'Turned down; anything it cost was given back.' } : r;
            }
            case 'volume': {
                const v = Math.round(Number(value));
                if (!(v >= 0 && v <= 100)) return { ok: false, error: 'The volume is a number from 0 to 100.' };
                const m = media();
                if (!m) return { ok: false, error: 'text to speech is not running yet' };
                const ts = await m.ttsSettingsOf(pid);
                await m.saveTtsSettings(pid, { ...ts, volume: v });
                m.broadcast?.(pid, 'ttsctl', { action: 'volume', value: v });
                return { ok: true, detail: `Volume ${v}.` };
            }
            case 'status': {
                const v = queue.view(pid);
                return { ok: true, detail: `Text to speech is ${v.paused ? 'paused' : 'on'}${v.muted ? ' and muted' : ''}: ${v.waiting.length + v.held.length} waiting, ${v.review.length} for review.` };
            }
            default: return { ok: false, error: 'unknown' };
        }
    }

    // ── overlay remote controls ──
    const remote = createOverlayRemote({ log });
    const ovc = box.overlays?.service || null;
    if (ovc?.use) ovc.use(remote.plugin);
    else log('warn', 'the overlay service has no plugin hook: remote overlay controls are off');
    async function overlayControl(profile, overlayId, action) {
        const row = await box.overlays?.ostore?.get?.(profile.id, Number(overlayId)).catch(() => null);
        if (!row || (row.profileId != null && Number(row.profileId) !== Number(profile.id))) return { ok: false, error: 'That overlay is not one of yours.' };
        const r = remote.control(row, action);
        return r.ok ? { ...r, name: row.name || null } : r;
    }

    // ── chat commands ──
    async function onChat(profile, pub) {
        const text = String(pub.message || '').trim();
        if (!text.startsWith('!')) return;
        const s = ttsPlusOf(profile);
        const user = pub.user || {};
        const where = { platform: pub.platform, channelId: pub.channelId };
        const word = (text.match(/^!([a-z0-9_]{1,20})/i) || [])[1]?.toLowerCase();
        if (!word) return;
        // the moderators' command
        if (word === s.modCommand && s.enabled) {
            if (!isMod(user.roles)) return;
            const mc = parseModCommand(text, s.modCommand);
            if (!mc) return;
            if (mc.action === 'help') { await reply(profile, where, `@${user.name || 'mod'} !${s.modCommand} pause, resume, skip, mute, unmute, clear, replay, approve [n], reject [n], volume <0-100>, status`); return; }
            const r = await control(profile, mc.action, { n: mc.n, value: mc.n, by: user.name || 'a moderator' });
            await reply(profile, where, `@${user.name || 'mod'} ${r.ok ? r.detail : r.error}`);
            return;
        }
        // a viewer's saved voice
        if (s.enabled && s.viewerVoice.on && (word === s.viewerVoice.command || word === `${s.viewerVoice.command}s`)) {
            const lib = await libraryFor(profile, s);
            const tags = lib.voices.filter((v) => v.on).map((v) => v.tag);
            const guide = guideUrl(profile);
            if (word === `${s.viewerVoice.command}s`) { await reply(profile, where, `Voices: ${tags.slice(0, 20).join(', ')}${tags.length > 20 ? '…' : ''}${guide ? ` · ${guide}` : ''}`); return; }
            if (!tablesReady) { await reply(profile, where, `@${user.name} saved voices start after the next CertiFried update.`); return; }
            if (!user.id) return;
            const arg = text.split(/\s+/)[1]?.toLowerCase() || '';
            if (!arg) {
                const saved = await tstore.getVoice(profile.id, pub.platform, user.id).catch(() => null);
                const tag = saved && lib.enabled(saved.voice) ? lib.tagOf(saved.voice) : null;
                await reply(profile, where, `@${user.name} ${tag ? `your voice is ${tag}` : `you use the default voice (${lib.tagOf(lib.defaultVoice) || 'none'})`}. Change it with !${s.viewerVoice.command} <name>.`);
                return;
            }
            if (['off', 'default', 'reset', 'clear'].includes(arg)) { await tstore.clearVoice(profile.id, pub.platform, user.id).catch(() => 0); await reply(profile, where, `@${user.name} back to the default voice.`); return; }
            const id = lib.byTag(arg);
            if (!id) { await reply(profile, where, `@${user.name} there is no voice called ${arg.slice(0, 24)}. Type !${s.viewerVoice.command}s for the list.`); return; }
            await tstore.setVoice(profile.id, { platform: pub.platform, userId: user.id, login: user.login, voice: id });
            await reply(profile, where, `@${user.name} your messages will be read as ${arg}${lib.isPremium(id) ? ' (a featured voice; it may cost more)' : ''}.`);
            return;
        }
        // !tts
        if (word !== s.sources.chat.command || !s.enabled) return;
        const yt = pub.platform === 'youtube';
        const row = yt ? s.sources.youtube : s.sources.chat;
        if (!row.on) return;
        if (!allowedFor(row.who, user.roles)) return;
        const body = text.slice(word.length + 1).trim();
        if (!body) { await reply(profile, where, `@${user.name} type your message after !${word}.`); return; }
        // feature bans and the participation gate (Wave B)
        const mod = box.moderation;
        if (mod?.settings) {
            try {
                const ms = mod.settings(profile);
                const { bannedFrom } = await import('../moderation/viewer-rules.js');
                if (bannedFrom(ms, pub.platform, user, 'tts')) return;
                if (ms.gate?.on && mod.rules?.gate) { const g = await mod.rules.gate(profile, ms, { platform: pub.platform, user, live: true }); if (g?.blocked) return; }
            } catch { /* the rules never stop a message on their own error */ }
        }
        const key = `${profile.id}:${pub.platform}:${user.id}`;
        if (!isMod(user.roles) && now() - (lastAt.get(key) || 0) < row.cooldownSec * 1000) return;
        lastAt.set(key, now());
        if (lastAt.size > 20000) lastAt.clear();
        const r = await accept(profile, { source: yt ? 'youtube' : 'chat', platform: pub.platform, channelId: pub.channelId, user, text: body });
        if (!r.ok) {
            const why = { points: r.error, blocked: 'that message cannot be read.', full: 'the queue is full, try again in a minute.', no_voice: null, empty: null, off: null, youtube: null }[r.reason];
            if (why) await reply(profile, where, `@${user.name} ${why}`);
            return;
        }
        if (r.status === 'review') await reply(profile, where, `@${user.name} your message is waiting for a moderator${r.cost ? ` (${r.cost.toLocaleString('en-US')} points held; given back if it is not read)` : ''}.`);
        else if (r.cost) await reply(profile, where, `@${user.name} read soon for ${r.cost.toLocaleString('en-US')} points${r.downgraded ? ' (in a standard voice)' : ''}.`);
    }

    function guideUrl(profile) {
        const pp = profile?.settings?.publicPage;
        return ttsPlusOf(profile).enabled && pp?.public === true && /^[A-Za-z0-9_-]{16}$/.test(String(pp.key || '')) ? `${process.env.DASHBOARD_URL || 'https://certifriedmultitool.com'}/stream/bot/page/${pp.key}/tts` : null;
    }

    // ── what the live feed publishes ──
    async function onPublish(pid, pub) {
        if (!pub || pub.test) return;
        const profile = await profileOf(pid);
        if (!profile?.enabled) return;
        if (pub.type === 'chat' && pub.metadata?.echo === true) return;   // sent by CertiFried (ingest.js): never a TTS command
        if (pub.type === 'chat' && pub.message && ['twitch', 'kick', 'youtube'].includes(pub.platform)) { await onChat(profile, pub); return; }
        if (!ttsPlusOf(profile).enabled) return;
        const base = { platform: pub.platform, channelId: pub.channelId, user: pub.user || null };
        if (pub.type === 'cheer' && pub.platform === 'twitch') await accept(profile, { ...base, source: 'bits', amount: pub.amount, text: stripCheers(pub.message) });
        else if (pub.type === 'tip' && pub.platform !== 'youtube' && pub.message) await accept(profile, { ...base, source: 'tips', amount: pub.amount, text: pub.message });
        else if (pub.type === 'resub' && pub.message) await accept(profile, { ...base, source: 'resub', months: Number(pub.metadata?.months) || Number(pub.amount) || 0, text: pub.message });
        else if (pub.type === 'kicks.gifted' && pub.platform === 'kick' && pub.message) await accept(profile, { ...base, source: 'kicks', amount: pub.amount, text: pub.message });
        else if (pub.type === 'redemption' && ['twitch', 'kick'].includes(pub.platform)) {
            const m = pub.metadata || {};
            if (!m.redemptionId || !pub.message) return;
            const status = String(m.status || '').toLowerCase();
            const r = await accept(profile, { ...base, source: 'points', rewardId: String(m.rewardId || ''), text: pub.message,
                payment: { kind: 'channel_points', rewardId: String(m.rewardId || ''), redemptionId: String(m.redemptionId), autoFulfilled: status === 'fulfilled' } });
            // A linked reward whose message could not be accepted (blocked, empty, full) is cancelled, so the viewer gets the points back.
            if (!r.ok && !['not_linked', 'off'].includes(r.reason) && status !== 'fulfilled') {
                await settle(pid, { platform: pub.platform, channelId: pub.channelId, payment: { kind: 'channel_points', rewardId: String(m.rewardId || ''), redemptionId: String(m.redemptionId) } }, 'refund', r.error);
            }
        }
    }
    const publish = feed.publish.bind(feed);
    feed.publish = (profileId, ev) => {
        publish(profileId, ev);
        onPublish(profileId, ev).catch((err) => log('debug', 'publish hook failed', { error: err?.message }));
    };

    // ── CertiFried Studio's 'remote.control' (its Stream Deck plugin) ──
    async function onStudioRequest(conn, method, params = {}) {
        const pid = Number(conn.profileId);
        const profile = await profileOf(pid);
        if (!profile) return { ok: false, error: 'no_profile' };
        const p = parseRemote(params);
        if (!p.ok) throw Object.assign(new Error('Bad parameters'), { code: 'bad_params' });
        if (p.what === 'tts') {
            const r = await control(profile, p.action, { value: p.value, by: 'CertiFried Studio' });
            const v = queue.view(pid);
            return { ok: r.ok, message: r.detail || r.error || null, state: { paused: v.paused, muted: v.muted, waiting: v.waiting.length + v.held.length, review: v.review.length } };
        }
        const r = await overlayControl(profile, p.overlay, p.action);
        if (!r.ok) throw Object.assign(new Error(r.error), { code: 'not_found' });
        return { ok: true, state: { overlay: p.overlay, hidden: r.hidden, pages: r.pages } };
    }
    const prev = typeof hub?.handler === 'function' ? hub.handler('onRequest') : null;
    hub?.use?.({ onRequest: (conn, method, params) => (method === 'remote.control' ? onStudioRequest(conn, method, params)
        : prev ? prev(conn, method, params) : Promise.reject(Object.assign(new Error('Unknown method'), { code: 'unknown_method' }))) });

    // ── registration ──
    for (const def of ttsSteps({ service: () => current.service })) actionsMod.registerActionType(def);
    for (const def of TTS_EVENT_TYPES) eventsMod.registerEventType(def);
    box.ingest?.allowInternal?.('tts.review', { store: false });

    // ── the service the Studio Web routes use ──
    async function saveSettings(profile, input) {
        const v = cleanTtsPlus(input, profile.settings?.ttsPlus || {});
        if (!v.ok) return v;
        await store.setSettingsKey(profile.id, 'ttsPlus', v.value);
        forget(profile.id);
        return v;
    }
    async function tryMessage(profile, text) {
        const lib = await libraryFor(profile);
        const s = ttsPlusOf(profile);
        const parsed = parseMessage(text, { voices: lib.voiceTags, sounds: lib.soundTags, startVoice: lib.defaultVoice, caps: s.caps });
        return { parsed, premium: usesPremium(parsed, lib.isPremium) };
    }
    const service = {
        accept, control, overlayControl, saveSettings, tryMessage, libraryFor, catalogFor, profileOf, forget, guideUrl, remote, queue, store: tstore,
        get tablesReady() { return tablesReady; },
        settings: (profile) => ttsPlusOf(profile),
        view: (pid) => queue.view(pid),
        /** Read a message as the streamer (Studio Web "Try"): the real voices and caps, no cost, no review. */
        async say(profile, text) {
            const r = await accept(profile, { source: 'automation', platform: 'bot', user: null, text: String(text || '').slice(0, 600) });
            return r;
        },
        async start() {
            if (!tablesReady) tablesReady = await tstore.available().catch(() => false);
            if (!tablesReady) return;
            // Requests a restart cut off: give the points back, cancel the redemptions (the messages were never read).
            for (const r of await tstore.interrupted().catch(() => [])) {
                await settle(r.profileId, { ...r, reqId: r.id, viewerId: r.viewerId, cost: r.cost }, 'refund', 'CertiFried restarted before it was read');
            }
        },
        stop() { queue.stop?.(); },
        onStudioRequest,
    };
    current.service = service;
    return service;
}

export default { attachTts, stripCheers, parseModCommand };
