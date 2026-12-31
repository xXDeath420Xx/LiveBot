'use strict';
/*
 * Settings (plain JSON) and secrets (the device token, the OBS password, the Stream Deck pairing token, one token per
 * paired light: dev:hue:<bridge id>, dev:nanoleaf:<id>, and 0.2.15's app keys: dev:vts:token, dev:voicemod:key, dev:lumia:token;
 * 0.2.22: game server passwords dev:rcon:<server id> and the game connector's dev:gameconn:password).
 *
 *   createConfig({ dir, safeStorage, logger?, localKey? })
 *     get()                 a copy of the settings
 *     update(patch)         deep-merges and saves; returns the new settings
 *     replace(key, value)
 *     getSecret(name)       decrypted string, or null (missing, or cannot be decrypted: treated as not saved)
 *     hasSecret(name)
 *     setSecret(name, v)    v null/'' deletes it. Returns the scheme used: 'dpapi' | 'local' | 'memory' | 'deleted'
 *     secureStorageAvailable()  whether Windows' DPAPI works right now (tried once; never throws)
 *     storageMode()         'dpapi' (all saved with Windows' protection, or nothing saved), 'local' (some saved with the
 *                           fallback key), 'memory' (some kept for this run only)
 *     upgradeSecrets()      when DPAPI works: move every 'local' secret to DPAPI, check each round-trip, and delete the
 *                           local key once no secret uses it. Returns { moved, dropped, keyRemoved }
 *
 * How a secret is saved, in order:
 *   1. Electron safeStorage (DPAPI, CurrentUser).
 *   2. If DPAPI is unavailable or fails: AES-256-GCM with the local key (src/main/local-key.js).
 *   3. If even the key file cannot be written: memory only, for this run of the app.
 * Never in plain text. Nothing here throws because of DPAPI or the key: the app must always start.
 *
 * secrets.json: { name: { v: 2, scheme: 'dpapi' | 'local', data: base64 } }. Untagged base64 strings written by 0.2.0
 * are DPAPI and are still read. A secret is always read with the scheme it was saved with.
 * Writes go to a temp file first and are renamed into place, so a crash cannot leave half a file.
 */
const fs = require('node:fs');
const path = require('node:path');
const { createLocalKey, sealLocal, openLocal } = require('./local-key');
const { SITE } = require('./site');

