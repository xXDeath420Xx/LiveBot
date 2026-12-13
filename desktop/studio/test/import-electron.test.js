'use strict';
/*
 * Task 2.4: the one-time import of Electron Studio's settings into studio-engine (src/engine/import-electron.js).
 *
 * `from` is always a temp copy of test/fixtures/electron-import plus a Local State and secrets.json made here with real
 * DPAPI (Electron safeStorage's format: "v10" + 12-byte nonce + AES-256-GCM ciphertext + 16-byte tag, under a 32-byte key
 * sealed with DPAPI in Local State os_crypt.encrypted_key, "DPAPI"-prefixed). The real %APPDATA%\CertiFried Studio is never
 * read or written by these tests.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { createSafeStorage } = require('../src/engine/dpapi');
const { createConfig } = require('../src/main/config');
const { sealLocal } = require('../src/main/local-key');
const { importElectronStudio, readImportNotices, importSummary, secretLabel, openElectronBlob, backupName, IMPORT_BACKUP_SUFFIX, MARKER } = require('../src/engine/import-electron');

const win = process.platform === 'win32';
const WIN_ONLY = !win && 'Windows only (DPAPI)';
const FIXTURE = path.join(__dirname, 'fixtures', 'electron-import');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
// The installer's IsBackupName: <yyyy-mm-dd_hhnnss>-before-<v>[-<n>]
const INSTALLER_BACKUP_NAME = /^\d{4}-\d{2}-\d{2}_\d{6}-before-.+$/;

const SECRETS = {
    obsPassword: 'obs-pässwörd ✓ 42',
    deviceToken: 'dt_'.padEnd(64, 'x'),
    'dev:hue:001788fffe123456': 'hue-user-abc',
    mcpToken: 'mcp-token-untagged',
};

/** Electron safeStorage's Windows format under `key`. */
function electronBlob(key, text) {
    const nonce = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
    const ct = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
    return Buffer.concat([Buffer.from('v10'), nonce, ct, c.getAuthTag()]);
}

/** Every file under dir with its bytes' hash, and every folder: the whole tree, to compare before and after. */
function snapshot(dir) {
    const out = {};
    const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            const rel = path.relative(dir, p);
            if (e.isDirectory()) { out[`${rel}/`] = 'dir'; walk(p); } else out[rel] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
        }
    };
    walk(dir);
    return out;
}

/**
 * A temp Electron Studio folder (the fixture + Local State + secrets.json) and an empty app config root with its studio
 * folder (`to`) not created yet. `secrets(key)` returns the secrets.json object to write.
 */
function makeWorld({ secrets, localKey = null, keepBackups = 0 } = {}) {
    const base = tmp('cfs-import-');
    const from = path.join(base, 'CertiFried Studio');
    fs.cpSync(FIXTURE, from, { recursive: true });
    const dpapi = createSafeStorage();
    const key = crypto.randomBytes(32);
    const sealedKey = Buffer.concat([Buffer.from('DPAPI'), dpapi.encryptBytes(key)]);
    fs.writeFileSync(path.join(from, 'Local State'), JSON.stringify({ os_crypt: { audit_enabled: true, encrypted_key: sealedKey.toString('base64') } }));
    if (localKey) fs.writeFileSync(path.join(from, 'local-key.bin'), localKey);
    const s = secrets ? secrets(key) : {
        obsPassword: { v: 2, scheme: 'dpapi', data: electronBlob(key, SECRETS.obsPassword).toString('base64') },
        deviceToken: { v: 2, scheme: 'dpapi', data: electronBlob(key, SECRETS.deviceToken).toString('base64') },
        'dev:hue:001788fffe123456': { v: 2, scheme: 'dpapi', data: electronBlob(key, SECRETS['dev:hue:001788fffe123456']).toString('base64') },
        mcpToken: electronBlob(key, SECRETS.mcpToken).toString('base64'),   // 0.2.0's untagged form
    };
    fs.writeFileSync(path.join(from, 'secrets.json'), JSON.stringify(s, null, 2));
    const root = path.join(base, 'certifried-studio-app');
    fs.mkdirSync(path.join(root, 'basic', 'scenes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'basic', 'scenes', 'Main.json'), '{"name":"Main"}');
    fs.writeFileSync(path.join(root, 'global.ini'), '[General]\n');
    fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'logs', 'big.txt'), 'log');
    fs.mkdirSync(path.join(root, 'plugin_config', 'obs-browser', 'Default', 'Cache'), { recursive: true });
    fs.writeFileSync(path.join(root, 'plugin_config', 'obs-browser', 'Default', 'Cache', 'data_0'), 'cache');
    fs.writeFileSync(path.join(root, 'plugin_config', 'obs-browser', 'Default', 'Cookies'), 'cookies');
    const backupRoot = path.join(root, 'backups');
    fs.mkdirSync(backupRoot, { recursive: true });
    const old = [];
    for (let i = 0; i < keepBackups; i++) {
        const name = `2026-01-0${i + 1}_120000-before-33.0.3-cf.${i + 1}`;
        fs.mkdirSync(path.join(backupRoot, name));
        fs.writeFileSync(path.join(backupRoot, name, 'global.ini'), `old ${i}`);
        old.push(name);
    }
    fs.mkdirSync(path.join(backupRoot, 'not-a-backup'));
    return { base, from, to: path.join(root, 'studio'), root, backupRoot, key, dpapi, old };
}

const backups = (dir) => fs.readdirSync(dir).filter((n) => INSTALLER_BACKUP_NAME.test(n)).sort();
const NOW = new Date(2026, 11, 11, 15, 30, 12);   // local time, like the installer's stamp

