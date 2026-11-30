/*
 * Sender page for "send to my PC" upload links: the logic that needs no DOM.
 * vault-in.js (the page script) wires it to the page; tests/vault-in-client.test.js drives it in node
 * with a fake fetch. Everything the network touches is passed in, so nothing here reads globals.
 */

export const MIN_CHUNK = 1024 * 1024;
const MAX_WAIT_MS = 5 * 60 * 1000;
// A request that shows no progress for this long (no answer yet, or its answer stops coming) is aborted and counts as a
// dead fetch: a retry, never a hang. A PATCH shows nothing while its body goes up, so this also bounds one slice; two
// in a row at one offset halve the slice, so a very slow uplink ends up with slices it can send in time (1 MiB in
// 5 minutes is ~28 kbit/s). With several slices in flight they share the uplink, so each one's wait is STALL_MS times
// the number in flight, counted again whenever one is answered or sent: progress, not the clock since the send, decides.
export const STALL_MS = 5 * 60 * 1000;
// After a slice stalls, the upload goes on one slice at a time; it goes back to the full pipeline only after this many
// slices in a row landed.
export const REGROW_AFTER = 32;
// Slices in flight at once. Each request waits for the PC's write and ack, and through Cloudflare each one is a stream
// with its own window (~15 MB/s each over HTTP/2 from the owner's desktop, ~35 MB/s together), so one at a time leaves
// the line idle between slices. o.parallel is where it starts; with o.maxParallel above it the count adapts: one more
// while the measured rate keeps rising (by RISE over PROBE_SLICES landed slices), back one when it did not, one fewer on
// any refusal, one at a time after a stall. The relay takes up to 8 per upload (core/vault-relay/relay.js
// MAX_UPLOAD_CHUNKS); the page starts at 3 and may grow to 6.
export const MAX_PARALLEL = 6;
export const DEFAULT_PARALLEL = 3;
export const PROBE_SLICES = 6;
export const RISE = 1.1;
// A refusal (busy, a reset stream, a dead fetch, a stall) at N in flight caps the count below N. N is tried again only
// after RETRY_CEILING_AFTER slices in a row landed, and never after a second refusal at N.
export const RETRY_CEILING_AFTER = 64;

/** localStorage key for one picked file on one link: same name, size and lastModified means the same file. */
export function resumeKey(token, file) {
    return token + '|' + file.name + '|' + file.size + '|' + file.lastModified;
}

/** Wait before retry number `attempt` (0-based): 2 s doubling to a 60 s cap, with +-20 % jitter. */
export function nextDelay(attempt, rand = Math.random) {
    const n = Math.max(0, Math.floor(Number(attempt)) || 0);
    const base = Math.min(60000, 2000 * Math.pow(2, Math.min(n, 10)));
    return Math.round(base * (0.8 + 0.4 * rand()));
}

/** [start, end) of the next slice. */
export function sliceBounds(offset, size, chunkBytes) {
    const start = Math.max(0, Math.min(offset, size));
    return [start, Math.min(start + Math.max(1, chunkBytes), size)];
}

/** A 413 means the slice was too big for something on the way: halve it, never below `min`. */
export function halveChunk(chunkBytes, min = MIN_CHUNK) {
    return Math.max(min, Math.floor(chunkBytes / 2));
}

/** Retry-After header (seconds or an HTTP date) in ms, or null. Capped at 5 minutes. */
export function parseRetryAfter(value, now = Date.now()) {
    if (value === null || value === undefined || value === '') return null;
    const s = String(value).trim();
    let ms = null;
    if (/^\d+(\.\d+)?$/.test(s)) ms = Math.round(Number(s) * 1000);
    else {
        const t = Date.parse(s);
        if (!Number.isNaN(t)) ms = Math.max(0, t - now);
    }
    return ms === null ? null : Math.min(ms, MAX_WAIT_MS);
}

