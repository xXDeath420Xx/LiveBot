/*
 * Stream bot Wave C: channel points and viewer effects (2026-11-23, competitor-gap-analysis.md wave C, wave-c-report.md).
 * Module map:
 *
 *   settings.js   the `effects`, `rewardRules` and `gameVote` profile settings, cleaned (pure)
 *   board.js      the Effect board: queue, pause, refunds, cooldowns, per-stream limits, rising prices, game-reported state
 *   rewards.js    channel point rewards: create, change, delete (Twitch and Kick), rules that switch them on and off
 *   votes.js      the game vote (!gamevote), with poll events for the poll overlay
 *   steps.js      game.rcon / game.emulator / game.effect (CertiFried Studio), effects.board, rewards.group, youtube.poll(_end)
 *   store.js      stream_bot_effect_requests (migration 506)          privacy.js    /privacy export and delete
 *
 *   attachEffects(box) → service (box.effects), called once from core/stream-bot/index.js build(), after Wave B.
 *     Wraps feed.publish: chat (!fx, !rewards on|off <group>, !gamevote), channel point redemptions linked to an effect,
 *     stream online / offline / title or category changes (reward rules, a new per-stream count). Answers CertiFried Studio's
 *     'games.*' requests (game events from a mod, the mod's menu reports). start(): the minute tick (game votes that end) and
 *     the refund of requests a restart cut off.
 * Nothing here charges money or touches Bits. Loyalty points are the stream bot's own tally; channel points are Twitch's and
 * Kick's. YouTube viewers see the board but never spend or earn points.
 */
import { boardOf, cleanBoard, cleanEffects, rulesOf, cleanRules, cleanVote } from './settings.js';
import { createBoard, parseRequest } from './board.js';
import { createRewardManager, parseRewardsCommand } from './rewards.js';
import { createGameVotes } from './votes.js';
import { createEffectStore } from './store.js';
import { STUDIO_GAME_ACTIONS, serverSteps, EFFECT_EVENT_TYPES } from './steps.js';

const ACK_WAIT_MS = 30_000;
// The registered server steps reach the newest attached service (one per process; tests attach several fake ones).
const current = { service: null, box: null };
const GAME_EVENTS_PER_10S = 20;

/** Every step in an automation, nested ones too. */
function allSteps(list, childLists, out = []) {
    for (const s of Array.isArray(list) ? list : []) {
        if (!s || typeof s !== 'object') continue;
        out.push(s);
        for (const c of childLists(s)) allSteps(c, childLists, out);
    }
    return out;
}