const DEFAULTS = Object.freeze({
    server: SITE,
    device: { id: null, name: null, pairedAt: null },
    // 0.2.15: allowRaw lets an automation's "OBS: raw request" step through (off; some requests are never allowed, obs-actions.js).
    obs: { enabled: true, host: '127.0.0.1', port: 4455, allowRaw: false },
    // 0.2.32: outputDeviceLabel is the picked device's name, saved with its id; the app finds the device by it when the id is
    // unknown (Electron's device ids are not Windows' own), and the Electron import keeps a named device.
    sound: { outputDeviceId: 'default', outputDeviceLabel: '', masterVolume: 100, defaultMode: 'overlap', syncDashboard: true },
    hotkeys: [],
    app: { startWithWindows: false, startMinimised: true, theme: 'dark', checkUpdates: true },
    // Voice commands: microphone off until the person turns it on.
    // 0.2.10: commands (phrases with their own confidence and cooldown), thresholdSetAt (when the person or the switchover
    // last chose the confidence; null = still the default), and the voice log's privacy switches, both off.
    voice: { enabled: false, inputDeviceId: 'default', mode: 'always', pttKey: 'F13', threshold: 0.7, thresholdSetAt: null, phrases: [], commands: [], logAllSpeech: false, shareSpeechText: false,
        // 0.2.12: Whisper. engine: auto (graphics card when there is one, else the processor) | cpu | windows (System.Speech, the old
        // recogniser); matchThreshold: how close the words must be to a phrase; wakePhrase for mode 'wake'; the microphone's name
        // and how it was picked (communications = Windows' communications device, person = chosen in Studio).
        engine: 'auto', matchThreshold: 0.8, wakePhrase: 'hey studio', inputDeviceLabel: null, inputPickedBy: null, inputPickedAt: null,
        // 0.2.13: "Teach Studio how you say it": how many takes to ask for, and whether the takes' audio is kept (off: the audio
        // is never written to disk and is gone once Whisper has written it down).
        trainTakes: 8, keepRecordings: false,
        // 0.2.31: PC voice commands (Whisper only), off until turned on. leadWord: the first word of every PC command; folders:
        // the owner's own folders [{ name, path }]; nicknames: other names for an app [{ name, app }]; openWith: the app ids
        // the owner approved for "open ... in <app>" (none: that command is refused); whileLive (Task 12b): keep PC control on while
        // streaming (off: paused while OBS streams, so viewers' text-to-speech cannot run a PC command).
        pc: { enabled: false, leadWord: 'computer', folders: [], nicknames: [], openWith: [], whileLive: false,
            // voice browser: website nicknames [{ name, url }], the browser ('auto': Windows' default, else the first one found; or an id
            // of web-browser.js), and the web guess / first-result switches
            sites: [], browser: 'auto', webGuessAi: true, webAiModel: 'qwen2.5:7b', webFirstResult: true } },
    // 0.2.10: Sound Alerts and Blerp sources whose audio CertiFried manages, with their old settings for undo (alert-audio.js).
    alertAudio: { managed: false, at: null, sources: [] },
    // 0.2.11: programs the server's "Run a program on your PC" step may start, by name (programs.js). Empty: none.
    programs: [],
    // VOD-safe music (only while song requests are on, 0.2.6): the music source's UUID, the optional record-without-music
    // choice, and the server's last word on song requests (null: not told yet, so the 0.2.5 behaviour, enforced, holds).
    music: { sourceUuid: null, recordWithoutMusic: false, prevRecTracks: null, kickMusic: 'unknown', songRequests: null },
    // Phase 5. Lights: no network search until the person chooses Find lights (enabled), then at every start. Known lights
    // (no tokens; those are secrets) and Hue bridges with their pinned certificate fingerprints.
    // 0.2.38: tuya (Smart Life / Tuya lights): lights.tuya.devices [{ devId, name, model, ip, version, schema }]; each
    // light's Local Key is the secret dev:tuya:<Device ID>.
    lights: { enabled: false, drivers: { govee: true, hue: true, lifx: true, nanoleaf: true, elgato: true, litra: true, goveeble: true, tuya: true }, known: [], hue: { bridges: [] }, tuya: { devices: [] } },
    // 0.2.14: heart rate over Bluetooth LE: off until a device is chosen. device: { address, name } of the watch or strap;
    // share: send the readings to CertiFried (overlays, automations, {heart.bpm}); nothing is written to disk but the device.
    heart: { enabled: false, device: null, share: true },
    // Starter scenes (setup step 5): { [starter name]: OBS scene that plays its part | '' automatic | '__create__' make one }.
    obsSetup: { starterPicks: {} },
    // Voicemeeter control: off until turned on; the DLL is loaded only then.
    voicemeeter: { enabled: false },
    // The Stream Deck plugin's local connection: off until turned on; 127.0.0.1 only.
    streamdeck: { enabled: false, port: 39720 },
    // 0.2.15 (extras.js), all off: MIDI (inputs: device names to listen to), game controllers, mouse-button triggers, the folders
    // file steps and triggers may use, the local triggers themselves, and the apps on this PC Studio may talk to (127.0.0.1 only;
    // their keys are secrets: dev:vts:token, dev:voicemod:key, dev:lumia:token).
    midi: { enabled: false, inputs: [] },
    gamepad: { enabled: false },
    mouse: { enabled: false },
    files: { folders: [] },
    triggers: [],
    integrations: {
        vts: { enabled: false, port: 8001 }, voicemod: { enabled: false }, wavelink: { enabled: false },
        lumia: { enabled: false, port: 39231 }, tits: { enabled: false, port: 42069 }, obsbot: { enabled: false, port: 16284, device: 0 },
    },
    // 0.2.22 (games/): game servers (no passwords here: each is the secret dev:rcon:<id>), RetroArch network commands, the BizHawk
    // Lua bridge and the local game connector (its password: dev:gameconn:password). All off; emulators and mods on 127.0.0.1 only.
    games: { servers: [], retroarch: { enabled: false, port: 55355 }, bizhawk: { enabled: false, port: 43390 }, connector: { enabled: false, mode: 'listen', port: 43384, login: '' } },
    // 0.2.23 (Wave F, tools/): everything off. Questions on this PC, app control (windows and per-app volume), receipt printers
    // and serial devices (added here by name), reading text from OBS sources, live captions and chat translation (both shown
    // only on Studio's own pages on 127.0.0.1:<localPort>; translation through the streamer's own Ollama on 127.0.0.1) and the
    // Loupedeck plugin's key file.
    tools: {
        prompts: false, apps: false, ocr: false, loupedeck: false, localPort: 43392,
        printers: { enabled: false, devices: [] },
        captions: { enabled: false, size: 34, color: '#ffffff', background: 0.72, align: 'center' },
        translate: { enabled: false, model: '', target: 'English', port: 11434 },
        // 0.2.30 (privacy-guard.js): off. The private words stay here only (never sent, never logged); hidden = the scene
        // items the guard hid, so they can be shown again after a restart.
        privacy: { enabled: false, words: [], sources: ['Video Capture Device'], everySec: 3, hidden: [] },
    },
    // 0.2.24 (Wave H, mcp.js): the local MCP server for AI agents on this PC. Off; 127.0.0.1 only; its token is the secret
    // mcpToken. tools: { <tool name>: true | false } (unset: read tools on, write tools off).
    mcp: { enabled: false, port: 43394, tools: {} },
});

