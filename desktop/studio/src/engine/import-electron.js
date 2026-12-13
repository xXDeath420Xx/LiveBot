'use strict';
/*
 * studio-engine's one-time import of Electron Studio's settings (Task 2.4). engine-main runs it before main.js loads
 * (boot step 4), so the first start inside the CertiFried Studio app keeps the pairing, sounds, voice files and secrets.
 *
 *   importElectronStudio({ from, to, configRoot = dirname(to), backupRoot = configRoot\backups, safeStorage?,
 *                          safeStorageDecrypt?, now?, logger?, freeBytes?, copyFile? })
 *     -> Promise<{ ran, state, imported: string[], skipped: string[], failed: string[], notices: string[] }>
 *
 *   from          Electron Studio's folder (%APPDATA%\CertiFried Studio). Only read: nothing in it is moved or changed.
 *   to            studio-engine's userData (<config root>\studio)
 *   safeStorage   where the secrets go: dpapi.js (plain DPAPI), through config.js, so secrets.json is exactly config.js's
 *                 format ({ name: { v: 2, scheme: 'dpapi', data } })
 *   safeStorageDecrypt(buf) -> text   opens one of Electron's safeStorage values. Default: Chromium's Windows os_crypt:
 *                 the AES-256 key is from\Local State os_crypt.encrypted_key (base64, "DPAPI" + a DPAPI blob), each value
 *                 is "v10" + 12-byte nonce + ciphertext + 16-byte tag (AES-256-GCM); a value without "v10" is plain
 *                 DPAPI (Chromium's older form)
 *   freeBytes(dir), copyFile(src, dst)   for tests (defaults: fs.statfs, fs.copyFile)
 *   statSync, readFileSync   for tests (defaults: fs's): the checks behind the first-start decision (from\settings.json
 *                 there?, to\settings.json OBS-only?)
 *
 * The marker to\.electron-import.json: { state: 'none' | 'pending' | 'done' | 'failed', reason?, attempts, notices,
 * failed, lasting, noticesAt, settingsImported }. Whether to import is decided once, at the first start (no marker):
 *   - Electron Studio has no settings.json (its stat says ENOENT or ENOTDIR: really absent): marker
 *     { state: 'none', reason: 'no-electron' }, and the import never runs for this userData, even if an Electron Studio
 *     folder appears later;
 *   - to\settings.json exists with anything but what engine-main's OBS step writes (obsOnlySettings: its keys that
 *     differ from config.js's DEFAULTS are a subset of obs.host and obs.port): the user already has settings here;
 *     marker { state: 'none', reason: 'existing-settings' }, never imported;
 *   - otherwise (to\settings.json missing, or only the OBS step's): it runs. So a first start whose marker could not be
 *     written (nothing done; the OBS step then writes settings.json) is decided again at the next start.
 *   - a check that fails for another reason (from\settings.json's stat, or reading to\settings.json: EPERM, EACCES,
 *     EBUSY, EIO, an unavailable profile folder, ...) decides nothing: the import is skipped this start, no marker is
 *     written ({ ran: false, error: 'check_failed' }, one logged line with the error code), and the next start decides.
 *     A to\settings.json that is read but cannot be parsed is the user's own (existing-settings).
 * With a marker it runs again only while the marker is 'pending' with fewer than 3 attempts (an earlier attempt failed
 * in a way that may pass next time) and from\settings.json is still there. Otherwise { ran: false } and nothing is
 * touched, except for a 'pending' marker:
 *   - from\settings.json really gone (ENOENT or ENOTDIR): the marker becomes final, { state: 'failed', reason:
 *     'electron-gone' }, whose notices are the earlier lasting ones plus only "Your old CertiFried Studio settings are no
 *     longer there, so the import stopped." (the retry notices are dropped);
 *   - its stat fails for another reason: { ran: false, error: 'check_failed' }, one logged line with the code, no
 *     attempt used.
 * A 'none' marker that cannot be written is only logged: the same decision is made at the next start.
 * Log lines carry error codes and counts only, never an error's message (fs messages name paths).
 *
 * One attempt, in this order:
 *   1. The marker is written first: 'pending', attempts + 1 (a crash from here on is retried at the next start). If it
 *      cannot be written, nothing else happens ({ ran: false, error: 'marker_write_failed' }, logged): the next start
 *      tries again (see the trigger above).
 *   2. The app's config root is copied to backupRoot\<yyyy-mm-dd_hhnnss>-before-studio-import (-2, -3, ... on a same-second
 *      repeat), the installer's BackupSettings rule (certifried/installer/certifried-studio.iss): without backups\,
 *      updates\, logs\, crashes\, profiler_data\, plugin_config\certifried-bridge\pending and the obs-browser caches
 *      (BrowserExcludeDirs), without studio\voice\models and studio\voice\cuda-* (ruling R12: re-downloadable, ~1.4 GB)
 *      and studio\logs (the installer's StudioExcludeDirs, Task 2.14: only that exact folder),
 *      and without junctions or links. The copy goes on past single-file errors and counts them. Errors only inside
 *      plugin_config\obs-browser (the browser profile, which the app's browser docks hold open while it runs) still make a
 *      good backup (logged); any other error removes the copy and stops the attempt (retryable). A good backup prunes
 *      the backups to the newest 5 (names of the installer's form only, so name order is age order; a pruning error is
 *      logged, never fatal). No config root yet: no backup needed.
 *   3. settings.json (from\settings.json, with two changes:
 *        sound   an output device other than 'default' is kept only with its outputDeviceLabel (the app matches the
 *                device by label); without one it becomes 'default', with the notice "Pick your sound output device again"
 *        voice   obsSource = '': voice commands listen to the default OBS mic; inputDeviceId = 'default' (R25: Electron's
 *                microphone id is a Chromium device id, which names nothing among the app's OBS sources; with 'default'
 *                main.js picks the microphone itself, the bridge's Mic/Aux first))
 *      unless an earlier attempt imported it (marker settingsImported), to\settings.json already has a pairing
 *      (device.id or device.pairedAt), or it holds more than the OBS step's keys: a retry never rewrites settings the
 *      user may have changed since, and never undoes a pairing. The marker gets settingsImported: true right after the
 *      write. A to\settings.json that cannot be read now (any error but ENOENT) is retryable (failed 'settings.json').
 *      from\settings.json that cannot be read at this point (any read error, ENOENT included: the folder went away
 *      mid-import) is retryable too (failed 'settings.json', the io notice); one that is read but cannot be parsed (or is
 *      not an object) is the lasting notice "Studio could not read the settings ...".
 *   4. Each secret not already in to\secrets.json is opened (scheme 'dpapi' or an untagged string: safeStorageDecrypt;
 *      scheme 'local': AES-GCM with from\local-key.bin) and saved with config.js's setSecret.
 *        not retryable (notice "Re-enter <what> once in Studio": the OBS password, the CertiFried pairing, the Hue device
 *        key, ...; never an id or a value): the value itself cannot be opened (bad tag, unknown prefix, DPAPI refuses that
 *        one value, a 'local' value without its key file), or Local State has no usable key (missing, unparseable, no
 *        DPAPI prefix, wrong length)
 *        retryable (failed 'secrets', one notice): saving fails (setSecret throws, or keeps it in memory only), Local State
 *        cannot be read (a disk or permission error) or DPAPI refuses its key, from\secrets.json cannot be read
 *      An unparseable from\secrets.json is not retryable: one notice.
 *   5. Sounds\ and Dashboard sounds\, then voice\ (without whisper-server.pid, which names Electron Studio's own
 *      whisper-server, and downloads\, its unfinished downloads). Only files missing in `to` or of another size are
 *      copied. A file that fails is counted and the copy goes on (like robocopy); any failure is retryable. voice\ is
 *      copied only when the disk has its size + 500 MB free, else "Not enough disk space to copy voice files (needs X GB)"
 *      (retryable); when the free space cannot be read, it is copied anyway (logged).
 *   Any other error (disk, permissions) ends the attempt as retryable.
 * Then the marker: 'done' when nothing retryable failed; else 'pending', or after the 3rd attempt 'failed', whose
 * notices are the not-retryable ones plus only "Studio stopped trying ... after 3 tries".
 * `imported` names only what this attempt wrote or copied (a folder only when at least one file was copied).
 *
 * Notices (one rule): the marker keeps the notices of the latest attempt plus every not-retryable one from earlier
 * attempts ('lasting'), with noticesAt = that attempt's time. readImportNotices() returns them for 7 days after noticesAt;
 * engine-main shows them as Recent activity after every engine.ready in that time. An attempt that completes with no
 * notice writes notices: [], which ends them at once.
 * Secret values are never logged, returned or written anywhere but config.js's secrets.json; key buffers are zeroed after use.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createConfig, isSecretName, entryOf, DEFAULTS } = require('../main/config');
const { openLocal, KEY_FILE } = require('../main/local-key');

const KEEP_BACKUPS = 5;
const MAX_ATTEMPTS = 3;
const NOTICE_DAYS = 7;
const SPACE_MARGIN = 500 * 1024 * 1024;
const MARKER = '.electron-import.json';
const IMPORT_BACKUP_SUFFIX = 'studio-import';
const SOUND_FOLDERS = ['Sounds', 'Dashboard sounds'];
// From the Electron folder's voice\: Electron Studio's whisper-server pid (whisper-engine.js would act on it) and its
// unfinished downloads.
const VOICE_SKIP = new Set(['whisper-server.pid', 'downloads']);
// The installer's BackupSettings excludes, relative to the config root, and BrowserExcludeDirs (any depth under
// plugin_config\obs-browser).
const BACKUP_SKIP = ['backups', 'updates', 'logs', 'crashes', 'profiler_data', path.join('plugin_config', 'certifried-bridge', 'pending')];
const BROWSER_DIR = path.join('plugin_config', 'obs-browser');
const BROWSER_SKIP = new Set(['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GraphiteDawnCache',
    'GrShaderCache', 'ShaderCache', 'GPUPersistentCache', 'blob_storage', 'CacheStorage', 'ScriptCache', 'component_crx_cache',
    'extensions_crx_cache', 'Crashpad', 'WasmTtsEngine', 'WidevineCdm', 'OnDeviceHeadSuggestModel'].map((n) => n.toLowerCase()));
// The installer's IsBackupName.
const BACKUP_NAME = /^\d{4}-\d{2}-\d{2}_\d{6}-before-./;
const V10 = Buffer.from('v10');
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

const SECRET_LABELS = { deviceToken: 'the CertiFried pairing', obsPassword: 'the OBS password', streamdeckToken: 'the Stream Deck token', mcpToken: 'the MCP token' };
const DRIVER_LABELS = { hue: 'Hue', nanoleaf: 'Nanoleaf', vts: 'VTube Studio', voicemod: 'Voicemod', lumia: 'Lumia Stream', rcon: 'game server', gameconn: 'game connector' };

const NOTICE = {
    backup: 'Studio could not back up its settings, so it has not brought over the CertiFried Studio you used before yet; it tries again at the next start',
    io: 'Studio could not finish bringing over the CertiFried Studio you used before; it tries again at the next start',
    gaveUp: `Studio stopped trying to bring over the CertiFried Studio you used before after ${MAX_ATTEMPTS} tries`,
    settings: 'Studio could not read the settings of the CertiFried Studio you used before, so it starts with its own',
    secrets: 'Studio could not read the saved passwords and keys of the CertiFried Studio you used before; enter them again in Studio',
    secretsLater: 'Some saved passwords and keys could not be brought over yet; Studio tries again at the next start',
    sound: 'Pick your sound output device again',
    gone: 'Your old CertiFried Studio settings are no longer there, so the import stopped.',
};

const codeError = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
/** A disk or permission error (anything from fs but "not there"): may pass at the next start. */
const ioRetryable = (e) => !!e && typeof e.code === 'string' && e.code !== 'ENOENT' && (typeof e.syscall === 'string' || /^E[A-Z]+$/.test(e.code));
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();   // Windows file names

