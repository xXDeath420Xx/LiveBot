/*
 * Stream bot import from Firebot and Streamer.bot (docs/superpowers/specs/2026-11-19-stream-bot-design.md §6).
 *
 *   readUpload({ name, buffer, wantViewers, as }) → { bundle, skipped: [{ path, reason }], kind }   throws ImportError
 *       Accepts: a Firebot setup (.firebotsetup JSON), a zipped Firebot profile folder, a Streamer.bot import string
 *       or .sb file (text), a Streamer.bot export JSON, a zipped Streamer.bot data folder; Wave H (gap #24): the JSON that
 *       Nightbot's and StreamElements' own APIs return (nightbot.js, streamelements.js; several files of one source are
 *       combined in the preview, mergeBundles) and a loyalty CSV (username, points, watch minutes); a typed list of commands
 *       (typed-list.js; as: 'list' when it came from its own box, so nothing else is guessed); a command exported from Mix It Up
 *       (.miucommand, mixitup.js: one command a file, so several uploads are combined in the preview, and a zip of them is read
 *       in one go). Programs and scripts are
 *       refused or skipped unread; credentials are stripped by the parsers and once more here, and a bundle that
 *       still scans as holding one is refused.
 *   createImportService({ store, importStore, db, logger }) → { preview, clear, getPreview, run, … } for the route
 *
 * Module map: zip.js (ZIP reader), secrets.js (strip and scan), variables.js (variable translation), catalog.js
 * (gaps, integrations, categories), firebot.js / streamerbot.js / mixitup.js (parsers → bundle), mapper.js (bundle → plan),
 * report.js (what the page shows), apply.js (writes, idempotent), remove.js (takes an import out again), privacy.js (/privacy export rows).
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { readZip, isZip, looksExecutable, ImportError } from './zip.js';
import { stripSecrets, scanForSecrets } from './secrets.js';
import { parseFirebot } from './firebot.js';
import { parseStreamerbot, decodeImportString } from './streamerbot.js';
import { isMixItUp, parseMixItUp } from './mixitup.js';
import { buildPlan, SOURCE_LABEL } from './mapper.js';
import { dedupeCommands } from './dedupe.js';
import { reportOf } from './report.js';
import { applyPlan } from './apply.js';
import { planRemoval, removeImport } from './remove.js';
import { isNightbot, parseNightbot } from './nightbot.js';
import { parseMoobot } from './moobot.js';
import { isTypedList, parseTypedList, LIST_MAX } from './typed-list.js';
import { fetchPublicLists, PUBLIC_SOURCES } from './public-lists.js';
import { isStreamElements, parseStreamElements, parseLoyaltyCsv } from './streamelements.js';
import { looksLikeLoyaltyCsv, mergeLoyalty } from './bot-common.js';
import { recordActivity, currentActor } from '../activity/log.js';

export { ImportError };
export const UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
export const PREVIEW_TTL_MS = 30 * 60 * 1000;

const text = (b) => b.toString('utf8').replace(/^﻿/, '');
/** A command exported from Mix It Up's command editor. */
const MIU_FILE = /\.miucommand$/i;
/** Firebot and Streamer.bot files that hold nothing but logins and tokens. */
export const CREDENTIAL_FILES = /(^|\/)(auth[^/]*\.json|auth\.db|twitch_data\.db|kick_data\.db|youtube_data\.db|trovo_data\.db|[^/]*\.bak)$/i;

/** Firebot keeps quotes in SQLite (databases/quotes.db + -wal). Read them from a private temp copy. */
async function firebotQuotes(files) {
    const key = [...files.keys()].find((p) => /(^|\/)databases\/quotes\.db$/i.test(p));
    if (!key) return [];
    let Database;
    try { Database = (await import('better-sqlite3')).default; } catch { return []; }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sbimp-'));
    try {
        const dbPath = path.join(dir, 'quotes.db');
        await fs.writeFile(dbPath, files.get(key), { mode: 0o600 });
        const wal = files.get(`${key}-wal`);
        if (wal) await fs.writeFile(`${dbPath}-wal`, wal, { mode: 0o600 });
        const db = new Database(dbPath, { fileMustExist: true });
        try {
            const has = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'quotes'").get();
            return has ? db.prepare('SELECT id, text, originator, creator, game, created_at FROM quotes LIMIT 5000').all() : [];
        } finally { db.close(); }
    } catch {
        return [];
    } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
}