test('the import brings over settings, sounds, voice files and every secret; `from` is byte-identical afterwards', { skip: WIN_ONLY }, async () => {
    const w = makeWorld({ keepBackups: 6 });
    const before = snapshot(w.from);
    const r = await importElectronStudio({ from: w.from, to: w.to, configRoot: w.root, backupRoot: w.backupRoot, now: () => NOW });

    assert.deepEqual(snapshot(w.from), before, 'nothing in the Electron Studio folder was moved or changed');
    assert.deepEqual(r.notices, []);
    assert.deepEqual(r.failed, []);
    assert.equal(r.state, 'done');
    const marker = JSON.parse(fs.readFileSync(path.join(w.to, MARKER), 'utf8'));
    assert.equal(marker.state, 'done');
    assert.equal(marker.attempts, 1);
    assert.deepEqual(marker.notices, []);
    assert.deepEqual(readImportNotices(w.to, { now: NOW.getTime() }), []);
    assert.equal(importSummary(r), 'Studio brought over your settings, 4 saved passwords and keys, your sounds, your dashboard sounds and your voice files from the CertiFried Studio you used before');
    for (const item of ['settings.json', 'Sounds', 'Dashboard sounds', 'voice', 'secret obsPassword', 'secret deviceToken', 'secret dev:hue:001788fffe123456', 'secret mcpToken']) {
        assert.ok(r.imported.includes(item), `imported ${item}: ${JSON.stringify(r.imported)}`);
    }

    // secrets: config.js's on-disk format, plain DPAPI (studio-engine's safeStorage), the original values
    const onDisk = JSON.parse(fs.readFileSync(path.join(w.to, 'secrets.json'), 'utf8'));
    for (const [name, value] of Object.entries(SECRETS)) {
        assert.equal(onDisk[name].v, 2);
        assert.equal(onDisk[name].scheme, 'dpapi');
        assert.equal(w.dpapi.decryptString(Buffer.from(onDisk[name].data, 'base64')), value, name);
    }
    const cfg = createConfig({ dir: w.to, safeStorage: createSafeStorage() });
    for (const [name, value] of Object.entries(SECRETS)) assert.equal(cfg.getSecret(name), value, name);
    assert.ok(!fs.readFileSync(path.join(w.to, 'secrets.json'), 'utf8').includes(SECRETS.obsPassword));

    // files: copied, except a stale whisper-server pid and unfinished downloads
    assert.equal(fs.readFileSync(path.join(w.to, 'Sounds', 'airhorn.mp3'), 'utf8'), 'ID3fake-local-sound');
    assert.equal(fs.readFileSync(path.join(w.to, 'Dashboard sounds', '12-cheer.wav'), 'utf8'), 'RIFFfake-dashboard-sound');
    assert.equal(fs.readFileSync(path.join(w.to, 'voice', 'models', 'ggml-test.bin'), 'utf8'), 'fake-model-bytes');
    assert.equal(fs.readFileSync(path.join(w.to, 'voice', 'voice-phrases.json'), 'utf8'), '{"phrases":["camera zoom in"]}');
    assert.equal(fs.readFileSync(path.join(w.to, 'voice', 'training', 'take-1.txt'), 'utf8'), 'take1');
    assert.equal(fs.existsSync(path.join(w.to, 'voice', 'whisper-server.pid')), false);
    assert.equal(fs.existsSync(path.join(w.to, 'voice', 'downloads')), false);
    assert.equal(fs.existsSync(path.join(w.to, 'Local State')), false);

    // settings: everything kept; the labelled sound device stays (matched by label later); voice uses OBS's default mic
    const s = JSON.parse(fs.readFileSync(path.join(w.to, 'settings.json'), 'utf8'));
    const orig = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'settings.json'), 'utf8'));
    assert.deepEqual(s.device, orig.device);
    assert.deepEqual(s.hotkeys, orig.hotkeys);
    assert.equal(s.sound.outputDeviceId, '9f1c2e7a5b');
    assert.equal(s.sound.outputDeviceLabel, 'Speakers (Test Audio)');
    assert.equal(s.sound.masterVolume, 80);
    assert.equal(s.voice.obsSource, '');
    // R25: Electron's microphone id is a Chromium device id, meaningless in the app (its sources are OBS's): 'default',
    // so the app picks the mic itself (the bridge's Mic/Aux first)
    assert.notEqual(orig.voice.inputDeviceId, 'default', 'the fixture has a real device id');
    assert.equal(s.voice.inputDeviceId, 'default');
    assert.equal(s.voice.inputDeviceLabel, 'Microphone (Test)');

    // backup: the config root as it was, without backups\ and logs\ and browser caches, named like the installer's;
    // pruned to the newest 5 backups; other folders in backups\ are left alone
    const names = backups(w.backupRoot);
    assert.equal(names.length, 5, JSON.stringify(names));
    const mine = names.at(-1);
    assert.equal(mine, `2026-12-11_153012-before-${IMPORT_BACKUP_SUFFIX}`);
    assert.equal(IMPORT_BACKUP_SUFFIX, 'studio-import');
    assert.deepEqual(names.slice(0, 4), w.old.slice(2), 'the two oldest backups were removed');
    assert.ok(fs.existsSync(path.join(w.backupRoot, 'not-a-backup')));
    const b = path.join(w.backupRoot, mine);
    assert.equal(fs.readFileSync(path.join(b, 'basic', 'scenes', 'Main.json'), 'utf8'), '{"name":"Main"}');
    assert.equal(fs.readFileSync(path.join(b, 'global.ini'), 'utf8'), '[General]\n');
    assert.equal(fs.readFileSync(path.join(b, 'plugin_config', 'obs-browser', 'Default', 'Cookies'), 'utf8'), 'cookies');
    assert.equal(fs.existsSync(path.join(b, 'plugin_config', 'obs-browser', 'Default', 'Cache')), false);
    assert.equal(fs.existsSync(path.join(b, 'backups')), false);
    assert.equal(fs.existsSync(path.join(b, 'logs')), false);
    assert.equal(fs.existsSync(path.join(b, 'studio', 'settings.json')), false, 'the backup is taken before anything is written');
    assert.equal(JSON.parse(fs.readFileSync(path.join(b, 'studio', MARKER), 'utf8')).state, 'pending', 'only the marker came before it');
});

test('the marker \'done\' never re-runs: no new backup, nothing rewritten, even with settings.json gone', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    const first = await importElectronStudio({ from: w.from, to: w.to, configRoot: w.root, backupRoot: w.backupRoot, now: () => NOW });
    assert.equal(first.ran, true);
    const afterFirst = snapshot(w.root);
    const fromBefore = snapshot(w.from);
    const second = await importElectronStudio({ from: w.from, to: w.to, configRoot: w.root, backupRoot: w.backupRoot, now: () => new Date(NOW.getTime() + 60000) });
    assert.deepEqual(second, { ran: false, state: 'done', imported: [], skipped: [], failed: [], notices: [] });
    assert.deepEqual(snapshot(w.root), afterFirst);
    assert.deepEqual(snapshot(w.from), fromBefore);
    fs.rmSync(path.join(w.to, 'settings.json'));
    const third = await importElectronStudio({ from: w.from, to: w.to, configRoot: w.root, backupRoot: w.backupRoot, now: () => NOW });
    assert.equal(third.ran, false);
    assert.equal(fs.existsSync(path.join(w.to, 'settings.json')), false);
});

test('a fresh user without Electron Studio: decided once (none/no-electron); an Electron folder that appears later is never imported', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    const settings = path.join(w.from, 'settings.json');
    const saved = fs.readFileSync(settings);
    fs.rmSync(settings);   // no Electron Studio settings at the first start
    const r = await importElectronStudio(opts(w));
    assert.deepEqual(r, { ran: false, state: 'none', imported: [], skipped: [], failed: [], notices: [] });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.to, MARKER), 'utf8')), { state: 'none', reason: 'no-electron' });
    assert.deepEqual(fs.readdirSync(w.to), [MARKER]);
    assert.deepEqual(backups(w.backupRoot), []);
    // the engine runs; later the user installs Electron Studio: still never imported into this userData
    obsSettingsWritten(w);
    fs.writeFileSync(settings, saved);
    const later = await importElectronStudio(opts(w));
    assert.equal(later.ran, false);
    assert.equal(later.state, 'none');
    assert.equal(fs.existsSync(path.join(w.to, 'secrets.json')), false);
    assert.deepEqual(backups(w.backupRoot), []);
});

test('a beta user with their own settings.json and no marker: never imported (none/existing-settings)', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    obsSettingsWritten(w);
    createConfig({ dir: w.to, safeStorage: createSafeStorage() }).update({ sound: { masterVolume: 31 } });   // a change of their own
    const before = fs.readFileSync(path.join(w.to, 'settings.json'));
    const r = await importElectronStudio(opts(w));
    assert.equal(r.ran, false);
    assert.equal(r.state, 'none');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.to, MARKER), 'utf8')), { state: 'none', reason: 'existing-settings' });
    assert.deepEqual(fs.readFileSync(path.join(w.to, 'settings.json')), before);
    assert.equal(fs.existsSync(path.join(w.to, 'secrets.json')), false);
    assert.deepEqual(backups(w.backupRoot), []);
    assert.equal((await importElectronStudio(opts(w))).ran, false, 'decided once');
});