/** What a secret is, in words for a notice: never its id. */
function secretLabel(name) {
    if (SECRET_LABELS[name]) return SECRET_LABELS[name];
    const m = /^dev:([a-z0-9-]{1,20}):/.exec(String(name));
    if (m) return `the ${DRIVER_LABELS[m[1]] || m[1].charAt(0).toUpperCase() + m[1].slice(1)} device key`;
    return 'a saved key';
}
const reenter = (name) => `Re-enter ${secretLabel(name)} once in Studio`;

/** One of Electron safeStorage's Windows values under the 32-byte key: "v10" + nonce + ciphertext + tag. */
function openElectronBlob(key, buf) {
    if (!Buffer.isBuffer(buf) || buf.length < V10.length + NONCE_BYTES + TAG_BYTES || !buf.subarray(0, V10.length).equals(V10)) throw codeError('bad_value', 'not a v10 safeStorage value');
    const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(V10.length, V10.length + NONCE_BYTES));
    d.setAuthTag(buf.subarray(buf.length - TAG_BYTES));
    return Buffer.concat([d.update(buf.subarray(V10.length + NONCE_BYTES, buf.length - TAG_BYTES)), d.final()]).toString('utf8');
}

/**
 * Electron's AES key from <from>\Local State, opened with DPAPI. Throws when it is missing or cannot be opened; the error
 * has retryable: true when the next start may do better (a disk or permission error reading the file, or DPAPI refusing
 * the key), not for a missing file or a bad format.
 */