/** What kind of upload is this, and parse it. */
export async function readUpload({ name = '', buffer, wantViewers = false, as = null } = {}) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new ImportError('empty', as === 'list' ? 'Type or paste your commands first.' : 'Choose a file, or paste a Streamer.bot import string.');
    if (buffer.length > UPLOAD_MAX_BYTES) throw new ImportError('too_big', `The upload is larger than ${UPLOAD_MAX_BYTES / 1048576} MB.`);
    if (looksExecutable(buffer)) throw new ImportError('executable', 'That is a program or a script, not a Firebot or Streamer.bot export.');
    let bundle, kind, skipped = [];
    if (isZip(buffer)) {
        const z = readZip(buffer);
        skipped = z.skipped;
        // Files that only hold logins and tokens are dropped unread.
        for (const p of [...z.files.keys()]) {
            if (CREDENTIAL_FILES.test(p)) { z.files.delete(p); skipped.push({ path: p, reason: 'holds logins or tokens (not read)' }); }
        }
        const paths = [...z.files.keys()];
        const isFirebot = paths.some((p) => /(^|\/)(chat\/commands\.json|events\/events\.json|counters\/counters\.json|channel-rewards\.json)$/i.test(p));
        const isSb = paths.some((p) => /(^|\/)(actions\.json|twitch_rewards\.json|users\.dat)$/i.test(p));
        if (isFirebot && !isSb) {
            kind = 'firebot-profile';
            bundle = parseFirebot({ files: z.files, quotes: await firebotQuotes(z.files), wantViewers });
        } else if (isSb && !isFirebot) {
            kind = 'streamerbot-data';
            bundle = parseStreamerbot({ files: z.files, wantViewers });
        } else if (isSb && isFirebot) {
            throw new ImportError('both', 'That archive holds both a Firebot profile and a Streamer.bot data folder. Upload them one at a time.');
        } else if (paths.some((p) => MIU_FILE.test(p))) {
            // Mix It Up saves one command a file; a zip of those files is read as one upload.
            kind = 'mixitup-zip';
            const read = [];
            for (const p of paths.filter((x) => MIU_FILE.test(x)).sort()) {
                let one = null;
                try { one = JSON.parse(text(z.files.get(p)).trim()); } catch { skipped.push({ path: p, reason: 'not valid JSON (not read)' }); continue; }
                if (!isMixItUp(one)) { skipped.push({ path: p, reason: 'not a Mix It Up command (not read)' }); continue; }
                read.push({ file: p, obj: one });
            }
            if (!read.length) throw new ImportError('unknown_miucommand', 'No .miucommand file in that archive is a Mix It Up command.');
            for (const p of paths) if (!MIU_FILE.test(p)) skipped.push({ path: p, reason: 'not a Mix It Up command file (not read)' });
            bundle = parseMixItUp({ commands: read });
        } else {
            throw new ImportError('unknown_zip', 'That archive has neither a Firebot profile (chat/commands.json, events/events.json) nor a Streamer.bot data folder (actions.json), and no Mix It Up command (.miucommand).');
        }
        // A Firebot or Streamer.bot archive is read as that bot's alone: a Mix It Up command inside it is listed, not dropped.
        if (kind !== 'mixitup-zip') for (const p of paths) if (MIU_FILE.test(p)) skipped.push({ path: p, reason: 'Mix It Up command: upload it on its own (not read)' });
    } else {
        const s = text(buffer).trim();
        let obj = null;
        if (as === 'list' || isTypedList(s)) {
            if (s.length > LIST_MAX) throw new ImportError('too_big', `That list is larger than ${LIST_MAX / 1048576} MB. Paste it in several parts.`);
            kind = 'typed-list';
            bundle = parseTypedList(s);
            if (!bundle.commands.length && !bundle.timers.length) throw new ImportError('empty_list', 'No command was found in that list. Write one per line, such as !discord = Join us at discord.gg/example.');
        } else if (s.startsWith('{') || s.startsWith('[')) {
            try { obj = JSON.parse(s); } catch { throw new ImportError('bad_json', 'That file is not valid JSON.'); }
        }
        if (bundle) { /* a typed list */ } else if (obj && (isMixItUp(obj) || (Array.isArray(obj) && obj.length > 0 && obj.every(isMixItUp)))) {
            kind = 'mixitup-command';
            bundle = parseMixItUp({ commands: (Array.isArray(obj) ? obj : [obj]).map((o) => ({ file: name, obj: o })) });
        } else if (MIU_FILE.test(name)) {
            throw new ImportError('unknown_miucommand', 'That file is not a Mix It Up command. Export the command again from its editor in Mix It Up.');
        } else if (!obj && looksLikeLoyaltyCsv(s)) {
            // Wave H (gap #24): a loyalty CSV (username, points, watch minutes), as StreamElements' leaderboard or a sheet.
            kind = 'loyalty-csv';
            bundle = parseLoyaltyCsv(s);
            if (!bundle.viewers) throw new ImportError('empty_csv', 'That CSV has no rows with a viewer name and points or watch time.');
        } else if (obj && isNightbot(obj) && !(obj.streamelements && typeof obj.streamelements === 'object')) {
            kind = 'nightbot-json';
            bundle = parseNightbot(obj);
        } else if (obj && isStreamElements(obj)) {
            kind = 'streamelements-json';
            bundle = parseStreamElements(obj);
        } else if (Array.isArray(obj)) {
            throw new ImportError('unknown_json', 'That JSON list is not a StreamElements commands, timers or quotes list.');
        } else if (obj && (obj.components || /\.firebotsetup$/i.test(name))) {
            kind = 'firebot-setup';
            bundle = parseFirebot({ setup: obj, wantViewers });
        } else if (obj && (obj.data?.actions || obj.actions || obj.meta)) {
            kind = 'streamerbot-export';
            bundle = parseStreamerbot({ exported: obj, wantViewers });
        } else if (!obj) {
            kind = 'streamerbot-export';
            bundle = parseStreamerbot({ exported: decodeImportString(s), wantViewers });
        } else {
            throw new ImportError('unknown_json', 'That JSON is not a Firebot setup, a Streamer.bot export, a Mix It Up command, or a Nightbot or StreamElements export.');
        }
    }
    // Defence in depth: strip once more over the whole bundle, then refuse anything that still looks like a credential.
    const again = stripSecrets(bundle);
    const clean = again.value;
    clean.stripped = { fields: (bundle.stripped?.fields || 0) + again.stripped.fields, values: (bundle.stripped?.values || 0) + again.stripped.values };
    const leaks = scanForSecrets(clean);
    if (leaks.length) throw new ImportError('secrets', `The file still holds ${leaks.length} values that look like passwords or tokens after cleaning, so it was not read. Export it again without them.`);
    return { bundle: clean, kind, skipped };
}