test('a settings.json with nothing but the OBS step\'s keys and no marker: imported', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    obsSettingsWritten(w);
    const r = await importElectronStudio(opts(w));
    assert.equal(r.ran, true);
    assert.equal(r.state, 'done');
    assert.ok(r.imported.includes('settings.json'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(w.to, 'settings.json'), 'utf8')).device.id, 'dev-123');
});

test('a local-key.bin that is there but cannot be read now: retryable, not "Re-enter"; the retry imports it', { skip: WIN_ONLY }, async () => {
    const localKey = crypto.randomBytes(32);
    const w = makeWorld({ localKey, secrets: () => ({ streamdeckToken: { v: 2, scheme: 'local', data: sealLocal(localKey, 'sd-token') } }) });
    const undo = denyFor(path.join(w.from, 'local-key.bin'), 'R');
    let r1;
    try { r1 = await importElectronStudio(opts(w)); } finally { undo(); }
    assert.equal(r1.state, 'pending');
    assert.deepEqual(r1.failed, ['secrets']);
    assert.deepEqual(r1.notices, ['Some saved passwords and keys could not be brought over yet; Studio tries again at the next start']);
    const r2 = await importElectronStudio(opts(w));
    assert.equal(r2.state, 'done');
    assert.equal(createConfig({ dir: w.to, safeStorage: createSafeStorage() }).getSecret('streamdeckToken'), 'sd-token');
});

test('a value that cannot be opened is skipped with a notice; the remaining values are imported', { skip: WIN_ONLY }, async () => {
    const localKey = crypto.randomBytes(32);
    const w = makeWorld({
        localKey,
        secrets: (key) => {
            const bad = electronBlob(key, 'never-seen');
            bad[bad.length - 1] ^= 0xff;   // the GCM tag no longer matches
            return {
                obsPassword: { v: 2, scheme: 'dpapi', data: bad.toString('base64') },
                deviceToken: { v: 2, scheme: 'dpapi', data: electronBlob(key, SECRETS.deviceToken).toString('base64') },
                streamdeckToken: { v: 2, scheme: 'local', data: sealLocal(localKey, 'sd-token-local') },   // the local-key fallback
                'dev:rcon:srv1': { v: 2, scheme: 'dpapi', data: Buffer.from('v10short').toString('base64') },
                'not a secret name': { v: 2, scheme: 'dpapi', data: electronBlob(key, 'x').toString('base64') },
            };
        },
    });
    const before = snapshot(w.from);
    const r = await importElectronStudio({ from: w.from, to: w.to, configRoot: w.root, backupRoot: w.backupRoot, now: () => NOW });
    assert.deepEqual(snapshot(w.from), before);
    assert.deepEqual(r.notices.slice().sort(), ['Re-enter the OBS password once in Studio', 'Re-enter the game server device key once in Studio']);
    assert.equal(r.state, 'done', 'a bad value is not retried');
    assert.ok(!JSON.stringify(r.notices).includes('srv1'), 'no ids in notices');
    assert.ok(r.skipped.includes('secret obsPassword'));
    assert.ok(r.skipped.includes('secret dev:rcon:srv1'));
    const cfg = createConfig({ dir: w.to, safeStorage: createSafeStorage() });
    assert.equal(cfg.getSecret('deviceToken'), SECRETS.deviceToken);
    assert.equal(cfg.getSecret('streamdeckToken'), 'sd-token-local');
    assert.equal(cfg.getSecret('obsPassword'), null);
    const onDisk = JSON.parse(fs.readFileSync(path.join(w.to, 'secrets.json'), 'utf8'));
    assert.deepEqual(Object.keys(onDisk).sort(), ['deviceToken', 'streamdeckToken']);
    assert.equal(onDisk.streamdeckToken.scheme, 'dpapi', 'a local-key secret is re-saved with DPAPI');
    assert.equal(fs.existsSync(path.join(w.to, 'local-key.bin')), false, 'the old local key is not copied');
    assert.ok(fs.existsSync(path.join(w.to, 'settings.json')), 'the settings are still imported');
});

test('a local-key secret without the key file, and an unreadable Local State, give notices', { skip: WIN_ONLY }, async () => {
    const w = makeWorld({
        secrets: (key) => ({
            obsPassword: { v: 2, scheme: 'dpapi', data: electronBlob(key, 'pw').toString('base64') },
            streamdeckToken: { v: 2, scheme: 'local', data: sealLocal(crypto.randomBytes(32), 'sd') },
        }),
    });
    fs.writeFileSync(path.join(w.from, 'Local State'), '{"os_crypt":{"encrypted_key":"bm90LWRwYXBp"}}');   // "not-dpapi"
    const r = await importElectronStudio({ from: w.from, to: w.to, configRoot: w.root, backupRoot: w.backupRoot, now: () => NOW });
    assert.deepEqual(r.notices.slice().sort(), ['Re-enter the OBS password once in Studio', 'Re-enter the Stream Deck token once in Studio']);
    assert.ok(fs.existsSync(path.join(w.to, 'settings.json')));
});

test('a sound output device without a label falls back to the default device with a notice', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    const s = JSON.parse(fs.readFileSync(path.join(w.from, 'settings.json'), 'utf8'));
    delete s.sound.outputDeviceLabel;
    fs.writeFileSync(path.join(w.from, 'settings.json'), JSON.stringify(s));
    const r = await importElectronStudio({ from: w.from, to: w.to, configRoot: w.root, backupRoot: w.backupRoot, now: () => NOW });
    assert.deepEqual(r.notices, ['Pick your sound output device again']);
    const out = JSON.parse(fs.readFileSync(path.join(w.to, 'settings.json'), 'utf8'));
    assert.equal(out.sound.outputDeviceId, 'default');
    assert.equal(out.sound.masterVolume, 80);
});

test('the default sound device needs no label and gives no notice', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    const s = JSON.parse(fs.readFileSync(path.join(w.from, 'settings.json'), 'utf8'));
    s.sound = { outputDeviceId: 'default', masterVolume: 100 };
    fs.writeFileSync(path.join(w.from, 'settings.json'), JSON.stringify(s));
    const r = await importElectronStudio({ from: w.from, to: w.to, configRoot: w.root, backupRoot: w.backupRoot, now: () => NOW });
    assert.deepEqual(r.notices, []);
    assert.equal(JSON.parse(fs.readFileSync(path.join(w.to, 'settings.json'), 'utf8')).sound.outputDeviceId, 'default');
});

test('an unreadable settings.json or secrets.json gives a notice; the rest is still imported', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    fs.writeFileSync(path.join(w.from, 'settings.json'), '{ not json');
    fs.writeFileSync(path.join(w.from, 'secrets.json'), '{ not json either');
    const r = await importElectronStudio({ from: w.from, to: w.to, configRoot: w.root, backupRoot: w.backupRoot, now: () => NOW });
    assert.equal(r.state, 'done');
    assert.deepEqual(r.notices, [
        'Studio could not read the settings of the CertiFried Studio you used before, so it starts with its own',
        'Studio could not read the saved passwords and keys of the CertiFried Studio you used before; enter them again in Studio',
    ]);
    assert.equal(fs.existsSync(path.join(w.to, 'settings.json')), false);
    assert.equal(fs.existsSync(path.join(w.to, 'secrets.json')), false);
    assert.ok(r.imported.includes('voice'));
    assert.equal(importSummary(r), 'Studio brought over your sounds, your dashboard sounds and your voice files from the CertiFried Studio you used before');
});

