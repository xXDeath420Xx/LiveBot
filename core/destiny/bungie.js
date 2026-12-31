/*
 * Bungie's public API for Destiny 2 (https://bungie-net.github.io, https://github.com/Bungie-net/api). Every call the bot makes to it goes
 * through askBungie(); no other file knows the address or the key.
 *
 * TERMS (bungie.net/7/en/Legal/Terms): the data and the content of the game are for non-commercial use. Nothing here may ever be sold, sit
 * behind a payment, a supporter tier or a trial, or stand next to an advertisement, and the name of the game is in no title of something
 * that is for sale. Whoever adds a paid plan: Destiny stays outside of it, all of it. CertiFried is not affiliated with Bungie, and says so
 * (CREDIT under every answer, THIRD_PARTY_NOTICES.md, the page of the dashboard and its guide).
 *
 * key        BUNGIE_API_KEY from the environment, in the header X-API-Key. Every address used here is one the specification lists without a
 *            security requirement (scripts/bungie-check.mjs asks them all), except the one call of signin.js, which asks who has just signed
 *            in, with their token (`bearer`). Without a key: BungieError 'not_set_up'
 * pace       one call every PACE_MS over all our processes: destiny_api_state (migration 793) hands out the next moment, in one UPDATE.
 *            A call that would have to wait longer than `maxWait` is not made ('busy'). Without the table each process keeps the pace itself
 * pause      ThrottleSeconds, 429 with Retry-After and 503 (maintenance) stop the calls of all processes until the time is over. ErrorCode 5
 *            without a 503 says that one of Bungie's many systems is switched off, clans say: then only that part is left alone for a minute
 * errors     BungieError, whose `kind` says what happened and whose message is a sentence for members. Bungie answers an error with a status
 *            other than 200 and a JSON body: the ErrorCode decides, not the status. Its own text is never passed on: it can repeat the request
 * cache      remember(): short, in memory, and only what was made of an answer (the triumphs of one player are a megabyte)
 */
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';

export const BASE = 'https://www.bungie.net/Platform';
export const USER_AGENT = 'CertiFried (+https://certifriedmultitool.com)';
export const CREDIT = 'Data from Bungie.net. Not affiliated with Bungie.';
export const PACE_MS = 125;
const TIMEOUT_MS = 15_000;
const MAX_PAUSE_MS = 15 * 60_000;

const THROTTLED = new Set([31, 35, 36, 37, 51, 54, 55, 56, 57, 1672]);
const MISSING = new Set([11, 21, 217, 622, 686, 1601, 1620, 3200, 3203]);
const PRIVATE = new Set([12, 99, 1665, 1682]);
const BAD_KEY = new Set([2100, 2101, 2102, 2107, 2125]);

const TEXT = {
    not_set_up: 'Destiny 2 is not set up on this bot yet.',
    maintenance: 'Bungie is doing maintenance on its servers. Try again later.',
    off: 'Bungie has switched this part of its service off for now. Try again later.',
    names: 'The names of the game are still being loaded. Try again in a few minutes.',
    moved: 'Bungie no longer knows this account, probably because cross save was changed. Sign in with Bungie again.',
    taken: 'Another member of this server has linked this account.',
    busy: 'Bungie asks us to slow down. Try again in a minute.',
    private: 'This player keeps that private on Bungie.net.',
    not_found: 'Bungie knows no such player or clan.',
    failed: 'Bungie did not answer. Try again in a few minutes.',
};

export class BungieError extends Error {
    constructor(kind, { code = null, message = null } = {}) {
        super(message || TEXT[kind] || TEXT.failed);
        this.kind = kind;
        this.code = code;
    }
}

/** Errors that are about Bungie or us and not about one player or clan: whoever does the same for many stops at the first. */
export const stopsAll = (err) => ['busy', 'maintenance', 'off', 'names', 'not_set_up'].includes(err?.kind);