/** Sources whose exports come as several files (commands, timers, points …; one command a file from Mix It Up): a second upload adds to the first. A typed list stays in its box, so a second reading replaces the first. */
export const MERGEABLE = new Set(['nightbot', 'streamelements', 'mixitup']);
export const SOURCES = Object.freeze(['firebot', 'streamerbot', 'mixitup', 'nightbot', 'streamelements', 'moobot', 'list']);

/** Two bundles of the same source as one: a later item with the same source id wins; loyalty rows merge by name. */
export function mergeBundles(a, b) {
    const out = { ...a, stripped: { fields: (a.stripped?.fields || 0) + (b.stripped?.fields || 0), values: (a.stripped?.values || 0) + (b.stripped?.values || 0) } };
    for (const k of ['commands', 'automations', 'timers', 'counters', 'quotes', 'rewards', 'hotkeys', 'integrations', 'media', 'dropped', 'regulars']) {
        const seen = new Map();
        for (const x of [...(a[k] || []), ...(b[k] || [])]) seen.set(x?.sourceId != null ? `id:${x.sourceId}` : x?.login ? `login:${x.platform}:${x.login}` : `n:${seen.size}`, x);
        out[k] = [...seen.values()];
    }
    if (a.viewers || b.viewers) {
        const rows = mergeLoyalty([...(a.viewers?.rows || []), ...(b.viewers?.rows || [])]);
        const fields = [...new Set([...(a.viewers?.fields || []), ...(b.viewers?.fields || [])])].sort();
        out.viewers = { count: rows.length, fields, rows, settings: null, byLogin: true, notes: [...new Set([...(a.viewers?.notes || []), ...(b.viewers?.notes || [])])] };
    }
    return out;
}