test('backupName: the installer\'s <yyyy-mm-dd_hhnnss>-before-<what> stamp; a same-second repeat gets -2, -3', () => {
    const dir = tmp('cfs-import-names-');
    assert.equal(backupName(dir, NOW), '2026-12-11_153012-before-studio-import');
    fs.mkdirSync(path.join(dir, '2026-12-11_153012-before-studio-import'));
    assert.equal(backupName(dir, NOW), '2026-12-11_153012-before-studio-import-2');
    fs.writeFileSync(path.join(dir, '2026-12-11_153012-before-studio-import-2'), '');
    assert.equal(backupName(dir, NOW), '2026-12-11_153012-before-studio-import-3');
    assert.match(backupName(dir, new Date(2026, 0, 2, 3, 4, 5)), /^2026-01-02_030405-before-studio-import$/);
});

test('openElectronBlob: v10 + nonce + ciphertext + tag under the key; anything else throws', () => {
    const key = crypto.randomBytes(32);
    assert.equal(openElectronBlob(key, electronBlob(key, 'héllo ✓')), 'héllo ✓');
    assert.equal(openElectronBlob(key, electronBlob(key, '')), '');
    assert.throws(() => openElectronBlob(crypto.randomBytes(32), electronBlob(key, 'x')));
    assert.throws(() => openElectronBlob(key, Buffer.from('v10')));
    const v11 = electronBlob(key, 'x');
    v11.write('v11', 0);
    assert.throws(() => openElectronBlob(key, v11));
});

/** A copyFile that fails for paths `when(src, dst)` says, else copies; records every call. */
function failingCopy(when) {
    const calls = [];
    const fn = async (src, dst) => {
        calls.push(dst);
        if (when(src, dst)) throw Object.assign(new Error('EBUSY: injected'), { code: 'EBUSY' });
        return fs.promises.copyFile(src, dst);
    };
    fn.calls = calls;
    return fn;
}
const opts = (w, extra = {}) => ({ from: w.from, to: w.to, configRoot: w.root, backupRoot: w.backupRoot, now: () => NOW, ...extra });
// what engine-main's writeObsSettings does after every attempt: settings.json exists from then on
const obsSettingsWritten = (w) => require('../src/engine/engine-main').writeObsSettings({ userData: w.to, obs: { port: 4466, password: '' } }, { safeStorage: createSafeStorage() });

test('the backup fails: nothing is imported and the marker stays pending; the retry at the next start succeeds', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    const before = snapshot(w.from);
    const r1 = await importElectronStudio(opts(w, { copyFile: failingCopy((_s, d) => d.startsWith(w.backupRoot) && d.endsWith('global.ini')) }));
    assert.equal(r1.state, 'pending');
    assert.deepEqual(r1.failed, ['backup']);
    assert.deepEqual(r1.imported, []);
    assert.match(r1.notices[0], /could not back up its settings/);
    assert.deepEqual(backups(w.backupRoot), [], 'the incomplete backup was removed');
    assert.equal(fs.existsSync(path.join(w.to, 'secrets.json')), false);
    assert.deepEqual(readImportNotices(w.to, { now: NOW.getTime() }), r1.notices);
    obsSettingsWritten(w);

    const r2 = await importElectronStudio(opts(w, { now: () => new Date(NOW.getTime() + 60000) }));
    assert.equal(r2.ran, true);
    assert.equal(r2.state, 'done');
    assert.deepEqual(r2.notices, []);
    assert.equal(backups(w.backupRoot).length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(w.to, MARKER), 'utf8')).attempts, 2);
    assert.equal(createConfig({ dir: w.to, safeStorage: createSafeStorage() }).getSecret('deviceToken'), SECRETS.deviceToken);
    assert.equal(JSON.parse(fs.readFileSync(path.join(w.to, 'settings.json'), 'utf8')).device.id, 'dev-123', 'an unpaired settings.json is filled in');
    assert.deepEqual(readImportNotices(w.to, { now: NOW.getTime() + 60000 }), [], 'a clean completion ends the notices');
    assert.deepEqual(snapshot(w.from), before);
});

test('a folder copy error leaves the import pending; the retry copies only what is missing and completes it', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    const r1 = await importElectronStudio(opts(w, { copyFile: failingCopy((s) => s.endsWith('ggml-test.bin')) }));
    assert.equal(r1.state, 'pending');
    assert.deepEqual(r1.failed, ['voice']);
    assert.deepEqual(r1.notices, ['Some files in voice could not be copied yet; Studio tries again at the next start']);
    assert.ok(r1.imported.includes('settings.json') && r1.imported.includes('Sounds') && r1.imported.includes('secret obsPassword'));
    assert.equal(fs.readFileSync(path.join(w.to, 'voice', 'voice-phrases.json'), 'utf8'), '{"phrases":["camera zoom in"]}', 'the copy went on past the failed file');
    assert.equal(fs.existsSync(path.join(w.to, 'voice', 'models', 'ggml-test.bin')), false);
    assert.match(importSummary(r1), /the rest follows at the next start$/);

    const copy = failingCopy(() => false);
    const r2 = await importElectronStudio(opts(w, { copyFile: copy }));
    assert.equal(r2.state, 'done');
    assert.deepEqual(r2.notices, []);
    assert.equal(fs.readFileSync(path.join(w.to, 'voice', 'models', 'ggml-test.bin'), 'utf8'), 'fake-model-bytes');
    const copied = copy.calls.filter((d) => d.startsWith(w.to));
    assert.deepEqual(copied, [path.join(w.to, 'voice', 'models', 'ggml-test.bin')], 'only the missing file was copied again');
    assert.ok(r2.skipped.includes('settings.json'), 'settings.json imported before is not rewritten');
    assert.deepEqual(r2.imported, ['voice'], 'only what was copied this time');
    assert.equal(importSummary(r2), 'Studio brought over your voice files from the CertiFried Studio you used before');
    assert.ok(r2.skipped.includes('secret obsPassword'), 'secrets already there are not rewritten');
});

test('a retry after the user paired in the app never overwrites the pairing', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    await importElectronStudio(opts(w, { copyFile: failingCopy((_s, d) => d.startsWith(w.backupRoot)) }));
    // the app started anyway; the user paired this PC again in Studio
    const cfg = createConfig({ dir: w.to, safeStorage: createSafeStorage() });
    cfg.update({ device: { id: 'dev-new', name: 'New pairing', pairedAt: '2026-12-12T00:00:00.000Z' }, sound: { masterVolume: 12 } });
    cfg.setSecret('deviceToken', 'the-new-token');
    const r = await importElectronStudio(opts(w));
    assert.equal(r.state, 'done');
    assert.ok(r.skipped.includes('settings.json'));
    assert.ok(r.skipped.includes('secret deviceToken'));
    const after = createConfig({ dir: w.to, safeStorage: createSafeStorage() });
    assert.equal(after.get().device.id, 'dev-new');
    assert.equal(after.get().sound.masterVolume, 12);
    assert.equal(after.getSecret('deviceToken'), 'the-new-token');
    assert.equal(after.getSecret('obsPassword'), SECRETS.obsPassword, 'what was missing is filled in');
});

