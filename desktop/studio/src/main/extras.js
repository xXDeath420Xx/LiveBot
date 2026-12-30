'use strict';
/*
 * Studio 0.2.15 (Wave 3): the wiring for MIDI, game controllers, mouse buttons, files, programs starting and stopping, and
 * the app integrations (VTube Studio, Voicemod, Wave Link, Lumia Stream, T.I.T.S., OBSBOT). Every part is off until the
 * streamer turns it on or adds a trigger, and every app is reached on 127.0.0.1 only.
 *
 *   createExtras({ config, logger, helperPath, uio, obs, runAction, onSeen, onChange, WebSocketImpl, dgram, spawnImpl })
 *     handlers()       router `extra`: midi.send, file.write, file.read_line, vts.*, voicemod.*, wavelink.*, lumia.*, tits.*, obsbot.*
 *     capabilities()   what the hello announces besides the old ones
 *     obsContext       { resolveFile, allowRaw, ownPages } for obs.media_file, obs.raw and obs.browser_url
 *     view()           what the window shows (no secrets: only whether each one is saved)
 *     ipc(handle, { pickFolder })   the window's calls
 *     start() / close()
 *   runAction(action, title)  runs a trigger's action exactly like a hotkey (main.js)
 *   onSeen({ source, ... })   the newest MIDI message or controller press, for the window's "last input" line
 */
const { createInputHelper } = require('./input-helper');
const { createMidi } = require('./midi');
const { createGamepad } = require('./gamepad');
const { createMouse } = require('./mouse');
const { validateFolder, resolveInFolder, createFiles, createFileWatch, MAX_FOLDERS } = require('./files');
const { createProcessWatch } = require('./processes');
const { validateTrigger, describeTrigger, createTriggerRunner, watchedNames, fileWatches, uses, MAX_TRIGGERS, triggerValues, audioInputs } = require('./triggers');
const { runObsAction } = require('./obs-actions');
const { createVtubeStudio } = require('./integrations/vtubestudio');
const { createVoicemod, VOICEMOD_SECRET } = require('./integrations/voicemod');
const { createWaveLink } = require('./integrations/wavelink');
const { createLumia, LUMIA_SECRET } = require('./integrations/lumia');
const { createTits } = require('./integrations/tits');
const { createObsbot } = require('./integrations/obsbot');

const APPS = Object.freeze(['vts', 'voicemod', 'wavelink', 'lumia', 'tits', 'obsbot']);
const APP_LABEL = Object.freeze({ vts: 'VTube Studio', voicemod: 'Voicemod', wavelink: 'Wave Link', lumia: 'Lumia Stream', tits: 'T.I.T.S.', obsbot: 'OBSBOT' });
const APP_SECRET = Object.freeze({ voicemod: VOICEMOD_SECRET, lumia: LUMIA_SECRET });
const DEFAULT_PORT = Object.freeze({ vts: 8001, lumia: 39231, tits: 42069, obsbot: 16284 });

