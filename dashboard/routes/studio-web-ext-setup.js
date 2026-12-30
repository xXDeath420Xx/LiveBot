/*
 * The CertiFried Twitch extension from version 1.1.0 (SBOT-12): the switches in its config view on Twitch, and what its panel asks
 * first. Both parts next to the game, the leaderboard and text to speech, are off until the streamer switches them on, here or on
 * Studio Web (/studio/web/ext-board, /studio/web/tts). Both places write the same settings (extBoard, ttsPlus).
 *
 *   Panel (any viewer signed in to Twitch)
 *     GET  /stream/bot/api/ext/parts             { board, tts }: which parts this channel shows. The panel asks for nothing else until
 *                                                one of them is on.
 *     GET  /stream/bot/api/ext/tts/last          { last: { name, text } | null, waiting }: the last message sent from a panel that was
 *                                                read on stream, with its sender's name (Twitch rule 7.3)
 *   Config view (the broadcaster's own token only)
 *     GET  /stream/bot/api/ext/setup             the switches and the messages
 *     PUT  /stream/bot/api/ext/setup             { board, tts, approval }: only what is sent changes
 *                                                { example: true | false }: example data for Twitch's reviewers on a channel that is not
 *                                                linked with CertiFried (core/stream-bot/ext-panel/example.js)
 *     POST /stream/bot/api/ext/setup/message     { action: approve | reject | skip, id }; skip without an id stops the one being read
 *
 * No session and no cookie: the extension JWT in Authorization is the credential, checked with the extension secret; the channel and
 * the role come from it, never from the request. CORS for the extension's own origin only (core/stream-bot/ext-panel/request.js).
 * What the broadcaster changes here is in the activity log like a change on the site. Literal paths only; no router.use.
 * Tested in tests/ext-setup.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { createExtVerifier } from '../../core/stream-bot/tts/ext.js';
import { extPreflight, extToken, linkedProfile } from '../../core/stream-bot/ext-panel/request.js';
import { extExample } from '../../core/stream-bot/ext-panel/example.js';
import { boardOf, cleanBoard } from '../../core/stream-bot/ext-board/index.js';
import { APPROVAL, SOURCES, ttsPlusOf } from '../../core/stream-bot/tts/settings.js';
import { withActor } from '../../core/stream-bot/activity/log.js';

const LOG = '[ExtSetup]';
const PARTS_MS = 10_000;
const MESSAGE_ID = /^[a-z0-9]{2,13}$/;
const ACTOR = Object.freeze({ kind: 'owner', id: null, name: 'Twitch, extension settings' });
// What else starts when text to speech as a whole is switched on here (the config view says it before the switch is used).
const SOURCE_NAMES = Object.freeze({ chat: 'the chat command', youtube: 'YouTube chat', bits: 'Bits', tips: 'tips', resub: 'resub messages', kicks: 'KICKs', points: 'channel points' });

/** A queued message as the config view and the panel show it: who sent it and what it says. */
export function messageOf(m) {
    const name = m.user?.name || m.user?.login || 'Somebody';
    const said = `${name} says `;   // tts/index.js puts it in front when names are read
    const text = String(m.display || '');
    return { id: m.id, name, login: m.user?.login && m.user.login !== name.toLowerCase() ? m.user.login : null, text: text.startsWith(said) ? text.slice(said.length) : text, source: m.source, at: m.at };
}
const messagesOf = (v) => ({ review: v.review.map(messageOf), waiting: [...v.held, ...v.waiting].map(messageOf), read: [...v.playing, ...v.recent].slice(0, 5).map(messageOf) });

/** The text to speech settings with the panel switched on or off. Off again leaves the channel as it was before. */
export function withPanelTts(s, on) {
    const others = SOURCES.some((k) => k !== 'extension' && s.sources[k].on);
    return { ...s, enabled: on || (s.enabled && others), sources: { ...s.sources, extension: { ...s.sources.extension, on } } };
}
const alsoStarts = (s) => (s.enabled ? [] : [...SOURCES.filter((k) => SOURCE_NAMES[k] && s.sources[k].on).map((k) => SOURCE_NAMES[k]),
    ...(s.viewerVoice.on ? [`!${s.viewerVoice.command} in your chat, where viewers save a voice`] : [])]);