test('three failed attempts give up with a notice; no fourth attempt', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    const failBackup = failingCopy((_s, d) => d.startsWith(w.backupRoot));
    const states = [];
    for (let i = 0; i < 3; i++) {
        const r = await importElectronStudio(opts(w, { copyFile: failBackup }));
        if (i === 0) obsSettingsWritten(w);
        states.push(r.state);
    }
    assert.deepEqual(states, ['pending', 'pending', 'failed']);
    assert.deepEqual(readImportNotices(w.to, { now: NOW.getTime() }), ['Studio stopped trying to bring over the CertiFried Studio you used before after 3 tries']);
    const r4 = await importElectronStudio(opts(w));
    assert.equal(r4.ran, false);
    assert.equal(r4.state, 'failed');
    assert.equal(fs.existsSync(path.join(w.to, 'secrets.json')), false);
});

test('not enough disk space for voice: a retryable failure with the size needed; the rest is imported', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    const r = await importElectronStudio(opts(w, { freeBytes: async () => 100 * 1024 * 1024 }));
    assert.equal(r.state, 'pending');
    assert.deepEqual(r.failed, ['voice']);
    assert.deepEqual(r.notices, ['Not enough disk space to copy voice files (needs 0.5 GB)']);
    assert.equal(fs.existsSync(path.join(w.to, 'voice')), false);
    assert.ok(r.imported.includes('Dashboard sounds'));
    const r2 = await importElectronStudio(opts(w, { freeBytes: async () => 10 * 1024 ** 3 }));
    assert.equal(r2.state, 'done');
    assert.ok(r2.imported.includes('voice'));
});

test('readImportNotices: the marker\'s notices for 7 days after the attempt that wrote them', { skip: WIN_ONLY }, async () => {
    const w = makeWorld({ secrets: (key) => ({ obsPassword: { v: 2, scheme: 'dpapi', data: Buffer.from(`v10${'z'.repeat(30)}`).toString('base64') }, deviceToken: { v: 2, scheme: 'dpapi', data: electronBlob(key, 'dt').toString('base64') } }) });
    await importElectronStudio(opts(w));
    const t = NOW.getTime();
    assert.deepEqual(readImportNotices(w.to, { now: t }), ['Re-enter the OBS password once in Studio']);
    assert.deepEqual(readImportNotices(w.to, { now: t + 6.9 * 86400000 }), ['Re-enter the OBS password once in Studio']);
    assert.deepEqual(readImportNotices(w.to, { now: t + 7.1 * 86400000 }), []);
    assert.deepEqual(readImportNotices(path.join(w.base, 'nowhere')), []);
});

test('secretLabel: plain words for notices, never an id', () => {
    assert.equal(secretLabel('deviceToken'), 'the CertiFried pairing');
    assert.equal(secretLabel('obsPassword'), 'the OBS password');
    assert.equal(secretLabel('streamdeckToken'), 'the Stream Deck token');
    assert.equal(secretLabel('mcpToken'), 'the MCP token');
    assert.equal(secretLabel('dev:hue:001788fffe123456'), 'the Hue device key');
    assert.equal(secretLabel('dev:nanoleaf:abc'), 'the Nanoleaf device key');
    assert.equal(secretLabel('dev:vts:token'), 'the VTube Studio device key');
    assert.equal(secretLabel('dev:newthing:x1'), 'the Newthing device key');
    assert.equal(secretLabel('something'), 'a saved key');
});

test('a pruning error never fails a backup that succeeded: it is logged and the import goes on', { skip: WIN_ONLY }, async () => {
    const w = makeWorld({ keepBackups: 6 });
    const oldest = path.join(w.backupRoot, w.old[0]);
    // the oldest backup cannot be deleted: its file denies delete to this user, and the folder denies deleting children
    const icacls = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
    const user = process.env.USERNAME;
    execFileSync(icacls, [path.join(oldest, 'global.ini'), '/deny', `${user}:(DE)`], { stdio: 'ignore' });
    execFileSync(icacls, [oldest, '/deny', `${user}:(DC)`], { stdio: 'ignore' });
    const warned = [];
    try {
        const r = await importElectronStudio(opts(w, { logger: { warn: (m) => warned.push(m) } }));
        assert.equal(r.state, 'done');
        assert.deepEqual(r.failed, []);
        assert.ok(warned.some((m) => /could not be pruned/.test(m)), JSON.stringify(warned));
        assert.ok(backups(w.backupRoot).includes('2026-12-11_153012-before-studio-import'));
    } finally {
        execFileSync(icacls, [oldest, '/remove:d', user], { stdio: 'ignore' });
        execFileSync(icacls, [path.join(oldest, 'global.ini'), '/remove:d', user], { stdio: 'ignore' });
    }
});

/** icacls deny for this user on a temp file (removed again by the returned function). */
function denyFor(file, rights) {
    const icacls = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
    execFileSync(icacls, [file, '/deny', `${process.env.USERNAME}:(${rights})`], { stdio: 'ignore' });
    return () => execFileSync(icacls, [file, '/remove:d', process.env.USERNAME], { stdio: 'ignore' });
}

test('saving a secret fails (disk or permission error): retryable, the pairing is not done; the retry imports it', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    fs.mkdirSync(w.to, { recursive: true });
    const secretsFile = path.join(w.to, 'secrets.json');
    fs.writeFileSync(secretsFile, '{}');
    fs.chmodSync(secretsFile, 0o444);   // read-only: config.js's rename over it fails with EPERM
    const warned = [];
    const r1 = await importElectronStudio(opts(w, { logger: { warn: (m) => warned.push(m) } }));
    fs.chmodSync(secretsFile, 0o644);
    assert.equal(r1.state, 'pending');
    assert.deepEqual(r1.failed, ['secrets']);
    assert.deepEqual(r1.notices, ['Some saved passwords and keys could not be brought over yet; Studio tries again at the next start']);
    assert.ok(!r1.imported.includes('secret deviceToken'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(w.to, MARKER), 'utf8')).state, 'pending', 'never done while the pairing token is missing');
    assert.ok(warned.some((m) => /a secret could not be saved \(EPERM\)/.test(m)), JSON.stringify(warned));
    assert.ok(!JSON.stringify(warned).includes(SECRETS.deviceToken));

    const r2 = await importElectronStudio(opts(w));
    assert.equal(r2.state, 'done');
    assert.deepEqual(r2.notices, []);
    const cfg = createConfig({ dir: w.to, safeStorage: createSafeStorage() });
    for (const [name, value] of Object.entries(SECRETS)) assert.equal(cfg.getSecret(name), value, name);
});

test('Local State or secrets.json that cannot be read now, and a Local State key Windows refuses: retryable', { skip: WIN_ONLY }, async () => {
    // secrets.json unreadable (permission): retryable, then imported
    let w = makeWorld();
    let undo = denyFor(path.join(w.from, 'secrets.json'), 'R');
    let r1;
    try { r1 = await importElectronStudio(opts(w)); } finally { undo(); }
    assert.equal(r1.state, 'pending');
    assert.deepEqual(r1.failed, ['secrets']);
    let r2 = await importElectronStudio(opts(w));
    assert.equal(r2.state, 'done');
    assert.equal(createConfig({ dir: w.to, safeStorage: createSafeStorage() }).getSecret('obsPassword'), SECRETS.obsPassword);

    // Local State unreadable (permission): retryable, then imported
    w = makeWorld();
    undo = denyFor(path.join(w.from, 'Local State'), 'R');
    try { r1 = await importElectronStudio(opts(w)); } finally { undo(); }
    assert.equal(r1.state, 'pending');
    assert.deepEqual(r1.notices, ['Some saved passwords and keys could not be brought over yet; Studio tries again at the next start']);
    r2 = await importElectronStudio(opts(w));
    assert.equal(r2.state, 'done');
    assert.equal(createConfig({ dir: w.to, safeStorage: createSafeStorage() }).getSecret('deviceToken'), SECRETS.deviceToken);

    // a DPAPI-prefixed key Windows will not open: retryable (DPAPI can refuse for a while after some Windows updates)
    w = makeWorld();
    fs.writeFileSync(path.join(w.from, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: Buffer.concat([Buffer.from('DPAPI'), crypto.randomBytes(64)]).toString('base64') } }));
    r1 = await importElectronStudio(opts(w));
    assert.equal(r1.state, 'pending');
    assert.deepEqual(r1.failed, ['secrets']);
});

