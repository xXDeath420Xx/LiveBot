/*
 * Text to speech 2 (Wave F; gaps #13, #67, #69): one queue per channel between a message being accepted and it being read.
 *
 *   createTtsQueue({ play, settle, onControl, onState, onReview, now, limits, timers, log })
 *     add(pid, item) → { ok, id, status } | { ok: false, error: 'full' }
 *         item = { source, platform, channelId, user, display, parts, payment, cost, needsApproval, holdSec, meta }
 *         status: 'review' (waits for a moderator), 'held' (waits holdSec), or 'waiting' (plays next)
 *     approve(pid, id, by) / reject(pid, id, by)     a message in review or held; reject gives back what it held
 *     skip(pid, id?)        with an id: a message not yet read is dropped silently (and given back); without one: the
 *                           message being read now stops (onControl 'skip')
 *     clear(pid, by)        every message not yet read is dropped and given back; the page stops too
 *     pause(pid) / resume(pid)   nothing new is read while paused; the page pauses the message it is reading
 *     mute(pid) / unmute(pid)    messages keep moving but play silently (onControl 'mute' / 'unmute')
 *     replay(pid)           the last message read, again (nothing charged or given back)
 *     view(pid) → { paused, muted, review[], held[], waiting[], recent[] }
 *     pump(pid) / tick()    release what is ready (the minute ticker calls tick every second while anything is held)
 *     forget(pid)           drop a profile's state (tests)
 *
 *   play(pid, item, { replay }) → Promise<{ ok, detail }>   synthesise and send to the Media Share page (index.js)
 *   settle(pid, item, 'done' | 'refund', why)              keep or give back loyalty points; fulfil or cancel a channel point
 *                                                          redemption (index.js). Called exactly once per accepted message.
 *   onControl(pid, action, data)  page frames: pause, resume, skip, clear, mute, unmute
 *   onState(pid, view)            after every change (status widget, Studio Web)
 *   onReview(pid, item)           a message started waiting for a moderator (the "tts.review" trigger)
 *
 * The queue keeps no message text after it was read except the last ten (for replay, ten minutes, memory only).
 * Tested in tests/wave-f-tts.test.js.
 */
export const QUEUE_LIMITS = Object.freeze({ waiting: 30, history: 10, historyMs: 10 * 60_000, tickMs: 1000 });
const PENDING = new Set(['review', 'held', 'waiting']);

