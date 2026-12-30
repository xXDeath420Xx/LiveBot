/*
 * The words of a song, for /music lyrics, the panel's Lyrics button (core/music-lyrics-live.js) and the web player.
 *
 * lrclib.net is asked first: free, made for programs, and it knows for many songs when each line is sung. When it has nothing,
 * api.lyrics.ovh (text only). Only when a person opens the lyrics, one question at a time, and what came back is kept
 * (song_lyrics, migration 670): 30 days, "nothing found" for one day, since lrclib.net goes looking for songs it was asked
 * about. Title, artist and length of the song leave the bot, never who asked.
 * Tested in tests/music-lyrics.test.js.
 */
import crypto from 'node:crypto';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { safeFetch } from '../utils/safe-fetch.js';
import { seedOf } from './music-autoplay.js';
import { plainTitle } from './music-queue-snapshot.js';

const LRCLIB = 'https://lrclib.net/api', OVH = 'https://api.lyrics.ovh/v1';
export const KEEP_DAYS = 30;
const EMPTY_DAYS = 1;
const SAME_LENGTH = 3;          // seconds: times fit only the recording they were made for
const PAUSE_MS = 250;           // between two questions to lrclib.net, as its documentation asks

/** The service did not answer, or asked us to wait: nothing is known about the song, and nothing is kept. */
export class LyricsBusy extends Error {}

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function getJson(url) {
    const r = await safeFetch(url, { timeoutMs: 8_000, maxBytes: 4 * 1024 * 1024, accept: 'application/json' });
    return JSON.parse(r.text);
}
const live = { getJson, sleep, now: Date.now, db: pool };