/** How long to wait after a refusal: the server's Retry-After when it gave one, else the backoff. */
export function retryDelay(attempt, retryAfterMs, rand = Math.random) {
    if (retryAfterMs !== null && retryAfterMs !== undefined) return retryAfterMs + Math.round(rand() * 500);
    return nextDelay(attempt, rand);
}

export function fmtBytes(n) {
    n = Number(n) || 0;
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return (i === 0 ? String(Math.round(n)) : n.toFixed(n >= 100 ? 0 : 1)) + ' ' + units[i];
}

export function fmtDuration(sec) {
    sec = Math.round(Number(sec));
    if (!Number.isFinite(sec) || sec < 0) return '';
    if (sec < 60) return 'under a minute';
    const m = Math.round(sec / 60);
    if (m < 60) return m + ' min';
    const h = Math.floor(m / 60);
    if (h < 24) return h + ' h ' + (m % 60) + ' min';
    return Math.floor(h / 24) + ' d ' + (h % 24) + ' h';
}

/** Speed over the last few seconds of confirmed progress. reset() when sending stops so a pause does not drag it down. */
export function createMeter(windowMs = 20000) {
    let samples = [];
    return {
        add(offset, now = Date.now()) {
            samples.push([now, offset]);
            while (samples.length > 2 && now - samples[0][0] > windowMs) samples.shift();
        },
        rate() {
            if (samples.length < 2) return 0;
            const a = samples[0], b = samples[samples.length - 1];
            const dt = (b[0] - a[0]) / 1000;
            return dt > 0 && b[1] > a[1] ? (b[1] - a[1]) / dt : 0;
        },
        reset() { samples = []; }
    };
}

export class UploadError extends Error {
    constructor(message, code, status) {
        super(message);
        this.name = 'UploadError';
        this.code = code || null;
        this.status = status || null;
    }
}

async function readBody(res) {
    try { return await res.json(); } catch (e) { return null; }
}

/**
 * Sends one file. Resolves { uploadId } when the recipient has confirmed all of it; rejects with an
 * UploadError for anything the sender must read (code 'locked' = the unlock cookie ran out).
 *
 * o.api        base url of the sender API (config.api)
 * o.fetchFn    fetch
 * o.sleep      ms => Promise
 * o.digest     Blob => hex sha-256, or null when the browser cannot hash (the header is then left off)
 * o.file       the Blob/File
 * o.uploadId   a known upload to continue, or null to start one
 * o.mode       'new' | 'resume' (resume: a link that takes no new files)
 * o.chunkBytes starting slice size; o.minChunk smallest
 * o.onState    'uploading' | 'paused_offline' | 'paused_retry'
 * o.onProgress (offset, size)
 * o.onUploadId id => void (called once the upload exists, so it can be remembered)
 * o.stallMs    abort a request after this long without progress (default STALL_MS; 0 = never)
 * o.parallel   slices in flight at once to start with, 1 (the default) to MAX_PARALLEL; the page passes DEFAULT_PARALLEL
 * o.maxParallel  the most it may grow to while throughput rises (default o.parallel: no growth); the page passes 6
 * o.now        () => ms (tests)
 * o.setTimer / o.clearTimer   setTimeout / clearTimeout (tests)
 */