/** Per-profile pending previews (one bundle per source), kept in memory for 30 minutes. */
export function createPreviewCache({ ttlMs = PREVIEW_TTL_MS, now = () => Date.now(), max = 500 } = {}) {
    const map = new Map();
    const sweep = () => {
        for (const [k, v] of map) if (now() - v.at > ttlMs) map.delete(k);
        while (map.size > max) map.delete(map.keys().next().value);
    };
    return {
        get(profileId) { sweep(); return map.get(profileId) || null; },
        add(profileId, { bundle, fileName, kind, skipped }) {
            sweep();
            const cur = map.get(profileId) || { id: crypto.randomBytes(6).toString('hex'), bundles: {}, files: {}, prefer: {}, at: now() };
            cur.bundles[bundle.source] = MERGEABLE.has(bundle.source) && cur.bundles[bundle.source] ? mergeBundles(cur.bundles[bundle.source], bundle) : bundle;
            cur.files[bundle.source] = { name: String(fileName || '').slice(0, 120), kind, skipped: (skipped || []).slice(0, 200) };
            cur.at = now();
            map.set(profileId, cur);
            return cur;
        },
        clear(profileId) { map.delete(profileId); },
    };
}

/** Built-in channel command names (and their default aliases): an import never shadows one. */
export async function channelBuiltins(db) {
    const out = new Set();
    try {
        const [rows] = await db.query('SELECT command_key, default_aliases FROM tokes_global_command_config');
        for (const r of rows) {
            out.add(String(r.command_key).toLowerCase());
            let a = r.default_aliases;
            try { a = typeof a === 'string' ? JSON.parse(a) : a; } catch { a = []; }
            for (const x of Array.isArray(a) ? a : []) out.add(String(x).toLowerCase());
        }
    } catch { /* table missing in tests */ }
    return out;
}

