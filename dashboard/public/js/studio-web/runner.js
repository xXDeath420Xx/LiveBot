/*
 * Studio Web: the actions CertiFried sends to a Studio, carried out in the browser over obs-websocket. A port of the desktop
 * app's desktop/studio/src/main/obs-actions.js and obs-sources.js with the same parameters, results and reason codes, so the
 * server, the switchover and the run pages treat both the same. What a browser cannot do answers with a reason instead:
 *
 *   obs.screenshot     GetSourceScreenshot: the picture is shown on the page (onScreenshot) instead of saved to a file;
 *                      the result says { source, width, height, shown: true } (no file name, no picture to the server)
 *   obs.media_file     not_allowed (no folders on this PC)          obs.raw   raw_off (always off in Studio Web)
 *   obs.alert_audio, sound.*, studio.*, light.*, voicemeeter.*, voice.*, system.run, music.prepare: unsupported_action
 *                      (Studio Web does not announce their capabilities, so the server does not send them)
 *
 *   WEB_CAPABILITIES   announced in hello: obs, obsextra, obsread, web
 *   WEB_ACTIONS        the action types handled here
 *   createRunner({ obs, resolveOverlay, onScreenshot, now })
 *     .run(action, params) → { ok: true, result } | { ok: false, error: 'reason: detail' }   (never throws)
 *     .handles(action)
 *   cleanOverlays(list, { origin, siteHost })   the server's overlays.list → only CertiFried overlay addresses (as the app)
 *   planOverlay / addOverlay(obs, overlay)      the Overlays panel's "Add to OBS" (scene on air, like the app's Set up OBS)
 *
 * Tested in tests/studio-web-runner.test.js against a fake obs-websocket.
 */
export const WEB_CAPABILITIES = Object.freeze(['obs', 'obsextra', 'obsread', 'web']);
export const WEB_ACTIONS = Object.freeze([
    'obs.scene', 'obs.preview', 'obs.transition', 'obs.source', 'obs.mute', 'obs.volume', 'obs.filter', 'obs.stream', 'obs.record', 'obs.replay',
    'obs.virtualcam', 'obs.screenshot', 'obs.text', 'obs.browser_url', 'obs.browser_refresh', 'obs.hotkey', 'obs.media', 'obs.media_file',
    'obs.transform', 'obs.random_source', 'obs.color', 'obs.record_chapter', 'obs.raw', 'obs.read',
    'obs.output_status', 'obs.scene_items', 'obs.add_browser_source', 'obs.set_scene_items',
]);
export const OBS_READ = Object.freeze(['scene', 'preview_scene', 'streaming', 'recording', 'stream_time', 'record_time', 'source_visible', 'input_muted',
    'input_volume', 'text', 'filter_enabled', 'virtualcam', 'replay_buffer', 'studio_mode']);
/** Any kind of overlay: the key (sbo_…) says it is one. The Media Share page has a key of its own (sbs_…). */
export const OVERLAY_PATH = /^\/stream\/bot\/overlay\/(?:([a-z]{1,30})\/sbo_|(mediashare)\/sbs_)[A-Za-z0-9_-]{32}$/;
const kindOf = (pathname) => { const m = pathname.match(OVERLAY_PATH); return m ? m[1] || m[2] : null; };

const MEDIA_ACTION = { play: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY', pause: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PAUSE', stop: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_STOP',
    restart: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART', next: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_NEXT', previous: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PREVIOUS' };
const BOUNDS = ['OBS_BOUNDS_NONE', 'OBS_BOUNDS_STRETCH', 'OBS_BOUNDS_SCALE_INNER', 'OBS_BOUNDS_SCALE_OUTER', 'OBS_BOUNDS_SCALE_TO_WIDTH', 'OBS_BOUNDS_SCALE_TO_HEIGHT', 'OBS_BOUNDS_MAX_ONLY'];
const MONITOR = { none: 'OBS_MONITORING_TYPE_NONE', monitor: 'OBS_MONITORING_TYPE_MONITOR_ONLY', both: 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT' };
const LIMITS = Object.freeze({ placements: 20, changes: 200, scenes: 200, name: 120 });
const SHOT_MAX = 1280;

function fail(code, message) { const e = new Error(message || code); e.code = code; return e; }
const yesNo = (b) => (b ? 'yes' : 'no');
const timecode = (t) => String(t || '').replace(/\.\d+$/, '') || '0:00:00';

function name(v, field, { optional = false, max = 256 } = {}) {
    const s = v == null ? '' : String(v).trim();
    if (!s) { if (optional) return ''; throw fail('bad_params', `missing ${field}`); }
    if (s.length > max) throw fail('bad_params', `${field} is too long`);
    return s;
}
const str = (v, field, max = LIMITS.name) => {
    const s = v == null ? '' : String(v).trim();
    if (!s) throw fail('bad_params', `missing ${field}`);
    if (s.length > max || /[\u0000-\u001f]/.test(s)) throw fail('bad_params', `${field} is not a usable name`);
    return s;
};
const finite = (v, lo, hi, field) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < lo || n > hi) throw fail('bad_params', `${field} must be ${lo} to ${hi}`);
    return n;
};
function pick(v, allowed, dflt) { const s = String(v ?? '').toLowerCase(); return allowed.includes(s) ? s : dflt; }

