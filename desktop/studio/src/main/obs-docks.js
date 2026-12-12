'use strict';
/*
 * "Add CertiFried docks to OBS": custom browser docks written into OBS's own config.
 *
 * Where OBS keeps them (checked in OBS's source, frontend/widgets/OBSBasic_Browser.cpp):
 *   OBS 31 and later   <user config>\obs-studio\user.ini   (normally %APPDATA%\obs-studio\user.ini; global.ini
 *                      [Locations] Configuration can move it)
 *   OBS 30             %APPDATA%\obs-studio\global.ini
 *   section [BasicWindow], key ExtraBrowserDocks = one line of JSON: [{ "title", "url", "uuid": "{…}" }]
 * obs-websocket cannot add docks, so the file is edited. OBS rewrites this file when it exits, so a change made while
 * OBS runs would be lost or would race it: Studio only writes while OBS is closed, after a timestamped backup next to
 * the file, keeps every other dock the person has, and replaces only its own (matched by URL path /stream/bot/dock/).
 *
 *   obsDir(env)                          %APPDATA%\obs-studio (CF_STUDIO_OBS_DIR for tests)
 *   locateDockConfig(dir)                → { file, kind: 'user.ini' | 'global.ini' }   throws not_found
 *   readDocks(file) / planDocks(existing, ours) / writeDocks({ file, docks, now })
 *   isObsRunning({ execFile, env, timeoutMs })  → Promise: true when obs64.exe / obs32.exe / obs.exe is running, false
 *                                        when not, null when Studio cannot tell (tasklist failed or took over timeoutMs,
 *                                        10 s, or no trusted %SystemRoot%: H16). Final fix 7: asynchronous (execFile), so
 *                                        the main process never waits on tasklist; never rejects
 *   addDocks({ dir, docks, running, now }) → { file, kind, backup, added, kept }   throws obs_running, obs_unknown (running
 *                                        null: nothing is written), not_found
 *   iniGet(text, section, key) / iniSet(text, section, key, value)   line-based; everything else kept byte for byte
 *
 * The dock addresses themselves (main.js prepareDocks asks the server: request docks.key):
 *   DOCKS                                [{ key: 'activity' | 'controls' | 'chat', title }]
 *   checkDockUrls(urls, { origin, siteHost })  → { activity, controls, chat }: each an address on Studio's own server
 *                                        (origin) or https://<siteHost>, on a dock page; throws otherwise
 *   dockKeyOf(url)                       the dock key in a dock address (?key=sbk_…), or null
 *   pickImportedDockKey(list, check)     Task 2.7: the app's user.ini CertiFried docks ([{id, title, url}] from the
 *                                        bridge, in that list's order): the first usable dock address with a key
 *                                        decides; its key and origin give all three addresses (as the server builds
 *                                        them, core/stream-bot/dock.js dockUrls), so a partial set (only chat, say)
 *                                        still keeps the key. → { urls, key, taken: [{title, url}] (the entries with
 *                                        that key, which the bridge may remove), conflicts (entries with another key,
 *                                        left alone) } or null. Never throws
 *   savedDockUrls(config, check) / saveDockUrls(config, urls) / forgetDockUrls(config)
 *                                        Task 2.7, the all-in-one app only: its built-in docks keep the same dock key
 *                                        from one start to the next (a new key revokes the old one and loses the chat
 *                                        and channel permissions the owner switched on for it on the Devices page), so
 *                                        the addresses are kept as the secret 'dockUrls' (DPAPI, like the device
 *                                        token). savedDockUrls checks them again (null when missing, unreadable, or
 *                                        for another server). Electron Studio still never saves them.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const { system32Path } = require('./win-paths');
const { isApp } = require('./host');

const DOCK_PATH = /\/stream\/bot\/dock\//;
const DOCKS = Object.freeze([
    Object.freeze({ key: 'activity', title: 'CertiFried Activity' }),
    Object.freeze({ key: 'controls', title: 'CertiFried Controls' }),
    Object.freeze({ key: 'chat', title: 'CertiFried Chat' }),
]);
const DOCK_URLS_SECRET = 'dockUrls';
const DOCK_KEY_RE = /^sbk_[A-Za-z0-9_-]{1,64}$/;

function fail(code, message) { const e = new Error(message); e.code = code; return e; }

function obsDir(env = process.env) {
    return env.CF_STUDIO_OBS_DIR ? path.resolve(env.CF_STUDIO_OBS_DIR) : path.join(env.APPDATA || '', 'obs-studio');
}

function eolOf(text) { return /\r\n/.test(text) ? '\r\n' : '\n'; }

function iniGet(text, section, key) {
    let inSection = false;
    for (const raw of String(text).replace(/^﻿/, '').split(/\r?\n/)) {
        const line = raw.trim();
        const m = line.match(/^\[(.+)\]$/);
        if (m) { inSection = m[1] === section; continue; }
        if (!inSection) continue;
        const eq = raw.indexOf('=');
        if (eq > 0 && raw.slice(0, eq).trim() === key) return raw.slice(eq + 1);
    }
    return null;
}

function iniSet(text, section, key, value) {
    const bom = String(text).startsWith('﻿') ? '﻿' : '';
    const body = String(text).replace(/^﻿/, '');
    const eol = eolOf(body);
    const lines = body.length ? body.split(/\r?\n/) : [];
    let start = -1;
    let end = lines.length;
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].trim().match(/^\[(.+)\]$/);
        if (!m) continue;
        if (start >= 0) { end = i; break; }
        if (m[1] === section) start = i;
    }
    const entry = `${key}=${value}`;
    if (start < 0) {
        while (lines.length && lines[lines.length - 1] === '') lines.pop();
        if (lines.length) lines.push('');
        lines.push(`[${section}]`, entry, '');
        return bom + lines.join(eol);
    }
    for (let i = start + 1; i < end; i++) {
        const eq = lines[i].indexOf('=');
        if (eq > 0 && lines[i].slice(0, eq).trim() === key) {
            lines[i] = entry;
            return bom + lines.join(eol);
        }
    }
    // after the last non-empty line of the section
    let at = end;
    while (at - 1 > start && lines[at - 1].trim() === '') at--;
    lines.splice(at, 0, entry);
    return bom + lines.join(eol);
}

function locateDockConfig(dir) {
    const globalIni = path.join(dir, 'global.ini');
    let configRoot = null;
    try {
        const loc = iniGet(fs.readFileSync(globalIni, 'utf8'), 'Locations', 'Configuration');
        if (loc && loc.trim()) configRoot = loc.trim();
    } catch { /* no global.ini */ }
    const candidates = [];
    if (configRoot) candidates.push(path.join(configRoot, 'obs-studio', 'user.ini'));
    candidates.push(path.join(dir, 'user.ini'));
    for (const f of candidates) if (fs.existsSync(f)) return { file: f, kind: 'user.ini' };
    if (fs.existsSync(globalIni)) return { file: globalIni, kind: 'global.ini' };
    throw fail('not_found', 'OBS settings were not found on this PC. Open OBS once, close it, then try again.');
}

