/*
 * Stream bot Wave C: the Effect board (gap #10), CertiFried's own viewer effect menu. Viewers ask for an effect in chat
 * (!fx key [option] [how many]) or by redeeming the effect's channel point reward; the streamer can test one from Studio Web.
 * Requests wait in one queue per channel and run one at a time; each effect runs the automation the streamer picked, so it can
 * do anything an automation does (overlay, sound, keypress, OBS, VTube Studio, a game server command, an emulator, a game mod).
 *
 *   createBoard(deps) → board
 *     request(profile, r)        r = { platform, channelId, user, key, option, quantity, payment: { kind: 'points'|'channel_points'|'free',
 *                                rewardId?, redemptionId? }, source: 'chat'|'reward'|'studio' } → { ok, id, position, price } | { ok: false, code, message }
 *     view(profile)              queue, running, prices, cooldowns, game state, for Studio Web and the public page
 *     pump(profile)              start the queue (after a resume)
 *     refund(profile, id, by)    a waiting request (taken out of the queue) or one that ran in the last 72 hours (loyalty points only)
 *     replay(profile, id, by)    run a logged request again, free
 *     clear(profile, by)         refund everything waiting
 *     setGameState(profileId, code, status)   a game mod's menu report (0x80 visible, 0x81 hidden, 0x82 selectable, 0x83 not selectable)
 *     newSession(profileId)      a stream started: per-stream counts start again, rising prices go back to their base
 *     recover(profileOf)         after a restart: requests that were waiting or running are refunded
 *     priceNow(profileId, effect)
 *   parseRequest(text, command)  → { key, option, quantity } | null   (pure)
 *
 * deps: settingsFor(profile) → { board, effects }; points.charge(profile, req) / points.refund(profile, req) → { ok, error?, viewerId? };
 *   channelPoints.fulfil(profile, req) / channelPoints.cancel(profile, req) → { ok, error? }; runEffect(profile, effect, req) →
 *   { ok, detail, runId? }; log: { add, update, interrupted, get } (store.js; optional); reply(profile, req, text); raise(profileId, ev);
 *   isLive(profile) → bool; now(); sleep(ms); rng().
 *
 * Money: loyalty points are held when a request is accepted (taken from the viewer's balance at once), kept when the effect
 * runs, and given back when it fails, is refused by the game, is refunded by the streamer or was cut off by a restart. Channel
 * point redemptions stay UNFULFILLED in Twitch's or Kick's queue until the effect ran (then fulfilled) or failed (then
 * cancelled, which returns the viewer's channel points). YouTube viewers never spend or earn points: their requests are
 * refused with the reason; they can still see the board.
 */
import { RANDOM_KEYS, EFFECT_LIMITS } from './settings.js';

export const REFUND_WINDOW_MS = 72 * 3600_000;
export const PRICE_CAP = 10;   // a rising price stops at ten times its base
export const STATUS = Object.freeze({ visible: 0x80, hidden: 0x81, selectable: 0x82, unselectable: 0x83 });
export const YT_EFFECTS_REPLY = 'The Effect board uses points, which YouTube viewers do not earn or spend here (YouTube does not allow rewards for watching or chatting). You can still watch the board.';

const isMod = (u) => (u?.roles || []).some((r) => r === 'moderator' || r === 'broadcaster');

/** "!fx spawn creeper 3" → { key: 'spawn', option: 'creeper', quantity: 3 }. The quantity is a last word that is a number (or x3). */
export function parseRequest(text, command = 'fx') {
    const t = String(text || '').trim();
    const m = t.match(/^!([a-z0-9]{1,20})(?:\s+(.*))?$/i);
    if (!m || m[1].toLowerCase() !== String(command).toLowerCase()) return null;
    const words = String(m[2] || '').trim().split(/\s+/).filter(Boolean);
    if (!words.length) return { key: '', option: '', quantity: 1 };
    const key = words.shift().toLowerCase().slice(0, 20);
    let quantity = 1;
    const last = words[words.length - 1];
    if (last && /^x?\d{1,3}$/i.test(last)) { quantity = Number(last.replace(/^x/i, '')); words.pop(); }
    return { key, option: words.join(' ').slice(0, 40), quantity };
}