export function createTtsQueue({ play, settle, onControl = () => {}, onState = () => {}, onReview = () => {}, now = () => Date.now(), limits = {}, timers = true, log = () => {} } = {}) {
    const L = { ...QUEUE_LIMITS, ...limits };
    const profiles = new Map();   // pid -> { paused, muted, items[], history[], seq }
    let seq = 0;
    let timer = null;

    const st = (pid) => {
        const k = Number(pid);
        if (!profiles.has(k)) profiles.set(k, { paused: false, muted: false, items: [], history: [] });
        return profiles.get(k);
    };
    const brief = (it) => ({ id: it.id, source: it.source, platform: it.platform, user: it.user ? { name: it.user.name || it.user.login || null, login: it.user.login || null } : null,
        display: String(it.display || '').slice(0, 500), cost: it.cost || 0, payment: it.payment?.kind || 'free', status: it.status, at: new Date(it.at).toISOString(),
        readyAt: it.readyAt ? new Date(it.readyAt).toISOString() : null, voices: (it.parts || []).filter((p) => p.kind === 'speech').map((p) => p.voice).filter((v, i, a) => v && a.indexOf(v) === i),
        sounds: (it.parts || []).filter((p) => p.kind === 'sound').length });
    function view(pid) {
        const s = st(pid);
        const t = now();
        s.history = s.history.filter((h) => t - h.doneAt < L.historyMs);
        return {
            paused: s.paused, muted: s.muted,
            review: s.items.filter((i) => i.status === 'review').map(brief),
            held: s.items.filter((i) => i.status === 'held').map(brief),
            waiting: s.items.filter((i) => i.status === 'waiting').map(brief),
            playing: s.items.filter((i) => i.status === 'playing').map(brief),
            recent: s.history.slice().reverse().map((h) => ({ ...brief(h), status: h.status })),
        };
    }
    const changed = (pid) => { try { onState(Number(pid), view(pid)); } catch (err) { log('warn', 'state hook failed', { error: err?.message }); } };
    const doSettle = async (pid, it, how, why) => {
        if (it.settled) return;
        it.settled = true;
        try { await settle(Number(pid), it, how, why); } catch (err) { log('warn', 'settle failed', { error: err?.message }); }
    };
    const remember = (s, it) => {
        s.history.push({ ...it, doneAt: now() });
        while (s.history.length > L.history) s.history.shift();
    };

    function add(pid, input) {
        const s = st(pid);
        if (s.items.filter((i) => PENDING.has(i.status)).length >= L.waiting) return { ok: false, error: 'full' };
        const at = now();
        const hold = Math.max(0, Number(input.holdSec) || 0) * 1000;
        const it = {
            ...input, id: `t${(++seq).toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`, pid: Number(pid), at,
            status: input.needsApproval ? 'review' : hold ? 'held' : 'waiting', readyAt: hold ? at + hold : at, settled: false,
        };
        s.items.push(it);
        const status = it.status;
        if (status === 'review') { try { onReview(Number(pid), brief(it)); } catch { /* best effort */ } }
        ensureTimer();
        pump(pid);
        changed(pid);
        return { ok: true, id: it.id, status };
    }

    function pump(pid) {
        const s = st(pid);
        if (s.paused) return 0;
        const t = now();
        let n = 0;
        for (const it of s.items) {
            const ready = it.status === 'waiting' || (it.status === 'held' && t >= it.readyAt);
            if (!ready) continue;
            it.status = 'playing';
            n++;
            Promise.resolve().then(() => play(Number(pid), it, { replay: false })).then(async (r) => {
                it.status = r?.ok ? 'played' : 'failed';
                it.detail = r?.detail || null;
                await doSettle(pid, it, r?.ok ? 'done' : 'refund', r?.ok ? null : (r?.detail || 'could not be read'));
            }).catch(async (err) => {
                it.status = 'failed';
                await doSettle(pid, it, 'refund', err?.message || 'could not be read');
            }).finally(() => {
                s.items = s.items.filter((x) => x !== it);
                if (it.status === 'played') remember(s, it);
                changed(pid);
            });
        }
        if (n) changed(pid);
        return n;
    }

    function find(pid, id) { return st(pid).items.find((i) => i.id === String(id)) || null; }
    async function drop(pid, it, status, why) {
        const s = st(pid);
        it.status = status;
        s.items = s.items.filter((x) => x !== it);
        await doSettle(pid, it, 'refund', why);
        changed(pid);
    }

    async function approve(pid, id, by = 'a moderator') {
        const it = find(pid, id);
        if (!it || !['review', 'held'].includes(it.status)) return { ok: false, error: 'That message is not waiting.' };
        it.status = 'waiting';
        it.by = by;
        pump(pid);
        changed(pid);
        return { ok: true };
    }
    async function reject(pid, id, by = 'a moderator') {
        const it = find(pid, id);
        if (!it || !PENDING.has(it.status)) return { ok: false, error: 'That message is not waiting.' };
        it.by = by;
        await drop(pid, it, 'rejected', `turned down by ${by}`);
        return { ok: true };
    }
    async function skip(pid, id = null) {
        if (id) {
            const it = find(pid, id);
            if (!it || !PENDING.has(it.status)) return { ok: false, error: 'That message is not waiting.' };
            await drop(pid, it, 'skipped', 'skipped before it was read');
            return { ok: true, dropped: true };
        }
        onControl(Number(pid), 'skip', {});
        return { ok: true, dropped: false };
    }
    async function clear(pid, by = 'a moderator') {
        const s = st(pid);
        const list = s.items.filter((i) => PENDING.has(i.status));
        for (const it of list) await drop(pid, it, 'cleared', `cleared by ${by}`);
        onControl(Number(pid), 'clear', {});
        changed(pid);
        return { ok: true, cleared: list.length };
    }
    function pause(pid) { st(pid).paused = true; onControl(Number(pid), 'pause', {}); changed(pid); return { ok: true }; }
    function resume(pid) { st(pid).paused = false; onControl(Number(pid), 'resume', {}); pump(pid); changed(pid); return { ok: true }; }
    function mute(pid) { st(pid).muted = true; onControl(Number(pid), 'mute', {}); changed(pid); return { ok: true }; }
    function unmute(pid) { st(pid).muted = false; onControl(Number(pid), 'unmute', {}); changed(pid); return { ok: true }; }
    async function replay(pid) {
        const s = st(pid);
        const t = now();
        const last = s.history.filter((h) => t - h.doneAt < L.historyMs).pop();
        if (!last) return { ok: false, error: 'Nothing was read in the last ten minutes.' };
        const r = await play(Number(pid), last, { replay: true }).catch((err) => ({ ok: false, detail: err?.message }));
        return r?.ok ? { ok: true } : { ok: false, error: r?.detail || 'It could not be read again.' };
    }

    function tick() {
        for (const [pid, s] of profiles) if (s.items.some((i) => i.status === 'held')) pump(pid);
        if (![...profiles.values()].some((s) => s.items.some((i) => i.status === 'held')) && timer) { clearInterval(timer); timer = null; }
    }
    function ensureTimer() {
        if (!timers || timer) return;
        timer = setInterval(tick, L.tickMs);
        timer.unref?.();
    }

    return {
        add, approve, reject, skip, clear, pause, resume, mute, unmute, replay, view, pump, tick,
        isPaused: (pid) => st(pid).paused, isMuted: (pid) => st(pid).muted,
        pendingCount: (pid) => st(pid).items.filter((i) => PENDING.has(i.status)).length,
        nth: (pid, n, status = 'review') => st(pid).items.filter((i) => (status === 'any' ? PENDING.has(i.status) : i.status === status))[n - 1] || null,
        forget: (pid) => profiles.delete(Number(pid)),
        stop() { if (timer) clearInterval(timer); timer = null; },
        _profiles: profiles,
    };
}

export default { createTtsQueue, QUEUE_LIMITS };