/** Call OBS, turning its RequestStatus codes into the app's reasons. */
async function call(obs, type, data, notFound = 'not_found') {
    try { return (await obs.call(type, data)) || {}; } catch (e) {
        const code = Number(e?.code);
        if (code === 600) throw fail(notFound, e.message);
        if (code === 506) throw fail('studio_mode_off', 'Turn on Studio Mode in OBS first');
        if (e?.code === 'obs_not_connected') throw e;
        throw fail('obs_error', String(e?.message || 'OBS refused the request').slice(0, 200));
    }
}
function needObs(obs) { if (!obs || !obs.connected) throw fail('obs_not_connected', 'OBS is not connected'); }
async function currentScene(obs) { const r = await call(obs, 'GetCurrentProgramScene'); return r.sceneName || r.currentProgramSceneName; }

async function setOutput(obs, kind, wanted) {
    const spec = {
        stream: { status: 'GetStreamStatus', start: 'StartStream', stop: 'StopStream' },
        record: { status: 'GetRecordStatus', start: 'StartRecord', stop: 'StopRecord' },
        virtualcam: { status: 'GetVirtualCamStatus', start: 'StartVirtualCam', stop: 'StopVirtualCam' },
        replay: { status: 'GetReplayBufferStatus', start: 'StartReplayBuffer', stop: 'StopReplayBuffer' },
    }[kind];
    const st = await call(obs, spec.status);
    const active = !!st.outputActive;
    const target = wanted === 'toggle' ? !active : wanted === 'start';
    if (target === active) return { active, changed: false };
    await call(obs, target ? spec.start : spec.stop);
    return { active: target, changed: true };
}

// ── obs-sources.js (Studio 0.2.7 / 0.2.19) ──

export async function outputStatus(obs) {
    needObs(obs);
    const [st, rec, cur, sm] = await Promise.all([call(obs, 'GetStreamStatus'), call(obs, 'GetRecordStatus'), call(obs, 'GetCurrentProgramScene'), call(obs, 'GetStudioModeEnabled').catch(() => ({}))]);
    return { streaming: !!st.outputActive, recording: !!rec.outputActive, currentScene: cur.currentProgramSceneName || cur.sceneName || null, studioMode: !!sm.studioModeEnabled };
}
async function refuseWhenLive(obs) {
    const s = await outputStatus(obs);
    if (s.streaming || s.recording) throw fail('obs_live', `OBS is ${s.streaming ? 'streaming' : 'recording'}; nothing was changed`);
    return s;
}

export function cleanTransform(t = {}) {
    if (!t || typeof t !== 'object') throw fail('bad_params', 'transform must be an object');
    const out = {
        positionX: finite(t.positionX ?? 0, -100000, 100000, 'positionX'), positionY: finite(t.positionY ?? 0, -100000, 100000, 'positionY'),
        rotation: finite(t.rotation ?? 0, -360, 360, 'rotation'),
        scaleX: finite(t.scaleX ?? 1, -100, 100, 'scaleX'), scaleY: finite(t.scaleY ?? 1, -100, 100, 'scaleY'),
        alignment: Math.round(finite(t.alignment ?? 5, 0, 15, 'alignment')),
        cropLeft: Math.round(finite(t.cropLeft ?? 0, 0, 100000, 'cropLeft')), cropRight: Math.round(finite(t.cropRight ?? 0, 0, 100000, 'cropRight')),
        cropTop: Math.round(finite(t.cropTop ?? 0, 0, 100000, 'cropTop')), cropBottom: Math.round(finite(t.cropBottom ?? 0, 0, 100000, 'cropBottom')),
    };
    const bt = t.boundsType ?? 'OBS_BOUNDS_NONE';
    if (!BOUNDS.includes(bt)) throw fail('bad_params', 'unknown boundsType');
    out.boundsType = bt;
    if (bt !== 'OBS_BOUNDS_NONE') {
        out.boundsWidth = finite(t.boundsWidth, 1, 100000, 'boundsWidth');
        out.boundsHeight = finite(t.boundsHeight, 1, 100000, 'boundsHeight');
        out.boundsAlignment = Math.round(finite(t.boundsAlignment ?? 0, 0, 15, 'boundsAlignment'));
    }
    return out;
}

async function itemsOf(obs, scene) {
    const r = await call(obs, 'GetSceneItemList', { sceneName: scene }, 'scene_not_found');
    return (r.sceneItems || []).map((s) => ({ id: s.sceneItemId, source: s.sourceName, enabled: !!s.sceneItemEnabled, index: Number(s.sceneItemIndex ?? 0), kind: s.inputKind || null }));
}

export async function sceneItems(obs, params = {}) {
    needObs(obs);
    let scenes = Array.isArray(params.scenes) && params.scenes.length ? params.scenes.slice(0, LIMITS.scenes).map((s) => str(s, 'scene')) : null;
    if (!scenes) scenes = ((await call(obs, 'GetSceneList')).scenes || []).map((s) => s.sceneName).reverse().slice(0, LIMITS.scenes);
    const out = {};
    const cache = new Map();
    for (const scene of scenes) {
        let list;
        try { list = await itemsOf(obs, scene); } catch (e) { if (e.code === 'scene_not_found') { out[scene] = null; continue; } throw e; }
        for (const it of list) {
            if (!/^browser_source/.test(String(it.kind || '')) || !/^CertiFried /.test(it.source)) continue;
            if (!cache.has(it.source)) {
                const s = await call(obs, 'GetInputSettings', { inputName: it.source }).catch(() => ({}));
                const set = s.inputSettings || {};
                cache.set(it.source, Number.isInteger(set.certifried_overlay) ? { overlayId: set.certifried_overlay, replaces: typeof set.certifried_replaces === 'string' ? set.certifried_replaces.slice(0, LIMITS.name) : null } : null);
            }
            const cf = cache.get(it.source);
            if (cf) it.certifried = cf;
        }
        out[scene] = list;
    }
    return { scenes: out };
}

