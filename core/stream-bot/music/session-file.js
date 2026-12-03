/*
 * Stream bot music: the player's session on disk, so the music carries on after a bot restart (2026-12-02).
 * A restart (every deploy) used to leave the stream music stopped until the streamer said "play" again.
 *
 *   createSessionFile({ file?, now?, logger? })
 *     .write(sessions)           { [profileId]: snapshot } → the file, atomically (temp file + rename); never throws
 *     .read()                    → { [profileId]: snapshot } ({} when missing or unreadable)
 *   restorable(sessions, now, maxAgeMs)  → [[profileId, snapshot]] saved within maxAgeMs, music on or paused by the streamer
 *
 * A file, not the profile's settings JSON: the snapshot carries up to SNAP_LIMITS songs and is written every few seconds
 * while music plays, and the profile row is read on every event. One process (the main bot) runs the player.
 * Default folder: STREAM_MUSIC_DATA_DIR, else MUSIC_HEALTH_DATA_DIR (tests point it at a temp folder), else <repo>/data.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const RESUME_MAX_AGE_MS = 30 * 60_000;

export function defaultSessionFile() {
    const dir = process.env.STREAM_MUSIC_DATA_DIR || process.env.MUSIC_HEALTH_DATA_DIR || path.join(ROOT, 'data');
    return path.join(dir, 'stream-music-sessions.json');
}

export function createSessionFile({ file = defaultSessionFile(), logger = null } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamMusic] ${msg}`, meta); } catch { /* ignore */ } };
    return {
        file,
        write(sessions) {
            try {
                fs.mkdirSync(path.dirname(file), { recursive: true });
                const tmp = `${file}.${process.pid}.tmp`;
                fs.writeFileSync(tmp, JSON.stringify({ v: 1, sessions }), { mode: 0o600 });
                fs.renameSync(tmp, file);
                return true;
            } catch (err) { log('warn', 'music session could not be saved', { error: err?.message }); return false; }
        },
        read() {
            try {
                const j = JSON.parse(fs.readFileSync(file, 'utf8'));
                return j && j.v === 1 && j.sessions && typeof j.sessions === 'object' ? j.sessions : {};
            } catch { return {}; }
        },
    };
}

export function restorable(sessions, now, maxAgeMs = RESUME_MAX_AGE_MS) {
    return Object.entries(sessions || {})
        .filter(([id, s]) => /^\d{1,15}$/.test(id) && s && Number.isFinite(Number(s.savedAt)) && now - Number(s.savedAt) <= maxAgeMs && now - Number(s.savedAt) >= 0
            && (s.running || s.current?.userPaused))
        .map(([id, s]) => [Number(id), s]);
}

export default { createSessionFile, restorable, defaultSessionFile, RESUME_MAX_AGE_MS };
