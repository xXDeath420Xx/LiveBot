/*
 * A viewer's own place in streamers' line-ups (profile settings `viewerQueue`), for /privacy and /privacy/viewer, and the
 * nightly YouTube clean-up.
 *
 *   lineupExport({ db, store, accounts, rowLimit, logger })   → { tables: { [prefix]lineup_places_about_you: rows[] } }
 *   lineupDelete({ db, store, accounts, onLineupChange, logger }) → { [prefix]lineup_places: count }
 *   sweepOldYoutube({ db, store, now, onLineupChange, logger }) → { profiles, removed }   (jobs/retention-sweeper.js, daily)
 *   withDiscordAccount(accounts, discordUserId) → accounts plus { platform: 'discord', id }: a Discord user's /privacy also
 *     covers the places they took from Discord (the panel's channel or its buttons; key discord:<their id>)
 *
 * Only profiles whose queue text contains one of the account ids are read (a LIKE prefilter on the queue alone, then an
 * exact platform + id match through lineup.js), at most SCAN_LIMIT of them (logged when reached). Deleting goes through
 * store.updateSettingsKey with the line-up's own reducer, so it takes the same row lock as chat and the dashboard and never
 * overwrites a concurrent change. A profile that fails is logged and skipped; the others still run.
 * `onLineupChange(profileId)` refreshes the Discord panel when this runs where the panel lives; the privacy code in the
 * dashboard cannot reach it, so there the panel's 60 second tick picks the change up.
 *
 * sweepOldYoutube: YouTube viewers' places go 30 days after they joined (YouTube API Services; lineup.js leaves them out
 * of every read and every change already). This stores that for the line-ups nobody changed since: every profile whose
 * queue mentions "youtube", in pages of SCAN_LIMIT by id, rewritten only when lineup.js finds an expired entry.
 */
import { lineupOf, toStored, entryKey, removeKey, youtubeExpired } from './lineup.js';
import defaultLogger from '../../../utils/logger.js';

const SCAN_LIMIT = 500;
const SWEEP_PAGES = 200;   // 100,000 profiles a night at most
const likeEscape = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
const say = (logger, level, msg, meta) => { try { (logger || defaultLogger)?.[level]?.(`[LineupPrivacy] ${msg}`, meta); } catch { /* ignore */ } };

async function candidateProfiles(db, store, accounts, logger) {
    const ids = [...new Set((accounts || []).filter((a) => a?.id != null && a.id !== '').map((a) => String(a.id)))];
    if (!ids.length) return [];
    const t = `\`${store.table('profiles')}\``;
    const where = ids.map(() => "JSON_EXTRACT(settings, '$.viewerQueue') LIKE ?").join(' OR ');
    const [rows] = await db.query(
        `SELECT id, display_name FROM ${t} WHERE settings IS NOT NULL AND JSON_VALID(settings) AND (${where}) ORDER BY id LIMIT ${SCAN_LIMIT}`,
        ids.map((i) => `%${likeEscape(i)}%`));
    if (rows.length >= SCAN_LIMIT) say(logger, 'warn', `line-up scan stopped at ${SCAN_LIMIT} profiles; places in later ones are not included`, { accounts: ids.length });
    return rows;
}

/** A Discord user's accounts for the line-up: the linked ones and their own Discord id (places taken from Discord). */
export function withDiscordAccount(accounts, discordUserId) {
    const list = (Array.isArray(accounts) ? accounts : []).filter(Boolean);
    const id = String(discordUserId ?? '');
    if (!/^\d{5,20}$/.test(id) || list.some((a) => a.platform === 'discord' && String(a.id) === id)) return list;
    return [...list, { platform: 'discord', id }];
}