function createExtras({ config, logger = null, helperPath = null, uio, obs, runAction = async () => {}, onSeen = () => {}, onChange = () => {}, WebSocketImpl, dgram, spawnImpl } = {}) {
    const s = () => config.get();
    const appSettings = (k) => () => (s().integrations || {})[k] || {};
    const helper = createInputHelper({ helperPath, logger, ...(spawnImpl ? { spawnImpl } : {}) });
    const runner = createTriggerRunner({
        getList: () => s().triggers || [],
        logger,
        // 0.2.18: what the trigger saw goes along as {args.*} only when the trigger's sendValues is ticked
        run: (t, ev) => runAction(t.action, `${t.label || describeTrigger(t)}${ev?.line ? `: ${String(ev.line).slice(0, 80)}` : ''}`, t.sendValues ? triggerValues(t.source, ev) : null),
    });
    const midi = createMidi({ helper, getSettings: () => s().midi, logger, onMessage: (m) => { onSeen({ source: 'midi', ...m }); runner.handle('midi', m); } });
    const gamepad = createGamepad({ helper, getSettings: () => s().gamepad, logger, onControl: (c) => { if (c.down) onSeen({ source: 'gamepad', ...c }); runner.handle('gamepad', c); } });
    const mouse = createMouse({ uio, getSettings: () => ({ enabled: !!s().mouse?.enabled && uses(s().triggers, 'mouse') }), logger, onClick: (c) => runner.handle('mouse', c) });
    const folders = () => (s().files?.folders || []).slice(0, MAX_FOLDERS);
    const files = createFiles({ getFolders: folders });
    const watch = createFileWatch({ getFolders: folders, getWatches: () => fileWatches(s().triggers), logger, onEvent: (e) => runner.handle('file', e) });
    const procs = createProcessWatch({ getNames: () => watchedNames(s().triggers), logger, onEvent: (e) => runner.handle('process', e) });
    const secrets = { getSecret: (n) => config.getSecret(n), setSecret: (n, v) => config.setSecret(n, v) };
    const apps = {
        vts: createVtubeStudio({ getSettings: appSettings('vts'), ...secrets, logger, WebSocketImpl }),
        voicemod: createVoicemod({ getSettings: appSettings('voicemod'), ...secrets, logger, WebSocketImpl }),
        wavelink: createWaveLink({ getSettings: appSettings('wavelink'), logger, WebSocketImpl }),
        lumia: createLumia({ getSettings: appSettings('lumia'), ...secrets, logger }),
        tits: createTits({ getSettings: appSettings('tits'), logger, WebSocketImpl }),
        obsbot: createObsbot({ getSettings: appSettings('obsbot'), logger, ...(dgram ? { dgram } : {}) }),
    };
    const seen = { midi: [], gamepad: [] };
    const listed = { midi: null, pads: [], apps: {} };

    const resolveFile = (folder, file) => resolveInFolder(folders(), folder, file);
    // 0.2.23: OBS audio levels for 'audio' triggers. OBS sends meters only while such a trigger is on (obs.setMeters).
    let lastLevels = [];
    obs?.on?.('meters', (levels) => {
        const at = Date.now();
        const watched = new Set(audioInputs(s().triggers));
        lastLevels = levels.filter((l) => watched.has(l.input));
        for (const l of lastLevels) runner.handle('audio', { ...l, at });
    });

    async function readLine(p = {}) {
        const r = await files.readLine(p);
        const source = String(p.textSource ?? '').trim();
        if (source) await runObsAction(obs, 'obs.text', { source, text: r.text });
        return { lines: r.lines, length: r.text.length, ...(source ? { textSource: source } : {}) };
    }

    function refreshWatchers() {
        watch.refresh();
        procs.refresh();
        mouse.configure();
        obs?.setMeters?.(audioInputs(s().triggers).length > 0);
    }

    const api = {
        handlers() {
            const out = {
                ...midi.handlers(),
                'file.write': (p) => files.write(p || {}),
                'file.read_line': (p) => readLine(p || {}),
            };
            for (const k of APPS) Object.assign(out, apps[k].handlers());
            return out;
        },
        capabilities: () => ['midi', 'files', ...APPS],
        obsContext: {
            resolveFile, allowRaw: () => !!s().obs?.allowRaw,
            // Where CertiFried's own overlays are: the server this app is connected to, and Studio's captions and chat pages (tools.js).
            ownPages: () => [s().server, `http://127.0.0.1:${Number(s().tools?.localPort) || 43392}`],
        },
        view() {
            const st = s();
            return {
                midi: { ...midi.status(), devices: listed.midi, recent: midi.recent().slice(-8) },
                gamepad: { ...gamepad.status(), pads: listed.pads, recent: gamepad.recent().slice(-8) },
                mouse: { enabled: !!st.mouse?.enabled, listening: mouse.status().enabled, error: mouse.status().error },
                helper: helper.status(),
                folders: folders(),
                triggers: (st.triggers || []).map((t) => ({ ...t, text: describeTrigger(t) })),
                apps: Object.fromEntries(APPS.map((k) => [k, { label: APP_LABEL[k], ...apps[k].status(), port: appSettings(k)().port || DEFAULT_PORT[k] || null,
                    device: k === 'obsbot' ? Number(appSettings(k)().device || 0) : undefined, lists: listed.apps[k] || null }])),
                allowRaw: !!st.obs?.allowRaw,
                audio: { meters: !!obs?.meters, levels: lastLevels.slice(0, 20) },
            };
        },
        ipc(handle, { pickFolder } = {}) {
            handle('midi:settings', async (p) => {
                const patch = {};
                if (p.enabled !== undefined) patch.enabled = !!p.enabled;
                if (Array.isArray(p.inputs)) patch.inputs = p.inputs.map((n) => String(n).slice(0, 64)).filter(Boolean).slice(0, 16);
                config.update({ midi: patch });
                await midi.configure();
                if (patch.enabled) { try { listed.midi = await midi.list(); } catch { /* shown as the helper's error */ } }
                onChange();
                return {};
            });
            handle('midi:list', async () => { listed.midi = await midi.list(); onChange(); return { devices: listed.midi }; });
            handle('gamepad:settings', async (p) => {
                config.update({ gamepad: { enabled: !!p.enabled } });
                await gamepad.configure();
                listed.pads = await gamepad.list().catch(() => []);
                onChange();
                return {};
            });
            handle('gamepad:list', async () => { listed.pads = await gamepad.list(); onChange(); return { pads: listed.pads }; });
            handle('mouse:settings', async (p) => { config.update({ mouse: { enabled: !!p.enabled } }); mouse.configure(); onChange(); return {}; });
            handle('files:pick', async () => ({ path: pickFolder ? await pickFolder() : null }));
            handle('files:save', async ({ folder }) => {
                const v = validateFolder(folder || {});
                if (!v.ok) throw new Error(v.error);
                const list = folders().filter((x) => x.id !== v.value.id);
                if (list.some((x) => x.name.toLowerCase() === v.value.name.toLowerCase())) throw new Error('Another folder already has that name.');
                if (list.length >= MAX_FOLDERS) throw new Error(`At most ${MAX_FOLDERS} folders.`);
                config.update({ files: { folders: [...list, v.value] } });
                refreshWatchers();
                onChange();
                return { folder: v.value };
            });
            handle('files:remove', async ({ id }) => { config.update({ files: { folders: folders().filter((x) => x.id !== String(id || '')) } }); refreshWatchers(); onChange(); return {}; });
            handle('triggers:save', async ({ triggers }) => {
                const list = [];
                for (const t of Array.isArray(triggers) ? triggers.slice(0, MAX_TRIGGERS) : []) {
                    const v = validateTrigger(t);
                    if (!v.ok) throw new Error(v.error);
                    list.push(v.value);
                }
                config.replace('triggers', list);
                refreshWatchers();
                onChange();
                return { triggers: list };
            });
            handle('triggers:run', async ({ id }) => {
                const t = (s().triggers || []).find((x) => x.id === id);
                if (!t) throw new Error('That trigger does not exist.');
                await runAction(t.action, `${t.label || describeTrigger(t)} (test)`);
                return {};
            });
            handle('apps:settings', async (p) => {
                const k = String(p.app || '');
                if (!APPS.includes(k)) throw new Error('Unknown app.');
                const patch = {};
                if (p.enabled !== undefined) patch.enabled = !!p.enabled;
                if (p.port !== undefined && p.port !== '' && DEFAULT_PORT[k]) {
                    const n = Number(p.port);
                    if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error('The port is a number from 1024 to 65535.');
                    patch.port = n;
                }
                if (k === 'obsbot' && p.device !== undefined) { const d = Number(p.device); if (Number.isInteger(d) && d >= 0 && d <= 3) patch.device = d; }
                config.update({ integrations: { [k]: patch } });
                await apps[k].configure();
                onChange();
                return {};
            });
            handle('apps:secret', async ({ app: k, value }) => {
                if (!APP_SECRET[k]) throw new Error('That app does not use a key.');
                const v = String(value ?? '').trim();
                if (v.length > 500 || /\s/.test(v)) throw new Error('That does not look like a key.');
                config.setSecret(APP_SECRET[k], v || null);
                apps[k].close?.();
                await apps[k].configure();
                onChange();
                return { saved: !!v };
            });
            handle('apps:check', async ({ app: k }) => {
                if (!APPS.includes(k)) throw new Error('Unknown app.');
                try { listed.apps[k] = await apps[k].check(); } finally { onChange(); }
                return { lists: listed.apps[k] };
            });
            handle('apps:forget', async ({ app: k }) => { if (k !== 'vts') throw new Error('Only VTube Studio keeps an approval.'); apps.vts.forget(); listed.apps.vts = null; onChange(); return {}; });
            handle('obs:raw', async ({ allow }) => { config.update({ obs: { allowRaw: !!allow } }); onChange(); return {}; });
        },
        async start() {
            await midi.configure().catch(() => {});
            await gamepad.configure().catch(() => {});
            // what is plugged in now, for the window (only when the streamer turned these on)
            if (s().midi?.enabled) listed.midi = await midi.list().catch(() => null);
            if (s().gamepad?.enabled) listed.pads = await gamepad.list().catch(() => []);
            refreshWatchers();
            onChange();
            for (const k of APPS) apps[k].configure().catch(() => {});
        },
        close() {
            watch.close();
            procs.close();
            mouse.close();
            for (const k of APPS) { try { apps[k].close(); } catch { /* ignore */ } }
            helper.close();
        },
        _parts: { helper, midi, gamepad, mouse, files, watch, procs, runner, apps, seen },
    };
    return api;
}

module.exports = { createExtras, APPS, APP_LABEL, DEFAULT_PORT };
