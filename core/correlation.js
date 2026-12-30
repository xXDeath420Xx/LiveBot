/*
 * One correlation id per request, across processes (2026-11-22).
 *
 * Every slash/button/modal interaction, typed command and dashboard request runs inside an AsyncLocalStorage
 * context holding a short id. utils/logger.js adds it to every line logged inside that context as the field `cid`
 * (in the "Context: {...}" JSON of the line; the message text is unchanged), and the bot-bridge consumer sends it
 * to the owner process in the X-CF-Cid header, which runs the call inside the same id. So one Grafana query,
 *   {job="pm2", owner="certifried"} |= `"cid":"<id>"`
 * (dashboard "Logs: trace by id") shows the whole path: cf-dashboard -> bot-bridge -> CertiFriedUtility / cf-bots.
 *
 * Cost: one AsyncLocalStorage.run() per request and one store lookup per log line; ids are 13 characters
 * (process tag + time + counter, no crypto). Outside a context nothing is added.
 *
 * The context also knows for whom the request runs (2026-12-29): the member who used the command or the button, or who
 * is signed in to the dashboard. core/rest-delete-hook.js notes it with what the bot then changes in Discord, so a log
 * can say "CertiFried, for Alice" (core/log-who.js). It goes to the owner process in X-CF-For, over the bridge only.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export const CID_HEADER = 'x-cf-cid';
export const FOR_HEADER = 'x-cf-for';
const als = new AsyncLocalStorage();
const VALID = /^[A-Za-z0-9._:-]{4,64}$/;
// After this long, what still runs from a request (a timer it set, a loop it started) is no longer put down to that person.
const REQUESTER_MS = 10 * 60_000;

// 2 base-36 characters of the pid, so ids from different processes never collide within the same millisecond
const tag = (process.pid % 1296).toString(36).padStart(2, '0');
let counter = 0;

/** A new id, e.g. "k3m9qz4x1a2f0": pid tag (2) + ms time (8, base 36) + counter (3, 46,656 per ms). */
export function newCorrelationId(now = Date.now()) {
    counter = (counter + 1) % 46656;
    return `${tag}${now.toString(36).slice(-8)}${counter.toString(36).padStart(3, '0')}`;
}

/** An id received from another process (header), or null when it is missing or malformed. */
export function acceptCorrelationId(value) {
    const v = Array.isArray(value) ? value[0] : value;
    return typeof v === 'string' && VALID.test(v) ? v : null;
}

/** The id of the request this code runs for, or undefined outside one. */
export function getCorrelationId() {
    return als.getStore()?.cid;
}

const personOf = (p) => (/^\d{15,25}$/.test(String(p?.userId ?? ''))
    ? { userId: String(p.userId), via: p.via ? String(p.via).slice(0, 100) : null }
    : null);

/**
 * Run fn inside a correlation context: the given id when it is valid, otherwise a new one (never an id inherited from
 * whatever context created the event source: a bot logged in during a dashboard request must not tag its later
 * interactions with that request's id). `requester` is for whom: { userId, via: '/qotd post' | 'dashboard' }.
 */
export function runWithCorrelation(id, fn, requester = null) {
    return als.run({ cid: acceptCorrelationId(id) || newCorrelationId(), requester: personOf(requester), at: Date.now() }, fn);
}

/** For whom an interaction runs: who used it, and for a slash command the command as they typed it ("/fun imagine"). */
export function requesterOf(interaction) {
    let via = null;
    try {
        if (interaction?.isChatInputCommand?.()) {
            via = `/${[interaction.commandName, interaction.options.getSubcommandGroup(false), interaction.options.getSubcommand(false)].filter(Boolean).join(' ')}`;
        } else if (interaction?.isContextMenuCommand?.()) via = `"${interaction.commandName}" menu`;
    } catch { /* the command without its parts */ }
    return interaction?.user?.id ? { userId: interaction.user.id, via } : null;
}

/** Say for whom the current request runs, where that is only known later (the dashboard's sign-in, the command a message turned out to be). */
export function setRequester(userId, via = null) {
    const store = als.getStore();
    if (store) store.requester = personOf({ userId, via }) || store.requester || null;
}

/** { userId, via } of the person the current request runs for, or null outside one. */
export function getRequester(now = Date.now()) {
    const store = als.getStore();
    return store?.requester && now - (store.at ?? now) < REQUESTER_MS ? store.requester : null;
}

/** The person in an X-CF-For header (core/bot-bridge/server.js, after its secret), or null. */
export function acceptRequester(value) {
    const [userId, via] = String(Array.isArray(value) ? value[0] : value ?? '').split('|');
    try { return personOf({ userId, via: via ? decodeURIComponent(via) : null }); } catch { return personOf({ userId }); }
}

/** Run fn outside any correlation context (gateway events that are not requests of their own). */
export function runWithoutCorrelation(fn) {
    return als.getStore() ? als.exit(fn) : fn();
}

/** Express middleware: takes X-CF-Cid / X-Correlation-Id from the request (cf-edge, another process) or makes one. */
export function correlationMiddleware() {
    return function correlation(req, res, next) {
        const cid = acceptCorrelationId(req.headers[CID_HEADER]) || acceptCorrelationId(req.headers['x-correlation-id']) || newCorrelationId();
        req.cid = cid;
        try { if (!res.headersSent) res.setHeader('X-CF-Cid', cid); } catch { /* headers already sent */ }
        als.run({ cid, at: Date.now() }, next);
    };
}

/** Headers to send with an outgoing internal call (empty outside a context). */
export function correlationHeaders() {
    const cid = getCorrelationId();
    if (!cid) return {};
    const who = getRequester();
    return { [CID_HEADER]: cid, ...(who ? { [FOR_HEADER]: `${who.userId}${who.via ? `|${encodeURIComponent(who.via)}` : ''}` } : {}) };
}