const keysOf = (accounts) => new Set((accounts || []).map((a) => entryKey(a.platform, String(a.id))).filter(Boolean));
const tell = (onLineupChange, pid) => { try { const r = onLineupChange?.(pid); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch { /* the panel's tick catches up */ } };

export async function lineupExport({ db, store, accounts = [], rowLimit = 1000, logger = null } = {}) {
    const tables = {};
    const rows = [];
    let profiles = [];
    try { profiles = await candidateProfiles(db, store, accounts, logger); } catch (err) { say(logger, 'warn', 'line-up export: profiles not readable', { error: err?.message }); }
    const keys = keysOf(accounts);
    for (const p of profiles) {
        try {
            const st = lineupOf(await store.getSettingsKey(p.id, 'viewerQueue'));
            for (const [where, arr] of [['playing now', st.playing], ['waiting', st.list]]) {
                arr.forEach((e, i) => {
                    if (!keys.has(e.key) || rows.length >= rowLimit) return;
                    rows.push({ streamer: p.display_name || `Streamer ${p.id}`, status: where, spot: where === 'waiting' ? i + 1 : null, platform: e.platform, login: e.login, name: e.name, note: e.note, joined_at: e.at });
                });
            }
        } catch (err) { say(logger, 'warn', 'line-up export: one profile failed', { profileId: Number(p.id), error: err?.message }); }
    }
    if (rows.length) tables[`${store.prefix}lineup_places_about_you`] = rows;
    return { tables };
}

export async function lineupDelete({ db, store, accounts = [], onLineupChange = null, logger = null } = {}) {
    const counts = {};
    let n = 0;
    let profiles = [];
    try { profiles = await candidateProfiles(db, store, accounts, logger); } catch (err) { say(logger, 'warn', 'line-up delete: profiles not readable', { error: err?.message }); }
    const keys = keysOf(accounts);
    for (const p of profiles) {
        try {
            const removed = await store.updateSettingsKey(p.id, 'viewerQueue', (raw) => {
                let st = lineupOf(raw); let count = 0;
                for (const k of keys) { const r = removeKey(st, k); if (r.changed) { st = r.state; count += 1; } }
                return { value: count ? toStored(st) : undefined, result: count };
            });
            if (removed) { n += removed; tell(onLineupChange, p.id); }
        } catch (err) { say(logger, 'warn', 'line-up delete: one profile failed', { profileId: Number(p.id), error: err?.message }); }
    }
    if (n) counts[`${store.prefix}lineup_places`] = n;
    return counts;
}

/** The nightly clean-up of YouTube places past their 30 days in line-ups nobody changed since. */
export async function sweepOldYoutube({ db, store, now = () => Date.now(), onLineupChange = null, logger = null } = {}) {
    const t = `\`${store.table('profiles')}\``;
    let after = 0; let profiles = 0; let removed = 0;
    for (let page = 0; page < SWEEP_PAGES; page++) {
        const [rows] = await db.query(
            `SELECT id FROM ${t} WHERE id > ? AND settings IS NOT NULL AND JSON_VALID(settings)
               AND JSON_EXTRACT(settings, '$.viewerQueue') LIKE '%youtube%' ORDER BY id LIMIT ${SCAN_LIMIT}`, [after]);
        for (const { id } of rows) {
            after = Number(id);
            try {
                const gone = await store.updateSettingsKey(id, 'viewerQueue', (raw) => {
                    const at = now();
                    const k = youtubeExpired(raw, { now: at });
                    return { value: k ? toStored(lineupOf(raw, { now: at })) : undefined, result: k };
                });
                if (gone) { profiles += 1; removed += gone; tell(onLineupChange, Number(id)); }
            } catch (err) { say(logger, 'warn', 'YouTube line-up sweep: one profile failed', { profileId: Number(id), error: err?.message }); }
        }
        if (rows.length < SCAN_LIMIT) return { profiles, removed };
    }
    say(logger, 'warn', `YouTube line-up sweep stopped after ${SWEEP_PAGES * SCAN_LIMIT} profiles; the rest go next run`);
    return { profiles, removed };
}

export default { lineupExport, lineupDelete, sweepOldYoutube, withDiscordAccount };