export function createBoard({
    settingsFor, points, channelPoints, runEffect, log = null, reply = async () => {}, raise = () => {},
    isLive = async () => true, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), rng = Math.random, logger = null,
} = {}) {
    const states = new Map();   // profileId -> runtime state
    let seq = 0;
    const warn = (msg, meta) => { try { logger?.warn?.(`[StreamBotEffects] ${msg}`, meta); } catch { /* ignore */ } };

    function st(profileId) {
        const id = Number(profileId);
        if (!states.has(id)) states.set(id, { queue: [], running: null, pumping: false, heat: new Map(), lastUse: new Map(), userLast: new Map(), anyUserLast: new Map(), session: new Map(), game: new Map(), recent: [] });
        return states.get(id);
    }

    // ── prices ──
    function heatNow(effect, s, t = now()) {
        const h = s.heat.get(effect.id);
        if (!h) return 0;
        if (!effect.decayMinutes) return h.heat;
        return Math.max(0, h.heat - (t - h.at) / (effect.decayMinutes * 60_000));
    }
    function priceNow(profileId, effect) {
        if (!effect.risePct) return effect.price;
        const p = effect.price * Math.pow(1 + effect.risePct / 100, heatNow(effect, st(profileId)));
        return Math.round(Math.min(p, effect.price * PRICE_CAP));
    }

    // ── game state from a connected game mod ──
    function gameState(s, effect) {
        const g = effect.connectorCode ? s.game.get(effect.connectorCode) : null;
        return { visible: g?.visible !== false, selectable: g?.selectable !== false };
    }
    function setGameState(profileId, code, status) {
        const s = st(profileId);
        const k = String(code || '').slice(0, 64);
        if (!k) return false;
        const g = s.game.get(k) || {};
        const n = Number(status);
        if (n === STATUS.visible) g.visible = true;
        else if (n === STATUS.hidden) g.visible = false;
        else if (n === STATUS.selectable) g.selectable = true;
        else if (n === STATUS.unselectable) g.selectable = false;
        else return false;
        s.game.set(k, g);
        if (s.game.size > 500) s.game.delete(s.game.keys().next().value);
        return true;
    }

    const userKey = (r) => `${r.platform}:${r.user?.id || r.user?.login || '?'}`;
    const refusal = (code, message) => ({ ok: false, code, message });

    /** Is this effect available to this request right now? null, or a refusal. */
    function availability(profileId, board, effect, r, t) {
        const s = st(profileId);
        if (!effect.enabled) return refusal('off', `${effect.name} is switched off right now.`);
        const g = gameState(s, effect);
        if (!g.visible || !g.selectable) return refusal('game_unavailable', `${effect.name} cannot be used in the game right now.`);
        if (r.source === 'studio') return null;
        if (effect.cooldownSeconds) {
            const last = s.lastUse.get(effect.id) || 0;
            const left = Math.ceil((last + effect.cooldownSeconds * 1000 - t) / 1000);
            if (left > 0) return refusal('cooldown', `${effect.name} is cooling down for ${left} s.`);
        }
        if (effect.sessionMax && (s.session.get(effect.id) || 0) >= effect.sessionMax) return refusal('session_max', `${effect.name} has been used ${effect.sessionMax} times this stream, the most allowed.`);
        const uk = userKey(r);
        if (effect.userCooldownSeconds) {
            const last = s.userLast.get(`${effect.id}:${uk}`) || 0;
            const left = Math.ceil((last + effect.userCooldownSeconds * 1000 - t) / 1000);
            if (left > 0) return refusal('user_cooldown', `you can ask for ${effect.name} again in ${left} s.`);
        }
        if (board.userCooldownSeconds) {
            const last = s.anyUserLast.get(uk) || 0;
            const left = Math.ceil((last + board.userCooldownSeconds * 1000 - t) / 1000);
            if (left > 0) return refusal('user_cooldown', `you can ask for another effect in ${left} s.`);
        }
        return null;
    }

    function pickEffect(profileId, board, effects, key, r, t) {
        if (RANDOM_KEYS.includes(key)) {
            if (!board.surprise.on) return { refuse: refusal('unknown', 'The surprise effect is switched off.') };
            const pool = effects.filter((e) => e.pointsOn && !e.options.length && !availability(profileId, board, e, r, t));
            if (!pool.length) return { refuse: refusal('none_available', 'No effect can be picked at random right now.') };
            return { effect: pool[Math.floor(rng() * pool.length) % pool.length], surprise: true };
        }
        const effect = effects.find((e) => e.key === key);
        if (!effect) return { refuse: refusal('unknown', key ? `There is no effect called "${key}".` : 'Name an effect, such as the word next to it on the board.') };
        return { effect };
    }

    async function say(profile, r, text) {
        if (!r.platform || r.source === 'studio') return;
        try { await reply(profile, r, text); } catch { /* best effort */ }
    }

    // ── a request ──
    async function request(profile, r0 = {}) {
        const r = { ...r0, quantity: Math.max(1, Math.round(Number(r0.quantity) || 1)), option: String(r0.option || '').trim(), payment: r0.payment || { kind: 'points' } };
        const { board, effects } = settingsFor(profile);
        const t = now();
        const refuse = async (x) => {
            if (r.payment.kind === 'channel_points' && channelPoints) await channelPoints.cancel(profile, r).catch(() => null);
            if (board.replies && r.source === 'chat') await say(profile, r, `@${r.user?.name || r.user?.login || 'you'} ${x.message}`);
            return x;
        };
        // YouTube viewers can see the board but never spend (or earn) points (youtube/policy.js).
        if (r.platform === 'youtube') {
            if (board.replies && r.source === 'chat') await say(profile, r, YT_EFFECTS_REPLY);
            return refusal('youtube_no_points', YT_EFFECTS_REPLY);
        }
        if (r.source !== 'studio') {
            if (!board.on) return refuse(refusal('closed', 'The Effect board is closed right now.'));
            if (board.paused) return refuse(refusal('paused', 'The Effect board is paused for a moment.'));
            if (board.when === 'live' && !(await isLive(profile).catch(() => true))) return refuse(refusal('offline', 'The Effect board opens when the stream is live.'));
        }
        const s = st(profile.id);
        if (s.queue.length >= board.maxQueue) return refuse(refusal('queue_full', `The queue is full (${board.maxQueue} waiting). Try again in a moment.`));
        // A channel point reward names its effect; chat names it by its word.
        let picked;
        if (r.payment.kind === 'channel_points') {
            const effect = effects.find((e) => (r.platform === 'kick' ? e.kickRewardId : e.twitchRewardId) === String(r.payment.rewardId || ''));
            picked = effect ? { effect } : { refuse: refusal('unknown', 'That reward is not linked to an effect any more.') };
        } else picked = pickEffect(profile.id, board, effects, String(r.key || '').toLowerCase(), r, t);
        if (picked.refuse) return refuse(picked.refuse);
        const effect = picked.effect;
        if (r.payment.kind === 'points' && !effect.pointsOn && !picked.surprise) return refuse(refusal('reward_only', `${effect.name} is only on the channel point reward.`));
        const why = availability(profile.id, board, effect, r, t);
        if (why) return refuse(why);
        if (effect.options.length) {
            const opt = effect.options.find((o) => o.toLowerCase() === r.option.toLowerCase());
            if (!opt) return refuse(refusal('option', `pick one of: ${effect.options.join(', ')}.`.slice(0, 300)));
            r.option = opt;
        } else r.option = '';
        if (r.quantity > effect.maxQuantity) return refuse(refusal('quantity', `${effect.name} goes up to ${effect.maxQuantity} at once.`));
        const price = picked.surprise ? board.surprise.price : priceNow(profile.id, effect) * r.quantity;
        const req = {
            id: null, effectId: effect.id, effectName: effect.name, platform: r.platform || 'bot', channelId: r.channelId || null, user: r.user || null,
            option: r.option, quantity: r.quantity, payment: r.payment.kind === 'points' && price === 0 ? { kind: 'free' } : r.payment, price: r.payment.kind === 'points' ? price : 0,
            source: r.source || 'chat', surprise: !!picked.surprise, at: t, status: 'queued', viewerId: null,
        };
        if (req.payment.kind === 'points') {
            const c = await points.charge(profile, req).catch((err) => ({ ok: false, error: err?.message }));
            if (!c?.ok) return refuse(refusal('points', c?.error || 'You do not have enough points.'));
            req.viewerId = c.viewerId ?? null;
        }
        // Counted now, so a burst of requests cannot pass one cooldown together.
        s.lastUse.set(effect.id, t);
        s.session.set(effect.id, (s.session.get(effect.id) || 0) + req.quantity);
        if (req.source !== 'studio') { s.userLast.set(`${effect.id}:${userKey(r)}`, t); s.anyUserLast.set(userKey(r), t); }
        if (effect.risePct) s.heat.set(effect.id, { heat: heatNow(effect, s, t) + req.quantity, at: t });
        req.id = log ? await Promise.resolve().then(() => log.add(profile.id, req)).catch((err) => { warn('log write failed', { error: err?.message }); return null; }) : null;
        if (req.id == null) req.id = `m${++seq}`;
        s.queue.push(req);
        const position = s.queue.length + (s.running ? 1 : 0);
        if (board.replies && req.source === 'chat') {
            const cost = req.payment.kind === 'points' ? ` for ${price} points` : '';
            await say(profile, r, `@${r.user?.name || r.user?.login || 'you'} ${effect.name}${req.option ? ` (${req.option})` : ''}${req.quantity > 1 ? ` x${req.quantity}` : ''} is queued${cost}${position > 1 ? `, number ${position} in line` : ''}.`);
        }
        pump(profile);
        return { ok: true, id: req.id, position, price, effect: effect.name };
    }

    async function settle(profile, req, ok, detail) {
        req.status = ok ? 'done' : 'refunded';
        req.detail = String(detail || '').slice(0, 300);
        if (ok) {
            if (req.payment.kind === 'channel_points' && channelPoints) {
                const f = await channelPoints.fulfil(profile, req).catch((err) => ({ ok: false, error: err?.message }));
                if (!f?.ok) req.detail = `${req.detail}; could not mark the redemption done: ${f?.error || 'failed'}`.slice(0, 300);
            }
        } else {
            const back = await giveBack(profile, req);
            if (!back.ok) { req.status = 'failed'; req.detail = `${req.detail}; refund failed: ${back.error}`.slice(0, 300); }
        }
        if (log && typeof req.id === 'number') await Promise.resolve().then(() => log.update(profile.id, req.id, { status: req.status, detail: req.detail, runId: req.runId || null, finished: true, refunded: req.status === 'refunded' })).catch(() => {});
        const s = st(profile.id);
        s.recent.unshift({ ...req });
        s.recent.length = Math.min(s.recent.length, 30);
        try {
            raise(profile.id, { platform: req.platform === 'bot' ? 'bot' : req.platform, type: 'effect.done', channelId: req.channelId, user: req.user, amount: req.price || null, currency: req.payment.kind === 'points' ? 'points' : null,
                message: req.effectName, metadata: { effect: req.effectName, effectId: req.effectId, option: req.option, quantity: req.quantity, status: req.status, payment: req.payment.kind, detail: req.detail },
                raw: null, occurredAt: new Date(now()), dedupeKey: null, internal: true });
        } catch { /* best effort */ }
    }

    /** Points back to the viewer (held loyalty points) or the redemption cancelled (Twitch / Kick return the channel points). */
    async function giveBack(profile, req) {
        if (req.payment.kind === 'points' && req.price > 0) return points.refund(profile, req).catch((err) => ({ ok: false, error: err?.message }));
        if (req.payment.kind === 'channel_points' && channelPoints) return channelPoints.cancel(profile, req).catch((err) => ({ ok: false, error: err?.message }));
        return { ok: true };
    }

    function pump(profile) {
        const s = st(profile.id);
        if (s.pumping) return;
        s.pumping = true;
        (async () => {
            try {
                for (;;) {
                    const { board, effects } = settingsFor(profile);
                    if (board.paused || !s.queue.length) break;
                    const req = s.queue.shift();
                    s.running = req;
                    req.status = 'running';
                    if (log && typeof req.id === 'number') await Promise.resolve().then(() => log.update(profile.id, req.id, { status: 'running' })).catch(() => {});
                    const effect = effects.find((e) => e.id === req.effectId);
                    let out;
                    if (!effect) out = { ok: false, detail: 'the effect was removed before it ran' };
                    else {
                        try { out = await runEffect(profile, effect, req); } catch (err) { out = { ok: false, detail: err?.message || 'failed' }; }
                    }
                    req.runId = out?.runId || null;
                    await settle(profile, req, !!out?.ok, out?.detail || (out?.ok ? 'ran' : 'failed'));
                    s.running = null;
                    const hold = Math.max(effect?.durationSeconds || 0, board.gapSeconds || 0);
                    if (hold && s.queue.length) await sleep(hold * 1000);
                }
            } catch (err) {
                warn('queue stopped', { profileId: profile.id, error: err?.message });
            } finally {
                s.running = null;
                s.pumping = false;
            }
        })();
    }

    async function refund(profile, id, by = 'streamer') {
        const s = st(profile.id);
        const i = s.queue.findIndex((q) => String(q.id) === String(id));
        if (i >= 0) {
            const [req] = s.queue.splice(i, 1);
            await settle(profile, req, false, `refunded by ${by} before it ran`);
            return { ok: req.status === 'refunded', status: req.status, detail: req.detail };
        }
        if (s.running && String(s.running.id) === String(id)) return { ok: false, error: 'It is running now. Refund it once it has finished.' };
        const row = (log ? await Promise.resolve().then(() => log.get(profile.id, id)).catch(() => null) : null) || s.recent.find((x) => String(x.id) === String(id));
        if (!row) return { ok: false, error: 'That request is not in the log.' };
        if (row.status !== 'done') return { ok: false, error: row.status === 'refunded' ? 'It was already refunded.' : 'Only a request that ran can be refunded now.' };
        if (now() - new Date(row.at || row.createdAt || 0).getTime() > REFUND_WINDOW_MS) return { ok: false, error: 'Refunds are possible for 72 hours after a request.' };
        if (row.payment?.kind === 'channel_points') return { ok: false, error: 'Twitch and Kick do not take back channel points once the redemption is done.' };
        if (!(row.price > 0) || row.payment?.kind !== 'points') return { ok: false, error: 'Nothing was paid for this one.' };
        const back = await points.refund(profile, row).catch((err) => ({ ok: false, error: err?.message }));
        if (!back?.ok) return { ok: false, error: back?.error || 'The points could not be given back.' };
        if (log) await Promise.resolve().then(() => log.update(profile.id, row.id, { status: 'refunded', detail: `refunded by ${by} after it ran`, refunded: true })).catch(() => {});
        const mem = st(profile.id).recent.find((x) => String(x.id) === String(row.id));
        if (mem) mem.status = 'refunded';
        return { ok: true, status: 'refunded' };
    }

    async function replay(profile, id, by = 'streamer') {
        const row = (log ? await Promise.resolve().then(() => log.get(profile.id, id)).catch(() => null) : null) || st(profile.id).recent.find((x) => String(x.id) === String(id));
        if (!row) return { ok: false, error: 'That request is not in the log.' };
        if (now() - new Date(row.at || row.createdAt || 0).getTime() > REFUND_WINDOW_MS) return { ok: false, error: 'Requests can be replayed for 72 hours.' };
        const { effects } = settingsFor(profile);
        const effect = effects.find((e) => e.id === row.effectId);
        if (!effect) return { ok: false, error: 'That effect no longer exists.' };
        return request(profile, { platform: 'bot', user: row.user, key: effect.key, option: row.option, quantity: row.quantity, payment: { kind: 'free' }, source: 'studio', replayOf: row.id, by });
    }

    async function clear(profile, by = 'streamer') {
        const s = st(profile.id);
        const list = s.queue.splice(0);
        for (const req of list) await settle(profile, req, false, `refunded by ${by}: the queue was cleared`);
        return { ok: true, refunded: list.length };
    }

    function newSession(profileId) {
        const s = st(profileId);
        s.session.clear();
        s.heat.clear();
    }

    /** After a restart: whatever was waiting or running was cut off. Points go back, redemptions are cancelled. */
    async function recover(profileOf) {
        if (!log?.interrupted) return 0;
        let n = 0;
        for (const row of (await Promise.resolve().then(() => log.interrupted()).catch(() => [])) || []) {
            const profile = await profileOf(row.profileId).catch(() => null);
            if (!profile) continue;
            await settle(profile, { ...row, status: 'running' }, false, 'cut off by a restart of CertiFried');
            n++;
        }
        return n;
    }

    function view(profile) {
        const s = st(profile.id);
        const { board, effects } = settingsFor(profile);
        const t = now();
        const pub = (q) => q && ({ id: q.id, effect: q.effectName, effectId: q.effectId, option: q.option, quantity: q.quantity, who: q.user?.name || q.user?.login || (q.source === 'studio' ? 'You (test)' : 'someone'),
            platform: q.platform, payment: q.payment?.kind, price: q.price, status: q.status, at: new Date(q.at).toISOString(), detail: q.detail || null });
        return {
            board,
            running: pub(s.running),
            queue: s.queue.map(pub),
            recent: s.recent.slice(0, 15).map(pub),
            effects: effects.map((e) => {
                const g = gameState(s, e);
                const last = s.lastUse.get(e.id) || 0;
                return {
                    id: e.id, key: e.key, name: e.name, description: e.description, price: priceNow(profile.id, e), basePrice: e.price, options: e.options, maxQuantity: e.maxQuantity,
                    enabled: e.enabled, pointsOn: e.pointsOn, reward: !!(e.twitchRewardId || e.kickRewardId), visible: g.visible, selectable: g.selectable,
                    cooldownLeft: e.cooldownSeconds ? Math.max(0, Math.ceil((last + e.cooldownSeconds * 1000 - t) / 1000)) : 0,
                    usedThisStream: s.session.get(e.id) || 0, sessionMax: e.sessionMax,
                };
            }),
        };
    }

    return { request, view, pump, refund, replay, clear, setGameState, newSession, recover, priceNow, _states: states, LIMITS: EFFECT_LIMITS, isMod };
}

export default { createBoard, parseRequest, REFUND_WINDOW_MS, PRICE_CAP, STATUS, YT_EFFECTS_REPLY };