/** box: the stream bot (index.js). o: { estore, now } for tests. */
export async function attachEffects(box, o = {}) {
    const { store, feed, logger, pool, hub } = box;
    const [actionsMod, eventsMod] = await Promise.all([import('../actions.js'), import('../events.js')]);
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotEffects] ${msg}`, meta); } catch { /* ignore */ } };
    const estore = o.estore || createEffectStore({ db: pool, prefix: store.prefix || 'stream_bot_' });
    let tablesReady = await estore.available().catch(() => false);
    const now = o.now || (() => Date.now());

    // ── profiles, cached briefly; the board's own settings are kept fresh by every save ──
    const profiles = new Map();
    async function profileOf(pid) {
        const hit = profiles.get(Number(pid));
        if (hit && now() - hit.at < 20_000) return hit.p;
        const p = await store.getProfile(Number(pid)).catch(() => null);
        if (profiles.size > 5000) profiles.clear();
        profiles.set(Number(pid), { at: now(), p });
        return p;
    }
    const boards = new Map();   // profileId -> { board, effects }
    const settingsFor = (profile) => {
        if (!boards.has(profile.id)) boards.set(profile.id, boardOf(profile));
        return boards.get(profile.id);
    };
    const forget = (pid) => { profiles.delete(Number(pid)); boards.delete(Number(pid)); };
    const channelsOf = (pid) => box.io.channelsFor(pid);
    async function isLive(profile, platform = 'twitch') {
        try { const i = await box.io.streamInfo?.(profile.id, { platform }); return i ? !!i.live : true; } catch { return true; }
    }
    // A YouTube chat line costs part of the daily YouTube allowance: the "points are Twitch and Kick only" answer goes out at most
    // once a minute per profile, however many YouTube viewers type !fx.
    const ytReplyAt = new Map();
    async function reply(profile, req, text) {
        if (!req?.platform || req.platform === 'bot') return;
        if (req.platform === 'youtube') {
            if (now() - (ytReplyAt.get(profile.id) || 0) < 60_000) return;
            ytReplyAt.set(profile.id, now());
        }
        try {
            const chans = await channelsOf(profile.id);
            const c = chans.find((x) => x.platform === req.platform && String(x.platform_user_id) === String(req.channelId)) || chans.find((x) => x.platform === req.platform);
            if (c) await box.io.sendChat({ profileId: profile.id, platform: c.platform, channelId: c.platform_user_id, login: c.login, text: String(text).slice(0, 400) });
        } catch { /* a reply is best effort */ }
    }
    const raise = (pid, ev) => { try { box.ingest.internal(pid, ev); } catch { /* best effort */ } };

    // ── loyalty points: held when a request is accepted, given back on a refund ──
    const vsvc = () => box.viewers?.service || null;
    const points = {
        async charge(profile, req) {
            const v = vsvc();
            if (!v) return { ok: false, error: 'Loyalty points are not available right now.' };
            const row = await v.ensureViewer(profile.id, { platform: req.platform, user: req.user });
            if (!row) return { ok: false, error: 'CertiFried does not know you yet. Say something in chat first.' };
            const r = await v.changePoints(profile.id, row.id, -req.price, { strict: true, kind: 'effect', note: `Effect board: ${req.effectName}${req.quantity > 1 ? ` x${req.quantity}` : ''}`, actor: `chat:${req.user?.login || '?'}` });
            if (r.ok) return { ok: true, viewerId: row.id };
            if (r.error === 'not_enough') return { ok: false, error: `${req.effectName} costs ${req.price.toLocaleString('en-US')} points; you have ${(Number(r.balance) || 0).toLocaleString('en-US')}.` };
            return { ok: false, error: 'Your points could not be used just now.' };
        },
        async refund(profile, req) {
            const v = vsvc();
            if (!v) return { ok: false, error: 'loyalty points are not available' };
            let id = req.viewerId;
            if (!id) id = (await v.ensureViewer(profile.id, { platform: req.platform, user: req.user }))?.id;
            if (!id) return { ok: false, error: 'the viewer record is gone' };
            const r = await v.changePoints(profile.id, id, req.price, { kind: 'effect', note: `Effect board refund: ${req.effectName}`, actor: 'stream bot' });
            return r.ok ? { ok: true } : { ok: false, error: r.error || 'failed' };
        },
    };
    // ── channel points: the redemption stays in the reward queue until the effect ran ──
    const channelPoints = {
        async fulfil(profile, req) { return redemption(profile, req, true); },
        async cancel(profile, req) { return redemption(profile, req, false); },
    };
    async function redemption(profile, req, done) {
        const p = req.payment || {};
        if (!p.redemptionId || !p.rewardId) return { ok: false, error: 'no redemption' };
        if (p.autoFulfilled) return done ? { ok: true } : { ok: false, error: 'the reward skips the request queue, so Twitch or Kick already kept the points' };
        try {
            if (req.platform === 'kick') await box.control?.kick?.redemption(String(req.channelId), p.redemptionId, done);
            else await box.control?.twitch?.updateRedemption(profile.id, { rewardId: p.rewardId, redemptionId: p.redemptionId, status: done ? 'FULFILLED' : 'CANCELED' });
            return { ok: true };
        } catch (err) { return { ok: false, error: String(err?.message || 'failed').slice(0, 200) }; }
    }

    // ── running an effect: its automation, then the answers of whatever it sent to Studio ──
    async function runEffect(profile, effect, req) {
        const automation = await store.getAutomation(profile.id, effect.automationId).catch(() => null);
        if (!automation) return { ok: false, detail: 'its automation no longer exists' };
        const studioSteps = allSteps(automation.actions, actionsMod.childLists).map((s) => actionsMod.actionType(s.type)).filter((d) => d?.target === 'studio');
        for (const d of studioSteps) {
            if (!hub.hasDevice(profile.id, 'studio', d.capability || null)) return { ok: false, detail: `CertiFried Studio is not connected (or too old) for "${d.label}"` };
        }
        const ev = {
            platform: req.platform === 'bot' ? 'bot' : req.platform, type: 'effect.request', channelId: req.channelId, user: req.user, amount: req.price || null,
            currency: req.payment?.kind === 'points' ? 'points' : null, message: req.option || null, raw: null, occurredAt: new Date(now()), dedupeKey: null,
            metadata: { effect: req.effectName, effectId: req.effectId, option: req.option, quantity: req.quantity, payment: req.payment?.kind },
        };
        const vars = { 'args.option': req.option || '', 'args.quantity': String(req.quantity || 1), 'args.effect': req.effectName, 'args.viewer': req.user?.name || req.user?.login || '' };
        const run = await box.engine.runAutomation(profile, automation, ev, { source: 'effect', manual: true, vars });
        if (!run || ['failed', 'skipped', 'partial'].includes(run.status)) {
            const bad = (run?.steps || []).find((s) => s.status === 'failed');
            return { ok: false, runId: run?.runId || null, detail: bad ? `step ${bad.at} failed: ${bad.detail}` : `the automation ${run?.status || 'did not run'}` };
        }
        // Studio and overlays answer each step they carried out; a "no" (or no answer) means the viewer gets their points back.
        const waits = (run.steps || []).filter((s) => s.dispatchId && ['sent', 'queued'].includes(s.status)).map((s) => new Promise((resolve) => {
            let off = () => {};
            const t = setTimeout(() => { off(); resolve({ ok: false, detail: `step ${s.at}: no answer from Studio in ${ACK_WAIT_MS / 1000} s` }); }, ACK_WAIT_MS);
            t.unref?.();
            off = hub.onAck(s.dispatchId, (a) => { clearTimeout(t); resolve(a.status === 'acked' ? { ok: true } : { ok: false, detail: `step ${s.at}: ${a.error || a.status}` }); });
        }));
        for (const w of await Promise.all(waits)) if (!w.ok) return { ok: false, runId: run.runId, detail: w.detail };
        return { ok: true, runId: run.runId, detail: 'ran' };
    }

    const board = createBoard({
        settingsFor, points, channelPoints, runEffect, reply, raise, isLive: (p) => isLive(p), now, logger,
        log: { add: (pid, r) => (tablesReady ? estore.add(pid, r) : null), update: (pid, id, f) => (tablesReady ? estore.update(pid, id, f) : 0),
            get: (pid, id) => (tablesReady ? estore.get(pid, id) : null), interrupted: () => (tablesReady ? estore.interrupted() : []) },
    });
    const rewards = createRewardManager({ twitch: box.control?.twitch, kick: box.control?.kick, channelsOf, logger });
    const votes = createGameVotes({ store, raise, logger,
        say: async (profile, text) => {
            for (const c of (await channelsOf(profile.id)).filter((x) => ['twitch', 'kick', 'youtube'].includes(x.platform))) {
                await box.io.sendChat({ profileId: profile.id, platform: c.platform, channelId: c.platform_user_id, login: c.login, text }).catch(() => null);
            }
        } });

    // ── registration ──
    for (const def of STUDIO_GAME_ACTIONS) actionsMod.registerActionType(def);
    let service = null;
    for (const def of serverSteps({ board: () => current.service, youtube: () => current.box?.youtube?.service || null })) actionsMod.registerActionType(def);
    for (const def of EFFECT_EVENT_TYPES) eventsMod.registerEventType(def);
    // Wave F, desktop half (core/stream-bot/desktop-tools): CertiFried Studio 0.2.23's steps and its 'desktop.chat' request.
    try { await (await import('../desktop-tools/index.js')).attachDesktopTools(box, { actionsMod }); } catch (err) { log('warn', 'wave F desktop tools did not load', { error: err?.message }); }
    box.ingest.allowInternal?.('effect.done', { store: true });
    eventsMod.registerDescriber?.((ev) => {
        if (ev.type === 'effect.done') return `${ev.user?.name || 'Someone'}: ${ev.metadata?.effect || 'an effect'} ${ev.metadata?.status === 'done' ? 'ran' : 'was refunded'}`;
        if (ev.type === 'game.event') return `${ev.metadata?.game || 'Game'}: ${ev.message || 'event'}`;
        return null;
    });

    // ── reward rules ──
    async function applyRules(profile, ctx) {
        const rules = rulesOf(profile);
        if (!rules.rules.length) return [];
        const out = await rewards.applyRules(profile, rules, ctx);
        if (out.some((x) => !x.ok)) log('info', 'reward rule not applied', { profileId: profile.id, failed: out.filter((x) => !x.ok).length });
        return out;
    }
    async function setGroup(profile, group, on) {
        const rules = rulesOf(profile);
        if (!rules.rules.some((r) => r.mode === 'group' && r.group === group)) return { ok: false, error: `No reward is in the group "${group}".` };
        const next = { ...rules, groups: { ...rules.groups, [group]: !!on } };
        await store.setSettingsKey(profile.id, 'rewardRules', next);
        forget(profile.id);
        const out = await rewards.applyRules({ ...profile, settings: { ...profile.settings, rewardRules: next } }, { ...next, rules: next.rules.filter((r) => r.mode === 'group' && r.group === group) }, { groups: next.groups, force: true });
        const bad = out.filter((x) => !x.ok);
        return { ok: true, failed: bad.length, detail: `${group}: ${out.filter((x) => x.ok).length} reward(s) switched ${on ? 'on' : 'off'}${bad.length ? `; ${bad.length} failed: ${bad[0].error}` : ''}` };
    }

    // ── what the live feed publishes ──
    const gameEventTimes = new Map();
    async function onPublish(profileId, pub) {
        if (!pub || pub.test) return;
        const profile = await profileOf(profileId);
        if (!profile?.enabled) return;
        const { board: b } = settingsFor(profile);
        if (pub.type === 'chat' && pub.metadata?.echo === true) return;   // sent by CertiFried (ingest.js): no requests or votes
        if (pub.type === 'chat' && pub.message && ['twitch', 'kick', 'youtube'].includes(pub.platform)) {
            const text = String(pub.message);
            const req = parseRequest(text, b.command);
            if (req && b.on) {
                await board.request(profile, { platform: pub.platform, channelId: pub.channelId, user: pub.user, key: req.key, option: req.option, quantity: req.quantity, payment: { kind: 'points' }, source: 'chat' });
                return;
            }
            const rc = parseRewardsCommand(text);
            if (rc && pub.platform !== 'youtube' && board.isMod(pub.user) && rulesOf(profile).chatToggle) {
                const r = await setGroup(profile, rc.group, rc.on);
                await reply(profile, { platform: pub.platform, channelId: pub.channelId }, `@${pub.user?.name || 'mod'} ${r.ok ? r.detail : r.error}`);
                return;
            }
            votes.onChat(profile, pub);
            return;
        }
        if (pub.type === 'redemption' && ['twitch', 'kick'].includes(pub.platform)) {
            const m = pub.metadata || {};
            const rid = String(m.rewardId || '');
            const linked = settingsFor(profile).effects.some((e) => (pub.platform === 'kick' ? e.kickRewardId : e.twitchRewardId) === rid);
            if (!linked || !m.redemptionId) return;
            const status = String(m.status || '').toLowerCase();
            await board.request(profile, { platform: pub.platform, channelId: pub.channelId, user: pub.user, option: pub.message || '', quantity: 1,
                payment: { kind: 'channel_points', rewardId: rid, redemptionId: String(m.redemptionId), autoFulfilled: status === 'fulfilled' }, source: 'reward' });
            return;
        }
        if (pub.type === 'stream.online') {
            board.newSession(profile.id);
            const info = await box.io.streamInfo?.(profile.id, pub).catch(() => null);
            await applyRules(profile, { platform: ['twitch', 'kick'].includes(pub.platform) ? pub.platform : null, live: true, category: info?.category, title: info?.title });
        } else if (pub.type === 'stream.offline') {
            await applyRules(profile, { platform: ['twitch', 'kick'].includes(pub.platform) ? pub.platform : null, live: false });
        } else if (pub.type === 'stream.updated') {
            const m = pub.metadata || {};
            await applyRules(profile, { platform: pub.platform, live: await isLive(profile, pub.platform), category: m.category, title: m.title });
        }
    }
    const publish = feed.publish.bind(feed);
    feed.publish = (profileId, ev) => {
        publish(profileId, ev);
        onPublish(profileId, ev).catch((err) => log('debug', 'publish hook failed', { error: err?.message }));
    };

    // ── CertiFried Studio's 'games.*' requests ──
    async function onStudioRequest(conn, method, params = {}) {
        const pid = Number(conn.profileId);
        if (method === 'games.event') {
            const t = now();
            const list = (gameEventTimes.get(pid) || []).filter((x) => t - x < 10_000);
            if (list.length >= GAME_EVENTS_PER_10S) return { ok: false, dropped: true };
            list.push(t);
            gameEventTimes.set(pid, list);
            const name = String(params.name || '').slice(0, 80);
            if (!name) return { ok: false };
            raise(pid, { platform: 'studio', type: 'game.event', channelId: null, user: null, amount: null, currency: null, message: name, raw: null, occurredAt: new Date(t), dedupeKey: null,
                metadata: { game: String(params.game || '').slice(0, 80), name, value: params.value == null ? null : String(params.value).slice(0, 300) } });
            return { ok: true };
        }
        if (method === 'games.menu') {
            const items = Array.isArray(params.items) ? params.items.slice(0, 200) : [params];
            let n = 0;
            for (const it of items) if (board.setGameState(pid, it?.code, it?.status)) n++;
            return { ok: true, updated: n };
        }
        if (method === 'games.effects') {
            const p = await profileOf(pid);
            return { effects: p ? settingsFor(p).effects.map((e) => ({ key: e.key, name: e.name, code: e.connectorCode })) : [] };
        }
        throw Object.assign(new Error('Unknown method'), { code: 'unknown_method' });
    }
    const prev = typeof hub.handler === 'function' ? hub.handler('onRequest') : null;
    hub.use({ onRequest: (conn, method, params) => (String(method).startsWith('games.') ? onStudioRequest(conn, method, params)
        : prev ? prev(conn, method, params) : Promise.reject(Object.assign(new Error('Unknown method'), { code: 'unknown_method' }))) });

    // ── the service the Studio Web routes use ──
    async function saveBoard(profile, input) {
        const cur = profile.settings?.effects || {};
        const v = cleanBoard(input, cur.board || {});
        if (!v.ok) return v;
        const next = { ...cur, board: v.value };
        await store.setSettingsKey(profile.id, 'effects', next);
        forget(profile.id);
        boards.set(profile.id, boardOf({ ...profile, settings: { ...profile.settings, effects: next } }));
        board.pump(profile);
        return v;
    }
    async function saveEffects(profile, list, { automationIds = null } = {}) {
        const v = cleanEffects(list);
        if (v.ok && automationIds) {
            const missing = v.value.find((e) => !automationIds.has(e.automationId));
            if (missing) return { ok: false, errors: [`${missing.name}: that automation is not one of yours.`], value: v.value };
        }
        if (!v.ok) return v;
        const cur = profile.settings?.effects || {};
        const next = { ...cur, list: v.value };
        await store.setSettingsKey(profile.id, 'effects', next);
        forget(profile.id);
        boards.set(profile.id, boardOf({ ...profile, settings: { ...profile.settings, effects: next } }));
        return v;
    }
    async function control(profile, what, by = 'you') {
        const { board: b } = settingsFor(profile);
        if (what === 'clear') { const r = await board.clear(profile, by); return { ok: true, detail: `${r.refunded} request(s) refunded` }; }
        const patch = { open: { on: true, paused: false }, close: { on: false }, pause: { paused: true }, resume: { paused: false } }[what];
        if (!patch) return { ok: false, error: 'unknown' };
        const r = await saveBoard(profile, { ...b, ...patch });
        if (what === 'close') await board.clear(profile, by);
        return r.ok ? { ok: true, detail: { open: 'Board open', close: 'Board closed; waiting requests refunded', pause: 'Board paused', resume: 'Board resumed' }[what] } : { ok: false, error: r.errors[0] };
    }
    async function saveRules(profile, input) {
        const v = cleanRules(input);
        if (!v.ok) return v;
        await store.setSettingsKey(profile.id, 'rewardRules', v.value);
        forget(profile.id);
        return v;
    }

    let minuteTimer = null;
    service = {
        board, rewards, votes, store: estore, forget, settingsFor, profileOf, setGroup, control, saveBoard, saveEffects, saveRules, applyRules,
        get tablesReady() { return tablesReady; },
        rules: (profile) => rulesOf(profile),
        view: (profile) => board.view({ ...profile, id: profile.id }),
        log: (profile, q = {}) => (tablesReady ? estore.list(profile.id, q) : []),
        test: (profile, effectId, { option = '', quantity = 1 } = {}) => {
            const e = settingsFor(profile).effects.find((x) => x.id === effectId);
            if (!e) return { ok: false, code: 'unknown', message: 'That effect does not exist.' };
            return board.request(profile, { platform: 'bot', user: { id: null, login: 'studio', name: 'You (test)' }, key: e.key, option, quantity, payment: { kind: 'free' }, source: 'studio' });
        },
        startVote: async (profile, input) => { const v = cleanVote(input); if (!v.ok) return v; const r = await votes.start(profile, v.value); forget(profile.id); return r.ok ? { ok: true, value: v.value, id: r.id } : { ok: false, errors: [r.error] }; },
        endVote: async (profile, status) => { const r = await votes.end(profile, status === 'canceled' ? 'canceled' : 'completed'); forget(profile.id); return r; },
        start() {
            if (minuteTimer) return;
            (async () => {
                if (!tablesReady) tablesReady = await estore.available().catch(() => false);
                const n = await board.recover((pid) => profileOf(pid));
                if (n) log('info', 'requests cut off by the restart were refunded', { count: n });
                try {
                    const [rows] = await pool.query(`SELECT id FROM \`${store.prefix || 'stream_bot_'}profiles\` WHERE JSON_UNQUOTE(JSON_EXTRACT(settings, '$.gameVote.open')) = 'true'`);
                    for (const r of rows) { const p = await profileOf(Number(r.id)); if (p) votes.restore(p); }
                } catch { /* nothing to restore */ }
            })().catch((err) => log('warn', 'start failed', { error: err?.message }));
            minuteTimer = setInterval(() => {
                votes.tick((pid) => profileOf(pid)).catch(() => {});
                if (!tablesReady) estore.available().then((ok) => { tablesReady = ok; }).catch(() => {});
            }, 60_000);
            minuteTimer.unref?.();
        },
        stop() { if (minuteTimer) clearInterval(minuteTimer); minuteTimer = null; },
        onStudioRequest,
    };
    current.service = service;
    current.box = box;
    return service;
}

export default { attachEffects };
