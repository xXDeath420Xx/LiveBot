/*
 * Take the renames of counter channels out of the Action log (audit_logs), for the time before the bot stopped writing
 * them (core/counter-channels.js, 2026-12-29).
 *
 *   node scripts/clean-counter-logs.mjs                  dry run: reads, prints the numbers, changes nothing
 *   node scripts/clean-counter-logs.mjs --apply          saves the rows to a file first, then removes them
 *   node scripts/clean-counter-logs.mjs --apply --out F  the same, into this file (it must not exist yet)
 *   node scripts/clean-counter-logs.mjs --restore F      puts the rows of such a file back
 *
 * Removed are CHANNEL_UPDATE rows where the name was all that changed, and in the name nothing but numbers, times or on/off
 * signs, in a channel with at least MIN_RENAMES of them: a channel somebody renamed once from "room 1" to "room 2" stays. Rows
 * that name a person as the one who did it stay too, and so do the rows of servers that chose to log counter channels.
 *
 * Safe to stop and to run again: the file is complete before the first row is removed, and a second run takes what is
 * left into a file of its own.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { onlyCounterChanged } from '../core/counter-channels.js';

export const MIN_RENAMES = 3;
const READ = 5000;
const WRITE = 500;
const PAUSE_MS = 100;
const COLUMNS = ['id', 'guild_id', 'event_type', 'user_id', 'target_id', 'moderator_id', 'channel_id', 'action', 'reason', 'old_value', 'new_value', 'metadata', 'timestamp'];

const json = (text) => { try { return typeof text === 'string' ? JSON.parse(text) : text || {}; } catch { return {}; } };

/** Is this row the rename of a counter? */
export function isCounterRow(row) {
    const meta = json(row.metadata);
    if ((meta.changes || []).length !== 1) return false;
    if (row.moderator_id && !meta.by?.bot) return false;   // a person did it
    return onlyCounterChanged(json(row.old_value).name, json(row.new_value).name);
}

/** @returns {Promise<{ read: number, matching: number, channels: Array<{ guildId: string, channelId: string, ids: any[] }> }>} */
export async function findCounterRows(db, { wants = new Set() } = {}) {
    const channels = new Map();
    let last = 0;
    let read = 0;
    let matching = 0;
    for (;;) {
        const [rows] = await db.query(
            `SELECT id, guild_id, target_id, moderator_id, old_value, new_value, metadata FROM audit_logs
              WHERE event_type = 'CHANNEL_UPDATE' AND id > ? ORDER BY id LIMIT ${READ}`, [last]);
        if (!rows.length) break;
        last = rows.at(-1).id;
        read += rows.length;
        for (const row of rows) {
            if (!isCounterRow(row)) continue;
            matching++;
            if (wants.has(String(row.guild_id))) continue;
            const key = `${row.guild_id}:${row.target_id}`;
            if (!channels.has(key)) channels.set(key, { guildId: String(row.guild_id), channelId: String(row.target_id), ids: [] });
            channels.get(key).ids.push(row.id);
        }
    }
    return { read, matching, channels: [...channels.values()].filter((c) => c.ids.length >= MIN_RENAMES).sort((a, b) => b.ids.length - a.ids.length) };
}

const chunks = function* (list, size) { for (let i = 0; i < list.length; i += size) yield list.slice(i, i + size); };
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Save these rows, one JSON object a line, gzipped. Reads the file back before it says how many there are. */
export async function saveRows(db, ids, file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = [];
    const columns = COLUMNS.map((c) => (c === 'timestamp' ? "DATE_FORMAT(`timestamp`, '%Y-%m-%d %H:%i:%s') AS `timestamp`" : c)).join(', ');
    for (const part of chunks(ids, READ)) {
        const [rows] = await db.query(`SELECT ${columns} FROM audit_logs WHERE id IN (?)`, [part]);
        for (const row of rows) lines.push(JSON.stringify({ ...row, id: String(row.id), metadata: typeof row.metadata === 'string' ? row.metadata : JSON.stringify(row.metadata) }));
    }
    fs.writeFileSync(file, zlib.gzipSync(lines.join('\n') + '\n'), { flag: 'wx', mode: 0o600 });
    return readRows(file).length;
}

const readRows = (file) => zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

export async function removeRows(db, ids, { pauseMs = PAUSE_MS, say = () => {} } = {}) {
    let removed = 0;
    for (const part of chunks(ids, WRITE)) {
        const [r] = await db.query("DELETE FROM audit_logs WHERE event_type = 'CHANNEL_UPDATE' AND id IN (?)", [part]);
        removed += r.affectedRows;
        if (removed % 5000 < WRITE) say(`removed ${removed} of ${ids.length}`);
        await pause(pauseMs);
    }
    return removed;
}

export async function restoreRows(db, file, { pauseMs = PAUSE_MS } = {}) {
    let back = 0;
    for (const part of chunks(readRows(file), WRITE)) {
        const [r] = await db.query(`INSERT IGNORE INTO audit_logs (${COLUMNS.map((c) => `\`${c}\``).join(', ')}) VALUES ?`, [part.map((row) => COLUMNS.map((c) => row[c] ?? null))]);
        back += r.affectedRows;
        await pause(pauseMs);
    }
    return back;
}

/** Servers that chose "Also log counter channels" (migration 785). */
async function serversThatWantThem(db) {
    try {
        const [rows] = await db.query('SELECT guild_id FROM logging_config WHERE log_counter_channels = 1');
        return new Set(rows.map((r) => String(r.guild_id)));
    } catch { return new Set(); }
}

export async function main(db, argv, { say = console.log, root = process.cwd(), now = new Date(), pauseMs = PAUSE_MS } = {}) {
    const value = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : null; };
    if (argv.includes('--restore')) {
        const file = value('--restore');
        if (!file) throw new Error('--restore needs the file to read');
        say(`put back ${await restoreRows(db, file, { pauseMs })} rows from ${file}`);
        return;
    }
    const { read, matching, channels } = await findCounterRows(db, { wants: await serversThatWantThem(db) });
    const ids = channels.flatMap((c) => c.ids);
    say(`${read} channel changes in the log, ${matching} of them only change a number, a time or a sign in the name`);
    say(`${ids.length} of these are in ${channels.length} counter channels of ${new Set(channels.map((c) => c.guildId)).size} servers:`);
    for (const c of channels) say(`  server ${c.guildId}  channel ${c.channelId}  ${c.ids.length}`);
    if (!argv.includes('--apply')) { say('dry run: nothing saved, nothing removed. Run again with --apply.'); return; }
    if (!ids.length) { say('nothing to remove'); return; }
    const file = value('--out') || path.join(root, 'backups', `counter-logs-${now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}.ndjson.gz`);
    const saved = await saveRows(db, ids, file);
    if (saved !== ids.length) throw new Error(`only ${saved} of ${ids.length} rows are in ${file}: nothing removed`);
    say(`saved ${saved} rows to ${file}`);
    say(`removed ${await removeRows(db, ids, { say, pauseMs })} rows. To put them back: node scripts/clean-counter-logs.mjs --restore ${file}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await import('dotenv/config');
    const { default: pool } = await import('../utils/db.js');
    const say = (text) => fs.writeSync(1, `${text}\n`);
    try {
        await main(pool, process.argv.slice(2), { say, root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..') });
    } catch (error) {
        fs.writeSync(2, `failed: ${error.message}\n`);
        process.exitCode = 1;
    }
    process.exit(process.exitCode || 0);
}