test('a retry never rewrites settings.json once settings were imported, even without a pairing', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    const s = JSON.parse(fs.readFileSync(path.join(w.from, 'settings.json'), 'utf8'));
    delete s.device;   // never paired: only the import's own record protects the settings
    fs.writeFileSync(path.join(w.from, 'settings.json'), JSON.stringify(s));
    const r1 = await importElectronStudio(opts(w, { copyFile: failingCopy((src) => src.endsWith('ggml-test.bin')) }));
    assert.equal(r1.state, 'pending');
    assert.ok(r1.imported.includes('settings.json'));
    const marker = JSON.parse(fs.readFileSync(path.join(w.to, MARKER), 'utf8'));
    assert.equal(marker.settingsImported, true);
    // the user changes a setting in the app before the next start
    createConfig({ dir: w.to, safeStorage: createSafeStorage() }).update({ sound: { masterVolume: 23 } });
    const before = fs.readFileSync(path.join(w.to, 'settings.json'));
    const r2 = await importElectronStudio(opts(w));
    assert.equal(r2.state, 'done');
    assert.ok(r2.skipped.includes('settings.json'));
    assert.deepEqual(fs.readFileSync(path.join(w.to, 'settings.json')), before, 'settings.json untouched');
});

test('the marker cannot be written: nothing else happens; the next start (after the OBS settings were written) imports', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    fs.mkdirSync(path.join(w.to, MARKER), { recursive: true });   // a folder where the marker file should go
    const warned = [];
    const r1 = await importElectronStudio(opts(w, { logger: { warn: (m) => warned.push(m) } }));
    assert.equal(r1.ran, false);
    assert.equal(r1.error, 'marker_write_failed');
    assert.ok(warned.some((m) => /marker could not be written/.test(m)));
    assert.deepEqual(backups(w.backupRoot), []);
    assert.deepEqual(fs.readdirSync(w.to), [MARKER], 'nothing else in userData, no leftover temp file');
    assert.deepEqual(fs.readdirSync(path.join(w.to, MARKER)), []);
    obsSettingsWritten(w);   // engine-main's step 5 runs anyway (ruling R1)
    fs.rmSync(path.join(w.to, MARKER), { recursive: true });
    const r2 = await importElectronStudio(opts(w));
    assert.equal(r2.ran, true, 'settings.json has only the OBS keys: the next start imports');
    assert.equal(r2.state, 'done');
    assert.equal(JSON.parse(fs.readFileSync(path.join(w.to, 'settings.json'), 'utf8')).device.id, 'dev-123');
});

test('the free disk space cannot be read: voice is copied anyway and it is logged', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    const warned = [];
    const r = await importElectronStudio(opts(w, { logger: { warn: (m) => warned.push(m) }, freeBytes: async () => { throw Object.assign(new Error('nope'), { code: 'ENOSYS' }); } }));
    assert.equal(r.state, 'done');
    assert.ok(r.imported.includes('voice'));
    assert.ok(warned.some((m) => /free disk space could not be read \(ENOSYS\)/.test(m)), JSON.stringify(warned));
});

test('backup: browser profile files in use do not fail it; any other file does; studio\\voice models and CUDA and studio\\logs are left out (R12)', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    // Task 2.14 (R12 parity with the installer's StudioExcludeDirs): studio\logs exactly; a logs folder anywhere else stays
    fs.mkdirSync(path.join(w.to, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(w.to, 'logs', 'studio.log'), 'log');
    fs.mkdirSync(path.join(w.to, 'voice', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(w.to, 'voice', 'logs', 'keep.txt'), 'keep');
    fs.mkdirSync(path.join(w.root, 'plugin_config', 'other', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(w.root, 'plugin_config', 'other', 'logs', 'keep.txt'), 'keep');
    fs.mkdirSync(path.join(w.to, 'voice', 'models'), { recursive: true });
    fs.mkdirSync(path.join(w.to, 'voice', 'cuda-12.9.1'), { recursive: true });
    fs.writeFileSync(path.join(w.to, 'voice', 'models', 'big.bin'), 'model');
    fs.writeFileSync(path.join(w.to, 'voice', 'cuda-12.9.1', 'cudart.dll'), 'dll');
    fs.writeFileSync(path.join(w.to, 'voice', 'voice-phrases.json'), '[]');
    fs.mkdirSync(path.join(w.root, 'plugin_config', 'obs-browser', 'Default', 'Service Worker', 'CacheStorage'), { recursive: true });
    fs.writeFileSync(path.join(w.root, 'plugin_config', 'obs-browser', 'Default', 'Service Worker', 'CacheStorage', 'x'), 'c');
    const warned = [];
    const r = await importElectronStudio(opts(w, { logger: { warn: (m) => warned.push(m) }, copyFile: failingCopy((src, dst) => dst.startsWith(w.backupRoot) && src.endsWith('Cookies')) }));
    assert.equal(r.state, 'done', JSON.stringify(r.failed));
    assert.ok(warned.some((m) => /left out 1 browser profile file/.test(m)), JSON.stringify(warned));
    const b = path.join(w.backupRoot, backups(w.backupRoot).at(-1));
    assert.equal(fs.existsSync(path.join(b, 'global.ini')), true);
    assert.equal(fs.existsSync(path.join(b, 'plugin_config', 'obs-browser', 'Default', 'Cookies')), false);
    assert.equal(fs.existsSync(path.join(b, 'plugin_config', 'obs-browser', 'Default', 'Service Worker', 'CacheStorage')), false);
    assert.equal(fs.existsSync(path.join(b, 'studio', 'voice', 'voice-phrases.json')), true);
    assert.equal(fs.existsSync(path.join(b, 'studio', 'voice', 'models')), false);
    assert.equal(fs.existsSync(path.join(b, 'studio', 'voice', 'cuda-12.9.1')), false);
    assert.equal(fs.existsSync(path.join(b, 'studio', 'logs')), false, 'studio\\logs left out');
    assert.equal(fs.existsSync(path.join(b, 'studio', 'voice', 'logs', 'keep.txt')), true, 'only that exact folder');
    assert.equal(fs.existsSync(path.join(b, 'plugin_config', 'other', 'logs', 'keep.txt')), true);
    assert.equal(fs.readFileSync(path.join(w.to, 'logs', 'studio.log'), 'utf8'), 'log', 'the logs themselves are untouched');
});

// Fix round 4: the first-start decision is made only on a check that really answered. ENOENT (and, for the Electron
// folder, ENOTDIR) means absent; any other stat or read error decides nothing: no marker, and the next start decides.
const fsError = (code) => Object.assign(new Error(`${code}: injected`), { code, syscall: 'stat' });
const statFailing = (file, code) => (p, ...rest) => { if (path.resolve(p) === path.resolve(file)) throw fsError(code); return fs.statSync(p, ...rest); };
const readFailing = (file, code) => (p, ...rest) => { if (path.resolve(p) === path.resolve(file)) throw fsError(code); return fs.readFileSync(p, ...rest); };
const TRANSIENT = ['EPERM', 'EACCES', 'EBUSY', 'EIO'];

for (const code of ['ENOENT', 'ENOTDIR']) {
    test(`Electron's settings.json stat says ${code}: decided once (none/no-electron)`, { skip: WIN_ONLY }, async () => {
        const w = makeWorld();
        const r = await importElectronStudio(opts(w, { statSync: statFailing(path.join(w.from, 'settings.json'), code) }));
        assert.deepEqual(r, { ran: false, state: 'none', imported: [], skipped: [], failed: [], notices: [] });
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.to, MARKER), 'utf8')), { state: 'none', reason: 'no-electron' });
        assert.equal((await importElectronStudio(opts(w))).ran, false, 'decided: the folder there now changes nothing');
    });
}