function readDocks(file) {
    const v = iniGet(fs.readFileSync(file, 'utf8'), 'BasicWindow', 'ExtraBrowserDocks');
    if (!v || !v.trim()) return [];
    try {
        const list = JSON.parse(v);
        return Array.isArray(list) ? list.filter((d) => d && typeof d === 'object') : [];
    } catch {
        throw fail('bad_format', 'OBS\'s list of custom docks could not be read, so it was left alone.');
    }
}

const newUuid = () => `{${crypto.randomUUID()}}`;

/** Keep the person's docks; replace ours (by URL path) with the new ones. */
function planDocks(existing, ours) {
    const kept = existing.filter((d) => !DOCK_PATH.test(String(d.url || '')));
    const replaced = existing.length - kept.length;
    const added = ours.map((d) => ({ title: String(d.title), url: String(d.url), uuid: newUuid() }));
    return { list: [...kept, ...added], kept: kept.length, replaced, added: added.length };
}

function stamp(now) {
    const d = new Date(now);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function writeDocks({ file, docks, now = Date.now() }) {
    const before = fs.readFileSync(file);
    const backup = `${file}.certifried-backup-${stamp(now)}`;
    fs.writeFileSync(backup, before, { flag: 'wx' });          // never overwrite an earlier backup
    const existing = readDocks(file);
    const plan = planDocks(existing, docks);
    const text = iniSet(before.toString('utf8'), 'BasicWindow', 'ExtraBrowserDocks', JSON.stringify(plan.list));
    const tmp = `${file}.certifried-${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
    return { backup, ...plan };
}

function isObsRunning({ execFile = childProcess.execFile, env = process.env, timeoutMs = 10000 } = {}) {
    // Task 2.1: inside the all-in-one app OBS is the host itself, so it is always running
    if (isApp(env)) return Promise.resolve(true);
    // H16: tasklist.exe by its full System32 path; without a trusted %SystemRoot% it cannot tell (null)
    const tasklist = system32Path('tasklist.exe', env);
    if (!tasklist) return Promise.resolve(null);
    return new Promise((resolve) => {
        try {
            execFile(tasklist, ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
                // cannot tell: addDocks writes nothing (and says so), the setup page does not claim OBS is open
                if (err) { resolve(null); return; }
                resolve(/^"(obs64|obs32|obs)\.exe"/im.test(String(out ?? '')));
            });
        } catch {
            resolve(null);
        }
    });
}

function addDocks({ dir, docks, running, now = Date.now() }) {
    if (running === null) throw fail('obs_unknown', 'Studio could not check whether OBS is running, so it changed nothing (OBS overwrites this list when it closes). Close OBS if it is open, then try again.');
    if (running) throw fail('obs_running', 'Close OBS first. OBS saves this list when it closes, so a change made while it runs would be lost.');
    for (const d of docks) {
        const u = new URL(d.url);
        if (!['https:', 'http:'].includes(u.protocol) || !DOCK_PATH.test(u.pathname)) throw fail('bad_params', 'not a CertiFried dock address');
    }
    const where = locateDockConfig(dir);
    const r = writeDocks({ file: where.file, docks, now });
    return { file: where.file, kind: where.kind, backup: r.backup, added: r.added, kept: r.kept, replaced: r.replaced };
}

/**
 * The basic.ini of the OBS profile called `profileName` (the folder name can differ from the profile name, so it is
 * found by its [General] Name). Profiles live in <config>\obs-studio\basic\profiles; global.ini [Locations] Profiles
 * can move them.
 */
function findProfileIni(dir, profileName) {
    const roots = [];
    try {
        const loc = iniGet(fs.readFileSync(path.join(dir, 'global.ini'), 'utf8'), 'Locations', 'Profiles');
        if (loc && loc.trim()) roots.push(path.join(loc.trim(), 'obs-studio', 'basic', 'profiles'));
    } catch { /* default only */ }
    roots.push(path.join(dir, 'basic', 'profiles'));
    for (const root of roots) {
        let entries = [];
        try { entries = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { continue; }
        for (const e of entries) {
            const ini = path.join(root, e.name, 'basic.ini');
            try {
                if ((iniGet(fs.readFileSync(ini, 'utf8'), 'General', 'Name') || '').trim() === profileName) return ini;
            } catch { /* not a profile */ }
        }
    }
    return null;
}

/** Copy the profile's basic.ini next to itself before Studio changes a profile setting. → backup file name, or null. */
function backupProfileIni({ dir, profileName, now = Date.now() }) {
    const ini = findProfileIni(dir, profileName);
    if (!ini) return null;
    const backup = `${ini}.certifried-backup-${stamp(now)}`;
    if (!fs.existsSync(backup)) fs.copyFileSync(ini, backup, fs.constants.COPYFILE_EXCL);
    return path.basename(backup);
}

function checkDockUrls(urls, { origin, siteHost }) {
    const out = {};
    for (const d of DOCKS) {
        const u = new URL(String(urls?.[d.key] || ''));
        // Only addresses on this app's own server, on a dock page, are ever written into OBS.
        if (u.origin !== origin && !(u.protocol === 'https:' && u.hostname === siteHost)) throw new Error('CertiFried sent a dock address for another site.');
        if (!DOCK_PATH.test(u.pathname)) throw new Error('CertiFried sent an unexpected dock address.');
        out[d.key] = u.href;
    }
    return out;
}

function dockKeyOf(url) {
    try {
        const k = new URL(String(url)).searchParams.get('key');
        return k && DOCK_KEY_RE.test(k) ? k : null;
    } catch {
        return null;
    }
}

function pickImportedDockKey(list, check) {
    let key = null;
    let origin = null;
    const taken = [];
    let conflicts = 0;
    for (const d of Array.isArray(list) ? list : []) {
        if (!d || typeof d.url !== 'string') continue;
        let u;
        try { u = new URL(d.url); } catch { continue; }
        if (u.origin !== check.origin && !(u.protocol === 'https:' && u.hostname === check.siteHost)) continue;
        if (!DOCK_PATH.test(u.pathname)) continue;
        const k = dockKeyOf(d.url);
        if (!k) continue;
        if (key === null) { key = k; origin = u.origin; }
        if (k === key && u.origin === origin) taken.push({ title: typeof d.title === 'string' ? d.title : '', url: d.url });
        else conflicts++;
    }
    if (!key) return null;
    try {
        const urls = checkDockUrls(Object.fromEntries(DOCKS.map((dd) => [dd.key, `${origin}/stream/bot/dock/${dd.key}?key=${encodeURIComponent(key)}`])), check);
        return { urls, key, taken, conflicts };
    } catch {
        return null;
    }
}

function savedDockUrls(config, check) {
    try {
        const text = config.getSecret(DOCK_URLS_SECRET);
        return text ? checkDockUrls(JSON.parse(text), check) : null;
    } catch {
        return null;   // unreadable, or for another server: a new key is asked for
    }
}

function saveDockUrls(config, urls) {
    return config.setSecret(DOCK_URLS_SECRET, JSON.stringify(urls));
}

function forgetDockUrls(config) {
    if (config.hasSecret(DOCK_URLS_SECRET)) config.setSecret(DOCK_URLS_SECRET, null);
}

module.exports = { DOCKS, checkDockUrls, dockKeyOf, pickImportedDockKey, savedDockUrls, saveDockUrls, forgetDockUrls, DOCK_URLS_SECRET, obsDir, locateDockConfig, readDocks, planDocks, writeDocks, isObsRunning, addDocks, iniGet, iniSet, findProfileIni, backupProfileIni, DOCK_PATH };