function readElectronKey(from, dpapi) {
    let text;
    try { text = fs.readFileSync(path.join(from, 'Local State'), 'utf8'); } catch (e) {
        throw codeError(e?.code === 'ENOENT' ? 'no_local_state' : 'local_state_unreadable', 'Local State could not be read', { retryable: ioRetryable(e) });
    }
    let state;
    try { state = JSON.parse(text); } catch { throw codeError('bad_local_state', 'Local State is not JSON'); }
    const sealed = Buffer.from(String(state?.os_crypt?.encrypted_key || ''), 'base64');
    if (sealed.length <= 5 || sealed.subarray(0, 5).toString('latin1') !== 'DPAPI') throw codeError('bad_local_state', 'Local State has no DPAPI key');
    let key;
    try { key = dpapi.decryptBytes(sealed.subarray(5)); } catch { throw codeError('key_locked', 'Windows could not open the Local State key', { retryable: true }); }
    if (key.length !== 32) { key.fill(0); throw codeError('bad_local_state', 'the Local State key is not 32 bytes'); }
    return key;
}

/** Electron safeStorage.decryptString for the values of `from` (the key is read at the first value; dispose() zeroes it). */
function electronDecryptor(from, dpapi) {
    let key = null;
    let keyError = null;
    const decrypt = (buf) => {
        if (!buf.subarray(0, V10.length).equals(V10)) return dpapi.decryptString(buf);   // Chromium's older plain DPAPI values
        if (!key && !keyError) { try { key = readElectronKey(from, dpapi); } catch (e) { keyError = e; } }
        if (keyError) throw keyError;
        return openElectronBlob(key, buf);
    };
    decrypt.dispose = () => { if (key) key.fill(0); key = null; };
    return decrypt;
}