export async function addBrowserSource(obs, params = {}, { resolveOverlay } = {}) {
    needObs(obs);
    const nm = str(params.name, 'name');
    if (!/^CertiFried /.test(nm)) throw fail('bad_params', 'the source name must start with "CertiFried "');
    const overlayId = Number(params.overlayId);
    if (!Number.isInteger(overlayId) || overlayId <= 0) throw fail('bad_params', 'overlayId is missing');
    const width = Math.round(finite(params.width ?? 1920, 16, 7680, 'width'));
    const height = Math.round(finite(params.height ?? 1080, 16, 4320, 'height'));
    const replaces = params.replaces == null || params.replaces === '' ? null : str(params.replaces, 'replaces');
    const placements = Array.isArray(params.placements) ? params.placements : [];
    if (!placements.length || placements.length > LIMITS.placements) throw fail('bad_params', `1 to ${LIMITS.placements} placements`);
    const plan = placements.map((p) => ({ scene: str(p?.scene, 'scene'), nextTo: p?.nextTo ? str(p.nextTo, 'nextTo') : null, transform: cleanTransform(p?.transform || {}) }));
    const monitor = MONITOR[params.monitor] || null;
    const createScene = params.createScene === true;
    if (createScene && plan.some((p) => !/^CertiFried /.test(p.scene))) throw fail('bad_params', 'only a scene whose name starts with "CertiFried " can be created');
    // The address always comes from the server's own overlay list, never from the action.
    const ov = typeof resolveOverlay === 'function' ? await resolveOverlay(overlayId) : null;
    if (!ov?.url) throw fail('overlay_not_found', 'that overlay is not in your CertiFried overlays list');

    const before = await refuseWhenLive(obs);
    const scenesCreated = [];
    if (createScene) {
        const have = new Set(((await call(obs, 'GetSceneList')).scenes || []).map((s) => s.sceneName));
        for (const sc of [...new Set(plan.map((p) => p.scene))]) {
            if (have.has(sc)) continue;
            await call(obs, 'CreateScene', { sceneName: sc });
            scenesCreated.push(sc);
        }
    }
    const inputs = ((await call(obs, 'GetInputList')).inputs || []);
    const existing = inputs.find((i) => i.inputName === nm);
    let created = false;
    if (existing) {
        const s = await call(obs, 'GetInputSettings', { inputName: nm });
        if (!/^browser_source/.test(String(s.inputKind || existing.inputKind || '')) || s.inputSettings?.certifried_overlay !== overlayId) {
            throw fail('name_taken', `a source called ${nm} already exists and is not this CertiFried overlay; nothing was changed`);
        }
    }
    const settings = { url: ov.url, width, height, reroute_audio: true, shutdown: !!params.shutdown, restart_when_active: !!params.restartWhenActive,
        certifried_overlay: overlayId, ...(replaces ? { certifried_replaces: replaces } : {}) };
    const result = { name: nm, created: false, placements: [], scenesCreated };
    for (const p of plan) {
        const items = await itemsOf(obs, p.scene);
        let mine = items.find((i) => i.source === nm);
        let added = false;
        if (!mine) {
            if (!existing && !created) {
                const r = await call(obs, 'CreateInput', { sceneName: p.scene, inputName: nm, inputKind: 'browser_source', inputSettings: settings, sceneItemEnabled: false }, 'scene_not_found');
                created = true;
                mine = { id: r.sceneItemId };
            } else {
                const r = await call(obs, 'CreateSceneItem', { sceneName: p.scene, sourceName: nm, sceneItemEnabled: false }, 'scene_not_found');
                mine = { id: r.sceneItemId };
            }
            added = true;
        }
        await call(obs, 'SetSceneItemTransform', { sceneName: p.scene, sceneItemId: mine.id, sceneItemTransform: p.transform });
        let index = null;
        if (p.nextTo) {
            const now = await itemsOf(obs, p.scene);
            const ref = now.find((i) => i.source === p.nextTo);
            const me = now.find((i) => i.id === mine.id);
            if (ref && me) {
                index = me.index > ref.index ? ref.index + 1 : ref.index;
                if (index !== me.index) await call(obs, 'SetSceneItemIndex', { sceneName: p.scene, sceneItemId: mine.id, sceneItemIndex: index });
            }
        }
        result.placements.push({ scene: p.scene, sceneItemId: mine.id, added, index, nextTo: p.nextTo });
    }
    if (existing) await call(obs, 'SetInputSettings', { inputName: nm, inputSettings: settings, overlay: true });
    if (monitor) await call(obs, 'SetInputAudioMonitorType', { inputName: nm, monitorType: monitor }).catch(() => {});
    result.created = created;
    const after = await call(obs, 'GetCurrentProgramScene');
    result.sceneOnAirUnchanged = (after.currentProgramSceneName || after.sceneName) === before.currentScene;
    return result;
}