// Task 2.7: dockUrls, the all-in-one app's built-in dock addresses (they hold the dock key; obs-docks.js).
const SECRET_NAMES = new Set(['deviceToken', 'obsPassword', 'streamdeckToken', 'mcpToken', 'dockUrls']);
// Phase 5: one secret per paired light (Hue bridge user, Nanoleaf token), named dev:<driver>:<id>.
const DEVICE_SECRET = /^dev:[a-z0-9-]{1,20}:[A-Za-z0-9._-]{1,80}$/;
const isSecretName = (n) => SECRET_NAMES.has(n) || DEVICE_SECRET.test(String(n));

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }

function merge(base, patch) {
    if (!isObj(patch)) return base;
    const out = { ...base };
    for (const [k, v] of Object.entries(patch)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
    }
    return out;
}

function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, value) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, file);
}

/** The stored form of a secret: { scheme, data } (untagged 0.2.0 strings are DPAPI). */
function entryOf(raw) {
    if (typeof raw === 'string' && raw.length) return { scheme: 'dpapi', data: raw };
    if (isObj(raw) && raw.v === 2 && (raw.scheme === 'dpapi' || raw.scheme === 'local') && typeof raw.data === 'string' && raw.data.length) return { scheme: raw.scheme, data: raw.data };
    return null;
}