for (const code of TRANSIENT) {
    test(`Electron's settings.json cannot be checked (${code}): no marker, skipped this start; the next start imports`, { skip: WIN_ONLY }, async () => {
        const w = makeWorld();
        const warned = [];
        const r1 = await importElectronStudio(opts(w, { statSync: statFailing(path.join(w.from, 'settings.json'), code), logger: { warn: (m) => warned.push(m) } }));
        assert.deepEqual(r1, { ran: false, state: null, imported: [], skipped: [], failed: [], notices: [], error: 'check_failed' });
        assert.equal(fs.existsSync(w.to), false, 'no marker, nothing in userData');
        assert.deepEqual(backups(w.backupRoot), []);
        assert.equal(warned.length, 1);
        assert.match(warned[0], new RegExp(`could not be checked \\(${code}\\); skipped this start`));
        assert.ok(!warned[0].includes(w.base), 'no path in the log line');
        obsSettingsWritten(w);   // engine-main's OBS step runs anyway
        const r2 = await importElectronStudio(opts(w));
        assert.equal(r2.ran, true);
        assert.equal(r2.state, 'done');
        assert.equal(JSON.parse(fs.readFileSync(path.join(w.to, 'settings.json'), 'utf8')).device.id, 'dev-123');
    });

    test(`the engine's own settings.json cannot be read (${code}): no marker, untouched; the next start imports`, { skip: WIN_ONLY }, async () => {
        const w = makeWorld();
        obsSettingsWritten(w);
        const settings = path.join(w.to, 'settings.json');
        const before = fs.readFileSync(settings);
        const warned = [];
        const r1 = await importElectronStudio(opts(w, { readFileSync: readFailing(settings, code), logger: { warn: (m) => warned.push(m) } }));
        assert.equal(r1.ran, false);
        assert.equal(r1.error, 'check_failed');
        assert.equal(fs.existsSync(path.join(w.to, MARKER)), false, 'no permanent existing-settings');
        assert.deepEqual(fs.readFileSync(settings), before);
        assert.equal(fs.existsSync(path.join(w.to, 'secrets.json')), false);
        assert.deepEqual(backups(w.backupRoot), []);
        assert.equal(warned.length, 1);
        assert.match(warned[0], new RegExp(`own settings could not be read \\(${code}\\); skipped this start`));
        assert.ok(!warned[0].includes(w.base), 'no path in the log line');
        const r2 = await importElectronStudio(opts(w));
        assert.equal(r2.ran, true);
        assert.equal(r2.state, 'done');
        assert.equal(JSON.parse(fs.readFileSync(settings, 'utf8')).device.id, 'dev-123');
    });
}

test('the engine\'s own settings.json read says ENOENT: it counts as missing and the import runs', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    obsSettingsWritten(w);
    const settings = path.join(w.to, 'settings.json');
    const r = await importElectronStudio(opts(w, { readFileSync: readFailing(settings, 'ENOENT') }));
    assert.equal(r.ran, true);
    assert.equal(r.state, 'done');
    assert.ok(r.imported.includes('settings.json'));
});

test('a real permission error on the engine\'s own settings.json (icacls deny read): no marker; the next start imports', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    obsSettingsWritten(w);
    const settings = path.join(w.to, 'settings.json');
    const undo = denyFor(settings, 'R');
    let r1;
    try { r1 = await importElectronStudio(opts(w)); } finally { undo(); }
    assert.equal(r1.error, 'check_failed');
    assert.equal(fs.existsSync(path.join(w.to, MARKER)), false);
    const r2 = await importElectronStudio(opts(w));
    assert.equal(r2.state, 'done');
    assert.equal(JSON.parse(fs.readFileSync(settings, 'utf8')).device.id, 'dev-123');
});

test('the engine\'s own settings.json that is read but cannot be parsed stays the user\'s own (none/existing-settings)', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    fs.mkdirSync(w.to, { recursive: true });
    fs.writeFileSync(path.join(w.to, 'settings.json'), '{ not json');
    const r = await importElectronStudio(opts(w));
    assert.equal(r.ran, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.to, MARKER), 'utf8')), { state: 'none', reason: 'existing-settings' });
    assert.equal(fs.readFileSync(path.join(w.to, 'settings.json'), 'utf8'), '{ not json');
});

test('on a retry, an unreadable settings.json (EBUSY) is retryable, never skipped for good; the next retry imports it', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    const r1 = await importElectronStudio(opts(w, { copyFile: failingCopy((_s, d) => d.startsWith(w.backupRoot) && d.endsWith('global.ini')) }));
    assert.equal(r1.state, 'pending');
    obsSettingsWritten(w);
    const settings = path.join(w.to, 'settings.json');
    // a stat error on Electron's settings.json with a marker: skipped, the marker untouched
    const markerBefore = fs.readFileSync(path.join(w.to, MARKER));
    const skipped = await importElectronStudio(opts(w, { statSync: statFailing(path.join(w.from, 'settings.json'), 'EBUSY') }));
    assert.equal(skipped.ran, false);
    assert.deepEqual(fs.readFileSync(path.join(w.to, MARKER)), markerBefore);
    const r2 = await importElectronStudio(opts(w, { readFileSync: readFailing(settings, 'EBUSY') }));
    assert.equal(r2.state, 'pending');
    assert.deepEqual(r2.failed, ['settings.json']);
    assert.ok(!r2.imported.includes('settings.json'));
    const r3 = await importElectronStudio(opts(w));
    assert.equal(r3.state, 'done');
    assert.ok(r3.imported.includes('settings.json'));
    assert.equal(JSON.parse(fs.readFileSync(settings, 'utf8')).device.id, 'dev-123');
});