function pad(n) { return String(n).padStart(2, '0'); }

/** <yyyy-mm-dd_hhnnss>-before-studio-import, with -2, -3, ... while that name is taken (the installer's BackupSettings). */
function backupName(backupRoot, date) {
    const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-before-${IMPORT_BACKUP_SUFFIX}`;
    let name = base;
    for (let n = 2; fs.existsSync(path.join(backupRoot, name)); n++) name = `${base}-${n}`;
    return name;
}

/**
 * The files to copy from the tree at src into dst: { files: [{ src, dst, size }], dirs: [dst...], errors }. skip(rel, dirent)
 * leaves an entry out; onlyChanged leaves out files that exist in dst with the same size. Links and junctions are never
 * followed. A folder that cannot be read is counted in errors and the walk goes on.
 */
async function planTree(src, dst, { skip = () => false, onlyChanged = false } = {}) {
    const plan = { files: [], dirs: [], errors: [] };   // errors: the relative paths that could not be read
    const walk = async (s, d, rel) => {
        plan.dirs.push({ dst: d, rel });
        let entries;
        try { entries = await fsp.readdir(s, { withFileTypes: true }); } catch { plan.errors.push(rel); return; }
        for (const e of entries) {
            const r = rel ? path.join(rel, e.name) : e.name;
            if (e.isSymbolicLink() || skip(r, e)) continue;
            const sp = path.join(s, e.name);
            const dp = path.join(d, e.name);
            if (e.isDirectory()) { await walk(sp, dp, r); continue; }
            if (!e.isFile()) continue;
            try {
                const size = (await fsp.stat(sp)).size;
                if (onlyChanged) {
                    const have = await fsp.stat(dp).catch(() => null);
                    if (have && have.isFile() && have.size === size) continue;
                }
                plan.files.push({ src: sp, dst: dp, rel: r, size });
            } catch { plan.errors.push(r); }
        }
    };
    await walk(src, dst, '');
    return plan;
}

/**
 * Copies a plan's files, going on past single errors (like robocopy). Returns { copied, failed }: failed holds the
 * relative paths that could not be read or copied (the plan's own errors included).
 */
async function copyPlan(plan, copyFile = fsp.copyFile) {
    const failed = [...plan.errors];
    let copied = 0;
    const made = new Set();
    for (const d of plan.dirs) { try { await fsp.mkdir(d.dst, { recursive: true }); made.add(d.dst); } catch { failed.push(d.rel); } }
    for (const f of plan.files) {
        try {
            if (!made.has(path.dirname(f.dst))) await fsp.mkdir(path.dirname(f.dst), { recursive: true });
            await copyFile(f.src, f.dst);
            copied++;
        } catch { failed.push(f.rel); }
    }
    return { copied, failed };
}

const under = (rel, dir) => rel.toLowerCase() === dir.toLowerCase() || rel.toLowerCase().startsWith(`${dir.toLowerCase()}${path.sep}`);

/** The backup's excludes; studioRel is userData relative to the config root ('studio'), for ruling R12. */
function backupSkipFor(studioRel) {
    const voice = studioRel ? path.join(studioRel, 'voice') : null;
    const studioLogs = studioRel ? path.join(studioRel, 'logs') : null;
    return (rel, e) => {
        if (BACKUP_SKIP.some((x) => sameName(rel, x))) return true;
        if (studioLogs && e.isDirectory() && sameName(rel, studioLogs)) return true;
        if (voice && e.isDirectory() && path.dirname(rel).toLowerCase() === voice.toLowerCase() && (sameName(e.name, 'models') || /^cuda-/i.test(e.name))) return true;
        return under(rel, BROWSER_DIR) && rel.length > BROWSER_DIR.length && e.isDirectory() && BROWSER_SKIP.has(e.name.toLowerCase());
    };
}

async function removeBackup(backupRoot, name) {
    if (!BACKUP_NAME.test(name) || name.includes('/') || name.includes('\\')) return;
    await fsp.rm(path.join(backupRoot, name), { recursive: true, force: true, maxRetries: 3 });
}

async function pruneBackups(backupRoot, keep = KEEP_BACKUPS) {
    const names = [];
    for (const e of await fsp.readdir(backupRoot, { withFileTypes: true })) {
        if (e.isDirectory() && !e.isSymbolicLink() && BACKUP_NAME.test(e.name)) names.push(e.name);
    }
    names.sort();
    for (const name of names.slice(0, Math.max(0, names.length - keep))) await removeBackup(backupRoot, name);
}

/** The installer's rule. Returns the backup's name, or null when there is no config root yet. Throws when it failed. */
async function backupConfigRoot(configRoot, backupRoot, date, { copyFile, logger, studioRel }) {
    if (!fs.existsSync(configRoot)) return null;
    await fsp.mkdir(backupRoot, { recursive: true });
    const name = backupName(backupRoot, date);
    const dst = path.join(backupRoot, name);
    let failed;
    try {
        ({ failed } = await copyPlan(await planTree(configRoot, dst, { skip: backupSkipFor(studioRel) }), copyFile));
    } catch { failed = ['']; }
    const browserOnly = failed.length > 0 && failed.every((rel) => rel && under(rel, BROWSER_DIR));
    if (browserOnly) logger?.warn?.(`import: the backup left out ${failed.length} browser profile file(s) that are in use`);
    else if (failed.length) {
        await removeBackup(backupRoot, name).catch(() => {});
        throw codeError('backup_failed', `the settings backup failed (${failed.length} file(s) not copied)`, { files: failed.length });
    }
    try { await pruneBackups(backupRoot); } catch (e) { logger?.warn?.(`import: old backups could not be pruned (${e?.code || 'error'})`); }
    return name;
}

async function writeJson(file, value) {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
        await fsp.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
        await fsp.rename(tmp, file);
    } catch (e) {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        throw e;
    }
}

function readJsonOr(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function readMarker(to) {
    const m = readJsonOr(path.join(to, MARKER), null);
    return isObj(m) && ['none', 'pending', 'done', 'failed'].includes(m.state) ? m : null;
}

/** The import's notices to show now: those of the marker, for NOTICE_DAYS after they were written. */
function readImportNotices(to, { now = Date.now() } = {}) {
    const m = readMarker(to);
    if (!m || !Array.isArray(m.notices) || !m.notices.length) return [];
    const at = Date.parse(m.noticesAt);
    if (!Number.isFinite(at) || now - at > NOTICE_DAYS * 86400000 || now < at - 86400000) return [];
    return m.notices.filter((n) => typeof n === 'string').slice(0, 50);
}

/** The settings to write, and their notices (sound device without a label; voice on OBS's default mic, R25). */
function adaptSettings(settings, lasting) {
    const s = JSON.parse(JSON.stringify(settings));
    if (isObj(s.sound)) {
        const id = s.sound.outputDeviceId;
        const label = typeof s.sound.outputDeviceLabel === 'string' ? s.sound.outputDeviceLabel.trim() : '';
        if (id != null && id !== 'default' && !label) {
            s.sound.outputDeviceId = 'default';
            lasting.push(NOTICE.sound);
        }
    }
    s.voice = { ...(isObj(s.voice) ? s.voice : {}), obsSource: '', inputDeviceId: 'default' };
    return s;
}

/** from\secrets.json: { value } ({} when there is none), or { error: 'io' } (cannot be read now) | { error: 'format' }. */
function readSecretsFile(from) {
    let text;
    try { text = fs.readFileSync(path.join(from, 'secrets.json'), 'utf8'); } catch (e) {
        return e?.code === 'ENOENT' ? { value: {} } : { error: 'io' };
    }
    try {
        const v = JSON.parse(text);
        return isObj(v) ? { value: v } : { error: 'format' };
    } catch { return { error: 'format' }; }
}

/** from\local-key.bin: { key } (32 bytes), { key: null } (none, or not a key: its values cannot be opened), or
 *  { key: null, retryable: true } (there but cannot be read now: a disk or permission error). */
function localKeyOf(from) {
    try {
        const k = fs.readFileSync(path.join(from, KEY_FILE));
        if (k.length === 32) return { key: k };
        k.fill(0);
        return { key: null };
    } catch (e) { return { key: null, retryable: e?.code !== 'ENOENT' }; }
}

const hasPairing = (s) => !!(isObj(s) && isObj(s.device) && (s.device.id || s.device.pairedAt));
const OBS_KEYS = new Set(['obs.host', 'obs.port']);   // what engine-main's writeObsSettings sets

/** The leaf paths of `value` that differ from config.js's DEFAULTS (arrays and other non-objects are leaves). */
function changedFromDefaults(value, defaults = DEFAULTS, prefix = '', out = []) {
    for (const [k, v] of Object.entries(value)) {
        const p = prefix ? `${prefix}.${k}` : k;
        const d = isObj(defaults) ? defaults[k] : undefined;
        if (isObj(v) && isObj(d)) changedFromDefaults(v, d, p, out);
        else if (JSON.stringify(v) !== JSON.stringify(d)) out.push(p);
    }
    return out;
}

/** Whether to\settings.json holds nothing but what the OBS step writes (config.js's DEFAULTS plus obs.host and
 *  obs.port): { own: 'obs-only' } (or missing: ENOENT), { own: 'user' } (anything more, or not parseable: never written
 *  over), or { own: 'unreadable', error: code } (any other read error, such as EPERM or EBUSY: it may pass at the next
 *  start, so it decides nothing). */
function obsOnlySettings(settingsFile, readFileSync = fs.readFileSync) {
    let text;
    try { text = readFileSync(settingsFile, 'utf8'); } catch (e) {
        return e?.code === 'ENOENT' ? { own: 'obs-only' } : { own: 'unreadable', error: e?.code || 'error' };
    }
    let s;
    try { s = JSON.parse(text); } catch { return { own: 'user' }; }
    return { own: isObj(s) && changedFromDefaults(s).every((p) => OBS_KEYS.has(p)) ? 'obs-only' : 'user' };
}

/** Electron Studio's settings.json for step 3: { value } (null when it cannot be parsed: not retryable), or { error: code }
 *  when it cannot be read now (any read error, ENOENT included: it was there when the attempt began). */
function readElectronSettings(file, readFileSync = fs.readFileSync) {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch (e) { return { error: e?.code || 'error' }; }
    try { return { value: JSON.parse(text) }; } catch { return { value: null }; }
}

/** Whether Electron Studio's settings.json is there: true, false (ENOENT or ENOTDIR: really absent), or { error: code }
 *  (it cannot be checked now: a permission or disk error, an unavailable profile folder, ...). */
function electronSettingsThere(file, statSync = fs.statSync) {
    try { statSync(file); return true; } catch (e) {
        return e?.code === 'ENOENT' || e?.code === 'ENOTDIR' ? false : { error: e?.code || 'error' };
    }
}

function gb(bytes) { return (Math.ceil((bytes / 1024 ** 3) * 10) / 10).toFixed(1); }

async function defaultFreeBytes(dir) {
    const s = await fsp.statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
}

/** One attempt's steps 3-5 (the backup is done). Fills r.imported/skipped/failed, r.retryNotices and lasting. */
async function importItems(r, lasting, { from, to, marker, saveMarker, safeStorage, safeStorageDecrypt, copyFile, freeBytes, logger, readFileSync }) {
    const retry = (what, notice) => { if (!r.failed.includes(what)) r.failed.push(what); if (!r.retryNotices.includes(notice)) r.retryNotices.push(notice); };

    // 3. settings
    const settingsFile = path.join(to, 'settings.json');
    const current = readJsonOr(settingsFile, null);
    const own = marker?.settingsImported || hasPairing(current) ? 'user' : obsOnlySettings(settingsFile, readFileSync).own;
    if (own === 'unreadable') retry('settings.json', NOTICE.io);   // cannot tell now whether they are the user's
    else if (own === 'user') r.skipped.push('settings.json');
    else {
        const settings = readElectronSettings(path.join(from, 'settings.json'), readFileSync);
        if (settings.error) {   // cannot be read now (ENOENT too: the folder went away mid-import): retryable
            logger?.warn?.(`import: Electron Studio's settings could not be read (${settings.error}); tries again at the next start`);
            retry('settings.json', NOTICE.io);
        } else if (!isObj(settings.value)) { r.skipped.push('settings.json'); lasting.push(NOTICE.settings); }   // not parseable: for good
        else {
            await writeJson(settingsFile, adaptSettings(settings.value, lasting));
            r.imported.push('settings.json');
            await saveMarker({ settingsImported: true });
        }
    }

    // 4. secrets (only names `to` does not have)
    const secrets = readSecretsFile(from);
    if (secrets.error === 'format') lasting.push(NOTICE.secrets);
    else if (secrets.error) retry('secrets', NOTICE.secretsLater);
    else {
        const have = readJsonOr(path.join(to, 'secrets.json'), {});
        const dpapi = safeStorage || require('./dpapi').createSafeStorage();
        const decrypt = safeStorageDecrypt || electronDecryptor(from, dpapi);
        const { key: localKey, retryable: localKeyLater } = localKeyOf(from);
        try {
            const cfg = createConfig({ dir: to, safeStorage: dpapi });
            for (const [name, raw] of Object.entries(secrets.value)) {
                if (!isSecretName(name)) { r.skipped.push(`secret ${name}`); continue; }
                if (isObj(have) && entryOf(have[name])) { r.skipped.push(`secret ${name}`); continue; }
                let value = null;
                let later = false;
                try {
                    if (typeof raw === 'string' && raw) value = decrypt(Buffer.from(raw, 'base64'));
                    else if (isObj(raw) && raw.v === 2 && raw.scheme === 'dpapi' && typeof raw.data === 'string') value = decrypt(Buffer.from(raw.data, 'base64'));
                    else if (isObj(raw) && raw.v === 2 && raw.scheme === 'local' && typeof raw.data === 'string') {
                        if (localKey) value = openLocal(localKey, raw.data);
                        else later = !!localKeyLater;
                    }
                } catch (e) { value = null; later = e?.retryable === true; }
                let saved = false;
                if (typeof value === 'string' && value) {
                    try {
                        saved = ['dpapi', 'local'].includes(cfg.setSecret(name, value));
                        if (!saved) later = true;   // kept in memory only: nothing could be written
                    } catch (e) {
                        later = true;
                        logger?.warn?.(`import: a secret could not be saved (${e?.code || 'error'})`);
                    }
                }
                value = null;
                if (saved) r.imported.push(`secret ${name}`);
                else if (later) { r.skipped.push(`secret ${name}`); retry('secrets', NOTICE.secretsLater); }
                else { r.skipped.push(`secret ${name}`); lasting.push(reenter(name)); }
            }
        } finally {
            if (localKey) localKey.fill(0);
            if (typeof decrypt.dispose === 'function') decrypt.dispose();
        }
    }

    // 5. sounds, then voice (only what is missing or of another size)
    for (const name of [...SOUND_FOLDERS, 'voice']) {
        const src = path.join(from, name);
        if (!fs.existsSync(src)) { r.skipped.push(name); continue; }
        const plan = await planTree(src, path.join(to, name), { onlyChanged: true, skip: name === 'voice' ? (rel) => VOICE_SKIP.has(rel.toLowerCase()) : undefined });
        if (name === 'voice') {
            const need = plan.files.reduce((n, f) => n + f.size, 0);
            if (need > 0) {
                let free = null;
                try { free = await freeBytes(to); } catch (e) { logger?.warn?.(`import: the free disk space could not be read (${e?.code || 'error'}); copying the voice files anyway`); }
                if (free != null && free < need + SPACE_MARGIN) {
                    retry(name, `Not enough disk space to copy voice files (needs ${gb(need + SPACE_MARGIN)} GB)`);
                    continue;
                }
            }
        }
        const { copied, failed } = await copyPlan(plan, copyFile);
        if (failed.length) retry(name, `Some files in ${name} could not be copied yet; Studio tries again at the next start`);
        if (copied) r.imported.push(name);
        else if (!failed.length) r.skipped.push(name);   // nothing new
    }
}