export async function setSceneItems(obs, params = {}) {
    needObs(obs);
    const changes = Array.isArray(params.changes) ? params.changes : [];
    if (!changes.length || changes.length > LIMITS.changes) throw fail('bad_params', `1 to ${LIMITS.changes} changes`);
    const plan = changes.map((c) => ({ scene: str(c?.scene, 'scene'), source: str(c?.source, 'source'), enabled: c?.enabled === true }));
    if (params.idleOnly) await refuseWhenLive(obs);
    const lists = new Map();
    const out = [];
    for (const c of plan) {
        if (!lists.has(c.scene)) lists.set(c.scene, await itemsOf(obs, c.scene).catch((e) => (e.code === 'scene_not_found' ? null : Promise.reject(e))));
        const items = lists.get(c.scene);
        if (!items) { out.push({ ...c, ok: false, error: 'scene_not_found' }); continue; }
        const it = items.find((i) => i.source === c.source);
        if (!it) { out.push({ ...c, ok: false, error: 'source_not_found' }); continue; }
        if (it.enabled !== c.enabled) await call(obs, 'SetSceneItemEnabled', { sceneName: c.scene, sceneItemId: it.id, sceneItemEnabled: c.enabled });
        out.push({ ...c, ok: true, previous: it.enabled, changed: it.enabled !== c.enabled });
        it.enabled = c.enabled;
    }
    return { changes: out };
}

// ── obs-actions.js ──