// Fix round 4 addendum: Electron's settings.json that cannot be read in step 3 is retryable (any read error, ENOENT
// included: the folder went away mid-import); only unparseable JSON is the lasting notice.
for (const code of ['EPERM', 'EACCES', 'EBUSY', 'EIO', 'ENOENT']) {
    test(`Electron's settings.json cannot be read during the import (${code}): retryable, the marker stays pending; the retry imports it`, { skip: WIN_ONLY }, async () => {
        const w = makeWorld();
        const warned = [];
        const r1 = await importElectronStudio(opts(w, { readFileSync: readFailing(path.join(w.from, 'settings.json'), code), logger: { warn: (m) => warned.push(m) } }));
        assert.equal(r1.ran, true);
        assert.equal(r1.state, 'pending');
        assert.deepEqual(r1.failed, ['settings.json']);
        assert.deepEqual(r1.notices, ['Studio could not finish bringing over the CertiFried Studio you used before; it tries again at the next start']);
        assert.ok(!r1.imported.includes('settings.json'));
        assert.equal(fs.existsSync(path.join(w.to, 'settings.json')), false);
        const m = JSON.parse(fs.readFileSync(path.join(w.to, MARKER), 'utf8'));
        assert.equal(m.state, 'pending');
        assert.deepEqual(m.lasting, [], 'not a lasting notice');
        assert.ok(warned.some((l) => l.includes(`(${code})`) && !l.includes(w.base)), 'logged with the code, no path');
        assert.ok(r1.imported.some((x) => x.startsWith('secret ')) && r1.imported.includes('voice'), 'the rest is still imported');
        const r2 = await importElectronStudio(opts(w));
        assert.equal(r2.state, 'done');
        assert.ok(r2.imported.includes('settings.json'));
        assert.deepEqual(r2.notices, []);
        assert.equal(JSON.parse(fs.readFileSync(path.join(w.to, 'settings.json'), 'utf8')).device.id, 'dev-123');
    });
}

test('Electron\'s settings.json that is read but cannot be parsed during the import stays a lasting notice (not retried)', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    fs.writeFileSync(path.join(w.from, 'settings.json'), '{ not json');
    const r = await importElectronStudio(opts(w));
    assert.equal(r.state, 'done');
    assert.deepEqual(r.failed, []);
    assert.ok(r.skipped.includes('settings.json'));
    assert.deepEqual(r.notices, ['Studio could not read the settings of the CertiFried Studio you used before, so it starts with its own']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.to, MARKER), 'utf8')).lasting, r.notices);
});

// Fix round 5: a 'pending' marker is always consumed or explained; log lines name no paths.
const backupFails = (w) => failingCopy((_s, d) => d.startsWith(w.backupRoot) && d.endsWith('global.ini'));

for (const code of ['ENOENT', 'ENOTDIR']) {
    test(`a pending marker whose Electron settings.json is really gone (${code}): final failed/electron-gone, one lasting notice`, { skip: WIN_ONLY }, async () => {
        const w = makeWorld();
        const r1 = await importElectronStudio(opts(w, { copyFile: backupFails(w) }));
        assert.equal(r1.state, 'pending');
        const r2 = await importElectronStudio(opts(w, { now: () => new Date(NOW.getTime() + 60000), statSync: statFailing(path.join(w.from, 'settings.json'), code) }));
        const GONE = 'Your old CertiFried Studio settings are no longer there, so the import stopped.';
        assert.deepEqual(r2, { ran: false, state: 'failed', imported: [], skipped: [], failed: [], notices: [GONE] });
        const m = JSON.parse(fs.readFileSync(path.join(w.to, MARKER), 'utf8'));
        assert.equal(m.state, 'failed');
        assert.equal(m.reason, 'electron-gone');
        assert.equal(m.attempts, 1, 'no attempt used');
        assert.deepEqual(m.notices, [GONE], 'the retry notices are replaced');
        assert.deepEqual(m.lasting, [GONE]);
        assert.deepEqual(readImportNotices(w.to, { now: NOW.getTime() + 120000 }), [GONE]);
        assert.deepEqual(backups(w.backupRoot), []);
        // final: the folder back again changes nothing
        const r3 = await importElectronStudio(opts(w));
        assert.equal(r3.ran, false);
        assert.equal(r3.state, 'failed');
        assert.equal(fs.existsSync(path.join(w.to, 'settings.json')), false);
    });
}

test('a pending marker keeps its earlier lasting notices when Electron\'s settings.json is gone', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    fs.writeFileSync(path.join(w.from, 'secrets.json'), '{ not json either');
    const r1 = await importElectronStudio(opts(w, { copyFile: failingCopy((s) => s.endsWith('ggml-test.bin')) }));   // voice fails: pending
    assert.equal(r1.state, 'pending');
    const lastingBefore = JSON.parse(fs.readFileSync(path.join(w.to, MARKER), 'utf8')).lasting;
    assert.ok(lastingBefore.length > 0);
    fs.rmSync(path.join(w.from, 'settings.json'));   // really gone (ENOENT)
    const r2 = await importElectronStudio(opts(w));
    assert.equal(r2.state, 'failed');
    assert.deepEqual(r2.notices, [...lastingBefore, 'Your old CertiFried Studio settings are no longer there, so the import stopped.']);
    assert.ok(!r2.notices.some((n) => /tries again/.test(n)), 'no retry notice left');
});

for (const code of TRANSIENT) {
    test(`a pending marker whose Electron settings.json cannot be checked (${code}): logged, check_failed, no attempt used`, { skip: WIN_ONLY }, async () => {
        const w = makeWorld();
        const r1 = await importElectronStudio(opts(w, { copyFile: backupFails(w) }));
        assert.equal(r1.state, 'pending');
        const markerBefore = fs.readFileSync(path.join(w.to, MARKER));
        const warned = [];
        const r2 = await importElectronStudio(opts(w, { statSync: statFailing(path.join(w.from, 'settings.json'), code), logger: { warn: (m) => warned.push(m) } }));
        assert.deepEqual(r2, { ran: false, state: 'pending', imported: [], skipped: [], failed: [], notices: [], error: 'check_failed' });
        assert.deepEqual(fs.readFileSync(path.join(w.to, MARKER)), markerBefore, 'no attempt used, marker untouched');
        assert.equal(warned.length, 1);
        assert.match(warned[0], new RegExp(`could not be checked \\(${code}\\); skipped this start`));
        assert.ok(!warned[0].includes(w.base), 'no path in the log line');
        const r3 = await importElectronStudio(opts(w));
        assert.equal(r3.state, 'done');
        assert.equal(JSON.parse(fs.readFileSync(path.join(w.to, MARKER), 'utf8')).attempts, 2);
    });
}

test('log lines never carry a path: a backup that fails with an fs error logs its code and a fixed text', { skip: WIN_ONLY }, async () => {
    const w = makeWorld();
    const pathy = async (_s, d) => {
        if (d.startsWith(w.backupRoot) && d.endsWith('global.ini')) throw Object.assign(new Error(`EBUSY: resource busy or locked, copyfile '${d}'`), { code: 'EBUSY' });
        return fs.promises.copyFile(_s, d);
    };
    const warned = [];
    const r = await importElectronStudio(opts(w, { copyFile: pathy, logger: { warn: (m) => warned.push(m) } }));
    assert.deepEqual(r.failed, ['backup']);
    assert.deepEqual(warned, ['import: the settings backup failed (backup_failed, 1 file(s) not copied); the next start tries again']);
    // the backup folder cannot even be made (a file where backups\ goes): mkdir's message names the path; the log does not
    const w2 = makeWorld();
    fs.rmSync(w2.backupRoot, { recursive: true });
    fs.writeFileSync(w2.backupRoot, 'not a folder');
    const warned2 = [];
    const r2 = await importElectronStudio(opts(w2, { logger: { warn: (m) => warned2.push(m) } }));
    assert.deepEqual(r2.failed, ['backup']);
    assert.equal(warned2.length, 1);
    assert.match(warned2[0], /^import: the settings backup failed \(E[A-Z]+\); the next start tries again$/);
    for (const line of [...warned, ...warned2]) assert.ok(!line.includes(w.base) && !line.includes(w2.base) && !/[A-Za-z]:\\/.test(line), line);
});