/* ---- which song is it */
const BRACKETS = /[([][^()[\]]{0,100}[)\]]/g;
const VERSION = /\s+[-–—]\s+(?:[^-–—]{0,40}\b(?:remaster(?:ed)?|version|edit|mix|live|mono|stereo|bonus track|soundtrack)\b).{0,40}$/i;
const plainOf = (title) => String(title || '').slice(0, 300).replace(VERSION, '').replace(BRACKETS, ' ').replace(/\s{2,}/g, ' ').trim();
const words = (s) => String(s || '').slice(0, 300).toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(BRACKETS, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const within = (a, b) => !!a && !!b && (` ${a} `.includes(` ${b} `) || ` ${b} `.includes(` ${a} `));

/** Title, artist and length of a track of the player: uploads are taken apart as for autoplay, versions and guests left out. */
export function songOf(track) {
    const seed = seedOf({ title: plainTitle(track), author: track?.author, url: track?.url });
    return { title: plainOf(seed.title) || seed.title, artist: seed.artist, seconds: Math.round((Number(track?.durationMS) || 0) / 1000) };
}

/* ---- the two sources */
let waitUntil = 0;   // lrclib.net said how long to wait
async function lrclib(path, query, d) {
    if (d.now() < waitUntil) throw new LyricsBusy('waiting as asked');
    const params = new URLSearchParams(Object.entries(query).filter(([, v]) => v).map(([k, v]) => [k, String(v)]));
    try { return await d.getJson(`${LRCLIB}/${path}?${params}`); } catch (err) {
        if (err?.status === 404) return null;
        if (err?.status === 400) return null;     // a title it cannot use
        // As long as it says, and a little more at random, as its documentation asks; half a minute when it does not answer at all.
        const told = err?.status === 429 || err?.status === 503;
        waitUntil = d.now() + (told ? Math.max(1, Math.min(3600, Number(err.retryAfter) || 60)) * (1 + Math.random() * 0.3) : 30) * 1000;
        throw new LyricsBusy(err?.message || 'no answer');
    }
}
const asLyrics = (r, song) => {
    const fits = !song.seconds || !Number(r.duration) || Math.abs(Number(r.duration) - song.seconds) <= SAME_LENGTH;
    const plain = r.plainLyrics || parseSynced(r.syncedLyrics).map((l) => l.text).join('\n') || null;
    return r.instrumental || plain ? { source: 'lrclib.net', instrumental: !!r.instrumental, synced: fits ? r.syncedLyrics || null : null, plain } : null;
};

async function fromLrclib(song, d) {
    const length = song.seconds >= 1 && song.seconds <= 3600 ? song.seconds : null;
    if (length) {
        const exact = await lrclib('get', { track_name: song.title, artist_name: song.artist, duration: length }, d);
        if (exact) return asLyrics(exact, song);
        await d.sleep(PAUSE_MS);
    }
    // Another recording of it: its words, and its times only when it is as long.
    const list = await lrclib('search', { track_name: song.title, artist_name: song.artist }, d);
    const [title, artist] = [words(song.title), words(song.artist.split(/,|&|\bfeat\b|\bft\b/i)[0])];
    const off = (r) => (song.seconds ? Math.abs((Number(r.duration) || 0) - song.seconds) : 0);
    const same = (Array.isArray(list) ? list : []).filter((r) => (r.plainLyrics || r.syncedLyrics) && words(plainOf(r.trackName)) === title && within(words(r.artistName), artist));
    same.sort((a, b) => Number(off(b) <= SAME_LENGTH && !!b.syncedLyrics) - Number(off(a) <= SAME_LENGTH && !!a.syncedLyrics) || off(a) - off(b));
    return same.length ? asLyrics(same[0], song) : null;
}

async function fromOvh(song, d) {
    const r = await d.getJson(`${OVH}/${encodeURIComponent(song.artist)}/${encodeURIComponent(song.title)}`).catch(() => null);
    const plain = String(r?.lyrics || '').replace(/\r\n?/g, '\n').replace(/^Paroles de la chanson [^\n]*\n/, '').replace(/\n{3,}/g, '\n\n').trim();
    return plain ? { source: 'lyrics.ovh', instrumental: false, synced: null, plain } : null;
}

/* ---- what was found is kept */
const memory = new Map();       // key -> { at, found }
const running = new Map();      // key -> promise: two people asking at once are one question
let line = Promise.resolve();   // one song after the other
const keyOf = (s) => crypto.createHash('sha1').update(`${words(s.artist)}|${words(s.title)}|${s.seconds}`).digest('hex');
const fresh = (at, found, now) => now - at < (found ? KEEP_DAYS : EMPTY_DAYS) * 86_400_000;

async function kept(key, d) {
    const here = memory.get(key);
    if (here && fresh(here.at, here.found, d.now())) return here;
    const [rows] = await d.db.execute('SELECT source, instrumental, synced, plain, fetched_at FROM song_lyrics WHERE song_key = ?', [key]).catch(() => [[]]);   // before migration 670
    if (!rows.length) return null;
    const [r] = rows;
    const row = { at: new Date(r.fetched_at).getTime(), found: r.source ? { source: r.source, instrumental: !!Number(r.instrumental), synced: r.synced, plain: r.plain } : null };
    return fresh(row.at, row.found, d.now()) ? row : null;
}
function remember(key, at, found) {
    memory.set(key, { at, found });
    if (memory.size > 200) memory.delete(memory.keys().next().value);
}

/**
 * @param {{ title: string, artist: string, seconds: number }} song  see songOf
 * @returns {Promise<{ source: string, instrumental: boolean, synced: string|null, plain: string|null } | null>} null: nobody has them
 * @throws {LyricsBusy} nobody could be asked just now
 */
export async function lyricsFor(song, deps = {}) {
    const d = { ...live, ...deps };
    if (!song?.title || !song.artist) return null;
    const key = keyOf(song);
    const before = await kept(key, d);
    if (before) { remember(key, before.at, before.found); return before.found; }
    if (running.has(key)) return running.get(key);

    const asking = line.catch(() => {}).then(async () => {
        let busy = null, found = null;
        try { found = await fromLrclib(song, d); } catch (err) { if (!(err instanceof LyricsBusy)) throw err; busy = err; }
        found ??= await fromOvh(song, d);
        if (!found && busy) throw busy;
        remember(key, d.now(), found);
        await d.db.execute(
            `INSERT INTO song_lyrics (song_key, title, artist, seconds, source, instrumental, synced, plain) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE source = VALUES(source), instrumental = VALUES(instrumental), synced = VALUES(synced), plain = VALUES(plain), fetched_at = CURRENT_TIMESTAMP`,
            [key, song.title.slice(0, 255), song.artist.slice(0, 255), song.seconds, found?.source ?? null, found?.instrumental ? 1 : 0, found?.synced ?? null, found?.plain ?? null],
        ).catch((err) => logger.debug(`[Lyrics] Not kept: ${err.message}`));
        logger.info(`[Lyrics] ${found ? `found at ${found.source}${found.synced ? ', with times' : ''}` : 'nobody has them'}: ${song.artist} - ${song.title}`);
        return found;
    }).finally(() => running.delete(key));
    line = asking;
    running.set(key, asking);
    return asking;
}

/* ---- lines with their times */
/** "[00:17.12] I feel your breath" as { at: 17120, text }, in order. A line can be sung more than once. */
export function parseSynced(lrc) {
    const text = String(lrc || ''), lines = [];
    const shift = Number(/^\[offset:\s*([+-]?\d+)\s*\]/im.exec(text)?.[1]) || 0;
    for (const raw of text.split(/\r?\n/)) {
        const stamps = /^(?:\s*\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+/.exec(raw)?.[0];
        if (!stamps) continue;
        const words_ = raw.slice(stamps.length).replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '').replace(/\s{2,}/g, ' ').trim();
        for (const [, m, s] of stamps.matchAll(/\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g)) {
            lines.push({ at: Math.max(0, Math.round((Number(m) * 60 + Number(s.replace(':', '.'))) * 1000) - shift), text: words_ });
        }
    }
    return lines.sort((a, b) => a.at - b.at);
}

/** The line that is sung at `ms`: its index, or -1 before the first. */
export function lineAt(lines, ms) {
    let from = 0, to = lines.length;
    while (from < to) { const mid = (from + to) >> 1; if (lines[mid].at <= ms) from = mid + 1; else to = mid; }
    return from - 1;
}

/** Tests: forget what is in memory. */
export function _forgetLyrics() { memory.clear(); running.clear(); waitUntil = 0; line = Promise.resolve(); }