async function runObsAction(obs, type, p = {}, ctx = {}) {
    needObs(obs);
    switch (type) {
        case 'obs.scene': { const scene = name(p.scene, 'scene'); await call(obs, 'SetCurrentProgramScene', { sceneName: scene }, 'scene_not_found'); return { scene }; }
        case 'obs.preview': {
            const scene = name(p.scene, 'scene');
            if (!(await call(obs, 'GetStudioModeEnabled')).studioModeEnabled) throw fail('studio_mode_off', 'Turn on Studio Mode in OBS first');
            await call(obs, 'SetCurrentPreviewScene', { sceneName: scene }, 'scene_not_found');
            return { preview: scene };
        }
        case 'obs.transition': {
            if (!(await call(obs, 'GetStudioModeEnabled')).studioModeEnabled) throw fail('studio_mode_off', 'Turn on Studio Mode in OBS first');
            const transition = name(p.transition, 'transition', { optional: true });
            const duration = p.durationMs === '' || p.durationMs == null ? null : Number(p.durationMs);
            if (duration != null && (!Number.isFinite(duration) || duration < 50 || duration > 20000)) throw fail('bad_params', 'durationMs must be 50 to 20000');
            let restore = null;
            if (transition || duration != null) {
                const cur = await call(obs, 'GetCurrentSceneTransition');
                restore = { name: cur.transitionName, duration: cur.transitionDuration };
                if (transition) await call(obs, 'SetCurrentSceneTransition', { transitionName: transition }, 'transition_not_found');
                if (duration != null) await call(obs, 'SetCurrentSceneTransitionDuration', { transitionDuration: duration }).catch(() => {});
            }
            await call(obs, 'TriggerStudioModeTransition');
            if (restore) {
                (ctx.setTimer || setTimeout)(async () => {
                    try {
                        if (transition && restore.name) await obs.call('SetCurrentSceneTransition', { transitionName: restore.name });
                        if (duration != null && restore.duration) await obs.call('SetCurrentSceneTransitionDuration', { transitionDuration: restore.duration });
                    } catch { /* OBS went away */ }
                }, (duration ?? restore.duration ?? 300) + 500);
            }
            return { transitioned: true, transition: transition || null };
        }
        case 'obs.source': {
            const source = name(p.source, 'source');
            const scene = name(p.scene, 'scene', { optional: true }) || await currentScene(obs);
            const mode = pick(p.visible, ['show', 'hide', 'toggle'], 'toggle');
            const { sceneItemId } = await call(obs, 'GetSceneItemId', { sceneName: scene, sourceName: source }, 'source_not_found');
            let enabled = mode === 'show';
            if (mode === 'toggle') enabled = !(await call(obs, 'GetSceneItemEnabled', { sceneName: scene, sceneItemId }, 'source_not_found')).sceneItemEnabled;
            await call(obs, 'SetSceneItemEnabled', { sceneName: scene, sceneItemId, sceneItemEnabled: enabled }, 'source_not_found');
            return { scene, source, visible: enabled };
        }
        case 'obs.mute': {
            const input = name(p.input, 'input');
            const mode = pick(p.state, ['mute', 'unmute', 'toggle'], 'toggle');
            if (mode === 'toggle') { const r = await call(obs, 'ToggleInputMute', { inputName: input }, 'input_not_found'); return { input, muted: !!r.inputMuted }; }
            await call(obs, 'SetInputMute', { inputName: input, inputMuted: mode === 'mute' }, 'input_not_found');
            return { input, muted: mode === 'mute' };
        }
        case 'obs.volume': {
            const input = name(p.input, 'input');
            const v = Number(p.volume);
            if (!Number.isFinite(v) || v < 0 || v > 100) throw fail('bad_params', 'volume must be 0 to 100');
            await call(obs, 'SetInputVolume', { inputName: input, inputVolumeMul: Math.round(v) / 100 }, 'input_not_found');
            return { input, volume: Math.round(v) };
        }
        case 'obs.filter': {
            const source = name(p.source, 'source');
            const filter = name(p.filter, 'filter');
            const mode = pick(p.state, ['enable', 'disable', 'toggle'], 'toggle');
            let enabled = mode === 'enable';
            if (mode === 'toggle') enabled = !(await call(obs, 'GetSourceFilter', { sourceName: source, filterName: filter }, 'filter_not_found')).filterEnabled;
            await call(obs, 'SetSourceFilterEnabled', { sourceName: source, filterName: filter, filterEnabled: enabled }, 'filter_not_found');
            return { source, filter, enabled };
        }
        case 'obs.stream': { const r = await setOutput(obs, 'stream', pick(p.state, ['start', 'stop', 'toggle'], 'toggle')); return { streaming: r.active, changed: r.changed }; }
        case 'obs.record': {
            const mode = pick(p.state, ['start', 'stop', 'toggle', 'pause', 'resume', 'toggle_pause'], 'toggle');
            if (['start', 'stop', 'toggle'].includes(mode)) { const r = await setOutput(obs, 'record', mode); return { recording: r.active, changed: r.changed }; }
            const st = await call(obs, 'GetRecordStatus');
            if (!st.outputActive) throw fail('not_recording', 'OBS is not recording');
            const pause = mode === 'toggle_pause' ? !st.outputPaused : mode === 'pause';
            if (pause === !!st.outputPaused) return { recording: true, paused: pause, changed: false };
            await call(obs, pause ? 'PauseRecord' : 'ResumeRecord');
            return { recording: true, paused: pause, changed: true };
        }
        case 'obs.replay': {
            const mode = pick(p.state, ['save', 'start', 'stop'], 'save');
            if (mode === 'save') {
                if (!(await call(obs, 'GetReplayBufferStatus')).outputActive) throw fail('replay_buffer_off', 'Start the replay buffer in OBS first');
                await call(obs, 'SaveReplayBuffer');
                return { saved: true };
            }
            const r = await setOutput(obs, 'replay', mode);
            return { replayBuffer: r.active, changed: r.changed };
        }
        case 'obs.virtualcam': { const r = await setOutput(obs, 'virtualcam', pick(p.state, ['start', 'stop', 'toggle'], 'toggle')); return { virtualCam: r.active, changed: r.changed }; }
        case 'obs.screenshot': {
            // A browser cannot write into a folder: OBS returns the picture, the page shows it with a Save button.
            const source = name(p.source, 'source', { optional: true }) || await currentScene(obs);
            const r = await call(obs, 'GetSourceScreenshot', { sourceName: source, imageFormat: 'png', imageWidth: SHOT_MAX, imageCompressionQuality: -1 }, 'source_not_found');
            const data = String(r.imageData || '');
            if (!/^data:image\/png;base64,/.test(data)) throw fail('obs_error', 'OBS did not return a picture');
            let size = null;
            try { size = await ctx.onScreenshot?.({ source, dataUrl: data, at: (ctx.now || Date.now)() }); } catch { /* the page could not show it */ }
            return { source, shown: true, width: size?.width ?? null, height: size?.height ?? null };
        }
        case 'obs.text': {
            const source = name(p.source, 'source');
            const text = String(p.text ?? '').slice(0, 4000);
            const cur = await call(obs, 'GetInputSettings', { inputName: source }, 'source_not_found');
            if (!/^text_/.test(String(cur.inputKind || ''))) throw fail('not_a_text_source', `${source} is not a text source`);
            await call(obs, 'SetInputSettings', { inputName: source, inputSettings: { text }, overlay: true }, 'source_not_found');
            return { source, length: text.length };
        }
        case 'obs.browser_url': {
            const source = name(p.source, 'source');
            const url = name(p.url, 'url', { max: 2000 });
            let u;
            try { u = new URL(url); } catch { throw fail('bad_params', 'url is not a valid address'); }
            if (!['http:', 'https:'].includes(u.protocol)) throw fail('bad_params', 'url must start with http:// or https://');
            const cur = await call(obs, 'GetInputSettings', { inputName: source }, 'source_not_found');
            if (cur.inputKind !== 'browser_source') throw fail('not_a_browser_source', `${source} is not a browser source`);
            await call(obs, 'SetInputSettings', { inputName: source, inputSettings: { url: u.href }, overlay: true }, 'source_not_found');
            return { source, url: u.href };
        }
        case 'obs.browser_refresh': {
            const source = name(p.source, 'source');
            const cur = await call(obs, 'GetInputSettings', { inputName: source }, 'source_not_found');
            if (cur.inputKind !== 'browser_source') throw fail('not_a_browser_source', `${source} is not a browser source`);
            await call(obs, 'PressInputPropertiesButton', { inputName: source, propertyName: 'refreshnocache' }, 'source_not_found');
            return { source, refreshed: true };
        }
        case 'obs.hotkey': { const hotkey = name(p.name ?? p.hotkey, 'name'); await call(obs, 'TriggerHotkeyByName', { hotkeyName: hotkey }, 'hotkey_not_found'); return { hotkey }; }
        case 'obs.media': {
            const source = name(p.source, 'source');
            let state = pick(p.state, ['play', 'pause', 'toggle', 'restart', 'stop', 'next', 'previous'], 'toggle');
            if (state === 'toggle') state = (await call(obs, 'GetMediaInputStatus', { inputName: source }, 'source_not_found')).mediaState === 'OBS_MEDIA_STATE_PLAYING' ? 'pause' : 'play';
            await call(obs, 'TriggerMediaInputAction', { inputName: source, mediaAction: MEDIA_ACTION[state] }, 'source_not_found');
            return { source, media: state };
        }
        case 'obs.media_file': throw fail('not_allowed', 'Studio Web cannot reach folders on your PC; use the desktop app for files');
        case 'obs.transform': {
            const source = name(p.source, 'source');
            const scene = name(p.scene, 'scene', { optional: true }) || await currentScene(obs);
            const { sceneItemId } = await call(obs, 'GetSceneItemId', { sceneName: scene, sourceName: source }, 'source_not_found');
            const cur = (await call(obs, 'GetSceneItemTransform', { sceneName: scene, sceneItemId }, 'source_not_found')).sceneItemTransform || {};
            const num = (v, lo, hi, field) => {
                if (v === '' || v == null) return undefined;
                const n = Number(v);
                if (!Number.isFinite(n) || n < lo || n > hi) throw fail('bad_params', `${field} must be ${lo} to ${hi}`);
                return n;
            };
            const t = {};
            const x = num(p.x, -100000, 100000, 'x'); if (x !== undefined) t.positionX = x;
            const y = num(p.y, -100000, 100000, 'y'); if (y !== undefined) t.positionY = y;
            const r = num(p.rotation, -360, 360, 'rotation'); if (r !== undefined) t.rotation = ((r % 360) + 360) % 360;
            const sx = num(p.scaleX, 0.01, 100, 'scaleX'); if (sx !== undefined) t.scaleX = sx * Math.sign(cur.scaleX || 1);
            const sy = num(p.scaleY, 0.01, 100, 'scaleY'); if (sy !== undefined) t.scaleY = sy * Math.sign(cur.scaleY || 1);
            const flip = pick(p.flip, ['', 'horizontal', 'vertical', 'both'], '');
            if (flip === 'horizontal' || flip === 'both') t.scaleX = -(t.scaleX ?? cur.scaleX ?? 1);
            if (flip === 'vertical' || flip === 'both') t.scaleY = -(t.scaleY ?? cur.scaleY ?? 1);
            if (!Object.keys(t).length) throw fail('bad_params', 'set a position, rotation, size or flip');
            await call(obs, 'SetSceneItemTransform', { sceneName: scene, sceneItemId, sceneItemTransform: t }, 'source_not_found');
            return { scene, source, ...t };
        }
        case 'obs.random_source': {
            const scene = name(p.scene, 'scene', { optional: true }) || await currentScene(obs);
            const items = (await call(obs, 'GetSceneItemList', { sceneName: scene }, 'scene_not_found')).sceneItems || [];
            const want = String(p.sources ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
            const pool = want.length ? items.filter((i) => want.includes(String(i.sourceName).toLowerCase())) : items;
            if (!pool.length) throw fail('source_not_found', 'none of those sources are in the scene');
            const chosen = pool[Math.floor((ctx.random || Math.random)() * pool.length)];
            for (const it of pool) {
                const on = it.sceneItemId === chosen.sceneItemId;
                if (!!it.sceneItemEnabled !== on) await call(obs, 'SetSceneItemEnabled', { sceneName: scene, sceneItemId: it.sceneItemId, sceneItemEnabled: on }, 'source_not_found');
            }
            return { scene, shown: chosen.sourceName, from: pool.length };
        }
        case 'obs.color': {
            const source = name(p.source, 'source');
            const m = String(p.color ?? '').trim().match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
            if (!m) throw fail('bad_params', 'color must be #rrggbb');
            const cur = await call(obs, 'GetInputSettings', { inputName: source }, 'source_not_found');
            if (!/^color_source/.test(String(cur.inputKind || ''))) throw fail('not_a_color_source', `${source} is not a Colour Source`);
            const color = ((0xff << 24) | (parseInt(m[3], 16) << 16) | (parseInt(m[2], 16) << 8) | parseInt(m[1], 16)) >>> 0;
            await call(obs, 'SetInputSettings', { inputName: source, inputSettings: { color }, overlay: true }, 'source_not_found');
            return { source, color: `#${m[1]}${m[2]}${m[3]}`.toLowerCase() };
        }
        case 'obs.record_chapter': {
            if (!(await call(obs, 'GetRecordStatus')).outputActive) throw fail('not_recording', 'OBS is not recording');
            const chapter = String(p.name ?? '').trim().slice(0, 100);
            await call(obs, 'CreateRecordChapter', chapter ? { chapterName: chapter } : {});
            return { chapter: chapter || null };
        }
        case 'obs.raw': throw fail('raw_off', 'Raw OBS requests are always off in Studio Web');
        case 'obs.read': {
            const what = pick(p.what, OBS_READ, null);
            if (!what) throw fail('bad_params', 'unknown value to read');
            switch (what) {
                case 'scene': return { value: await currentScene(obs) };
                case 'preview_scene': { const r = await call(obs, 'GetCurrentPreviewScene'); return { value: r.sceneName || r.currentPreviewSceneName || '' }; }
                case 'studio_mode': return { value: yesNo((await call(obs, 'GetStudioModeEnabled')).studioModeEnabled) };
                case 'streaming': return { value: yesNo((await call(obs, 'GetStreamStatus')).outputActive) };
                case 'stream_time': return { value: timecode((await call(obs, 'GetStreamStatus')).outputTimecode) };
                case 'recording': { const r = await call(obs, 'GetRecordStatus'); return { value: r.outputActive ? (r.outputPaused ? 'paused' : 'yes') : 'no' }; }
                case 'record_time': return { value: timecode((await call(obs, 'GetRecordStatus')).outputTimecode) };
                case 'virtualcam': return { value: yesNo((await call(obs, 'GetVirtualCamStatus')).outputActive) };
                case 'replay_buffer': return { value: yesNo((await call(obs, 'GetReplayBufferStatus')).outputActive) };
                case 'source_visible': {
                    const source = name(p.source, 'source');
                    const scene = name(p.scene, 'scene', { optional: true }) || await currentScene(obs);
                    const { sceneItemId } = await call(obs, 'GetSceneItemId', { sceneName: scene, sourceName: source }, 'source_not_found');
                    return { value: yesNo((await call(obs, 'GetSceneItemEnabled', { sceneName: scene, sceneItemId }, 'source_not_found')).sceneItemEnabled) };
                }
                case 'input_muted': return { value: yesNo((await call(obs, 'GetInputMute', { inputName: name(p.input, 'input') }, 'input_not_found')).inputMuted) };
                case 'input_volume': {
                    const r = await call(obs, 'GetInputVolume', { inputName: name(p.input, 'input') }, 'input_not_found');
                    return { value: String(Math.round(Math.max(0, Math.min(1, Number(r.inputVolumeMul) || 0)) * 100)) };
                }
                case 'text': {
                    const input = name(p.input, 'input');
                    const cur = await call(obs, 'GetInputSettings', { inputName: input }, 'source_not_found');
                    if (!/^text_/.test(String(cur.inputKind || ''))) throw fail('not_a_text_source', `${input} is not a text source`);
                    return { value: String(cur.inputSettings?.text ?? '').slice(0, 1000) };
                }
                case 'filter_enabled': {
                    const r = await call(obs, 'GetSourceFilter', { sourceName: name(p.source, 'source'), filterName: name(p.filter, 'filter') }, 'filter_not_found');
                    return { value: yesNo(r.filterEnabled) };
                }
                default: throw fail('bad_params', 'unknown value to read');
            }
        }
        default: throw fail('unknown_action', `unknown action ${String(type).slice(0, 40)}`);
    }
}

export function createRunner({ obs, resolveOverlay = null, onScreenshot = null, now = () => Date.now(), setTimer = setTimeout } = {}) {
    const handlers = new Map();
    for (const t of WEB_ACTIONS) handlers.set(t, (p) => runObsAction(obs, t, p, { onScreenshot, now, setTimer }));
    handlers.set('obs.output_status', () => outputStatus(obs));
    handlers.set('obs.scene_items', (p) => sceneItems(obs, p));
    handlers.set('obs.add_browser_source', (p) => addBrowserSource(obs, p, { resolveOverlay }));
    handlers.set('obs.set_scene_items', (p) => setSceneItems(obs, p));
    return {
        handles: (t) => handlers.has(t),
        async run(action, params = {}) {
            const fn = handlers.get(action);
            if (!fn) return { ok: false, error: 'unsupported_action: Studio Web cannot do this; the desktop app can' };
            try {
                return { ok: true, result: (await fn(params && typeof params === 'object' ? params : {})) || {} };
            } catch (e) {
                const error = String(e?.code || 'failed');
                const detail = e?.message && e.message !== error ? `: ${String(e.message).slice(0, 180)}` : '';
                return { ok: false, error: `${error}${detail}`.slice(0, 250) };
            }
        },
    };
}

// ── the Overlays panel (obs-overlays.js) ──

export function cleanOverlays(list, { origin = null, siteHost = 'certifriedmultitool.com' } = {}) {
    const out = [];
    for (const o of Array.isArray(list) ? list : []) {
        let u;
        try { u = new URL(String(o?.url || '')); } catch { continue; }
        const ours = (origin && u.origin === origin) || (u.protocol === 'https:' && u.hostname === siteHost);
        const type = kindOf(u.pathname);
        if (!ours || !type || u.search || u.hash) continue;
        out.push({
            id: Number(o.id) || 0, type, label: String(o.label || type).slice(0, 40), name: String(o.name || '').replace(/[\u0000-\u001f]/g, ' ').slice(0, 80),
            baseName: /^CertiFried [A-Za-z ]{1,30}$/.test(String(o.sourceName || '')) ? String(o.sourceName) : 'CertiFried Overlay',
            url: u.href, audio: !!o.audio, width: 1920, height: 1080,
            notes: (Array.isArray(o.notes) ? o.notes : []).slice(0, 5).map((n) => String(n).slice(0, 300)),   // what to know before adding it
        });
    }
    const count = {};
    for (const o of out) count[o.baseName] = (count[o.baseName] || 0) + 1;
    for (const o of out) o.sourceName = count[o.baseName] > 1 && o.name ? `${o.baseName} - ${o.name}`.slice(0, 120) : o.baseName;
    return out;
}

export async function browserInputs(obs) {
    const list = ((await obs.call('GetInputList')).inputs || []).filter((i) => /^browser_source/.test(i.inputKind || i.unversionedInputKind || ''));
    const out = [];
    for (const i of list.slice(0, 100)) {
        try { out.push({ inputName: i.inputName, url: String((await obs.call('GetInputSettings', { inputName: i.inputName })).inputSettings?.url || '') }); } catch { /* gone */ }
    }
    return out;
}

export function planOverlay(snapshot, overlay, inputs = []) {
    const scene = snapshot?.currentScene || null;
    const inScene = new Set((snapshot?.sources?.[scene]) || []);
    const sameUrl = inputs.find((i) => i.url === overlay.url);
    const sameName = inputs.find((i) => i.inputName === overlay.sourceName);
    if (!scene) return { action: 'none', scene: null, sourceName: overlay.sourceName, text: 'Connect OBS first.' };
    if (sameUrl) {
        return inScene.has(sameUrl.inputName)
            ? { action: 'there', scene, sourceName: sameUrl.inputName, text: `Already in ${scene} as ${sameUrl.inputName}.` }
            : { action: 'scene', scene, sourceName: sameUrl.inputName, text: `Puts your existing ${sameUrl.inputName} source into ${scene}.` };
    }
    if (sameName) {
        let u = null;
        try { u = new URL(sameName.url); } catch { /* not a URL */ }
        if (u && kindOf(u.pathname) === overlay.type) return { action: 'update', scene, sourceName: sameName.inputName, text: `Gives your ${sameName.inputName} source this overlay's new address${inScene.has(sameName.inputName) ? '' : ` and puts it into ${scene}`}.` };
        let n = 2;
        while (inputs.some((i) => i.inputName === `${overlay.sourceName} ${n}`)) n++;
        return { action: 'add', scene, sourceName: `${overlay.sourceName} ${n}`, text: `Adds "${overlay.sourceName} ${n}" (1920 x 1080) to ${scene}.` };
    }
    return { action: 'add', scene, sourceName: overlay.sourceName, text: `Adds "${overlay.sourceName}" (1920 x 1080) to ${scene}.` };
}

/** "Add to OBS": into the scene on air, like the app's Set up OBS. Refused while OBS streams or records (nothing changes on air). */
export async function addOverlay(obs, overlay) {
    needObs(obs);
    await refuseWhenLive(obs);
    const current = await obs.call('GetCurrentProgramScene');
    const scene = current.currentProgramSceneName || current.sceneName;
    const items = ((await obs.call('GetSceneItemList', { sceneName: scene })).sceneItems || []).map((s) => s.sourceName);
    const inputs = await browserInputs(obs);
    const plan = planOverlay({ currentScene: scene, sources: { [scene]: items } }, overlay, inputs);
    const result = { scene, sourceName: plan.sourceName, action: plan.action };
    if (plan.action === 'there') return result;
    if (plan.action === 'update') {
        await obs.call('SetInputSettings', { inputName: plan.sourceName, inputSettings: { url: overlay.url, width: 1920, height: 1080, reroute_audio: true }, overlay: true });
        if (!items.includes(plan.sourceName)) await obs.call('CreateSceneItem', { sceneName: scene, sourceName: plan.sourceName, sceneItemEnabled: true });
        return result;
    }
    if (plan.action === 'scene') { await obs.call('CreateSceneItem', { sceneName: scene, sourceName: plan.sourceName, sceneItemEnabled: true }); return result; }
    await obs.call('CreateInput', { sceneName: scene, inputName: plan.sourceName, inputKind: 'browser_source', sceneItemEnabled: true,
        inputSettings: { url: overlay.url, width: 1920, height: 1080, reroute_audio: true, shutdown: false, restart_when_active: false } });
    if (overlay.audio) await obs.call('SetInputAudioMonitorType', { inputName: plan.sourceName, monitorType: MONITOR.both }).catch(() => {});
    return result;
}

/** OBS's scene list etc. for the server's state report (the same shape and caps as the desktop app's snapshot). */
export async function obsSnapshot(obs) {
    if (!obs?.connected) return { connected: false, version: null, studioMode: false, currentScene: null, scenes: [], sources: {}, inputs: [], filters: {} };
    const clip = (s) => String(s ?? '').slice(0, 200);
    const [scenes, inputs, studio] = await Promise.all([obs.call('GetSceneList'), obs.call('GetInputList'), obs.call('GetStudioModeEnabled').catch(() => ({}))]);
    const sceneNames = (scenes?.scenes || []).slice().sort((a, b) => (b.sceneIndex ?? 0) - (a.sceneIndex ?? 0)).map((s) => clip(s.sceneName)).slice(0, 200);
    const sources = {};
    for (const s of sceneNames.slice(0, 50)) {
        try { sources[s] = ((await obs.call('GetSceneItemList', { sceneName: s })).sceneItems || []).map((it) => clip(it.sourceName)).slice(0, 200); } catch { /* gone meanwhile */ }
    }
    return {
        connected: true, version: obs.version || null, studioMode: !!studio?.studioModeEnabled,
        currentScene: clip(scenes?.currentProgramSceneName || scenes?.sceneName) || null,
        scenes: sceneNames, sources, inputs: (inputs?.inputs || []).slice(0, 500).map((i) => ({ name: clip(i.inputName), kind: clip(i.unversionedInputKind || i.inputKind) })), filters: {},
    };
}

export default { createRunner, cleanOverlays, planOverlay, addOverlay, obsSnapshot, WEB_ACTIONS, WEB_CAPABILITIES };