export async function sendFile(o) {
    const { api, fetchFn, sleep, file, onState = () => {}, onProgress = () => {}, rand = Math.random } = o;
    const size = file.size;
    const minChunk = o.minChunk || MIN_CHUNK;
    let chunk = Math.max(minChunk, o.chunkBytes || 16 * 1024 * 1024);
    let attempt = 0;
    let ceiling = chunk;   // a 413 lowers it for good; transient halvings climb back to it
    let okRun = 0;
    let uploadId = o.uploadId || null;
    const stallMs = o.stallMs === undefined ? STALL_MS : o.stallMs;
    const depth = Math.max(1, Math.min(MAX_PARALLEL, Math.floor(Number(o.parallel)) || 1));
    const maxPar = Math.max(depth, Math.min(MAX_PARALLEL, Math.floor(Number(o.maxParallel)) || depth));
    const now = o.now || (() => Date.now());
    let par = depth;      // slices in flight now: adapts between 1 and parCeiling (see MAX_PARALLEL)
    let parCeiling = maxPar;   // below the lowest count that was refused (see RETRY_CEILING_AFTER)
    const refusedAt = new Map();   // count in flight -> refusals seen there
    let cleanRun = 0, sinceRefusal = 0;
    // Throughput probe: rate over PROBE_SLICES (at least 2 x par) landed slices at one `par`; grow while it rises, step
    // back when it did not. A window starts AT a landing (never before: no upload creation, backoff or waitOnline time
    // in it) and any failure starts it over. After a change the first window still has slices sent at the old count in
    // it: skipped, not judged.
    const fresh = (warm = false) => ({ at: 0, from: null, n: 0, warm });
    let probe = fresh(), best = 0, grew = false, settled = false;
    function measure() {
        if (probe.from === null) { probe.from = offset; probe.at = now(); return; }
        if (++probe.n < Math.max(PROBE_SLICES, 2 * par)) return;   // whole rounds of what is in flight
        if (probe.warm) { probe = { at: now(), from: offset, n: 0, warm: false }; return; }
        const ms = now() - probe.at;
        const rate = ms > 0 ? (offset - probe.from) / ms : 0;
        const was = par;
        if (rate > best * RISE) {
            best = rate;
            if (!settled && par < parCeiling) { par++; grew = true; } else grew = false;
        } else if (grew) {
            par = Math.max(1, par - 1); grew = false; settled = true;   // the last step did not pay: stay below it
        }
        probe = { at: now(), from: offset, n: 0, warm: par !== was };
    }
    // A refusal at `par` in flight: cap below it (for good after a second one there); a stall goes to one at a time.
    function slowDown(stalled) {
        const n = par;
        if (n > 1) {
            refusedAt.set(n, (refusedAt.get(n) || 0) + 1);
            parCeiling = Math.min(parCeiling, n - 1);
        }
        par = stalled ? 1 : Math.max(1, Math.min(par - 1, parCeiling));
        cleanRun = 0; sinceRefusal = 0; grew = false; best = 0; settled = true;
        probe = fresh();
    }
    // After a long clean run, the count just above the ceiling may be tried once more (unless refused there twice).
    function landedClean() {
        if (++sinceRefusal < RETRY_CEILING_AFTER || parCeiling >= maxPar) return;
        sinceRefusal = 0;
        if ((refusedAt.get(parCeiling + 1) || 0) >= 2) return;
        parCeiling++; settled = false; best = 0; probe = fresh();
    }
    const setTimer = o.setTimer || ((fn, ms) => setTimeout(fn, ms));
    const clearTimer = o.clearTimer || ((t) => clearTimeout(t));

    // slot (pipelined PATCHes): { waitMs } the wait before an answer; call() adds slot.rearm(ms), which restarts that
    // wait while no answer has started. A NET result says stalled: true when it was this wait that gave up.
    async function call(path, init, slot = null) {
        const NET = { net: true, status: 0, body: null, retryAfter: null };
        const ac = stallMs > 0 && typeof AbortController === 'function' ? new AbortController() : null;
        let timer = null;
        let stalled = false;
        let answering = false;
        const arm = (ms) => { if (!ac) return; if (timer !== null) clearTimer(timer); timer = setTimer(() => { stalled = true; ac.abort(); }, ms); };
        const disarm = () => { if (timer !== null) clearTimer(timer); timer = null; };
        if (slot) slot.rearm = (ms) => { if (!answering && !stalled) arm(ms); };
        arm(slot && slot.waitMs ? slot.waitMs : stallMs);
        let res;
        try { res = await fetchFn(api + path, ac ? Object.assign({}, init, { signal: ac.signal }) : init); } catch (e) { disarm(); return stalled ? Object.assign({}, NET, { stalled: true }) : NET; }
        answering = true;
        arm(stallMs);   // the answer has started: its body gets its own stall window
        const body = await readBody(res);
        disarm();
        if (ac && ac.signal.aborted) return stalled ? Object.assign({}, NET, { stalled: true }) : NET;
        const ra = res.headers && typeof res.headers.get === 'function' ? parseRetryAfter(res.headers.get('Retry-After')) : null;
        return { net: false, status: res.status, body, retryAfter: ra };
    }

    const sentence = (r, fallback) => (r.body && typeof r.body.error === 'string' && r.body.error) || fallback;
    const fatal = (r, fallback) => new UploadError(sentence(r, fallback), r.body && r.body.code, r.status);
    const locked = (r) => r.status === 401 && r.body && r.body.code === 'locked';

    // Wait out a refusal or a dropped connection; progress is untouched.
    async function backoff(r) {
        onState('paused_retry');
        await sleep(retryDelay(attempt++, r && r.retryAfter, rand));
    }

    // The recipient's computer is offline or busy for the owner: send no bodies, poll the cheap status call.
    async function waitOnline() {
        onState('paused_offline');
        for (let k = 0; ; k++) {
            await sleep(nextDelay(k, rand));
            const r = await call('/status', { method: 'GET' });
            if (locked(r)) throw fatal(r, 'The unlock has run out.');
            if (r.status === 404) throw fatal(r, 'This link is no longer available.');
            if (r.status === 429) { await sleep(retryDelay(k, r.retryAfter, rand)); continue; }
            if (r.status === 200 && r.body && r.body.receiver === 'online') return;
        }
    }

    // A slice whose request died with no answer at all. The server refuses early (503/429 with Connection: close)
    // while the browser is still writing, which some browsers report as a rejected fetch. Ask the cheap status
    // call before pushing the body again.
    async function afterNetError() {
        const s = await call('/status', { method: 'GET' });
        if (locked(s)) throw fatal(s, 'The unlock has run out.');
        if (s.status === 404) throw fatal(s, 'This link is no longer available.');
        if (s.status === 200 && s.body && s.body.receiver && s.body.receiver !== 'online') return waitOnline();
        return backoff(s);
    }

    async function paused(r) {
        if (r.body && r.body.paused === 'busy') return backoff(r);
        return waitOnline();
    }

    // ---- make sure there is an upload ---------------------------------------------------------
    let offset = 0;
    let known = false;
    if (uploadId) {
        for (;;) {
            const r = await call('/uploads/' + encodeURIComponent(uploadId), { method: 'GET' });
            if (locked(r)) throw fatal(r, 'The unlock has run out.');
            if (r.status === 200 && r.body && typeof r.body.offset === 'number') {
                if (r.body.size !== size) { uploadId = null; break; }
                offset = Math.min(r.body.offset, size);
                known = true;
                attempt = 0;
                break;
            }
            if (r.status === 404 || r.status === 410) { uploadId = null; break; }
            if (r.status === 503) { await paused(r); continue; }
            await backoff(r);
        }
        if (!uploadId && o.mode === 'resume') {
            throw new UploadError('This upload can no longer be continued, and the link takes no new files.', 'gone', 410);
        }
    }
    if (!known) {
        for (;;) {
            const r = await call('/uploads', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: file.name, size })
            });
            if (r.status === 200 || r.status === 201) {
                if (!r.body || !r.body.uploadId) throw new UploadError('The server gave an unexpected answer.', 'bad_reply', r.status);
                uploadId = r.body.uploadId;
                if (r.body.chunkBytes) chunk = Math.max(minChunk, Math.min(chunk, r.body.chunkBytes));
                break;
            }
            if (locked(r)) throw fatal(r, 'The unlock has run out.');
            if (r.status === 503) { await paused(r); continue; }
            if (r.status === 429 || r.net || r.status >= 500) { await backoff(r); continue; }
            throw fatal(r, 'The upload could not be started.');
        }
        attempt = 0;
    }
    if (typeof o.onUploadId === 'function') o.onUploadId(uploadId);
    onProgress(offset, size);

    // ---- send slices, then complete ------------------------------------------------------------
    const base = '/uploads/' + encodeURIComponent(uploadId);
    let badSha = 0, stuck = 0;
    // A slice that died twice in a row at the same offset (no answer, "busy", or a Cloudflare 524) is most likely too
    // big for this sender's uplink and something on the way gave up on it: halve it, as for a 504. Never below minChunk;
    // a run of successes grows it back (this is not a hard limit like a 413).
    let strikes = 0, strikeAt = -1;
    // After a slice died with no answer or a 5xx, the server's offset is the truth (the slice may have landed and only
    // its answer was lost, or the PC may have dropped bytes): ask for it before sending a body again. A failed read
    // changes nothing (a 409 corrects the offset then).
    async function reread() {
        const g = await call(base, { method: 'GET' });
        if (locked(g)) throw fatal(g, 'The unlock has run out.');
        if (g.status === 404 || g.status === 410) throw fatal(g, 'This upload is no longer available.');
        if (g.status === 200 && g.body && typeof g.body.offset === 'number') {
            const to = g.body.done ? size : Math.max(0, Math.min(g.body.offset, size));
            if (to !== offset) { offset = to; onProgress(offset, size); }
        }
    }
    function strike(at) {
        if (strikeAt === at) strikes++; else { strikeAt = at; strikes = 1; }
        if (strikes >= 2 && chunk > minChunk) { chunk = halveChunk(chunk, minChunk); okRun = 0; strikes = 0; }
    }
    const landed = (r) => r.status === 200 && r.body && typeof r.body.offset === 'number';
    for (;;) {
        while (offset < size) {
            // Up to `depth` consecutive slices go at once (the server keeps them in order); their answers are read
            // oldest first. The first one that does not land stops new slices; the rest are let finish, then that
            // first answer is handled exactly as a lone slice's would be. depth 1 is one slice at a time.
            const flight = [];
            const roundStart = offset;
            let at = offset;
            let failed = null, laterOffset = -1;
            const issue = async () => {
                const [start, end] = sliceBounds(at, size, chunk);
                const blob = file.slice(start, end);
                let sha = null;
                try { sha = await o.digest(blob); } catch (e) { sha = null; }
                const headers = { 'Content-Type': 'application/octet-stream', 'X-Upload-Offset': String(start) };
                if (sha) headers['X-Chunk-Sha256'] = sha;
                onState('uploading');
                const slot = { waitMs: stallMs * (flight.length + 1) };
                flight.push({ start, slot, done: call(base, { method: 'PATCH', headers, body: blob }, slot) });
                at = end;
                rearmAll();
            };
            // The slices in flight share the uplink: each may take as long as all of them together.
            const rearmAll = () => { for (const f of flight) if (f.slot.rearm) f.slot.rearm(stallMs * flight.length); };
            await issue();
            while (flight.length) {
                while (!failed && flight.length < par && at < size) await issue();
                const s = flight[0];
                const r = await s.done;
                flight.shift();
                rearmAll();
                if (failed) { if (landed(r)) laterOffset = Math.max(laterOffset, Math.min(r.body.offset, size)); continue; }
                if (landed(r)) {
                    offset = Math.max(offset, Math.min(r.body.offset, size));
                    attempt = 0; badSha = 0; stuck = 0; strikes = 0;
                    landedClean();
                    // After a stall (one at a time): back to where it started (never above the ceiling) after a clean run.
                    if (par < Math.min(depth, parCeiling)) { if (++cleanRun >= REGROW_AFTER) { par = Math.min(depth, parCeiling); cleanRun = 0; probe = fresh(); } }
                    else if (maxPar > depth) measure();
                    if (chunk < ceiling && ++okRun >= 8) { chunk = Math.min(ceiling, chunk * 2); okRun = 0; }
                    onProgress(offset, size);
                    continue;
                }
                failed = { r, start: s.start };
            }
            if (!failed) continue;
            // A slice behind the failed one landed anyway (only the failed one's answer was lost): count it.
            if (laterOffset > offset) { offset = laterOffset; onProgress(offset, size); }
            const { r, start } = failed;
            // A slice that stalled: this uplink cannot carry several at once in time; one at a time from here. Any other
            // refusal with several in flight: one fewer.
            if (r.stalled) slowDown(true);
            else if (par > 1 && !(r.status === 409)) slowDown(false);
            else probe = fresh();   // whatever waiting follows must not land in a throughput window
            if (r.net || r.status === 524 || (r.status === 503 && r.body && r.body.paused === 'busy')) strike(start);
            if (r.net) { okRun = 0; await afterNetError(); await reread(); continue; }
            if (locked(r)) throw fatal(r, 'The unlock has run out.');
            if (r.status === 409 && r.body && typeof r.body.offset === 'number') {
                // The recipient is somewhere else than we thought (a chunk landed but its answer was lost,
                // or a retry crossed): carry on from where it says.
                let to = Math.min(r.body.offset, size);
                if (laterOffset > to) to = laterOffset;
                // A slice of this round landed: a lower offset in the 409 was decided before that (a server that takes
                // one slice at a time answers the ones sent ahead like this). Not stuck, and never back over it.
                const moved = offset > roundStart;
                if (moved && to < offset) to = offset;
                if (to === offset && !moved) { if (++stuck > 3) await backoff(r); } else stuck = 0;
                offset = to;
                onProgress(offset, size);
                continue;
            }
            if (r.status === 413 || r.status === 502 || r.status === 504 || r.status === 408) {
                okRun = 0;
                if (chunk > minChunk) {
                    chunk = halveChunk(chunk, minChunk);
                    if (r.status === 413) ceiling = chunk;   // a hard limit somewhere on the way: never climb past it
                    if (r.status >= 500) await reread();
                    continue;
                }
                if (r.status === 413) throw fatal(r, 'The server will not take even a 1 MB slice.');
                await backoff(r);
                if (r.status >= 500) await reread();
                continue;
            }
            if (r.status === 503) { await paused(r); await reread(); continue; }
            if (r.status === 429) { await backoff(r); continue; }
            if (r.status === 400 && r.body && r.body.code === 'bad_sha256') {
                if (++badSha > 5) throw new UploadError('Slices keep arriving damaged. Check the connection and try again.', 'bad_sha256', 400);
                await backoff(r);
                continue;
            }
            if (r.status === 404 || r.status === 410) throw fatal(r, 'This upload is no longer available.');
            if (r.status >= 400 && r.status < 500) throw fatal(r, 'The upload was refused (' + r.status + ').');
            // 5xx and anything else unexpected: a restart or a tunnel blip can last hours, so keep waiting.
            await backoff(r);
            if (r.status >= 500) await reread();
        }

        const c = await call(base + '/complete', { method: 'POST' });
        if (c.status === 200 && c.body && c.body.done) { onProgress(size, size); return { uploadId }; }
        if (locked(c)) throw fatal(c, 'The unlock has run out.');
        if (c.status === 409 && c.body && typeof c.body.offset === 'number') { offset = Math.min(c.body.offset, size); continue; }
        if (c.status === 503) { await paused(c); continue; }
        if (c.net || c.status === 429 || c.status >= 500) { await backoff(c); continue; }
        throw fatal(c, 'The upload could not be finished.');
    }
}