function createConfig({ dir, safeStorage, logger = null, localKey = null }) {
    fs.mkdirSync(dir, { recursive: true });
    const settingsFile = path.join(dir, 'settings.json');
    const secretsFile = path.join(dir, 'secrets.json');
    const key = localKey || createLocalKey({ dir, logger });
    let settings = merge(DEFAULTS, readJson(settingsFile, {}));
    let secrets = readJson(secretsFile, {});
    if (!isObj(secrets)) secrets = {};
    const memory = new Map();   // secrets that could not be saved at all: this run only
    const warned = new Set();
    let probe = null;

    const canEncrypt = () => {
        try { return !!safeStorage?.isEncryptionAvailable?.(); } catch { return false; }
    };
    function dpapiSeal(text) {
        if (!canEncrypt()) return null;
        try { return safeStorage.encryptString(String(text)).toString('base64'); } catch { return null; }
    }
    function dpapiOpen(b64) {
        if (!canEncrypt()) return null;
        try { return safeStorage.decryptString(Buffer.from(b64, 'base64')); } catch { return null; }
    }
    function localOpen(b64) {
        const k = key.load();
        if (!k) return null;
        try { return openLocal(k, b64); } catch { return null; }   // changed data or another key: not readable
    }
    function read(name) {
        const e = entryOf(secrets[name]);
        if (!e) return null;
        return e.scheme === 'dpapi' ? dpapiOpen(e.data) : localOpen(e.data);
    }
    function save() { writeJson(secretsFile, secrets); }
    const allNames = () => [...new Set([...SECRET_NAMES, ...Object.keys(secrets).filter(isSecretName)])];

    const api = {
        get: () => JSON.parse(JSON.stringify(settings)),
        update(patch) {
            settings = merge(settings, patch);
            writeJson(settingsFile, settings);
            return JSON.parse(JSON.stringify(settings));
        },
        replace(k, value) {
            settings = { ...settings, [k]: value };
            writeJson(settingsFile, settings);
            return JSON.parse(JSON.stringify(settings));
        },
        hasSecret(name) {
            if (memory.has(name)) return true;
            return api.getSecret(name) != null;   // saved but unreadable now counts as not saved
        },
        getSecret(name) {
            if (!isSecretName(name)) return null;
            if (memory.has(name)) return memory.get(name);
            if (!entryOf(secrets[name])) return null;
            const v = read(name);
            const e = entryOf(secrets[name]);
            if (v == null && !warned.has(`${name}:${e.data.slice(0, 24)}`)) {
                warned.add(`${name}:${e.data.slice(0, 24)}`);
                logger?.warn('A saved secret could not be read; it counts as not saved', { name, scheme: e.scheme });
            }
            return v;
        },
        setSecret(name, value) {
            if (!isSecretName(name)) throw new Error('unknown_secret');
            memory.delete(name);
            if (value == null || value === '') {
                delete secrets[name];
                save();
                return 'deleted';
            }
            const dp = dpapiSeal(value);
            if (dp) {
                secrets[name] = { v: 2, scheme: 'dpapi', data: dp };
                save();
                return 'dpapi';
            }
            const k = key.ensure();
            if (k) {
                secrets[name] = { v: 2, scheme: 'local', data: sealLocal(k, value) };
                save();
                logger?.info('Saved a secret with the local key because Windows secure storage is not working', { name });
                return 'local';
            }
            logger?.warn('Could not save a secret at all; keeping it in memory until the app closes', { name });
            memory.set(name, String(value));
            delete secrets[name];
            save();
            return 'memory';
        },
        secretsVolatile: () => memory.size > 0,
        secureStorageAvailable() {
            if (probe !== null) return probe;
            try { probe = canEncrypt() && safeStorage.encryptString('probe').length > 0; } catch { probe = false; }
            return probe;
        },
        storageMode() {
            if (memory.size) return 'memory';
            for (const n of allNames()) if (entryOf(secrets[n])?.scheme === 'local') return 'local';
            return 'dpapi';
        },
        upgradeSecrets() {
            const out = { moved: 0, dropped: 0, keyRemoved: false };
            if (!api.secureStorageAvailable()) return out;
            let changed = false;
            for (const n of allNames()) {
                const e = entryOf(secrets[n]);
                if (!e || e.scheme !== 'local') continue;
                const plain = localOpen(e.data);
                if (plain == null) {
                    // Cannot be opened (key missing or data changed): it is useless, and keeping it would pin the key.
                    delete secrets[n];
                    changed = true;
                    out.dropped++;
                    logger?.warn('Dropped a saved secret that could not be read during the move to Windows secure storage', { name: n });
                    continue;
                }
                const dp = dpapiSeal(plain);
                if (!dp || dpapiOpen(dp) !== plain) continue;          // round-trip failed: leave it on the local key
                secrets[n] = { v: 2, scheme: 'dpapi', data: dp };
                changed = true;
                out.moved++;
            }
            if (changed) save();
            const stillLocal = allNames().some((n) => entryOf(secrets[n])?.scheme === 'local');
            const onDisk = readJson(secretsFile, {});
            const diskLocal = [...new Set([...SECRET_NAMES, ...Object.keys(isObj(onDisk) ? onDisk : {}).filter(isSecretName)])].some((n) => entryOf(onDisk?.[n])?.scheme === 'local');
            if (!stillLocal && !diskLocal && key.exists()) {
                out.keyRemoved = key.remove();
                if (out.keyRemoved) logger?.info('Windows secure storage works again; secrets moved to it and the local key was deleted', { moved: out.moved });
            }
            return out;
        },
        paths: { settingsFile, secretsFile, keyFile: key.file },
    };
    return api;
}

module.exports = { createConfig, DEFAULTS, merge, entryOf, isSecretName };