export function createImportService({ store, importStore, db, cache = createPreviewCache(), resolveLogins = null, activity = recordActivity, scan = scanForSecrets } = {}) {
    async function context(profileId, { wantViewers = false } = {}) {
        const channels = (await store.listChannels(profileId)).map((c) => ({ platform: c.platform, platformUserId: c.platform_user_id, login: c.login }));
        const channelBots = await importStore.channelBotsFor(channels);
        const regulars = !!(await importStore.hasGroup?.(profileId, 'regulars').catch(() => false));
        return { channels, channelBots, builtins: await channelBuiltins(db), wantViewers, regulars };
    }
    const order = (p) => SOURCES.map((s) => p.bundles[s]).filter(Boolean);
    return {
        cache,
        context,
        async upload(profileId, { name, buffer, wantViewers = false, as = null }) {
            // Viewer rows are read into the preview so ticking Viewer stats later needs no new upload; they are only
            // written when the box is ticked.
            const r = await readUpload({ name, buffer, wantViewers: true, as });
            const p = cache.add(profileId, { bundle: r.bundle, fileName: name, kind: r.kind, skipped: r.skipped });
            return this.preview(profileId, { wantViewers, pending: p });
        },
        async preview(profileId, { wantViewers = false, pending = null } = {}) {
            const p = pending || cache.get(profileId);
            if (!p) return null;
            const d = dedupeCommands(order(p), p.prefer || {});
            const plan = buildPlan(d.bundles, await context(profileId, { wantViewers }));
            const report = reportOf(plan);
            return { id: p.id, files: p.files, duplicates: d.duplicates, stripped: Object.fromEntries(Object.entries(p.bundles).map(([k, b]) => [k, b.stripped])), report,
                viewers: Object.fromEntries(Object.entries(p.bundles).map(([k, b]) => [k, b.viewers ? { count: b.viewers.count, fields: b.viewers.fields } : null])) };
        },
        clear(profileId) { cache.clear(profileId); },
        /**
         * Look up the public command lists of the profile's own connected Twitch channel (never a typed login).
         * → { error: 'no_twitch' } with no request, or { preview, status, counts, login } (counts: commands read per bot). A lookup that finds at least one bot
         * replaces any earlier preview; one that finds none leaves it alone (preview is then null).
         */
        async fromPublic(profileId, { fetchImpl } = {}) {
            const ch = (await store.listChannels(profileId)).find((c) => c.platform === 'twitch' && c.login);
            if (!ch) return { error: 'no_twitch' };
            const login = String(ch.login).toLowerCase();
            const lists = await fetchPublicLists({ login, twitchUserId: ch.platform_user_id }, fetchImpl ? { fetchImpl } : {});
            const status = { ...lists.status };
            const parse = { nightbot: (d) => parseNightbot(d), streamelements: (d) => parseStreamElements({ commands: d }), moobot: (d) => parseMoobot(d) };
            const found = [];
            const counts = { nightbot: 0, streamelements: 0, moobot: 0 };
            for (const src of PUBLIC_SOURCES) {
                if (status[src] !== 'found') continue;
                // The same stripping and scanning as an upload; a list that still looks like it holds a credential is dropped.
                const again = stripSecrets(parse[src](lists[src]));
                const clean = again.value;
                clean.stripped = { fields: again.stripped.fields, values: again.stripped.values };
                if (scan(clean).length) { status[src] = 'withheld'; continue; }
                counts[src] = clean.commands.length;
                found.push({ bundle: clean, fileName: `${SOURCE_LABEL[src]} public command list`, kind: `${src}-public` });
            }
            if (!found.length) return { preview: null, status, counts, login };
            cache.clear(profileId);
            for (const f of found) cache.add(profileId, f);
            return { preview: await this.preview(profileId), status, counts, login };
        },
        /** Pick which bot's version of a command that several bots have; null when there is no preview or the choice is not valid. */
        async prefer(profileId, name, source, { wantViewers = false } = {}) {
            const p = cache.get(profileId);
            if (!p || !SOURCES.includes(source)) return null;
            const key = String(name ?? '');
            const d = dedupeCommands(order(p), p.prefer || {}).duplicates;
            if (!d.some((x) => x.name === key && (x.kept === source || x.others.includes(source)))) return null;
            p.prefer = { ...(p.prefer || {}), [key]: source };
            return this.preview(profileId, { wantViewers, pending: p });
        },
        async run(profileId, { categories, wantViewers = false, channelPageHref }) {
            const p = cache.get(profileId);
            if (!p) return null;
            const plan = buildPlan(dedupeCommands(order(p), p.prefer || {}).bundles, { ...(await context(profileId, { wantViewers })), withoutRegulars: !categories.includes('regulars') });
            const sources = order(p).map((b) => b.source).join(',');
            const fileNames = Object.values(p.files).map((f) => f.name).filter(Boolean).join(', ');
            const out = await applyPlan({ store, importStore, profileId, plan, categories, meta: { sources, fileNames }, channelPageHref, resolveLogins });
            cache.clear(profileId);
            // Wave H activity log (#54): one entry per run; the signed-in actor when there is one, otherwise "Import".
            await activity({ profileId, actor: currentActor() ? null : { kind: 'import', name: sources }, area: 'import', action: 'import',
                target: (fileNames || order(p).map((b) => SOURCE_LABEL[b.source]).join(', ')).slice(0, 120), after: { sources, categories, counts: out.counts } });
            return out;
        },
        /** One past import with what "Remove what this import added" would take out now: { import, removal: { remove, left } } or null. */
        async past(profileId, importId) {
            const plan = await planRemoval({ store, importStore, profileId, importId });
            return plan ? { import: plan.imp, removal: { remove: plan.remove.length, left: plan.left.length } } : null;
        },
        async remove(profileId, importId) {
            const out = await removeImport({ store, importStore, profileId, importId });
            if (out?.removed) {
                await activity({ profileId, actor: currentActor() ? null : { kind: 'import', name: 'import' }, area: 'import', action: 'delete', target: `import ${importId}`, after: { removed: out.removed, left: out.left.length } });
            }
            return out;
        },
    };
}

export default { readUpload, createImportService, createPreviewCache, channelBuiltins, mergeBundles, ImportError, UPLOAD_MAX_BYTES };