/** The tables or columns of migrations 793 and 794 are not there yet. */
export const notReady = (err) => ['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes(err?.code);
export const NOT_READY = 'Destiny 2 is not ready yet. Try again in a few minutes.';

const theKey = () => String(process.env.BUNGIE_API_KEY || '').trim();
/** Is there a key that can be sent? A header takes visible characters only, and an error about it would quote the key. */
export const isSetUp = () => /^[\x21-\x7e]+$/.test(theKey());

// ── the pace and the pauses, shared by all processes ────────────────────────────────────────

const own = { next: 0, pausedUntil: 0, why: null };   // what this process knows by itself, for when the table cannot be read
let saidOk = 0;

/** The moment this call may be made, or a BungieError when it is too far away. */
async function turn(maxWait, now = Date.now()) {
    const wait = (at) => { if (at - now > maxWait) throw new BungieError('busy'); return at; };
    let rows;
    try {
        const [r] = await pool.execute(
            `UPDATE destiny_api_state SET next_slot_ms = LAST_INSERT_ID(GREATEST(next_slot_ms, ?) + ${PACE_MS})
              WHERE id = 1 AND paused_until_ms <= ? AND next_slot_ms <= ?`, [now, now, now + maxWait]);
        if (r.affectedRows) return wait(Number(r.insertId) - PACE_MS);
        [rows] = await pool.execute('SELECT paused_until_ms, paused_why FROM destiny_api_state WHERE id = 1');
    } catch (err) {
        logger.debug?.(`[Destiny] the shared pace could not be read: ${err.message}`);
    }
    if (rows?.[0]) throw new BungieError(Number(rows[0].paused_until_ms) > now ? rows[0].paused_why || 'busy' : 'busy');
    if (own.pausedUntil > now) throw new BungieError(own.why || 'busy');
    const at = wait(Math.max(own.next, now));
    own.next = at + PACE_MS;
    return at;
}

/** No calls for `ms`, from any process. */
async function pause(ms, why) {
    const until = Date.now() + Math.min(Math.max(ms, 1000), MAX_PAUSE_MS);
    if (until > own.pausedUntil) Object.assign(own, { pausedUntil: until, why });
    await pool.execute('UPDATE destiny_api_state SET paused_why = IF(paused_until_ms < ?, ?, paused_why), paused_until_ms = GREATEST(paused_until_ms, ?) WHERE id = 1', [until, why, until])
        .catch((err) => logger.warn(`[Destiny] the pause could not be shared: ${err.message}`));
}

/** The part of Bungie's service an address belongs to. */
const partOf = (path) => (path.startsWith('/GroupV2/') ? 'clans' : /\/Stats\//.test(path) ? 'stats' : /^\/Destiny2\/(\w+)\/\D/.exec(path)?.[1] ?? /^\/(\w+)\//.exec(path)?.[1] ?? path);
const offUntil = new Map();   // part -> ms, for this process
const OFF_MS = 60_000;

/** What the page says about the source: the last answer, and the last thing that went wrong with it. */
async function note(kind, code) {
    if (kind === 'ok') {
        if (Date.now() - saidOk < 60_000) return;
        saidOk = Date.now();
        await pool.execute('UPDATE destiny_api_state SET last_ok_at = NOW() WHERE id = 1').catch(() => {});
        return;
    }
    if (kind === 'private' || kind === 'not_found') return;   // an answer about somebody, not a fault
    await pool.execute('UPDATE destiny_api_state SET last_problem_at = NOW(), last_problem = ?, last_problem_code = ? WHERE id = 1', [kind, code]).catch(() => {});
}

export async function sourceStatus() {
    const s = { setUp: isSetUp(), pausedUntil: null, why: null, lastOk: null, lastProblem: null, problem: null };
    const [[row]] = await pool.execute('SELECT * FROM destiny_api_state WHERE id = 1').catch(() => [[]]);
    if (!row) return s;
    const until = Number(row.paused_until_ms);
    return {
        ...s, lastOk: row.last_ok_at, lastProblem: row.last_problem_at, problem: row.last_problem ? new BungieError(row.last_problem).message : null,
        ...(until > Date.now() ? { pausedUntil: until, why: new BungieError(row.paused_why || 'busy').message } : {}),
    };
}

// ── a call ──────────────────────────────────────────────────────────────────────────────────

function kindOf(status, code) {
    if (BAD_KEY.has(code) || (code === null && status === 401)) return 'not_set_up';
    if (status === 503) return 'maintenance';
    if (code === 5) return 'off';
    if (THROTTLED.has(code) || status === 429) return 'busy';
    if (PRIVATE.has(code)) return 'private';
    if (MISSING.has(code) || (code === null && status === 404)) return 'not_found';
    return 'failed';
}

/** For tests: another fetch, another way to wait. */
export const seams = { fetch: (...a) => fetch(...a), sleep: (ms) => new Promise((r) => { setTimeout(r, ms); }) };

/**
 * One call. `path` starts after /Platform; ids in it were checked by whoever calls. Resolves with `Response`, throws a BungieError.
 *   maxWait   how long it may stand in line: a few seconds for a person, longer for a job
 *   bearer    the token of somebody who signed in a moment ago. What is wrong with it is about them, and stops nobody else's calls
 */
export async function askBungie(path, { body = null, maxWait = 6000, bearer = null } = {}) {
    if (!isSetUp()) throw new BungieError('not_set_up');
    if (offUntil.get(partOf(path)) > Date.now()) throw new BungieError('off');
    const at = await turn(maxWait);
    if (at > Date.now()) await seams.sleep(at - Date.now());

    let res, answer;
    try {
        res = await seams.fetch(`${BASE}${path}`, {
            method: body ? 'POST' : 'GET',
            headers: { 'X-API-Key': theKey(), 'User-Agent': USER_AGENT, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
            body: body ? JSON.stringify(body) : undefined,
            redirect: 'manual',   // a redirect would carry the key to wherever it points
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        answer = await res.json().catch(() => null);
    } catch (err) {
        logger.warn(`[Destiny] no answer from Bungie (${err?.cause?.code || err?.name || 'error'})`);
        await note('failed', null);
        throw new BungieError('failed');
    }

    const code = Number.isInteger(answer?.ErrorCode) ? answer.ErrorCode : null;
    const throttle = Math.max(Number(answer?.ThrottleSeconds) || 0, 0) * 1000;
    if (res.status === 200 && code === 1) {
        if (throttle) await pause(throttle, 'busy');
        await note('ok');
        return answer.Response ?? null;
    }
    const asPerson = bearer && (res.status === 401 || code === 99);
    const kind = asPerson ? 'failed' : kindOf(res.status, code);
    if (kind === 'busy') await pause(Math.max(throttle, (Number(res.headers?.get?.('retry-after')) || 0) * 1000, 5000), 'busy');
    else if (kind === 'maintenance') await pause(Math.max(throttle, 60_000), 'maintenance');
    else if (kind === 'off') offUntil.set(partOf(path), Date.now() + OFF_MS);
    else if (kind === 'not_set_up') await pause(5 * 60_000, 'not_set_up');
    else if (throttle) await pause(throttle, 'busy');
    if (!asPerson) await note(kind, code);
    if (kind !== 'private' && kind !== 'not_found') logger.warn(`[Destiny] Bungie answered ${res.status}, ErrorCode ${code ?? 'none'}`);
    throw new BungieError(kind, { code });
}

// ── memory ──────────────────────────────────────────────────────────────────────────────────

const kept = new Map();   // key -> { until, value: Promise }
const MAX_KEPT = 500;

/** The value of `make()` for `ms`; who asks for the same thing meanwhile gets the same answer. A failure is not kept. */
export function remember(key, ms, make) {
    const hit = kept.get(key);
    if (hit && hit.until > Date.now()) return hit.value;
    const value = Promise.resolve().then(make);
    kept.delete(key);
    if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value);
    kept.set(key, { until: Date.now() + ms, value });
    value.catch(() => { if (kept.get(key)?.value === value) kept.delete(key); });
    return value;
}
export function _reset() { kept.clear(); offUntil.clear(); Object.assign(own, { next: 0, pausedUntil: 0, why: null }); saidOk = 0; }
