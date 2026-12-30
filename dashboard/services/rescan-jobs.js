/*
 * The latest "Rescan live" of each server (Streamers page). The page asks again every few seconds how far it is, and any of the
 * dashboard processes may answer, so each of them keeps a copy: a change is sent to the others over core/cache-bus.js. Without the
 * bus only the process that runs the scan knows about it, and the page hears "idle" from the others (LIVE-9, 2026-12-29).
 */
import { registerInvalidator, publishInvalidate } from '../../core/cache-bus.js';

const NAME = 'dashboard/services/rescan-jobs.js#set';
/** Forgotten after this long, also a "running" whose process went away. */
export const RESCAN_TTL_MS = 10 * 60_000;

export function createRescanJobs({ register = registerInvalidator, publish = publishInvalidate, ttlMs = RESCAN_TTL_MS } = {}) {
    const jobs = new Map(); // guildId -> { status, startedAt, finishedAt, result, error }
    const keep = (guildId, job) => {
        jobs.set(guildId, job);
        setTimeout(() => { if (jobs.get(guildId) === job) jobs.delete(guildId); }, ttlMs).unref?.();
    };
    register(NAME, keep);
    return {
        get: (guildId) => jobs.get(String(guildId)) || null,
        set(guildId, job) { keep(String(guildId), job); publish(NAME, [String(guildId), job]); },
    };
}