export function createExtSetupRouter({ getSb = getStreamBot, verifyExt = null, example = extExample, now = () => Date.now(), limits = {} } = {}) {
    const router = express.Router();
    const verify = verifyExt || createExtVerifier();
    const lim = { panel: 60, setup: 90, ...limits };
    const limiter = (max) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false,
        keyGenerator: (req) => `xs:${String(req.headers.authorization || '').slice(-40)}:${req.headers['cf-connecting-ip'] || req.ip}`,
        message: { ok: false, error: 'rate_limited', message: 'Too many tries. Wait a minute.' } });
    const panelLimiter = limiter(lim.panel);
    const setupLimiter = limiter(lim.setup);
    const guard = (fn) => async (req, res) => {
        try { return await fn(req, res); } catch (err) {
            logger.warn(`${LOG} request failed`, { path: req.path, method: req.method, error: err?.message });
            return res.headersSent ? undefined : res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
    };

    router.options(['/stream/bot/api/ext/parts', '/stream/bot/api/ext/tts/last'], extPreflight('GET, OPTIONS'));
    router.options('/stream/bot/api/ext/setup', extPreflight('GET, PUT, OPTIONS'));
    router.options('/stream/bot/api/ext/setup/message', extPreflight('POST, OPTIONS'));

    // ── the panel ──
    const channels = new Map();   // channel id -> what its panel shows, for ten seconds: a raid opens the panel a thousand times at once
    async function shown(channelId) {
        const hit = channels.get(channelId);
        if (hit && now() - hit.at < PARTS_MS) return hit;
        const sb = await getSb();
        const profile = await linkedProfile(sb, channelId);
        const s = ttsPlusOf(profile);
        const v = { at: now(), profileId: profile?.id ?? null, board: !!profile && boardOf(profile).enabled, tts: !!profile && !!sb.tts && s.enabled && s.sources.extension.on, sb };
        if (channels.size >= 5000) channels.clear();
        channels.set(channelId, v);
        return v;
    }
    router.get('/stream/bot/api/ext/parts', panelLimiter, guard(async (req, res) => {
        const t = extToken(req, res, { verify, methods: 'GET, OPTIONS' });
        if (!t) return undefined;
        const v = await shown(t.channelId);
        const room = v.profileId === null ? example.get(t.channelId) : null;
        return res.json(room ? { ok: true, example: true, board: room.on.board, tts: room.on.tts } : { ok: true, board: v.board, tts: v.tts });
    }));
    router.get('/stream/bot/api/ext/tts/last', panelLimiter, guard(async (req, res) => {
        const t = extToken(req, res, { verify, methods: 'GET, OPTIONS' });
        if (!t) return undefined;
        const v = await shown(t.channelId);
        const room = v.profileId === null ? example.get(t.channelId) : null;
        const q = room?.on.tts ? room.view() : v.tts ? v.sb.tts.view(v.profileId) : null;
        const last = q && [...q.playing, ...q.recent].find((m) => m.source === 'extension');
        const { name, text } = last ? messageOf(last) : {};
        return res.json({ ok: true, ...(room ? { example: true } : {}), last: last ? { name, text } : null, waiting: q ? q.review.length + q.held.length + q.waiting.length : 0 });
    }));

    // ── the config view ──
    async function broadcaster(req, res, methods) {
        const t = extToken(req, res, { verify, methods });
        if (!t) return null;
        if (t.role !== 'broadcaster') { res.status(403).json({ ok: false, error: 'not_broadcaster', message: 'Only the streamer can change this.' }); return null; }
        const sb = await getSb();
        const profile = await linkedProfile(sb, t.channelId);
        return { t, sb, profile, room: profile ? null : example.get(t.channelId) };
    }
    const pointsOn = async (sb, profileId) => (await sb.viewers?.service?.settingsFor(profileId).catch(() => null))?.tracking !== false;
    async function setupOf({ t, sb, profile, room }) {
        if (!profile && !room) return { ok: true, linked: false };
        if (room) return { ok: true, linked: false, example: true, board: { on: room.on.board }, tts: { on: room.on.tts, ready: true, approval: room.on.approval, alsoStarts: [], sound: null }, messages: messagesOf(room.view()) };
        const s = ttsPlusOf(profile);
        const login = (await sb.store.listChannels(profile.id).catch(() => [])).find((c) => c.platform === 'twitch' && String(c.platform_user_id) === String(t.channelId))?.login || null;
        return {
            ok: true, linked: true, channel: login, points: await pointsOn(sb, profile.id), board: { on: boardOf(profile).enabled },
            tts: { on: s.enabled && s.sources.extension.on, ready: !!sb.tts, approval: s.review.approval, alsoStarts: alsoStarts(s), sound: sb.community?.media?.pageCount?.(profile.id) ?? 0 },
            messages: sb.tts ? messagesOf(sb.tts.view(profile.id)) : { review: [], waiting: [], read: [] },
        };
    }
    router.get('/stream/bot/api/ext/setup', setupLimiter, guard(async (req, res) => {
        const c = await broadcaster(req, res, 'GET, PUT, OPTIONS');
        return c ? res.json(await setupOf(c)) : undefined;
    }));
    router.put('/stream/bot/api/ext/setup', setupLimiter, express.json({ limit: '1kb' }), guard(async (req, res) => {
        const c = await broadcaster(req, res, 'GET, PUT, OPTIONS');
        if (!c) return undefined;
        const { t, sb, profile } = c;
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const bad = (message) => res.status(400).json({ ok: false, error: 'invalid', message });
        if (['board', 'tts', 'example'].some((k) => b[k] !== undefined && typeof b[k] !== 'boolean') || (b.approval !== undefined && !APPROVAL.includes(b.approval))) return bad('That setting is not known.');
        if (!profile) {
            if (b.example === true) c.room = example.start(t.channelId);
            if (b.example === false) { example.stop(t.channelId); c.room = null; }
            if (!c.room && b.example === undefined) return res.status(409).json({ ok: false, error: 'not_linked', message: 'This channel is not linked with CertiFried yet.' });
            if (c.room) for (const k of ['board', 'tts', 'approval']) if (b[k] !== undefined) c.room.on[k] = b[k];
            return res.json(await setupOf(c));
        }
        if ((b.tts !== undefined || b.approval !== undefined) && !sb.tts) return res.status(503).json({ ok: false, error: 'not_loaded', message: 'Text to speech is starting. Try again in a minute.' });
        await withActor(ACTOR, async () => {
            if (b.board !== undefined) await sb.store.setSettingsKey(profile.id, 'extBoard', cleanBoard({ ...boardOf(profile), enabled: b.board }).value);
            if (b.tts !== undefined || b.approval !== undefined) {
                const s = ttsPlusOf(profile);
                const next = b.tts === undefined ? s : withPanelTts(s, b.tts);
                const saved = await sb.tts.saveSettings(profile, { ...next, review: { ...s.review, approval: b.approval ?? s.review.approval } });
                if (!saved.ok) throw new Error(saved.errors[0]);
            }
        });
        channels.delete(t.channelId);   // the panel shows it on its next look
        return res.json(await setupOf({ ...c, profile: await linkedProfile(sb, t.channelId) }));
    }));
    router.post('/stream/bot/api/ext/setup/message', setupLimiter, express.json({ limit: '1kb' }), guard(async (req, res) => {
        const c = await broadcaster(req, res, 'POST, OPTIONS');
        if (!c) return undefined;
        const { action } = req.body || {};
        const id = MESSAGE_ID.test(String(req.body?.id || '')) ? String(req.body.id) : null;
        if (!['approve', 'reject', 'skip'].includes(action) || (!id && action !== 'skip')) return res.status(400).json({ ok: false, error: 'invalid', message: 'Pick a message.' });
        if (!c.room && !(c.profile && c.sb.tts)) return res.status(409).json({ ok: false, error: 'not_linked', message: 'This channel is not linked with CertiFried yet.' });
        const done = c.room ? c.room.act(action, id) : (await c.sb.tts.control(c.profile, action, { id, by: 'the streamer' })).ok;
        return done ? res.json(await setupOf(c)) : res.status(409).json({ ok: false, error: 'gone', message: 'That message is not waiting any more.' });
    }));

    return router;
}

export default createExtSetupRouter();