async function importElectronStudio({ from, to, configRoot = path.dirname(to), backupRoot = path.join(configRoot, 'backups'), safeStorage = null, safeStorageDecrypt = null,
    now = () => new Date(), logger = null, freeBytes = defaultFreeBytes, copyFile = fsp.copyFile, statSync = fs.statSync, readFileSync = fs.readFileSync } = {}) {
    if (!from || !to) throw codeError('bad_arguments', 'from and to are needed');
    const r = { ran: false, state: null, imported: [], skipped: [], failed: [], notices: [], retryNotices: [] };
    const out = () => { const { retryNotices: _drop, ...rest } = r; return rest; };
    const marker = readMarker(to);
    r.state = marker ? marker.state : null;
    const there = electronSettingsThere(path.join(from, 'settings.json'), statSync);
    if (marker) {
        if (marker.state !== 'pending' || (Number(marker.attempts) || 0) >= MAX_ATTEMPTS) return out();
        if (isObj(there)) {   // cannot be checked now: no attempt used, the next start tries again
            logger?.warn?.(`import: Electron Studio's settings could not be checked (${there.error}); skipped this start, the next start tries again`);
            return { ...out(), error: 'check_failed' };
        }
        if (there === false) {   // really gone: the import ends here, for good
            const lasting = [...new Set([...(Array.isArray(marker.lasting) ? marker.lasting.filter((n) => typeof n === 'string') : []), NOTICE.gone])];
            r.state = 'failed';
            r.notices = lasting;
            try {
                await writeJson(path.join(to, MARKER), { ...marker, state: 'failed', reason: 'electron-gone', notices: lasting, lasting, noticesAt: now().toISOString() });
            } catch (e) {
                logger?.warn?.(`import: its marker could not be updated (${e?.code || 'error'}); the next start tries again`);
            }
            return out();
        }
    } else {
        // the first start decides, once; a check that cannot be made now decides nothing (no marker: the next start decides)
        const settings = there === true ? obsOnlySettings(path.join(to, 'settings.json'), readFileSync) : null;
        const cannot = isObj(there) ? `Electron Studio's settings could not be checked (${there.error})`
            : settings?.own === 'unreadable' ? `Studio's own settings could not be read (${settings.error})` : null;
        if (cannot) {
            logger?.warn?.(`import: ${cannot}; skipped this start, the next start decides`);
            return { ...out(), error: 'check_failed' };
        }
        const reason = there === false ? 'no-electron' : settings.own === 'user' ? 'existing-settings' : null;
        if (reason) {
            try {
                await fsp.mkdir(to, { recursive: true });
                await writeJson(path.join(to, MARKER), { state: 'none', reason });
                r.state = 'none';
            } catch (e) {
                logger?.warn?.(`import: its marker could not be written (${e?.code || 'error'}); the next start decides again`);
            }
            return out();
        }
    }

    // 1. the marker, before anything else; without it nothing is done (the next start tries again)
    const attempts = (Number(marker?.attempts) || 0) + 1;
    const lasting = Array.isArray(marker?.lasting) ? marker.lasting.filter((n) => typeof n === 'string') : [];
    const markerFile = path.join(to, MARKER);
    let current = { ...(marker || {}), state: 'pending', attempts, notices: marker?.notices || [], failed: marker?.failed || [], lasting, noticesAt: marker?.noticesAt || null };
    const saveMarker = async (patch) => { current = { ...current, ...patch }; await writeJson(markerFile, current); };
    try {
        await fsp.mkdir(to, { recursive: true });
        await saveMarker({});
    } catch (e) {
        logger?.warn?.(`import: its marker could not be written (${e?.code || 'error'}); nothing imported, the next start tries again`);
        return { ...out(), error: 'marker_write_failed' };
    }
    r.ran = true;

    const date = now();
    const studioRel = path.relative(configRoot, to);
    try {
        await backupConfigRoot(configRoot, backupRoot, date, { copyFile, logger, studioRel: studioRel && !studioRel.startsWith('..') && !path.isAbsolute(studioRel) ? studioRel : null });
        try {
            await importItems(r, lasting, { from, to, marker, saveMarker, safeStorage, safeStorageDecrypt, copyFile, freeBytes, logger, readFileSync });
        } catch (e) {
            logger?.warn?.(`import: stopped (${e?.code || 'error'})`);
            r.failed.push('io');
            r.retryNotices.push(NOTICE.io);
        }
    } catch (e) {
        // the code and a count only: an fs error's message names paths
        logger?.warn?.(`import: the settings backup failed (${e?.code || 'error'}${Number.isInteger(e?.files) ? `, ${e.files} file(s) not copied` : ''}); the next start tries again`);
        r.failed.push('backup');
        r.retryNotices.push(NOTICE.backup);
    }

    let state = 'done';
    if (r.failed.length) state = attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
    const uniqueLasting = [...new Set(lasting)];
    // the last try: no "tries again at the next start", only that it stopped
    r.notices = [...new Set([...uniqueLasting, ...(state === 'failed' ? [NOTICE.gaveUp] : r.retryNotices)])];
    r.state = state;
    try {
        await saveMarker({ state, attempts, notices: r.notices, failed: r.failed, lasting: uniqueLasting, noticesAt: date.toISOString() });
    } catch (e) {
        logger?.warn?.(`import: its marker could not be updated (${e?.code || 'error'}); the next start tries again`);
    }
    return out();
}

/** The Recent activity summary of an attempt, from what it brought over (null when it brought over nothing). */
function importSummary(result) {
    if (!result || !result.ran) return null;
    const secrets = result.imported.filter((x) => x.startsWith('secret ')).length;
    const parts = [];
    if (result.imported.includes('settings.json')) parts.push('your settings');
    if (secrets) parts.push(`${secrets} saved ${secrets === 1 ? 'password or key' : 'passwords and keys'}`);
    if (result.imported.includes('Sounds')) parts.push('your sounds');
    if (result.imported.includes('Dashboard sounds')) parts.push('your dashboard sounds');
    if (result.imported.includes('voice')) parts.push('your voice files');
    if (!parts.length) return null;
    const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
    return `Studio brought over ${list} from the CertiFried Studio you used before${result.state === 'pending' ? '; the rest follows at the next start' : ''}`;
}

module.exports = {
    importElectronStudio, readImportNotices, importSummary, secretLabel, openElectronBlob, readElectronKey, backupName, pruneBackups,
    IMPORT_BACKUP_SUFFIX, KEEP_BACKUPS, MAX_ATTEMPTS, MARKER,
};
